from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import uuid
from typing import Any, Callable

from .driver import DriveRunContext, drive_run
from .native import AgentStore, BlobStore, now_ms
from .providers import LLMProvider
from .tools import ToolDef, ToolRegistry, create_always_on_tools


DEFAULT_OUTBOX_POLICY: dict[str, Any] = {
    "quiet_hours": None,
    "max_per_day": 2,
    "max_per_hour": 1,
    "dedupe_window_ms": 24 * 3600 * 1000,
    "default_batch_key": "daily-digest",
}


class AlwaysOnWorker:
    def __init__(
        self,
        *,
        tenant_id: str = "default",
        agent_id: str,
        worker_id: str | None = None,
        store: AgentStore,
        blob_store: BlobStore | None = None,
        provider: LLMProvider,
        system_prompt: str = "You are an always-on assistant.",
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        governance: dict[str, Any] | None = None,
        outbox_policy: dict[str, Any] | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        risk_classifier_timeout_s: float = 5.0,
        should_wake: Callable[[dict[str, Any]], Any] | None = None,
        deliver: Callable[[dict[str, Any]], Any] | None = None,
        lease_ms: int = 30_000,
        poll_interval_s: float = 0.5,
        approval_channel: str = "approval_ui",
        now_fn: Callable[[], int] = now_ms,
    ) -> None:
        self._tenant_id = tenant_id
        self._agent_id = agent_id
        self._worker_id = worker_id or f"worker-{uuid.uuid4().hex[:8]}"
        self._store = store
        self._blob_store = blob_store
        self._provider = provider
        self._system_prompt = system_prompt
        self._directives = directives or []
        self._tools = tools or []
        self._governance = governance
        self._outbox_policy = outbox_policy or dict(DEFAULT_OUTBOX_POLICY)
        self._risk_classifier = risk_classifier
        self._risk_classifier_timeout_s = risk_classifier_timeout_s
        self._should_wake = should_wake
        self._deliver = deliver
        self._lease_ms = lease_ms
        self._poll_interval_s = poll_interval_s
        self._approval_channel = approval_channel
        self._now_fn = now_fn
        self._running = False
        self._task: asyncio.Task[None] | None = None

    async def tick_once(self, now_override: int | None = None) -> dict[str, Any]:
        clock = (lambda: now_override) if now_override is not None else self._now_fn
        ts = clock()
        await self._store.poll_due_timers(ts)
        await self._store.poll_expired_suspensions(ts)

        woke = False
        outcome: dict[str, Any] | None = None

        batch = await self._store.claim_next_wakeup(
            {
                "tenant_id": self._tenant_id,
                "agent_id": self._agent_id,
                "worker_id": self._worker_id,
                "lease_ms": self._lease_ms,
                "now_ms": ts,
            }
        )

        if batch is not None:
            woke = True
            acked_ids = [batch["primary"]["id"], *(e["id"] for e in batch["coalesced_items"])]
            lease = batch["lease"]

            async def _renew_loop() -> None:
                nonlocal lease
                interval = max(1.0, (self._lease_ms / 1000.0) / 3.0)
                while True:
                    await asyncio.sleep(interval)
                    try:
                        lease = await self._store.renew_lease(
                            {"lease": lease, "extend_ms": self._lease_ms, "now_ms": clock()}
                        )
                    except Exception:
                        return

            renew_task = asyncio.create_task(_renew_loop())
            try:
                allow_wake = True
                if self._should_wake is not None:
                    res = self._should_wake(batch)
                    allow_wake = await res if inspect.isawaitable(res) else bool(res)

                if not allow_wake:
                    await self._store.ack_wakeup(
                        {
                            "lease": lease,
                            "event_ids": acked_ids,
                            "release_lease": True,
                            "now_ms": clock(),
                        }
                    )
                else:
                    outcome = await self._execute_wakeup(batch, acked_ids, clock)
                    if outcome["status"] != "suspended":
                        usage = outcome.get("usage") or {}
                        await self._store.complete_run(
                            {
                                "tenant_id": self._tenant_id,
                                "run_id": outcome["run_id"],
                                "status": outcome["status"],
                                "output_json": {
                                    "output": outcome.get("output", ""),
                                    "reason": outcome.get("reason"),
                                },
                                "tokens_used": int(usage.get("total_tokens", 0)),
                                "cost_used_usd": 0.0,
                                "lease": lease,
                                "acked_inbox_ids": acked_ids,
                                "now_ms": clock(),
                            }
                        )
            except Exception as err:
                await self._store.nack_wakeup(
                    {
                        "lease": lease,
                        "event_ids": acked_ids,
                        "error": str(err),
                        "retry_after_ms": 5000,
                        "release_lease": True,
                        "now_ms": clock(),
                    }
                )
                raise
            finally:
                renew_task.cancel()

        delivered_outbox = 0
        if self._deliver is not None:
            due = await self._store.poll_due_outbox(clock(), 20)
            for msg in due:
                try:
                    dres = self._deliver(msg)
                    if inspect.isawaitable(dres):
                        await dres
                    await self._store.mark_outbox_delivered(
                        {"tenant_id": self._tenant_id, "message_id": msg["id"], "now_ms": clock()}
                    )
                    delivered_outbox += 1
                except Exception:
                    await self._store.mark_outbox_failed(
                        {
                            "tenant_id": self._tenant_id,
                            "message_id": msg["id"],
                            "retry_after_ms": 60_000,
                            "now_ms": clock(),
                        }
                    )

        return {"woke": woke, "outcome": outcome, "delivered_outbox": delivered_outbox}

    async def _execute_wakeup(
        self, batch: dict[str, Any], acked_ids: list[str], now_fn: Callable[[], int]
    ) -> dict[str, Any]:
        primary = batch["primary"]
        is_resume = primary["kind"] == "suspension_resolved"
        run_id = (
            str(primary["payload_json"].get("run_id"))
            if is_resume and primary["payload_json"].get("run_id")
            else f"run-{uuid.uuid4().hex}"
        )
        always_on_tools = create_always_on_tools(
            self._store, self._tenant_id, self._agent_id, run_id, self._outbox_policy, now_fn=now_fn
        )
        registry = ToolRegistry([*self._tools, *always_on_tools])
        untrusted = primary["source"] in ("webhook", "email")

        if is_resume:
            susp_id = str(primary["payload_json"].get("suspension_id", ""))
            loaded = await self._store.load_suspension(self._tenant_id, susp_id)
            if loaded is None:
                raise RuntimeError(f"Suspended run not found for suspension_id='{susp_id}'")
            p = primary["payload_json"]
            if p.get("timed_out"):
                resolution: dict[str, Any] = {"kind": "timed_out", "reason": "suspension expired"}
            elif isinstance(p.get("decisions"), list):
                resolution = {
                    "kind": "approval",
                    "decisions": p["decisions"],
                    "abort_turn_on_deny": bool(p.get("abort_turn_on_deny", False)),
                }
            elif p.get("external_tool_result"):
                resolution = {"kind": "external_tool_result", "result": p["external_tool_result"]}
            else:
                raise RuntimeError(f"Unsupported suspension_resolved payload for '{susp_id}'")

            return await drive_run(
                DriveRunContext(
                    tenant_id=self._tenant_id,
                    agent_id=self._agent_id,
                    run_id=loaded["run_id"],
                    provider=self._provider,
                    tools=registry,
                    store=self._store,
                    blob_store=self._blob_store,
                    risk_classifier=self._risk_classifier,
                    risk_classifier_timeout_s=self._risk_classifier_timeout_s,
                    trigger_trust="untrusted_external" if untrusted else "trusted",
                    tainted=bool(loaded.get("tainted")),
                    lease=batch["lease"],
                    acked_inbox_ids=acked_ids,
                    approval_channel=self._approval_channel,
                    now_fn=now_fn,
                ),
                snapshot=loaded["snapshot"],
                resume_input={"type": "suspension_resolved", "suspension_id": susp_id, "resolution": resolution},
            )

        memory_index = await self._store.list_memory_index(self._tenant_id, self._agent_id)
        skills = await self._store.list_skill_catalog(self._tenant_id, self._agent_id)
        payload = primary["payload_json"]
        goal = payload["goal"] if isinstance(payload.get("goal"), str) else _format_wakeup_goal(batch)

        await self._store.create_run(
            {
                "tenant_id": self._tenant_id,
                "run_id": run_id,
                "agent_id": self._agent_id,
                "group_id": None,
                "parent_run_id": None,
                "spawn_depth": 0,
                "thread_id": None,
                "step_memo_key": None,
                "input_digest": None,
                "tainted": untrusted,
                "now_ms": now_fn(),
            }
        )

        config: dict[str, Any] = {
            "run_id": run_id,
            "goal": goal,
            "system_prompt": self._system_prompt,
            "directives": self._directives,
            "memory_index": memory_index,
            "memory_writes_enabled": True,
            "skills": skills,
            "tools": registry.schemas(),
        }
        if self._governance is not None:
            config["governance"] = self._governance
        return await drive_run(
            DriveRunContext(
                tenant_id=self._tenant_id,
                agent_id=self._agent_id,
                run_id=run_id,
                provider=self._provider,
                tools=registry,
                store=self._store,
                blob_store=self._blob_store,
                risk_classifier=self._risk_classifier,
                risk_classifier_timeout_s=self._risk_classifier_timeout_s,
                trigger_trust="untrusted_external" if untrusted else "trusted",
                tainted=untrusted,
                lease=batch["lease"],
                acked_inbox_ids=acked_ids,
                approval_channel=self._approval_channel,
                now_fn=now_fn,
            ),
            config=config,
        )

    def start(self) -> None:
        if self._running:
            return
        self._running = True

        async def _loop() -> None:
            while self._running:
                try:
                    await self.tick_once()
                except Exception:
                    pass
                await asyncio.sleep(self._poll_interval_s)

        self._task = asyncio.create_task(_loop())

    def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            self._task = None


