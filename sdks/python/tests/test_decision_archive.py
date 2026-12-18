"""Long-lived decision chains use the shared model frames and real Store transactions."""
import copy
import json
from pathlib import Path

import pytest

from deepstrike import (
    AlwaysOnWorker, RecordingProvider, RecoveryProvider, ReplayProvider, SqliteAgentStore,
    SubagentCoordinator, approval_resolution, define_agent, replay_stored_decisions, resume_agent, run_agent, tool,
)

FRAMES = json.loads((Path(__file__).resolve().parents[3] / "fixtures/model_decisions.json").read_text())
TURNS = [d["receipt"]["response"] for d in FRAMES]


async def test_archive_requires_readable_writable_store():
    with pytest.raises(ValueError, match="decision_store_required"):
        RecordingProvider.persistent(ReplayProvider([]), object())
    with pytest.raises(ValueError, match="decision_store_required"):
        await replay_stored_decisions(object(), "default", "review", "unknown")


async def test_parked_child_rejects_missing_archive_before_approval():
    store = SqliteAgentStore.open_in_memory()
    child = ReplayProvider(TURNS)

    @tool("lookup", "Read")
    async def lookup(_args):
        pytest.fail("no approval was given")

    def coordinator(model):
        spec = define_agent(id="worker", model=model, tools=[lookup], governance={"default_action": "defer"})
        return SubagentCoordinator(
            agents=[spec], parent_run_id="parent", parent_agent_id="review", store=store,
            delegation={"durable_child_runs": True},
        )

    first = coordinator(RecordingProvider.persistent(child, store))
    result = await first.spawn(agent_id="worker", prompt="inspect", parent_call_id="s")
    assert result["status"] == "suspended"
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await coordinator(child).restore_children()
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

    def worker(provider, now):
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=provider, tools=[lookup], now_fn=lambda: now,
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
        await worker(RecordingProvider.persistent(provider, store), 1000).tick_once()
    run_id = writes[0]["run_id"]
    store = SqliteAgentStore.open(path)
    scope = "default", "review", run_id
    prefix = await replay_stored_decisions(store, *scope)
    assert len(prefix) == len(writes) and prefix[-1]["kind"] == interrupt_at
    if interrupt_at == "model":
        assert not calls
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await worker(provider, 301000).tick_once()
    result = await worker(RecordingProvider.persistent(provider, store), 601000).tick_once()
    assert result["outcome"]["output"] == "done"
    assert await store.load_run_checkpoint("default", run_id) is None
    replay = await replay_stored_decisions(store, *scope)
    assert [event["kind"] for event in replay] == ["model", "tool_results", "model", "terminal"]
    assert replay[-1]["data"]["usage"]["total_tokens"] == 11
    assert replay[1]["data"]["results"][0]["content"] == "found"
    await store.append_decision(replay[-1])
    changed = copy.deepcopy(replay[-1])
    changed["data"]["output"] = "changed"
    with pytest.raises(RuntimeError, match="decision_event_conflict"):
        await store.append_decision(changed)
    with pytest.raises(ValueError, match="decision_trace_not_found"):
        await replay_stored_decisions(store, "other", "review", run_id)
    assert len(calls) == 1 and len(provider.recorded_requests) == 2


async def test_approval_resume_requires_archive_and_preserves_wrappers():
    store = SqliteAgentStore.open_in_memory()
    calls, receipts = [], []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    plain = ReplayProvider(TURNS)
    plain.model_id = "test/review"
    model = RecoveryProvider(RecordingProvider.persistent(RecordingProvider(plain, receipts.append), store))
    agent = define_agent(id="review", model=model, tools=[lookup], governance={"default_action": "defer"})
    paused = await run_agent(agent, "Read", run_id="approval")
    assert paused["snapshot"]["config"]["host_metadata"]["decision_archive"] is True
    params = dict(
        run_id="approval", snapshot=paused["snapshot"], suspension_id=paused["suspension_id"],
        resolution=approval_resolution(paused["suspension_kind"], approved=True, responder="reviewer"),
    )
    with pytest.raises(RuntimeError, match="decision_archive_required"):
        await resume_agent(define_agent(id="review", model=plain, tools=[lookup]), **params)
    assert not calls
    assert (await resume_agent(agent, **params))["output"] == "done"
    trace = await replay_stored_decisions(store, "default", "review", "approval")
    assert [event["kind"] for event in trace] == ["model", "approval", "tool_results", "model", "terminal"]
    assert trace[1]["data"]["suspension_id"] == paused["suspension_id"]
    assert trace[1]["data"]["resolution"]["decisions"][0]["approved"]
    assert len(receipts) == 2 and len(calls) == 1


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
    spec = define_agent(id="worker", model=RecordingProvider.persistent(child, store) if record_child else child)
    agent = define_agent(id="review", model=RecordingProvider.persistent(parent, store), subagents=[spec])
    result = await run_agent(agent, "Read", store=store, run_id="delegated")
    assert result["output"] == "reviewed"
    trace = await replay_stored_decisions(store, "default", "review", "delegated")
    assert [event["kind"] for event in trace] == [
        "model", "child_admitted", "child_settled", "tool_results", "model", "terminal",
    ]
    child_id = trace[1]["data"]["child_run_id"]
    assert trace[2]["data"] == {
        "child_run_id": child_id, "agent_id": "worker", "status": "completed", "output": "done",
        "tokens_used": TURNS[-1]["usage"]["input_tokens"] + TURNS[-1]["usage"]["output_tokens"],
    }
    if record_child:
        events = await replay_stored_decisions(store, "default", "worker", child_id)
        assert [e["kind"] for e in events] == ["model", "terminal"]
    else:
        assert await store.load_decision_trace("default", "worker", child_id) is None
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
        spec = define_agent(id="worker", model=RecordingProvider.persistent(child, store))
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=RecordingProvider.persistent(parent, store),
            subagents=[spec], delegation={"durable_child_waits": True}, now_fn=lambda: now,
        )

    paused = (await worker(1000).tick_once())["outcome"]
    assert paused["status"] == "suspended" and paused["suspension_kind"]["kind"] == "child_runs"
    scope = "default", "review", paused["run_id"]
    prefix = await replay_stored_decisions(store, *scope)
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
    trace = await replay_stored_decisions(store, *scope)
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
    child_trace = await replay_stored_decisions(store, "default", "worker", child_id)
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
        model = RecordingProvider.persistent(child, store) if record_child else child
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=RecordingProvider.persistent(parent, store),
            subagents=[define_agent(id="worker", model=model)], now_fn=lambda: now,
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
    trace = await replay_stored_decisions(store, "default", "review", result["run_id"])
    assert [event["kind"] for event in trace] == [
        "model", "child_admitted", "child_settled", "tool_results", "model", "terminal",
    ]
    assert trace[2]["data"]["output"] == "done"
    assert len(parent.recorded_requests) == 2 and len(child.recorded_requests) == 1
