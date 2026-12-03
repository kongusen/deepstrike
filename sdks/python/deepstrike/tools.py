from __future__ import annotations

import inspect
import json
from dataclasses import dataclass
from typing import Any, Callable

from .native import AgentStore, BlobStore, now_ms


@dataclass
class ToolDef:
    schema: dict[str, Any]
    trust_tier: str
    side_effect: str
    fn: Callable[[dict[str, Any], dict[str, str]], Any]
    timeout_s: float | None = None


def tool(
    name: str,
    description: str,
    parameters: dict[str, Any] | None = None,
    trust_tier: str = "host_trusted",
    side_effect: str = "read_only",
    timeout_s: float | None = None,
) -> Callable[[Callable[..., Any]], ToolDef]:
    def decorator(fn: Callable[..., Any]) -> ToolDef:
        async def _invoke(args: dict[str, Any], ctx: dict[str, str]) -> Any:
            sig = inspect.signature(fn)
            if "ctx" in sig.parameters:
                res = fn(args, ctx=ctx)
            else:
                res = fn(args)
            if inspect.isawaitable(res):
                return await res
            return res

        return ToolDef(
            schema={
                "name": name,
                "description": description,
                "parameters": parameters or {"type": "object", "properties": {}},
            },
            trust_tier=trust_tier,
            side_effect=side_effect,
            fn=_invoke,
            timeout_s=timeout_s,
        )

    return decorator


class ToolRegistry:
    def __init__(self, tools: list[ToolDef] | None = None) -> None:
        self._map: dict[str, ToolDef] = {}
        for t in tools or []:
            self.register(t)

    def register(self, t: ToolDef) -> ToolRegistry:
        self._map[t.schema["name"]] = t
        return self

    def get(self, name: str) -> ToolDef | None:
        return self._map.get(name)

    def schemas(self) -> list[dict[str, Any]]:
        return [t.schema for t in self._map.values()]


async def format_tool_output_with_blob(
    call_id: str,
    raw_result: Any,
    tenant_id: str,
    blob_store: BlobStore | None,
    inline_limit_bytes: int = 8192,
) -> dict[str, Any]:
    content = raw_result if isinstance(raw_result, str) else json.dumps(raw_result)
    raw_bytes = content.encode("utf-8")
    if blob_store is not None and len(raw_bytes) > inline_limit_bytes:
        handle = await blob_store.put(tenant_id, raw_bytes)
        preview = raw_bytes[:512].decode("utf-8", errors="replace")
        return {
            "kind": "external",
            "call_id": call_id,
            "handle": {**handle, "preview": preview},
            "is_error": False,
        }
    return {
        "kind": "inline",
        "call_id": call_id,
        "content": content,
        "is_error": False,
    }


def create_always_on_tools(
    store: AgentStore,
    tenant_id: str,
    agent_id: str,
    run_id: str,
    outbox_policy: dict[str, Any],
    now_fn: Callable[[], int] = now_ms,
) -> list[ToolDef]:
    @tool(
        name="schedule_followup",
        description="Schedule a one-shot follow-up wake-up timer for yourself.",
        parameters={
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "delay_seconds": {"type": "integer", "minimum": 60},
                "reason": {"type": "string"},
            },
            "required": ["name", "delay_seconds", "reason"],
        },
        side_effect="write_reversible",
    )
    async def schedule_followup(args: dict[str, Any]) -> str:
        ts = now_fn()
        rec = await store.upsert_timer(
            {
                "tenant_id": tenant_id,
                "agent_id": agent_id,
                "kind": "followup",
                "name": str(args["name"]),
                "cron_expr": None,
                "timezone": "UTC",
                "next_fire_at_ms": ts + int(args["delay_seconds"]) * 1000,
                "missed_policy": "coalesce",
                "payload_json": {"reason": str(args["reason"])},
                "created_by": "model",
                "now_ms": ts,
            }
        )
        return json.dumps(rec)

    @tool(
        name="cancel_followup",
        description="Cancel an active follow-up timer by name.",
        parameters={"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]},
        side_effect="write_reversible",
    )
    async def cancel_followup(args: dict[str, Any]) -> str:
        ok = await store.cancel_timer(tenant_id, agent_id, str(args["name"]), now_fn())
        return json.dumps({"cancelled": ok})

    @tool(name="list_followups", description="List active timers.", side_effect="read_only")
    async def list_followups(_: dict[str, Any]) -> str:
        return json.dumps(await store.list_timers(tenant_id, agent_id))

    @tool(
        name="notify_user",
        description="Queue an outbound notification via the Outbox (Quiet Hours, dedupe, and rate caps).",
        parameters={
            "type": "object",
            "properties": {
                "channel": {"type": "string"},
                "priority": {"type": "string", "enum": ["low", "normal", "high", "critical"]},
                "subject": {"type": "string"},
                "body": {"type": "string"},
                "dedupe_key": {"type": "string"},
            },
            "required": ["channel", "subject", "body"],
        },
        side_effect="write_irreversible",
    )
    async def notify_user(args: dict[str, Any]) -> str:
        res = await store.enqueue_outbox(
            {
                "tenant_id": tenant_id,
                "agent_id": agent_id,
                "run_id": run_id,
                "channel": str(args["channel"]),
                "priority": args.get("priority", "normal"),
                "dedupe_key": args.get("dedupe_key"),
                "batch_key": None,
                "subject": str(args["subject"]),
                "body": str(args["body"]),
                "metadata_json": None,
                "policy": outbox_policy,
                "now_ms": now_fn(),
            }
        )
        return json.dumps(res)

    return [schedule_followup, cancel_followup, list_followups, notify_user]
