from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import json
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Iterable, Literal, cast

from .errors import DeepStrikeError
from .attachments import (
    hydrate_request_attachments,
    is_child_runs_pending,
    is_tool_result,
    offload_attachments,
    offload_config_attachments,
)
from .native import AgentStore, BlobStore, RunKernelHandle, host_plan_memory, host_plan_subagent, now_ms
from .providers import LLMProvider, ModelLookup, RecoveryPolicy, accepts_on_delta, provider_model_id, resolve_recovery
from .types import RunEvent, RunOutcome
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
        ctx.on_event(cast(RunEvent, out))
    except Exception:
        pass


ChildExecutionAction = Literal["acquire", "yield", "waiting"]


@dataclass
class DriveRunContext:
    tenant_id: str
    agent_id: str
    run_id: str
    provider: LLMProvider
    tools: ToolRegistry
    store: AgentStore | None = None
    #: Keep this run's decision history in ``store``; see ``AgentSpec.archive``.
    archive: bool = False
    recovery: RecoveryPolicy | None = None
    blob_store: BlobStore | None = None
    risk_classifier: Callable[[dict[str, Any]], Any] | None = None
    risk_classifier_timeout_s: float = 5.0
    default_tool_timeout_s: float | None = None
    max_run_wall_s: float | None = None
    on_event: Callable[[RunEvent], None] | None = None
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
    # A delegated run must still be authorized when work is dispatched. The check
    # may observe a newly tainted group or cancellation by another coordinator.
    check_child_authority: Callable[[], Awaitable[None]] | None = None
    interrupted_usage: dict[str, Any] | None = None
    # A Worker suspension commits and releases its lease in one transaction.
    before_commit_suspension: Callable[[], Awaitable[None]] | None = None
    # The delegated driver proves ownership independently of the parent lease.
    owner_id: str | None = None
    durable_child_runs: bool = False
    # Bind token grants and publication order before concurrent host calls fan out.
    prepare_batch: Callable[[list[dict[str, str]]], Awaitable[None]] | None = None
    delegation_cursor: Callable[[], int] | None = None
    delegation_pending: Callable[[], list[dict[str, Any]]] | None = None
    before_managed_wait: Callable[[], None] | None = None
    # A nested drive can release its execution permit while waiting for descendants.
    coordinate_child_execution: Callable[[ChildExecutionAction], Awaitable[None]] | None = None
    # Publish all admitted child outcomes before sealing a recorded parent.
    before_archive_terminal: Callable[[], Awaitable[None]] | None = None
    check_child_archive: Callable[[], None] | None = None


class DecisionArchiveError(DeepStrikeError):
    """A failed archive write must never become a child tool result."""

    code = "decision_archive_error"


def archive_store(enabled: bool, store: AgentStore | None, agent_id: str) -> AgentStore | None:
    """The store an archived run writes to, or None when the run is not archived."""
    if not enabled:
        return None
    if not all(callable(getattr(store, name, None)) for name in ("append_decision", "load_decision_trace")):
        raise DecisionArchiveError(
            f"decision_store_required: agent '{agent_id}' needs a store with append_decision and "
            "load_decision_trace. Pass store= to run_agent or use create_runtime(store=...).",
            code="decision_store_required",
        )
    return store


def check_archive(store: AgentStore | None, saved: dict[str, Any] | None) -> None:
    """A run saved with an archive must be continued with one."""
    if saved is not None:
        try:
            host_plan_subagent({
                "op": "archive_check", "metadata": (saved.get("config") or {}).get("host_metadata"),
                "enabled": store is not None,
            })
        except Exception as err:
            raise DecisionArchiveError(str(err)) from err


def _snapshot(kernel: RunKernelHandle, ctx: DriveRunContext, previous: str | None) -> dict[str, Any]:
    """Persist the delivered notice prefix with the parent state it affected."""
    saved = kernel.snapshot()
    if ctx.trigger_trust == "untrusted_external":
        config = saved["config"]
        config["host_metadata"] = {**(config.get("host_metadata") or {}), "trigger_trust": ctx.trigger_trust}
    if ctx.archive:
        config = saved["config"]
        config["host_metadata"] = {**(config.get("host_metadata") or {}), "decision_archive": True}
    if previous:
        config = saved["config"]
        config["host_metadata"] = {**(config.get("host_metadata") or {}), "model_cursor": previous}
    if ctx.durable_child_runs and ctx.delegation_cursor is not None:
        config = saved["config"]
        config["host_metadata"] = {
            **(config.get("host_metadata") or {}),
            "delegation_cursor": ctx.delegation_cursor(),
        }
        if ctx.delegation_pending is not None:
            config["host_metadata"]["delegation_pending"] = ctx.delegation_pending()
    return saved


