"""Execution permits are shared across a delegation tree and distinct from live admissions."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from deepstrike import ReplayProvider, SqliteAgentStore, define_agent, tool
from deepstrike.advanced import SubagentCoordinator


def _answer(content: str = "done", *calls: dict) -> dict:
    return {
        "content": content, "tool_calls": list(calls),
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def _call(name: str, cid: str, **arguments: Any) -> dict:
    return {"name": name, "id": cid, "arguments": arguments}


def _guarded(writes: list[str]):
    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        return "receipt"

    return define_agent(
        id="guarded", tools=[publish], governance={"default_action": "defer"},
        model=ReplayProvider([_answer("", _call("publish", "p")), _answer()]),
    )


def _coordinator(agents: list, storage: str, **options: Any):
    store = SqliteAgentStore.open_in_memory() if storage != "local" else None
    coord = SubagentCoordinator(
        parent_run_id="p", parent_agent_id="lead", store=store, agents=agents,
        delegation={"max_concurrent": 1, "durable_child_runs": storage == "durable", **options},
    )
    return coord, store


async def _run(coord: SubagentCoordinator, agent: str, cid: str = "first", background: bool = False) -> dict:
    return await asyncio.wait_for(coord.spawn(
        agent_id=agent, prompt=cid, parent_call_id=cid, run_in_background=background,
    ), 3)


async def _counts(store: SqliteAgentStore) -> tuple[int, int, int]:
    g = await store.get_run_group("default", "grp:p")
    return g["runs_started"], g["runs_active"], g["runs_executing"]


@pytest.mark.parametrize("storage", ["local", "store", "durable"])
@pytest.mark.parametrize("automatic", [False, True])
async def test_approval_releases_execution_but_keeps_live_admission(storage: str, automatic: bool) -> None:
    writes, approvals = [], []
    decision = {"approved": True, "responder": "owner"}
    other = define_agent(id="other", model=ReplayProvider([_answer("reviewed")]))

    async def approve(req: dict) -> dict:
        approvals.append(req["suspension_id"])
        if store:
            assert await _counts(store) == (1, 1, 0)
        assert (await _run(coord, "other", "review"))["output"] == "reviewed"
        if store:
            assert await _counts(store) == (2, 1, 0)
        return decision

    coord, store = _coordinator(
        [_guarded(writes), other], storage, max_unfinished=2,
        on_child_approval=approve if automatic else None,
    )
    result = await _run(coord, "guarded")
    rid = result["child_run_id"]
    if not automatic:
        assert result["status"] == "suspended"
        result = await asyncio.wait_for(coord.resume_child_approval(
            rid, result["suspension_id"], await approve(result),
        ), 3)
    assert result["status"] == "completed" and writes == [rid] and len(approvals) == 1
    if store:
        assert await _counts(store) == (2, 0, 0)
        assert (await store.get_run_group("default", "grp:p"))["tokens_used"] == 6


@pytest.mark.parametrize("storage", ["local", "store", "durable"])
async def test_unfinished_limit_rejects_without_waiting_and_releases_on_cancel(storage: str) -> None:
    writes = []
    model = ReplayProvider([_answer("next")])
    coord, store = _coordinator(
        [_guarded(writes), define_agent(id="other", model=model)], storage,
        max_unfinished=1, max_total_runs=2,
    )
    parked = await _run(coord, "guarded")
    rid = parked["child_run_id"]
    denied = await _run(coord, "other", "blocked")
    assert denied["status"] == "error" and denied["error"] == "max_unfinished_exceeded"
    assert not model.recorded_requests
    if store:
        assert await _counts(store) == (1, 1, 0)
    assert coord.cancel_child(rid)["cancelled"]
    assert (await coord.wait_children([rid]))["results"][rid]["status"] == "cancelled"
    assert (await _run(coord, "other", "allowed"))["output"] == "next"
    assert not writes
    if store:
        assert await _counts(store) == (2, 0, 0)


@pytest.mark.parametrize("storage", ["local", "store", "durable"])
@pytest.mark.parametrize("max_unfinished", [1, 2])
async def test_nested_mixed_batch_yields_only_while_waiting_and_preserves_order(
    storage: str, max_unfinished: int,
) -> None:
    timeline = []

    @tool("inspect", "Inspect")
    async def inspect(_args: dict) -> str:
        timeline.append("ordinary")
        if store:
            assert await _counts(store) == (1, 1, 1)
        return "checked"

    async def leaf(_req: dict) -> dict:
        timeline.append("leaf")
        if store:
            assert await _counts(store) == (2, 2, 1)
        return _answer("leaf result")

    async def finish(_req: dict) -> dict:
        timeline.append("parent")
        if store:
            assert await _counts(store) == (max_unfinished, 1, 1)
        return _answer()

    parent = ReplayProvider([_answer(
        "", _call("spawn_agent", "z", agent_id="leaf", prompt="read"), _call("inspect", "a"),
    ), finish])
    branch = define_agent(
        id="branch", model=parent, tools=[inspect],
        subagents=[define_agent(id="leaf", model=ReplayProvider([leaf]))],
    )
    coord, store = _coordinator([branch], storage, max_unfinished=max_unfinished)
    assert (await _run(coord, "branch"))["status"] == "completed"
    replies = [m for m in parent.recorded_requests[-1]["turns"] if m["role"] == "tool"]
    assert [m["call_id"] for m in replies] == ["z", "a"]
    assert replies[1]["content"] == "checked"
    receipt = json.loads(replies[0]["content"])
    if max_unfinished == 1:
        assert receipt["error"] == "max_unfinished_exceeded"
        assert timeline == ["ordinary", "parent"]
    else:
        assert receipt["output"] == "leaf result"
        assert timeline == ["ordinary", "leaf", "parent"]
    if store:
        assert await _counts(store) == (max_unfinished, 0, 0)


@pytest.mark.parametrize("storage", ["store", "durable"])
@pytest.mark.parametrize("cancel", [False, True])
async def test_cross_coordinator_resume_cannot_consume_approval_until_permit_is_free(
    storage: str, cancel: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    writes = []
    coord, store = _coordinator([_guarded(writes)], storage)
    assert store is not None
    parked = await _run(coord, "guarded")
    rid, sid = parked["child_run_id"], parked["suspension_id"]
    entered, release, busy = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def hold(_req: dict) -> dict:
        entered.set()
        await release.wait()
        return _answer()

    # Independent local permit pools must obey the same transactional group limit.
    other = SubagentCoordinator(
        parent_run_id="sibling", parent_agent_id="lead", group_id=coord.group_id,
        agents=[define_agent(id="other", model=ReplayProvider([hold]))], store=store,
        delegation={"max_concurrent": 1, "durable_child_runs": storage == "durable"},
    )
    sibling = await _run(other, "other", background=True)
    await asyncio.wait_for(entered.wait(), 3)
    authority = store.child_run_authority

    async def observe(cmd: dict) -> dict:
        result = await authority(cmd)
        if cmd.get("claim") and result["status"] == "busy":
            busy.set()
        return result

    monkeypatch.setattr(store, "child_run_authority", observe)
    pending = asyncio.create_task(coord.resume_child_approval(rid, sid, {"approved": True, "responder": "ops"}))
    try:
        await asyncio.wait_for(busy.wait(), 3)
        assert not writes and not pending.done()
        assert (await store.load_suspension("default", sid))["run_id"] == rid
        assert await _counts(store) == (2, 2, 1)
        if cancel:
            assert coord.cancel_child(rid)["cancelled"]
            assert (await asyncio.wait_for(pending, 3))["status"] == "cancelled"
            assert not writes and await _counts(store) == (2, 1, 1)
    finally:
        release.set()
        await asyncio.wait_for(other.wait_children([sibling["child_run_id"]]), 3)
    if not cancel:
        assert (await asyncio.wait_for(pending, 3))["status"] == "completed"
        assert writes == [rid]
    assert await _counts(store) == (2, 0, 0)


@pytest.mark.parametrize("storage", ["local", "store", "durable"])
async def test_cancel_queued_approval_never_needs_an_execution_permit(storage: str) -> None:
    writes = []
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold(_req: dict) -> dict:
        entered.set()
        await release.wait()
        return _answer()

    other = define_agent(id="other", model=ReplayProvider([hold, _answer("after")]))
    coord, store = _coordinator([_guarded(writes), other], storage, max_unfinished=2)
    parked = await _run(coord, "guarded")
    rid = parked["child_run_id"]
    sibling = await _run(coord, "other", "sibling", background=True)
    await asyncio.wait_for(entered.wait(), 3)
    pending = asyncio.create_task(coord.resume_child_approval(
        rid, parked["suspension_id"], {"approved": True, "responder": "ops"},
    ))

    async def queued() -> None:
        while not coord.get_child(rid).waiting_for_slot:
            await asyncio.sleep(0)

    try:
        await asyncio.wait_for(queued(), 3)
        assert coord.cancel_child(rid)["cancelled"]
        assert (await asyncio.wait_for(pending, 3))["status"] == "cancelled"
        assert not writes
        if store:
            assert await _counts(store) == (2, 1, 1)
    finally:
        release.set()
        await coord.wait_children([sibling["child_run_id"]])
    assert (await _run(coord, "other", "after"))["output"] == "after"


@pytest.mark.parametrize("storage", ["local", "store", "durable"])
@pytest.mark.parametrize("follow_up", [False, True])
async def test_nested_background_wait_or_follow_up_lends_the_only_permit(storage: str, follow_up: bool) -> None:
    leaf = ReplayProvider([_answer("first"), _answer("second")])
    ids = []

    def poll(req: dict) -> dict:
        ids.append(json.loads(req["turns"][-1]["content"])["child_run_id"])
        return _answer("", _call("wait_agents", "poll", run_ids=ids, timeout_ms=0))

    def wait(req: dict) -> dict:
        assert json.loads(req["turns"][-1]["content"])["results"][ids[0]]["status"] == "running"
        assert not leaf.recorded_requests
        if follow_up:
            return _answer("", _call("send_to_agent", "follow", child_run_id=ids[0], message="again"))
        return _answer("", _call("wait_agents", "wait", run_ids=ids))

    parent = ReplayProvider([
        _answer("", _call("spawn_agent", "s", agent_id="leaf", prompt="read", run_in_background=True)),
        poll, wait, _answer(),
    ])
    branch = define_agent(id="branch", model=parent, subagents=[define_agent(id="leaf", model=leaf)])
    coord, store = _coordinator([branch], storage)
    assert (await _run(coord, "branch"))["status"] == "completed"
    result = json.loads(parent.recorded_requests[-1]["turns"][-1]["content"])
    if follow_up:
        assert result["output"] == "second"
    else:
        assert result["results"][ids[0]]["output"] == "first"
    if store:
        assert await _counts(store) == (3 if follow_up else 2, 0, 0)
