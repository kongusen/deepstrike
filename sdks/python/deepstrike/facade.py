from __future__ import annotations

import asyncio
import os
import sys
import time
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Awaitable, Callable, TypedDict

if sys.version_info >= (3, 11):
    from typing import Unpack
elif TYPE_CHECKING:
    from typing_extensions import Unpack

from .archive import list_archives, read_archive
from .errors import DeepStrikeError, InvalidInput
from .types import CompletedOutcome, GovernancePolicy, RunArchive, RunBudget, RunEvent, RunFailedHandler, RunOutcome, SuspendedOutcome, ToolContext

from .attachments import child_runs_pending, offload_payload_attachments
from .driver import DriveRunContext, archive_store, check_archive, drive_run
from .native import (
    AgentStore,
    BlobStore,
    LocalFsBlobStore,
    SqliteAgentStore,
    host_merge_outbox_policy,
    host_plan_approval,
    host_plan_subagent,
    now_ms,
)
from .providers import LLMProvider, RecoveryPolicy
from .subagents import SubagentCoordinator, create_subagent_tools, has_saved_delegation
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

    def close(self) -> None:
        self.store.close()

    def __enter__(self) -> LocalStorage:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    async def __aenter__(self) -> LocalStorage:
        return self

    async def __aexit__(self, *exc: object) -> None:
        self.close()


def open_local_storage(data_dir: str) -> LocalStorage:
    """Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions."""
    os.makedirs(data_dir, exist_ok=True)
    return LocalStorage(
        data_dir=data_dir,
        store=SqliteAgentStore.open(os.path.join(data_dir, "agent.db")),
        blob_store=LocalFsBlobStore(os.path.join(data_dir, "blobs")),
    )


class _RuntimeOptions(TypedDict, total=False):
    ts_ms: int | None
    cancel_event: asyncio.Event | None
    default_tool_timeout_s: float | None
    max_run_wall_s: float | None
    on_event: Callable[[RunEvent], None] | None
    trigger_trust: str
    poll_control: Callable[[dict[str, Any]], Any] | None
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None
    lineage: dict[str, Any] | None
    on_prepared_request: Callable[[dict[str, Any]], Any] | None


class RuntimeRunOptions(_RuntimeOptions, total=False):
    run_id: str | None
    history: list[dict[str, Any]] | None
    continue_from: CompletedOutcome | None
    attachments: list[dict[str, Any]] | None
    initial_knowledge: list[dict[str, Any]] | None
    memory_index: list[dict[str, Any]] | None
    memory_writes_enabled: bool | None
    budget: RunBudget | None


class RunAgentOptions(RuntimeRunOptions, total=False):
    tenant_id: str
    store: AgentStore | None
    blob_store: BlobStore | None


