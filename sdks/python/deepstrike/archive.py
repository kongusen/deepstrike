"""Read a run's archived decision history."""
from __future__ import annotations

from typing import cast

from .driver import archive_store
from .errors import DeepStrikeError
from .native import AgentStore, host_plan_subagent
from .types import RunArchive


async def list_archives(
    store: AgentStore, *, agent_id: str, tenant_id: str = "default",
    limit: int = 50, after_run_id: str | None = None,
) -> list[str]:
    """List archived run IDs in ascending order, including unfinished runs."""
    listing = getattr(store, "list_archives", None)
    if not callable(listing):
        raise DeepStrikeError("This AgentStore does not implement list_archives.", code="unsupported_store")
    return await listing(tenant_id, agent_id, limit=limit, after_run_id=after_run_id)


async def read_archive(
    store: AgentStore, *, agent_id: str, run_id: str, tenant_id: str = "default",
) -> RunArchive | None:
    """Return a run's verified decision history, or None if nothing was archived.

    The result is ``{"tenant_id", "agent_id", "run_id", "complete", "digest", "events"}``;
    each event is ``{"seq", "kind", "data"}`` and every ``model`` event carries its full
    request even though stores keep only what changed. ``complete`` stays False until the
    run's terminal event is stored. Turn archiving on with ``AgentSpec(archive=True)`` or
    the worker's ``archive`` option.
    """
    archive_store(True, store, agent_id)
    trace = await store.load_decision_trace(tenant_id, agent_id, run_id)
    if trace is None:
        return None
    return cast(RunArchive, host_plan_subagent({
        "op": "archive_read", "tenant_id": tenant_id, "agent_id": agent_id,
        "run_id": run_id, "trace": trace,
    }))
