from __future__ import annotations

import inspect
import json
import math
import types
from dataclasses import dataclass
from typing import Any, Callable, Literal, Union, get_args, get_origin, get_type_hints, overload

from .errors import InvalidInput
from .native import AgentStore, BlobStore, host_plan_delivery, host_plan_subagent, now_ms
from .types import ToolContext


class ToolError(Exception):
    """An error a tool raises to tell the model what went wrong in a form it can act on: ``code``
    is a stable machine-readable reason, ``hint`` a short next step ("call list_files first").
    The model receives ``{"message", "code", "hint"}`` as the tool's error result."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "internal",
        hint: str | None = None,
        cause: BaseException | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.hint = hint
        if cause is not None:
            self.__cause__ = cause


def format_tool_error(err: Any) -> str:
    """The text a raised tool error becomes in the model's tool result.

    - An exception without ``code``, ``hint`` or ``__cause__``: its message.
    - An exception with any of them (a ``ToolError``, or any exception that sets ``code``):
      JSON ``{message, name?, code?, hint?, cause?}``.
    - Anything else: its JSON when it has one, otherwise ``str(value)``."""
    if err is None:
        return "None"
    if isinstance(err, str):
        return err
    if isinstance(err, BaseException):
        code = getattr(err, "code", None)
        hint = getattr(err, "hint", None)
        cause = err.__cause__
        if code is None and hint is None and cause is None:
            return str(err) or type(err).__name__
        payload: dict[str, Any] = {"message": str(err)}
        name = type(err).__name__
        if name not in ("Exception", "ToolError"):
            payload["name"] = name
        if code is not None:
            payload["code"] = code
        if hint is not None:
            payload["hint"] = hint
        if cause is not None:
            payload["cause"] = str(cause) if isinstance(cause, BaseException) else cause
        try:
            return json.dumps(payload, default=str, ensure_ascii=False, separators=(",", ":"))
        except Exception:
            return str(err) or type(err).__name__
    try:
        return json.dumps(err, default=str, ensure_ascii=False, separators=(",", ":"))
    except Exception:
        return str(err)


@dataclass
class ToolDef:
    schema: dict[str, Any]
    trust_tier: str
    side_effect: str
    fn: Callable[[dict[str, Any], ToolContext], Any]
    timeout_s: float | None = None
    # Reads secrets or other sensitive data; the taint guard gates it in tainted runs.
    sensitive: bool = False
    # Exempt from the taint guard: the tool carries taint forward or only reaches the owner.
    taint_guard_exempt: bool = False
    business_key: Callable[[dict[str, Any]], str] | None = None


def _argument_type(annotation: Any) -> tuple[dict[str, Any], Callable[[Any], bool]]:
    primitives = {str: "string", int: "integer", bool: "boolean", float: "number", type(None): "null"}
    if annotation is float:
        return {"type": "number"}, lambda v: type(v) is int or (type(v) is float and math.isfinite(v))
    if annotation in primitives:
        return {"type": primitives[annotation]}, lambda v: type(v) is annotation
    origin, args = get_origin(annotation), get_args(annotation)
    if origin is list and args:
        item, valid = _argument_type(args[0])
        return {"type": "array", "items": item}, lambda v: isinstance(v, list) and all(map(valid, v))
    if origin is Literal and all(type(a) in primitives for a in args):
        return {"enum": list(args)}, lambda v: any(type(v) is type(a) and v == a for a in args)
    if origin in (types.UnionType, Union):
        choices = [_argument_type(a) for a in args]
        return {"anyOf": [s for s, _ in choices]}, lambda v: any(check(v) for _, check in choices)
    raise TypeError(f"Unsupported tool argument {annotation!r}. Use explicit parameters and an args dictionary.")


def _inferred_parameters(fn: Callable[..., Any], sig: inspect.Signature):
    hints = get_type_hints(fn)
    properties = {}
    checks = {}
    required = []
    for key, param in sig.parameters.items():
        if param.kind not in (param.POSITIONAL_OR_KEYWORD, param.KEYWORD_ONLY):
            raise TypeError(f"Tool argument {key} must accept a keyword value")
        if key == "ctx":
            continue
        if key not in hints:
            raise TypeError(f"Missing type annotation for tool argument {key}")
        properties[key], checks[key] = _argument_type(hints[key])
        if param.default is inspect.Parameter.empty:
            required.append(key)

    def validate(values: dict[str, Any]) -> None:
        for key in required:
            if key not in values:
                raise ToolError(f"Missing argument {key}", code="invalid_tool_arguments")
        for key, value in values.items():
            if key not in checks or not checks[key](value):
                raise ToolError(f"Invalid argument {key}", code="invalid_tool_arguments")

    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}, validate


def _takes_args_dict(fn: Callable[..., Any], sig: inspect.Signature) -> bool:
    """The explicit API passes one ``args`` dictionary, plus an optional ``ctx``."""
    params = [p for k, p in sig.parameters.items() if k != "ctx"]
    if len(params) != 1:
        return False
    annotation = get_type_hints(fn).get(params[0].name, inspect.Parameter.empty)
    return (
        params[0].name == "args"
        or annotation is inspect.Parameter.empty
        or annotation is dict
        or get_origin(annotation) is dict
    )


@overload
def tool(name: Callable[..., Any]) -> ToolDef: ...


@overload
def tool(
    name: str | None = None,
    description: str | None = None,
    parameters: dict[str, Any] | None = None,
    trust_tier: str = "host_trusted",
    side_effect: str = "write_irreversible",
    timeout_s: float | None = None,
    sensitive: bool = False,
    taint_guard_exempt: bool = False,
    business_key: Callable[[dict[str, Any]], str] | None = None,
) -> Callable[[Callable[..., Any]], ToolDef]: ...


def tool(
    name: str | Callable[..., Any] | None = None,
    description: str | None = None,
    parameters: dict[str, Any] | None = None,
    trust_tier: str = "host_trusted",
    side_effect: str = "write_irreversible",
    timeout_s: float | None = None,
    sensitive: bool = False,
    taint_guard_exempt: bool = False,
    business_key: Callable[[dict[str, Any]], str] | None = None,
) -> ToolDef | Callable[[Callable[..., Any]], ToolDef]:
    """Typed parameters define the schema, with or without a name. Pass ``parameters`` or take a
    single ``args`` dictionary for the explicit API.

    ``side_effect`` defaults to ``"write_irreversible"``, the strictest value: the taint guard then
    holds the call for approval in a tainted run, and an interrupted call is never retried blindly.
    Declare ``"read_only"`` for tools that only read."""
    if business_key is not None and side_effect != "write_irreversible":
        raise ValueError(f"business_key_requires_write_irreversible: {name}")

    def decorator(fn: Callable[..., Any]) -> ToolDef:
        sig = inspect.signature(fn)
        inferred = parameters is None and not _takes_args_dict(fn, sig)
        if inferred:
            schema, validate = _inferred_parameters(fn, sig)
        else:
            schema = parameters or {"type": "object", "properties": {}}
        tool_name = name if isinstance(name, str) else fn.__name__

        async def _invoke(args: dict[str, Any], ctx: ToolContext) -> Any:
            context = {"ctx": ctx} if "ctx" in sig.parameters else {}
            if inferred:
                validate(args)
                res = fn(**args, **context)
            else:
                res = fn(args, **context)
            if inspect.isawaitable(res):
                return await res
            return res

        return ToolDef(
            schema={
                "name": tool_name,
                "description": description if description is not None else inspect.getdoc(fn) or tool_name,
                "parameters": schema,
            },
            trust_tier=trust_tier,
            side_effect=side_effect,
            fn=_invoke,
            timeout_s=timeout_s,
            sensitive=sensitive,
            taint_guard_exempt=taint_guard_exempt,
            business_key=business_key,
        )

    return decorator(name) if callable(name) else decorator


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
    *,
    attachments: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    content = raw_result if isinstance(raw_result, str) else json.dumps(raw_result)
    raw_bytes = content.encode("utf-8")
    extra: dict[str, Any] = {"attachments": attachments} if attachments else {}
    if blob_store is not None and len(raw_bytes) > inline_limit_bytes:
        handle = await blob_store.put(tenant_id, raw_bytes)
        preview = raw_bytes[:512].decode("utf-8", errors="replace")
        return {
            "kind": "external",
            "call_id": call_id,
            "handle": {**handle, "preview": preview},
            "is_error": False,
            **extra,
        }
    return {
        "kind": "inline",
        "call_id": call_id,
        "content": content,
        "is_error": False,
        **extra,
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
        target = host_plan_delivery(
            {"op": "followup_time", "now_ms": ts, "delay_seconds": args.get("delay_seconds")}
        )
        if "invalid" in target:
            raise ValueError(f"invalid input: {target['invalid']}")
        rec = await store.upsert_timer(
            {
                "tenant_id": tenant_id,
                "agent_id": agent_id,
                "kind": "followup",
                "name": str(args["name"]),
                "cron_expr": None,
                "timezone": "UTC",
                "next_fire_at_ms": target["next_fire_at_ms"],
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
        ok = await store.cancel_followup(tenant_id, agent_id, str(args["name"]), now_fn())
        return json.dumps({"cancelled": ok})

    @tool(name="list_followups", description="List active follow-up and scheduled timers.", side_effect="read_only")
    async def list_followups(_: dict[str, Any]) -> str:
        return json.dumps(await store.list_timers(tenant_id, agent_id))

    @tool(
        name="notify_user",
        description="Queue an outbound notification via the Outbox (subject to Quiet Hours, dedupe, and rate caps).",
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
        taint_guard_exempt=True,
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


def build_approval_decisions(
    requests: list[dict[str, Any]],
    *,
    approved: bool,
    responder: str,
    reason: str | None = None,
    per_call: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """One decision per pending call, so the kernel never denies a call by omission."""
    try:
        plan = host_plan_subagent({
            "op": "approval", "requests": requests,
            "decision": {"approved": approved, "responder": responder, "reason": reason, "per_call": per_call},
        })
    except RuntimeError as exc:
        raise ValueError(str(exc)) from exc
    if plan["error"]:
        raise ValueError(plan["error"])
    return plan["resolution"]["decisions"]


def approval_resolution(
    suspension_kind: dict[str, Any] | None,
    *,
    approved: bool,
    responder: str,
    reason: str | None = None,
    per_call: dict[str, Any] | None = None,
    abort_turn_on_deny: bool = False,
) -> dict[str, Any]:
    """Build the resolution for an approval suspension, for :func:`resume_agent`."""
    kind = (suspension_kind or {}).get("kind")
    if kind != "approval":
        raise InvalidInput(
            f"not_an_approval: expected an approval suspension, got '{kind or 'none'}'", code="not_an_approval"
        )
    return {
        "kind": "approval",
        "decisions": build_approval_decisions(
            suspension_kind["requests"],
            approved=approved,
            responder=responder,
            reason=reason,
            per_call=per_call,
        ),
        "abort_turn_on_deny": abort_turn_on_deny,
    }


def child_runs_resolution(call_id: str, output: str, *, is_error: bool = False) -> dict[str, Any]:
    """Build the resolution for a ``child_runs`` suspension."""
    return {
        "kind": "child_runs_result",
        "call_id": call_id,
        "output": output,
        "is_error": is_error,
    }
