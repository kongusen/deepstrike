"""Portable decision capture and takeover across a failed host receipt."""
import copy
import json
from pathlib import Path

import pytest

from deepstrike import (
    AlwaysOnWorker, RecordingProvider, ReplayProvider, SqliteAgentStore, replay_model_decisions, tool,
)

FRAMES = json.loads((Path(__file__).resolve().parents[3] / "fixtures/model_decisions.json").read_text())


def test_verified_decision_trace():
    def replay(trace):
        return replay_model_decisions("default", "review", "trace", trace, 2)

    assert replay(FRAMES) == [d["receipt"]["response"] for d in FRAMES]
    changed = copy.deepcopy(FRAMES)
    changed[0]["receipt"]["response"]["tool_calls"][0]["arguments"]["n"] = 2
    changed_request = copy.deepcopy(FRAMES)
    changed_request[1]["request"]["state_turn"] += "!"
    for trace in [changed, changed_request, FRAMES[::-1], FRAMES[:1], FRAMES[:1] * 2]:
        with pytest.raises(RuntimeError, match="model_decision_mismatch"):
            replay(trace)
    with pytest.raises(RuntimeError, match="model_decision_mismatch"):
        replay_model_decisions("wrong", "review", "trace", FRAMES, 2)


async def test_recording_failure_replays_a_committed_decision_without_another_model_call(tmp_path):
    path = str(tmp_path / "models.sqlite")
    store = SqliteAgentStore.open(path)
    now = 1000
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": now, "available_at_ms": now,
    })
    trace, events, calls = [], [], []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    def worker(model, record):
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=RecordingProvider(model, record),
            tools=[lookup], now_fn=lambda: now, on_event=lambda event: events.append(event["type"]),
        )

    async def interrupt(frame):
        trace.append(frame)
        raise RuntimeError("lost ack")

    first = ReplayProvider([FRAMES[0]["receipt"]["response"]])
    with pytest.raises(RuntimeError, match="lost ack"):
        await worker(first, interrupt).tick_once()
    assert not calls and len(first.recorded_requests) == 1
    now += 300000
    store = SqliteAgentStore.open(path)

    def record(frame):
        if frame["receipt"]["turn"] == 1:
            assert frame == trace[0]
        else:
            trace.append(frame)

    second = ReplayProvider([FRAMES[1]["receipt"]["response"]])
    result = (await worker(second, record).tick_once())["outcome"]
    assert result["output"] == "done" and result["usage"]["total_tokens"] == 11
    assert len(second.recorded_requests) == 1 and len(calls) == 1
    assert events.count("provider_called") == 2 and events.count("provider_replayed") == 1
    assert replay_model_decisions("default", "review", result["run_id"], trace, 2) == [
        d["receipt"]["response"] for d in FRAMES
    ]
    assert await store.load_run_checkpoint("default", result["run_id"]) is None


async def test_recovery_rechecks_the_current_worker_policy():
    store = SqliteAgentStore.open_in_memory()
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {}, "now_ms": 1000, "available_at_ms": 1000,
    })

    @tool("lookup", "Read")
    async def lookup(args):
        pytest.fail("a changed policy must block dispatch")

    def interrupt(frame):
        raise RuntimeError("stop")

    model = ReplayProvider([FRAMES[0]["receipt"]["response"]])
    worker = AlwaysOnWorker(store=store, agent_id="review", tools=[lookup],
                            provider=RecordingProvider(model, interrupt), now_fn=lambda: 1000)
    with pytest.raises(RuntimeError, match="stop"):
        await worker.tick_once()
    replacement = AlwaysOnWorker(store=store, agent_id="review", tools=[lookup], provider=model,
                                 governance={"default_action": "deny"}, now_fn=lambda: 301000)
    with pytest.raises(RuntimeError, match="model_contract_changed"):
        await replacement.tick_once()
    assert len(model.recorded_requests) == 1