def _format_wakeup_goal(batch: dict[str, Any]) -> str:
    p = batch["primary"]
    cnt = batch["coalesced_count"]
    header = f"[WAKEUP source={p['source']} kind={p['kind']} coalesced={cnt}]"
    if cnt <= 1:
        return f"{header}\n{json.dumps(p['payload_json'])}"
    items = [p["payload_json"], *(e["payload_json"] for e in batch["coalesced_items"])]
    return f"{header}\nBatch payloads ({len(items)} events):\n{json.dumps(items)}"


class DurableFlowContext:
    def __init__(
        self,
        *,
        store: AgentStore,
        blob_store: BlobStore | None,
        provider: LLMProvider,
        tenant_id: str,
        group_id: str,
        agent_id: str,
        max_concurrent: int,
        now_fn: Callable[[], int],
    ) -> None:
        self._store = store
        self._blob_store = blob_store
        self._provider = provider
        self._tenant_id = tenant_id
        self._group_id = group_id
        self._agent_id = agent_id
        self._sem = asyncio.Semaphore(max_concurrent)
        self._now_fn = now_fn

    async def agent(
        self,
        step_key: str,
        prompt: str,
        *,
        system_prompt: str = "You are a focused task agent.",
        tools: list[ToolDef] | None = None,
        governance: dict[str, Any] | None = None,
        tainted: bool = False,
    ) -> dict[str, Any]:
        digest = hashlib.sha256(
            json.dumps({"step_key": step_key, "prompt": prompt, "system_prompt": system_prompt}, sort_keys=True).encode("utf-8")
        ).hexdigest()
        run_id = f"{self._group_id}:{step_key}:{uuid.uuid4().hex[:6]}"

        async with self._sem:
            slot = await self._store.acquire_group_slot(
                {
                    "tenant_id": self._tenant_id,
                    "group_id": self._group_id,
                    "run_id": run_id,
                    "agent_id": self._agent_id,
                    "parent_run_id": None,
                    "spawn_depth": 1,
                    "parent_tainted": tainted,
                    "step_memo_key": step_key,
                    "input_digest": digest,
                    "now_ms": self._now_fn(),
                }
            )
            if "MemoHit" in slot:
                return {"output": slot["MemoHit"]["output_json"].get("output", ""), "memo_hit": True}

            registry = ToolRegistry(tools or [])
            outcome = await drive_run(
                DriveRunContext(
                    tenant_id=self._tenant_id,
                    agent_id=self._agent_id,
                    run_id=run_id,
                    provider=self._provider,
                    tools=registry,
                    store=self._store,
                    blob_store=self._blob_store,
                    tainted=bool(slot["Admitted"]["tainted"]),
                    now_fn=self._now_fn,
                ),
                config={
                    "run_id": run_id,
                    "goal": prompt,
                    "system_prompt": system_prompt,
                    "tools": registry.schemas(),
                    **({"governance": governance} if governance is not None else {}),
                },
            )
            out_text = outcome.get("output", "")
            usage = outcome.get("usage") or {}
            await self._store.complete_run(
                {
                    "tenant_id": self._tenant_id,
                    "run_id": run_id,
                    "status": "completed" if outcome["status"] == "completed" else "failed",
                    "output_json": {"output": out_text},
                    "tokens_used": int(usage.get("total_tokens", 0)),
                    "cost_used_usd": 0.0,
                    "lease": None,
                    "acked_inbox_ids": [],
                    "now_ms": self._now_fn(),
                }
            )
            if outcome["status"] != "completed":
                raise RuntimeError(f"durable_flow step '{step_key}' failed: {outcome.get('reason')}")
            return {"output": out_text, "memo_hit": False}

    async def parallel(self, items: list[Any], fn: Callable[[Any, int], Any]) -> list[Any]:
        return list(await asyncio.gather(*(fn(item, idx) for idx, item in enumerate(items))))


