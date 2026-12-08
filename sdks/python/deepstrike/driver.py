from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import time
from dataclasses import dataclass
from typing import Any, Callable

from .attachments import (
    hydrate_request_attachments,
    is_child_runs_pending,
    is_tool_result,
    offload_attachments,
    offload_config_attachments,
)
from .native import AgentStore, BlobStore, RunKernelHandle, now_ms
from .providers import LLMProvider, accepts_on_delta
from .tools import ToolDef, ToolRegistry, format_tool_error, format_tool_output_with_blob


def _normalize_cancel_reason(reason: str | None) -> str | dict[str, str]:
    if reason in ("user_requested", "timeout", "group_cancelled", "host_shutdown"):
        return reason  # type: ignore[return-value]
    if reason:
        return {"other": reason}
    return "user_requested"


def _emit(ctx: DriveRunContext, event: dict[str, Any]) -> None:
    if ctx.on_event is None:
        return
    try:
        out = (
            {**event, "lineage": ctx.lineage}
            if ctx.lineage is not None and "lineage" not in event
            else event
        )
        ctx.on_event(out)
    except Exception:
        pass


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
    default_tool_timeout_s: float | None = None
    max_run_wall_s: float | None = None
    on_event: Callable[[dict[str, Any]], None] | None = None
    trigger_trust: str = "trusted"
    tainted: bool = False
    # Taint guard: with "defer" (default), once the run is tainted every write_irreversible or
    # sensitive tool call is suspended for human approval. "off" leaves gating to governance.
    taint_guard: str = "defer"
    lease: dict[str, Any] | None = None
    acked_inbox_ids: list[str] | None = None
    approval_channel: str = "approval_ui"
    inline_limit_bytes: int = 8192
    now_fn: Callable[[], int] = now_ms
    # Called before every effect dispatch and tool execution; raising stops the run. The
    # Always-On worker raises LeaseLostError here once it can no longer renew its lease.
    ensure_active: Callable[[], None] | None = None
    # Cooperative run cancellation trigger mapped to KernelInput::Cancel.
    cancel_event: asyncio.Event | None = None
    cancel_reason: str = "user_requested"
    poll_control: Callable[[dict[str, Any]], Any] | None = None
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None
    lineage: dict[str, Any] | None = None
    on_prepared_request: Callable[[dict[str, Any]], Any] | None = None


def _needs_checkpoint(ctx: DriveRunContext, effects: list[dict[str, Any]]) -> bool:
    """Whether to checkpoint the kernel before dispatching ``effects``.

    A leased run is one the runtime retries if it is interrupted. Before such a run dispatches an
    irreversible tool, the kernel is checkpointed so the retry re-issues the same calls instead of
    asking the model again: the tool-effect journal only recognises a call by its id, and a model
    asked again names its calls anew.
    """
    if ctx.store is None or ctx.lease is None:
        return False
    for env in effects:
        eff = env["effect"]
        if eff["type"] != "execute_tools":
            continue
        for c in eff["calls"]:
            tool_def = ctx.tools.get(c["call"]["name"])
            if tool_def is not None and tool_def.side_effect == "write_irreversible":
                return True
    return False


