"""Faults at the boundary between a parent worker and its delegated calls."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    approval_resolution,
    define_agent,
    resume_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    LeaseLostError,
    SubagentCoordinator,
    host_plan_approval,
)


def _call(name: str, cid: str, **arguments: Any) -> dict:
    return {
        "content": "", "tool_calls": [{"id": cid, "name": name, "arguments": arguments}],
        "usage": {"input_tokens": 2, "output_tokens": 1},
    }


def _done(text: str) -> dict:
    return {"content": text, "tool_calls": [], "usage": {"input_tokens": 1, "output_tokens": 1}}


def _result(request: dict, cid: str) -> dict:
    item = next(m for m in request["turns"] if m["role"] == "tool" and m["call_id"] == cid)
    return json.loads(item["content"])


async def _push(store: SqliteAgentStore, now: int) -> None:
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Ship"}, "available_at_ms": now, "now_ms": now,
    })


@pytest.mark.parametrize("persistent", [False, True])
async def test_parent_approval_resumes_with_delegation_tools(persistent: bool) -> None:
    store = SqliteAgentStore.open_in_memory() if persistent else None
    child = ReplayProvider([_done("child answer")])
    parent = ReplayProvider([_call("spawn_agent", "s1", agent_id="worker", prompt="Ship"), _done("ok")])
    agent = define_agent(
        id="lead", subagents=[define_agent(id="worker", model=child)], model=parent,
        governance={"rules": [{"tool_pattern": "spawn_agent", "action": "defer"}]},
    )
    parked = await run_agent(agent, "Go", store=store)
    assert parked["status"] == "suspended"
    assert not child.recorded_requests
    done = await resume_agent(
        agent, store=store, run_id=parked["run_id"], snapshot=parked["snapshot"],
        suspension_id=parked["suspension_id"],
        resolution=approval_resolution(parked["suspension_kind"], approved=True, responder="owner"),
    )
    assert done["status"] == "completed"
    assert len(child.recorded_requests) == 1
    assert _result(parent.recorded_requests[-1], "s1")["output"] == "child answer"


async def test_parent_retry_replays_exact_child_after_completion(tmp_path: Path) -> None:
    path = str(tmp_path / "retry.db")
    now = 1000
    written = []

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        written.append(ctx["run_id"])
        return "receipt"

    def interrupted(req: dict) -> dict:
        assert _result(req, "original")["output"] == "done"
        raise RuntimeError("parent lost connection")

    child = ReplayProvider([_call("publish", "write"), _done("done")])
    agent = define_agent(id="worker", model=child, tools=[publish])

    def worker(db: SqliteAgentStore, wid: str, parent: ReplayProvider) -> AlwaysOnWorker:
        return AlwaysOnWorker(
            agent_id="lead", worker_id=wid, store=db, provider=parent, subagents=[agent],
            delegation={"max_total_runs": 1, "max_total_tokens": 5},
            now_fn=lambda: now,
        )

    store = SqliteAgentStore.open(path)
    await _push(store, now)
    first = ReplayProvider([_call("spawn_agent", "original", agent_id="worker", prompt="Ship"), interrupted])
    with pytest.raises(RuntimeError, match="parent lost connection"):
        await worker(store, "w1", first).tick_once()
    original = _result(first.recorded_requests[-1], "original")
    assert written == [original["child_run_id"]]

    now += 100_000
    # A cold worker must receive the saved tool result on its first model call.
    cold = SqliteAgentStore.open(path)
    parent = ReplayProvider([_done("ok")])
    outcome = (await worker(cold, "w2", parent).tick_once())["outcome"]
    assert outcome["status"] == "completed"
    assert _result(parent.recorded_requests[0], "original") == original
    assert written == [original["child_run_id"]]
    assert len(child.recorded_requests) == 2
    group = await cold.get_run_group("default", "grp:" + outcome["run_id"])
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 5)


def _coordinator(path: Path, agent: Any, *, tainted: bool = False, **delegation: Any) -> SubagentCoordinator:
    return SubagentCoordinator(
        agents=[agent], parent_run_id="p", parent_agent_id="lead", tainted=tainted,
        store=SqliteAgentStore.open(str(path)), delegation={"durable_child_runs": True, **delegation},
    )


async def test_delegation_and_followup_replay_original_history_and_taint(tmp_path: Path) -> None:
    path = tmp_path / "completed.db"
    provider = ReplayProvider([_done("initial report"), _done("follow-up report")])
    agent = define_agent(id="worker", model=provider)
    first = _coordinator(path, agent, tainted=True, max_total_runs=2)
    args = dict(agent_id="worker", prompt="inspect", parent_call_id="s1", context_mode="fork_prefix")
    first.record_parent_request({"turns": [{"role": "user", "content": "prefix"}]})
    original, duplicate = await asyncio.gather(first.spawn(**args), first.spawn(**args))
    assert original == duplicate
    assert original["output"] == "initial report"
    rid = original["child_run_id"]
    second = _coordinator(path, agent, max_total_runs=2)
    await second.restore_children()
    assert (await second.wait_children([rid]))["results"][rid] == original
    assert second.children_tainted([rid])
    assert await second.spawn(**args) == original  # The parent no longer has the fork prefix.
    follow = dict(child_run_id=rid, message="more", parent_call_id="s2")
    reply = await second.send_to_child(**follow)
    assert reply["output"] == "follow-up report"
    history = provider.recorded_requests[-1]["turns"]
    assert [m["content"] for m in history] == ["prefix", "inspect", "initial report"]
    assert second.children_tainted([reply["child_run_id"]])
    third = _coordinator(path, agent, max_total_runs=2)
    assert await third.send_to_child(**follow) == reply
    assert (await third.send_to_child(**{**follow, "message": "changed"}))["error"] == "delegation_conflict"
    assert (await third.spawn(**{**args, "prompt": "changed"}))["error"] == "delegation_conflict"
    assert len(provider.recorded_requests) == 2


@pytest.mark.parametrize("automatic", [False, True])
async def test_restore_parked_approval_checks_contract_and_fences_old_owner(tmp_path: Path, automatic: bool) -> None:
    path = tmp_path / "parked.db"
    writes = []
    decisions = []
    decision = {"approved": True, "responder": "owner"}

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        return "receipt"

    def approve(req: dict) -> dict:
        decisions.append(req["suspension_id"])
        return decision

    provider = ReplayProvider([_call("publish", "write"), _done("published")])
    agent = define_agent(id="worker", model=provider, tools=[publish], governance={"default_action": "defer"})
    first = _coordinator(path, agent, max_total_runs=1)
    original = await first.spawn(agent_id="worker", prompt="inspect", parent_call_id="s1")
    assert original["status"] == "suspended"
    rid, sid = original["child_run_id"], original["suspension_id"]
    changed = define_agent(id="worker", model=provider, tools=[publish], governance={"default_action": "allow"})
    with pytest.raises(RuntimeError, match="child_contract_changed"):
        await _coordinator(path, changed).restore_children()
    second = _coordinator(path, agent, max_total_runs=1, on_child_approval=approve if automatic else None)
    await second.restore_children()
    if not automatic:
        viewed = second.get_child(rid)
        viewed.pending_claim["requests"].clear()
        viewed.request["contract_digest"] = "tampered"
        viewed.snapshot.clear()
        assert (await second.wait_children([rid]))["results"][rid] == original
        with pytest.raises(RuntimeError, match="stale_child_approval"):
            await second.resume_child_approval(rid, "wrong-round", decision)
        assert not writes
        await second.resume_child_approval(rid, sid, decision)
    result = (await second.wait_children([rid]))["results"][rid]
    assert result["output"] == "published"
    assert decisions == ([sid] if automatic else [])
    assert (await first.resume_child_approval(rid, sid, decision))["status"] == "failed"
    assert writes == [rid]
    assert len(provider.recorded_requests) == 2
    group = await SqliteAgentStore.open(str(path)).get_run_group("default", second.group_id)
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 5)


async def test_live_unleased_child_is_busy_even_at_run_limit(tmp_path: Path) -> None:
    path = tmp_path / "live.db"
    entered, release = asyncio.Event(), asyncio.Event()

    async def blocked(_req: dict) -> dict:
        entered.set()
        await release.wait()
        return _done("finished")

    provider = ReplayProvider([blocked])
    agent = define_agent(id="worker", model=provider)
    first = _coordinator(path, agent, max_total_runs=1)
    args = dict(agent_id="worker", prompt="inspect", parent_call_id="s1")
    running = asyncio.create_task(first.spawn(**args))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        second = _coordinator(path, agent, max_total_runs=1)
        busy = await second.spawn(**args)
        assert busy["status"] == "error" and busy["error"] == "child_busy"
        assert len(provider.recorded_requests) == 1
    finally:
        release.set()
    assert (await running)["output"] == "finished"


@pytest.mark.parametrize("pause_after", ["claim", "begin_write", "finish_write"])
async def test_worker_takeover_reuses_decision_and_resumes_child_checkpoint(
    tmp_path: Path, pause_after: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = str(tmp_path / "takeover.db")
    now = 1_000_000
    entered, release = asyncio.Event(), asyncio.Event()
    writes: list[str] = []
    decisions = []

    async def pause() -> None:
        entered.set()
        await release.wait()

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        if pause_after == "begin_write":
            await pause()
        return "receipt"

    def approve(req: dict) -> dict:
        decisions.append(req["suspension_id"])
        return {"approved": True, "responder": "owner"}

    async def old_provider(_req: dict) -> dict:
        await pause()
        return _done("stale answer")

    def worker(db: SqliteAgentStore, wid: str, parent: ReplayProvider, child: ReplayProvider) -> AlwaysOnWorker:
        agent = define_agent(id="worker", model=child, tools=[publish], governance={"default_action": "defer"})
        return AlwaysOnWorker(
            agent_id="lead", worker_id=wid, store=db, provider=parent, subagents=[agent],
            delegation={"max_total_runs": 1, "max_total_tokens": 2048 if pause_after == "finish_write" else 5,
                        "on_child_approval": approve},
            now_fn=lambda: now, lease_ms=30_000,
        )

    old_store = SqliteAgentStore.open(path)
    await _push(old_store, now)
    if pause_after == "claim":
        # The claim was committed but its acknowledgement never reached the first driver.
        original = old_store.child_run_authority

        async def stall_claim(cmd: dict) -> dict:
            result = await original(cmd)
            if cmd.get("claim"):
                await pause()
            return result

        monkeypatch.setattr(old_store, "child_run_authority", stall_claim)
    parent1 = ReplayProvider([_call("spawn_agent", "s", agent_id="worker", prompt="Ship"), _done("stale")])
    child1 = ReplayProvider([_call("publish", "write", title="审阅", options={"z": 2, "a": 1}), old_provider])
    old_task = asyncio.create_task(worker(old_store, "first", parent1, child1).tick_once())
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        now += 300_000
        cold = SqliteAgentStore.open(path)
        parent2, child2 = ReplayProvider([_done("new answer")]), ReplayProvider([_done("taken over")])
        outcome = (await worker(cold, "second", parent2, child2).tick_once())["outcome"]
        assert outcome["status"] == "completed"
        result = _result(parent2.recorded_requests[0], "s")
        assert result["output"] == "taken over"
        assert len(child2.recorded_requests) == 1
        receipt = next(m["content"] for m in child2.recorded_requests[0]["turns"] if m["role"] == "tool")
        assert ("EFFECT_OUTCOME_UNKNOWN" if pause_after == "begin_write" else "receipt") in receipt
    finally:
        release.set()
        old = await asyncio.gather(old_task, return_exceptions=True)
    assert isinstance(old[0], LeaseLostError)
    assert len(parent1.recorded_requests) == 1  # A fenced child stops its parent before the heartbeat.
    assert len(decisions) == 1
    assert writes == [result["child_run_id"]]
    group_id = "grp:" + outcome["run_id"]
    rows = await cold.list_child_runs({"tenant_id": "default", "group_id": group_id, "parent_run_id": outcome["run_id"]})
    assert len(rows) == 1 and rows[0]["output_json"]["output"] == "taken over"
    assert not rows[0].get("resume")
    assert await cold.load_run_checkpoint("default", result["child_run_id"]) is None
    group = await cold.get_run_group("default", group_id)
    retry_tokens = child1.recorded_requests[-1]["estimated_tokens"] if pause_after == "finish_write" else 0
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 5 + retry_tokens)


async def test_parent_approval_preserves_parked_child_and_original_group(tmp_path: Path) -> None:
    path = str(tmp_path / "approval.db")
    now = 1_000_000
    writes = []

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        return "receipt"

    @tool("sign", "Sign")
    async def sign(_args: dict) -> str:
        return "signed"

    def worker(db: SqliteAgentStore, name: str, parent: ReplayProvider, child: ReplayProvider, **delegation: Any) -> AlwaysOnWorker:
        agent = define_agent(id="worker", model=child, tools=[publish], governance={"default_action": "defer"})
        return AlwaysOnWorker(
            agent_id="lead", worker_id=name, store=db, provider=parent, tools=[sign], subagents=[agent],
            governance={"rules": [{"tool_pattern": "sign", "action": "defer"}]},
            delegation={"durable_child_runs": True, **delegation}, now_fn=lambda: now,
        )

    store = SqliteAgentStore.open(path)
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Ship", "group_id": "custom", "spawn_depth": 1},
        "available_at_ms": now, "now_ms": now,
    })
    parent1 = ReplayProvider([_call("spawn_agent", "s", agent_id="worker", prompt="Ship"), _call("sign", "sign")])
    child1 = ReplayProvider([_call("publish", "write")])
    outcome = (await worker(store, "first", parent1, child1).tick_once())["outcome"]
    assert outcome["status"] == "suspended"
    parked = _result(parent1.recorded_requests[-1], "s")
    rid = parked["child_run_id"]
    assert parked["status"] == "suspended"
    assert (await store.get_run_group("default", "custom"))["runs_active"] == 1
    assert not writes

    now += 60_000
    cold = SqliteAgentStore.open(path)
    suspension = await cold.load_suspension("default", outcome["suspension_id"])
    await cold.push_inbox(host_plan_approval({
        "suspension": suspension, "approved": True, "responder": "owner", "now_ms": now,
    }))
    missing = ReplayProvider([])
    with pytest.raises(RuntimeError, match="child_contract_changed"):
        await AlwaysOnWorker(
            agent_id="lead", worker_id="missing", store=cold, provider=missing, tools=[sign], now_fn=lambda: now,
        ).tick_once()
    assert not writes and not missing.recorded_requests
    now += 60_000

    def approve(req: dict) -> dict:
        assert req["suspension_id"] == parked["suspension_id"]
        return {"approved": True, "responder": "owner"}

    parent2 = ReplayProvider([
        _call("wait_agents", "wait", run_ids=[rid]),
        _call("send_to_agent", "follow", child_run_id=rid, message="Confirm"),
        _done("finished"),
    ])
    child2 = ReplayProvider([_done("published"), _done("confirmed")])
    result = (await worker(cold, "second", parent2, child2, on_child_approval=approve).tick_once())["outcome"]
    assert result["status"] == "completed"
    last = parent2.recorded_requests[-1]
    assert _result(last, "wait")["results"][rid]["output"] == "published"
    assert _result(last, "follow")["output"] == "confirmed"
    assert writes == [rid]
    assert any(m["content"] == "published" for m in child2.recorded_requests[-1]["turns"])
    rows = await cold.list_child_runs({"tenant_id": "default", "group_id": "custom", "parent_run_id": result["run_id"]})
    assert len(rows) == 2 and all(row["status"] == "completed" for row in rows)


async def test_nested_takeover_restores_descendant_before_replaying_spawn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = str(tmp_path / "nested.db")
    now = 1_000_000
    entered, release = asyncio.Event(), asyncio.Event()

    async def interrupted(_req: dict) -> dict:
        entered.set()
        await release.wait()
        return _done("stale")

    def worker(
        db: SqliteAgentStore, wid: str, lead: ReplayProvider, child: ReplayProvider, leaf: ReplayProvider | None,
    ) -> AlwaysOnWorker:
        nested = [define_agent(id="leaf", model=leaf)] if leaf is not None else []
        agent = define_agent(id="worker", model=child, subagents=nested)
        return AlwaysOnWorker(
            agent_id="lead", worker_id=wid, store=db, provider=lead, subagents=[agent],
            delegation={"max_total_runs": 2, "max_concurrent": 1}, now_fn=lambda: now, lease_ms=30_000,
        )

    db = SqliteAgentStore.open(path)
    await _push(db, now)
    old = worker(
        db, "first", ReplayProvider([_call("spawn_agent", "s", agent_id="worker", prompt="Ship")]),
        ReplayProvider([_call("spawn_agent", "s", agent_id="leaf", prompt="inspect")]), ReplayProvider([interrupted]),
    )
    pending = asyncio.create_task(old.tick_once())
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        now += 300_000
        invalid = SqliteAgentStore.open(path)

        async def unexpected_takeover(_cmd: dict) -> None:
            pytest.fail("no slot may transfer before the leaf contract has been checked")

        monkeypatch.setattr(invalid, "acquire_group_slot", unexpected_takeover)
        with pytest.raises(RuntimeError, match="child_contract_changed"):
            await worker(invalid, "missing-leaf", ReplayProvider([]), ReplayProvider([]), None).tick_once()
        now += 300_000
        cold = SqliteAgentStore.open(path)
        lead, child, leaf = ReplayProvider([_done("ok")]), ReplayProvider([_done("report")]), ReplayProvider([_done("checked")])
        result = (await asyncio.wait_for(worker(cold, "second", lead, child, leaf).tick_once(), 3))["outcome"]
        assert result["status"] == "completed"
        outer = _result(lead.recorded_requests[0], "s")
        inner = _result(child.recorded_requests[0], "s")
        assert outer["output"] == "report" and inner["output"] == "checked"
        assert outer["child_run_id"] != inner["child_run_id"]
    finally:
        release.set()
        old_result = await asyncio.gather(pending, return_exceptions=True)
    assert isinstance(old_result[0], Exception)
    group = await cold.get_run_group("default", "grp:" + result["run_id"])
    retry_tokens = leaf.recorded_requests[0]["estimated_tokens"]
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (2, 0, 7 + retry_tokens)
    assert group["runs_executing"] == 0


async def test_cancelling_parked_child_does_not_orphan_a_parked_descendant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "nested-parked.db"

    @tool("sign", "Sign", side_effect="write_irreversible")
    async def sign(_args: dict) -> str:
        pytest.fail("neither approval was granted")

    guarded = {"rules": [{"tool_pattern": "sign", "action": "defer"}]}
    leaf = define_agent(id="leaf", tools=[sign], governance=guarded, model=ReplayProvider([_call("sign", "l")]))
    branch = define_agent(
        id="worker", tools=[sign], governance=guarded, subagents=[leaf],
        model=ReplayProvider([_call("spawn_agent", "s", agent_id="leaf", prompt="inspect"), _call("sign", "w")]),
    )
    coord = _coordinator(path, branch)
    original = SqliteAgentStore.commit_suspension
    slots = {}

    async def inspect_commit(db: SqliteAgentStore, cmd: dict) -> None:
        slots[cmd["agent_id"]] = (await db.get_run_group("default", coord.group_id))["runs_active"]
        await original(db, cmd)

    monkeypatch.setattr(SqliteAgentStore, "commit_suspension", inspect_commit)
    result = await coord.spawn(agent_id="worker", prompt="ship", parent_call_id="s")
    assert result["status"] == "suspended"
    assert slots == {"leaf": 2, "worker": 1}
    await coord.cancel_all("parent_suspended")
    db = SqliteAgentStore.open(str(path))
    assert (await db.get_run_group("default", coord.group_id))["runs_active"] == 1
    recovered = _coordinator(path, branch)
    await recovered.restore_children()
    await recovered.cancel_all("parent_finished")
    group = await db.get_run_group("default", coord.group_id)
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (2, 0, 9)


@pytest.mark.parametrize("context", ["fork_prefix", "inherit_summary"])
async def test_checkpoint_before_first_admission_restores_parent_context(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, context: str,
) -> None:
    path = str(tmp_path / "before-slot.db")
    now = 1_000_000

    @tool("inspect", "Inspect", side_effect="read_only")
    async def inspect(_args: dict) -> str:
        return "preflight"

    child = ReplayProvider([_done("child answer")])
    agent = define_agent(id="worker", model=child)

    def worker(db: SqliteAgentStore, name: str, parent: ReplayProvider) -> AlwaysOnWorker:
        return AlwaysOnWorker(
            agent_id="lead", worker_id=name, store=db, provider=parent,
            tools=[inspect], subagents=[agent], now_fn=lambda: now,
        )

    db = SqliteAgentStore.open(path)
    await _push(db, now)
    save = db.save_run_checkpoint

    async def interrupt(cmd: dict) -> None:
        await save(cmd)
        if cmd["snapshot"].get("turn_settlement"):
            raise RuntimeError("crash before admission")

    monkeypatch.setattr(db, "save_run_checkpoint", interrupt)
    parent = ReplayProvider([
        _call("inspect", "read"),
        _call("spawn_agent", "s", agent_id="worker", prompt="Ship", context_mode=context),
    ])
    with pytest.raises(RuntimeError, match="crash before admission"):
        await worker(db, "old", parent).tick_once()
    assert not child.recorded_requests
    prepared = parent.recorded_requests[-1]
    assert prepared["turns"] and prepared["state_turn"]

    now += 300_000
    cold = SqliteAgentStore.open(path)
    lead = ReplayProvider([_done("ok")])
    result = (await worker(cold, "new", lead).tick_once())["outcome"]
    assert _result(lead.recorded_requests[0], "s")["output"] == "child answer"
    rid = result["run_id"]
    rows = await cold.list_child_runs({"tenant_id": "default", "group_id": "grp:" + rid, "parent_run_id": rid})
    request = rows[0]["request"]
    if context == "fork_prefix":
        assert request["history"] == prepared["turns"]
        assert child.recorded_requests[0]["turns"] == prepared["turns"]
    else:
        assert request["summary"] == prepared["state_turn"]
        assert prepared["state_turn"] in child.recorded_requests[0]["system_knowledge"]


async def test_facade_resume_keeps_saved_lineage_even_when_registry_was_removed(tmp_path: Path) -> None:
    path = str(tmp_path / "facade.db")
    writes = []

    @tool("sign", "Sign")
    async def sign(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        return "signed"

    governed = {"rules": [{"tool_pattern": "sign", "action": "defer"}]}
    child = define_agent(
        id="worker", model=ReplayProvider([_call("sign", "child"), _done("child done")]),
        tools=[sign], governance=governed,
    )
    provider = ReplayProvider([
        _call("spawn_agent", "s", agent_id="worker", prompt="Ship"), _call("sign", "parent"),
    ])
    first = define_agent(
        id="lead", model=provider, subagents=[child], tools=[sign], governance=governed,
        delegation={"durable_child_runs": True},
    )
    parked = await run_agent(
        first, "Ship", store=SqliteAgentStore.open(path), lineage={"group_id": "custom", "depth": 1},
    )
    assert parked["status"] == "suspended"
    rid = _result(provider.recorded_requests[-1], "s")["child_run_id"]
    resume = {
        "store": SqliteAgentStore.open(path), "run_id": parked["run_id"], "snapshot": parked["snapshot"],
        "suspension_id": parked["suspension_id"],
        "resolution": approval_resolution(parked["suspension_kind"], approved=True, responder="owner"),
    }
    with pytest.raises(RuntimeError, match="child_contract_changed"):
        await resume_agent(define_agent(id="lead", model=ReplayProvider([]), tools=[sign]), **resume)
    assert writes == []
    second_provider = ReplayProvider([_call("wait_agents", "w", run_ids=[rid]), _done("ok")])
    second = define_agent(
        id="lead", model=second_provider, subagents=[child], tools=[sign], governance=governed,
        delegation={"on_child_approval": lambda _req: {"approved": True, "responder": "owner"}},
    )
    outcome = await resume_agent(second, **resume)
    assert outcome["status"] == "completed"
    assert _result(second_provider.recorded_requests[-1], "w")["results"][rid]["output"] == "child done"
    assert sorted(writes) == sorted([parked["run_id"], rid])


@pytest.mark.parametrize(("stage", "reason"), [
    ("admission_ack", "child_admission_unconfirmed"),
    ("claim_ack", "child_authority_lost"),
    ("settlement", "child_settlement_failed"),
    ("settlement_ack", "child_settlement_failed"),
])
async def test_ambiguous_store_write_stops_parent_for_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str, reason: str,
) -> None:
    path = str(tmp_path / "ambiguous.db")
    now = 1_000_000
    decisions, writes = [], []

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict, ctx: dict) -> str:
        writes.append(ctx["run_id"])
        return "receipt"

    def approve(req: dict) -> dict:
        decisions.append(req["suspension_id"])
        return {"approved": True, "responder": "owner"}

    def worker(db: SqliteAgentStore, wid: str, parent: ReplayProvider, child: ReplayProvider) -> AlwaysOnWorker:
        agent = define_agent(id="worker", model=child, tools=[publish], governance={"default_action": "defer"})
        return AlwaysOnWorker(
            agent_id="lead", worker_id=wid, store=db, provider=parent, subagents=[agent],
            delegation={"max_total_runs": 1, "on_child_approval": approve}, now_fn=lambda: now,
        )

    db = SqliteAgentStore.open(path)
    await _push(db, now)
    acquire, authority, complete = db.acquire_group_slot, db.child_run_authority, db.complete_run

    async def admit(cmd: dict) -> dict:
        result = await acquire(cmd)
        if stage == "admission_ack":
            raise RuntimeError("admission response lost")
        return result

    async def claim(cmd: dict) -> dict:
        result = await authority(cmd)
        if stage == "claim_ack" and cmd.get("claim"):
            raise RuntimeError("approval response lost")
        return result

    async def settle(cmd: dict) -> None:
        if cmd.get("owner_id") and stage == "settlement":
            raise RuntimeError("settlement unavailable")
        await complete(cmd)
        if cmd.get("owner_id") and stage == "settlement_ack":
            raise RuntimeError("settlement response lost")

    monkeypatch.setattr(db, "acquire_group_slot", admit)
    monkeypatch.setattr(db, "child_run_authority", claim)
    monkeypatch.setattr(db, "complete_run", settle)
    parent = ReplayProvider([_call("spawn_agent", "s", agent_id="worker", prompt="Ship")])
    child = ReplayProvider([_call("publish", "write"), _done("published")])
    with pytest.raises(LeaseLostError, match=reason):
        await worker(db, "first", parent, child).tick_once()
    assert len(parent.recorded_requests) == 1

    now += 300_000
    cold = SqliteAgentStore.open(path)
    parent = ReplayProvider([_done("ok")])
    turns = [_call("publish", "write")] if stage == "admission_ack" else []
    if stage not in ("settlement", "settlement_ack"):
        turns.append(_done("published"))
    second_child = ReplayProvider(turns)
    outcome = (await worker(cold, "second", parent, second_child).tick_once())["outcome"]
    original = _result(parent.recorded_requests[0], "s")
    assert original["output"] == "published"
    assert writes == [original["child_run_id"]] and len(decisions) == 1
    assert len(second_child.recorded_requests) == len(turns)
    group = await cold.get_run_group("default", "grp:" + outcome["run_id"])
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 5)


async def test_cancel_claim_lost_during_parent_drain_retries_before_ack(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = str(tmp_path / "cancel-claim.db")
    now = 1_000_000
    writes = []

    @tool("sign", "Sign")
    async def sign(_args: dict) -> str:
        writes.append("not approved")
        return "signed"

    child = ReplayProvider([_call("sign", "write")])
    agent = define_agent(id="worker", model=child, tools=[sign], governance={"default_action": "defer"})

    def worker(db: SqliteAgentStore, name: str, parent: ReplayProvider) -> AlwaysOnWorker:
        return AlwaysOnWorker(
            agent_id="lead", worker_id=name, store=db, provider=parent, subagents=[agent], now_fn=lambda: now,
        )

    db = SqliteAgentStore.open(path)
    await _push(db, now)
    claim = db.child_run_authority

    async def drop_reply(cmd: dict) -> dict:
        result = await claim(cmd)
        if cmd.get("claim"):
            assert cmd["resume"] == {"cancel": "parent_finished"}
            raise RuntimeError("lost cancellation acknowledgement")
        return result

    monkeypatch.setattr(db, "child_run_authority", drop_reply)
    parent = ReplayProvider([_call("spawn_agent", "s", agent_id="worker", prompt="Ship"), _done("closing")])
    with pytest.raises(LeaseLostError, match="child_authority_lost"):
        await worker(db, "first", parent).tick_once()
    original = _result(parent.recorded_requests[-1], "s")
    assert original["status"] == "suspended"
    now += 300_000
    cold = SqliteAgentStore.open(path)
    parent = ReplayProvider([])
    outcome = (await worker(cold, "second", parent).tick_once())["outcome"]
    assert outcome["output"] == "closing" and not parent.recorded_requests
    result, = await cold.list_child_runs({
        "tenant_id": "default", "group_id": "grp:" + outcome["run_id"], "parent_run_id": outcome["run_id"],
    })
    assert result["status"] == "cancelled" and result["run_id"] == original["child_run_id"]
    assert not writes
    group = await cold.get_run_group("default", "grp:" + outcome["run_id"])
    assert (group["runs_started"], group["runs_active"], group["tokens_used"]) == (1, 0, 3)
