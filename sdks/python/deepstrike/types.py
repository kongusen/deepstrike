"""Public dictionaries used by the SDK. Their runtime representation stays JSON-compatible."""
from __future__ import annotations

from typing import Any, Awaitable, Callable, Literal, TypedDict, Union


class SuspendedOutcome(TypedDict):
    status: Literal["suspended"]
    run_id: str
    suspension_id: str
    suspension_kind: dict[str, Any]
    snapshot: dict[str, Any]


class CompletedOutcome(TypedDict):
    messages: list[dict[str, Any]]
    tainted: bool
    status: Literal["completed"]
    run_id: str
    reason: str
    output: str
    usage: dict[str, int]


class _PartialResult(TypedDict, total=False):
    output: str
    usage: dict[str, int]


class RunEffect(TypedDict):
    """An irreversible call of a run that stopped before it completed."""

    call_id: str
    tool_name: str
    #: ``committed``: the tool reported success. ``unresolved``: it started and its outcome is unknown.
    status: Literal["committed", "unresolved"]


class _StoppedFacts(_PartialResult, total=False):
    #: Irreversible calls of this run that took effect, or may have: a failed run is not an undone
    #: one. Oldest first, without calls of sub-agent runs. Absent when nothing is known, because the
    #: run has no store or the store cannot list its journal.
    effects: list[RunEffect]


class StoppedOutcome(_StoppedFacts):
    status: Literal["cancelled", "failed"]
    run_id: str
    reason: str


RunOutcome = CompletedOutcome | StoppedOutcome | SuspendedOutcome


class FailedRunInfo(TypedDict):
    """A run of a mounted agent that failed, before its result is stored."""

    #: The events that drove the last stretch of the run. After an approval this is the approval.
    batch: dict[str, Any]
    #: ``effects`` lists the irreversible calls the run already made.
    outcome: StoppedOutcome
    #: What the run was asked to do, also after a resume. Attachments and history are not included.
    goal: str
    #: 1 for the first run, 2 for the run its follow-up started, and so on.
    attempt: int
    tainted: bool


class _RunFollowUpOptions(TypedDict, total=False):
    source: str
    kind: str
    trigger_trust: str
    dedupe_key: str
    priority: int
    delay_ms: int


class RunFollowUp(_RunFollowUpOptions):
    """An event to queue for the same agent. It starts a new run.

    ``payload`` is an object such as ``{"goal": ...}``; the runtime adds ``run_retry`` to it.
    ``source`` defaults to ``host`` and ``kind`` to ``event``. A tainted run always queues
    ``untrusted_external``. By default a failed run has one follow-up.
    """

    payload: dict[str, Any]


RunFailedHandler = Callable[[FailedRunInfo], Union[RunFollowUp, None, Awaitable[Union[RunFollowUp, None]]]]


class _EventFields(TypedDict, total=False):
    tenant_id: str
    agent_id: str
    lineage: dict[str, Any]
    turn: int
    delta: dict[str, Any]
    effect_id: str
    attempts: int
    estimated_retry_tokens: int
    digest: str
    tool_call_count: int
    input_tokens: int | None
    output_tokens: int | None
    cache_read_tokens: int | None
    cache_write_tokens: int | None
    call_id: str
    tool_name: str
    side_effect: str
    is_error: bool
    duration_ms: int
    effect_outcome: str
    op: str
    observation: dict[str, Any]
    suspension_id: str
    kind: str
    status: str
    reason: str


class RunEvent(_EventFields):
    type: Literal["run_started", "provider_called", "provider_replayed", "provider_delta",
                  "provider_result", "tool_start", "tool_end", "resource_op_start",
                  "resource_op_end", "kernel_observation", "suspended", "run_finished"]
    run_id: str
    ts_ms: int


class ArchivedEvent(TypedDict):
    seq: int
    kind: Literal["model", "approval", "tool_results", "tool_resolution", "resource_result",
                  "child_admitted", "child_settled", "mandate", "terminal"]
    data: dict[str, Any]


class RunArchive(TypedDict):
    tenant_id: str
    agent_id: str
    run_id: str
    complete: bool
    digest: str
    events: list[ArchivedEvent]


class RunBudget(TypedDict, total=False):
    max_turns: int
    max_tokens: int
    max_wall_clock_ms: int


class GovernancePolicy(TypedDict, total=False):
    default_action: Literal["allow", "deny", "defer", "auto_or_defer"]
    rules: list[dict[str, str]]
    vetoes: list[str]
    rate_limits: list[dict[str, Any]]
    constraints: list[dict[str, Any]]
    hide_denied_tools: bool


class _ToolOptions(TypedDict, total=False):
    idempotency_key: str


class ToolContext(_ToolOptions):
    run_id: str
    call_id: str
    tainted: bool
    mark_tainted: Callable[[], None]