class AgentSpec:
    """Pure, stateless Agent specification holding NO store, blob_store, or filesystem paths."""

    def __init__(
        self,
        *,
        id: str | None = None,
        description: str | None = None,
        model: LLMProvider,
        archive: bool = False,
        recovery: RecoveryPolicy | None = None,
        system_prompt: str = "You are a helpful assistant.",
        directives: list[str] | None = None,
        tools: list[ToolDef] | None = None,
        skills: list[dict[str, Any]] | None = None,
        governance: GovernancePolicy | None = None,
        risk_classifier: Callable[[dict[str, Any]], Any] | None = None,
        risk_classifier_timeout_s: float = 5.0,
        taint_guard: str = "defer",
        approval_timeout_ms: int | None = None,
        default_tool_timeout_s: float | None = None,
        max_run_wall_s: float | None = None,
        on_event: Callable[[RunEvent], None] | None = None,
        max_turns: int | None = None,
        inline_limit_bytes: int = 8192,
        schedules: list[dict[str, Any]] | None = None,
        outbox_policy: dict[str, Any] | None = None,
        deliver: Callable[[dict[str, Any]], Any] | None = None,
        should_wake: Callable[[dict[str, Any]], Any] | None = None,
        poll_control: Callable[[dict[str, Any]], Any] | None = None,
        on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
        tainted_memory_proposals: bool = False,
        on_run_failed: RunFailedHandler | None = None,
        subagent_policy: dict[str, Any] | None = None,
        subagents: list[AgentSpec] | None = None,
        delegation: dict[str, Any] | None = None,
        estimate_cost_usd: Callable[[dict[str, Any]], float] | None = None,
    ) -> None:
        self.id = id or "default-agent"
        self.description = description
        self.model = model
        #: Keep every run's decision history (model requests and replies, approvals, tool
        #: results, children, terminal state) in the run's store. It can hold private prompts
        #: and outputs. Read it with ``read_archive``. A sub-agent is archived only if its own
        #: spec says so.
        self.archive = archive
        self.recovery = recovery
        self.system_prompt = system_prompt
        self.directives = list(directives or [])
        self.tools = list(tools or [])
        self.registry = ToolRegistry(self.tools)
        self.skills = list(skills or [])
        self.governance = governance
        self.risk_classifier = risk_classifier
        self.risk_classifier_timeout_s = risk_classifier_timeout_s
        self.taint_guard = taint_guard
        #: How long a person has to answer an approval of this agent's own runs. ``None`` waits
        #: forever. After that an answer is refused with ``suspension_expired``. A started runtime
        #: then continues a mounted agent's run by itself, and the calls that waited fail with a
        #: timeout. For other runs, resume with ``{"kind": "timed_out", "reason": ...}``. Runs of
        #: this agent as a sub-agent do not expire.
        self.approval_timeout_ms = approval_timeout_ms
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
        #: Also offer ``propose_memory`` to a mounted agent's runs that start from untrusted
        #: content. Needs ``on_memory_proposal``, which must review proposals whose ``tainted`` is
        #: true: what it accepts is read by later trusted runs. Without this, only a run tainted
        #: after it started can propose.
        self.tainted_memory_proposals = tainted_memory_proposals
        #: Called when a run of the mounted agent ends as ``failed``, for example with
        #: ``max_turns``. Its inbox events count as handled either way. Return a ``RunFollowUp`` to
        #: queue new work in the same transaction that stores the result. Check ``attempt`` to stop
        #: retrying, and ``outcome["effects"]`` before repeating work. If it raises, nothing is
        #: stored and the wakeup is retried. Not called for cancelled runs, or for requests of
        #: another agent, which receives the error itself.
        self.on_run_failed = on_run_failed
        self.subagent_policy = subagent_policy
        self.subagents = list(subagents or [])
        self.delegation = delegation
        self.estimate_cost_usd = estimate_cost_usd

    async def run(self, goal: str, **options: Unpack[RunAgentOptions]) -> RunOutcome:
        return await run_agent(self, goal, **options)


# Reuse the constructor signature for editor completion without duplicating its options.
if TYPE_CHECKING:
    define_agent = AgentSpec
else:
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
    on_event: Callable[[RunEvent], None] | None = None,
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
        def _combined(ev: RunEvent) -> None:
            spec_cb(ev)
            opt_cb(ev)
        merged_cb: Callable[[RunEvent], None] | None = _combined
    else:
        merged_cb = opt_cb or spec_cb

    return DriveRunContext(
        tenant_id=tenant_id,
        agent_id=agent.id,
        run_id=run_id,
        provider=agent.model,
        recovery=agent.recovery,
        archive=agent.archive,
        tools=registry if registry is not None else agent.registry,
        store=store,
        blob_store=blob_store,
        risk_classifier=agent.risk_classifier,
        risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
        taint_guard=agent.taint_guard,
        approval_timeout_ms=agent.approval_timeout_ms,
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
        shared_memory_agent_id=(agent.delegation or {}).get("shared_memory_agent_id"),
        lineage=lineage,
        on_prepared_request=on_prepared_request,
    )