def _needs_checkpoint(ctx: DriveRunContext, effects: list[dict[str, Any]]) -> bool:
    """Whether to checkpoint the kernel before dispatching ``effects``.

    A leased run is one the runtime retries if it is interrupted. Before such a run dispatches an
    irreversible tool, the kernel is checkpointed so the retry re-issues the same calls instead of
    asking the model again: the tool-effect journal only recognises a call by its id, and a model
    asked again names its calls anew.
    """
    if ctx.store is None:
        return False
    calls = []
    for env in effects:
        eff = env["effect"]
        if eff["type"] != "execute_tools":
            continue
        for c in eff["calls"]:
            name = c["call"]["name"]
            tool_def = ctx.tools.get(name)
            calls.append((name, tool_def is not None and tool_def.side_effect == "write_irreversible"))
    return host_plan_subagent({
        "op": "checkpoint", "durable_child": ctx.owner_id is not None,
        "leased": ctx.lease is not None, "durable_delegations": bool(ctx.durable_child_runs),
        "calls": calls,
    })["save"]


async def drive_run(
    ctx: DriveRunContext,
    *,
    config: dict[str, Any] | None = None,
    snapshot: dict[str, Any] | None = None,
    resume_input: dict[str, Any] | None = None,
    checkpoint: dict[str, Any] | None = None,
) -> RunOutcome:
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

    claim_approval = bool(ctx.lease and resume_input and snapshot
                          and (snapshot.get("config", {}).get("host_metadata") or {}).get("approval_claim"))
    previous = ((checkpoint or snapshot or {}).get("config", {}).get("host_metadata") or {}).get("model_cursor")
    replay = None
    pending = None
    archive = archive_store(ctx.archive, ctx.store, ctx.agent_id)
    check_archive(archive, checkpoint or snapshot)

    async def record(kind: str, data: dict[str, Any]) -> None:
        if ctx.ensure_active is not None:
            ctx.ensure_active()
        try:
            await archive.append_decision({
                "tenant_id": ctx.tenant_id, "agent_id": ctx.agent_id, "run_id": ctx.run_id,
                "kind": kind, "data": copy.deepcopy(data),
            })
        except Exception as err:
            raise DecisionArchiveError(str(err)) from err
        if ctx.ensure_active is not None:
            ctx.ensure_active()

    mode, lookup = resolve_recovery(ctx.provider, ctx.recovery)
    durable = ctx.store is not None and (ctx.owner_id is not None or ctx.lease is not None)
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
        if archive is not None:
            active = (snapshot.get("turn_settlement") or {}).get("active_suspension") or {}
            kind = active.get("kind") or {}
            if kind:
                await record("approval" if kind["kind"] == "approval" else "tool_resolution", {
                    "suspension_id": resume_input["suspension_id"], "kind": kind,
                    "resolution": resume_input["resolution"],
                })
    elif checkpoint is not None:
        metadata = checkpoint["config"].get("host_metadata") or {}
        if "model_decision" in metadata or "model_attempt" in metadata:
            host_plan_subagent({"op": "model_attempt_check", "metadata": metadata})
            metadata = dict(metadata)
            replay = metadata.pop("model_decision", None)
            pending = metadata.pop("model_attempt", None)
            checkpoint = {**checkpoint, "config": {**checkpoint["config"], "host_metadata": metadata}}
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
            if archive is not None:
                if ctx.before_archive_terminal is not None:
                    await ctx.before_archive_terminal()
                await record("terminal", {
                    "status": status, "output": done.get("output", ""), "usage": done.get("usage"),
                })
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
                **({"messages": kernel.conversation_messages(), "tainted": _is_tainted(ctx)}
                   if status == "completed" else {}),
            }

        if phase == "suspended":
            susp_eff = next((e["effect"] for e in effects if e["effect"]["type"] == "suspend"), None)
            if susp_eff is None:
                raise RuntimeError("kernel entered suspended phase without Suspend effect")
            snapshot = _snapshot(kernel, ctx, previous)
            if ctx.store is not None:
                kind_obj = susp_eff["kind"]
                metadata = kind_obj.get("metadata")
                managed = (
                    ctx.before_managed_wait is not None and kind_obj["kind"] == "child_runs"
                    and isinstance(metadata, dict) and "delegation_wait_v1" in metadata
                )
                if managed:
                    ctx.before_managed_wait()
                elif ctx.before_commit_suspension is not None:
                    await ctx.before_commit_suspension()
                    if ctx.delegation_pending is not None:
                        # An ordinary suspension cancelled unadmitted work.
                        snapshot["config"]["host_metadata"].pop("delegation_pending", None)
                if ctx.ensure_active is not None:
                    ctx.ensure_active()
                now = ctx.now_fn()
                follow_up_events: list[dict[str, Any]] = []
                if not managed and kind_obj.get("kind") == "child_runs":
                    follow_up_events = host_plan_subagent({
                        "op": "peer_dispatch", "tenant_id": ctx.tenant_id,
                        "suspension_id": susp_eff["suspension_id"], "kind": kind_obj,
                        "tainted": bool(ctx.tainted), "now_ms": now,
                    })
                commit_cmd: dict[str, Any] = {
                    "tenant_id": ctx.tenant_id,
                    "run_id": ctx.run_id,
                    "agent_id": ctx.agent_id,
                    "lease": ctx.lease,
                    **({"owner_id": ctx.owner_id} if ctx.owner_id is not None else {}),
                    "suspension_id": susp_eff["suspension_id"],
                    "kind": susp_eff["kind"],
                    "expires_at_ms": susp_eff.get("expires_at_ms"),
                    "snapshot": snapshot,
                    "acked_inbox_ids": ctx.acked_inbox_ids or [],
                    "approval_channel": ctx.approval_channel,
                    "tainted": bool(ctx.tainted),
                    "now_ms": now,
                }
                if managed:
                    dispatch = host_plan_subagent({"op": "wait_dispatch", "cmd": commit_cmd})
                    if dispatch is None:
                        raise RuntimeError("unleased_child_wait")
                    follow_up_events.append(dispatch)
                if follow_up_events:
                    commit_cmd["follow_up_inbox_events"] = follow_up_events
                try:
                    await ctx.store.commit_suspension(commit_cmd)
                except (Exception, asyncio.CancelledError):
                    ctx.interrupted_usage = snapshot["budget_used"]
                    raise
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

        call = blocking[0] if len(blocking) == 1 and blocking[0]["effect"]["type"] == "call_provider" else None
        if (replay is not None or pending is not None) and not call:
            raise RuntimeError("model_decision_mismatch")
        capture = None
        try:
            if call:
                request = {k: v for k, v in call["effect"].items() if k != "type"}
                scope = {"tenant_id": ctx.tenant_id, "agent_id": ctx.agent_id, "run_id": ctx.run_id,
                         "effect_id": call["effect_id"]}
                if durable or replay is not None or archive is not None:
                    capture = copy.deepcopy(request)
                prepared = None
                if replay is None and (durable or mode != "resend" or pending is not None):
                    prepared = host_plan_subagent({
                        "op": "model_prepare", "scope": scope, "request": request, "mode": mode, "saved": pending,
                        "model_id": provider_model_id(ctx.provider), "previous_digest": previous,
                    })
                    # Nothing has been sent yet, so a takeover can rebuild this request from the
                    # last checkpoint. Save here only to claim an approval; the send is saved later.
                    if durable and pending is None and claim_approval:
                        claim_approval = False
                        await _save_checkpoint(ctx, kernel, previous, attempt=prepared)
                    pending = None
                work = _dispatch_provider(ctx, kernel, scope, request, previous, replay, prepared, durable, lookup)
            else:
                if (claim_approval or _needs_checkpoint(ctx, blocking)) and ctx.store is not None:
                    claim_approval = False
                    await _save_checkpoint(ctx, kernel, previous)
                work = _dispatch_effects(ctx, blocking)
            cancelled_reason, inputs = await _await_with_interrupts(
                work,
                ctx.cancel_event,
                ctx.cancel_reason,
                wall_deadline,
                drain_cancelled=ctx.check_child_authority is not None,
            )
        except (Exception, asyncio.CancelledError):
            # The last provider turn has already been charged to the kernel even
            # if the Store fences off a subsequent tool before it can run.
            if ctx.check_child_authority is not None:
                ctx.interrupted_usage = kernel.snapshot()["budget_used"]
            raise
        if ctx.ensure_active is not None:
            ctx.ensure_active()
        if cancelled_reason is not None:
            step = kernel.step({"type": "cancel", "reason": cancelled_reason}, ctx.now_fn())
            continue

        if call:
            turn = inputs[0]["turn"]
            sent = inputs[0].pop("_sent", None)
            if capture is not None:
                receipt = replay if replay is not None else host_plan_subagent({
                    "op": "model_record", "previous_digest": previous, "scope": scope, "request": capture, "response": turn,
                    "model_id": provider_model_id(ctx.provider), "recorded_at_ms": ctx.now_fn(), "attempt": sent,
                })
                if durable and not replay:
                    await _save_checkpoint(ctx, kernel, previous, receipt)
                if ctx.ensure_active is not None:
                    ctx.ensure_active()
                if archive is not None:
                    await record("model", {"request": capture, "receipt": receipt})
                previous = receipt["digest"]
                turn = inputs[0]["turn"] = receipt["response"]
            event = {"run_id": ctx.run_id, "turn": kernel.turn(), "effect_id": call["effect_id"], "ts_ms": ctx.now_fn()}
            if replay:
                _emit(ctx, {**event, "type": "provider_replayed", "digest": replay["digest"]})
                replay = None
            else:
                usage = turn.get("usage") or {}
                _emit(ctx, {
                    **event, "type": "provider_result", "tool_call_count": len(turn.get("tool_calls") or []),
                    "input_tokens": usage.get("input_tokens"), "output_tokens": usage.get("output_tokens"),
                    "cache_read_tokens": usage.get("cache_read_tokens"), "cache_write_tokens": usage.get("cache_write_tokens"),
                })

        if ctx.check_child_archive is not None:
            ctx.check_child_archive()
        if archive is not None:
            for inp in inputs:
                if inp["type"] in ("tool_results", "resource_result"):
                    await record(inp["type"], inp)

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


