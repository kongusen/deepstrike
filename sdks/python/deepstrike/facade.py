from __future__ import annotations

import os
import uuid
from dataclasses import dataclass
from typing import Any, Callable

from .driver import DriveRunContext, drive_run
from .native import AgentStore, BlobStore, LocalFsBlobStore, SqliteAgentStore, now_ms
from .providers import LLMProvider
from .tools import ToolDef, ToolRegistry
from .worker import AlwaysOnWorker, DEFAULT_OUTBOX_POLICY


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
        self.max_turns = max_turns
        self.inline_limit_bytes = inline_limit_bytes
        self.schedules = list(schedules or [])
        self.outbox_policy = dict(outbox_policy) if outbox_policy is not None else dict(DEFAULT_OUTBOX_POLICY)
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
    ) -> dict[str, Any]:
        return await run_agent(
            self,
            goal,
            run_id=run_id,
            tenant_id=tenant_id,
            ts_ms=ts_ms,
            store=store,
            blob_store=blob_store,
        )


def define_agent(**kwargs: Any) -> AgentSpec:
    return AgentSpec(**kwargs)


async def run_agent(
    agent: AgentSpec,
    goal: str,
    *,
    run_id: str | None = None,
    tenant_id: str = "default",
    ts_ms: int | None = None,
    store: AgentStore | None = None,
    blob_store: BlobStore | None = None,
) -> dict[str, Any]:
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
        DriveRunContext(
            tenant_id=tenant_id,
            agent_id=agent.id,
            run_id=rid,
            provider=agent.model,
            tools=agent.registry,
            store=store,
            blob_store=blob_store,
            risk_classifier=agent.risk_classifier,
            risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
            inline_limit_bytes=agent.inline_limit_bytes,
            now_fn=(lambda: ts_ms) if ts_ms is not None else now_ms,
        ),
        config=cfg,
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
    ) -> None:
        self.agent_id = agent_id
        self.tenant_id = tenant_id
        self._store = store
        self.worker = worker
        self._schedules = schedules
        self._schedules_registered = False
        self._now_fn = now_fn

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
        return await self._store.push_inbox(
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

    async def resolve_approval(
        self,
        suspension_id: str,
        *,
        approved: bool,
        responder: str,
        reason: str | None = None,
        call_id: str | None = None,
        abort_turn_on_deny: bool = False,
    ) -> dict[str, Any]:
        loaded = await self._store.load_suspension(self.tenant_id, suspension_id)
        if loaded is None:
            raise RuntimeError(f"No suspended run for '{suspension_id}'")
        kind_obj = loaded["kind"]
        if kind_obj["kind"] != "approval":
            raise RuntimeError(f"Suspension '{suspension_id}' is not an approval")
        decisions = [
            {
                "call_id": r["call_id"],
                "approved": approved,
                "responder": responder,
                "reason": reason,
            }
            for r in kind_obj["requests"]
            if call_id is None or r["call_id"] == call_id
        ]
        ts = self._now_fn()
        return await self._store.push_inbox(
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

    async def _ensure_schedules(self) -> None:
        if self._schedules_registered or not self._schedules:
            return
        self._schedules_registered = True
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
        now_fn: Callable[[], int] = now_ms,
    ) -> None:
        self.store = store
        self.blob_store = blob_store
        self.tenant_id = tenant_id
        self._poll_interval_s = poll_interval_s
        self._now_fn = now_fn
        self._mounted: dict[str, MountedAgentHandle] = {}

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
            governance=agent.governance,
            outbox_policy=agent.outbox_policy,
            risk_classifier=agent.risk_classifier,
            risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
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
    ) -> dict[str, Any]:
        return await run_agent(
            agent,
            goal,
            run_id=run_id,
            tenant_id=self.tenant_id,
            ts_ms=ts_ms,
            store=self.store,
            blob_store=self.blob_store,
        )

    async def tick_all(self, now_override: int | None = None) -> dict[str, dict[str, Any]]:
        reports: dict[str, dict[str, Any]] = {}
        for aid, handle in self._mounted.items():
            reports[aid] = await handle.tick_once(now_override)
        return reports

    async def start(self) -> None:
        for handle in self._mounted.values():
            await handle.start()

    def stop(self) -> None:
        for handle in self._mounted.values():
            handle.stop()


def create_runtime(**kwargs: Any) -> AgentRuntime:
    return AgentRuntime(**kwargs)
