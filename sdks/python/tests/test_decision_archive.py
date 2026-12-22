"""Long-lived decision chains use the shared model frames and real Store transactions."""
import copy
import json
from pathlib import Path

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    approval_resolution,
    create_runtime,
    define_agent,
    open_local_storage,
    read_archive,
    resume_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    SubagentCoordinator,
)

FRAMES = json.loads((Path(__file__).resolve().parents[3] / "fixtures/model_decisions.json").read_text())
TURNS = [d["receipt"]["response"] for d in FRAMES]


async def history(store, agent_id, run_id, tenant_id="default"):
    archive = await read_archive(store, tenant_id=tenant_id, agent_id=agent_id, run_id=run_id)
    assert archive is not None, (agent_id, run_id)
    assert [e["seq"] for e in archive["events"]] == list(range(1, len(archive["events"]) + 1))
    return archive["events"]


def stored(scope, event):
    """An archived event as a store append."""
    tenant_id, agent_id, run_id = scope
    return {"tenant_id": tenant_id, "agent_id": agent_id, "run_id": run_id,
            "kind": event["kind"], "data": event["data"]}


async def test_archive_requires_readable_writable_store():
    agent = define_agent(id="review", model=ReplayProvider(TURNS), archive=True)
    with pytest.raises(RuntimeError, match="decision_store_required.*review.*create_runtime"):
        await run_agent(agent, "Read")
    with pytest.raises(RuntimeError, match="decision_store_required.*review.*create_runtime"):
        await read_archive(object(), agent_id="review", run_id="unknown")
    assert await read_archive(SqliteAgentStore.open_in_memory(), agent_id="review", run_id="unknown") is None


async def test_parked_child_rejects_missing_archive_before_approval():
    store = SqliteAgentStore.open_in_memory()
    child = ReplayProvider(TURNS)

    @tool("lookup", "Read")
    async def lookup(_args):
        pytest.fail("no approval was given")

    def coordinator(archive):
        spec = define_agent(id="worker", model=child, archive=archive, tools=[lookup],
                            governance={"default_action": "defer"})
        return SubagentCoordinator(
            agents=[spec], parent_run_id="parent", parent_agent_id="review", store=store,
            delegation={"durable_child_runs": True},
        )

    first = coordinator(True)
    result = await first.spawn(agent_id="worker", prompt="inspect", parent_call_id="s")
    assert result["status"] == "suspended"
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await coordinator(False).restore_children()
    assert await store.load_suspension("default", result["suspension_id"]) is not None
    await first.cancel_all()


@pytest.mark.parametrize("interrupt_at", ["model", "terminal"])
async def test_cold_worker_recovers_after_archive_ack_loss(tmp_path, interrupt_at):
    path = str(tmp_path / "decisions.sqlite")
    store = SqliteAgentStore.open(path)
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": 1000, "available_at_ms": 1000,
    })
    calls, writes = [], []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    def worker(now, archive=True):
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=provider, archive=archive, tools=[lookup],
            now_fn=lambda: now,
        )

    append = store.append_decision

    async def interrupted(event):
        await append(event)
        writes.append(event)
        if event["kind"] == interrupt_at:
            raise RuntimeError("lost decision ack")

    store.append_decision = interrupted
    provider = ReplayProvider(TURNS)
    with pytest.raises(RuntimeError, match="lost decision ack"):
        await worker(1000).tick_once()
    run_id = writes[0]["run_id"]
    store = SqliteAgentStore.open(path)
    scope = "default", "review", run_id
    prefix = await history(store, "review", run_id)
    assert len(prefix) == len(writes) and prefix[-1]["kind"] == interrupt_at
    if interrupt_at == "model":
        assert not calls
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await worker(301000, archive=False).tick_once()
    result = await worker(601000).tick_once()
    assert result["outcome"]["output"] == "done"
    assert await store.load_run_checkpoint("default", run_id) is None
    archive = await read_archive(store, agent_id="review", run_id=run_id)
    assert archive["complete"]
    replay = archive["events"]
    assert [event["kind"] for event in replay] == ["model", "tool_results", "model", "terminal"]
    assert len(replay[2]["data"]["request"]["turns"]) == 2
    assert replay[-1]["data"]["usage"]["total_tokens"] == 11
    assert replay[1]["data"]["results"][0]["content"] == "found"
    await store.append_decision(stored(scope, replay[-1]))
    changed = stored(scope, copy.deepcopy(replay[-1]))
    changed["data"]["output"] = "changed"
    with pytest.raises(RuntimeError, match="decision_event_conflict"):
        await store.append_decision(changed)
    assert await read_archive(store, tenant_id="other", agent_id="review", run_id=run_id) is None
    assert len(calls) == 1 and len(provider.recorded_requests) == 2


