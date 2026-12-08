from __future__ import annotations

import asyncio
import inspect
import uuid
from typing import TYPE_CHECKING, Any, Callable

from .driver import DriveRunContext, drive_run
from .native import (
    AgentStore,
    BlobStore,
    host_compute_step_digest,
    host_derive_wakeup_run_id,
    host_merge_outbox_policy,
    host_plan_wakeup,
    host_resolve_inbox_trigger_trust,
    now_ms,
)
from .providers import LLMProvider
from .subagents import SubagentCoordinator, create_subagent_tools
from .tools import ToolDef, ToolRegistry, create_always_on_tools

if TYPE_CHECKING:
    from .facade import AgentSpec

#: ``on_error(err, info)`` of a background loop. ``info["phase"]`` is ``"poll"`` (reading due
#: timers, suspensions or wakeups), ``"run"`` (running a wakeup) or ``"deliver"`` (delivering an
#: outbox message); ``info`` also carries ``agent_id`` and, for ``deliver``, ``message_id``.
BackgroundErrorHandler = Callable[[BaseException, dict[str, Any]], None]


def report_background_error(
    on_error: BackgroundErrorHandler | None, err: BaseException, info: dict[str, Any]
) -> None:
    """Hand an error of a background loop to ``on_error``; an error it raises itself is dropped."""
    if on_error is None:
        return
    try:
        on_error(err, info)
    except Exception:  # noqa: BLE001 - the loop must keep running
        pass


DEFAULT_OUTBOX_POLICY: dict[str, Any] = host_merge_outbox_policy(None)


class LeaseLostError(RuntimeError):
    """The worker could not renew its lease mid-run, so another worker may now own the agent.

    The run was stopped before its next effect; the wakeup is retried once the lease is free.
    """


