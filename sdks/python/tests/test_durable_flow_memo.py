"""Durable steps share a memo only for the same authorized execution inputs."""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from deepstrike import ReplayProvider, SqliteAgentStore, define_agent, tool
from deepstrike.advanced import FlowSuspendedError, durable_flow


def _turn(text: str) -> dict:
    return {"content": text, "tool_calls": [], "usage": {"input_tokens": 2, "output_tokens": 1}}


async def test_concurrent_step_is_rejected_before_a_second_provider_dispatch(tmp_path: Path) -> None:
    started = asyncio.Event()
    release = asyncio.Event()

    async def blocking(_request: dict) -> dict:
        started.set()
        await release.wait()
        return _turn("once")

    path = str(tmp_path / "memo.db")
    provider = ReplayProvider([blocking])
    agent = define_agent(id="step", model=provider)

    async def run() -> dict:
        return await durable_flow(
            lambda ctx: ctx.run("k", agent, "same"), provider=provider,
            group_id="flow", store=SqliteAgentStore.open(path),
        )

    owner = asyncio.create_task(run())
    try:
        await asyncio.wait_for(started.wait(), 2)
        with pytest.raises(RuntimeError, match="step_in_progress"):
            await asyncio.wait_for(run(), 2)
    finally:
        release.set()
    first = await owner
    replay = await run()
    assert first["output"] == "once" and not first["memo_hit"]
    assert replay == {**first, "memo_hit": True}
    assert len(provider.recorded_requests) == 1
    group = await SqliteAgentStore.open(path).get_run_group("default", "flow")
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 3)


async def test_step_memo_separates_agent_directives_taint_and_turn_budget() -> None:
    store = SqliteAgentStore.open_in_memory()
    provider = ReplayProvider([_turn(str(index)) for index in range(5)])

    async def run(agent_id: str, directive: str, tainted: bool, turns: int) -> dict:
        agent = define_agent(id=agent_id, model=provider, directives=[directive], max_turns=turns)
        return await durable_flow(
            lambda ctx: ctx.run("k", agent, "same", tainted=tainted),
            store=store, provider=provider, group_id="flow",
        )

    for index, args in enumerate([
        ("a", "summarize", False, 4), ("a", "review", False, 4),
        ("a", "review", True, 4), ("b", "review", True, 4), ("b", "review", True, 5),
    ]):
        first = await run(*args)
        assert first["output"] == str(index) and not first["memo_hit"]
        assert await run(*args) == {**first, "memo_hit": True}
    assert len(provider.recorded_requests) == 5


@pytest.mark.parametrize("dispatch_tool", [True, False])
async def test_cancel_during_provider_fences_next_tool_and_terminal_output(dispatch_tool: bool) -> None:
    store = SqliteAgentStore.open_in_memory()
    writes = []

    @tool("change", "Apply change", side_effect="write_reversible")
    def change(_args: dict) -> str:
        writes.append("changed")
        return "ok"

    async def cancel(_req: dict) -> dict:
        await store.cancel_run_group("default", "flow", "stop", 1_001)
        if dispatch_tool:
            return {**_turn(""), "tool_calls": [{"id": "c", "name": "change", "arguments": {}}]}
        return _turn("late answer")

    provider = ReplayProvider([cancel, _turn("unexpected")])
    with pytest.raises(RuntimeError, match="cancelled"):
        await durable_flow(
            lambda ctx: ctx.agent("k", "do it", tools=[change]),
            store=store, group_id="flow", provider=provider, now_fn=lambda: 1_000,
        )
    assert not writes
    assert len(provider.recorded_requests) == 1
    group = await store.get_run_group("default", "flow")
    assert (group["status"], group["runs_active"], group["tokens_used"]) == ("cancelled", 0, 3)


async def test_sibling_taint_is_observed_before_dispatching_a_sensitive_tool() -> None:
    store = SqliteAgentStore.open_in_memory()

    @tool("read", "Read a secret", sensitive=True)
    def read(_args: dict) -> str:
        pytest.fail("new group taint must require human approval")

    async def taint_group(_req: dict) -> dict:
        await durable_flow(
            lambda ctx: ctx.agent("sibling", "external input", tainted=True),
            store=store, group_id="flow", provider=ReplayProvider([_turn("done")]),
        )
        return {**_turn(""), "tool_calls": [{"id": "c", "name": "read", "arguments": {}}]}

    with pytest.raises(FlowSuspendedError) as suspended:
        await durable_flow(
            lambda ctx: ctx.agent("k", "read", tools=[read]), store=store,
            group_id="flow", provider=ReplayProvider([taint_group]),
        )
    assert suspended.value.suspension_kind["kind"] == "approval"
    loaded = await store.load_suspension("default", suspended.value.suspension_id)
    assert loaded["tainted"]
