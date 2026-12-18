"""Read a run's archived decision history."""
from __future__ import annotations

from typing import Any

from .driver import archive_store
from .native import AgentStore, host_plan_subagent


async def read_archive(
    store: AgentStore, *, agent_id: str, run_id: str, tenant_id: str = "default",
) -> dict[str, Any] | None:
    """Return a run's verified decision history, or None if nothing was archived.

    The result is ``{"tenant_id", "agent_id", "run_id", "complete", "digest", "events"}``;
    each event is ``{"seq", "kind", "data"}`` and every ``model`` event carries its full
    request even though stores keep only what changed. ``complete`` stays False until the
    run's terminal event is stored. Turn archiving on with ``AgentSpec(archive=True)`` or
    the worker's ``archive`` option.
    """
    trace = await archive_store(True, store, agent_id).load_decision_trace(tenant_id, agent_id, run_id)
    if trace is None:
        return None
    return host_plan_subagent({
        "op": "archive_read", "tenant_id": tenant_id, "agent_id": agent_id,
        "run_id": run_id, "trace": trace,
    })