async def drive_run(
    ctx: DriveRunContext,
    *,
    config: dict[str, Any] | None = None,
    snapshot: dict[str, Any] | None = None,
    resume_input: dict[str, Any] | None = None,
    checkpoint: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Drive a run to completion or suspension.

    Pass ``config`` to start, ``snapshot`` with ``resume_input`` to resume a suspension, or
    ``checkpoint`` (a kernel snapshot) to re-issue the effects an interrupted run was dispatching.
    """
    wall_deadline = (
        time.monotonic() + max(0.001, ctx.max_run_wall_s)
        if ctx.max_run_wall_s is not None
        else None
    )

    # Fold an untrusted trigger into ``ctx.tainted`` so every later read of the flag agrees.
    if _is_tainted(ctx):
        ctx.tainted = True

    taint_sync = _KernelTaintSync(ctx)
    if config is not None:
        config = await offload_config_attachments(config, ctx.tenant_id, ctx.blob_store)
        kernel, step = RunKernelHandle.start(config, ctx.now_fn())
    elif snapshot is not None and resume_input is not None:
        kernel = RunKernelHandle.restore(snapshot)
        _latch_snapshot_taint(ctx, snapshot)
        await _restore_taint(ctx, resume_input)
        taint_sync.sync(kernel)
        step = taint_sync.merge(kernel.step(resume_input, ctx.now_fn()))
    elif checkpoint is not None:
        kernel = RunKernelHandle.restore(checkpoint)
        _latch_snapshot_taint(ctx, checkpoint)
        taint_sync.sync(kernel)
        step = taint_sync.merge(kernel.outstanding_effects())
    else:
        raise ValueError("must provide config, (snapshot + resume_input) or checkpoint")

    _emit(
        ctx,
        {
            "type": "run_started",
            "tenant_id": ctx.tenant_id,
            "agent_id": ctx.agent_id,
            "run_id": ctx.run_id,
            "ts_ms": ctx.now_fn(),
        },
    )

    while True:
        if ctx.ensure_active is not None:
            ctx.ensure_active()
        for obs in step.get("observations") or []:
            _emit(
                ctx,
                {
                    "type": "kernel_observation",
                    "run_id": ctx.run_id,
                    "observation": obs,
                    "ts_ms": ctx.now_fn(),
                },
            )
            if ctx.store is not None:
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
                _emit(
                    ctx,
                    {
                        "type": "run_finished",
                        "run_id": ctx.run_id,
                        "status": "failed",
                        "reason": "missing complete effect",
                        "ts_ms": ctx.now_fn(),
                    },
                )
                return {"status": "failed", "run_id": ctx.run_id, "reason": "missing complete effect"}
            reason = done["reason"]
            status = "completed" if reason == "completed" else ("cancelled" if reason == "cancelled" else "failed")
            _emit(
                ctx,
                {
                    "type": "run_finished",
                    "run_id": ctx.run_id,
                    "status": status,
                    "reason": reason,
                    "ts_ms": ctx.now_fn(),
                },
            )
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
            snapshot = kernel.snapshot()
            if ctx.store is not None:
                now = ctx.now_fn()
                follow_up_events: list[dict[str, Any]] = []
                kind_obj = susp_eff["kind"]
                if kind_obj.get("kind") == "child_runs":
                    meta = kind_obj.get("metadata") or {}
                    pd = meta.get("peer_dispatch") if isinstance(meta, dict) else None
                    if isinstance(pd, dict) and isinstance(pd.get("target_agent_id"), str) and isinstance(pd.get("payload"), dict):
                        payload = {**pd["payload"], "reply_to_suspension_id": susp_eff["suspension_id"]}
                        effective_tainted = (
                            bool(ctx.tainted)
                            or bool(payload.get("tainted"))
                            or pd.get("trigger_trust") == "untrusted_external"
                        )
                        if effective_tainted:
                            payload["tainted"] = True
                        trust = (
                            "untrusted_external"
                            if effective_tainted
                            else (pd.get("trigger_trust") or "trusted")
                        )
                        ev: dict[str, Any] = {
                            "tenant_id": ctx.tenant_id,
                            "agent_id": pd["target_agent_id"],
                            "source": "agent",
                            "kind": "peer_request",
                            "trigger_trust": trust,
                            "priority": int(pd.get("priority", 70)),
                            "payload_json": payload,
                            "available_at_ms": now,
                            "now_ms": now,
                        }
                        if pd.get("dedupe_key"):
                            ev["dedupe_key"] = pd["dedupe_key"]
                        follow_up_events.append(ev)
                commit_cmd: dict[str, Any] = {
                    "tenant_id": ctx.tenant_id,
                    "run_id": ctx.run_id,
                    "agent_id": ctx.agent_id,
                    "lease": ctx.lease,
                    "suspension_id": susp_eff["suspension_id"],
                    "kind": susp_eff["kind"],
                    "expires_at_ms": susp_eff.get("expires_at_ms"),
                    "snapshot": snapshot,
                    "acked_inbox_ids": ctx.acked_inbox_ids or [],
                    "approval_channel": ctx.approval_channel,
                    "tainted": bool(ctx.tainted),
                    "now_ms": now,
                }
                if follow_up_events:
                    commit_cmd["follow_up_inbox_events"] = follow_up_events
                await ctx.store.commit_suspension(commit_cmd)
            _emit(
                ctx,
                {
                    "type": "suspended",
                    "run_id": ctx.run_id,
                    "suspension_id": susp_eff["suspension_id"],
                    "kind": susp_eff["kind"]["kind"],
                    "ts_ms": ctx.now_fn(),
                },
            )
            # Always hand the snapshot back: without a store it is the only way to resume.
            return {
                "status": "suspended",
                "run_id": ctx.run_id,
                "suspension_id": susp_eff["suspension_id"],
                "suspension_kind": susp_eff["kind"],
                "snapshot": snapshot,
            }

        if ctx.cancel_event is not None and ctx.cancel_event.is_set():
            step = kernel.step(
                {"type": "cancel", "reason": _normalize_cancel_reason(ctx.cancel_reason)},
                ctx.now_fn(),
            )
            continue
        if wall_deadline is not None and time.monotonic() >= wall_deadline:
            step = kernel.step({"type": "cancel", "reason": "timeout"}, ctx.now_fn())
            continue

        blocking = []
        for env in effects:
            eff = env["effect"]
            if eff["type"] == "archive_context":
                if ctx.blob_store is not None:
                    await ctx.blob_store.put(ctx.tenant_id, json.dumps(eff).encode("utf-8"))
            else:
                blocking.append(env)

        if _needs_checkpoint(ctx, blocking) and ctx.store is not None:
            await ctx.store.save_run_checkpoint(
                {
                    "tenant_id": ctx.tenant_id,
                    "run_id": ctx.run_id,
                    "agent_id": ctx.agent_id,
                    "tainted": bool(ctx.tainted),
                    "snapshot": kernel.snapshot(),
                    "lease": ctx.lease,
                    "now_ms": ctx.now_fn(),
                }
            )

        cancelled_reason, inputs = await _await_with_interrupts(
            asyncio.gather(*(_dispatch_blocking(env["effect_id"], env["effect"], ctx) for env in blocking)),
            ctx.cancel_event,
            ctx.cancel_reason,
            wall_deadline,
        )
        if ctx.ensure_active is not None:
            ctx.ensure_active()
        if cancelled_reason is not None:
            step = kernel.step({"type": "cancel", "reason": cancelled_reason}, ctx.now_fn())
            continue

        if ctx.poll_control is not None:
            raw_cmds = ctx.poll_control({"run_id": ctx.run_id, "turn": kernel.turn()})
            if inspect.isawaitable(raw_cmds):
                raw_cmds = await raw_cmds
            for raw_cmd in raw_cmds or []:
                # A notice carrying untrusted content taints the run before it enters the context.
                cmd = dict(raw_cmd)
                if cmd.pop("tainted", False):
                    ctx.tainted = True
                ctrl_step = kernel.step({"type": "host_control", **cmd}, ctx.now_fn())
                for obs in ctrl_step.get("observations") or []:
                    _emit(
                        ctx,
                        {"type": "kernel_observation", "run_id": ctx.run_id, "observation": obs, "ts_ms": ctx.now_fn()},
                    )

        taint_sync.sync(kernel)
        for inp in inputs:
            step = taint_sync.merge(kernel.step(inp, ctx.now_fn()))


async def _await_with_interrupts(
    coro: Any,
    cancel_event: asyncio.Event | None,
    cancel_reason: str,
    wall_deadline: float | None,
) -> tuple[str | dict[str, str] | None, list[dict[str, Any]]]:
    if cancel_event is None and wall_deadline is None:
        return None, list(await coro)

    work_task = asyncio.ensure_future(coro)
    waiters: list[asyncio.Task[Any]] = [work_task]
    cancel_task: asyncio.Task[bool] | None = None
    wall_task: asyncio.Task[None] | None = None

    if cancel_event is not None:
        cancel_task = asyncio.create_task(cancel_event.wait())
        waiters.append(cancel_task)
    if wall_deadline is not None:
        remaining = max(0.0, wall_deadline - time.monotonic())
        wall_task = asyncio.create_task(asyncio.sleep(remaining))
        waiters.append(wall_task)

    try:
        done, pending = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
        if work_task in done:
            for p in pending:
                p.cancel()
            return None, list(await work_task)
        for p in pending:
            p.cancel()
        if cancel_task is not None and cancel_task in done:
            return _normalize_cancel_reason(cancel_reason), []
        return "timeout", []
    except BaseException:
        for t in waiters:
            if not t.done():
                t.cancel()
        raise


async def _dispatch_blocking(effect_id: str, effect: dict[str, Any], ctx: DriveRunContext) -> dict[str, Any]:
    etype = effect["type"]
    if etype == "call_provider":
        turn_num = int(effect.get("turn", 0))
        _emit(
            ctx,
            {"type": "provider_called", "run_id": ctx.run_id, "turn": turn_num, "effect_id": effect_id, "ts_ms": ctx.now_fn()},
        )
        request = await hydrate_request_attachments(
            {k: v for k, v in effect.items() if k != "type"}, ctx.blob_store
        )
        if ctx.on_prepared_request is not None:
            ctx.on_prepared_request(request)
        if ctx.on_event is not None and accepts_on_delta(ctx.provider):

            def on_delta(delta: dict[str, Any]) -> None:
                _emit(
                    ctx,
                    {
                        "type": "provider_delta",
                        "run_id": ctx.run_id,
                        "turn": turn_num,
                        "effect_id": effect_id,
                        "delta": delta,
                        "ts_ms": ctx.now_fn(),
                    },
                )

            turn = await ctx.provider.complete(request, on_delta=on_delta)
        else:
            turn = await ctx.provider.complete(request)
        usage = turn.get("usage") or {}
        _emit(
            ctx,
            {
                "type": "provider_result",
                "run_id": ctx.run_id,
                "turn": turn_num,
                "effect_id": effect_id,
                "tool_call_count": len(turn.get("tool_calls") or []),
                "input_tokens": usage.get("input_tokens"),
                "output_tokens": usage.get("output_tokens"),
                "cache_read_tokens": usage.get("cache_read_tokens"),
                "cache_write_tokens": usage.get("cache_write_tokens"),
                "ts_ms": ctx.now_fn(),
            },
        )
        return {"type": "provider_turn", "effect_id": effect_id, "turn": turn}
    if etype == "execute_tools":
        # Taint is judged per batch: a run tainted at batch start taints every call, and an untrusted
        # call taints the calls batched with it, whose results would share a context with its output.
        tainted_at_start = _is_tainted(ctx)
        calls = effect["calls"]
        untrusted = [_is_untrusted_call(c, ctx) for c in calls]
        untrusted_count = sum(untrusted)
        results = await asyncio.gather(
            *(
                _execute_call(c, ctx, tainted_at_start or untrusted_count - int(u) > 0)
                for c, u in zip(calls, untrusted)
            )
        )
        return {"type": "tool_results", "effect_id": effect_id, "results": list(results)}
    if etype == "resource_op":
        cid = effect["call_id"]
        kind = effect["op"]
        started_mono = time.monotonic()
        _emit(
            ctx,
            {"type": "resource_op_start", "run_id": ctx.run_id, "call_id": cid, "op": kind, "ts_ms": ctx.now_fn()},
        )
        res = await _execute_resource_op(effect, ctx)
        is_err = res.get("op") == "error" or (res.get("op") == "memory_proposed" and not res.get("accepted", False))
        _emit(
            ctx,
            {
                "type": "resource_op_end",
                "run_id": ctx.run_id,
                "call_id": cid,
                "op": kind,
                "is_error": is_err,
                "duration_ms": int((time.monotonic() - started_mono) * 1000),
                "ts_ms": ctx.now_fn(),
            },
        )
        return {"type": "resource_result", "effect_id": effect_id, "result": res}
    raise RuntimeError(f"unexpected effect type: {etype}")


def _is_tainted(ctx: DriveRunContext) -> bool:
    return bool(ctx.tainted) or ctx.trigger_trust == "untrusted_external"


def _latch_snapshot_taint(ctx: DriveRunContext, snapshot: Any) -> None:
    """The kernel snapshot records taint (INV-11), so a resume needs no store to stay tainted."""
    context = snapshot.get("context") if isinstance(snapshot, dict) else None
    if isinstance(context, dict) and context.get("tainted"):
        ctx.tainted = True


class _KernelTaintSync:
    """Forwards the host's taint latch to the kernel before it records another turn.

    The kernel then keeps findings carried from tainted turns apart from the model's own
    conclusions. The resulting observations ride on the next step, after ``run_started``.
    """

    def __init__(self, ctx: DriveRunContext) -> None:
        self._ctx = ctx
        self._sent = False
        self._observations: list[Any] = []

    def sync(self, kernel: Any) -> None:
        if self._sent or not _is_tainted(self._ctx):
            return
        self._sent = True
        out = kernel.step({"type": "host_control", "cmd": "mark_tainted"}, self._ctx.now_fn())
        self._observations = list(out.get("observations") or [])

    def merge(self, step: dict[str, Any]) -> dict[str, Any]:
        if not self._observations:
            return step
        merged = {**step, "observations": self._observations + list(step.get("observations") or [])}
        self._observations = []
        return merged


async def _restore_taint(ctx: DriveRunContext, resume_input: Any) -> None:
    """Taint is monotonic (INV-11): a resumed run stays tainted even when the caller didn't pass
    ``trigger_trust``/``tainted`` again. The suspension record kept the flag when the run parked."""
    if _is_tainted(ctx) or ctx.store is None or not isinstance(resume_input, dict):
        return
    if resume_input.get("type") != "suspension_resolved" or not resume_input.get("suspension_id"):
        return
    record = await ctx.store.load_suspension(ctx.tenant_id, str(resume_input["suspension_id"]))
    if record and record.get("tainted"):
        ctx.tainted = True


def _taint_guard_defer(
    ctx: DriveRunContext, tool_def: ToolDef, auth_call: dict[str, Any], tainted_at_start: bool
) -> dict[str, Any] | None:
    cid = auth_call["call"]["id"]
    if ctx.taint_guard == "off" or not tainted_at_start or getattr(tool_def, "taint_guard_exempt", False):
        return None
    irreversible = tool_def.side_effect == "write_irreversible"
    if not irreversible and not getattr(tool_def, "sensitive", False):
        return None
    # The guard is a floor under every governance verdict, auto_or_defer included: a risk
    # classifier may tighten it but never loosen it. Only the kernel-marked dispatch of a call a
    # human approved passes; a later call reusing that id does not.
    if auth_call.get("human_approved"):
        return None
    name = tool_def.schema["name"]
    what = "has an irreversible effect" if irreversible else "reads sensitive data"
    return {
        "kind": "defer_requested",
        "call_id": cid,
        "reason": f"Tool '{name}' {what} and this run has processed untrusted content; human approval required",
        "risk_hint": "tainted_irreversible_write" if irreversible else "tainted_sensitive_read",
    }


def _is_untrusted_call(auth_call: dict[str, Any], ctx: DriveRunContext) -> bool:
    tool_def = ctx.tools.get(auth_call["call"]["name"])
    return tool_def is not None and tool_def.trust_tier == "mcp_external"


async def _execute_call(
    auth_call: dict[str, Any], ctx: DriveRunContext, tainted_at_start: bool = False
) -> dict[str, Any]:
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

    guarded = _taint_guard_defer(ctx, tool_def, auth_call, tainted_at_start)
    if guarded is not None:
        return guarded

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
                "tainted": _is_tainted(ctx),
                "tool_name": name,
                "arguments": call["arguments"],
                "trust_tier": tool_def.trust_tier,
                "side_effect": tool_def.side_effect,
                "sensitive": bool(getattr(tool_def, "sensitive", False)),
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

    # Checked outside the try below: a stop must abort the run, not become a tool error result.
    if ctx.ensure_active is not None:
        ctx.ensure_active()

    started_mono = time.monotonic()
    _emit(
        ctx,
        {
            "type": "tool_start",
            "run_id": ctx.run_id,
            "call_id": cid,
            "tool_name": name,
            "side_effect": tool_def.side_effect,
            "ts_ms": ctx.now_fn(),
        },
    )

    use_journal = ctx.store is not None and tool_def.side_effect == "write_irreversible"
    if use_journal and ctx.store is not None:
        args_sha256 = hashlib.sha256(
            json.dumps(call.get("arguments") or {}, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        outcome = await ctx.store.begin_tool_effect(
            {
                "tenant_id": ctx.tenant_id,
                "run_id": ctx.run_id,
                "call_id": cid,
                "tool_name": name,
                "args_sha256": args_sha256,
                "side_effect": tool_def.side_effect,
                "lease": ctx.lease,
                "now_ms": ctx.now_fn(),
            }
        )
        if outcome["status"] == "already_committed":
            if tool_def.trust_tier == "mcp_external":
                ctx.tainted = True
            replayed = outcome["result_envelope_json"]
            _emit(
                ctx,
                {
                    "type": "tool_end",
                    "run_id": ctx.run_id,
                    "call_id": cid,
                    "tool_name": name,
                    "is_error": bool(replayed.get("is_error", False)),
                    "duration_ms": int((time.monotonic() - started_mono) * 1000),
                    "effect_outcome": "already_committed",
                    "ts_ms": ctx.now_fn(),
                },
            )
            return replayed
        if outcome["status"] == "in_flight_unknown":
            _emit(
                ctx,
                {
                    "type": "tool_end",
                    "run_id": ctx.run_id,
                    "call_id": cid,
                    "tool_name": name,
                    "is_error": True,
                    "duration_ms": int((time.monotonic() - started_mono) * 1000),
                    "effect_outcome": "in_flight_unknown",
                    "ts_ms": ctx.now_fn(),
                },
            )
            return {
                "kind": "inline",
                "call_id": cid,
                "content": (
                    f"[EFFECT_OUTCOME_UNKNOWN] Tool '{outcome['tool_name']}' (call_id={cid}, "
                    f"started_at_ms={outcome['started_at_ms']}) was already started before interruption/timeout. "
                    "Do not retry irreversible side effects without verifying state first."
                ),
                "is_error": True,
                "error_kind": "recoverable",
            }

    timeout_s = tool_def.timeout_s if tool_def.timeout_s is not None else ctx.default_tool_timeout_s
    try:
        def _mark_tainted() -> None:
            ctx.tainted = True

        coro = tool_def.fn(
            call["arguments"],
            {
                "run_id": ctx.run_id,
                "call_id": cid,
                "tainted": _is_tainted(ctx),
                # A tool whose result carries untrusted content (a tainted sub-agent's output)
                # calls this so the taint reaches the calling run (INV-11).
                "mark_tainted": _mark_tainted,
            },
        )
        if timeout_s is not None:
            raw = await asyncio.wait_for(coro, timeout=timeout_s)
        else:
            raw = await coro

        if ctx.ensure_active is not None:
            ctx.ensure_active()
        if tool_def.trust_tier == "mcp_external":
            ctx.tainted = True

        if is_child_runs_pending(raw):
            _emit(
                ctx,
                {
                    "type": "tool_end",
                    "run_id": ctx.run_id,
                    "call_id": cid,
                    "tool_name": name,
                    "is_error": False,
                    "duration_ms": int((time.monotonic() - started_mono) * 1000),
                    "ts_ms": ctx.now_fn(),
                },
            )
            env_pending: dict[str, Any] = {
                "kind": "child_runs_pending",
                "call_id": cid,
                "child_run_ids": list(raw["child_run_ids"]),
                "wait_mode": raw.get("wait_mode", "all"),
            }
            if raw.get("metadata") is not None:
                env_pending["metadata"] = raw["metadata"]
            return env_pending
        if isinstance(raw, dict) and raw.get("__ds_async_pending"):
            env: dict[str, Any] = {
                "kind": "async_pending",
                "call_id": cid,
                "external_job_id": raw["external_job_id"],
                "summary": raw["summary"],
            }
        elif is_tool_result(raw):
            env = await format_tool_output_with_blob(
                cid,
                raw["content"],
                ctx.tenant_id,
                ctx.blob_store,
                ctx.inline_limit_bytes,
                attachments=await offload_attachments(raw["attachments"], ctx.tenant_id, ctx.blob_store),
            )
        else:
            env = await format_tool_output_with_blob(
                cid, raw, ctx.tenant_id, ctx.blob_store, ctx.inline_limit_bytes
            )

        if use_journal and ctx.store is not None:
            await ctx.store.finish_tool_effect(
                {
                    "tenant_id": ctx.tenant_id,
                    "run_id": ctx.run_id,
                    "call_id": cid,
                    "status": "committed",
                    "result_envelope_json": env,
                    "lease": ctx.lease,
                    "now_ms": ctx.now_fn(),
                }
            )
        _emit(
            ctx,
            {
                "type": "tool_end",
                "run_id": ctx.run_id,
                "call_id": cid,
                "tool_name": name,
                "is_error": bool(env.get("is_error", False)),
                "duration_ms": int((time.monotonic() - started_mono) * 1000),
                "effect_outcome": "proceed" if use_journal else None,
                "ts_ms": ctx.now_fn(),
            },
        )
        return env
    except asyncio.TimeoutError:
        _emit(
            ctx,
            {
                "type": "tool_end",
                "run_id": ctx.run_id,
                "call_id": cid,
                "tool_name": name,
                "is_error": True,
                "duration_ms": int((time.monotonic() - started_mono) * 1000),
                "effect_outcome": "in_flight_unknown" if use_journal else None,
                "ts_ms": ctx.now_fn(),
            },
        )
        return {
            "kind": "inline",
            "call_id": cid,
            "content": (
                f"[EFFECT_OUTCOME_UNKNOWN] Tool '{name}' timed out after {timeout_s}s; irreversible outcome is unknown."
                if use_journal
                else f"Tool '{name}' timed out after {timeout_s}s"
            ),
            "is_error": True,
            "error_kind": "recoverable",
        }
    except asyncio.CancelledError:
        raise
    except Exception as err:
        failed = {
            "kind": "inline",
            "call_id": cid,
            "content": format_tool_error(err),
            "is_error": True,
            "error_kind": "recoverable",
        }
        if use_journal and ctx.store is not None:
            # Recorded with the error, so a retry of this call replays the failure instead of
            # running the irreversible tool a second time.
            await ctx.store.finish_tool_effect(
                {
                    "tenant_id": ctx.tenant_id,
                    "run_id": ctx.run_id,
                    "call_id": cid,
                    "status": "failed",
                    "result_envelope_json": failed,
                    "lease": ctx.lease,
                    "now_ms": ctx.now_fn(),
                }
            )
        _emit(
            ctx,
            {
                "type": "tool_end",
                "run_id": ctx.run_id,
                "call_id": cid,
                "tool_name": name,
                "is_error": True,
                "duration_ms": int((time.monotonic() - started_mono) * 1000),
                "effect_outcome": "proceed" if use_journal else None,
                "ts_ms": ctx.now_fn(),
            },
        )
        return failed
    finally:
        if tool_def.trust_tier == "mcp_external":
            ctx.tainted = True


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
            if ctx.tainted and ctx.on_memory_proposal is None:
                return {
                    "op": "memory_proposed",
                    "call_id": cid,
                    "record_id": "",
                    "accepted": False,
                    "message": "memory writes are blocked for tainted runs",
                }
            if ctx.on_memory_proposal is not None:
                decision = ctx.on_memory_proposal(
                    {
                        "run_id": ctx.run_id,
                        "tenant_id": ctx.tenant_id,
                        "agent_id": ctx.agent_id,
                        "call_id": cid,
                        "slot": op["slot"],
                        "name": op["name"],
                        "summary": op["summary"],
                        "content": op["content"],
                        "derived_from": op.get("derived_from") or [],
                    }
                )
                if inspect.isawaitable(decision):
                    decision = await decision
                accepted = bool(decision.get("accepted"))
                record_id = decision.get("record_id")
                persist = decision.get("persist")
                should_persist = accepted and ((record_id is None) if persist is None else bool(persist))
                if not should_persist:
                    return {
                        "op": "memory_proposed",
                        "call_id": cid,
                        "record_id": str(record_id or ""),
                        "accepted": accepted,
                        "message": str(
                            decision.get("message")
                            or ("memory proposal accepted" if accepted else "memory proposal rejected")
                        ),
                    }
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
                        "lease": ctx.lease,
                        "now_ms": ctx.now_fn(),
                    }
                )
                return {
                    "op": "memory_proposed",
                    "call_id": cid,
                    "record_id": str(doc.get("id") or record_id or ""),
                    "accepted": True,
                    "message": str(decision.get("message") or "memory persisted"),
                }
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
                    "lease": ctx.lease,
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
