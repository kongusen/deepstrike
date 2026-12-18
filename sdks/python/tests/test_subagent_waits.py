"""Leased parent waits across Worker restarts, replay and competing deliveries."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    create_runtime,
    define_agent,
    tool,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    host_plan_approval,
    host_plan_subagent,
)


def _turn(*calls: tuple[str, str, dict], text: str = "") -> dict:
    return {
        "content": text, "usage": {"input_tokens": 2, "output_tokens": 1},
        "tool_calls": [{"name": name, "id": cid, "arguments": args} for name, cid, args in calls],
    }


def _result(request: dict, call_id: str) -> dict:
    return json.loads(next(t["content"] for t in request["turns"]
                           if t["role"] == "tool" and t["call_id"] == call_id))


async def _push(store: SqliteAgentStore, now: int) -> None:
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Review", "group_id": "review-group"},
        "available_at_ms": now, "now_ms": now,
    })


def _worker(store: SqliteAgentStore, parent: ReplayProvider, child: ReplayProvider, now: int,
            *, policy: dict | None = None, **opts: Any) -> AlwaysOnWorker:
    return AlwaysOnWorker(
        store=store, agent_id="lead", provider=parent, now_fn=lambda: now,
        subagents=[define_agent(id="worker", model=child)],
        delegation={"durable_child_waits": True, **(policy or {})}, **opts,
    )


async def test_wait_dispatch_and_ready_use_separate_leases_and_no_external_hook(tmp_path: Path) -> None:
    path = str(tmp_path / "wait.db")
    store = SqliteAgentStore.open(path)
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="one"), _turn(text="two")])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s1", {"agent_id": "worker", "prompt": "first"}),
              ("spawn_agent", "s2", {"agent_id": "worker", "prompt": "second"})),
        _turn(text="done"),
    ])
    hooks = []
    first = (await _worker(store, parent, child, 1_000, on_child_runs_suspended=hooks.append).tick_once())["outcome"]
    assert first["status"] == "suspended"
    assert first["suspension_kind"]["kind"] == "child_runs"
    assert not hooks and not child.recorded_requests
    assert len(parent.recorded_requests) == 1
    opts = {"should_wake": lambda _: pytest.fail("internal event reached should_wake")}
    cold = SqliteAgentStore.open(path)
    dispatched = await _worker(cold, parent, child, 1_001, **opts).tick_once()
    assert dispatched["woke"] and dispatched["outcome"] is None
    assert len(child.recorded_requests) == 2 and len(parent.recorded_requests) == 1
    loaded = await cold.load_suspension("default", first["suspension_id"])
    assert set(loaded["snapshot"]["config"]["host_metadata"]["delegation_receipt_v1"]["outputs"]) == {"s1", "s2"}
    final = (await _worker(SqliteAgentStore.open(path), parent, child, 1_002, **opts).tick_once())["outcome"]
    assert final["status"] == "completed" and final["run_id"] == first["run_id"]
    req = parent.recorded_requests[-1]
    assert [t["call_id"] for t in req["turns"] if t["role"] == "tool"] == ["s1", "s2"]
    assert {_result(req, i)["output"] for i in ("s1", "s2")} == {"one", "two"}
    group = await store.get_run_group("default", "review-group")
    assert (group["runs_started"], group["runs_active"]) == (2, 0)
    assert not (await _worker(store, parent, child, 1_003).tick_once())["woke"]


async def test_dispatch_crash_before_receipt_reuses_child_and_skips_duplicate_wakeups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = str(tmp_path / "dispatch.db")
    store = SqliteAgentStore.open(path)
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="once")])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "do it"})), _turn(text="done"),
    ])
    first = (await _worker(store, parent, child, 1_000).tick_once())["outcome"]

    async def fail_commit(cmd: dict) -> None:
        assert cmd["follow_up_inbox_events"][0]["kind"] == "subagent_ready"
        raise RuntimeError("receipt write interrupted")

    monkeypatch.setattr(store, "commit_suspension", fail_commit)
    with pytest.raises(RuntimeError, match="receipt write interrupted"):
        await _worker(store, parent, child, 1_001).tick_once()
    cold = SqliteAgentStore.open(path)
    assert (await _worker(cold, parent, child, 100_000).tick_once())["outcome"] is None
    assert (await _worker(cold, parent, child, 100_001).tick_once())["outcome"]["status"] == "completed"
    for kind in ("subagent_dispatch", "subagent_ready"):
        await cold.push_inbox({
            "tenant_id": "default", "agent_id": "lead", "source": "agent", "kind": kind,
            "payload_json": {"run_id": first["run_id"], "suspension_id": first["suspension_id"]},
            "available_at_ms": 100_002, "now_ms": 100_002,
        })
        stale = await _worker(cold, parent, child, 100_002).tick_once()
        assert stale["woke"] and stale["outcome"] is None
    assert len(child.recorded_requests) == 1 and len(parent.recorded_requests) == 2
    assert _result(parent.recorded_requests[-1], "s")["output"] == "once"


async def test_wait_restarts_admitted_and_queued_background_calls_at_one_permit(tmp_path: Path) -> None:
    path = str(tmp_path / "queued.db")
    store = SqliteAgentStore.open(path)
    await _push(store, 1_000)
    started = asyncio.Event()
    ids = []

    async def blocked(_req: dict) -> dict:
        started.set()
        await asyncio.Event().wait()

    async def wait(req: dict) -> dict:
        await asyncio.wait_for(started.wait(), 2)
        ids.extend(_result(req, i)["child_run_id"] for i in ("s1", "s2"))
        return _turn(("wait_agents", "w", {"run_ids": list(reversed(ids))}))

    child = ReplayProvider([blocked, _turn(text="first"), _turn(text="second")])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s1", {"agent_id": "worker", "prompt": "one", "run_in_background": True}),
              ("spawn_agent", "s2", {"agent_id": "worker", "prompt": "two", "run_in_background": True})),
        wait, _turn(text="done"),
    ])
    policy = {"max_concurrent": 1, "max_total_runs": 2}
    first = (await _worker(store, parent, child, 1_000, policy=policy).tick_once())["outcome"]
    assert first["status"] == "suspended"
    pending = first["snapshot"]["config"]["host_metadata"]["delegation_pending"]
    assert [entry["run_id"] for entry in pending] == ids
    rows = await store.list_child_runs({
        "tenant_id": "default", "group_id": "review-group", "parent_run_id": first["run_id"],
    })
    assert [(row["run_id"], row["status"]) for row in rows] == [(ids[0], "running")]
    cold = SqliteAgentStore.open(path)
    for now, changed, reason in [
        (1_001, {"allow_background": False}, "background subagents are disabled"),
        (11_001, {"max_total_runs": 1}, "max_total_runs"),
        (21_001, {"max_depth": 0}, "max_spawn_depth"),
    ]:
        with pytest.raises(RuntimeError, match=reason):
            await _worker(cold, parent, child, now, policy={**policy, **changed}).tick_once()
        assert len(child.recorded_requests) == 1
    dispatch = _worker(cold, parent, child, 31_001, policy=policy)
    assert (await asyncio.wait_for(dispatch.tick_once(), 3))["outcome"] is None
    final = (await _worker(cold, parent, child, 31_002, policy=policy).tick_once())["outcome"]
    assert final["status"] == "completed"
    results = _result(parent.recorded_requests[-1], "w")["results"]
    assert list(results) == list(reversed(ids))
    assert [results[rid]["output"] for rid in ids] == ["first", "second"]
    group = await cold.get_run_group("default", "review-group")
    assert (group["runs_started"], group["runs_active"]) == (2, 0)


async def test_ready_retry_recovers_checkpoint_without_reapplying_consumed_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = str(tmp_path / "ready.db")
    store = SqliteAgentStore.open(path)
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="first answer"), _turn(text="next answer")])

    def follow(req: dict) -> dict:
        initial = _result(req, "s")
        return _turn(("send_to_agent", "f", {"child_run_id": initial["child_run_id"], "message": "continue"}))

    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "go"})), follow, _turn(text="done"),
    ])
    first = (await _worker(store, parent, child, 1_000).tick_once())["outcome"]
    await _worker(store, parent, child, 1_001).tick_once()
    save = store.save_run_checkpoint

    async def interrupt(cmd: dict) -> None:
        await save(cmd)
        raise RuntimeError("checkpoint acknowledgement lost")

    monkeypatch.setattr(store, "save_run_checkpoint", interrupt)
    with pytest.raises(RuntimeError, match="acknowledgement lost"):
        await _worker(store, parent, child, 1_002).tick_once()
    assert await store.load_suspension("default", first["suspension_id"]) is None
    assert await store.load_run_checkpoint("default", first["run_id"]) is not None

    cold = SqliteAgentStore.open(path)
    retry = (await _worker(cold, parent, child, 100_000).tick_once())["outcome"]
    assert retry["status"] == "suspended" and retry["suspension_id"] != first["suspension_id"]
    assert len(parent.recorded_requests) == 2
    await _worker(cold, parent, child, 100_001).tick_once()
    final = (await _worker(cold, parent, child, 100_002).tick_once())["outcome"]
    assert final["run_id"] == first["run_id"] and final["status"] == "completed"
    assert _result(parent.recorded_requests[-1], "f")["output"] == "next answer"
    assert len(parent.recorded_requests) == 3 and len(child.recorded_requests) == 2


async def test_stale_worker_cannot_publish_a_second_receipt_after_takeover(tmp_path: Path) -> None:
    path = str(tmp_path / "takeover.db")
    store = SqliteAgentStore.open(path)
    await _push(store, 1_000)
    started = asyncio.Event()
    release = asyncio.Event()

    async def slow(_req: dict) -> dict:
        started.set()
        await release.wait()
        return _turn(text="stale")

    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "do it"})), _turn(text="done"),
    ])
    child = ReplayProvider([slow, _turn(text="owned")])
    first = (await _worker(store, parent, child, 1_000).tick_once())["outcome"]
    old = _worker(store, parent, child, 1_001, lease_ms=1_000, lease_renew_interval_s=60)
    pending = asyncio.create_task(old.tick_once())
    try:
        await asyncio.wait_for(started.wait(), 2)
        cold = SqliteAgentStore.open(path)
        dispatch = await asyncio.wait_for(_worker(cold, parent, child, 2_100).tick_once(), 3)
        assert dispatch["woke"] and dispatch["outcome"] is None
    finally:
        release.set()
    with pytest.raises(RuntimeError, match="lease|fencing|authority"):
        await pending
    group = await store.get_run_group("default", "review-group")
    retry_tokens = child.recorded_requests[0]["estimated_tokens"]
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 3 + retry_tokens)
    final = (await _worker(cold, parent, child, 2_101).tick_once())["outcome"]
    assert final["run_id"] == first["run_id"] and final["status"] == "completed"
    assert _result(parent.recorded_requests[-1], "s")["output"] == "owned"
    assert not (await _worker(cold, parent, child, 2_102).tick_once())["woke"]
    group = await store.get_run_group("default", "review-group")
    assert group["tokens_used"] == 3 + retry_tokens + final["usage"]["total_tokens"]


async def test_changed_contract_or_disabled_waits_do_not_dispatch_the_saved_call() -> None:
    store = SqliteAgentStore.open_in_memory()
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="once")])
    parent = ReplayProvider([_turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "go"}))])
    first = (await _worker(store, parent, child, 1_000).tick_once())["outcome"]

    @tool("extra", "Different tool")
    def extra(_args: dict) -> str:
        pytest.fail("saved delegation must not inherit an additional tool")

    worker = AlwaysOnWorker(
        store=store, agent_id="lead", provider=parent, now_fn=lambda: 1_001,
        subagents=[define_agent(id="worker", model=child, tools=[extra])],
        delegation={"durable_child_waits": True},
    )
    with pytest.raises(RuntimeError, match="child_contract_changed"):
        await worker.tick_once()
    off = _worker(store, parent, child, 100_000, policy={"durable_child_waits": False})
    assert not (await off.tick_once())["woke"]
    assert await store.load_suspension("default", first["suspension_id"]) is not None
    assert not child.recorded_requests


async def test_mounted_dispatch_does_not_hold_the_parent_lease(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    child_started = asyncio.Event()
    release = asyncio.Event()
    independent = asyncio.Event()
    resumed = asyncio.Event()
    errors = []
    complete_run = store.complete_run

    async def observe(cmd: dict) -> None:
        await complete_run(cmd)
        if cmd["output_json"].get("output") == "independent":
            independent.set()
        elif cmd["output_json"].get("output") == "resumed":
            resumed.set()

    monkeypatch.setattr(store, "complete_run", observe)

    async def blocked(_request: dict) -> dict:
        child_started.set()
        await release.wait()
        return _turn(text="answer")

    runtime = create_runtime(
        store=store, max_concurrent_runs=2, poll_interval_s=0.01,
        on_error=lambda err, _info: errors.append(err),
    )
    child = ReplayProvider([blocked])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "long job"})),
        _turn(text="independent"), _turn(text="resumed"),
    ])
    handle = runtime.mount(define_agent(
        id="lead", model=parent, subagents=[define_agent(id="worker", model=child)],
        delegation={"durable_child_waits": True},
    ))
    await handle.push_inbox(source="user", payload={"goal": "start"})
    await runtime.start()
    try:
        await asyncio.wait_for(child_started.wait(), 3)
        await handle.push_inbox(source="user", payload={"goal": "urgent"})
        await asyncio.wait_for(independent.wait(), 3)
        assert len(parent.recorded_requests) == 2
        assert "urgent" in parent.recorded_requests[-1]["state_turn"]
        release.set()
        await asyncio.wait_for(resumed.wait(), 3)
        assert _result(parent.recorded_requests[-1], "s")["output"] == "answer"
        assert len(parent.recorded_requests) == 3 and not errors
    finally:
        release.set()
        runtime.stop()


async def test_dispatch_lane_never_exposes_ordinary_messages_to_the_parent() -> None:
    store = SqliteAgentStore.open_in_memory()
    lane = host_plan_subagent({"op": "wait_lane", "tenant_id": "default", "agent_id": "lead"})
    await store.push_inbox({
        "tenant_id": "default", "agent_id": lane, "source": "user", "kind": "event",
        "payload_json": {"goal": "unexpected"}, "available_at_ms": 1_000, "now_ms": 1_000,
    })
    parent = ReplayProvider([])
    worker = _worker(store, parent, ReplayProvider([]), 1_000)
    assert (await worker.tick_once())["outcome"] is None
    assert not parent.recorded_requests


async def test_foreground_delegation_is_deferred_only_after_human_approval() -> None:
    store = SqliteAgentStore.open_in_memory()
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="authorized")])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "go"})), _turn(text="done"),
    ])
    worker = _worker(store, parent, child, 1_000, governance={"default_action": "defer"})
    first = (await worker.tick_once())["outcome"]
    assert first["suspension_kind"]["kind"] == "approval"
    assert not (await worker.tick_once())["woke"] and not child.recorded_requests
    suspension = await store.load_suspension("default", first["suspension_id"])
    await store.push_inbox(host_plan_approval({
        "suspension": suspension, "approved": True, "responder": "owner", "now_ms": 1_000,
    }))
    waiting = (await worker.tick_once())["outcome"]
    assert waiting["suspension_kind"]["kind"] == "child_runs" and not child.recorded_requests
    assert (await worker.tick_once())["outcome"] is None
    assert (await worker.tick_once())["outcome"]["status"] == "completed"
    assert len(child.recorded_requests) == 1


@pytest.mark.parametrize("policy", [{"durable_child_waits": False}, {"durable_child_runs": False}])
async def test_foreground_calls_keep_inline_behavior_without_both_opt_ins(policy: dict) -> None:
    store = SqliteAgentStore.open_in_memory()
    await _push(store, 1_000)
    child = ReplayProvider([_turn(text="inline")])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s", {"agent_id": "worker", "prompt": "go"})), _turn(text="done"),
    ])
    result = (await _worker(store, parent, child, 1_000, policy=policy).tick_once())["outcome"]
    assert result["status"] == "completed"
    assert _result(parent.recorded_requests[-1], "s")["output"] == "inline"


async def test_nonblocking_wait_poll_stays_inline() -> None:
    store = SqliteAgentStore.open_in_memory()
    await _push(store, 1_000)
    child = ReplayProvider([])
    parent = ReplayProvider([
        _turn(("wait_agents", "w", {"run_ids": ["missing"], "timeout_ms": 0})), _turn(text="done"),
    ])
    result = (await _worker(store, parent, child, 1_000).tick_once())["outcome"]
    assert result["status"] == "completed"
    assert _result(parent.recorded_requests[-1], "w")["results"]["missing"]["status"] == "error"


async def test_an_ordinary_approval_does_not_revive_cancelled_queued_work() -> None:
    store = SqliteAgentStore.open_in_memory()
    await _push(store, 1_000)

    @tool("review", "Ask the operator")
    def review(_args: dict) -> str:
        return "reviewed"

    async def blocked(_req: dict) -> dict:
        await asyncio.Event().wait()

    child = ReplayProvider([blocked])
    parent = ReplayProvider([
        _turn(("spawn_agent", "s1", {"agent_id": "worker", "prompt": "one", "run_in_background": True}),
              ("spawn_agent", "s2", {"agent_id": "worker", "prompt": "two", "run_in_background": True})),
        _turn(("review", "r", {})), _turn(text="done"),
    ])
    worker = _worker(
        store, parent, child, 1_000, policy={"max_concurrent": 1}, tools=[review],
        governance={"rules": [{"tool_pattern": "review", "action": "defer"}]},
    )
    result = (await worker.tick_once())["outcome"]
    assert result["suspension_kind"]["kind"] == "approval"
    assert not result["snapshot"]["config"]["host_metadata"].get("delegation_pending")
    suspension = await store.load_suspension("default", result["suspension_id"])
    before = len(child.recorded_requests)
    await store.push_inbox(host_plan_approval({
        "suspension": suspension, "approved": True, "responder": "owner", "now_ms": 1_000,
    }))
    assert (await worker.tick_once())["outcome"]["status"] == "completed"
    assert len(child.recorded_requests) == before
