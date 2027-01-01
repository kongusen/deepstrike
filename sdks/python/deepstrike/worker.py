from __future__ import annotations

import asyncio
import inspect
import uuid
from typing import TYPE_CHECKING, Any, Callable

from .errors import DeepStrikeError
from .attachments import offload_payload_attachments
from .driver import DriveRunContext, archive_store, check_archive, drive_run
from .native import (
    AgentStore,
    BlobStore,
    host_compute_step_digest,
    host_derive_wakeup_run_id,
    host_merge_outbox_policy,
    host_plan_delivery,
    host_plan_subagent,
    host_plan_wakeup,
    host_resolve_inbox_trigger_trust,
    now_ms,
)
from .providers import LLMProvider, RecoveryPolicy, resolve_recovery
from .subagents import SubagentCoordinator, create_subagent_tools, has_saved_delegation, wait_contracts
from .tools import ToolDef, ToolRegistry, create_always_on_tools
from .types import GovernancePolicy, RunEvent, RunFailedHandler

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


class LeaseLostError(DeepStrikeError):
    """The worker could not renew its lease mid-run, so another worker may now own the agent.

    The run was stopped before its next effect; the wakeup is retried once the lease is free.
    """

    code = "lease_lost"


class FlowSuspendedError(DeepStrikeError):
    code = "suspended"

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
        archive: bool = False,
        recovery: RecoveryPolicy | None = None,
        system_prompt: str = "You are an always-on assistant.",
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        skills: list[dict[str, Any]] | None = None,
        governance: GovernancePolicy | None = None,
        outbox_policy: dict[str, Any] | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        risk_classifier_timeout_s: float = 5.0,
        taint_guard: str = "defer",
        approval_timeout_ms: int | None = None,
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        max_turns: int | None = None,
        inline_limit_bytes: int = 8192,
        on_event: Callable[[RunEvent], None] | None = None,
        poll_control: Callable[[dict[str, Any]], Any] | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        tainted_memory_proposals: bool = False,
        subagents: list[AgentSpec] | None = None,
        delegation: dict[str, Any] | None = None,
        estimate_cost_usd: Callable[[dict[str, Any]], float] | None = None,
        shared_memory_agent_id: str | None = None,
        on_child_runs_suspended: Callable[[dict[str, Any]], Any] | None = None,
        on_wakeup_complete: Callable[[dict[str, Any], dict[str, Any]], Any] | None = None,
        on_run_failed: RunFailedHandler | None = None,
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
        if recovery is not None:
            resolve_recovery(provider, recovery)  # Reject invalid policy before claiming an inbox event.
        self._provider = provider
        self._archive = archive
        self._recovery = recovery
        self._system_prompt = system_prompt
        self._directives = directives or []
        self._tools = tools or []
        self._skills = skills or []
        self._governance = governance
        self._outbox_policy = host_merge_outbox_policy(outbox_policy)
        self._risk_classifier = risk_classifier
        self._risk_classifier_timeout_s = risk_classifier_timeout_s
        self._taint_guard = taint_guard
        self._approval_timeout_ms = approval_timeout_ms
        self._default_tool_timeout_s = default_tool_timeout_s
        self._max_run_wall_s = max_run_wall_s
        self._max_turns = max_turns
        self._inline_limit_bytes = inline_limit_bytes
        self._on_event = on_event
        self._poll_control = poll_control
        self._on_memory_proposal = on_memory_proposal
        #: See ``AgentSpec.tainted_memory_proposals`` and ``AgentSpec.on_run_failed``.
        self._tainted_memory_proposals = tainted_memory_proposals
        self._on_run_failed = on_run_failed
        self._subagents = list(subagents or [])
        self._delegation = delegation
        self._dispatch_lane: str | None = None
        if delegation and delegation.get("durable_child_waits") is True and delegation.get("durable_child_runs", True):
            self._dispatch_lane = host_plan_subagent({
                "op": "wait_lane", "tenant_id": tenant_id, "agent_id": agent_id,
            })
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

    @property
    def dispatch_lane(self) -> str | None:
        """The optional Inbox address for child work under a separate lease."""
        return self._dispatch_lane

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
        if batch is None and self._dispatch_lane is not None:
            batch = await self._store.claim_next_wakeup({**claim_cmd, "agent_id": self._dispatch_lane})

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
        primary = batch["primary"]
        if not host_plan_subagent({
            "op": "wait_batch", "tenant_id": self._tenant_id, "agent_id": self._agent_id,
            "dispatch_lane": self._dispatch_lane, "batch": batch,
        }):
            raise RuntimeError("wakeup_lease_mismatch")
        # The scheduler may have held this batch past its lease expiry.
        try:
            lease = await self._store.renew_lease(
                {"lease": lease, "extend_ms": self._lease_ms, "now_ms": clock()}
            )
        except Exception as err:
            raise LeaseLostError(f"lost the lease on agent '{self._agent_id}': {err}") from err
        lease_lost: list[LeaseLostError] = []
        lease_lost_event = asyncio.Event()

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
                    lease_lost_event.set()
                    return

        def ensure_lease_held() -> None:
            if lease_lost:
                raise lease_lost[0]

        def stop_for_child(reason: str) -> None:
            # A child can observe a takeover before the heartbeat. An ambiguous
            # write likewise requires another attempt, not a parent completion.
            if not lease_lost:
                lease_lost.append(LeaseLostError(reason))
            lease_lost_event.set()

        renew_task = asyncio.create_task(_renew_loop())
        outcome: dict[str, Any] | None = None
        try:
            internal = primary["kind"] in ("subagent_dispatch", "subagent_ready")
            on_lane = primary["agent_id"] == self._dispatch_lane
            allow_wake = on_lane == (primary["kind"] == "subagent_dispatch")
            if allow_wake and self._should_wake is not None and not internal:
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
                outcome, run_config, run_tainted = await self._execute_wakeup(
                    batch, acked_ids, clock, ensure_lease_held, lease_lost_event, stop_for_child,
                )
                if outcome is None:
                    # Dispatch and stale deliveries have already committed their own acknowledgements.
                    return {"woke": True, "outcome": None}
                if outcome["status"] == "suspended":
                    sk = outcome.get("suspension_kind") or {}
                    managed = isinstance(sk.get("metadata"), dict) and "delegation_wait_v1" in sk["metadata"]
                    if sk.get("kind") == "child_runs" and not managed and self._on_child_runs_suspended is not None:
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
                    # A parked child's final claim can fail while the parent drains.
                    ensure_lease_held()
                    done_ts = clock()
                    host_metadata = run_config.get("host_metadata") or {}
                    peer_reply = host_metadata.get("peer_reply")
                    reply = host_plan_subagent({
                        "op": "peer_reply", "tenant_id": self._tenant_id, "peer_reply": peer_reply,
                        "output": str(outcome.get("output") or outcome.get("reason") or ""),
                        "is_error": outcome["status"] != "completed",
                        "tainted": run_tainted, "now_ms": done_ts,
                    }) if peer_reply else None
                    follow_up = None
                    if not peer_reply:
                        follow_up = await self._failed_run_follow_up(batch, outcome, run_config, run_tainted, clock)
                        ensure_lease_held()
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
                    if reply or follow_up:
                        complete_cmd["follow_up_inbox_events"] = [ev for ev in (reply, follow_up) if ev]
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

    async def _failed_run_follow_up(
        self, batch: dict[str, Any], outcome: dict[str, Any], run_config: dict[str, Any], tainted: bool,
        clock: Callable[[], int],
    ) -> dict[str, Any] | None:
        """Ask the host what to queue in place of a failed run."""
        if self._on_run_failed is None or outcome["status"] != "failed":
            return None
        host_metadata = run_config.get("host_metadata")
        follow_up = self._on_run_failed({
            "batch": batch,
            "outcome": outcome,
            "goal": run_config["goal"],
            "attempt": host_plan_subagent({"op": "run_attempt", "host_metadata": host_metadata}),
            "tainted": tainted,
        })
        if inspect.isawaitable(follow_up):
            follow_up = await follow_up
        if not follow_up:
            return None
        payload = await offload_payload_attachments(follow_up["payload"], self._tenant_id, self._blob_store)
        return host_plan_subagent({
            "op": "run_follow_up", "tenant_id": self._tenant_id, "agent_id": self._agent_id,
            "run_id": outcome["run_id"], "host_metadata": host_metadata,
            "follow_up": {**follow_up, "payload": payload}, "tainted": tainted, "now_ms": clock(),
        })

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
            claim = host_plan_delivery(
                {
                    "op": "prepare",
                    "tenant_id": self._tenant_id,
                    "agent_id": self._agent_id,
                    "now_ms": clock(),
                    "message": {
                        k: msg[k] for k in ("id", "tenant_id", "agent_id", "attempts", "status", "not_before_ms")
                    },
                }
            )
            if claim is None:
                continue
            receipt = {"tenant_id": self._tenant_id, "message_id": msg["id"], "claim": claim}
            try:
                dres = self._deliver(msg)
                if inspect.isawaitable(dres):
                    await dres
            except Exception as err:
                report_background_error(
                    self._on_error,
                    err,
                    {"phase": "deliver", "agent_id": self._agent_id, "message_id": receipt["message_id"]},
                )
                await self._store.mark_outbox_failed({**receipt, "retry_after_ms": 60_000, "now_ms": clock()})
                continue
            # A lost acknowledgement is not a failed delivery. Leave the claim intact.
            await self._store.mark_outbox_delivered({**receipt, "now_ms": clock()})
            delivered_outbox += 1
        return delivered_outbox

    async def _execute_wakeup(
        self,
        batch: dict[str, Any],
        acked_ids: list[str],
        now_fn: Callable[[], int],
        ensure_active: Callable[[], None],
        lease_lost_event: asyncio.Event,
        stop_for_child: Callable[[str], None],
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None, bool]:
        primary = batch["primary"]
        # Every attempt at this wakeup drives the same run. If an earlier attempt was interrupted
        # after checkpointing, continue from there: its calls keep their ids, so the effect
        # journal recognises the ones that already started.
        derived_run_id = host_derive_wakeup_run_id(batch)
        internal = primary["kind"] in ("subagent_dispatch", "subagent_ready")
        checkpoint = None if internal else await self._store.load_run_checkpoint(self._tenant_id, derived_run_id)

        loaded: dict[str, Any] | None = None
        route: dict[str, Any] | None = None
        if internal or (primary["kind"] == "suspension_resolved" and checkpoint is None):
            payload = primary.get("payload_json")
            susp_id = str(payload.get("suspension_id", "")) if isinstance(payload, dict) else ""
            loaded = await self._store.load_suspension(self._tenant_id, susp_id)
            if internal:
                route = host_plan_subagent({
                    "op": "wait_route", "batch": batch, "loaded": loaded,
                    "contracts": wait_contracts(self._subagents), "now_ms": now_fn(),
                })
                if loaded is None and primary["kind"] == "subagent_ready":
                    checkpoint = await self._store.load_run_checkpoint(self._tenant_id, derived_run_id)
                    if checkpoint is not None and host_plan_subagent({
                        "op": "wait_checkpoint", "batch": batch, "checkpoint": checkpoint,
                    }):
                        route = {"action": "ready"}
                if route["action"] == "skip":
                    await self._store.ack_wakeup({
                        "lease": batch["lease"], "event_ids": acked_ids,
                        "release_lease": True, "now_ms": now_fn(),
                    })
                    return None, None, False
            elif loaded is None:
                # Another resolution already consumed this round.
                await self._store.ack_wakeup({
                    "lease": batch["lease"], "event_ids": acked_ids,
                    "release_lease": True, "now_ms": now_fn(),
                })
                return None, None, False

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
        saved = (checkpoint or loaded or {}).get("snapshot")
        check_archive(archive_store(self._archive, self._store, self._agent_id), saved)
        saved_cfg = (saved or {}).get("config") or {}
        saved_lineage = (saved_cfg.get("host_metadata") or {}).get("delegation_lineage") or {}
        group_id = saved_lineage.get("group_id") or payload_obj.get("group_id") or f"grp:{run_id}"
        depth = int(saved_lineage.get("depth", payload_obj.get("spawn_depth", 0)))

        coordinator: SubagentCoordinator | None = None
        managed_waits = False
        dispatch = route is not None and route["action"] == "dispatch"
        if self._subagents or has_saved_delegation(saved):
            batch_untrusted = any(
                host_resolve_inbox_trigger_trust(str(ev.get("source", "")), ev.get("trigger_trust"))
                == "untrusted_external"
                for ev in [primary, *batch.get("coalesced_items", [])]
            )
            is_tainted = bool(
                (checkpoint or {}).get("tainted")
                or (loaded or {}).get("tainted")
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
                archive=self._archive,
                blob_store=self._blob_store,
                on_event=self._on_event,
                parent_cancel_event=self._cancel_event,
                parent_lease=batch["lease"],
                ensure_active=ensure_active,
                lease_lost_event=lease_lost_event,
                stop_parent=stop_for_child,
                delegation=self._delegation,
                durable_by_default=True,
                now_fn=now_fn,
            )
            managed_waits = coordinator.durable and self._dispatch_lane is not None
            if dispatch:
                registry = ToolRegistry(create_subagent_tools(coordinator))
            elif self._subagents:
                registry = ToolRegistry([
                    *base_tools, *create_subagent_tools(coordinator, defer_waits=managed_waits),
                ])

        if dispatch:
            if not managed_waits or coordinator is None or loaded is None or route is None:
                raise RuntimeError("durable_child_waits_disabled")
            # Only built-ins that the kernel already authorized may run here.
            # Recovery first reattaches old slots and restores the original parent frame.
            try:
                await coordinator.restore_children(saved)
                await coordinator.prepare_batch(saved["turn_settlement"]["assistant_turn"]["tool_calls"])

                async def _invoke(call: dict[str, Any]) -> str:
                    ensure_active()
                    tool_def = registry.get(call["name"])
                    if tool_def is None:
                        raise RuntimeError("missing_child_wait_tool")
                    output = await tool_def.fn(call["arguments"], {
                        "call_id": call["id"], "tainted": is_tainted, "mark_tainted": coordinator.mark_tainted,
                    })
                    if not isinstance(output, str):
                        raise RuntimeError("invalid_child_result")
                    return output

                calls = route["calls"]
                results = await asyncio.gather(*(_invoke(call) for call in calls))
                ensure_active()
                cmd = host_plan_subagent({
                    "op": "wait_finish", "batch": batch, "loaded": loaded,
                    "outputs": {call["id"]: result for call, result in zip(calls, results)},
                    "delegations": {
                        "delegation_cursor": coordinator.delegation_cursor(),
                        "delegation_pending": coordinator.pending_backgrounds(),
                    },
                    "tainted": coordinator.tainted, "now_ms": now_fn(),
                })
                lease_lost_event.set()
                await self._store.commit_suspension(cmd)
                return None, None, coordinator.tainted
            finally:
                lease_lost_event.set()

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
            "tainted_memory_proposals": self._tainted_memory_proposals and self._on_memory_proposal is not None,
            "skills": skills,
            "tools": registry.schemas(),
            "governance": self._governance or {},
            "now_ms": now_fn(),
        }
        if self._max_turns is not None:
            plan_input["max_turns"] = self._max_turns
        plan = host_plan_wakeup(plan_input)

        mode: dict[str, Any]
        run_config: dict[str, Any]
        if plan["mode"] == "start":
            # Idempotent: a retry after a failure before any checkpoint starts the run over.
            await self._store.create_run(plan["create_run_cmd"])
            run_config = plan["config"]
            mode = {"config": plan["config"]}
        elif plan["mode"] == "resume":
            run_config = plan["snapshot"]["config"]
            mode = {"snapshot": plan["snapshot"], "resume_input": plan["input"]}
        else:
            run_config = plan["snapshot"]["config"]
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
                cmds.extend(coordinator.poll_notices())
            return cmds

        drain_started = False

        def _handoff_children() -> None:
            nonlocal drain_started
            drain_started = True
            # A new lease can take over admitted runs. No cancellation settlement
            # may consume their outstanding grants or pending approvals.
            lease_lost_event.set()

        async def _drain_children(reason: str = "parent_finished") -> None:
            nonlocal drain_started
            if coordinator is not None and not drain_started:
                # Child writes require this wakeup's lease. A failed drain must
                # prevent suspension and must not be retried by the finally block.
                drain_started = True
                await coordinator.cancel_all(reason)

        lineage = (
            {
                "group_id": group_id,
                **({"parent_run_id": payload_obj["parent_run_id"]} if isinstance(payload_obj.get("parent_run_id"), str) else {}),
                "depth": depth,
                "agent_id": self._agent_id,
            }
            if payload_obj.get("group_id") or saved_lineage
            else None
        )

        try:
            run_ctx = DriveRunContext(
                tenant_id=self._tenant_id,
                agent_id=self._agent_id,
                run_id=plan["run_id"],
                provider=self._provider,
                recovery=self._recovery,
                archive=self._archive,
                tools=registry,
                store=self._store,
                blob_store=self._blob_store,
                risk_classifier=self._risk_classifier,
                risk_classifier_timeout_s=self._risk_classifier_timeout_s,
                taint_guard=self._taint_guard,
                approval_timeout_ms=self._approval_timeout_ms,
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
                shared_memory_agent_id=shared_id,
                lineage=lineage,
                on_prepared_request=coordinator.record_parent_request if coordinator is not None else None,
                before_commit_suspension=(lambda: _drain_children("parent_suspended")) if coordinator is not None else None,
                before_archive_terminal=_drain_children if coordinator is not None else None,
                check_child_archive=coordinator.check_archive if coordinator is not None else None,
                durable_child_runs=coordinator is not None and coordinator.durable,
                prepare_batch=coordinator.prepare_batch if coordinator is not None else None,
                delegation_cursor=coordinator.delegation_cursor if coordinator is not None else None,
                delegation_pending=coordinator.pending_backgrounds if managed_waits else None,
                before_managed_wait=_handoff_children if managed_waits else None,
            )
            if coordinator is not None:
                if plan["tainted"]:
                    coordinator.mark_tainted()
                await coordinator.restore_children(mode.get("checkpoint") or mode.get("snapshot"))
            outcome = await drive_run(run_ctx, **mode)
            # drive_run latches taint on the context; a peer reply carries it back to the requester.
            return outcome, run_config, bool(run_ctx.tainted)
        finally:
            await _drain_children()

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
        archive: bool = False,
        recovery: RecoveryPolicy | None = None,
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        governance: GovernancePolicy | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        max_turns: int | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        on_event: Callable[[RunEvent], None] | None = None,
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
                "agent_id": step_agent_id,
                "directives": list(directives or []),
                "tainted": tainted,
                "max_turns": max_turns,
                "tool_policy": [
                    {"name": t.schema["name"], "trust_tier": t.trust_tier, "side_effect": t.side_effect,
                     "sensitive": bool(t.sensitive), "taint_guard_exempt": bool(t.taint_guard_exempt)}
                    for t in tools or []
                ],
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
                hit = slot["MemoHit"]["output_json"]
                return {"output": hit.get("output", ""), "memo_hit": True, "run_id": hit.get("run_id", run_id)}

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

            async def _check_group() -> None:
                group = await self._store.get_run_group(self._tenant_id, self._group_id)
                if group is None or group["status"] != "active":
                    raise RuntimeError(f"durable_flow step '{step_key}' failed: group_cancelled")
                run_ctx.tainted |= bool(group.get("tainted"))

            run_ctx = DriveRunContext(
                tenant_id=self._tenant_id,
                agent_id=step_agent_id,
                run_id=run_id,
                provider=provider,
                recovery=recovery,
                archive=archive,
                tools=registry,
                store=self._store,
                blob_store=self._blob_store,
                risk_classifier=risk_classifier,
                on_event=on_event,
                on_memory_proposal=on_memory_proposal,
                lineage={"group_id": self._group_id, "depth": 1, "agent_id": step_agent_id},
                tainted=bool(slot["Admitted"]["tainted"]),
                now_fn=self._now_fn,
                check_child_authority=_check_group,
                before_commit_suspension=_check_group,
            )
            try:
                outcome = await drive_run(run_ctx, config=cfg)
            except (Exception, asyncio.CancelledError):
                # A lost suspension acknowledgement must leave that approval pending.
                try:
                    await self._store.complete_run({
                        "tenant_id": self._tenant_id, "run_id": run_id, "status": "failed",
                        "output_json": {"host_error": True},
                        "tokens_used": int((run_ctx.interrupted_usage or {}).get("total_tokens", 0)),
                        "cost_used_usd": 0.0,
                        "lease": None, "acked_inbox_ids": [], "now_ms": self._now_fn(),
                    })
                except Exception:
                    pass
                raise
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
                    "output_json": {"output": out_text, "run_id": run_id},
                    "tokens_used": int(usage.get("total_tokens", 0)),
                    "cost_used_usd": 0.0,
                    "lease": None,
                    "acked_inbox_ids": [],
                    "now_ms": self._now_fn(),
                }
            )
            if outcome["status"] != "completed":
                raise RuntimeError(f"durable_flow step '{step_key}' failed: {outcome.get('reason')}")
            # Cancellation can win after the last effect, before complete_run.
            # An idempotent terminal write alone does not prove our outcome won.
            await _check_group()
            return {"output": out_text, "memo_hit": False, "run_id": run_id}

    async def agent(
        self,
        step_key: str,
        prompt: str,
        *,
        system_prompt: str = "You are a focused task agent.",
        tools: list[ToolDef] | None = None,
        governance: GovernancePolicy | None = None,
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
        on_event: Callable[[RunEvent], None] | None = None,
    ) -> dict[str, Any]:
        return await self._execute_step(
            step_key=step_key,
            prompt=prompt,
            step_agent_id=agent.id,
            provider=agent.model or self._provider,
            recovery=agent.recovery,
            archive=agent.archive,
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