def _attach_subagents(
    agent: AgentSpec, base_ctx: DriveRunContext, snapshot: dict[str, Any] | None = None,
) -> SubagentCoordinator | None:
    """Build the same tool registry and control hooks for a start or a resume."""
    if not agent.subagents and not (base_ctx.store is not None and has_saved_delegation(snapshot)):
        return None
    coordinator = SubagentCoordinator(
        agents=agent.subagents,
        parent_run_id=base_ctx.run_id,
        parent_agent_id=agent.id,
        tenant_id=base_ctx.tenant_id,
        group_id=(base_ctx.lineage or {}).get("group_id") or f"grp:{base_ctx.run_id}",
        depth=int((base_ctx.lineage or {}).get("depth", 0)),
        tainted=base_ctx.tainted,
        store=base_ctx.store,
        archive=base_ctx.archive,
        blob_store=base_ctx.blob_store,
        on_event=base_ctx.on_event,
        parent_cancel_event=base_ctx.cancel_event,
        delegation=agent.delegation,
        durable_by_default=True,
        now_fn=base_ctx.now_fn,
    )
    base_ctx.durable_child_runs = coordinator.durable
    base_ctx.before_archive_terminal = lambda: coordinator.cancel_all("parent_finished")
    base_ctx.check_child_archive = coordinator.check_archive
    base_ctx.prepare_batch = coordinator.prepare_batch
    base_ctx.delegation_cursor = coordinator.delegation_cursor
    if agent.subagents:
        base_ctx.tools = ToolRegistry([*agent.tools, *create_subagent_tools(coordinator)])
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
        cmds.extend(coordinator.poll_notices())
        return cmds

    def _merged_prep(req: dict[str, Any]) -> None:
        coordinator.record_parent_request(req)
        if user_prep is not None:
            user_prep(req)

    base_ctx.poll_control = _merged_poll
    base_ctx.on_prepared_request = _merged_prep
    return coordinator