async def durable_flow(
    fn: Callable[[DurableFlowContext], Any],
    *,
    store: AgentStore,
    blob_store: BlobStore | None = None,
    provider: LLMProvider,
    tenant_id: str = "default",
    group_id: str,
    agent_id: str = "flow-agent",
    max_concurrent: int = 4,
    max_total_runs: int | None = None,
    max_total_tokens: int | None = None,
    max_total_cost_usd: float | None = None,
    now_fn: Callable[[], int] = now_ms,
) -> Any:
    existing = await store.get_run_group(tenant_id, group_id)
    if existing is None:
        await store.create_run_group(
            {
                "tenant_id": tenant_id,
                "group_id": group_id,
                "root_agent_id": agent_id,
                "max_total_runs": max_total_runs,
                "max_concurrent": max_concurrent,
                "max_spawn_depth": 3,
                "max_total_tokens": max_total_tokens,
                "max_total_cost_usd": max_total_cost_usd,
                "tainted": False,
                "now_ms": now_fn(),
            }
        )
    ctx = DurableFlowContext(
        store=store,
        blob_store=blob_store,
        provider=provider,
        tenant_id=tenant_id,
        group_id=group_id,
        agent_id=agent_id,
        max_concurrent=max_concurrent,
        now_fn=now_fn,
    )
    res = fn(ctx)
    return await res if inspect.isawaitable(res) else res