class FlowSuspendedError(RuntimeError):
    def __init__(
        self,
        *,
        run_id: str,
        suspension_id: str,
        suspension_kind: Any,
        step_key: str,
        snapshot: Any,
    ) -> None:
        super().__init__(f"durable_flow step '{step_key}' suspended on '{suspension_id}'")
        self.run_id = run_id
        self.suspension_id = suspension_id
        self.suspension_kind = suspension_kind
        self.step_key = step_key
        self.snapshot = snapshot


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
        skills: list[dict[str, Any]] | None = None,
        governance: dict[str, Any] | None = None,
        outbox_policy: dict[str, Any] | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        risk_classifier_timeout_s: float = 5.0,
        taint_guard: str = "defer",
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        max_turns: int | None = None,
        inline_limit_bytes: int = 8192,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        poll_control: Callable[[dict[str, Any]], Any] | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        subagents: list[AgentSpec] | None = None,
        delegation: dict[str, Any] | None = None,
        estimate_cost_usd: Callable[[dict[str, Any]], float] | None = None,
        shared_memory_agent_id: str | None = None,
        on_child_runs_suspended: Callable[[dict[str, Any]], Any] | None = None,
        on_wakeup_complete: Callable[[dict[str, Any], dict[str, Any]], Any] | None = None,
        cancel_event: asyncio.Event | None = None,
        should_wake: Callable[[dict[str, Any]], Any] | None = None,
        deliver: Callable[[dict[str, Any]], Any] | None = None,
        max_coalesced_events: int | None = None,
        max_coalesced_bytes: int | None = None,
        max_coalesced_tokens: int | None = None,
        lease_ms: int = 30_000,
        lease_renew_interval_s: float | None = None,
        poll_interval_s: float = 0.5,
        approval_channel: str = "approval_ui",
        now_fn: Callable[[], int] = now_ms,
        on_error: BackgroundErrorHandler | None = None,
    ) -> None:
        """``on_error(err, info)`` is called when the background loop (:meth:`start`) fails to run
        a wakeup, or ``deliver`` fails. The loop keeps going either way: a failed wakeup is
        retried, a failed delivery is retried after a minute.

        Outbox delivery is at-least-once: ``deliver`` must be idempotent (for example, keying
        external sends on ``msg["id"]`` or ``msg["dedupe_key"]``)."""
        self._on_error = on_error
        self._tenant_id = tenant_id
        self._agent_id = agent_id
        self._worker_id = worker_id or f"worker-{uuid.uuid4().hex[:8]}"
        self._store = store
        self._blob_store = blob_store
        self._provider = provider
        self._system_prompt = system_prompt
        self._directives = directives or []
        self._tools = tools or []
        self._skills = skills or []
        self._governance = governance
        self._outbox_policy = host_merge_outbox_policy(outbox_policy)
        self._risk_classifier = risk_classifier
        self._risk_classifier_timeout_s = risk_classifier_timeout_s
        self._taint_guard = taint_guard
        self._default_tool_timeout_s = default_tool_timeout_s
        self._max_run_wall_s = max_run_wall_s
        self._max_turns = max_turns
        self._inline_limit_bytes = inline_limit_bytes
        self._on_event = on_event
        self._poll_control = poll_control
        self._on_memory_proposal = on_memory_proposal
        self._subagents = list(subagents or [])
        self._delegation = delegation
        self._estimate_cost_usd = estimate_cost_usd
        self._shared_memory_agent_id = shared_memory_agent_id
        self._on_child_runs_suspended = on_child_runs_suspended
        self._on_wakeup_complete = on_wakeup_complete
        self._cancel_event = cancel_event
        self._should_wake = should_wake
        self._deliver = deliver
        self._max_coalesced_events = max_coalesced_events
        self._max_coalesced_bytes = max_coalesced_bytes
        self._max_coalesced_tokens = max_coalesced_tokens
        self._lease_ms = lease_ms
        self._lease_renew_interval_s = (
            lease_renew_interval_s
            if lease_renew_interval_s is not None
            else max(1.0, (lease_ms / 1000.0) / 3.0)
        )
        self._poll_interval_s = poll_interval_s
        self._approval_channel = approval_channel
        self._now_fn = now_fn
        self._running = False
        self._task: asyncio.Task[None] | None = None

    async def tick_once(self, now_override: int | None = None) -> dict[str, Any]:
        clock = (lambda: now_override) if now_override is not None else self._now_fn
        ts = clock()
        await self._store.poll_due_timers(ts, self._tenant_id)
        await self._store.poll_expired_suspensions(ts, self._tenant_id)

        woke = False
        outcome: dict[str, Any] | None = None

        claim_cmd: dict[str, Any] = {
            "tenant_id": self._tenant_id,
            "agent_id": self._agent_id,
            "worker_id": self._worker_id,
            "lease_ms": self._lease_ms,
            "now_ms": ts,
        }
        if self._max_coalesced_events is not None:
            claim_cmd["max_coalesced_events"] = self._max_coalesced_events
        if self._max_coalesced_bytes is not None:
            claim_cmd["max_coalesced_bytes"] = self._max_coalesced_bytes
        if self._max_coalesced_tokens is not None:
            claim_cmd["max_coalesced_tokens"] = self._max_coalesced_tokens
        batch = await self._store.claim_next_wakeup(claim_cmd)

        if batch is not None:
            res = await self.execute_claimed_batch(batch, now_override=now_override)
            woke = res["woke"]
            outcome = res["outcome"]

        delivered_outbox = await self.drain_outbox(now_override=now_override)
        return {"woke": woke, "outcome": outcome, "delivered_outbox": delivered_outbox}

    async def execute_claimed_batch(
        self, batch: dict[str, Any], now_override: int | None = None
    ) -> dict[str, Any]:
        clock = (lambda: now_override) if now_override is not None else self._now_fn
        acked_ids = [batch["primary"]["id"], *(e["id"] for e in batch["coalesced_items"])]
        lease = batch["lease"]
        lease_lost: list[LeaseLostError] = []

        async def _renew_loop() -> None:
            nonlocal lease
            while True:
                await asyncio.sleep(self._lease_renew_interval_s)
                try:
                    lease = await self._store.renew_lease(
                        {"lease": lease, "extend_ms": self._lease_ms, "now_ms": clock()}
                    )
                except Exception as err:
                    # Another worker may own this agent now: stop the run before its next effect.
                    lost = LeaseLostError(f"lost the lease on agent '{self._agent_id}': {err}")
                    lost.__cause__ = err
                    lease_lost.append(lost)
                    return

        def ensure_lease_held() -> None:
            if lease_lost:
                raise lease_lost[0]

        renew_task = asyncio.create_task(_renew_loop())
        outcome: dict[str, Any] | None = None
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
                outcome, host_metadata, run_tainted = await self._execute_wakeup(
                    batch, acked_ids, clock, ensure_lease_held
                )
                if outcome["status"] == "suspended":
                    sk = outcome.get("suspension_kind") or {}
                    if sk.get("kind") == "child_runs" and self._on_child_runs_suspended is not None:
                        r = self._on_child_runs_suspended(
                            {
                                "run_id": outcome["run_id"],
                                "suspension_id": outcome.get("suspension_id", ""),
                                "call_id": sk.get("call_id", ""),
                                "child_run_ids": list(sk.get("child_run_ids") or []),
                                "wait_mode": sk.get("wait_mode", "all"),
                            }
                        )
                        if inspect.isawaitable(r):
                            await r
                else:
                    done_ts = clock()
                    p = batch["primary"].get("payload_json")
                    p = p if isinstance(p, dict) else {}
                    peer_reply = (host_metadata or {}).get("peer_reply") if isinstance(host_metadata, dict) else None
                    if isinstance(peer_reply, dict):
                        reply_agent = peer_reply.get("agent_id")
                        reply_susp = peer_reply.get("suspension_id")
                        reply_call = peer_reply.get("call_id")
                        reply_run = peer_reply.get("run_id")
                    else:
                        reply_agent = p.get("reply_to_agent_id")
                        reply_susp = p.get("reply_to_suspension_id")
                        reply_call = p.get("reply_to_call_id")
                        reply_run = p.get("reply_to_run_id")
                    follow_up_events: list[dict[str, Any]] = []
                    if isinstance(reply_agent, str) and reply_agent and isinstance(reply_susp, str) and reply_susp and isinstance(reply_call, str) and reply_call:
                        reply_payload: dict[str, Any] = {
                            "suspension_id": reply_susp,
                            "child_runs_result": {
                                "call_id": reply_call,
                                "output": str(outcome.get("output") or outcome.get("reason") or ""),
                                "is_error": outcome.get("status") != "completed",
                            },
                        }
                        if isinstance(reply_run, str) and reply_run:
                            reply_payload["run_id"] = reply_run
                        if run_tainted:
                            # A tainted peer's output is untrusted: the requester resumes tainted.
                            reply_payload["tainted"] = True
                        follow_up_events.append(
                            {
                                "tenant_id": self._tenant_id,
                                "agent_id": reply_agent,
                                "source": "agent",
                                "kind": "suspension_resolved",
                                "trigger_trust": "untrusted_external" if run_tainted else "trusted",
                                "dedupe_key": f"child_res:{reply_susp}",
                                "priority": 90,
                                "payload_json": reply_payload,
                                "available_at_ms": done_ts,
                                "now_ms": done_ts,
                            }
                        )
                    usage = outcome.get("usage") or {}
                    cost_used = 0.0
                    if self._estimate_cost_usd is not None and usage:
                        raw_cost = float(self._estimate_cost_usd(usage) or 0.0)
                        cost_used = max(0.0, raw_cost) if raw_cost == raw_cost else 0.0
                    complete_cmd: dict[str, Any] = {
                        "tenant_id": self._tenant_id,
                        "run_id": outcome["run_id"],
                        "status": outcome["status"],
                        "output_json": {
                            "output": outcome.get("output", ""),
                            "reason": outcome.get("reason"),
                        },
                        "tokens_used": int(usage.get("total_tokens", 0)),
                        "cost_used_usd": cost_used,
                        "lease": lease,
                        "acked_inbox_ids": acked_ids,
                        "now_ms": done_ts,
                    }
                    if follow_up_events:
                        complete_cmd["follow_up_inbox_events"] = follow_up_events
                    await self._store.complete_run(complete_cmd)
                    if self._on_wakeup_complete is not None:
                        r = self._on_wakeup_complete(batch, outcome)
                        if inspect.isawaitable(r):
                            await r
            return {"woke": True, "outcome": outcome}
        except Exception as err:
            # Best effort: after a lost lease the nack is fenced off, and its error must not
            # hide why the run stopped. An event that is not nacked is retried once its lease
            # expires.
            try:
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
            except Exception:
                pass
            raise
        finally:
            renew_task.cancel()

    async def drain_outbox(self, now_override: int | None = None) -> int:
        if self._deliver is None:
            return 0
        clock = (lambda: now_override) if now_override is not None else self._now_fn
        delivered_outbox = 0
        due = await self._store.claim_due_outbox(
            {
                "tenant_id": self._tenant_id,
                "agent_id": self._agent_id,
                "now_ms": clock(),
                "limit": 20,
            }
        )
        for msg in due:
            try:
                dres = self._deliver(msg)
                if inspect.isawaitable(dres):
                    await dres
                await self._store.mark_outbox_delivered(
                    {"tenant_id": self._tenant_id, "message_id": msg["id"], "now_ms": clock()}
                )
                delivered_outbox += 1
            except Exception as err:
                report_background_error(
                    self._on_error,
                    err,
                    {"phase": "deliver", "agent_id": self._agent_id, "message_id": msg["id"]},
                )
                await self._store.mark_outbox_failed(
                    {
                        "tenant_id": self._tenant_id,
                        "message_id": msg["id"],
                        "retry_after_ms": 60_000,
                        "now_ms": clock(),
                    }
                )
        return delivered_outbox

    async def _execute_wakeup(
        self,
        batch: dict[str, Any],
        acked_ids: list[str],
        now_fn: Callable[[], int],
        ensure_active: Callable[[], None],
    ) -> tuple[dict[str, Any], dict[str, Any] | None, bool]:
        primary = batch["primary"]
        # Every attempt at this wakeup drives the same run. If an earlier attempt was interrupted
        # after checkpointing, continue from there: its calls keep their ids, so the effect
        # journal recognises the ones that already started.
        derived_run_id = host_derive_wakeup_run_id(batch)
        checkpoint = await self._store.load_run_checkpoint(self._tenant_id, derived_run_id)

        loaded: dict[str, Any] | None = None
        if primary["kind"] == "suspension_resolved" and checkpoint is None:
            susp_id = str(primary["payload_json"].get("suspension_id", ""))
            loaded = await self._store.load_suspension(self._tenant_id, susp_id)
            if loaded is None:
                raise RuntimeError(f"Suspended run not found for suspension_id='{susp_id}'")

        run_id = loaded["run_id"] if loaded is not None else derived_run_id
        always_on_tools = create_always_on_tools(
            self._store, self._tenant_id, self._agent_id, run_id, self._outbox_policy, now_fn=now_fn
        )
        base_tools = [*self._tools, *always_on_tools]
        registry = ToolRegistry(base_tools)

        # Only a run that starts from scratch needs memory and skills for its prompt.
        fresh = checkpoint is None and loaded is None
        memory_docs = await self._store.list_memory_documents(self._tenant_id, self._agent_id) if fresh else []
        shared_id = self._shared_memory_agent_id or (self._delegation or {}).get("shared_memory_agent_id")
        shared_docs = (
            await self._store.list_memory_documents(self._tenant_id, shared_id)
            if fresh and shared_id
            else []
        )
        store_skills = await self._store.list_skill_catalog(self._tenant_id, self._agent_id) if fresh else []
        skills = store_skills if store_skills else self._skills

        payload_obj = primary.get("payload_json")
        if not isinstance(payload_obj, dict):
            payload_obj = {}
        group_id = payload_obj.get("group_id") or f"grp:{run_id}"
        depth = int(payload_obj.get("spawn_depth", 0))

        coordinator: SubagentCoordinator | None = None
        if self._subagents:
            batch_untrusted = any(
                host_resolve_inbox_trigger_trust(str(ev.get("source", "")), ev.get("trigger_trust"))
                == "untrusted_external"
                for ev in [primary, *batch.get("coalesced_items", [])]
            )
            is_tainted = bool(
                (loaded or {}).get("tainted")
                or payload_obj.get("tainted")
                or batch_untrusted
            )
            coordinator = SubagentCoordinator(
                agents=self._subagents,
                parent_run_id=run_id,
                parent_agent_id=self._agent_id,
                tenant_id=self._tenant_id,
                group_id=group_id,
                depth=depth,
                tainted=is_tainted,
                store=self._store,
                blob_store=self._blob_store,
                on_event=self._on_event,
                parent_cancel_event=self._cancel_event,
                delegation=self._delegation,
                now_fn=now_fn,
            )
            registry = ToolRegistry([*base_tools, *create_subagent_tools(coordinator)])

        plan_input: dict[str, Any] = {
            "tenant_id": self._tenant_id,
            "agent_id": self._agent_id,
            "batch": batch,
            "suspension": loaded,
            "checkpoint": checkpoint,
            "system_prompt": self._system_prompt,
            "directives": self._directives,
            "memory_documents": memory_docs,
            "shared_memory_documents": shared_docs,
            "skills": skills,
            "tools": registry.schemas(),
            "governance": self._governance or {},
            "now_ms": now_fn(),
        }
        if self._max_turns is not None:
            plan_input["max_turns"] = self._max_turns
        plan = host_plan_wakeup(plan_input)

        mode: dict[str, Any]
        host_metadata: dict[str, Any] | None
        if plan["mode"] == "start":
            # Idempotent: a retry after a failure before any checkpoint starts the run over.
            await self._store.create_run(plan["create_run_cmd"])
            host_metadata = plan["config"].get("host_metadata")
            mode = {"config": plan["config"]}
        elif plan["mode"] == "resume":
            host_metadata = (plan["snapshot"].get("config") or {}).get("host_metadata")
            mode = {"snapshot": plan["snapshot"], "resume_input": plan["input"]}
        else:
            host_metadata = (plan["snapshot"].get("config") or {}).get("host_metadata")
            mode = {"checkpoint": plan["snapshot"]}

        async def _merged_poll(info: dict[str, Any]) -> list[dict[str, Any]]:
            cmds: list[dict[str, Any]] = []
            if self._poll_control is not None:
                res = self._poll_control(info)
                if inspect.isawaitable(res):
                    res = await res
                if res:
                    cmds.extend(res)
            if coordinator is not None:
                cmds.extend(coordinator.drain_notices())
            return cmds

        lineage = (
            {
                "group_id": group_id,
                **({"parent_run_id": payload_obj["parent_run_id"]} if isinstance(payload_obj.get("parent_run_id"), str) else {}),
                "depth": depth,
                "agent_id": self._agent_id,
            }
            if payload_obj.get("group_id")
            else None
        )

        try:
            run_ctx = DriveRunContext(
                tenant_id=self._tenant_id,
                agent_id=self._agent_id,
                run_id=plan["run_id"],
                provider=self._provider,
                tools=registry,
                store=self._store,
                blob_store=self._blob_store,
                risk_classifier=self._risk_classifier,
                risk_classifier_timeout_s=self._risk_classifier_timeout_s,
                taint_guard=self._taint_guard,
                default_tool_timeout_s=self._default_tool_timeout_s,
                max_run_wall_s=self._max_run_wall_s,
                on_event=self._on_event,
                trigger_trust=plan["trigger_trust"],
                tainted=bool(plan["tainted"]),
                lease=batch["lease"],
                acked_inbox_ids=acked_ids,
                approval_channel=self._approval_channel,
                inline_limit_bytes=self._inline_limit_bytes,
                now_fn=now_fn,
                ensure_active=ensure_active,
                cancel_event=self._cancel_event,
                poll_control=_merged_poll if (coordinator is not None or self._poll_control is not None) else None,
                on_memory_proposal=self._on_memory_proposal,
                lineage=lineage,
                on_prepared_request=coordinator.record_parent_request if coordinator is not None else None,
            )
            outcome = await drive_run(run_ctx, **mode)
            # drive_run latches taint on the context; a peer reply carries it back to the requester.
            return outcome, host_metadata, bool(run_ctx.tainted)
        finally:
            if coordinator is not None:
                coordinator.cancel_all("parent_finished")

    def start(self) -> None:
        if self._running:
            return
        self._running = True

        async def _loop() -> None:
            while self._running:
                try:
                    await self.tick_once()
                except Exception as err:
                    # The wakeup was nacked and will be retried; the loop keeps running.
                    report_background_error(self._on_error, err, {"phase": "run", "agent_id": self._agent_id})
                await asyncio.sleep(self._poll_interval_s)

        self._task = asyncio.create_task(_loop())

    def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            self._task = None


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

    async def _execute_step(
        self,
        *,
        step_key: str,
        prompt: str,
        step_agent_id: str,
        provider: LLMProvider,
        system_prompt: str,
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        governance: dict[str, Any] | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        max_turns: int | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        tainted: bool = False,
    ) -> dict[str, Any]:
        registry = ToolRegistry(tools or [])
        model_id = getattr(provider, "model_id", None) or getattr(provider, "model", None) or ""
        digest = host_compute_step_digest(
            {
                "step_key": step_key,
                "prompt": prompt,
                "system_prompt": system_prompt,
                "tools": registry.schemas(),
                "governance": governance or {},
                "model_id": str(model_id),
            }
        )
        run_id = f"{self._group_id}:{step_key}:{uuid.uuid4().hex[:6]}"

        async with self._sem:
            slot = await self._store.acquire_group_slot(
                {
                    "tenant_id": self._tenant_id,
                    "group_id": self._group_id,
                    "run_id": run_id,
                    "agent_id": step_agent_id,
                    "parent_run_id": None,
                    "spawn_depth": 1,
                    "parent_tainted": tainted,
                    "step_memo_key": step_key,
                    "input_digest": digest,
                    "now_ms": self._now_fn(),
                }
            )
            if "MemoHit" in slot:
                return {"output": slot["MemoHit"]["output_json"].get("output", ""), "memo_hit": True, "run_id": run_id}

            cfg: dict[str, Any] = {
                "run_id": run_id,
                "goal": prompt,
                "system_prompt": system_prompt,
                "directives": list(directives or []),
                "tools": registry.schemas(),
                **({"governance": governance} if governance is not None else {}),
            }
            if max_turns:
                cfg["budget"] = {"max_turns": max_turns}

            outcome = await drive_run(
                DriveRunContext(
                    tenant_id=self._tenant_id,
                    agent_id=step_agent_id,
                    run_id=run_id,
                    provider=provider,
                    tools=registry,
                    store=self._store,
                    blob_store=self._blob_store,
                    risk_classifier=risk_classifier,
                    on_event=on_event,
                    on_memory_proposal=on_memory_proposal,
                    lineage={"group_id": self._group_id, "depth": 1, "agent_id": step_agent_id},
                    tainted=bool(slot["Admitted"]["tainted"]),
                    now_fn=self._now_fn,
                ),
                config=cfg,
            )
            if outcome["status"] == "suspended":
                raise FlowSuspendedError(
                    run_id=run_id,
                    suspension_id=str(outcome.get("suspension_id", "")),
                    suspension_kind=outcome.get("suspension_kind"),
                    step_key=step_key,
                    snapshot=outcome.get("snapshot"),
                )
            out_text = outcome.get("output", "")
            usage = outcome.get("usage") or {}
            await self._store.complete_run(
                {
                    "tenant_id": self._tenant_id,
                    "run_id": run_id,
                    "status": "completed" if outcome["status"] == "completed" else ("cancelled" if outcome["status"] == "cancelled" else "failed"),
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
            return {"output": out_text, "memo_hit": False, "run_id": run_id}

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
        res = await self._execute_step(
            step_key=step_key,
            prompt=prompt,
            step_agent_id=self._agent_id,
            provider=self._provider,
            system_prompt=system_prompt,
            tools=tools,
            governance=governance,
            tainted=tainted,
        )
        return {"output": res["output"], "memo_hit": res["memo_hit"]}

    async def run(
        self,
        step_key: str,
        agent: AgentSpec,
        prompt: str,
        *,
        tainted: bool = False,
        on_event: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        return await self._execute_step(
            step_key=step_key,
            prompt=prompt,
            step_agent_id=agent.id,
            provider=agent.model or self._provider,
            system_prompt=agent.system_prompt,
            directives=agent.directives,
            tools=agent.tools,
            governance=agent.governance,
            risk_classifier=agent.risk_classifier,
            max_turns=agent.max_turns,
            on_memory_proposal=agent.on_memory_proposal,
            on_event=on_event or agent.on_event,
            tainted=tainted,
        )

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
