from __future__ import annotations

import asyncio
import os
import uuid
from dataclasses import dataclass
from typing import Any, AsyncIterator, Callable

from .driver import DriveRunContext, drive_run
from .native import (
    AgentStore,
    BlobStore,
    LocalFsBlobStore,
    SqliteAgentStore,
    host_merge_outbox_policy,
    now_ms,
)
from .providers import LLMProvider
from .tools import ToolDef, ToolRegistry
from .worker import AlwaysOnWorker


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
    ) -> None:
        self.id = id or "default-agent"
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
    ) -> dict[str, Any]:
        return await run_agent(
            self,
            goal,
            run_id=run_id,
            tenant_id=tenant_id,
            ts_ms=ts_ms,
            store=store,
            blob_store=blob_store,
            cancel_event=cancel_event,
            default_tool_timeout_s=default_tool_timeout_s,
            max_run_wall_s=max_run_wall_s,
            on_event=on_event,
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
        tools=agent.registry,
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
        inline_limit_bytes=agent.inline_limit_bytes,
        now_fn=(lambda: ts_ms) if ts_ms is not None else now_ms,
        cancel_event=cancel_event,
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
) -> dict[str, Any]:
    """Execute a bounded single run.

    If the run suspends (for example on an approval), the outcome carries ``snapshot``.
    Without a ``store`` the SDK keeps no copy: persist ``outcome["snapshot"]`` yourself
    and continue the run with :func:`resume_agent`.
    """
    rid = run_id or f"run-{uuid.uuid4().hex}"
    cfg: dict[str, Any] = {
        "run_id": rid,
        "goal": goal,
        "system_prompt": agent.system_prompt,
        "directives": agent.directives,
        "skills": agent.skills,
        "tools": agent.registry.schemas(),
    }
    if agent.governance is not None:
        cfg["governance"] = agent.governance
    if agent.max_turns:
        cfg["budget"] = {"max_turns": agent.max_turns}
    return await drive_run(
        _run_context(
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
        ),
        config=cfg,
    )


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
        ),
        snapshot=snapshot,
        resume_input={"type": "suspension_resolved", "suspension_id": suspension_id, "resolution": resolution},
    )


def build_approval_decisions(
    requests: list[dict[str, Any]],
    *,
    approved: bool,
    responder: str,
    reason: str | None = None,
    per_call: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """One decision per pending call, so the kernel never denies a call by omission."""
    per_call = per_call or {}
    pending = [r["call_id"] for r in requests]
    unknown = [cid for cid in per_call if cid not in pending]
    if unknown:
        raise ValueError(
            f"per_call names calls not pending in this suspension: {', '.join(unknown)} "
            f"(pending: {', '.join(pending)})"
        )
    decisions = []
    for cid in pending:
        override = per_call.get(cid)
        if override is None:
            ok, why = approved, reason
        elif isinstance(override, bool):
            ok, why = override, reason
        else:
            ok, why = bool(override["approved"]), override.get("reason", reason)
        decisions.append({"call_id": cid, "approved": ok, "responder": responder, "reason": why})
    return decisions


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
        raise ValueError(f"Expected an approval suspension, got '{kind or 'none'}'")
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
    ) -> None:
        self.agent_id = agent_id
        self.tenant_id = tenant_id
        self._store = store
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
                "payload_json": payload,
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
        now_fn: Callable[[], int] = now_ms,
    ) -> None:
        self.store = store
        self.blob_store = blob_store
        self.tenant_id = tenant_id
        self._poll_interval_s = poll_interval_s
        self._max_concurrent_runs = max(1, max_concurrent_runs)
        self._now_fn = now_fn
        self._mounted: dict[str, MountedAgentHandle] = {}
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
            on_event=agent.on_event,
            should_wake=agent.should_wake,
            deliver=agent.deliver,
            poll_interval_s=self._poll_interval_s,
            now_fn=self._now_fn,
        )
        handle = MountedAgentHandle(
            agent_id=agent.id,
            tenant_id=self.tenant_id,
            store=self.store,
            worker=worker,
            schedules=agent.schedules,
            now_fn=self._now_fn,
            on_wake=self.notify_wakeup,
        )
        self._mounted[agent.id] = handle
        return handle

    def get(self, agent_id: str) -> MountedAgentHandle | None:
        return self._mounted.get(agent_id)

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
            except Exception:
                pass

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
                except Exception:
                    pass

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
