from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Literal, Protocol, TypedDict

from . import _native
from .errors import DeepStrikeError


def now_ms() -> int:
    return int(time.time() * 1000)


class RunKernelHandle:
    def __init__(self, raw: Any, initial_step: dict[str, Any] | None = None) -> None:
        self._raw = raw
        self._initial_step = initial_step

    @classmethod
    def start(cls, config: dict[str, Any], ts_ms: int | None = None) -> tuple[RunKernelHandle, dict[str, Any]]:
        raw = _native.NativeRunKernel.start(json.dumps(config), ts_ms or now_ms())
        step_json = raw.take_initial_step_json()
        if step_json is None:
            raise RuntimeError("missing initial step from NativeRunKernel.start")
        return cls(raw), json.loads(step_json)

    @classmethod
    def restore(cls, snapshot: dict[str, Any]) -> RunKernelHandle:
        raw = _native.NativeRunKernel.restore(json.dumps(snapshot))
        return cls(raw)

    def step(self, input_obj: dict[str, Any], ts_ms: int | None = None) -> dict[str, Any]:
        return json.loads(self._raw.step(json.dumps(input_obj), ts_ms or now_ms()))

    def conversation_messages(self) -> list[dict[str, Any]]:
        return json.loads(self._raw.conversation_messages_json())

    def snapshot(self) -> dict[str, Any]:
        return json.loads(self._raw.snapshot_json())

    def outstanding_effects(self) -> dict[str, Any]:
        """Re-issue the effects a restored checkpoint is still waiting on, with the same call ids."""
        return json.loads(self._raw.outstanding_effects_json())

    def phase(self) -> str:
        return self._raw.phase()

    def turn(self) -> int:
        return self._raw.turn()

    def tainted(self) -> bool:
        """Whether untrusted content entered the run. The kernel owns this flag; it is never cleared."""
        return self._raw.tainted()

    def mark_tainted(self) -> None:
        """Report untrusted content, also while effects are running."""
        self._raw.mark_tainted()


def host_derive_wakeup_run_id(batch: dict[str, Any]) -> str:
    """The run a wakeup drives: stable across retries of the same inbox event."""
    return str(_native.host_derive_wakeup_run_id(json.dumps(batch)))


class GoalUsage(TypedDict):
    tokens: int
    toolCalls: int
    durationMs: int
    costMicros: int


class GoalCycle(TypedDict):
    revision: int
    round: int
    observation: int


class _OptionalGoalFields(TypedDict, total=False):
    usage: GoalUsage
    cycle: GoalCycle


class GoalProjection(_OptionalGoalFields):
    goalId: str
    version: int
    status: Literal["waiting", "blocked", "awaiting_approval", "accepted", "cancelled", "expired", "budget_exhausted"]
    used: int
    remaining: list[str]
    passed: dict[str, str]
    inFlight: dict[str, int]
    duplicates: int
    late: int


def replay_goal(ledger: dict[str, Any]) -> GoalProjection:
    """Project a verified goal ledger without re-executing checks or reading the clock."""
    return json.loads(_native.replay_goal(json.dumps(ledger, allow_nan=False)))


def host_plan_wakeup(inp: dict[str, Any]) -> dict[str, Any]:
    return json.loads(_native.host_plan_wakeup(json.dumps(inp)))


def host_plan_subagent(inp: dict[str, Any]) -> Any:
    """Apply the runtime's deterministic subagent rules to a host observation."""
    return json.loads(_native.host_plan_subagent(json.dumps(inp, allow_nan=False)))


def host_plan_tools(inp: dict[str, Any]) -> Any:
    """Decide what to do with authorized tool calls (``tool_gate`` in ds-kernel)."""
    return json.loads(_native.host_plan_tools(json.dumps(inp, allow_nan=False)))


def host_plan_delivery(inp: dict[str, Any]) -> Any:
    return json.loads(_native.host_plan_delivery(json.dumps(inp, allow_nan=False)))


def host_plan_memory(inp: dict[str, Any]) -> dict[str, Any]:
    return json.loads(_native.host_plan_memory(json.dumps(inp, allow_nan=False)))


def host_plan_approval(inp: dict[str, Any]) -> dict[str, Any]:
    return json.loads(_native.host_plan_approval(json.dumps(inp)))


