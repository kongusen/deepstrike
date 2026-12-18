"""Takeover across a failed host acknowledgement after a committed model response."""
import json
from pathlib import Path

import pytest

from deepstrike import ReplayProvider, SqliteAgentStore, read_archive, tool
from deepstrike.advanced import AlwaysOnWorker

FRAMES = json.loads((Path(__file__).resolve().parents[3] / "fixtures/model_decisions.json").read_text())


async def test_lost_archive_ack_replays_a_committed_decision_without_another_model_call(tmp_path):
    path = str(tmp_path / "models.sqlite")
    store = SqliteAgentStore.open(path)
    now = 1000
    pushed = await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": now, "available_at_ms": now,
    })
    run_id = f"run:inbox:{pushed['event_id']}"
    events, calls = [], []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    def worker(model):
        return AlwaysOnWorker(
            store=store, agent_id="review", provider=model, archive=True,
            tools=[lookup], now_fn=lambda: now, on_event=lambda event: events.append(event["type"]),
        )

    append = store.append_decision

    async def interrupt(event):
        await append(event)
        raise RuntimeError("lost ack")

    store.append_decision = interrupt
    first = ReplayProvider([FRAMES[0]["receipt"]["response"]])
    with pytest.raises(RuntimeError, match="lost ack"):
        await worker(first).tick_once()
    assert not calls and len(first.recorded_requests) == 1
    now += 300000
    store = SqliteAgentStore.open(path)
    pending = await read_archive(store, agent_id="review", run_id=run_id)
    assert not pending["complete"] and [e["kind"] for e in pending["events"]] == ["model"]

    second = ReplayProvider([FRAMES[1]["receipt"]["response"]])
    result = (await worker(second).tick_once())["outcome"]
    assert result["run_id"] == run_id
    assert result["output"] == "done" and result["usage"]["total_tokens"] == 11
    assert len(second.recorded_requests) == 1 and len(calls) == 1
    assert events.count("provider_called") == 2 and events.count("provider_replayed") == 1
    archive = await read_archive(store, agent_id="review", run_id=run_id)
    models = [e["data"] for e in archive["events"] if e["kind"] == "model"]
    assert models[0] == pending["events"][0]["data"]
    assert [m["receipt"]["response"] for m in models] == [d["receipt"]["response"] for d in FRAMES]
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

    save = store.save_run_checkpoint

    async def stop_after_receipt(cmd):
        await save(cmd)
        if (cmd["snapshot"]["config"].get("host_metadata") or {}).get("model_decision"):
            store.save_run_checkpoint = save
            raise RuntimeError("stop")

    store.save_run_checkpoint = stop_after_receipt
    model = ReplayProvider([FRAMES[0]["receipt"]["response"]])
    worker = AlwaysOnWorker(store=store, agent_id="review", tools=[lookup], provider=model, now_fn=lambda: 1000)
    with pytest.raises(RuntimeError, match="stop"):
        await worker.tick_once()
    replacement = AlwaysOnWorker(store=store, agent_id="review", tools=[lookup], provider=model,
                                 governance={"default_action": "deny"}, now_fn=lambda: 301000)
    with pytest.raises(RuntimeError, match="model_contract_changed"):
        await replacement.tick_once()
    assert len(model.recorded_requests) == 1
