from __future__ import annotations

import asyncio
import os
import uuid
from dataclasses import dataclass
from typing import Any, AsyncIterator, Callable

from .attachments import child_runs_pending, offload_payload_attachments
from .driver import DriveRunContext, drive_run
from .native import (
    AgentStore,
    BlobStore,
    LocalFsBlobStore,
    SqliteAgentStore,
    host_derive_wakeup_run_id,
    host_merge_outbox_policy,
    now_ms,
)
from .providers import LLMProvider
from .subagents import SubagentCoordinator, create_subagent_tools
from .tools import (
    ToolDef,
    ToolRegistry,
    approval_resolution,
    build_approval_decisions,
    child_runs_resolution,
    tool,
)
from .worker import AlwaysOnWorker, BackgroundErrorHandler, report_background_error


@dataclass(frozen=True)
class LocalStorage:
    data_dir: str
    store: SqliteAgentStore
    blob_store: LocalFsBlobStore


def open_local_storage(data_dir: str) -> LocalStorage:
    """Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions."""
    os.makedirs(data_dir, exist_ok=True)
    return LocalStorage(
        data_dir=data_dir,
        store=SqliteAgentStore.open(os.path.join(data_dir, "agent.db")),
        blob_store=LocalFsBlobStore(os.path.join(data_dir, "blobs")),
    )


class AgentSpec:
    """Pure, stateless Agent specification holding NO store, blob_store, or filesystem paths."""

    def __init__(
        self,
        *,
        id: str | None = None,
        description: str | None = None,
        model: LLMProvider,
        system_prompt: str = "You are a helpful assistant.",
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        skills: list[dict[str, Any]] | None = None,
        governance: dict[str, Any] | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        risk_classifier_timeout_s: float = 5.0,
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        max_turns: int | None = None,
        inline_limit_bytes: int = 8192,
        schedules: list[dict[str, Any]] | None = None,
        outbox_policy: dict[str, Any] | None = None,
        deliver: Callable[[dict[str, Any]], Any] | None = None,
        should_wake: Callable[[dict[str, Any]], Any] | None = None,
        poll_control: Callable[[dict[str, Any]], Any] | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        subagent_policy: dict[str, Any] | None = None,
        subagents: list[AgentSpec] | None = None,
        delegation: dict[str, Any] | None = None,
    ) -> None:
        self.id = id or "default-agent"
        self.description = description
        self.model = model
        self.system_prompt = system_prompt
        self.directives = list(directives or [])
        self.tools = list(tools or [])
        self.registry = ToolRegistry(self.tools)
        self.skills = list(skills or [])
        self.governance = governance
        self.risk_classifier = risk_classifier
        self.risk_classifier_timeout_s = risk_classifier_timeout_s
        self.default_tool_timeout_s = default_tool_timeout_s
        self.max_run_wall_s = max_run_wall_s
        self.on_event = on_event
        self.max_turns = max_turns
        self.inline_limit_bytes = inline_limit_bytes
        self.schedules = list(schedules or [])
        self.outbox_policy = host_merge_outbox_policy(outbox_policy)
        self.deliver = deliver
        self.should_wake = should_wake
        self.poll_control = poll_control
        self.on_memory_proposal = on_memory_proposal
        self.subagent_policy = subagent_policy
        self.subagents = list(subagents or [])
        self.delegation = delegation

    async def run(
        self,
        goal: str,
        *,
        run_id: str | None = None,
        tenant_id: str = "default",
        ts_ms: int | None = None,
        store: AgentStore | None = None,
        blob_store: BlobStore | None = None,
        cancel_event: asyncio.Event | None = None,
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        history: list[dict[str, Any]] | None = None,
        attachments: list[dict[str, Any]] | None = None,
        poll_control: Callable[[dict[str, Any]], Any] | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
    ) -> dict[str, Any]:
        return await run_agent(
            self,
            goal,
            history=history,
            attachments=attachments,
            run_id=run_id,
            tenant_id=tenant_id,
            ts_ms=ts_ms,
            store=store,
            blob_store=blob_store,
            cancel_event=cancel_event,
            default_tool_timeout_s=default_tool_timeout_s,
            max_run_wall_s=max_run_wall_s,
            on_event=on_event,
            poll_control=poll_control,
            on_memory_proposal=on_memory_proposal,
        )


