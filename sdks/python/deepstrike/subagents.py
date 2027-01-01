from __future__ import annotations

import asyncio
import json
import math
import uuid
from copy import deepcopy
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, Awaitable, Callable, TypeVar

from .attachments import child_runs_pending
from .driver import (
    ChildExecutionAction,
    DecisionArchiveError,
    DriveRunContext,
    archive_store,
    check_archive,
    drive_run,
)
from .native import AgentStore, BlobStore, host_plan_subagent, now_ms
from .tools import ToolDef, ToolRegistry, tool
from .types import RunEvent, ToolContext

if TYPE_CHECKING:
    from .facade import AgentSpec

_T = TypeVar("_T")
_DRAIN_TIMEOUT_S = 5.0


class _LostAuthority(RuntimeError):
    """A different execution owns this run. Never settle on its behalf."""


def _child_resolution(requests: list[dict[str, Any]], decision: dict[str, Any]) -> dict[str, Any]:
    """Validate the decision with the shared runtime before consuming the suspension."""
    # JSON stringifies integer keys, which could silently bind a different call.
    overrides = decision.get("per_call") if isinstance(decision, dict) else None
    if isinstance(overrides, dict) and any(not isinstance(key, str) for key in overrides):
        raise ValueError("per_call keys must be strings")
    try:
        plan = host_plan_subagent({"op": "approval", "requests": requests, "decision": decision})
    except (RuntimeError, TypeError) as err:
        raise ValueError(str(err)) from err
    if plan["error"]:
        raise ValueError(plan["error"])
    return plan["resolution"]


def _result_view(result: dict[str, Any]) -> dict[str, Any]:
    """Keep the cached approval and usage independent of every caller's copy."""
    return deepcopy(result)


def has_saved_delegation(snapshot: dict[str, Any] | None) -> bool:
    """A changed registry must not hide the original parent's live delegations."""
    tools = ((snapshot or {}).get("config") or {}).get("tools") or []
    return any(t.get("name") == "spawn_agent" for t in tools)


def _contract(spec: AgentSpec) -> dict[str, Any]:
    """Only serializable policy observations cross the runtime boundary."""
    policy = spec.subagent_policy or {}
    return {
        "governance": spec.governance,
        "taint_guard": spec.taint_guard or "defer",
        "system_prompt": spec.system_prompt or "",
        "tools": [
            {
                "name": t.schema["name"], "side_effect": t.side_effect,
                "sensitive": t.sensitive, "taint_guard_exempt": t.taint_guard_exempt,
                "trust_tier": t.trust_tier, "parameters": t.schema["parameters"],
                **({"business_key": True} if t.business_key is not None else {}),
            }
            for t in spec.tools
        ],
        "memory_policy": policy.get("memory_policy", "inherit_pinned_readonly"),
        "allow_memory_writes": bool(policy.get("allow_memory_writes", False)),
        "can_spawn_subagents": bool(policy.get("can_spawn_subagents", True)),
    }


def wait_contracts(agents: list[AgentSpec]) -> dict[str, str]:
    return {
        agent.id: host_plan_subagent({"op": "contract", "contract": _contract(agent)})["digest"]
        for agent in agents
    }


def _prompt_memory(doc: dict[str, Any]) -> dict[str, Any]:
    """Keep Store metadata and unpinned bodies out of the native JSON request."""
    fields: dict[str, Any] = {key: str(doc.get(key, "")) for key in ("id", "slot", "name", "summary")}
    fields["pinned"] = bool(doc.get("pinned"))
    if fields["pinned"]:
        fields["body_markdown"] = str(doc.get("body_markdown", ""))
    return fields


def _format_child_history(
    prior_history: list[dict[str, Any]],
    goal: str,
    last_turns: list[dict[str, Any]],
    final_output: str,
) -> list[dict[str, Any]]:
    suffix = last_turns[len(prior_history) :]
    return [
        *prior_history,
        {"role": "user", "content": goal},
        *suffix,
        {"role": "assistant", "content": final_output},
    ]


@dataclass
class _ChildBudget:
    """Without a Store, every level of the delegation tree uses one balance."""

    totals: dict[str, Any]
    reserved: int = 0
    unfinished: int = 0


@dataclass
class ChildRunRecord:
    run_id: str
    agent_id: str
    parent_call_id: str
    status: str = "running"
    output: str | None = None
    error: str | None = None
    usage: dict[str, Any] | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    snapshot: Any = None
    suspension_id: str | None = None
    approval_requests: list[dict[str, Any]] | None = None
    pending_claim: dict[str, Any] | None = None
    background: bool = False
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    cancel_reason: str = "user_requested"
    task: asyncio.Task[dict[str, Any]] | None = None
    waiting_for_slot: bool = False
    # The child processed untrusted content. Its output carries that taint back to whichever run
    # reads it (INV-11): the coordination tools and ``[SUBAGENT_EVENT]`` notices mark the parent.
    # A follow-up (``send_to_agent``) inherits it, and a resume restates it.
    tainted: bool = False
    # Goal and starting history of this run, kept so a resumed run can rebuild its history.
    goal: str | None = None
    start_history: list[dict[str, Any]] | None = None
    request: dict[str, Any] | None = None
    input_digest: str | None = None
    busy: bool = False
    token_grant: int | None = None
    notice_position: tuple[int, int] | None = None

    def result(self) -> dict[str, Any]:
        if self.busy:
            return {"status": "error", "error": "child_busy", "child_run_id": self.run_id}
        out = {"status": self.status, "child_run_id": self.run_id, "agent_id": self.agent_id}
        if self.status == "completed":
            out.update(output=self.output, usage=deepcopy(self.usage or {}))
        elif self.status == "suspended":
            out.update(suspension_id=self.suspension_id, requests=deepcopy(self.approval_requests or []))
        elif self.status in ("failed", "cancelled"):
            out.update(error=self.error, output=self.output)
        return out

    def plan_transition(self, event: str, expected_suspension_id: str | None = None) -> dict[str, Any]:
        plan = host_plan_subagent({
            "op": "transition",
            "phase": self.status,
            "event": event,
            "suspension_id": self.pending_claim["suspension_id"] if self.pending_claim else None,
            "expected_suspension_id": expected_suspension_id,
        })
        if plan["error"]:
            raise RuntimeError(f'{plan["error"]}: {self.run_id}')
        return plan

    async def _finish_store_write(self, operation: Awaitable[_T]) -> _T:
        """A cancelled waiter cannot roll back a Store write already dispatched to a thread."""
        pending = asyncio.ensure_future(operation)
        try:
            return await asyncio.shield(pending)
        except asyncio.CancelledError:
            # Learn whether admission succeeded before releasing the slot. A terminal write
            # that already started must likewise settle to its actual outcome.
            self.cancel_event.set()
            return await pending


class _ExecutionPermit:
    """A drive may give up its place while its admission and grant stay live."""

    def __init__(self, pool: asyncio.Semaphore, record: ChildRunRecord) -> None:
        self._pool = pool
        self._record = record
        self.held = False

    async def acquire(self) -> None:
        self._record.waiting_for_slot = True
        try:
            await self._pool.acquire()
            self.held = True
        finally:
            self._record.waiting_for_slot = False

    def release(self) -> None:
        if self.held:
            self.held = False
            self._pool.release()