async def _save_checkpoint(
    ctx: DriveRunContext, kernel: RunKernelHandle, previous: str | None, receipt: dict[str, Any] | None = None,
    *, attempt: dict[str, Any] | None = None,
) -> None:
    assert ctx.store is not None
    snapshot = _snapshot(kernel, ctx, previous)
    if receipt is not None:
        config = snapshot["config"]
        config["host_metadata"] = {**(config.get("host_metadata") or {}), "model_decision": receipt}
    elif attempt is not None:
        config = snapshot["config"]
        config["host_metadata"] = {**(config.get("host_metadata") or {}), "model_attempt": attempt}
    await ctx.store.save_run_checkpoint({
        "tenant_id": ctx.tenant_id, "run_id": ctx.run_id, "agent_id": ctx.agent_id,
        "tainted": bool(ctx.tainted), "snapshot": snapshot, "lease": ctx.lease,
        **({"owner_id": ctx.owner_id} if ctx.owner_id is not None else {}), "now_ms": ctx.now_fn(),
    })


async def _dispatch_provider(
    ctx: DriveRunContext, kernel: RunKernelHandle, scope: dict[str, str], request: dict[str, Any],
    previous: str | None, receipt: dict[str, Any] | None, attempt: dict[str, Any] | None, durable: bool,
    lookup: ModelLookup | None,
) -> list[dict[str, Any]]:
    """Ask the runtime whether to send, look up a previous send or use its response."""
    effect_id = scope["effect_id"]
    recovered = None
    sent = None
    estimated_retry_tokens = 0
    if receipt is not None:
        recovered = host_plan_subagent({
            "op": "model_replay", "previous_digest": previous, "scope": scope, "request": request, "receipt": receipt,
        })
    elif attempt is not None:
        plan = {"op": "model_dispatch", "attempt": attempt}
        if attempt["attempts"]:
            saved = kernel.snapshot()
            plan.update(max_tokens=saved["config"]["budget"].get("max_tokens"),
                        total_tokens=saved["budget_used"]["total_tokens"])
        dispatch = host_plan_subagent(plan)
        if dispatch["action"] == "lookup":
            if ctx.check_child_authority is not None:
                await ctx.check_child_authority()
            if ctx.ensure_active is not None:
                ctx.ensure_active()
            evidence = await lookup(copy.deepcopy(attempt)) if lookup else {"outcome": "pending"}
            if ctx.ensure_active is not None:
                ctx.ensure_active()
            dispatch = host_plan_subagent({**plan, "recovery": evidence})
        if dispatch["action"] == "recovered":
            recovered = dispatch["response"]
            sent = attempt
        elif dispatch["action"] == "send":
            sent = dispatch["attempt"]
            estimated_retry_tokens = dispatch["estimated_retry_tokens"]
        else:
            raise RuntimeError("model_request_pending")

    if recovered is None:
        request = await hydrate_request_attachments(request, ctx.blob_store)
    if ctx.check_child_authority is not None:
        await ctx.check_child_authority()
    if ctx.ensure_active is not None:
        ctx.ensure_active()
    if ctx.on_prepared_request is not None:
        ctx.on_prepared_request(copy.deepcopy(request))
    if recovered is not None:
        return [{"type": "provider_turn", "effect_id": effect_id, "turn": recovered, "_sent": sent}]

    complete = ctx.provider.complete
    args = [request]
    if sent is not None and sent["mode"] != "resend":
        keyed = getattr(ctx.provider, "complete_keyed", None)
        if keyed is not None:
            complete = keyed
            args.append(copy.deepcopy(sent))
        elif sent["mode"] == "reconcile":
            complete = getattr(ctx.provider, "complete_once", complete)
        else:
            raise RuntimeError("model_keyed_dispatch_required")

    frame = {"run_id": ctx.run_id, "turn": request["turn"], "effect_id": effect_id}

    def on_delta(delta: dict[str, Any]) -> None:
        _emit(ctx, {
            "type": "provider_delta", **frame, "delta": delta, "ts_ms": ctx.now_fn(),
        })

    kwargs = {"on_delta": on_delta} if ctx.on_event is not None and accepts_on_delta(complete) else {}
    if durable and sent is not None:
        await _save_checkpoint(ctx, kernel, previous, attempt=sent)
    _emit(ctx, {
        "type": "provider_called", **frame, "ts_ms": ctx.now_fn(),
        **({"attempts": sent["attempts"]} if sent is not None else {}),
        **({"estimated_retry_tokens": estimated_retry_tokens} if estimated_retry_tokens else {}),
    })
    if ctx.ensure_active is not None:
        ctx.ensure_active()
    turn = await complete(*args, **kwargs)
    return [{"type": "provider_turn", "effect_id": effect_id, "turn": turn, "_sent": sent}]


