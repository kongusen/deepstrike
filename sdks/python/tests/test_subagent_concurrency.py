"""Concurrent delegation. Events choose the interleaving, never wall-clock sleeps."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    define_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import SubagentCoordinator


def _answer(text: str, tokens: int = 2) -> dict:
    return {"content": text, "tool_calls": [], "usage": {"input_tokens": tokens - 1, "output_tokens": 1}}


def _call(cid: str, agent: str, *, background: bool = False) -> dict:
    return {
        "id": cid, "name": "spawn_agent",
        "arguments": {"agent_id": agent, "prompt": cid, "run_in_background": background},
    }


def _coordinator(model: ReplayProvider, store: SqliteAgentStore | None, **options: Any) -> SubagentCoordinator:
    return SubagentCoordinator(
        parent_run_id="p", parent_agent_id="lead", store=store,
        agents=[define_agent(id="worker", model=model, subagent_policy={"allow_memory_writes": True})],
        delegation=options,
    )


async def _background(coord: SubagentCoordinator, cid: str, **options: Any) -> str:
    reply = await coord.spawn(
        agent_id="worker", prompt=cid, parent_call_id=cid, run_in_background=True, **options,
    )
    assert reply["status"] == "running", reply
    return reply["child_run_id"]


@pytest.mark.parametrize("storage", ["local", "ephemeral", "durable"])
async def test_queued_child_freezes_inputs_and_still_observes_new_taint(storage: str) -> None:
    store = SqliteAgentStore.open_in_memory() if storage != "local" else None
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold(_request: dict) -> dict:
        entered.set()
        await release.wait()
        return _answer("released")

    model = ReplayProvider([hold, _answer("prefix"), _answer("summary")])
    coord = _coordinator(model, store, durable_child_runs=storage == "durable", max_concurrent=1)
    first = await _background(coord, "first")
    try:
        await asyncio.wait_for(entered.wait(), 3)
        parent = {"turn": 8, "state_turn": "SUMMARY_8", "turns": [{"role": "user", "content": "PREFIX_8"}]}
        coord.record_parent_request(parent)
        parent["turns"][0]["content"] = "mutated by provider"
        refs = ["blob:original"]
        prefix = await _background(coord, "prefix", context_mode="fork_prefix", artifact_refs=refs)
        summary = await _background(coord, "summary", context_mode="inherit_summary")
        refs[0] = "blob:changed"
        coord.record_parent_request({
            "turn": 9, "state_turn": "SUMMARY_9", "turns": [{"role": "user", "content": "PREFIX_9"}],
        })
        coord.mark_tainted()
    finally:
        release.set()
    ids = [first, prefix, summary]
    results = (await asyncio.wait_for(coord.wait_children(ids), 3))["results"]
    assert all(result["status"] == "completed" for result in results.values()), results
    _, fork, inherited = model.recorded_requests
    assert [m["content"] for m in fork["turns"]] == ["PREFIX_8"]
    assert "blob:original" in fork["system_knowledge"] and "blob:changed" not in fork["system_knowledge"]
    assert "SUMMARY_8" in inherited["system_knowledge"] and "SUMMARY_9" not in inherited["system_knowledge"]
    for rid, req in [(prefix, fork), (summary, inherited)]:
        assert coord.get_child(rid).request["parent_turn"] == 8
        assert coord.get_child(rid).tainted
        assert all(t["name"] != "propose_memory" for t in req["tools"])


@pytest.mark.parametrize("persistent", [False, True])
@pytest.mark.parametrize("first", ["z", "a"])
async def test_kernel_batch_grants_are_stable_even_if_the_later_call_overruns_first(
    persistent: bool, first: str,
) -> None:
    store = SqliteAgentStore.open_in_memory() if persistent else None
    entered = {key: asyncio.Event() for key in ["z", "a"]}
    release = {key: asyncio.Event() for key in entered}
    reported = {key: asyncio.Event() for key in entered}

    def child(key: str):
        async def model(_request: dict) -> dict:
            entered[key].set()
            await release[key].wait()
            return _answer("answer " + key, 5)

        return define_agent(
            id=key, model=ReplayProvider([model]),
            on_event=lambda ev: reported[key].set() if ev["type"] == "run_finished" else None,
        )

    @tool("read", "Unrelated read")
    async def read(_args: dict) -> str:
        return "ok"

    parent = ReplayProvider([{
        "content": "", "tool_calls": [
            _call("cz", "z"), {"id": "extra", "name": "read", "arguments": {}}, _call("ca", "a"),
        ],
    }, _answer("done")])
    agent = define_agent(
        id="lead", model=parent, tools=[read], subagents=[child(key) for key in entered],
        delegation={"max_concurrent": 2, "max_total_tokens": 9},
    )
    work = asyncio.create_task(run_agent(agent, "delegate", store=store, run_id="r"))
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in entered.values())), 3)
        if store:
            group = await store.get_run_group("default", "grp:r")
            assert group["tokens_reserved"] == 9
            runs = await store.list_child_runs({
                "tenant_id": "default", "group_id": "grp:r", "parent_run_id": "r",
            })
            assert {r["agent_id"]: r["token_grant"] for r in runs} == {"z": 5, "a": 4}
        release[first].set()
        await asyncio.wait_for(reported[first].wait(), 3)
    finally:
        for event in release.values():
            event.set()
        outcome = await asyncio.wait_for(work, 3)
    assert outcome["status"] == "completed"
    turns = [turn for turn in parent.recorded_requests[1]["turns"] if turn["role"] == "tool"]
    assert [turn["call_id"] for turn in turns] == ["cz", "extra", "ca"]
    before, after = (json.loads(turns[index]["content"]) for index in (0, 2))
    assert before["status"] == "completed" and before["output"] == "answer z"
    assert after["status"] == "failed" and after["error"] == "max_total_tokens_exceeded"
    assert not after.get("output")
    if store:
        group = await store.get_run_group("default", "grp:r")
        assert (group["tokens_used"], group.get("tokens_reserved", 0), group["runs_active"]) == (10, 0, 0)


@pytest.mark.parametrize("first", ["z", "a"])
async def test_notices_wait_for_a_whole_batch_and_respect_request_order(first: str) -> None:
    gates = {name: asyncio.Event() for name in ["z", "a"]}

    async def produce(request: dict) -> dict:
        key = "a" if "task-A" in request["state_turn"] else "z"
        await gates[key].wait()
        return _answer(f"finished-{key}")

    coord = _coordinator(ReplayProvider([produce, produce, _answer("later")]), None)
    coord.record_parent_request({"turn": 1})
    await coord.prepare_batch([{"name": "spawn_agent", "id": cid} for cid in ["task-Z", "task-A"]])
    ids = {name: await _background(coord, "task-" + name.upper()) for name in gates}
    later = await _background(coord, "later")
    try:
        gates[first].set()
        await asyncio.wait_for(coord.wait_children([later, ids[first]]), 3)
        assert coord.drain_notices() == []
        slow = ids["a" if first == "z" else "z"]
        order = [slow, later, ids[first], later]
        pending = (await coord.wait_children(order, timeout_s=0))["results"]
        assert list(pending) == order[:3]
        assert pending[slow]["status"] == "running"
    finally:
        for event in gates.values():
            event.set()
    await asyncio.wait_for(coord.wait_children([*ids.values(), later]), 3)
    assert coord.poll_notices() == []
    coord.record_parent_request({"turn": 2})
    notices = coord.poll_notices()
    assert len(notices) == 3
    assert all(expected in item["text"] for expected, item in zip(["finished-z", "finished-a", "later"], notices))
    assert coord.drain_notices() == []
    assert coord.delegation_cursor() == 2


async def test_ephemeral_call_id_reuse_does_not_replace_a_pending_notice() -> None:
    coord = _coordinator(ReplayProvider([_answer("first"), _answer("second")]), None)
    for _ in range(2):
        await coord.prepare_batch([{"id": "repeated", "name": "spawn_agent"}])
        rid = await _background(coord, "repeated")
        await coord.wait_children([rid])
    notices = coord.drain_notices()
    assert len(notices) == 2 and "first" in notices[0]["text"] and "second" in notices[1]["text"]
    assert coord.delegation_cursor() == 2


async def test_partial_batch_recovery_preserves_the_original_share_and_notice_cursor() -> None:
    store = SqliteAgentStore.open_in_memory()
    config = {"durable_child_runs": True, "max_total_tokens": 9}
    calls = [{"id": cid, "name": "spawn_agent"} for cid in ("left", "right")]
    first = _coordinator(ReplayProvider([_answer("one", 2)]), store, **config)
    await first.prepare_batch(calls)
    rid = await _background(first, "left")
    await first.wait_children([rid])
    assert first.get_child(rid).token_grant == 5
    # The worker died after a first child spent two of its five tokens.
    second = _coordinator(ReplayProvider([_answer("two", 4)]), store, **config)
    saved = {"config": {"host_metadata": {"delegation_cursor": 0}}}
    await second.restore_children(saved)
    await second.prepare_batch(calls)
    other = await _background(second, "right")
    await second.wait_children([other])
    assert second.get_child(other).token_grant == 4
    assert second.poll_notices() == []
    second.record_parent_request({"turn": 2})
    notices = second.poll_notices()
    assert len(notices) == 2 and "one" in notices[0]["text"] and "two" in notices[1]["text"]
    await second.restore_children(saved)
    assert second.delegation_cursor() == 1
    saved["config"]["host_metadata"]["delegation_cursor"] = second.delegation_cursor()
    third = _coordinator(ReplayProvider([]), store, **config)
    await third.restore_children(saved)
    assert third.drain_notices() == []
    group = await store.get_run_group("default", "grp:p")
    assert (group["tokens_used"], group.get("tokens_reserved", 0), group["runs_started"]) == (6, 0, 2)


@pytest.mark.parametrize("storage", ["local", "ephemeral", "durable"])
async def test_standalone_concurrent_grants_are_atomic_and_rejection_is_consistent(storage: str) -> None:
    store = SqliteAgentStore.open_in_memory() if storage != "local" else None
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold(_request: dict) -> dict:
        entered.set()
        await release.wait()
        return _answer("admitted", 2)

    model = ReplayProvider([hold, _answer("remainder", 3)])
    coord = _coordinator(
        model, store, durable_child_runs=storage == "durable", max_total_tokens=5, max_tokens_per_child=5,
    )
    # Independent calls may both plan against five free tokens. The admission
    # must reserve those tokens once, even if neither call has spent any yet.
    tasks = {
        asyncio.create_task(coord.spawn(agent_id="worker", prompt=cid, parent_call_id=cid))
        for cid in ["first", "second"]
    }
    try:
        await asyncio.wait_for(entered.wait(), 3)
        done, waiting = await asyncio.wait(tasks, timeout=3, return_when=asyncio.FIRST_COMPLETED)
        assert len(done) == len(waiting) == 1
        rejected = done.pop().result()
        assert rejected == {
            "status": "error", "error": "max_total_tokens_exceeded",
            "agent_id": "worker", "child_run_id": rejected["child_run_id"],
        }
        assert len(model.recorded_requests) == 1
        if store:
            group = await store.get_run_group("default", coord.group_id)
            assert (group["tokens_reserved"], group["runs_active"]) == (5, 1)
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), 3)
    result = await coord.spawn(agent_id="worker", prompt="rest", parent_call_id="last")
    assert result["output"] == "remainder"
    assert coord.get_child(result["child_run_id"]).token_grant == 3


@pytest.mark.parametrize("persistent", [False, True])
async def test_approval_reserves_until_cancellation_then_releases_the_unspent_balance(persistent: bool) -> None:
    store = SqliteAgentStore.open_in_memory() if persistent else None

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict) -> str:
        raise AssertionError("the approval was cancelled")

    model = ReplayProvider([
        {**_answer("", 2), "tool_calls": [{"name": "publish", "id": "send", "arguments": {}}]},
        _answer("sibling", 3), _answer("last", 5),
    ])
    child = define_agent(id="worker", model=model, tools=[publish], governance={"default_action": "defer"})

    def coordinator():
        return SubagentCoordinator(
            agents=[child], parent_run_id="p", parent_agent_id="lead", store=store,
            delegation={"max_total_tokens": 10, "max_tokens_per_child": 6, "durable_child_runs": True},
        )

    coord = coordinator()
    rid = await _background(coord, "a")
    parked = (await coord.wait_children([rid]))["results"][rid]
    assert parked["status"] == "suspended" and coord.get_child(rid).token_grant == 6
    if store:
        coord = coordinator()
        await coord.restore_children({"config": {"host_metadata": {"delegation_cursor": 0}}})
        assert coord.get_child(rid).token_grant == 6
        assert (await store.get_run_group("default", coord.group_id))["tokens_reserved"] == 6
    notices = coord.drain_notices()
    assert len(notices) == 1 and "suspension_id=" + parked["suspension_id"] in notices[0]["text"]
    second = await coord.spawn(agent_id="worker", prompt="follow", parent_call_id="b")
    assert second["output"] == "sibling" and coord.get_child(second["child_run_id"]).token_grant == 4
    assert coord.cancel_child(rid)["cancelled"]
    await asyncio.wait_for(coord.wait_children([rid]), 3)
    last = await coord.send_to_child(child_run_id=second["child_run_id"], parent_call_id="c", message="more")
    assert last["output"] == "last" and coord.get_child(last["child_run_id"]).token_grant == 5
    exhausted = await coord.spawn(agent_id="worker", prompt="denied", parent_call_id="d")
    assert exhausted["status"] == "error" and exhausted["error"] == "max_total_tokens_exceeded"
    assert len(model.recorded_requests) == 3
    if store:
        group = await store.get_run_group("default", coord.group_id)
        assert (group["tokens_used"], group.get("tokens_reserved", 0), group["runs_active"]) == (10, 0, 0)


async def test_storeless_descendants_share_the_same_token_pool() -> None:
    leaf = ReplayProvider([_answer("too much", 3)])
    middle = ReplayProvider([{
        **_answer("", 1), "tool_calls": [_call("nested", "leaf")],
    }, _answer("done", 1)])
    coord = SubagentCoordinator(
        agents=[define_agent(id="middle", model=middle, subagents=[define_agent(id="leaf", model=leaf)])],
        parent_run_id="p", parent_agent_id="lead",
        delegation={"max_total_tokens": 5, "max_tokens_per_child": 3},
    )
    result = await coord.spawn(agent_id="middle", parent_call_id="s", prompt="start")
    assert result["output"] == "done"
    # The intermediate run owns three tokens. The leaf receives two, overruns
    # by one and cannot consume another branch's right to publish its answer.
    tool_result = next(m for m in middle.recorded_requests[1]["turns"] if m["role"] == "tool")
    assert json.loads(tool_result["content"])["error"] == "max_total_tokens_exceeded"
    assert (await coord.spawn(agent_id="middle", parent_call_id="again", prompt="again"))["error"] == "max_total_tokens_exceeded"
    assert len(middle.recorded_requests) == 2 and len(leaf.recorded_requests) == 1


async def test_parent_snapshot_carries_only_delivered_background_batches() -> None:
    store = SqliteAgentStore.open_in_memory()
    model = ReplayProvider([_answer("notice")])

    @tool("sign", "Sign")
    async def sign(_args: dict) -> str:
        return "signed"

    def wait(request: dict) -> dict:
        assert "SUBAGENT_EVENT" not in request["state_turn"]
        rid = json.loads(next(m["content"] for m in request["turns"] if m["role"] == "tool"))["child_run_id"]
        return {
            "content": "", "tool_calls": [
                {"id": "wait", "name": "wait_agents", "arguments": {"run_ids": ["9", rid, "2", rid]}},
            ],
        }

    def defer(request: dict) -> dict:
        assert request["state_turn"].count("SUBAGENT_EVENT") == 1
        messages = [m["content"] for m in request["turns"] if m["role"] == "tool"]
        rid = json.loads(messages[0])["child_run_id"]
        assert list(json.loads(messages[1])["results"]) == ["9", rid, "2"]
        return {"content": "", "tool_calls": [{"id": "sign", "name": "sign", "arguments": {}}]}

    parent = define_agent(
        id="lead", model=ReplayProvider([{"content": "", "tool_calls": [_call("c", "worker", background=True)]}, wait, defer]),
        subagents=[define_agent(id="worker", model=model)], tools=[sign],
        governance={"rules": [{"tool_pattern": "sign", "action": "defer"}]},
    )
    result = await run_agent(parent, "start", run_id="p", store=store)
    assert result["status"] == "suspended"
    cursor = result["snapshot"]["config"]["host_metadata"]["delegation_cursor"]
    saved = await store.load_suspension("default", result["suspension_id"])
    assert cursor == 1 == saved["snapshot"]["config"]["host_metadata"]["delegation_cursor"]