async def test_approval_resume_requires_archive_and_keeps_recovery_policy():
    store = SqliteAgentStore.open_in_memory()
    calls = []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    plain = ReplayProvider(TURNS)
    plain.model_id = "test/review"
    agent = define_agent(id="review", model=plain, recovery="reconcile", archive=True, tools=[lookup],
                         governance={"default_action": "defer"})
    paused = await run_agent(agent, "Read", run_id="approval", store=store)
    assert paused["snapshot"]["config"]["host_metadata"]["decision_archive"] is True
    params = dict(
        run_id="approval", snapshot=paused["snapshot"], suspension_id=paused["suspension_id"],
        resolution=approval_resolution(paused["suspension_kind"], approved=True, responder="reviewer"),
    )
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await resume_agent(define_agent(id="review", model=plain, tools=[lookup]), store=store, **params)
    assert not calls
    assert (await resume_agent(agent, store=store, **params))["output"] == "done"
    trace = await history(store, "review", "approval")
    assert [event["kind"] for event in trace] == ["model", "approval", "tool_results", "model", "terminal"]
    assert trace[1]["data"]["suspension_id"] == paused["suspension_id"]
    assert trace[1]["data"]["resolution"]["decisions"][0]["approved"]
    assert trace[3]["data"]["receipt"]["model_id"] == "test/review" and len(calls) == 1


@pytest.mark.parametrize("record_child", [False, True])
async def test_parent_records_child_lifecycle_and_child_opts_in_separately(record_child):
    store = SqliteAgentStore.open_in_memory()
    child = ReplayProvider([TURNS[-1]])
    parent = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "s", "name": "spawn_agent", "arguments": {"agent_id": "worker", "prompt": "inspect"}},
        ]},
        {"content": "reviewed"},
    ])
    spec = define_agent(id="worker", model=child, archive=record_child)
    agent = define_agent(id="review", model=parent, archive=True, subagents=[spec])
    result = await run_agent(agent, "Read", store=store, run_id="delegated")
    assert result["output"] == "reviewed"
    trace = await history(store, "review", "delegated")
    assert [event["kind"] for event in trace] == [
        "model", "child_admitted", "child_settled", "tool_results", "model", "terminal",
    ]
    child_id = trace[1]["data"]["child_run_id"]
    assert trace[2]["data"] == {
        "child_run_id": child_id, "agent_id": "worker", "status": "completed", "output": "done",
        "tokens_used": TURNS[-1]["usage"]["input_tokens"] + TURNS[-1]["usage"]["output_tokens"],
    }
    if record_child:
        events = await history(store, "worker", child_id)
        assert [e["kind"] for e in events] == ["model", "terminal"]
    else:
        assert await read_archive(store, agent_id="worker", run_id=child_id) is None
    assert len(parent.recorded_requests) == 2 and len(child.recorded_requests) == 1