def define_agent(**kwargs: Any) -> AgentSpec:
    return AgentSpec(**kwargs)


def _run_context(
    agent: AgentSpec,
    run_id: str,
    *,
    tenant_id: str,
    ts_ms: int | None,
    store: AgentStore | None,
    blob_store: BlobStore | None,
    cancel_event: asyncio.Event | None = None,
    default_tool_timeout_s: float | None = None,
    max_run_wall_s: float | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
    lineage: dict[str, Any] | None = None,
    on_prepared_request: Callable[[dict[str, Any]], Any] | None = None,
    registry: ToolRegistry | None = None,
) -> DriveRunContext:
    spec_cb = agent.on_event
    opt_cb = on_event
    if spec_cb is not None and opt_cb is not None:
        def _combined(ev: dict[str, Any]) -> None:
            spec_cb(ev)
            opt_cb(ev)
        merged_cb: Callable[[dict[str, Any]], None] | None = _combined
    else:
        merged_cb = opt_cb or spec_cb

    return DriveRunContext(
        tenant_id=tenant_id,
        agent_id=agent.id,
        run_id=run_id,
        provider=agent.model,
        tools=registry if registry is not None else agent.registry,
        store=store,
        blob_store=blob_store,
        risk_classifier=agent.risk_classifier,
        risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
        default_tool_timeout_s=(
            default_tool_timeout_s
            if default_tool_timeout_s is not None
            else agent.default_tool_timeout_s
        ),
        max_run_wall_s=max_run_wall_s if max_run_wall_s is not None else agent.max_run_wall_s,
        on_event=merged_cb,
        trigger_trust=trigger_trust,
        tainted=trigger_trust == "untrusted_external",
        inline_limit_bytes=agent.inline_limit_bytes,
        now_fn=(lambda: ts_ms) if ts_ms is not None else now_ms,
        cancel_event=cancel_event,
        poll_control=poll_control if poll_control is not None else agent.poll_control,
        on_memory_proposal=on_memory_proposal if on_memory_proposal is not None else agent.on_memory_proposal,
        lineage=lineage,
        on_prepared_request=on_prepared_request,
    )


