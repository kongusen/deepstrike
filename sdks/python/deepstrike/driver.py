from __future__ import annotations

import asyncio
import inspect
import json
from dataclasses import dataclass
from typing import Any, Callable

from .native import AgentStore, BlobStore, RunKernelHandle, now_ms
from .providers import LLMProvider
from .tools import ToolRegistry, format_tool_output_with_blob


@dataclass
class DriveRunContext:
    tenant_id: str
    agent_id: str
    run_id: str
    provider: LLMProvider
    tools: ToolRegistry
    store: AgentStore | None = None
    blob_store: BlobStore | None = None
    risk_classifier: Callable[[dict[str, Any]], Any] | None = None
    risk_classifier_timeout_s: float = 5.0
    trigger_trust: str = "trusted"
    tainted: bool = False
    lease: dict[str, Any] | None = None
    acked_inbox_ids: list[str] | None = None
    approval_channel: str = "approval_ui"
    inline_limit_bytes: int = 8192
    now_fn: Callable[[], int] = now_ms


async def drive_run(
    ctx: DriveRunContext,
    *,
    config: dict[str, Any] | None = None,
    snapshot: dict[str, Any] | None = None,
    resume_input: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if config is not None:
        kernel, step = RunKernelHandle.start(config, ctx.now_fn())
    elif snapshot is not None and resume_input is not None:
        kernel = RunKernelHandle.restore(snapshot)
        step = kernel.step(resume_input, ctx.now_fn())
    else:
        raise ValueError("must provide either config or (snapshot + resume_input)")

    while True:
        if ctx.store is not None:
            for obs in step.get("observations") or []:
                await ctx.store.append_audit(
                    {
                        "tenant_id": ctx.tenant_id,
                        "agent_id": ctx.agent_id,
                        "run_id": ctx.run_id,
                        "group_id": None,
                        "ts_ms": ctx.now_fn(),
                        "category": "kernel",
                        "kind": str(obs.get("kind", "observation")),
                        "payload_json": obs,
                    }
                )

        phase = step["phase"]
        effects = step.get("effects") or []

        if phase == "terminal":
            done = next((e["effect"] for e in effects if e["effect"]["type"] == "complete"), None)
            if done is None:
                return {"status": "failed", "run_id": ctx.run_id, "reason": "missing complete effect"}
            reason = done["reason"]
            status = "completed" if reason == "completed" else ("cancelled" if reason == "cancelled" else "failed")
            return {
                "status": status,
                "run_id": ctx.run_id,
                "output": done.get("output", ""),
                "reason": reason,
                "usage": done.get("usage"),
            }

        if phase == "suspended":
            susp_eff = next((e["effect"] for e in effects if e["effect"]["type"] == "suspend"), None)
            if susp_eff is None:
                raise RuntimeError("kernel entered suspended phase without Suspend effect")
            if ctx.store is not None:
                await ctx.store.commit_suspension(
                    {
                        "tenant_id": ctx.tenant_id,
                        "run_id": ctx.run_id,
                        "agent_id": ctx.agent_id,
                        "lease": ctx.lease,
                        "suspension_id": susp_eff["suspension_id"],
                        "kind": susp_eff["kind"],
                        "expires_at_ms": susp_eff.get("expires_at_ms"),
                        "snapshot": kernel.snapshot(),
                        "acked_inbox_ids": ctx.acked_inbox_ids or [],
                        "approval_channel": ctx.approval_channel,
                        "now_ms": ctx.now_fn(),
                    }
                )
            return {
                "status": "suspended",
                "run_id": ctx.run_id,
                "suspension_id": susp_eff["suspension_id"],
                "suspension_kind": susp_eff["kind"],
            }

        blocking = []
        for env in effects:
            eff = env["effect"]
            if eff["type"] == "archive_context":
                if ctx.blob_store is not None:
                    await ctx.blob_store.put(ctx.tenant_id, json.dumps(eff).encode("utf-8"))
            else:
                blocking.append(env)

        inputs = await asyncio.gather(
            *(_dispatch_blocking(env["effect_id"], env["effect"], ctx) for env in blocking)
        )
        for inp in inputs:
            step = kernel.step(inp, ctx.now_fn())


async def _dispatch_blocking(effect_id: str, effect: dict[str, Any], ctx: DriveRunContext) -> dict[str, Any]:
    etype = effect["type"]
    if etype == "call_provider":
        turn = await ctx.provider.complete(effect)
        return {"type": "provider_turn", "effect_id": effect_id, "turn": turn}
    if etype == "execute_tools":
        results = await asyncio.gather(*(_execute_call(c, ctx) for c in effect["calls"]))
        return {"type": "tool_results", "effect_id": effect_id, "results": list(results)}
    if etype == "resource_op":
        res = await _execute_resource_op(effect, ctx)
        return {"type": "resource_result", "effect_id": effect_id, "result": res}
    raise RuntimeError(f"unexpected effect type: {etype}")


async def _execute_call(auth_call: dict[str, Any], ctx: DriveRunContext) -> dict[str, Any]:
    call = auth_call["call"]
    cid = call["id"]
    name = call["name"]
    tool_def = ctx.tools.get(name)
    if tool_def is None:
        return {
            "kind": "inline",
            "call_id": cid,
            "content": f"Tool '{name}' is not registered",
            "is_error": True,
            "error_kind": "recoverable",
        }

    if auth_call.get("requires_risk_check"):
        if ctx.risk_classifier is None:
            return {
                "kind": "defer_requested",
                "call_id": cid,
                "reason": "auto_or_defer policy requires risk_classifier (fail-closed)",
                "risk_hint": "missing_classifier",
            }
        try:
            payload = {
                "run_id": ctx.run_id,
                "trigger_trust": ctx.trigger_trust,
                "tainted": ctx.tainted,
                "tool_name": name,
                "arguments": call["arguments"],
                "trust_tier": tool_def.trust_tier,
                "side_effect": tool_def.side_effect,
            }
            if inspect.iscoroutinefunction(ctx.risk_classifier):
                verdict = await asyncio.wait_for(
                    ctx.risk_classifier(payload),
                    timeout=ctx.risk_classifier_timeout_s,
                )
            else:
                res = await asyncio.wait_for(
                    asyncio.to_thread(ctx.risk_classifier, payload),
                    timeout=ctx.risk_classifier_timeout_s,
                )
                if inspect.isawaitable(res):
                    verdict = await asyncio.wait_for(res, timeout=ctx.risk_classifier_timeout_s)
                else:
                    verdict = res
            if verdict.get("decision") != "allow":
                return {
                    "kind": "defer_requested",
                    "call_id": cid,
                    "reason": verdict.get("reason", "deferred by classifier"),
                    "risk_hint": verdict.get("risk_hint"),
                }
        except asyncio.TimeoutError:
            return {
                "kind": "defer_requested",
                "call_id": cid,
                "reason": "risk classifier timeout (fail-closed)",
                "risk_hint": "classifier_timeout",
            }
        except Exception as err:
            return {
                "kind": "defer_requested",
                "call_id": cid,
                "reason": f"risk classifier error (fail-closed): {err}",
                "risk_hint": "classifier_error",
            }

    try:
        raw = await tool_def.fn(call["arguments"], {"run_id": ctx.run_id, "call_id": cid})
        if isinstance(raw, dict) and raw.get("__ds_async_pending"):
            return {
                "kind": "async_pending",
                "call_id": cid,
                "external_job_id": raw["external_job_id"],
                "summary": raw["summary"],
            }
        return await format_tool_output_with_blob(
            cid, raw, ctx.tenant_id, ctx.blob_store, ctx.inline_limit_bytes
        )
    except Exception as err:
        return {
            "kind": "inline",
            "call_id": cid,
            "content": str(err),
            "is_error": True,
            "error_kind": "recoverable",
        }


async def _execute_resource_op(op: dict[str, Any], ctx: DriveRunContext) -> dict[str, Any]:
    cid = op["call_id"]
    try:
        kind = op["op"]
        if kind == "read_payload_page":
            if ctx.blob_store is None:
                return {"op": "error", "call_id": cid, "message": "BlobStore not configured"}
            page = await ctx.blob_store.read_range(op["blob_ref"], op["offset"], op["limit"])
            return {
                "op": "payload_page",
                "call_id": cid,
                "content": page["content"].decode("utf-8", errors="replace"),
                "total_bytes": page["total_bytes"],
                "has_more": page["has_more"],
            }
        if kind == "read_skill_body":
            if ctx.store is None:
                return {"op": "error", "call_id": cid, "message": "AgentStore not configured"}
            doc = await ctx.store.get_skill_body(ctx.tenant_id, ctx.agent_id, op["skill_name"])
            if doc is None:
                return {"op": "error", "call_id": cid, "message": f"Skill '{op['skill_name']}' not found"}
            return {"op": "skill_body", "call_id": cid, "skill_name": op["skill_name"], "body": doc["body_markdown"]}
        if kind == "read_memory":
            if ctx.store is None:
                return {"op": "error", "call_id": cid, "message": "AgentStore not configured"}
            if op.get("record_id"):
                doc = await ctx.store.get_memory(ctx.tenant_id, ctx.agent_id, op["record_id"])
                if doc is None:
                    return {"op": "error", "call_id": cid, "message": f"Memory '{op['record_id']}' not found"}
                return {
                    "op": "memory_content",
                    "call_id": cid,
                    "content": f"[MEMORY id={doc['id']} name={doc['name']}]\n{doc['body_markdown']}",
                }
            hits = await ctx.store.search_memory(ctx.tenant_id, ctx.agent_id, op.get("query") or "", op["top_k"])
            return {"op": "memory_content", "call_id": cid, "content": json.dumps(hits)}
        if kind == "propose_memory":
            if ctx.store is None:
                return {"op": "error", "call_id": cid, "message": "AgentStore not configured"}
            doc = await ctx.store.upsert_memory(
                {
                    "tenant_id": ctx.tenant_id,
                    "agent_id": ctx.agent_id,
                    "slot": op["slot"],
                    "name": op["name"],
                    "summary": op["summary"],
                    "body_markdown": op["content"],
                    "pinned": False,
                    "source_run_id": ctx.run_id,
                    "updated_by": "model",
                    "expected_revision": None,
                    "now_ms": ctx.now_fn(),
                }
            )
            return {
                "op": "memory_proposed",
                "call_id": cid,
                "record_id": doc["id"],
                "accepted": True,
                "message": "memory persisted",
            }
        return {"op": "error", "call_id": cid, "message": f"unknown resource_op '{kind}'"}
    except Exception as err:
        return {"op": "error", "call_id": cid, "message": str(err)}