async def test_durable_child_wait_archives_resolution_across_worker_restarts(tmp_path):
    path = str(tmp_path / "wait.sqlite")
    store = SqliteAgentStore.open(path)
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": 1000, "available_at_ms": 1000,
    })
    child = ReplayProvider([TURNS[-1]])
    parent = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "s", "name": "spawn_agent", "arguments": {"agent_id": "worker", "prompt": "inspect"}},
        ]},
        {"content": "reviewed"},
    ])

    def worker(now):
        spec = define_agent(id="worker", model=child, archive=True)
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=parent, archive=True,
            subagents=[spec], delegation={"durable_child_waits": True}, now_fn=lambda: now,
        )

    paused = (await worker(1000).tick_once())["outcome"]
    assert paused["status"] == "suspended" and paused["suspension_kind"]["kind"] == "child_runs"
    prefix = await history(store, "review", paused["run_id"])
    assert [e["kind"] for e in prefix] == ["model", "tool_results"]
    pending, = prefix[1]["data"]["results"]
    assert pending["kind"] == "child_runs_pending" and pending["call_id"] == "s"
    assert not child.recorded_requests

    store = SqliteAgentStore.open(path)
    assert (await worker(1001).tick_once())["outcome"] is None
    assert len(parent.recorded_requests) == 1
    store = SqliteAgentStore.open(path)
    result = (await worker(1002).tick_once())["outcome"]
    assert result["run_id"] == paused["run_id"] and result["output"] == "reviewed"
    trace = await history(store, "review", paused["run_id"])
    assert [e["kind"] for e in trace] == [
        "model", "tool_results", "child_admitted", "child_settled", "tool_resolution", "model", "terminal",
    ]
    child_id = trace[2]["data"]["child_run_id"]
    assert trace[3]["data"]["child_run_id"] == child_id
    resolved = trace[4]["data"]
    assert resolved["suspension_id"] == paused["suspension_id"]
    assert resolved["kind"] == paused["suspension_kind"]
    answer = resolved["resolution"]
    assert answer["kind"] == "child_runs_result" and answer["call_id"] == pending["call_id"]
    output = json.loads(answer["output"])
    assert output["child_run_id"] == child_id and output["output"] == trace[3]["data"]["output"] == "done"
    child_trace = await history(store, "worker", child_id)
    assert [e["kind"] for e in child_trace] == ["model", "terminal"]
    assert len(parent.recorded_requests) == 2 and len(child.recorded_requests) == 1


@pytest.mark.parametrize("cut", ["child_admitted", "child_settled", "child_model"])
async def test_archive_failure_fences_delegation_until_worker_takeover(tmp_path, cut):
    path = str(tmp_path / "delegation.sqlite")
    store = SqliteAgentStore.open(path)
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": 1000, "available_at_ms": 1000,
    })
    child = ReplayProvider([TURNS[-1]])
    parent = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "s", "name": "spawn_agent", "arguments": {"agent_id": "worker", "prompt": "inspect"}},
        ]},
        {"content": "reviewed"},
    ])

    def worker(now, record_child=True):
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=parent, archive=True,
            subagents=[define_agent(id="worker", model=child, archive=record_child)], now_fn=lambda: now,
        )

    append = store.append_decision

    async def interrupt(event):
        await append(event)
        if event["kind"] == cut or (cut == "child_model" and event["agent_id"] == "worker"):
            raise RuntimeError("lost child ack")

    store.append_decision = interrupt
    with pytest.raises(RuntimeError, match="lost child ack"):
        await worker(1000).tick_once()
    assert len(parent.recorded_requests) == 1
    store = SqliteAgentStore.open(path)
    if cut == "child_model":
        with pytest.raises(RuntimeError, match="decision_archive_required"):
            await worker(301000, record_child=False).tick_once()
    result = (await worker(601000).tick_once())["outcome"]
    assert result["output"] == "reviewed"
    trace = await history(store, "review", result["run_id"])
    assert [event["kind"] for event in trace] == [
        "model", "child_admitted", "child_settled", "tool_results", "model", "terminal",
    ]
    assert trace[2]["data"]["output"] == "done"
    assert len(parent.recorded_requests) == 2 and len(child.recorded_requests) == 1


async def test_mounted_agent_archives_inbox_wakeups(tmp_path):
    with open_local_storage(str(tmp_path / "mounted-archive")) as storage:
        runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)
        agent = define_agent(
            id="mounted-reviewer",
            model=ReplayProvider([{"content": "inbox archived"}]),
            archive=True,
        )
        mounted = runtime.mount(agent)
        await mounted.push_inbox(source="user", payload={"goal": "Check inbox"})
        tick = await mounted.tick_once()
        assert tick["woke"] is True
        run_id = tick["outcome"]["run_id"]
        ids = await mounted.list_archives()
        assert run_id in ids
        archive = await mounted.read_archive(run_id)
        assert archive is not None and archive["complete"] is True
        assert [e["kind"] for e in archive["events"]] == ["model", "terminal"]