def host_merge_outbox_policy(partial: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = json.dumps(partial) if partial is not None else None
    return json.loads(_native.host_merge_outbox_policy(raw))


def host_compute_step_digest(inp: dict[str, Any]) -> str:
    return str(_native.host_compute_step_digest(json.dumps(inp)))


def host_resolve_inbox_trigger_trust(source: str, explicit: str | None = None) -> str:
    """Resolve the effective ``trigger_trust`` for an inbox event."""
    return str(_native.host_resolve_inbox_trigger_trust(source, explicit))


def count_tokens(text: str) -> int:
    """Count tokens in ``text`` using the compiled kernel tokenizer."""
    return int(_native.count_tokens(text))


class BlobStore(Protocol):
    async def put(self, tenant_id: str, data: bytes) -> dict[str, Any]: ...
    async def read_range(self, blob_ref: str, offset: int, limit: int) -> dict[str, Any]: ...
    async def delete(self, blob_ref: str) -> bool: ...


class LocalFsBlobStore:
    def __init__(self, root_dir: str) -> None:
        self._raw = _native.NativeBlobStore.open(root_dir)

    async def put(self, tenant_id: str, data: bytes) -> dict[str, Any]:
        blob_ref, sha256, byte_len = await asyncio.to_thread(self._raw.put, tenant_id, data)
        return {"blob_ref": blob_ref, "sha256": sha256, "byte_len": byte_len}

    async def read_range(self, blob_ref: str, offset: int, limit: int) -> dict[str, Any]:
        content, total_bytes, has_more = await asyncio.to_thread(
            self._raw.read_range, blob_ref, offset, limit
        )
        return {"content": bytes(content), "total_bytes": total_bytes, "has_more": has_more}

    async def delete(self, blob_ref: str) -> bool:
        return bool(await asyncio.to_thread(self._raw.delete, blob_ref))


class AgentStore(Protocol):
    async def push_inbox(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def claim_next_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None: ...
    async def claim_next_ready_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None: ...
    async def renew_lease(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def ack_wakeup(self, cmd: dict[str, Any]) -> None: ...
    async def nack_wakeup(self, cmd: dict[str, Any]) -> None: ...
    async def upsert_timer(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def cancel_timer(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool: ...
    async def cancel_followup(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool: ...
    async def list_timers(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def poll_due_timers(self, ts_ms: int, tenant_id: str | None = None) -> list[dict[str, Any]]: ...
    async def create_run_group(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def get_run_group(self, tenant_id: str, group_id: str) -> dict[str, Any] | None: ...
    async def acquire_group_slot(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def list_child_runs(self, cmd: dict[str, Any]) -> list[dict[str, Any]]: ...
    async def child_run_authority(self, cmd: dict[str, Any]) -> dict[str, Any]:
        """Check a delegated run, yield or acquire execution, or atomically claim its exact approval."""
        ...
    async def cancel_run_group(self, tenant_id: str, group_id: str, reason: str, ts_ms: int) -> int: ...
    async def create_run(self, cmd: dict[str, Any]) -> None: ...
    async def commit_suspension(self, cmd: dict[str, Any]) -> None: ...
    async def load_suspension(self, tenant_id: str, suspension_id: str) -> dict[str, Any] | None: ...
    async def poll_expired_suspensions(self, ts_ms: int, tenant_id: str | None = None) -> list[dict[str, Any]]: ...
    async def complete_run(self, cmd: dict[str, Any]) -> None: ...
    async def save_run_checkpoint(self, cmd: dict[str, Any]) -> None:
        """Save (replace) the run's kernel checkpoint, fenced by ``cmd["lease"]`` when given.

        Drivers save one before dispatching irreversible tools so a retried wakeup resumes with
        the same call ids. ``complete_run`` and ``commit_suspension`` must delete it.
        """
        ...

    async def load_run_checkpoint(self, tenant_id: str, run_id: str) -> dict[str, Any] | None: ...
    async def append_decision(self, event: dict[str, Any]) -> None: ...
    async def load_decision_trace(self, tenant_id: str, agent_id: str, run_id: str) -> dict[str, Any] | None: ...
    async def begin_tool_effect(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def begin_business_effect(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def finish_tool_effect(self, cmd: dict[str, Any]) -> None:
        """Record a call's outcome. For ``failed``, ``result_envelope_json`` carries the error: a
        retry of the call replays it instead of running the tool again."""
        ...

    async def enqueue_outbox(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def claim_due_outbox(self, cmd: dict[str, Any]) -> list[dict[str, Any]]:
        """Claim this agent's due outbox messages (``sending`` until ``now_ms + claim_ttl_ms``).

        Mark each one delivered or failed; an unmarked claim expires and the message is
        claimable again.
        """
        ...
    async def mark_outbox_delivered(self, cmd: dict[str, Any]) -> None: ...
    async def mark_outbox_failed(self, cmd: dict[str, Any]) -> None: ...
    async def list_outbox(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def upsert_memory(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def get_memory(self, tenant_id: str, agent_id: str, record_id: str) -> dict[str, Any] | None: ...
    async def list_memory_index(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def search_memory(self, tenant_id: str, agent_id: str, query: str, top_k: int) -> list[dict[str, Any]]: ...
    async def list_memory_documents(self, tenant_id: str, agent_id: str, slot: str | None = None) -> list[dict[str, Any]]: ...
    async def upsert_skill(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def list_skill_catalog(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def get_skill_body(self, tenant_id: str, agent_id: str, skill_name: str) -> dict[str, Any] | None: ...
    async def append_audit(self, event: dict[str, Any]) -> int: ...
    async def list_audit(self, tenant_id: str, agent_id: str, since_seq: int, limit: int) -> list[dict[str, Any]]: ...


class SqliteAgentStore:
    def __init__(self, raw: Any) -> None:
        self._handle = raw

    @property
    def _raw(self) -> Any:
        if self._handle is None:
            raise DeepStrikeError("store_closed: open a new SQLite store.", code="store_closed")
        return self._handle

    def close(self) -> None:
        """Release the native handle. In-flight to_thread calls retain their own reference."""
        self._handle = None

    def __enter__(self) -> SqliteAgentStore:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    @classmethod
    def open(cls, db_path: str) -> SqliteAgentStore:
        return cls(_native.NativeRuntimeStore.open(db_path))

    @classmethod
    def open_in_memory(cls) -> SqliteAgentStore:
        return cls(_native.NativeRuntimeStore.open_in_memory())

    async def rpc_once(self, request: dict[str, Any]) -> dict[str, Any]:
        """Execute one keyed store command after the service authenticates the tenant."""
        return json.loads(await asyncio.to_thread(self._raw.rpc_once, json.dumps(request)))

    async def push_inbox(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.push_inbox, json.dumps(cmd)))

    async def claim_next_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.claim_next_wakeup, json.dumps(cmd))
        return json.loads(r) if r else None

    async def claim_next_ready_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.claim_next_ready_wakeup, json.dumps(cmd))
        return json.loads(r) if r else None

    async def renew_lease(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.renew_lease, json.dumps(cmd)))

    async def ack_wakeup(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.ack_wakeup, json.dumps(cmd))

    async def nack_wakeup(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.nack_wakeup, json.dumps(cmd))

    async def upsert_timer(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.upsert_timer, json.dumps(cmd)))

    async def cancel_timer(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool:
        return bool(await asyncio.to_thread(self._raw.cancel_timer, tenant_id, agent_id, name, ts_ms))

    async def cancel_followup(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool:
        return bool(await asyncio.to_thread(self._raw.cancel_followup, tenant_id, agent_id, name, ts_ms))

    async def list_timers(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_timers, tenant_id, agent_id))

    async def poll_due_timers(self, ts_ms: int, tenant_id: str | None = None) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.poll_due_timers, ts_ms, tenant_id))

    async def create_run_group(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.create_run_group, json.dumps(cmd)))

    async def get_run_group(self, tenant_id: str, group_id: str) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.get_run_group, tenant_id, group_id)
        return json.loads(r) if r else None

    async def acquire_group_slot(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.acquire_group_slot, json.dumps(cmd)))

    async def list_child_runs(self, cmd: dict[str, Any]) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_child_runs, json.dumps(cmd)))

    async def child_run_authority(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.child_run_authority, json.dumps(cmd)))

    async def cancel_run_group(self, tenant_id: str, group_id: str, reason: str, ts_ms: int) -> int:
        return int(await asyncio.to_thread(self._raw.cancel_run_group, tenant_id, group_id, reason, ts_ms))

    async def create_run(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.create_run, json.dumps(cmd))

    async def commit_suspension(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.commit_suspension, json.dumps(cmd))

    async def load_suspension(self, tenant_id: str, suspension_id: str) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.load_suspension, tenant_id, suspension_id)
        return json.loads(r) if r else None

    async def poll_expired_suspensions(self, ts_ms: int, tenant_id: str | None = None) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.poll_expired_suspensions, ts_ms, tenant_id))

    async def complete_run(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.complete_run, json.dumps(cmd))

    async def save_run_checkpoint(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.save_run_checkpoint, json.dumps(cmd))

    async def load_run_checkpoint(self, tenant_id: str, run_id: str) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.load_run_checkpoint, tenant_id, run_id)
        return json.loads(r) if r else None

    async def append_decision(self, event: dict[str, Any]) -> None:
        """Append one observed event to a persistent run archive."""
        await asyncio.to_thread(self._raw.append_decision, json.dumps(event, allow_nan=False))

    async def list_archives(
        self, tenant_id: str, agent_id: str, *, limit: int = 50, after_run_id: str | None = None,
    ) -> list[str]:
        """List archived run IDs after the exclusive cursor without loading traces."""
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise DeepStrikeError("Use an integer archive page size from 1 to 1000.", code="invalid_archive_limit")
        if after_run_id is not None and not isinstance(after_run_id, str):
            raise DeepStrikeError("Use the last run ID as the archive cursor.", code="invalid_archive_cursor")
        return await asyncio.to_thread(self._raw.list_archives, tenant_id, agent_id, limit, after_run_id)

    async def load_decision_trace(self, tenant_id: str, agent_id: str, run_id: str) -> dict[str, Any] | None:
        """Read a verified chain. A nonterminal trace is the recorded prefix."""
        r = await asyncio.to_thread(self._raw.load_decision_trace, tenant_id, agent_id, run_id)
        return json.loads(r) if r else None

    async def begin_tool_effect(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.begin_tool_effect, json.dumps(cmd)))

    async def begin_business_effect(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.begin_business_effect, json.dumps(cmd)))

    async def finish_tool_effect(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.finish_tool_effect, json.dumps(cmd))

    async def list_tool_effects(self, cmd: dict[str, Any]) -> list[dict[str, Any]]:
        """Entries of the irreversible tool-effect journal, oldest first. ``cmd``: ``tenant_id``,
        and optionally ``run_id``, ``status`` (``intent``, ``committed`` or ``failed``) and
        ``limit`` (default 100)."""
        return json.loads(await asyncio.to_thread(self._raw.list_tool_effects, json.dumps(cmd)))

    async def enqueue_outbox(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.enqueue_outbox, json.dumps(cmd)))

    async def claim_due_outbox(self, cmd: dict[str, Any]) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.claim_due_outbox, json.dumps(cmd)))

    async def mark_outbox_delivered(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.mark_outbox_delivered, json.dumps(cmd))

    async def mark_outbox_failed(self, cmd: dict[str, Any]) -> None:
        await asyncio.to_thread(self._raw.mark_outbox_failed, json.dumps(cmd))

    async def list_outbox(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_outbox, tenant_id, agent_id))

    async def upsert_memory(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.upsert_memory, json.dumps(cmd)))

    async def get_memory(self, tenant_id: str, agent_id: str, record_id: str) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.get_memory, tenant_id, agent_id, record_id)
        return json.loads(r) if r else None

    async def list_memory_index(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_memory_index, tenant_id, agent_id))

    async def search_memory(self, tenant_id: str, agent_id: str, query: str, top_k: int) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.search_memory, tenant_id, agent_id, query, top_k))

    async def list_memory_documents(self, tenant_id: str, agent_id: str, slot: str | None = None) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_memory_documents, tenant_id, agent_id, slot))

    async def upsert_skill(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(await asyncio.to_thread(self._raw.upsert_skill, json.dumps(cmd)))

    async def list_skill_catalog(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_skill_catalog, tenant_id, agent_id))

    async def get_skill_body(self, tenant_id: str, agent_id: str, skill_name: str) -> dict[str, Any] | None:
        r = await asyncio.to_thread(self._raw.get_skill_body, tenant_id, agent_id, skill_name)
        return json.loads(r) if r else None

    async def append_audit(self, event: dict[str, Any]) -> int:
        return int(await asyncio.to_thread(self._raw.append_audit, json.dumps(event)))

    async def list_audit(self, tenant_id: str, agent_id: str, since_seq: int, limit: int) -> list[dict[str, Any]]:
        return json.loads(await asyncio.to_thread(self._raw.list_audit, tenant_id, agent_id, since_seq, limit))