class SubagentCoordinator:
    """Coordinates sub-agent delegation with RunGroup quotas, sibling approval bubbling, and background notices."""

    def __init__(
        self,
        *,
        agents: list[AgentSpec],
        parent_run_id: str,
        parent_agent_id: str,
        tenant_id: str = "default",
        group_id: str | None = None,
        depth: int = 0,
        tainted: bool = False,
        store: AgentStore | None = None,
        archive: bool = False,
        blob_store: BlobStore | None = None,
        on_event: Callable[[RunEvent], None] | None = None,
        parent_cancel_event: asyncio.Event | None = None,
        parent_lease: dict[str, Any] | None = None,
        ensure_active: Callable[[], None] | None = None,
        lease_lost_event: asyncio.Event | None = None,
        stop_parent: Callable[[str], None] | None = None,
        delegation: dict[str, Any] | None = None,
        now_fn: Callable[[], int] = now_ms,
        durable_by_default: bool = False,
    ) -> None:
        self.tenant_id = tenant_id
        self.parent_run_id = parent_run_id
        self.parent_agent_id = parent_agent_id
        self.group_id = group_id or f"grp:{parent_run_id}"
        self.depth = depth
        self.tainted = bool(tainted)
        self._store = store
        self._decision_store = archive_store(archive, store, parent_agent_id)
        self._archive_failure: DecisionArchiveError | None = None
        self._blob_store = blob_store
        self._on_event = on_event
        self._parent_cancel_event = parent_cancel_event
        self._parent_lease = parent_lease
        self._ensure_active = ensure_active
        self._lease_lost_event = lease_lost_event
        self._stop_parent = stop_parent
        self._delegation = delegation or {}
        self.durable = store is not None and self._delegation.get("durable_child_runs", durable_by_default)
        self._owner_id = uuid.uuid4().hex if self.durable else None
        self._restored = not self.durable
        self._restore_lock = asyncio.Lock()
        self._now_fn = now_fn
        self._agents: dict[str, AgentSpec] = {a.id: a for a in agents}
        self._children: dict[str, ChildRunRecord] = {}
        self._pending_notices: dict[tuple[int, int], dict[str, Any] | None] = {}
        self._batch_entries: dict[str, dict[str, Any]] = {}
        self._batch_id = 0
        self._visible_batch = 0
        self._cursor = 0
        self._parent_turn: int | None = None
        self._last_parent_state_turn = ""
        self._last_parent_turns: list[dict[str, Any]] = []
        self._group_ensured = False
        self._group_lock = asyncio.Lock()
        self._sem = asyncio.Semaphore(max(1, int(self._delegation.get("max_concurrent", 4))))
        self._total_started = 0
        limit = self._delegation.get("max_total_tokens")
        self._budget = _ChildBudget({
            "max_tokens": int(limit) if limit is not None else None,
            "tokens_used": 0,
            "cost_used_usd": 0.0,
        })

    def record_parent_request(self, req: dict[str, Any]) -> None:
        self._visible_batch = self._batch_id
        self._parent_turn = req.get("turn")
        self._last_parent_state_turn = str(req.get("state_turn", ""))
        # Providers and on_prepared_request handlers receive a mutable request.
        # A shallow list copy still shares each message and nested attachment.
        self._last_parent_turns = deepcopy(req.get("turns") or [])

    def _next_batch(self) -> int:
        self._batch_id += 1
        return self._batch_id

    def _balance(self, group: dict[str, Any] | None) -> dict[str, Any]:
        """The runtime merges overlapping local and persisted usage."""
        return {
            "budget": self._budget.totals,
            "tokens_reserved": int((group or {}).get("tokens_reserved") or self._budget.reserved),
            "group": {
                "max_tokens": group.get("max_total_tokens"),
                "tokens_used": int(group.get("tokens_used") or 0),
            } if group is not None else None,
        }

    async def _batch_plan(
        self, calls: list[dict[str, str]], batch_tokens: int | None = None,
    ) -> list[dict[str, Any]]:
        self._check_lease()
        group = await self._store.get_run_group(self.tenant_id, self.group_id) if self._store else None
        observation = self._balance(group)
        totals = host_plan_subagent({"op": "budget", **observation})["budget"]
        return host_plan_subagent({
            "op": "batch", "calls": calls, "batch_tokens": batch_tokens,
            "max_tokens": totals["max_tokens"], "tokens_used": totals["tokens_used"],
            "tokens_reserved": observation["tokens_reserved"],
            "max_tokens_per_child": self._delegation.get("max_tokens_per_child"),
        })["entries"]

    async def prepare_batch(self, calls: list[dict[str, str]]) -> None:
        """Plan a whole tool dispatch once in the kernel's submission order."""
        self._batch_entries.clear()
        if not any(call["name"] in ("spawn_agent", "send_to_agent") for call in calls):
            return
        await self.restore_children()
        # A parent may retry after only a prefix of this batch was admitted.
        # Only durable runs identify retries by call ID. An ephemeral parent
        # can reuse the same ID on a later turn without reusing a notice slot.
        saved = {}
        if self.durable:
            ids = {call["id"] for call in calls}
            saved = next((
                rec.request for rec in self._children.values()
                if rec.parent_call_id in ids and rec.request and rec.request.get("batch") is not None
            ), {})
        batch = saved["batch"] if saved else self._next_batch()
        entries = await self._batch_plan(calls, saved.get("batch_tokens"))
        self._batch_entries = {entry["call_id"]: {**entry, "batch": batch} for entry in entries}

    def _expect_notice(self, record: ChildRunRecord, *, submitted: bool = False) -> None:
        if record.background:
            req = record.request if submitted and record.request else {}
            batch = req.get("batch")
            record.notice_position = (
                batch if batch is not None else self._next_batch(), req.get("index") or 0,
            )
            self._pending_notices[record.notice_position] = None

    def delegation_cursor(self) -> int:
        return self._cursor

    def pending_backgrounds(self) -> list[dict[str, Any]]:
        """A queued background call may have returned an id before its first Store admission."""
        return [
            {"run_id": rec.run_id, "input_digest": rec.input_digest,
             "request": rec.request, "token_grant": rec.token_grant}
            for rec in self._children.values()
            if rec.background and rec.status == "running" and rec.request is not None
        ]

    def pending_wait(self, name: str, args: dict[str, Any], call_id: str) -> dict[str, Any] | None:
        if not self.durable or self._parent_lease is None:
            return None
        pending = host_plan_subagent({
            "op": "wait_pending", "name": name, "args": args, "call_id": call_id,
            "tenant_id": self.tenant_id, "run_id": self.parent_run_id,
            "contracts": wait_contracts(list(self._agents.values())),
        })
        if pending is None:
            return None
        ids, metadata = pending
        return child_runs_pending(ids, metadata=metadata)

    def _admission_plan(self, started: int, background: bool) -> dict[str, Any]:
        max_runs = self._delegation.get("max_total_runs")
        return host_plan_subagent({
            "op": "admission", "depth": self.depth,
            "max_depth": int(self._delegation.get("max_depth", 3)),
            "started": started,
            "max_total_runs": int(max_runs) if max_runs is not None else None,
            "background": background,
            "allow_background": self._delegation.get("allow_background") is not False,
        })

    def poll_notices(self) -> list[dict[str, Any]]:
        """A parent observes background results only after a subsequent request."""
        return self.drain_notices(through_batch=self._visible_batch)

    def drain_notices(self, *, through_batch: int | None = None) -> list[dict[str, Any]]:
        if not self._pending_notices:
            return []
        order = sorted(self._pending_notices)
        plan = host_plan_subagent({
            "op": "ready_prefix",
            "through_batch": through_batch,
            "pending": [
                {"batch": key[0], "ready": self._pending_notices[key] is not None} for key in order
            ],
        })
        notices = []
        for key in order[:plan["count"]]:
            notice = self._pending_notices.pop(key)
            assert notice is not None
            notices.append(notice)
            self._cursor = max(self._cursor, key[0])
        return notices

    def children_tainted(self, run_ids: Any) -> bool:
        """Whether any of these child runs ended tainted, so its output must taint the reader."""
        return any(getattr(self._children.get(str(rid)), "tainted", False) for rid in run_ids)

    def _push_notice(self, record: ChildRunRecord, detail: str) -> None:
        plan = host_plan_subagent({
            "op": "notice",
            "run_id": record.run_id,
            "agent_id": record.agent_id,
            "status": record.status,
            "detail": detail,
        })
        notice: dict[str, Any] = {"cmd": "inject_notice", "text": plan["text"]}
        if record.tainted:
            notice["tainted"] = True
        if record.notice_position is None:
            self._expect_notice(record)
        assert record.notice_position is not None
        self._pending_notices[record.notice_position] = notice
        record.notice_position = None

    def mark_tainted(self) -> None:
        """Monotonically mark this coordinator tainted (INV-11)."""
        self.tainted = True

    def list_available_agents(self) -> list[dict[str, str]]:
        return [
            {
                "id": a.id,
                "description": getattr(a, "description", None)
                or a.system_prompt[:120]
                or "Specialized sub-agent.",
            }
            for a in self._agents.values()
        ]

    def get_child(self, run_id: str) -> ChildRunRecord | None:
        record = self._children.get(run_id)
        if record is None:
            return None
        # Expose the live task, but keep its replay data and approval binding private.
        return replace(
            record, snapshot=deepcopy(record.snapshot), pending_claim=deepcopy(record.pending_claim),
            approval_requests=deepcopy(record.approval_requests), request=deepcopy(record.request),
            history=deepcopy(record.history), start_history=deepcopy(record.start_history), usage=deepcopy(record.usage),
        )

    @staticmethod
    def _check_contract(spec: AgentSpec | None, request: dict[str, Any], run_id: str) -> AgentSpec:
        if spec is None or host_plan_subagent({
            "op": "contract", "contract": _contract(spec),
        })["digest"] != request["contract_digest"]:
            raise RuntimeError(f"child_contract_changed: {run_id}")
        return spec

    async def _validated_children(self) -> list[dict[str, Any]]:
        """Check the entire live subtree before transferring even the first slot."""
        assert self._store is not None
        direct = []
        pending = [(self.parent_run_id, self._agents)]
        seen = {self.parent_run_id}
        while pending:
            parent, agents = pending.pop()
            self._check_lease()
            rows = await self._store.list_child_runs({
                "tenant_id": self.tenant_id, "group_id": self.group_id, "parent_run_id": parent,
            })
            if parent == self.parent_run_id:
                direct = rows
            for row in rows:
                if row["status"] not in ("running", "suspended"):
                    continue
                rid = row["run_id"]
                if rid in seen:
                    raise RuntimeError(f"invalid_child_hierarchy: {rid}")
                seen.add(rid)
                spec = self._check_contract(agents.get(row["agent_id"]), row["request"], rid)
                if suspension := row.get("suspension"):
                    check_archive(archive_store(spec.archive, self._store, spec.id), suspension["snapshot"])
                elif not spec.archive:
                    checkpoint = await self._store.load_run_checkpoint(self.tenant_id, rid)
                    if checkpoint:
                        check_archive(None, checkpoint["snapshot"])
                pending.append((rid, {a.id: a for a in spec.subagents}))
        return direct

    async def _acquire(self, record: ChildRunRecord) -> dict[str, Any]:
        assert self._store is not None
        cmd = {
            "tenant_id": self.tenant_id,
            "group_id": self.group_id,
            "run_id": record.run_id,
            "agent_id": record.agent_id,
            "parent_run_id": self.parent_run_id,
            "parent_lease": self._parent_lease,
            "spawn_depth": self.depth + 1,
            "parent_tainted": self.tainted or record.tainted,
            "now_ms": self._now_fn(),
        }
        if self.durable:
            cmd.update(
                input_digest=record.input_digest,
                delegation={"owner_id": self._owner_id, "request": record.request},
            )
        if record.token_grant is not None:
            cmd["token_grant"] = record.token_grant
        try:
            return await record._finish_store_write(self._store.acquire_group_slot(cmd))
        except Exception as err:
            if self._observe_store_error(err):
                raise _LostAuthority(str(err)) from err
            if self.durable and self._parent_lease is not None:
                # Distinguish a rejected admission from an admitted child whose
                # transaction reply was lost. A failed read is also ambiguous.
                try:
                    rows = await self._store.list_child_runs({
                        "tenant_id": self.tenant_id, "group_id": self.group_id, "parent_run_id": self.parent_run_id,
                    })
                    admitted = any(
                        r["run_id"] == record.run_id and r["input_digest"] == record.input_digest for r in rows
                    )
                except Exception:
                    admitted = True
                if admitted:
                    reason = self._unconfirmed_write(f"child_admission_unconfirmed: {record.run_id}: {err}")
                    raise _LostAuthority(reason) from err
            raise

    def check_archive(self) -> None:
        if self._archive_failure is not None:
            raise self._archive_failure

    async def _archive_child(
        self, record: ChildRunRecord, terminal: dict[str, Any] | None = None,
    ) -> None:
        """Publish child lifecycle events to the parent's scope, never its model transcript."""
        if self._decision_store is None:
            return
        self.check_archive()
        self._check_lease()
        data: dict[str, Any] = {"child_run_id": record.run_id, "agent_id": record.agent_id}
        if terminal is None:
            data["parent_call_id"] = record.parent_call_id
            data["token_grant"] = record.token_grant
        else:
            data.update(status=terminal["status"], output=terminal.get("output") or "",
                        tokens_used=int((record.usage or {}).get("total_tokens") or 0))
        try:
            await record._finish_store_write(self._decision_store.append_decision({
                "tenant_id": self.tenant_id, "agent_id": self.parent_agent_id, "run_id": self.parent_run_id,
                "kind": "child_settled" if terminal is not None else "child_admitted", "data": data,
            }))
        except Exception as err:
            self._archive_failure = DecisionArchiveError(self._unconfirmed_write(str(err)))
            raise self._archive_failure from err

    async def _recover_result(self, record: ChildRunRecord, stored: dict[str, Any]) -> dict[str, Any]:
        record.token_grant = stored.get("token_grant")
        await self._archive_child(record)
        result = self._load_result(record, stored)
        if record.status != "suspended":
            await self._archive_child(record, result)
        return result

    def _load_result(self, record: ChildRunRecord, stored: dict[str, Any]) -> dict[str, Any]:
        record.status = stored["status"]
        record.tainted |= stored["tainted"]
        if record.status == "suspended":
            suspension = stored["suspension"]
            record.snapshot = suspension["snapshot"]
            record.usage = record.snapshot["budget_used"]
            record.suspension_id = suspension["suspension_id"]
            if suspension["kind"]["kind"] == "approval":
                record.approval_requests = suspension["kind"]["requests"]
                record.pending_claim = {
                    "suspension_id": record.suspension_id, "requests": deepcopy(record.approval_requests),
                }
        else:
            out = stored.get("output_json") or {}
            record.output = out.get("output") or ("" if record.status == "completed" else None)
            record.usage = out.get("usage")
            record.history = out.get("history") or []
            record.tainted |= bool(out.get("tainted"))
            if record.status != "completed":
                record.error = out.get("reason") or ("group_cancelled" if record.status == "cancelled" else record.status)
        return record.result()

    async def restore_children(self, snapshot: dict[str, Any] | None = None) -> None:
        """Restore the parent's delegation index and reattach live children under the current lease."""
        if self.durable and self._restored:
            return
        metadata = ((snapshot or {}).get("config") or {}).get("host_metadata") or {}
        if metadata.get("delegation_pending") and not (
            self.durable and self._parent_lease and self._delegation.get("durable_child_waits") is True
        ):
            raise RuntimeError("durable_child_waits_disabled")
        cursor = metadata.get("delegation_cursor")
        if cursor is not None:
            self._cursor = self._visible_batch = self._batch_id = cursor
        if snapshot is not None and snapshot.get("settlement_state_turn") is not None:
            # The parent may have checkpointed a tool batch before the first
            # delegation acquired its slot, including on a storeless resume.
            self.record_parent_request(host_plan_subagent({
                "op": "parent_context", "turns": snapshot["context"]["turns"],
                "state_turn": snapshot["settlement_state_turn"],
            }))
            self._parent_turn = snapshot.get("turn")
        if self._restored or self._store is None:
            return
        async with self._restore_lock:
            if self._restored:
                return
            self._check_lease()
            rows = await self._validated_children()
            known = {row["run_id"]: row["input_digest"] for row in rows}
            for pending in metadata.get("delegation_pending") or []:
                rid = pending["run_id"]
                agent_id = pending["request"]["agent_id"]
                target = self._agents.get(agent_id)
                if not host_plan_subagent({
                    "op": "wait_queued", "item": pending, "existing_digest": known.get(rid),
                    "tenant_id": self.tenant_id, "parent_run_id": self.parent_run_id,
                    "contract": _contract(target) if target is not None else None,
                }):
                    continue
                plan = self._admission_plan(len(known), True)
                if plan["error"]:
                    raise RuntimeError(plan["error"])
                known[rid] = pending["input_digest"]
                rows.append({
                    **pending, "agent_id": agent_id, "status": "pending", "tainted": self.tainted,
                })
            if rows and (group := await self._store.get_run_group(self.tenant_id, self.group_id)):
                self.tainted |= bool(group.get("tainted"))
                self._budget.totals["cost_used_usd"] = float(group.get("cost_used_usd") or 0)
                self._budget.totals["tokens_used"] = int(group.get("tokens_used") or 0)
            order = host_plan_subagent({
                "op": "restore_order", "cursor": cursor,
                "slots": [[row["request"].get("batch"), row["request"].get("index")] for row in rows],
            })
            self._batch_id = max(self._batch_id, order["last_batch"])
            queued = []
            for entry in order["entries"]:
                row = rows[entry["row"]]
                if row["run_id"] in self._children:
                    continue
                request = row["request"]
                rec = ChildRunRecord(
                    run_id=row["run_id"], agent_id=row["agent_id"],
                    parent_call_id=request["parent_call_id"], goal=request["goal"],
                    start_history=request["history"], background=request["background"],
                    request=request, input_digest=row["input_digest"], tainted=row["tainted"],
                    token_grant=row.get("token_grant"),
                )
                if row["status"] in ("running", "suspended"):
                    self._check_lease()
                    slot = await self._acquire(rec)
                    if "Busy" in slot:
                        rec.status, rec.error, rec.busy = "failed", "child_busy", True
                        self._children[rec.run_id] = rec
                        continue
                    if "Recovered" not in slot:
                        raise RuntimeError(f"missing_child_delegation: {rec.run_id}")
                    row = slot["Recovered"]["child"]
                self._children[rec.run_id] = rec
                if row["status"] == "pending":
                    self._expect_notice(rec, submitted=True)
                    queued.append(rec)
                elif self._needs_driver(row):
                    rec.token_grant = row.get("token_grant")
                    await self._archive_child(rec)
                    self._expect_notice(rec, submitted=True)
                    if row["status"] == "suspended":
                        # Cancellation while queued still needs the exact pending claim.
                        self._load_result(rec, row)
                        rec.status = "running"
                        rec.snapshot = rec.approval_requests = rec.suspension_id = None
                    rec.task = asyncio.create_task(self._execute_child_run(rec, recovered=row))
                else:
                    await self._recover_result(rec, row)
                    if rec.background and entry["replay"]:
                        self._expect_notice(rec, submitted=True)
                        self._push_notice(rec, rec.suspension_id or rec.output or rec.error or "")
            for rec in queued:
                rec.task = asyncio.create_task(self._execute_child_run(rec))
            self._total_started = len(rows)
            self._restored = True

    def _needs_driver(self, stored: dict[str, Any]) -> bool:
        suspension = stored.get("suspension") or {}
        return host_plan_subagent({
            "op": "recovery", "status": stored["status"],
            "approval": (suspension.get("kind") or {}).get("kind") == "approval",
            "has_handler": self._delegation.get("on_child_approval") is not None,
        })["needs_driver"]

    def _request_cancel(self, rec: ChildRunRecord, reason: str, *, notify: bool = True) -> bool:
        plan = rec.plan_transition("cancel")
        if plan["phase"] == rec.status:
            return False
        rec.status = plan["phase"]
        rec.cancel_reason = reason
        rec.cancel_event.set()
        if rec.waiting_for_slot and rec.task:
            # A task in the queue can stop without acquiring an execution permit.
            rec.task.cancel()
        if plan["cancelled"]:
            # A suspended run has no driver to perform the terminal write.
            rec.task = asyncio.create_task(self._settle_child_run(
                rec, {"status": "cancelled", "reason": reason}, notify=notify,
            ))
        return True

    async def cancel_all(self, reason: str = "parent_cancelled") -> None:
        """Request cancellation and wait for the actual outcomes, including in-flight commits."""
        active: dict[asyncio.Task[dict[str, Any]], str] = {}
        for rec in self._children.values():
            if (reason == "parent_suspended" and rec.status == "suspended"
                    and self.durable and self._delegation.get("durable_child_runs") is True):
                continue
            self._request_cancel(rec, reason, notify=False)
            if rec.task and not rec.task.done():
                active[rec.task] = rec.run_id
        if not active:
            return self.check_archive()
        # asyncio.wait leaves pending tasks alive, including on timeout.
        _, pending = await asyncio.wait(active, timeout=_DRAIN_TIMEOUT_S)
        if pending:
            ids = ", ".join(sorted(rid for task, rid in active.items() if task in pending))
            raise RuntimeError(f"child_drain_timeout: {ids}")
        for task in active:
            result = task.result()
            if result["status"] == "failed" and result["error"].startswith("child_settlement_failed"):
                raise RuntimeError(result["error"])
        self.check_archive()

    async def _ensure_group(self) -> dict[str, Any] | None:
        if self._store is None:
            return None
        if self._group_ensured:
            # Other coordinators can have settled children in this group since our last admission.
            if self._budget.totals["max_tokens"] is None:
                return None
            group = await self._store.get_run_group(self.tenant_id, self.group_id)
            if group is None:
                raise RuntimeError(f"missing run group '{self.group_id}'")
            return group
        async with self._group_lock:
            if self._group_ensured:
                return None
            existing = await self._store.get_run_group(self.tenant_id, self.group_id)
            if existing is None:
                try:
                    existing = await self._store.create_run_group(
                        {
                            "tenant_id": self.tenant_id,
                            "group_id": self.group_id,
                            "root_agent_id": self.parent_agent_id,
                            "max_total_runs": self._delegation.get("max_total_runs"),
                            "max_concurrent": max(1, int(self._delegation.get("max_concurrent", 4))),
                            "max_unfinished": self._delegation.get("max_unfinished"),
                            "max_spawn_depth": max(1, int(self._delegation.get("max_depth", 3))),
                            "max_total_tokens": self._delegation.get("max_total_tokens"),
                            "max_total_cost_usd": self._delegation.get("max_total_cost_usd"),
                            "tainted": self.tainted,
                            "now_ms": self._now_fn(),
                        }
                    )
                except Exception:
                    existing = await self._store.get_run_group(self.tenant_id, self.group_id)
                    if existing is None:
                        raise
            self._group_ensured = True
            return existing

    async def _plan_budget(
        self, record: ChildRunRecord, snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        group = await self._ensure_group()
        max_cost = self._delegation.get("max_total_cost_usd")
        # Read local usage after Store I/O. Apply the plan before another child can settle.
        plan = host_plan_subagent({
            "op": "budget",
            **self._balance(group),
            "token_grant": record.token_grant,
            "resume": {
                "max_tokens": (snapshot["config"].get("budget") or {}).get("max_tokens"),
                "tokens_used": int(snapshot["budget_used"]["total_tokens"]),
            } if snapshot is not None else None,
            "max_total_cost_usd": float(max_cost) if max_cost is not None else None,
        })
        self._budget.totals = plan["budget"]
        return plan

    def _reserve_local(self, record: ChildRunRecord) -> str | None:
        # The host's event loop owns the pool. Do not yield between reading
        # the balance and publishing the reservation into the same pool.
        totals = self._budget.totals
        plan = host_plan_subagent({
            "op": "local_reservation", "runs_active": self._budget.unfinished,
            "max_unfinished": self._delegation.get("max_unfinished"), "max_tokens": totals["max_tokens"],
            "tokens_used": totals["tokens_used"], "tokens_reserved": self._budget.reserved,
            "token_grant": record.token_grant,
        })
        if not plan["error"]:
            self._budget.reserved += plan["token_grant"] or 0
            self._budget.unfinished += 1
        return plan["error"]

    def _reject_admission(self, record: ChildRunRecord, reason: str) -> dict[str, Any] | None:
        """Fails a child that was refused before its run existed; None when ``reason`` is no refusal."""
        rejection = host_plan_subagent({"op": "admission_rejection", "message": reason})["rejection"]
        if rejection is None:
            return None
        if rejection["refund_started"]:
            # A refused request created no run in the group.
            self._total_started -= 1
        record.status, record.error = "failed", rejection["error"]
        if not rejection["notify"]:
            return {"status": "error", "error": record.error}
        if record.background:
            self._push_notice(record, record.error)
        return {"status": "error", "child_run_id": record.run_id, "agent_id": record.agent_id, "error": record.error}

    async def _load_child_knowledge(
        self, agent_id: str, plan: dict[str, Any], artifact_refs: list[str], summary: str | None,
    ) -> dict[str, Any]:
        own, shared = [], []
        if self._store is not None:
            if plan["read_own"]:
                own = await self._store.list_memory_documents(self.tenant_id, agent_id)
            if plan["shared_id"] is not None:
                shared = await self._store.list_memory_documents(self.tenant_id, plan["shared_id"])
        return host_plan_subagent({
            "op": "knowledge",
            "parent_summary": summary,
            "artifact_refs": artifact_refs,
            "own": [_prompt_memory(doc) for doc in own],
            "shared": [_prompt_memory(doc) for doc in shared],
            "index_memory": plan["read_own"],
        })

    async def _authority(
        self, record: ChildRunRecord, claim: dict[str, Any] | None = None, resume: dict[str, Any] | None = None,
        *, execution: str | None = None,
    ) -> str:
        """Check or change execution rights, optionally consuming an exact approval."""
        if self._store is None:
            return "running"
        cmd = {
            "tenant_id": self.tenant_id,
            "group_id": self.group_id,
            "run_id": record.run_id,
            "now_ms": self._now_fn(),
        }
        if claim is not None:
            cmd["claim"] = claim
        if execution is not None:
            cmd["execution"] = execution
        if self.durable:
            cmd["owner_id"] = self._owner_id
        if resume is not None and (self.durable or "cancel" in resume):
            cmd["resume"] = resume
        operation = self._store.child_run_authority(cmd)
        try:
            write = claim is not None or execution is not None
            result = await record._finish_store_write(operation) if write else await operation
        except Exception as err:
            if self._observe_store_error(err):
                raise _LostAuthority(str(err)) from err
            raise
        record.tainted |= result["tainted"]
        return result["status"]

    def _observe_store_error(self, err: Exception) -> bool:
        # The native binding exposes RuntimeError::FencingRejected as a RuntimeError.
        # Never infer loss of the parent lease from a provider or handler exception.
        if self._lease_lost_event is not None and str(err).startswith("fencing rejected:"):
            if self._stop_parent is not None:
                self._stop_parent(str(err))
            else:
                self._lease_lost_event.set()
            return True
        return False

    def _unconfirmed_write(self, reason: str) -> str:
        # Leave the admitted child for the next lease to recover. Publishing an
        # ordinary tool failure could let the parent finish and orphan the slot.
        if self.durable and self._parent_lease is not None and self._stop_parent is not None:
            self._stop_parent(reason)
        return reason

    def _check_lease(self) -> None:
        if self._ensure_active is not None:
            try:
                self._ensure_active()
            except Exception as err:
                raise _LostAuthority(str(err)) from err
        if self._lease_lost_event is not None and self._lease_lost_event.is_set():
            raise _LostAuthority("parent_lease_lost")

    async def _claim_approval(self, record: ChildRunRecord, resume: dict[str, Any]) -> str:
        """Also fence a cancelled or rejected suspension against a competing owner."""
        self._check_lease()
        try:
            status = await self._authority(record, record.pending_claim, resume)
        except Exception as err:
            # The Store may have committed a claim before its reply was lost.
            raise _LostAuthority(self._unconfirmed_write(f"child_authority_lost: {err}")) from err
        if status == "busy" and "resolution" in resume:
            # The Store has not consumed the approval. A retry must present it again.
            return status
        record.pending_claim = None
        if status not in ("running", "cancelled", "expired"):
            raise _LostAuthority("stale_child_approval")
        return status

    async def _require_authority(
        self, record: ChildRunRecord, permit: _ExecutionPermit, *,
        execution: ChildExecutionAction | None = None, resolution: dict[str, Any] | None = None,
    ) -> None:
        while True:
            if record.cancel_event.is_set():
                raise asyncio.CancelledError
            if execution == "acquire":
                await permit.acquire()
                record.tainted |= self.tainted
                if record.request is not None:
                    self._check_contract(self._agents.get(record.agent_id), record.request, record.run_id)
            self._check_lease()
            if resolution is not None:
                # Consuming the round reacquires execution in the same transaction.
                status = await self._claim_approval(record, {"resolution": resolution})
            else:
                status = await self._authority(record, execution=None if execution == "waiting" else execution)
            if status != "busy" or execution != "acquire":
                break
            # A different coordinator can own the last Store permit. Never
            # block a recovered descendant behind this local waiter.
            permit.release()
            try:
                await asyncio.wait_for(record.cancel_event.wait(), timeout=0.01)
            except asyncio.TimeoutError:
                pass
        # Only dependency calls execute while the run has lent its permit.
        waiting = self._store is not None and execution in ("yield", "waiting")
        if status == "cancelled":
            self._request_cancel(record, "group_cancelled")
        elif status == "expired":
            raise RuntimeError("child_approval_expired")
        elif waiting and status == "running":
            raise RuntimeError("child_execution_not_yielded")
        elif status != ("waiting" if waiting else "running"):
            raise _LostAuthority("stale_child_approval")
        if record.cancel_event.is_set():
            raise asyncio.CancelledError
        self._check_lease()
        if execution == "yield":
            permit.release()

    async def _execute_child_run(
        self,
        record: ChildRunRecord,
        *,
        resume: dict[str, Any] | None = None,
        recovered: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """A resume continues a suspended run with its original admission and context."""
        child_run_id = record.run_id
        background = record.background
        child_depth = self.depth + 1

        async def _watch_parent(event: asyncio.Event) -> None:
            await event.wait()
            self._request_cancel(record, "parent_cancelled")

        action = (recovered or {}).get("resume")
        entry = host_plan_subagent({
            "op": "child_entry", "resume": resume is not None,
            "recovered": None if recovered is None else {
                "status": recovered["status"], "execution_yielded": bool(recovered.get("execution_yielded")),
                "suspended": bool(recovered.get("suspension")),
                "command": None if not action else "cancel" if "cancel" in action else "resolution",
            },
        })
        # A resumed run still holds its original admission. Settle each admission exactly once.
        admitted = not entry["admit"]

        watchers = []
        for event in (self._parent_cancel_event, self._lease_lost_event):
            if event is None:
                continue
            if event.is_set():
                self._request_cancel(record, "parent_cancelled")
            else:
                watchers.append(asyncio.create_task(_watch_parent(event)))
        permit = _ExecutionPermit(self._sem, record)
        try:
            try:
                if entry["permit_first"] and not record.cancel_event.is_set():
                    await permit.acquire()
                if record.cancel_event.is_set():
                    raise asyncio.CancelledError
                self._check_lease()
                assert record.request is not None
                spec = self._check_contract(self._agents.get(record.agent_id), record.request, child_run_id)
                # Preserve the input taint even when admission fails before we get a group slot.
                record.tainted |= self.tainted
                group_tainted = False
                remaining_tokens = None
                if not admitted:
                    plan = await self._plan_budget(record)
                    if record.cancel_event.is_set():
                        raise asyncio.CancelledError
                    remaining_tokens = plan["max_tokens"]
                    rejection = plan["error"]
                    if rejection is None and self._store is None:
                        rejection = self._reserve_local(record)
                    if rejection:
                        return self._reject_admission(record, rejection) or {"status": "error", "error": rejection}

                    if self._store is not None:
                        slot = await self._acquire(record)
                        if "Busy" in slot:
                            record.status, record.error, record.busy = "failed", "child_busy", True
                            return record.result()
                        if "Recovered" in slot:
                            recovered = slot["Recovered"]["child"]
                            if not self._needs_driver(recovered):
                                return await self._recover_result(record, recovered)
                            record.token_grant = recovered.get("token_grant")
                            permit.release()
                        elif "Admitted" not in slot:
                            raise RuntimeError("invalid_child_admission")
                        group_tainted = bool(slot.get("Admitted", {}).get("tainted"))
                        if "Admitted" in slot:
                            record.token_grant = slot["Admitted"].get("token_grant", record.token_grant)
                            if record.token_grant is not None:
                                remaining_tokens = record.token_grant
                    admitted = True
                    await self._archive_child(record)

                checkpoint = None
                parked = None
                if recovered is not None:
                    assert self._store is not None
                    record.request = recovered["request"]
                    record.token_grant = recovered.get("token_grant")
                    group_tainted = recovered["tainted"]
                    record.start_history = record.request["history"]
                    if suspension := recovered.get("suspension"):
                        record.usage = suspension["snapshot"]["budget_used"]
                        record.tainted |= suspension["tainted"]
                        if entry["source"] == "parked":
                            parked = suspension
                            record.pending_claim = {
                                "suspension_id": suspension["suspension_id"],
                                "requests": suspension["kind"]["requests"],
                            }
                        elif entry["source"] == "cancel":
                            return await self._settle_child_run(
                                record, {"status": "cancelled", "reason": action["cancel"]},
                            )
                        else:
                            resume = {
                                "snapshot": suspension["snapshot"],
                                "suspension_id": suspension["suspension_id"], "resolution": action["resolution"],
                            }
                    else:
                        checkpoint = await self._store.load_run_checkpoint(self.tenant_id, child_run_id)
                        if checkpoint is not None:
                            record.usage = checkpoint["snapshot"]["budget_used"]
                            group_tainted |= checkpoint["tainted"]
                        else:
                            # Interruption between admission and the first dispatch.
                            plan = await self._plan_budget(record)
                            if plan["error"]:
                                raise RuntimeError(plan["error"])
                            remaining_tokens = plan["max_tokens"]

                # The original input survives queueing. Trust and authority must
                # reflect changes while waiting for the semaphore and the Store.
                request = record.request
                spec = self._check_contract(self._agents.get(record.agent_id), request, child_run_id)
                policy = spec.subagent_policy or {}
                context = host_plan_subagent({
                    "op": "context",
                    "policy": {
                        "context_mode": request["context_mode"],
                        "memory_policy": str(policy.get("memory_policy", "inherit_pinned_readonly")),
                        "allow_memory_writes": bool(policy.get("allow_memory_writes", False)),
                        "can_spawn_subagents": bool(policy.get("can_spawn_subagents", True)),
                    },
                    "parent_agent_id": self.parent_agent_id,
                    "shared_memory_agent_id": self._delegation.get("shared_memory_agent_id") or None,
                    "has_store": self._store is not None,
                    "parent_tainted": self.tainted,
                    "history_tainted": record.tainted,
                    "group_tainted": group_tainted,
                    "depth": self.depth,
                    "max_depth": int(self._delegation.get("max_depth", 3)),
                })
                record.tainted = child_tainted = context["tainted"]
                if record.cancel_event.is_set():
                    raise asyncio.CancelledError
                if resume is not None or checkpoint is not None or parked is not None:
                    start_history = list(record.start_history or [])
                else:
                    start_history = request["history"]
                    knowledge = await self._load_child_knowledge(
                        spec.id, context, request["artifact_refs"], request.get("summary"),
                    )
                    record.start_history = start_history

                nested: SubagentCoordinator | None = None
                child_tools = list(spec.tools)
                nested_specs = spec.subagents if context["can_spawn"] else []
                saved = (checkpoint or resume or parked or {}).get("snapshot")
                check_archive(archive_store(spec.archive, self._store, spec.id), saved)
                # A changed registry must not hide the original parent's live delegations.
                if nested_specs or has_saved_delegation(saved):
                    nested = SubagentCoordinator(
                        agents=nested_specs,
                        parent_run_id=child_run_id,
                        parent_agent_id=spec.id,
                        tenant_id=self.tenant_id,
                        group_id=self.group_id,
                        depth=child_depth,
                        tainted=child_tainted,
                        store=self._store,
                        archive=spec.archive,
                        blob_store=self._blob_store,
                        on_event=self._on_event,
                        parent_cancel_event=record.cancel_event,
                        parent_lease=self._parent_lease,
                        ensure_active=self._ensure_active,
                        lease_lost_event=self._lease_lost_event,
                        stop_parent=self._stop_parent,
                        delegation=self._delegation,
                        durable_by_default=self.durable,
                        now_fn=self._now_fn,
                    )
                    nested._sem = self._sem
                    if self._store is None:
                        nested._budget = self._budget
                    if nested_specs:
                        child_tools.extend(create_subagent_tools(nested))
                registry = ToolRegistry(child_tools)

                lineage = {
                    "group_id": self.group_id,
                    "parent_run_id": self.parent_run_id,
                    "parent_call_id": record.parent_call_id,
                    "depth": child_depth,
                    "agent_id": spec.id,
                }
                last_child_turns = list(start_history)

                def _forwarded_on_event(ev: RunEvent) -> None:
                    out_ev: RunEvent = {**ev, "lineage": lineage} if "lineage" not in ev else ev
                    if spec.on_event is not None:
                        spec.on_event(out_ev)
                    if self._on_event is not None and self._on_event is not spec.on_event:
                        self._on_event(out_ev)

                def _taint_mem_guard(_prop: dict[str, Any]) -> dict[str, Any]:
                    return {
                        "accepted": False,
                        "message": "tainted subagent cannot propose persistent memory",
                    }

                async def _merged_poll_control(info: dict[str, Any]) -> list[dict[str, Any]]:
                    cmds: list[dict[str, Any]] = []
                    if spec.poll_control is not None:
                        u = spec.poll_control(info)
                        if asyncio.iscoroutine(u) or hasattr(u, "__await__"):
                            u = await u
                        if u:
                            cmds.extend(u)
                    if nested is not None:
                        cmds.extend(nested.poll_notices())
                    return cmds

                def _on_prepared(req: dict[str, Any]) -> None:
                    nonlocal last_child_turns
                    last_child_turns = deepcopy(req.get("turns") or [])
                    if nested is not None:
                        nested.record_parent_request(req)

                async def _check_authority(execution: ChildExecutionAction | None = None) -> None:
                    await self._require_authority(record, permit, execution=execution)
                    child_ctx.tainted |= record.tainted

                draining = False

                async def _drain_nested() -> None:
                    nonlocal draining
                    if nested is not None and not draining:
                        # A parked child has no driver to cancel its descendants.
                        # Drain first, even if the process exits right after commit.
                        draining = True
                        await nested.cancel_all("parent_finished")
                        draining = False

                child_ctx = DriveRunContext(
                    tenant_id=self.tenant_id,
                    agent_id=spec.id,
                    run_id=child_run_id,
                    provider=spec.model,
                    recovery=spec.recovery,
                    archive=spec.archive,
                    tools=registry,
                    store=self._store,
                    blob_store=self._blob_store,
                    risk_classifier=spec.risk_classifier,
                    risk_classifier_timeout_s=spec.risk_classifier_timeout_s,
                    taint_guard=getattr(spec, "taint_guard", "defer"),
                    default_tool_timeout_s=spec.default_tool_timeout_s,
                    max_run_wall_s=spec.max_run_wall_s,
                    on_event=_forwarded_on_event if (self._on_event is not None or spec.on_event is not None) else None,
                    trigger_trust="untrusted_external" if child_tainted else "trusted",
                    tainted=child_tainted,
                    inline_limit_bytes=spec.inline_limit_bytes,
                    now_fn=self._now_fn,
                    cancel_event=record.cancel_event,
                    ensure_active=self._check_lease,
                    check_child_authority=_check_authority,
                    coordinate_child_execution=_check_authority if nested_specs else None,
                    owner_id=self._owner_id,
                    durable_child_runs=self.durable,
                    prepare_batch=nested.prepare_batch if nested is not None else None,
                    delegation_cursor=nested.delegation_cursor if nested is not None else None,
                    before_commit_suspension=_drain_nested if nested is not None and self.durable else None,
                    before_archive_terminal=_drain_nested if nested is not None else None,
                    check_child_archive=nested.check_archive if nested is not None else None,
                    poll_control=_merged_poll_control if (nested is not None or spec.poll_control is not None) else None,
                    on_memory_proposal=_taint_mem_guard if child_tainted else spec.on_memory_proposal,
                    shared_memory_agent_id=context["shared_id"],
                    lineage=lineage,
                    on_prepared_request=_on_prepared,
                )

                mode: dict[str, Any]
                if checkpoint is not None:
                    mode = {"checkpoint": checkpoint["snapshot"]}
                elif parked is not None:
                    mode = {"parked": parked}
                elif resume is not None:
                    mode = {
                        "snapshot": resume["snapshot"],
                        "resume_input": {
                            "type": "suspension_resolved",
                            "suspension_id": resume["suspension_id"],
                            "resolution": resume["resolution"],
                        },
                    }
                else:
                    cfg: dict[str, Any] = {
                        "run_id": child_run_id,
                        "goal": record.goal,
                        **({"history": start_history} if start_history else {}),
                        "system_prompt": spec.system_prompt,
                        "directives": spec.directives,
                        **{key: value for key, value in knowledge.items() if value},
                        "memory_writes_enabled": context["memory_writes_enabled"],
                        "skills": spec.skills,
                        "tools": registry.schemas(),
                    }
                    if spec.governance is not None:
                        cfg["governance"] = spec.governance
                    if spec.max_turns:
                        cfg["budget"] = {"max_turns": spec.max_turns}
                    if remaining_tokens is not None:
                        cfg.setdefault("budget", {})["max_tokens"] = remaining_tokens
                    mode = {"config": cfg}

                try:
                    if nested is not None:
                        await nested.restore_children(saved)
                    outcome = await self._drive_with_child_approvals(child_ctx, mode, record, permit)
                finally:
                    if child_ctx.interrupted_usage is not None:
                        record.usage = child_ctx.interrupted_usage
                    # Taint the child picked up travels back with its output, even when it raised.
                    if child_ctx.tainted:
                        record.tainted = True
                    await _drain_nested()

                # From here the settlement completes the run, which frees the slot.
                admitted = False
                return await self._settle_child_run(record, outcome, last_turns=last_child_turns)
            except (Exception, asyncio.CancelledError) as err:
                if isinstance(err, DecisionArchiveError) and self._archive_failure is None:
                    self._archive_failure = err
                    self._unconfirmed_write(str(err))
                lost = isinstance(err, (_LostAuthority, DecisionArchiveError))
                cancelled = not lost and (isinstance(err, asyncio.CancelledError) or record.cancel_event.is_set())
                status = "cancelled" if cancelled else "failed"
                reason = record.cancel_reason if cancelled else str(err)
                if admitted and not lost:
                    return await self._settle_child_run(record, {"status": status, "reason": reason})
                record.pending_claim = None
                if not admitted and not lost and not cancelled and (refused := self._reject_admission(record, reason)):
                    return refused
                record.status = status
                record.error = reason
                if background:
                    self._push_notice(record, reason)
                return {"status": status, "child_run_id": child_run_id, "agent_id": record.agent_id, "error": reason}
        finally:
            permit.release()
            # A busy owner, cancellation without publication, or stored replay
            # must never leave an unfillable hole in the notice sequence.
            if record.notice_position is not None:
                self._pending_notices.pop(record.notice_position, None)
                record.notice_position = None
            for watcher in watchers:
                watcher.cancel()

    async def _drive_with_child_approvals(
        self,
        child_ctx: DriveRunContext,
        mode: dict[str, Any],
        record: ChildRunRecord,
        permit: _ExecutionPermit,
    ) -> dict[str, Any]:
        """Drive a child run, answering its approval suspensions through ``on_child_approval`` when set."""
        on_child_approval = self._delegation.get("on_child_approval")
        while True:
            # A claim and its resolution are committed atomically. When resuming
            # from that record the original round is already consumed.
            parked = mode.get("parked")
            if parked is None:
                resolution = mode["resume_input"]["resolution"] if record.pending_claim else None
                await self._require_authority(
                    record, permit, resolution=resolution, execution=None if permit.held else "acquire",
                )
                child_ctx.tainted |= record.tainted
            if "snapshot" in mode or "checkpoint" in mode:
                # A sibling can spend the remaining budget during either approval path.
                # Tighten a copy, leaving the stored suspension snapshot intact.
                field = "snapshot" if "snapshot" in mode else "checkpoint"
                snapshot = mode[field]
                plan = await self._plan_budget(record, snapshot)
                if plan["error"]:
                    return {"status": "failed", "reason": plan["error"], "usage": record.usage}
                config = snapshot["config"]
                budget = config.get("budget") or {}
                mode[field] = {
                    **snapshot, "config": {**config, "budget": {**budget, "max_tokens": plan["max_tokens"]}}
                }
            if record.cancel_event.is_set():
                raise asyncio.CancelledError
            if parked is not None:
                outcome = {
                    "status": "suspended", "snapshot": parked["snapshot"],
                    "suspension_id": parked["suspension_id"], "suspension_kind": parked["kind"],
                }
            else:
                outcome = await drive_run(child_ctx, **mode)
            # Both paths report cumulative usage. Keep only the latest value in case the approval
            # handler raises or the suspended run is cancelled before the next drive.
            if outcome["status"] != "suspended":
                record.usage = outcome.get("usage") or record.usage
                return outcome
            record.usage = outcome["snapshot"].get("budget_used") or record.usage
            if (outcome.get("suspension_kind") or {}).get("kind") == "approval":
                record.pending_claim = {
                    "suspension_id": outcome["suspension_id"],
                    "requests": deepcopy(outcome["suspension_kind"]["requests"]),
                }
            if record.cancel_event.is_set():
                raise asyncio.CancelledError
            if record.pending_claim is None or on_child_approval is None:
                return outcome
            # commit_suspension has already released the Store permit. A
            # callback can now delegate work to this same group at a limit of one.
            permit.release()
            self._check_lease()
            timeout_ms = host_plan_subagent({
                "op": "approval_timeout", "timeout_ms": self._delegation.get("approval_timeout_ms"),
            })["timeout_ms"]
            if timeout_ms == 0:
                raise RuntimeError("child_approval_timeout")
            req_payload = {
                "child_run_id": record.run_id,
                "agent_id": record.agent_id,
                "parent_run_id": self.parent_run_id,
                "parent_call_id": record.parent_call_id,
                "suspension_id": outcome["suspension_id"],
                "requests": deepcopy(outcome["suspension_kind"]["requests"]),
            }
            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout_ms / 1000
            dec = on_child_approval(req_payload)
            if asyncio.iscoroutine(dec) or hasattr(dec, "__await__"):
                approval = asyncio.ensure_future(dec)
                stopped = asyncio.create_task(record.cancel_event.wait())
                try:
                    done, _ = await asyncio.wait(
                        [approval, stopped], timeout=max(0.0, deadline - loop.time()), return_when=asyncio.FIRST_COMPLETED,
                    )
                    if record.cancel_event.is_set():
                        raise asyncio.CancelledError
                    if approval not in done:
                        raise RuntimeError("child_approval_timeout")
                    dec = await approval
                finally:
                    stopped.cancel()
                    approval.cancel()
            # A synchronous callback may block the event loop past the deadline.
            if loop.time() >= deadline:
                raise RuntimeError("child_approval_timeout")
            mode = {
                "snapshot": outcome["snapshot"],
                "resume_input": {
                    "type": "suspension_resolved",
                    "suspension_id": outcome["suspension_id"],
                    "resolution": _child_resolution(outcome["suspension_kind"]["requests"], dec),
                },
            }

    async def _complete_child(
        self, record: ChildRunRecord, outcome: dict[str, Any]
    ) -> dict[str, Any]:
        """Charge usage once, then retry only the idempotent Store write on failure."""
        try:
            if record.pending_claim:
                status = await self._claim_approval(record, {"cancel": outcome.get("reason") or "cancelled"})
                if status == "cancelled":
                    outcome = {"status": "cancelled", "reason": "group_cancelled"}
                elif status == "expired":
                    outcome = {"status": "failed", "reason": "child_approval_expired"}
            self._check_lease()
        except _LostAuthority as err:
            return {"status": "failed", "reason": str(err)}
        usage = record.usage or {}
        tokens_used = int(usage.get("total_tokens", 0))
        est_fn = self._delegation.get("estimate_cost_usd")
        estimate: float | None = 0.0
        if callable(est_fn) and usage:
            try:
                estimate = float(est_fn(usage))
                if not math.isfinite(estimate):
                    estimate = None
            except Exception:
                estimate = None

        plan = host_plan_subagent({
            "op": "settlement",
            "budget": self._budget.totals,
            "token_grant": record.token_grant,
            "tokens_used": tokens_used,
            "estimate": estimate,
            "status": outcome["status"],
            "reason": outcome.get("reason"),
        })
        self._budget.totals = plan["budget"]
        if self._store is None:
            self._budget.reserved -= record.token_grant or 0
            self._budget.unfinished -= 1
        if plan["suppress_output"]:
            outcome = {"status": plan["status"], "reason": plan["reason"]}

        if self._store is not None:
            cmd = {
                "tenant_id": self.tenant_id,
                "run_id": record.run_id,
                "status": outcome["status"],
                "output_json": {
                    "output": outcome.get("output", ""),
                    "reason": outcome.get("reason"),
                },
                "tokens_used": tokens_used,
                "cost_used_usd": plan["cost_used_usd"],
                "lease": None,
                "acked_inbox_ids": [],
                "now_ms": self._now_fn(),
            }
            if self.durable:
                cmd["owner_id"] = self._owner_id
                cmd["output_json"].update(
                    history=record.history if outcome["status"] == "completed" else [],
                    usage=usage, tainted=record.tainted,
                )
            # The first write may have committed before its acknowledgement was lost.
            for attempt in range(2):
                try:
                    await record._finish_store_write(self._store.complete_run(cmd))
                    break
                except Exception as err:
                    if self._observe_store_error(err):
                        return {"status": "failed", "reason": str(err)}
                    if attempt == 1:
                        reason = self._unconfirmed_write(f"child_settlement_failed: {record.run_id}: {err}")
                        return {"status": "failed", "reason": reason}
            # Group cancellation can win while the Store write is in flight. Never
            # publish a local success until the persisted outcome agrees.
            try:
                publication = host_plan_subagent({
                    "op": "publish",
                    "status": outcome["status"],
                    "stored_status": await record._finish_store_write(self._authority(record)),
                })
                if publication["error"]:
                    raise RuntimeError(publication["error"])
                if publication["reason"]:
                    outcome = {"status": publication["status"], "reason": publication["reason"]}
            except Exception as err:
                reason = self._unconfirmed_write(f"child_settlement_failed: {record.run_id}: {err}")
                return {"status": "failed", "reason": reason}
        await self._archive_child(record, outcome)
        return outcome

    async def _settle_child_run(
        self,
        record: ChildRunRecord,
        outcome: dict[str, Any],
        *,
        last_turns: list[dict[str, Any]] | None = None,
        notify: bool = True,
    ) -> dict[str, Any]:
        """Settle a child run's outcome: account its usage (INV-12), complete it in the store, which
        frees its group slot, update its record and notify the parent of a background run. A suspended
        run is only recorded. Charge its cumulative usage once on completion or cancellation."""
        child_run_id = record.run_id
        agent_id = record.agent_id
        background = record.background and notify

        if record.status != "settling":
            if record.cancel_event.is_set():
                record.status = record.plan_transition("cancel")["phase"]
            plan = record.plan_transition("suspend" if outcome["status"] == "suspended" else "settle")
            record.status = plan["phase"]
            if plan["cancelled"]:
                outcome = {"status": "cancelled", "reason": record.cancel_reason}

        if record.status == "suspended":
            record.snapshot = outcome.get("snapshot")
            record.suspension_id = outcome.get("suspension_id")
            record.approval_requests = (outcome.get("suspension_kind") or {}).get("requests")
            if background:
                self._push_notice(record, record.suspension_id or "")
            return {
                "status": "suspended",
                "child_run_id": child_run_id,
                "agent_id": agent_id,
                "suspension_id": record.suspension_id,
                "requests": record.approval_requests or [],
            }

        if outcome["status"] == "completed":
            record.history = _format_child_history(
                record.start_history or [], record.goal or "", last_turns or [], outcome.get("output") or ""
            )
        outcome = await self._complete_child(record, outcome)
        record.snapshot = None
        record.suspension_id = None
        record.approval_requests = None
        record.pending_claim = None

        if outcome["status"] == "completed":
            record.status = "completed"
            record.output = outcome.get("output", "")
            if background:
                self._push_notice(record, record.output or "")
            return {
                "status": "completed",
                "child_run_id": child_run_id,
                "agent_id": agent_id,
                "output": record.output,
                "usage": record.usage or {},
            }

        record.history = []
        record.status = "cancelled" if outcome["status"] == "cancelled" else "failed"
        record.error = str(outcome.get("reason") or outcome["status"])
        if background:
            self._push_notice(record, record.error)
        return {
            "status": record.status,
            "child_run_id": child_run_id,
            "agent_id": agent_id,
            "error": record.error,
            "output": outcome.get("output"),
        }

    async def resume_child_approval(
        self, child_run_id: str, suspension_id: str, decision: dict[str, Any]
    ) -> dict[str, Any]:
        """Approve only the indicated round. Invalid decisions leave it suspended for retry."""
        await self.restore_children()
        rec = self._children.get(child_run_id)
        if rec is None or rec.snapshot is None or rec.pending_claim is None:
            raise RuntimeError(f"child_not_suspended: {child_run_id}")
        plan = rec.plan_transition("resume", suspension_id)
        spec = self._agents.get(rec.agent_id)
        if spec is None:
            raise RuntimeError(f"Unknown subagent '{rec.agent_id}'")
        if rec.request is not None:
            self._check_contract(spec, rec.request, rec.run_id)
        resume = {
            "snapshot": rec.snapshot,
            "suspension_id": suspension_id,
            "resolution": _child_resolution(rec.pending_claim["requests"], decision),
        }
        # Validation, transition and ownership transfer never yield to another caller.
        rec.status = plan["phase"]
        rec.snapshot = rec.approval_requests = rec.suspension_id = None
        self._expect_notice(rec)
        rec.task = asyncio.create_task(self._execute_child_run(rec, resume=resume))
        return _result_view(await asyncio.shield(rec.task))

    async def spawn(
        self,
        *,
        agent_id: str,
        prompt: str,
        parent_call_id: str,
        run_in_background: bool = False,
        context_mode: str | None = None,
        artifact_refs: list[str] | None = None,
    ) -> dict[str, Any]:
        target = self._agents.get(agent_id)
        if target is None:
            return {
                "status": "error",
                "error": f"unknown subagent '{agent_id}' (available: {', '.join(self._agents.keys())})",
            }
        policy = getattr(target, "subagent_policy", None) or {}
        return await self._start_child(
            target=target,
            goal=prompt,
            parent_turn=self._parent_turn,
            parent_call_id=parent_call_id,
            run_in_background=run_in_background,
            context_mode=context_mode or policy.get("context_mode") or "isolated",
            artifact_refs=list(artifact_refs or []),
        )

    async def _start_child(
        self,
        *,
        target: AgentSpec,
        goal: str,
        parent_turn: int | None,
        parent_call_id: str,
        run_in_background: bool,
        context_mode: str,
        artifact_refs: list[str],
        previous: ChildRunRecord | None = None,
    ) -> dict[str, Any]:
        """Both a spawn and a follow-up start a new run and consume the same grants."""
        # Snapshot the prefix, summary and arguments before the first await. A
        # later parent turn cannot replace the context of a queued delegation.
        history = previous.history if previous else (self._last_parent_turns if context_mode == "fork_prefix" else [])
        summary = self._last_parent_state_turn if context_mode == "inherit_summary" else None
        contract = deepcopy(_contract(target))
        await self.restore_children()
        entry = self._batch_entries.pop(parent_call_id, None)
        if entry is None:
            entry = {"batch": self._next_batch(), "index": 0}
            if self._delegation.get("max_tokens_per_child") is not None:
                name = "send_to_agent" if previous else "spawn_agent"
                single, = await self._batch_plan([{"id": parent_call_id, "name": name}])
                entry.update(single)
        identity = host_plan_subagent({
            "op": "delegation",
            "tenant_id": self.tenant_id, "parent_run_id": self.parent_run_id, "parent_call_id": parent_call_id,
            "parent_turn": parent_turn, "batch": entry["batch"], "index": entry["index"],
            "batch_tokens": entry.get("batch_tokens"),
            "agent_id": target.id, "goal": goal, "background": run_in_background,
            "context_mode": context_mode, "artifact_refs": artifact_refs,
            "previous_run_id": previous.run_id if previous else None,
            "history": history, "summary": summary,
            "contract": contract,
        })
        if self.durable:
            existing = self._children.get(identity["run_id"])
            if existing is not None:
                if existing.input_digest != identity["input_digest"]:
                    return {"status": "error", "error": "delegation_conflict"}
                if existing.task is not None and not (run_in_background and not existing.task.done()):
                    return _result_view(await asyncio.shield(existing.task))
                return existing.result()
        plan = self._admission_plan(self._total_started, run_in_background)
        if plan["error"]:
            return {"status": "error", "error": plan["error"]}
        self._total_started = plan["started"]
        child_run_id = identity["run_id"] if self.durable else f"{self.parent_run_id}:sub:{target.id}:{uuid.uuid4().hex[:8]}"
        rec = ChildRunRecord(
            run_id=child_run_id,
            agent_id=target.id,
            parent_call_id=parent_call_id,
            background=run_in_background,
            goal=goal,
            tainted=previous.tainted if previous is not None else False,
            input_digest=identity["input_digest"] if self.durable else None,
            request=identity["request"],
            token_grant=entry.get("token_grant"),
        )
        self._children[child_run_id] = rec
        self._expect_notice(rec, submitted=True)

        # Keep the full result for waiters even when the caller awaits it immediately.
        rec.task = asyncio.create_task(self._execute_child_run(rec))
        if run_in_background:
            return {"status": "running", "child_run_id": child_run_id, "agent_id": target.id}
        return _result_view(await asyncio.shield(rec.task))

    async def send_to_child(
        self,
        *,
        child_run_id: str,
        message: str,
        parent_call_id: str,
        run_in_background: bool = False,
    ) -> dict[str, Any]:
        parent_turn = self._parent_turn
        await self.restore_children()
        prev = self._children.get(child_run_id)
        if prev is None:
            return {"status": "error", "error": f"unknown child_run_id '{child_run_id}'"}
        if prev.busy:
            return prev.result()
        if prev.task is not None and not prev.task.done():
            await asyncio.shield(prev.task)
        if prev.status != "completed":
            return {
                "status": "error",
                "error": f"cannot continue child run '{child_run_id}' in status '{prev.status}'",
            }
        target = self._agents.get(prev.agent_id)
        if target is None:
            return {"status": "error", "error": f"unknown subagent '{prev.agent_id}'"}

        return await self._start_child(
            target=target,
            goal=message,
            parent_turn=parent_turn,
            parent_call_id=parent_call_id,
            run_in_background=run_in_background,
            context_mode="isolated",
            artifact_refs=[],
            previous=prev,
        )

    async def wait_children(self, run_ids: list[str], timeout_s: float | None = None) -> dict[str, Any]:
        # Waiting only observes this coordinator. Use restore_children() to take ownership.
        settled: dict[str, Any] = {}
        pending_tasks: list[tuple[str, asyncio.Task[dict[str, Any]]]] = []
        for rid in run_ids:
            rec = self._children.get(rid)
            if rec is None:
                settled[rid] = {"status": "error", "error": f"unknown child_run_id '{rid}'"}
                continue
            if rec.task is None or rec.task.cancelled():
                settled[rid] = rec.result()
            elif rec.task.done():
                settled[rid] = _result_view(rec.task.result())
            else:
                pending_tasks.append((rid, rec.task))

        if pending_tasks:
            tasks = [t for _, t in pending_tasks]
            # A waiter going away must not cancel the child it is observing.
            if timeout_s is None or timeout_s > 0:
                await asyncio.wait(tasks, timeout=timeout_s)
            for rid, task in pending_tasks:
                if task.done() and not task.cancelled():
                    settled[rid] = _result_view(task.result())
                else:
                    settled[rid] = {"status": self._children[rid].status, "child_run_id": rid}
        return {"results": {rid: settled[rid] for rid in run_ids}}

    def cancel_child(self, run_id: str) -> dict[str, Any]:
        rec = self._children.get(run_id)
        if rec is None:
            return {"status": "error", "error": f"unknown child_run_id '{run_id}'"}
        if rec.busy:
            return rec.result()
        accepted = self._request_cancel(rec, "user_requested")
        return {"status": "cancelling" if accepted else rec.status, "child_run_id": run_id, "cancelled": accepted}


def create_subagent_tools(coordinator: SubagentCoordinator, *, defer_waits: bool = False) -> list[ToolDef]:
    """Builds the 4 Claude-Code-style sub-agent coordination tools backed by ``SubagentCoordinator``."""
    catalog = "\n".join(f"- {a['id']}: {a['description']}" for a in coordinator.list_available_agents())

    def _taint_reader(ctx: ToolContext, run_ids: list[Any]) -> None:
        # A tainted child's output taints the run that reads it (no laundering via delegation).
        if coordinator.children_tainted(r for r in run_ids if r):
            mark = ctx.get("mark_tainted")
            if callable(mark):
                mark()

    @tool(
        name="spawn_agent",
        description=(
            f"Delegate a focused task to a specialized sub-agent. Available sub-agents:\n{catalog}"
            "\nUse run_in_background=true to continue working while the sub-agent runs asynchronously."
        ),
        parameters={
            "type": "object",
            "properties": {
                "agent_id": {"type": "string"},
                "prompt": {"type": "string"},
                "run_in_background": {"type": "boolean"},
                "context_mode": {"type": "string", "enum": ["isolated", "inherit_summary", "fork_prefix"]},
                "artifact_refs": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["agent_id", "prompt"],
        },
        side_effect="read_only",
    )
    async def spawn_agent(args: dict[str, Any], ctx: ToolContext) -> str | dict[str, Any]:
        if ctx.get("tainted"):
            coordinator.mark_tainted()
        if defer_waits and (pending := coordinator.pending_wait("spawn_agent", args, ctx["call_id"])):
            return pending
        res = await coordinator.spawn(
            agent_id=str(args["agent_id"]),
            prompt=str(args["prompt"]),
            parent_call_id=ctx["call_id"],
            run_in_background=bool(args.get("run_in_background", False)),
            context_mode=args.get("context_mode"),
            artifact_refs=[str(x) for x in (args.get("artifact_refs") or [])],
        )
        _taint_reader(ctx, [res.get("child_run_id")])
        return json.dumps(res)

    @tool(
        name="send_to_agent",
        description="Continue a previously completed sub-agent run (`child_run_id`) with a follow-up message.",
        parameters={
            "type": "object",
            "properties": {
                "child_run_id": {"type": "string"},
                "message": {"type": "string"},
                "run_in_background": {"type": "boolean"},
            },
            "required": ["child_run_id", "message"],
        },
        side_effect="read_only",
    )
    async def send_to_agent(args: dict[str, Any], ctx: ToolContext) -> str | dict[str, Any]:
        if ctx.get("tainted"):
            coordinator.mark_tainted()
        if defer_waits and (pending := coordinator.pending_wait("send_to_agent", args, ctx["call_id"])):
            return pending
        res = await coordinator.send_to_child(
            child_run_id=str(args["child_run_id"]),
            message=str(args["message"]),
            parent_call_id=ctx["call_id"],
            run_in_background=bool(args.get("run_in_background", False)),
        )
        _taint_reader(ctx, [res.get("child_run_id")])
        return json.dumps(res)

    @tool(
        name="wait_agents",
        description="Wait for one or more background sub-agent runs to finish and collect their outputs.",
        parameters={
            "type": "object",
            "properties": {
                "run_ids": {"type": "array", "items": {"type": "string"}},
                "timeout_ms": {"type": "number"},
            },
            "required": ["run_ids"],
        },
        side_effect="read_only",
    )
    async def wait_agents(args: dict[str, Any], ctx: ToolContext) -> str | dict[str, Any]:
        if defer_waits and (pending := coordinator.pending_wait("wait_agents", args, ctx["call_id"])):
            return pending
        ids = [str(x) for x in (args.get("run_ids") or [])]
        raw_t = args.get("timeout_ms")
        timeout_s = float(raw_t) / 1000.0 if isinstance(raw_t, (int, float)) else None
        res = await coordinator.wait_children(ids, timeout_s=timeout_s)
        _taint_reader(ctx, ids)
        return host_plan_subagent({
            "op": "ordered_results", "run_ids": ids, "results": res["results"],
        })["json"]

    @tool(
        name="cancel_agent",
        description="Request cancellation of a running or suspended sub-agent by `run_id`.",
        parameters={
            "type": "object",
            "properties": {"run_id": {"type": "string"}},
            "required": ["run_id"],
        },
        side_effect="write_reversible",
    )
    async def cancel_agent(args: dict[str, Any]) -> str:
        return json.dumps(coordinator.cancel_child(str(args["run_id"])))

    return [spawn_agent, send_to_agent, wait_agents, cancel_agent]