async def _drive_parent(
    ctx: DriveRunContext, coordinator: SubagentCoordinator | None, **mode: Any
) -> RunOutcome:
    outcome = None
    try:
        if coordinator is not None:
            check_archive(archive_store(ctx.archive, ctx.store, ctx.agent_id), mode.get("snapshot"))
            await coordinator.restore_children(mode.get("snapshot"))
        outcome = await drive_run(ctx, **mode)
        return outcome
    finally:
        if coordinator is not None:
            suspended = outcome and outcome["status"] == "suspended"
            await coordinator.cancel_all("parent_suspended" if suspended else "parent_finished")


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
    on_event: Callable[[RunEvent], None] | None = None,
    history: list[dict[str, Any]] | None = None,
    continue_from: CompletedOutcome | None = None,
    attachments: list[dict[str, Any]] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
    lineage: dict[str, Any] | None = None,
    initial_knowledge: list[dict[str, Any]] | None = None,
    memory_index: list[dict[str, Any]] | None = None,
    memory_writes_enabled: bool | None = None,
    on_prepared_request: Callable[[dict[str, Any]], Any] | None = None,
    budget: RunBudget | None = None,
) -> RunOutcome:
    """Execute a bounded single run.

    Pass a completed result to ``continue_from`` to retain visible messages and taint. Turns that
    context compaction already removed are not carried over; keep them yourself and pass ``history``.
    Alternatively, supply ``history`` with explicit turns, oldest first. A ``tool``
    message must answer a tool call of the assistant message before it. ``attachments`` are the
    goal's attachments, such as images the user sent with it (see :func:`attachment`).

    ``trigger_trust`` says where the goal came from. ``"untrusted_external"`` (a web page, an
    email, another system's message) marks the run tainted: the risk classifier gets
    ``trigger_trust`` and ``tainted``, and the snapshot retains the trigger across resumes.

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

    if continue_from is not None:
        if (
            history is not None
            or not isinstance(continue_from, dict)
            or continue_from.get("status") != "completed"
            or not isinstance(continue_from.get("messages"), list)
            or not isinstance(continue_from.get("tainted"), bool)
        ):
            raise InvalidInput(
                "Pass a completed result as continue_from or supply history separately.",
                code="invalid_conversation",
            )
        history = continue_from["messages"]
        base_ctx.tainted |= continue_from["tainted"]

    coordinator = _attach_subagents(agent, base_ctx)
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
        "tools": base_ctx.tools.schemas(),
    }
    if agent.governance is not None:
        cfg["governance"] = agent.governance
    limits = dict(budget or {})
    if any(k not in RunBudget.__annotations__ or type(v) is not int or v < 1 for k, v in limits.items()):
        raise InvalidInput("invalid_budget: use positive integer limits", code="invalid_budget")
    if agent.max_turns is not None:
        limits["max_turns"] = min(agent.max_turns, limits.get("max_turns", agent.max_turns))
    if limits:
        cfg["budget"] = limits
    if coordinator is not None and coordinator.durable and lineage:
        cfg["host_metadata"] = {
            "delegation_lineage": {"group_id": coordinator.group_id, "depth": coordinator.depth},
        }
    return await _drive_parent(base_ctx, coordinator, config=cfg)


class RunStream:
    """A single, lazy run. Events are live and the result remains available after iteration."""

    def __init__(self, agent: AgentSpec, goal: str, options: RunAgentOptions) -> None:
        self._agent = agent
        self._goal = goal
        self._options = options
        self._task: asyncio.Task[RunOutcome] | None = None
        self._queue: asyncio.Queue[RunEvent | None] | None = None
        self._closed = False

    def _push(self, event: RunEvent) -> None:
        if self._queue is not None:
            self._queue.put_nowait(event)
        callback = self._options.get("on_event")
        if callback is not None:
            callback(event)

    def _finish(self, task: asyncio.Task[RunOutcome]) -> None:
        if not task.cancelled():
            task.exception()  # A consumer may have left the loop early.
        if self._queue is not None:
            self._queue.put_nowait(None)

    def _start(self) -> asyncio.Task[RunOutcome]:
        if self._task is None:
            if self._closed:
                raise DeepStrikeError("stream is closed", code="stream_closed")
            options = self._options.copy()
            options["on_event"] = self._push
            self._task = asyncio.create_task(run_agent(self._agent, self._goal, **options))
            self._task.add_done_callback(self._finish)
        return self._task

    def __aiter__(self) -> RunStream:
        return self

    async def __anext__(self) -> RunEvent:
        if self._closed:
            raise StopAsyncIteration
        if self._queue is None:
            self._queue = asyncio.Queue()
            if self._start().done():
                self._queue.put_nowait(None)
        try:
            event = await self._queue.get()
        except asyncio.CancelledError:
            await self.aclose()
            raise
        if event is None:
            self._closed = True
            self._queue = None
            await self.outcome()
            raise StopAsyncIteration
        return event

    async def outcome(self) -> RunOutcome:
        return await self._start()

    async def text(self) -> str | None:
        result = await self.outcome()
        return result.get("output") if result["status"] != "suspended" else None

    async def aclose(self) -> None:
        self._closed = True
        if self._queue is not None:
            self._queue.put_nowait(None)
            self._queue = None
        if self._task is not None and not self._task.done():
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)


def stream_agent(agent: AgentSpec, goal: str, **options: Unpack[RunAgentOptions]) -> RunStream:
    """Iterate live events, then await stream.outcome() for the same run."""
    return RunStream(agent, goal, options)


async def resume_agent(
    agent: AgentSpec,
    suspended: SuspendedOutcome | None = None,
    resolution: dict[str, Any] | None = None,
    *,
    run_id: str | None = None,
    snapshot: dict[str, Any] | None = None,
    suspension_id: str | None = None,
    tenant_id: str = "default",
    ts_ms: int | None = None,
    store: AgentStore | None = None,
    blob_store: BlobStore | None = None,
    cancel_event: asyncio.Event | None = None,
    default_tool_timeout_s: float | None = None,
    max_run_wall_s: float | None = None,
    on_event: Callable[[RunEvent], None] | None = None,
    trigger_trust: str = "trusted",
    poll_control: Callable[[dict[str, Any]], Any] | None = None,
    on_memory_proposal: Callable[[dict[str, Any]], Any] | None = None,
    lineage: dict[str, Any] | None = None,
    on_prepared_request: Callable[[dict[str, Any]], Any] | None = None,
) -> RunOutcome:
    """Continue a run suspended by :func:`run_agent`, from the snapshot its outcome returned.

    For approvals, build ``resolution`` with :func:`approval_resolution`.
    """
    if suspended is not None:
        if suspended.get("status") != "suspended" or any(v is not None for v in (run_id, snapshot, suspension_id)):
            raise InvalidInput("provide a suspended outcome or individual snapshot fields", code="invalid_suspension")
        run_id = suspended["run_id"]
        snapshot = suspended["snapshot"]
        suspension_id = suspended["suspension_id"]
    if snapshot is None or run_id is None or suspension_id is None or resolution is None:
        raise TypeError("resume_agent requires a suspension and a resolution")
    if snapshot["run_id"] != run_id:
        raise InvalidInput("snapshot belongs to another run", code="snapshot_run_mismatch")
    expiry = ((snapshot.get("turn_settlement") or {}).get("active_suspension") or {}).get("expires_at_ms")
    now = ts_ms if ts_ms is not None else int(time.time() * 1000)
    if expiry is not None and now >= expiry and resolution.get("kind") != "timed_out":
        raise InvalidInput(
            'the answer came too late. Resume with {"kind": "timed_out", "reason": ...} instead.',
            code="suspension_expired",
        )
    metadata = snapshot["config"].get("host_metadata") or {}
    if metadata.get("trigger_trust") == "untrusted_external":
        trigger_trust = "untrusted_external"
    ctx = _run_context(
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
        lineage=metadata.get("delegation_lineage") or lineage,
        on_prepared_request=on_prepared_request,
    )
    ctx.tainted |= bool((snapshot.get("context") or {}).get("tainted"))
    coordinator = _attach_subagents(agent, ctx, snapshot)
    return await _drive_parent(
        ctx, coordinator, snapshot=snapshot,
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


async def reconcile_tool_effect(
    store: AgentStore,
    intent: dict[str, Any],
    lookup: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    *,
    now: int | None = None,
) -> str | None:
    """Read an external receipt for an unresolved irreversible call.

    The read-only lookup returns an outcome of pending if inconclusive, or
    committed / failed with the external idempotency_key, receipt_id and
    content. Pending leaves the intent unchanged and returns None.
    Retrying the same receipt after a lost acknowledgement is safe.
    """
    original = dict(intent)
    receipt = await lookup(host_plan_subagent({"op": "effect_lookup", "intent": original}))
    cmd = host_plan_subagent({
        "op": "reconcile", "intent": original, "receipt": receipt, "now_ms": now if now is not None else now_ms(),
    })
    if cmd is None:
        return None
    await store.finish_tool_effect(cmd)
    return cmd["status"]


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
    A conflicting terminal result is rejected."""
    if outcome not in ("committed", "failed"):
        raise InvalidInput(f"outcome must be 'committed' or 'failed', got {outcome!r}", code="invalid_effect_outcome")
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
        trigger_trust: str | None = None,
        dedupe_key: str | None = None,
        coalesce_key: str | None = None,
        priority: int = 50,
    ) -> dict[str, Any]:
        ts = self._now_fn()
        cmd: dict[str, Any] = {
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
        if trigger_trust is not None:
            cmd["trigger_trust"] = trigger_trust
        res = await self._store.push_inbox(cmd)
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
        if not isinstance(responder, str) or not responder.strip():
            raise InvalidInput("Approval responder must not be empty", code="invalid_responder")
        loaded = await self._store.load_suspension(self.tenant_id, suspension_id)
        if loaded is None:
            raise DeepStrikeError(f"No suspended run for '{suspension_id}'", code="suspension_not_found")
        try:
            cmd = host_plan_approval({
                "suspension": loaded,
                "scope": {"tenant_id": self.tenant_id, "agent_id": self.agent_id, "suspension_id": suspension_id},
                "approved": approved, "responder": responder, "reason": reason,
                "per_call": per_call, "abort_turn_on_deny": abort_turn_on_deny,
                "now_ms": self._now_fn(),
            })
        except RuntimeError as exc:
            if "per_call" in str(exc):
                raise InvalidInput(str(exc), code="invalid_approval") from exc
            raise
        res = await self._store.push_inbox(cmd)
        if self._on_wake is not None:
            self._on_wake()
        return res

    async def list_archives(self, *, limit: int = 50, after_run_id: str | None = None) -> list[str]:
        return await list_archives(self._store, tenant_id=self.tenant_id, agent_id=self.agent_id,
                                   limit=limit, after_run_id=after_run_id)

    async def read_archive(self, run_id: str) -> RunArchive | None:
        return await read_archive(self._store, tenant_id=self.tenant_id, agent_id=self.agent_id, run_id=run_id)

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
        max_coalesced_events: int | None = None,
        max_coalesced_bytes: int | None = None,
        max_coalesced_tokens: int | None = None,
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
        self._max_coalesced_events = max_coalesced_events
        self._max_coalesced_bytes = max_coalesced_bytes
        self._max_coalesced_tokens = max_coalesced_tokens
        self._shared_memory_agent_id = shared_memory_agent_id
        self._now_fn = now_fn
        self._mounted: dict[str, MountedAgentHandle] = {}
        self._dispatchers: dict[str, MountedAgentHandle] = {}
        self._agent_descriptions: dict[str, str] = {}
        self._scheduler_worker_id = f"runtime-{uuid.uuid4().hex[:8]}"
        self._scheduler_running = False
        self._scheduler_task: asyncio.Task[None] | None = None
        self._wake_event = asyncio.Event()
        self._active_tasks: set[asyncio.Task[None]] = set()

    def notify_wakeup(self) -> None:
        self._wake_event.set()

    def mount(self, agent: AgentSpec) -> MountedAgentHandle:
        if agent.id in self._mounted or agent.id in self._dispatchers:
            raise InvalidInput(f"Agent '{agent.id}' is already mounted on this runtime", code="already_mounted")
        self._agent_descriptions[agent.id] = (
            agent.description or agent.system_prompt[:120] or "Persistent peer agent"
        )

        async def _on_child_runs_suspended(_info: dict[str, Any]) -> None:
            self.notify_wakeup()

        async def _on_wakeup_complete(_batch: dict[str, Any], _outcome: dict[str, Any]) -> None:
            self.notify_wakeup()

        shared_mem = (agent.delegation or {}).get("shared_memory_agent_id") or self._shared_memory_agent_id
        worker = AlwaysOnWorker(
            tenant_id=self.tenant_id,
            agent_id=agent.id,
            store=self.store,
            blob_store=self.blob_store,
            provider=agent.model,
            archive=agent.archive,
            recovery=agent.recovery,
            system_prompt=agent.system_prompt,
            directives=agent.directives,
            tools=agent.tools,
            skills=agent.skills,
            governance=agent.governance,
            outbox_policy=agent.outbox_policy,
            risk_classifier=agent.risk_classifier,
            risk_classifier_timeout_s=agent.risk_classifier_timeout_s,
            taint_guard=agent.taint_guard,
            approval_timeout_ms=agent.approval_timeout_ms,
            default_tool_timeout_s=agent.default_tool_timeout_s,
            max_run_wall_s=agent.max_run_wall_s,
            max_turns=agent.max_turns,
            inline_limit_bytes=agent.inline_limit_bytes,
            on_event=agent.on_event,
            poll_control=agent.poll_control,
            on_memory_proposal=agent.on_memory_proposal,
            tainted_memory_proposals=agent.tainted_memory_proposals,
            on_run_failed=agent.on_run_failed,
            subagents=agent.subagents,
            delegation=agent.delegation,
            estimate_cost_usd=agent.estimate_cost_usd or (agent.delegation or {}).get("estimate_cost_usd"),
            shared_memory_agent_id=shared_mem,
            on_child_runs_suspended=_on_child_runs_suspended,
            on_wakeup_complete=_on_wakeup_complete,
            should_wake=agent.should_wake,
            deliver=agent.deliver,
            max_coalesced_events=self._max_coalesced_events,
            max_coalesced_bytes=self._max_coalesced_bytes,
            max_coalesced_tokens=self._max_coalesced_tokens,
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
        lane = worker.dispatch_lane
        if lane is not None:
            if lane in self._mounted or lane in self._dispatchers:
                raise InvalidInput("Child dispatch address already mounted", code="already_mounted")
            self._dispatchers[lane] = handle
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
        run_id: str | None = None,
    ) -> dict[str, Any]:
        ts = self._now_fn()
        payload: dict[str, Any] = {
            "suspension_id": suspension_id,
            "child_runs_result": {
                "call_id": call_id,
                "output": output,
                "is_error": is_error,
            },
        }
        if run_id:
            payload["run_id"] = run_id
        res = await self.store.push_inbox(
            {
                "tenant_id": self.tenant_id,
                "agent_id": agent_id,
                "source": "agent",
                "kind": "suspension_resolved",
                "trigger_trust": "trusted",
                "dedupe_key": f"child_res:{suspension_id}",
                "priority": 90,
                "payload_json": payload,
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
            taint_guard_exempt=True,
        )
        async def send_to_peer(args: dict[str, Any], ctx: ToolContext) -> str:
            target_id = str(args["agent_id"])
            effective_tainted = bool(tainted) or bool(ctx.get("tainted"))
            ts = self._now_fn()
            res = await self.store.push_inbox(
                {
                    "tenant_id": self.tenant_id,
                    "agent_id": target_id,
                    "source": "agent",
                    "kind": "peer_message",
                    "trigger_trust": "untrusted_external" if effective_tainted else "trusted",
                    "dedupe_key": f"peer_msg:{caller_agent_id}:{ctx['run_id']}:{ctx['call_id']}",
                    "priority": 60,
                    "payload_json": {
                        "goal": str(args["message"]),
                        "from_agent_id": caller_agent_id,
                        "group_id": group_id or f"team:{ctx['run_id']}",
                        "parent_run_id": ctx["run_id"],
                        "tainted": effective_tainted,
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
        async def ask_peer(args: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
            target_id = str(args["agent_id"])
            dispatch: dict[str, Any] = {
                "target_agent_id": target_id,
                "dedupe_key": f"peer_req:{caller_agent_id}:{ctx['run_id']}:{ctx['call_id']}",
                "priority": 70,
                "payload": {
                    "goal": str(args["question"]),
                    "from_agent_id": caller_agent_id,
                    "group_id": group_id or f"team:{ctx['run_id']}",
                    "parent_run_id": ctx["run_id"],
                    "spawn_depth": 1,
                    "reply_to_agent_id": caller_agent_id,
                    "reply_to_run_id": ctx["run_id"],
                    "reply_to_call_id": ctx["call_id"],
                    "tainted": tainted,
                },
            }
            if tainted:
                dispatch["trigger_trust"] = "untrusted_external"
            return child_runs_pending(
                [f"peer:{target_id}:{ctx['call_id']}"],
                wait_mode="all",
                metadata={"peer_dispatch": dispatch},
            )

        return [send_to_peer, ask_peer]

    async def run(self, agent: AgentSpec, goal: str, **options: Unpack[RuntimeRunOptions]) -> RunOutcome:
        return await run_agent(agent, goal, tenant_id=self.tenant_id, store=self.store,
                               blob_store=self.blob_store, **options)

    def stream(self, agent: AgentSpec, goal: str, **options: Unpack[RuntimeRunOptions]) -> RunStream:
        return stream_agent(agent, goal, tenant_id=self.tenant_id, store=self.store,
                            blob_store=self.blob_store, **options)

    async def resume(
        self, agent: AgentSpec, suspended: SuspendedOutcome, resolution: dict[str, Any],
        **options: Unpack[_RuntimeOptions],
    ) -> RunOutcome:
        return await resume_agent(agent, suspended, resolution, tenant_id=self.tenant_id,
                                  store=self.store, blob_store=self.blob_store, **options)

    async def list_archives(self, agent_id: str, *, limit: int = 50, after_run_id: str | None = None) -> list[str]:
        return await list_archives(self.store, tenant_id=self.tenant_id, agent_id=agent_id,
                                   limit=limit, after_run_id=after_run_id)

    async def read_archive(self, agent_id: str, run_id: str) -> RunArchive | None:
        return await read_archive(self.store, tenant_id=self.tenant_id, agent_id=agent_id, run_id=run_id)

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
                    self._on_error, err, {"phase": "run", "agent_id": handle.agent_id}
                )

        async def _scheduler_loop() -> None:
            while self._scheduler_running:
                self._wake_event.clear()
                try:
                    ts = self._now_fn()
                    due_timers = await self.store.poll_due_timers(ts, self.tenant_id)
                    expired = await self.store.poll_expired_suspensions(ts, self.tenant_id)
                    if due_timers or expired:
                        self._wake_event.set()

                    agent_ids = [*self._mounted, *self._dispatchers]
                    while (
                        self._scheduler_running
                        and agent_ids
                        and len(self._active_tasks) < self._max_concurrent_runs
                    ):
                        claim_cmd: dict[str, Any] = {
                            "tenant_id": self.tenant_id,
                            "agent_ids": agent_ids,
                            "worker_id": self._scheduler_worker_id,
                            "lease_ms": 30_000,
                            "now_ms": self._now_fn(),
                        }
                        if self._max_coalesced_events is not None:
                            claim_cmd["max_coalesced_events"] = self._max_coalesced_events
                        if self._max_coalesced_bytes is not None:
                            claim_cmd["max_coalesced_bytes"] = self._max_coalesced_bytes
                        if self._max_coalesced_tokens is not None:
                            claim_cmd["max_coalesced_tokens"] = self._max_coalesced_tokens
                        batch = await self.store.claim_next_ready_wakeup(claim_cmd)
                        if batch is None:
                            break
                        aid = batch["primary"]["agent_id"]
                        dispatch = batch["primary"]["kind"] == "subagent_dispatch"
                        if (aid in self._dispatchers) != dispatch:
                            await self.store.ack_wakeup({
                                "lease": batch["lease"], "release_lease": True, "now_ms": self._now_fn(),
                                "event_ids": [batch["primary"]["id"], *(e["id"] for e in batch["coalesced_items"])],
                            })
                            continue
                        handle = self._dispatchers.get(aid) if dispatch else self._mounted.get(aid)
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


if TYPE_CHECKING:
    create_runtime = AgentRuntime
else:
    def create_runtime(**kwargs: Any) -> AgentRuntime:
        return AgentRuntime(**kwargs)