async def _dispatch_effects(ctx: DriveRunContext, effects: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A step can carry resource operations alongside one host tool batch."""
    if ctx.coordinate_child_execution is not None:
        for index, env in enumerate(effects):
            effect = env["effect"]
            if effect["type"] != "execute_tools":
                continue
            plan = host_plan_subagent({
                "op": "execution_batch", "calls": [auth["call"] for auth in effect["calls"]],
            })
            if any(plan["yield_for"]):
                # The permit belongs to the whole run. Drain other effects
                # before letting the tool batch lend it to a descendant.
                results = await _dispatch_batch(ctx, (
                    _dispatch_blocking(item["effect_id"], item["effect"], ctx)
                    for i, item in enumerate(effects) if i != index
                ))
                result = await _dispatch_blocking(env["effect_id"], effect, ctx, plan["yield_for"])
                results.insert(index, result)
                return results
    return await _dispatch_batch(ctx, (
        _dispatch_blocking(env["effect_id"], env["effect"], ctx) for env in effects
    ))


def _dispatch_batch(
    ctx: DriveRunContext, operations: Iterable[Awaitable[dict[str, Any]]],
) -> Awaitable[list[dict[str, Any]]]:
    if ctx.check_child_authority is None:
        return asyncio.gather(*operations)

    async def owned_batch() -> list[dict[str, Any]]:
        # A child cannot settle while a sibling effect is still unwinding.
        # gather's default behavior propagates only the first failure immediately.
        results = await asyncio.gather(*operations, return_exceptions=True)
        completed: list[dict[str, Any]] = []
        for result in results:
            if isinstance(result, BaseException):
                raise result
            completed.append(result)
        return completed

    return owned_batch()


async def _await_with_interrupts(
    coro: Any,
    cancel_event: asyncio.Event | None,
    cancel_reason: str,
    wall_deadline: float | None,
    *,
    drain_cancelled: bool = False,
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
        if drain_cancelled:
            # The coordinator bounds the drain and retains ownership on timeout.
            await asyncio.gather(work_task, return_exceptions=True)
        if cancel_task is not None and cancel_task in done:
            return _normalize_cancel_reason(cancel_reason), []
        return "timeout", []
    except BaseException:
        for t in waiters:
            if not t.done():
                t.cancel()
        if drain_cancelled and not work_task.done():
            await asyncio.gather(work_task, return_exceptions=True)
        raise


async def _dispatch_blocking(
    effect_id: str, effect: dict[str, Any], ctx: DriveRunContext, yield_for: list[bool] | None = None,
) -> dict[str, Any]:
    etype = effect["type"]
    if etype == "execute_tools":
        # Taint is judged per batch: a run tainted at batch start taints every call, and an untrusted
        # call taints the calls batched with it, whose results would share a context with its output.
        tainted_at_start = _is_tainted(ctx)
        calls = effect["calls"]
        if ctx.prepare_batch is not None:
            await ctx.prepare_batch([
                {"id": item["call"]["id"], "name": item["call"]["name"]} for item in calls
            ])
        untrusted = [_is_untrusted_call(c, ctx) for c in calls]
        untrusted_count = sum(untrusted)

        def run(indices: Iterable[int], *, waiting: bool = False) -> Awaitable[list[dict[str, Any]]]:
            return _dispatch_batch(ctx, (
                _execute_call(
                    calls[i], ctx, tainted_at_start or untrusted_count - int(untrusted[i]) > 0, waiting=waiting,
                )
                for i in indices
            ))

        if yield_for is None:
            results = await run(range(len(calls)))
        else:
            assert ctx.coordinate_child_execution is not None
            ordinary = [i for i, waits in enumerate(yield_for) if not waits]
            delegated = [i for i, waits in enumerate(yield_for) if waits]
            completed = dict(zip(ordinary, await run(ordinary)))
            await ctx.coordinate_child_execution("yield")
            completed.update(zip(delegated, await run(delegated, waiting=True)))
            await ctx.coordinate_child_execution("acquire")
            results = [completed[i] for i in range(len(calls))]
        return {"type": "tool_results", "effect_id": effect_id, "results": results}
    if etype == "resource_op":
        if ctx.check_child_authority is not None:
            await ctx.check_child_authority()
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
    auth_call: dict[str, Any], ctx: DriveRunContext, tainted_at_start: bool = False, *, waiting: bool = False,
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
    if ctx.check_child_authority is not None:
        if waiting:
            assert ctx.coordinate_child_execution is not None
            await ctx.coordinate_child_execution("waiting")
        else:
            await ctx.check_child_authority()
        if not tainted_at_start and _is_tainted(ctx):
            guarded = _taint_guard_defer(ctx, tool_def, auth_call, True)
            if guarded is not None:
                return guarded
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
    idempotency_key = None
    if tool_def.business_key is not None:
        if tool_def.side_effect != "write_irreversible":
            raise RuntimeError("business_key_requires_write_irreversible")
        if not use_journal or not callable(getattr(ctx.store, "begin_business_effect", None)):
            raise RuntimeError("business_effect_store_required")
        idempotency_key = host_plan_subagent({
            "op": "business_key", "tenant_id": ctx.tenant_id,
            "business_key": tool_def.business_key(copy.deepcopy(call["arguments"])),
        })
    elif tool_def.side_effect == "write_irreversible":
        idempotency_key = host_plan_subagent({
            "op": "effect_key", "tenant_id": ctx.tenant_id, "run_id": ctx.run_id, "call_id": cid,
        })
    if use_journal and ctx.store is not None:
        arguments = call["arguments"]
        intent = {
            "tenant_id": ctx.tenant_id,
            "run_id": ctx.run_id,
            "call_id": cid,
            "tool_name": name,
            "args_sha256": host_plan_subagent({"op": "tool_digest", "arguments": arguments})["digest"],
            "side_effect": tool_def.side_effect,
            "lease": ctx.lease,
            **({"owner_id": ctx.owner_id} if ctx.owner_id is not None else {}),
            "now_ms": ctx.now_fn(),
        }
        if tool_def.business_key is None and ctx.owner_id is None and arguments:
            legacy = hashlib.sha256(
                json.dumps(arguments, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            if legacy != intent["args_sha256"]:
                intent["legacy_args_sha256"] = legacy
        if tool_def.business_key is not None:
            outcome = await ctx.store.begin_business_effect({**intent, "business_key_hash": idempotency_key})
        else:
            outcome = await ctx.store.begin_tool_effect(intent)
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

    # Cancellation can win while the Store acknowledges an irreversible intent.
    # Leave the intent in the journal if execution rights have since been revoked.
    if ctx.check_child_authority is not None:
        if use_journal:
            await ctx.check_child_authority()
            guarded = _taint_guard_defer(ctx, tool_def, auth_call, _is_tainted(ctx))
            if guarded is not None:
                return guarded
        elif ctx.cancel_event is not None and ctx.cancel_event.is_set():
            raise asyncio.CancelledError

    # A root worker may lose its lease while the store records the intent.
    if ctx.ensure_active is not None:
        ctx.ensure_active()
    timeout_s = tool_def.timeout_s if tool_def.timeout_s is not None else ctx.default_tool_timeout_s
    tool_returned = False
    try:
        def _mark_tainted() -> None:
            ctx.tainted = True

        coro = tool_def.fn(
            call["arguments"],
            {
                "run_id": ctx.run_id,
                "call_id": cid,
                **({"idempotency_key": idempotency_key} if idempotency_key else {}),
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
        tool_returned = True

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
                    **({"owner_id": ctx.owner_id} if ctx.owner_id is not None else {}),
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
        if use_journal and tool_returned:
            raise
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
    except (asyncio.CancelledError, DecisionArchiveError):
        raise
    except Exception as err:
        # Encoding or persisting a receipt can fail after the tool succeeded.
        # Leave the intent for reconciliation, never replace it with a tool error.
        if use_journal and tool_returned:
            raise
        content = format_tool_error(err)
        code = getattr(err, "code", None)
        unknown = idempotency_key and host_plan_subagent({
            "op": "effect_error", "call_id": cid, "tool_name": name, "error": content,
            "code": code if isinstance(code, str) else None,
        })
        failed = unknown or {
            "kind": "inline",
            "call_id": cid,
            "content": content,
            "is_error": True,
            "error_kind": "recoverable",
        }
        if use_journal and ctx.store is not None and not unknown:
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
                    **({"owner_id": ctx.owner_id} if ctx.owner_id is not None else {}),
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
                "effect_outcome": ("in_flight_unknown" if unknown else "proceed") if use_journal else None,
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
            decision = None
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
                if decision is None:
                    raise ValueError("missing memory proposal decision")
            plan = host_plan_memory({"op": "proposal", "tainted": ctx.tainted, "decision": decision})
            persist = plan.pop("persist")
            result = {"op": "memory_proposed", "call_id": cid, **plan}
            if not persist:
                return result
            if ctx.store is None:
                return {"op": "error", "call_id": cid, "message": "AgentStore not configured"}
            if ctx.ensure_active is not None:
                ctx.ensure_active()
            task = asyncio.current_task()
            if (ctx.cancel_event is not None and ctx.cancel_event.is_set()) or (
                task and hasattr(task, "cancelling") and task.cancelling()
            ):
                return {"op": "error", "call_id": cid, "message": "cancelled"}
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
                    "owner_id": ctx.owner_id,
                    "now_ms": ctx.now_fn(),
                }
            )
            return {**result, "record_id": doc["id"]}
        return {"op": "error", "call_id": cid, "message": f"unknown resource_op '{kind}'"}
    except Exception as err:
        return {"op": "error", "call_id": cid, "message": str(err)}