async def run_agent(
    agent: AgentSpec,
    goal: str,
    *,
    run_id: str | None = None,
    tenant_id: str = "default",
    ts_ms: int | None = None,
    store: AgentStore | None = None,
    blob_store: BlobStore | None = None,
    cancel_event: asyncio.Event | None = None,
    default_tool_timeout_s: float | None = None,
    max_run_wall_s: float | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    history: list[dict[str, Any]] | None = None,
    attachments: list[dict[str, Any]] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
    lineage: dict[str, Any] | None = None,
    initial_knowledge: list[dict[str, Any]] | None = None,
    memory_index: list[dict[str, Any]] | None = None,
    memory_writes_enabled: bool | None = None,
    on_prepared_request: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Execute a bounded single run.

    ``history`` is the conversation so far, oldest first; the run continues from it. A ``tool``
    message must answer a tool call of the assistant message before it. ``attachments`` are the
    goal's attachments, such as images the user sent with it (see :func:`attachment`).

    ``trigger_trust`` says where the goal came from. ``"untrusted_external"`` (a web page, an
    email, another system's message) marks the run tainted: the risk classifier gets
    ``trigger_trust`` and ``tainted``, and checkpoints record the taint. Pass the same value to
    :func:`resume_agent`.

    If the run suspends (for example on an approval), the outcome carries ``snapshot``.
    Without a ``store`` the SDK keeps no copy: persist ``outcome["snapshot"]`` yourself
    and continue the run with :func:`resume_agent`.
    """
    rid = run_id or f"run-{uuid.uuid4().hex}"
    base_ctx = _run_context(
        agent,
        rid,
        tenant_id=tenant_id,
        ts_ms=ts_ms,
        store=store,
        blob_store=blob_store,
        cancel_event=cancel_event,
        default_tool_timeout_s=default_tool_timeout_s,
        max_run_wall_s=max_run_wall_s,
        on_event=on_event,
        trigger_trust=trigger_trust,
        poll_control=poll_control,
        on_memory_proposal=on_memory_proposal,
        lineage=lineage,
        on_prepared_request=on_prepared_request,
    )

    coordinator: SubagentCoordinator | None = None
    registry = agent.registry
    if agent.subagents:
        coordinator = SubagentCoordinator(
            agents=agent.subagents,
            parent_run_id=rid,
            parent_agent_id=agent.id,
            tenant_id=tenant_id,
            group_id=(lineage or {}).get("group_id") or f"grp:{rid}",
            depth=int((lineage or {}).get("depth", 0)),
            tainted=base_ctx.tainted,
            store=store,
            blob_store=blob_store,
            on_event=base_ctx.on_event,
            parent_cancel_event=cancel_event,
            delegation=agent.delegation,
            now_fn=base_ctx.now_fn,
        )
        registry = ToolRegistry([*agent.tools, *create_subagent_tools(coordinator)])
        base_ctx.tools = registry
        user_poll = base_ctx.poll_control
        user_prep = base_ctx.on_prepared_request

        async def _merged_poll(info: dict[str, Any]) -> list[dict[str, Any]]:
            cmds: list[dict[str, Any]] = []
            if user_poll is not None:
                import inspect as _inspect
                res = user_poll(info)
                if _inspect.isawaitable(res):
                    res = await res
                if res:
                    cmds.extend(res)
            cmds.extend(coordinator.drain_notices())
            return cmds

        def _merged_prep(req: dict[str, Any]) -> None:
            coordinator.record_parent_request(req)
            if user_prep is not None:
                user_prep(req)

        base_ctx.poll_control = _merged_poll
        base_ctx.on_prepared_request = _merged_prep

    cfg: dict[str, Any] = {
        "run_id": rid,
        "goal": goal,
        **({"goal_attachments": attachments} if attachments else {}),
        **({"history": history} if history else {}),
        "system_prompt": agent.system_prompt,
        "directives": agent.directives,
        **({"initial_knowledge": initial_knowledge} if initial_knowledge else {}),
        **({"memory_index": memory_index} if memory_index else {}),
        **({"memory_writes_enabled": memory_writes_enabled} if memory_writes_enabled is not None else {}),
        "skills": agent.skills,
        "tools": registry.schemas(),
    }
    if agent.governance is not None:
        cfg["governance"] = agent.governance
    if agent.max_turns:
        cfg["budget"] = {"max_turns": agent.max_turns}
    try:
        return await drive_run(base_ctx, config=cfg)
    finally:
        if coordinator is not None:
            coordinator.cancel_all("parent_finished")


async def stream_agent(
    agent: AgentSpec,
    goal: str,
    *,
    run_id: str | None = None,
    tenant_id: str = "default",
    ts_ms: int | None = None,
    store: AgentStore | None = None,
    blob_store: BlobStore | None = None,
    cancel_event: asyncio.Event | None = None,
    default_tool_timeout_s: float | None = None,
    max_run_wall_s: float | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    history: list[dict[str, Any]] | None = None,
    attachments: list[dict[str, Any]] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """Yield live RunEvent dicts from a single agent run (ending with run_finished or suspended)."""
    queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

    def _push(ev: dict[str, Any]) -> None:
        if on_event is not None:
            on_event(ev)
        queue.put_nowait(ev)

    async def _runner() -> None:
        try:
            await run_agent(
                agent,
                goal,
                run_id=run_id,
                tenant_id=tenant_id,
                ts_ms=ts_ms,
                store=store,
                blob_store=blob_store,
                cancel_event=cancel_event,
                default_tool_timeout_s=default_tool_timeout_s,
                max_run_wall_s=max_run_wall_s,
                on_event=_push,
                history=history,
                attachments=attachments,
                trigger_trust=trigger_trust,
                poll_control=poll_control,
                on_memory_proposal=on_memory_proposal,
            )
        finally:
            await queue.put(None)

    task = asyncio.create_task(_runner())
    try:
        while True:
            item = await queue.get()
            if item is None:
                break
            yield item
        await task
    finally:
        if not task.done():
            task.cancel()


async def resume_agent(
    agent: AgentSpec,
    *,
    run_id: str,
    snapshot: dict[str, Any],
    suspension_id: str,
    resolution: dict[str, Any],
    tenant_id: str = "default",
    ts_ms: int | None = None,
    store: AgentStore | None = None,
    blob_store: BlobStore | None = None,
    cancel_event: asyncio.Event | None = None,
    default_tool_timeout_s: float | None = None,
    max_run_wall_s: float | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Continue a run suspended by :func:`run_agent`, from the snapshot its outcome returned.

    For approvals, build ``resolution`` with :func:`approval_resolution`.
    """
    return await drive_run(
        _run_context(
            agent,
            run_id,
            tenant_id=tenant_id,
            ts_ms=ts_ms,
            store=store,
            blob_store=blob_store,
            cancel_event=cancel_event,
            default_tool_timeout_s=default_tool_timeout_s,
            max_run_wall_s=max_run_wall_s,
            on_event=on_event,
            trigger_trust=trigger_trust,
            poll_control=poll_control,
            on_memory_proposal=on_memory_proposal,
        ),
        snapshot=snapshot,
        resume_input={"type": "suspension_resolved", "suspension_id": suspension_id, "resolution": resolution},
    )


async def list_unresolved_tool_effects(
    store: AgentStore,
    *,
    tenant_id: str = "default",
    run_id: str | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Irreversible tool calls whose outcome no attempt recorded: the worker died, or the tool
    timed out, while the call ran. A retry of such a call tells the model the outcome is unknown.
    Check the external system, then record what happened with :func:`resolve_tool_effect`.
    The store must implement ``list_tool_effects``."""
    lister = getattr(store, "list_tool_effects", None)
    if lister is None:
        raise TypeError("this AgentStore does not implement list_tool_effects")
    return await lister(
        {"tenant_id": tenant_id, "run_id": run_id, "status": "intent", "limit": limit}
    )


async def resolve_tool_effect(
    store: AgentStore,
    *,
    run_id: str,
    call_id: str,
    outcome: str,
    content: str,
    tenant_id: str = "default",
    now: int | None = None,
) -> None:
    """Record the outcome (``committed`` or ``failed``) of an irreversible call that
    :func:`list_unresolved_tool_effects` returned. A later retry of the call replays ``content``
    (as an error when the outcome is ``failed``) instead of reporting an unknown outcome.
    Replaces any outcome already recorded for the call."""
    if outcome not in ("committed", "failed"):
        raise ValueError(f"outcome must be 'committed' or 'failed', got {outcome!r}")
    failed = outcome == "failed"
    envelope: dict[str, Any] = {
        "kind": "inline",
        "call_id": call_id,
        "content": content,
        "is_error": failed,
    }
    if failed:
        envelope["error_kind"] = "recoverable"
    await store.finish_tool_effect(
        {
            "tenant_id": tenant_id,
            "run_id": run_id,
            "call_id": call_id,
            "status": outcome,
            "result_envelope_json": envelope,
            "lease": None,
            "now_ms": now if now is not None else now_ms(),
        }
    )


class MountedAgentHandle:
    """Mounted Always-On handle managed by an AgentRuntime; does not expose storage objects."""

    def __init__(
        self,
        *,
        agent_id: str,
        tenant_id: str,
        store: AgentStore,
        worker: AlwaysOnWorker,
        schedules: list[dict[str, Any]],
        now_fn: Callable[[], int],
        on_wake: Callable[[], None] | None = None,
        blob_store: BlobStore | None = None,
    ) -> None:
        self.agent_id = agent_id
        self.tenant_id = tenant_id
        self._store = store
        self._blob_store = blob_store
        self.worker = worker
        self._schedules = schedules
        self._schedules_registered = False
        self._schedules_lock = asyncio.Lock()
        self._now_fn = now_fn
        self._on_wake = on_wake

    async def push_inbox(
        self,
        *,
        source: str,
        payload: Any,
        kind: str = "event",
        dedupe_key: str | None = None,
        coalesce_key: str | None = None,
        priority: int = 50,
    ) -> dict[str, Any]:
        ts = self._now_fn()
        res = await self._store.push_inbox(
            {
                "tenant_id": self.tenant_id,
                "agent_id": self.agent_id,
                "source": source,
                "kind": kind,
                "dedupe_key": dedupe_key,
                "coalesce_key": coalesce_key,
                "priority": priority,
                "payload_json": await offload_payload_attachments(payload, self.tenant_id, self._blob_store),
                "available_at_ms": ts,
                "now_ms": ts,
            }
        )
        if self._on_wake is not None:
            self._on_wake()
        return res

    async def resolve_approval(
        self,
        suspension_id: str,
        *,
        approved: bool,
        responder: str,
        reason: str | None = None,
        per_call: dict[str, Any] | None = None,
        abort_turn_on_deny: bool = False,
    ) -> dict[str, Any]:
        """Resolve an approval suspension in one step."""
        loaded = await self._store.load_suspension(self.tenant_id, suspension_id)
        if loaded is None:
            raise RuntimeError(f"No suspended run for '{suspension_id}'")
        kind_obj = loaded["kind"]
        if kind_obj["kind"] != "approval":
            raise RuntimeError(f"Suspension '{suspension_id}' is not an approval")
        decisions = build_approval_decisions(
            kind_obj["requests"],
            approved=approved,
            responder=responder,
            reason=reason,
            per_call=per_call,
        )
        ts = self._now_fn()
        res = await self._store.push_inbox(
            {
                "tenant_id": self.tenant_id,
                "agent_id": self.agent_id,
                "source": "approval",
                "kind": "suspension_resolved",
                "dedupe_key": f"resolve:{suspension_id}",
                "priority": 90,
                "payload_json": {
                    "suspension_id": suspension_id,
                    "run_id": loaded["run_id"],
                    "decisions": decisions,
                    "abort_turn_on_deny": abort_turn_on_deny,
                },
                "available_at_ms": ts,
                "now_ms": ts,
            }
        )
        if self._on_wake is not None:
            self._on_wake()
        return res

    async def _ensure_schedules(self) -> None:
        if self._schedules_registered or not self._schedules:
            return
        async with self._schedules_lock:
            if self._schedules_registered:
                return
            for s in self._schedules:
                await self._store.upsert_timer(
                    {
                        "tenant_id": self.tenant_id,
                        "agent_id": self.agent_id,
                        "kind": "cron",
                        "name": s["name"],
                        "cron_expr": s["cron"],
                        "timezone": s.get("timezone", "UTC"),
                        "next_fire_at_ms": None,
                        "missed_policy": "coalesce",
                        "payload_json": {"goal": s["goal"]},
                        "created_by": "host",
                        "now_ms": self._now_fn(),
                    }
                )
            self._schedules_registered = True

    async def tick_once(self, now_override: int | None = None) -> dict[str, Any]:
        await self._ensure_schedules()
        return await self.worker.tick_once(now_override)

    async def start(self) -> None:
        await self._ensure_schedules()
        self.worker.start()

    def stop(self) -> None:
        self.worker.stop()


class AgentRuntime:
    """Stateful host container owning storage adapters and hosting one or more stateless Agents."""

    def __init__(
        self,
        *,
        store: AgentStore,
        blob_store: BlobStore | None = None,
        tenant_id: str = "default",
        poll_interval_s: float = 0.5,
        max_concurrent_runs: int = 4,
        shared_memory_agent_id: str | None = None,
        now_fn: Callable[[], int] = now_ms,
        on_error: BackgroundErrorHandler | None = None,
    ) -> None:
        """``on_error(err, info)`` is called when the scheduler (:meth:`start`) or a mounted
        agent's loop fails: polling the store, running a wakeup, or delivering an outbox message.
        The scheduler keeps going either way."""
        self._on_error = on_error
        self.store = store
        self.blob_store = blob_store
        self.tenant_id = tenant_id
        self._poll_interval_s = poll_interval_s
        self._max_concurrent_runs = max(1, max_concurrent_runs)
        self._shared_memory_agent_id = shared_memory_agent_id
        self._now_fn = now_fn
        self._mounted: dict[str, MountedAgentHandle] = {}
        self._agent_descriptions: dict[str, str] = {}
        self._pending_peer_dispatches: dict[str, dict[str, dict[str, Any]]] = {}
        self._peer_reply_targets: dict[str, dict[str, str]] = {}
        self._scheduler_worker_id = f"runtime-{uuid.uuid4().hex[:8]}"
        self._scheduler_running = False
        self._scheduler_task: asyncio.Task[None] | None = None
        self._wake_event = asyncio.Event()
        self._active_tasks: set[asyncio.Task[None]] = set()

    def notify_wakeup(self) -> None:
        self._wake_event.set()

    def mount(self, agent: AgentSpec) -> MountedAgentHandle:
        if agent.id in self._mounted:
            raise ValueError(f"Agent '{agent.id}' is already mounted on this runtime")
        self._agent_descriptions[agent.id] = (
            agent.description or agent.system_prompt[:120] or "Persistent peer agent"
        )

        async def _on_child_runs_suspended(info: dict[str, Any]) -> None:
            by_call = self._pending_peer_dispatches.get(info["run_id"])
            if not by_call or info["call_id"] not in by_call:
                return
            pending = by_call.pop(info["call_id"])
            if not by_call:
                self._pending_peer_dispatches.pop(info["run_id"], None)
            payload = {**pending["payload"], "reply_to_suspension_id": info["suspension_id"]}
            pushed = await self.store.push_inbox(
                {
                    "tenant_id": self.tenant_id,
                    "agent_id": pending["target_agent_id"],
                    "source": "agent",
                    "kind": "peer_request",
                    "dedupe_key": pending["dedupe_key"],
                    "priority": 70,
                    "payload_json": payload,
                    "available_at_ms": self._now_fn(),
                    "now_ms": self._now_fn(),
                }
            )
            peer_run_id = host_derive_wakeup_run_id(
                {
                    "lease": {
                        "tenant_id": self.tenant_id,
                        "agent_id": pending["target_agent_id"],
                        "worker_id": "",
                        "generation": 0,
                        "expires_at_ms": 0,
                    },
                    "primary": {
                        "id": pushed["event_id"],
                        "tenant_id": self.tenant_id,
                        "agent_id": pending["target_agent_id"],
                        "source": "agent",
                        "kind": "peer_request",
                        "priority": 70,
                        "payload_json": payload,
                        "status": "queued",
                        "attempts": 0,
                        "max_attempts": 5,
                        "available_at_ms": 0,
                        "created_at_ms": 0,
                    },
                    "coalesced_items": [],
                    "coalesced_count": 1,
                }
            )
            self._peer_reply_targets[peer_run_id] = {
                "reply_to_agent_id": agent.id,
                "reply_to_suspension_id": info["suspension_id"],
                "reply_to_call_id": info["call_id"],
            }
            self.notify_wakeup()

        async def _on_wakeup_complete(batch: dict[str, Any], outcome: dict[str, Any]) -> None:
            mapped = self._peer_reply_targets.pop(outcome["run_id"], None)
            p = batch["primary"].get("payload_json")
            p = p if isinstance(p, dict) else {}
            reply_to_agent = (mapped or {}).get("reply_to_agent_id") or p.get("reply_to_agent_id")
            reply_to_susp = (mapped or {}).get("reply_to_suspension_id") or p.get("reply_to_suspension_id")
            reply_to_call = (mapped or {}).get("reply_to_call_id") or p.get("reply_to_call_id")
            if reply_to_agent and reply_to_susp and reply_to_call:
                await self.resolve_child_runs(
                    str(reply_to_agent),
                    str(reply_to_susp),
                    str(reply_to_call),
                    str(outcome.get("output") or outcome.get("reason") or ""),
                    is_error=outcome.get("status") != "completed",
                )

        shared_mem = (agent.delegation or {}).get("shared_memory_agent_id") or self._shared_memory_agent_id
        worker = AlwaysOnWorker(
            tenant_id=self.tenant_id,
            agent_id=agent.id,
            store=self.store,
            blob_store=self.blob_store,
            provider=agent.model,
            system_prompt=agent.system_prompt,
            directives=agent.directives,
            tools=agent.tools,
            skills=agent.skills,
            governance=agent.governance,
            outbox_policy=agent.outbox_policy,
            risk_classifier=agent.risk_classifier,
            risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
            default_tool_timeout_s=agent.default_tool_timeout_s,
            max_run_wall_s=agent.max_run_wall_s,
            max_turns=agent.max_turns,
            inline_limit_bytes=agent.inline_limit_bytes,
            on_event=agent.on_event,
            poll_control=agent.poll_control,
            on_memory_proposal=agent.on_memory_proposal,
            subagents=agent.subagents,
            delegation=agent.delegation,
            shared_memory_agent_id=shared_mem,
            on_child_runs_suspended=_on_child_runs_suspended,
            on_wakeup_complete=_on_wakeup_complete,
            should_wake=agent.should_wake,
            deliver=agent.deliver,
            poll_interval_s=self._poll_interval_s,
            now_fn=self._now_fn,
            on_error=self._on_error,
        )
        handle = MountedAgentHandle(
            agent_id=agent.id,
            tenant_id=self.tenant_id,
            store=self.store,
            worker=worker,
            schedules=agent.schedules,
            now_fn=self._now_fn,
            on_wake=self.notify_wakeup,
            blob_store=self.blob_store,
        )
        self._mounted[agent.id] = handle
        return handle

    def get(self, agent_id: str) -> MountedAgentHandle | None:
        return self._mounted.get(agent_id)

    async def resolve_child_runs(
        self,
        agent_id: str,
        suspension_id: str,
        call_id: str,
        output: str,
        *,
        is_error: bool = False,
    ) -> dict[str, Any]:
        ts = self._now_fn()
        res = await self.store.push_inbox(
            {
                "tenant_id": self.tenant_id,
                "agent_id": agent_id,
                "source": "agent",
                "kind": "suspension_resolved",
                "dedupe_key": f"child_res:{suspension_id}",
                "priority": 90,
                "payload_json": {
                    "suspension_id": suspension_id,
                    "child_runs_result": {
                        "call_id": call_id,
                        "output": output,
                        "is_error": is_error,
                    },
                },
                "available_at_ms": ts,
                "now_ms": ts,
            }
        )
        self.notify_wakeup()
        return res

    def create_team_tools(
        self,
        caller_agent_id: str,
        *,
        peers: list[dict[str, str]] | None = None,
        group_id: str | None = None,
        tainted: bool = False,
    ) -> list[ToolDef]:
        import json as _json

        peer_desc = "\n".join(
            f"- {p['id']}: {p.get('description') or self._agent_descriptions.get(p['id'], 'Peer agent')}"
            for p in (peers or [])
        )
        peer_hint = f"\nPeers:\n{peer_desc}" if peer_desc else ""

        @tool(
            name="send_to_peer",
            description=f"Send an asynchronous fire-and-forget message to a peer agent's Inbox.{peer_hint}",
            parameters={
                "type": "object",
                "properties": {"agent_id": {"type": "string"}, "message": {"type": "string"}},
                "required": ["agent_id", "message"],
            },
            side_effect="write_irreversible",
        )
        async def send_to_peer(args: dict[str, Any], ctx: dict[str, str]) -> str:
            target_id = str(args["agent_id"])
            ts = self._now_fn()
            res = await self.store.push_inbox(
                {
                    "tenant_id": self.tenant_id,
                    "agent_id": target_id,
                    "source": "agent",
                    "kind": "peer_message",
                    "dedupe_key": f"peer_msg:{caller_agent_id}:{ctx['run_id']}:{ctx['call_id']}",
                    "priority": 60,
                    "payload_json": {
                        "goal": str(args["message"]),
                        "from_agent_id": caller_agent_id,
                        "group_id": group_id or f"team:{ctx['run_id']}",
                        "parent_run_id": ctx["run_id"],
                        "tainted": tainted,
                    },
                    "available_at_ms": ts,
                    "now_ms": ts,
                }
            )
            self.notify_wakeup()
            return _json.dumps({"status": "queued", "target_agent_id": target_id, **res})

        @tool(
            name="ask_peer",
            description=f"Ask a persistent peer agent a question and suspend this run until the peer responds.{peer_hint}",
            parameters={
                "type": "object",
                "properties": {"agent_id": {"type": "string"}, "question": {"type": "string"}},
                "required": ["agent_id", "question"],
            },
            side_effect="read_only",
        )
        async def ask_peer(args: dict[str, Any], ctx: dict[str, str]) -> dict[str, Any]:
            target_id = str(args["agent_id"])
            by_call = self._pending_peer_dispatches.setdefault(ctx["run_id"], {})
            by_call[ctx["call_id"]] = {
                "target_agent_id": target_id,
                "dedupe_key": f"peer_req:{caller_agent_id}:{ctx['run_id']}:{ctx['call_id']}",
                "payload": {
                    "goal": str(args["question"]),
                    "from_agent_id": caller_agent_id,
                    "group_id": group_id or f"team:{ctx['run_id']}",
                    "parent_run_id": ctx["run_id"],
                    "spawn_depth": 1,
                    "reply_to_agent_id": caller_agent_id,
                    "reply_to_call_id": ctx["call_id"],
                    "tainted": tainted,
                },
            }
            return child_runs_pending([f"peer:{target_id}:{ctx['call_id']}"], wait_mode="all")

        return [send_to_peer, ask_peer]

    async def run(
        self,
        agent: AgentSpec,
        goal: str,
        *,
        run_id: str | None = None,
        ts_ms: int | None = None,
        cancel_event: asyncio.Event | None = None,
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        return await run_agent(
            agent,
            goal,
            run_id=run_id,
            tenant_id=self.tenant_id,
            ts_ms=ts_ms,
            store=self.store,
            blob_store=self.blob_store,
            cancel_event=cancel_event,
            default_tool_timeout_s=default_tool_timeout_s,
            max_run_wall_s=max_run_wall_s,
            on_event=on_event,
        )

    async def tick_all(self, now_override: int | None = None) -> dict[str, dict[str, Any]]:
        reports: dict[str, dict[str, Any]] = {}
        for aid, handle in self._mounted.items():
            reports[aid] = await handle.tick_once(now_override)
        return reports

    async def start(self) -> None:
        if self._scheduler_running:
            return
        for handle in self._mounted.values():
            await handle._ensure_schedules()
        self._scheduler_running = True

        async def _run_batch(handle: MountedAgentHandle, batch: dict[str, Any]) -> None:
            try:
                await handle.worker.execute_claimed_batch(batch)
                await handle.worker.drain_outbox()
            except Exception as err:
                # execute_claimed_batch nacked the wakeup, so it will be retried.
                report_background_error(
                    self._on_error, err, {"phase": "run", "agent_id": batch["primary"]["agent_id"]}
                )

        async def _scheduler_loop() -> None:
            while self._scheduler_running:
                self._wake_event.clear()
                try:
                    ts = self._now_fn()
                    due_timers = await self.store.poll_due_timers(ts)
                    expired = await self.store.poll_expired_suspensions(ts)
                    if due_timers or expired:
                        self._wake_event.set()

                    agent_ids = list(self._mounted.keys())
                    while (
                        self._scheduler_running
                        and agent_ids
                        and len(self._active_tasks) < self._max_concurrent_runs
                    ):
                        batch = await self.store.claim_next_ready_wakeup(
                            {
                                "tenant_id": self.tenant_id,
                                "agent_ids": agent_ids,
                                "worker_id": self._scheduler_worker_id,
                                "lease_ms": 30_000,
                                "now_ms": self._now_fn(),
                            }
                        )
                        if batch is None:
                            break
                        aid = batch["primary"]["agent_id"]
                        handle = self._mounted.get(aid)
                        if handle is None:
                            await self.store.nack_wakeup(
                                {
                                    "lease": batch["lease"],
                                    "event_ids": [
                                        batch["primary"]["id"],
                                        *(e["id"] for e in batch["coalesced_items"]),
                                    ],
                                    "error": f"Agent '{aid}' not mounted",
                                    "retry_after_ms": 5000,
                                    "release_lease": True,
                                    "now_ms": self._now_fn(),
                                }
                            )
                            continue
                        task = asyncio.create_task(_run_batch(handle, batch))
                        self._active_tasks.add(task)

                        def _on_done(t: asyncio.Task[None]) -> None:
                            self._active_tasks.discard(t)
                            self._wake_event.set()

                        task.add_done_callback(_on_done)

                    for handle in self._mounted.values():
                        await handle.worker.drain_outbox()
                except Exception as err:
                    # The scheduler keeps running and tries again at the next poll.
                    report_background_error(self._on_error, err, {"phase": "poll"})

                if not self._scheduler_running:
                    break
                if self._wake_event.is_set():
                    continue
                try:
                    await asyncio.wait_for(self._wake_event.wait(), timeout=self._poll_interval_s)
                except asyncio.TimeoutError:
                    pass

        self._scheduler_task = asyncio.create_task(_scheduler_loop())

    def stop(self) -> None:
        self._scheduler_running = False
        self._wake_event.set()
        if self._scheduler_task is not None:
            self._scheduler_task.cancel()
            self._scheduler_task = None
        for task in list(self._active_tasks):
            task.cancel()
        self._active_tasks.clear()
        for handle in self._mounted.values():
            handle.stop()


def create_runtime(**kwargs: Any) -> AgentRuntime:
    return AgentRuntime(**kwargs)
