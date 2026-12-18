"""An interrupted model call must keep its scope, key, authority and budget."""
from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from deepstrike import (
    AnthropicProvider,
    GeminiProvider,
    OpenAIProvider,
    OpenAIResponsesProvider,
    ProviderError,
    ProviderRetry,
    ReplayProvider,
    SqliteAgentStore,
    read_archive,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    host_plan_subagent,
)

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"
REQUESTS = json.loads((FIXTURES / "model_requests.json").read_text())
FRAMES = json.loads((FIXTURES / "model_decisions.json").read_text())
REQUEST = FRAMES[REQUESTS["request_index"]]["request"]
RESPONSE = FRAMES[REQUESTS["response_index"]]["receipt"]["response"]


def evidence(outcome, key):
    if outcome == "pending":
        return {"outcome": outcome}
    if outcome == "missing":
        return {"outcome": outcome, "idempotency_key": key}
    return {"outcome": "completed", "idempotency_key": "wrong" if outcome == "wrong_key" else key,
            "response": RESPONSE}


@pytest.mark.parametrize("case", REQUESTS["cases"])
def test_shared_request_recovery_rules(case):
    prepare = {
        "op": "model_prepare", "scope": REQUESTS["scope"], "model_id": REQUESTS["model_id"],
        "request": REQUEST, "mode": case["mode"],
    }
    attempt = host_plan_subagent(prepare)
    key = attempt["idempotency_key"]
    assert attempt["state"] == "prepared"
    for i in range(case["prior_attempts"]):
        attempt = host_plan_subagent({"op": "model_dispatch", "attempt": attempt})["attempt"]
        assert attempt["state"] == "sent" and attempt["attempts"] == i + 1
        assert attempt["idempotency_key"] == key
        assert host_plan_subagent({**prepare, "saved": attempt}) == attempt
    cmd = {"op": "model_dispatch", "attempt": attempt, "max_tokens": case.get("max_tokens"),
           "total_tokens": case.get("total_tokens", 0)}
    if "recovery" in case:
        cmd["recovery"] = evidence(case["recovery"], key)
    if "error" in case:
        with pytest.raises(RuntimeError, match=case["error"]):
            host_plan_subagent(cmd)
        return
    dispatch = host_plan_subagent(cmd)
    assert dispatch["action"] == case["action"]
    if dispatch["action"] == "send":
        assert dispatch["estimated_retry_tokens"] == case["estimated_retry_tokens"]
        assert dispatch["attempt"]["idempotency_key"] == key
    elif dispatch["action"] == "recovered":
        assert dispatch["response"] == RESPONSE


class Gateway:
    model_id = REQUESTS["model_id"]

    def __init__(self, mode, lookup="completed"):
        self.recovery_mode = mode
        self.evidence = lookup
        self.calls = []
        self.lookups = []

    async def complete(self, request):
        pytest.fail("keyed dispatch silently fell back to a plain request")

    async def complete_keyed(self, request, attempt, on_delta=None):
        self.calls.append((copy.deepcopy(request), copy.deepcopy(attempt)))
        if on_delta:
            on_delta({"type": "text", "text": "partial" if len(self.calls) == 1 else "done"})
        # The transport must not be able to mutate the checkpoint or recording.
        attempt["digest"] = "mutated"
        request["state_turn"] = "mutated"
        if len(self.calls) == 1:
            raise RuntimeError("stream interrupted")
        return RESPONSE

    async def lookup(self, attempt):
        self.lookups.append(copy.deepcopy(attempt))
        attempt["digest"] = "mutated"
        return evidence(self.evidence, attempt["idempotency_key"])


async def push(store):
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "review", "kind": "event", "source": "user",
        "payload_json": {"goal": "Read"}, "now_ms": 1000, "available_at_ms": 1000,
    })


def worker(store, provider, tick, events=None, archive=False, recovery=None):
    return AlwaysOnWorker(
        agent_id="review", store=store, provider=provider, archive=archive, recovery=recovery,
        now_fn=lambda: 1000 + tick * 300000, on_event=events.append if events is not None else None,
    )


async def archived_models(store, run_id):
    archive = await read_archive(store, agent_id="review", run_id=run_id)
    return [e["data"] for e in (archive or {"events": []})["events"] if e["kind"] == "model"]


@pytest.mark.parametrize("mode,outcome,sends", [
    ("lookup", "completed", 1), ("lookup", "missing", 2),
    ("reconcile", "completed", 1), ("idempotent", None, 2),
])
async def test_lost_response_and_cold_takeover_use_the_original_request(tmp_path, mode, outcome, sends):
    path = str(tmp_path / "attempt.sqlite")
    store = SqliteAgentStore.open(path)
    await push(store)
    transport = Gateway(mode, outcome)
    events = []
    provider = transport
    with pytest.raises(RuntimeError, match="stream interrupted"):
        await worker(store, provider, 0, events, archive=True).tick_once()
    request, sent = transport.calls[0]
    run_id = sent["scope"]["run_id"]
    assert sent["attempts"] == 1 and sent["state"] == "sent" and not await archived_models(store, run_id)
    cold = SqliteAgentStore.open(path)
    saved = await cold.load_run_checkpoint("default", run_id)
    assert saved["snapshot"]["config"]["host_metadata"]["model_attempt"] == sent
    result = (await worker(cold, provider, 1, events, archive=True).tick_once())["outcome"]
    assert result["output"] == "done" and result["usage"]["total_tokens"] == 7
    assert len(transport.calls) == sends
    assert transport.lookups == ([sent] if outcome else [])
    assert [e["attempts"] for e in events if e["type"] == "provider_called"] == list(range(1, sends + 1))
    assert len([e for e in events if e["type"] == "provider_delta"]) == sends
    assert all(req == request and a["idempotency_key"] == sent["idempotency_key"] for req, a in transport.calls)
    trace = await archived_models(cold, run_id)
    assert len(trace) == 1 and trace[0]["request"] == request
    assert trace[0]["receipt"]["response"] == RESPONSE
    assert await cold.load_run_checkpoint("default", run_id) is None


@pytest.mark.parametrize("outcome,error", [
    ("missing", "model_request_pending"), ("pending", "model_request_pending"),
    ("wrong_key", "model_attempt_mismatch"),
])
async def test_reconcile_never_sends_again_when_outcome_is_inconclusive(outcome, error):
    store = SqliteAgentStore.open_in_memory()
    await push(store)
    transport = Gateway("reconcile", outcome)
    with pytest.raises(RuntimeError, match="stream interrupted"):
        await worker(store, transport, 0).tick_once()
    sent = transport.calls[0][1]
    with pytest.raises(RuntimeError, match=error):
        await worker(store, transport, 1).tick_once()
    saved = await store.load_run_checkpoint("default", sent["scope"]["run_id"])
    assert saved["snapshot"]["config"]["host_metadata"]["model_attempt"] == sent
    transport.evidence = "completed"
    assert (await worker(store, transport, 2).tick_once())["outcome"]["output"] == "done"
    assert len(transport.calls) == 1 and transport.lookups == [sent, sent]


async def test_recovery_refuses_changed_model_mode_or_corrupt_state(monkeypatch):
    store = SqliteAgentStore.open_in_memory()
    await push(store)
    transport = Gateway("lookup")
    with pytest.raises(RuntimeError, match="stream interrupted"):
        await worker(store, transport, 0).tick_once()
    changed = Gateway("lookup")
    changed.model_id = "another"
    for tick, other in enumerate([changed, Gateway("resend")], 1):
        with pytest.raises(RuntimeError, match="model_attempt_mismatch"):
            await worker(store, other, tick).tick_once()
        assert not other.calls and not other.lookups
    load = store.load_run_checkpoint

    async def corrupt(*args):
        cp = await load(*args)
        cp["snapshot"]["config"]["host_metadata"]["model_attempt"]["state"] = "prepared"
        return cp

    monkeypatch.setattr(store, "load_run_checkpoint", corrupt)
    with pytest.raises(RuntimeError, match="model_attempt_mismatch"):
        await worker(store, transport, 3).tick_once()
    assert len(transport.calls) == 1 and not transport.lookups


async def test_unsent_request_is_safe_to_send_and_response_replaces_attempt(monkeypatch):
    # A prepared request is not saved on its own. Crash before the send is committed.
    store = SqliteAgentStore.open_in_memory()
    await push(store)
    save = store.save_run_checkpoint
    states = []

    async def interrupt(cmd):
        meta = cmd["snapshot"]["config"]["host_metadata"]
        assert not ("model_attempt" in meta and "model_decision" in meta)
        states.append(meta.get("model_attempt", {}).get("state", "response"))
        if len(states) == 1:
            raise RuntimeError("crash before dispatch")
        await save(cmd)

    monkeypatch.setattr(store, "save_run_checkpoint", interrupt)
    plain = ReplayProvider([RESPONSE])
    plain.model_id = REQUESTS["model_id"]
    with pytest.raises(RuntimeError, match="crash before dispatch"):
        await worker(store, plain, 0, recovery="reconcile").tick_once()
    assert not plain.recorded_requests
    assert (await worker(store, plain, 1, recovery="reconcile").tick_once())["outcome"]["output"] == "done"
    assert states == ["sent", "sent", "response"] and len(plain.recorded_requests) == 1


async def test_plain_transport_cannot_claim_idempotency_or_lookup():
    for mode in ("lookup", "idempotent"):
        store = SqliteAgentStore.open_in_memory()
        await push(store)
        plain = ReplayProvider([RESPONSE])
        plain.model_id = REQUESTS["model_id"]
        with pytest.raises(RuntimeError, match="Choose resend or reconcile"):
            await worker(store, plain, 0, recovery=mode).tick_once()
        plain.recovery_mode = mode
        with pytest.raises(RuntimeError, match="model_keyed_dispatch_required"):
            await worker(store, plain, 0).tick_once()
        assert not plain.recorded_requests


async def test_resend_charges_estimated_prompt_once_even_if_the_archive_loses_its_ack():
    store = SqliteAgentStore.open_in_memory()
    await push(store)
    events = []

    def interrupt(_request):
        raise RuntimeError("transport crash")

    append = store.append_decision

    async def lost_ack(event):
        await append(event)
        store.append_decision = append
        raise RuntimeError("archive crash")

    store.append_decision = lost_ack
    transport = ReplayProvider([interrupt, RESPONSE])
    for tick, why in enumerate(["transport crash", "archive crash"]):
        with pytest.raises(RuntimeError, match=why):
            await worker(store, transport, tick, events, archive=True, recovery="resend").tick_once()
    result = (await worker(store, transport, 2, events, archive=True, recovery="resend").tick_once())["outcome"]
    estimate = transport.recorded_requests[0]["estimated_tokens"]
    assert result["usage"]["total_tokens"] == 7 + estimate
    trace = await archived_models(store, result["run_id"])
    assert len(trace) == 1 and trace[0]["receipt"]["response"]["usage"]["input_tokens"] == 5 + estimate
    assert [e.get("estimated_retry_tokens", 0) for e in events if e["type"] == "provider_called"] == [0, estimate]
    assert sum(e["type"] == "provider_replayed" for e in events) == 1


@pytest.mark.parametrize("adapter", [OpenAIProvider, OpenAIResponsesProvider, AnthropicProvider, GeminiProvider])
async def test_builtin_reconcile_disables_internal_http_retries_without_mutating_original(adapter, monkeypatch):
    store = SqliteAgentStore.open_in_memory()
    await push(store)
    calls = []

    async def failed(self, request, on_delta):
        calls.append(request)
        raise ProviderError("lost", provider="test", kind="transport", retryable=True)

    monkeypatch.setattr(adapter, "_attempt", failed)
    policy = ProviderRetry(max_retries=2, base_delay=0)
    transport = adapter(api_key="unused", model=REQUESTS["model_id"], retry=policy)
    with pytest.raises(ProviderError, match="lost"):
        await worker(store, transport, 0, recovery="reconcile").tick_once()
    with pytest.raises(RuntimeError, match="model_request_pending"):
        await worker(store, transport, 1, recovery="reconcile").tick_once()
    assert len(calls) == 1 and transport._retry is policy

    async def confirmed(attempt):
        return evidence("completed", attempt["idempotency_key"])

    resolved = await worker(store, transport, 2, recovery={"mode": "reconcile", "lookup": confirmed}).tick_once()
    assert resolved["outcome"]["output"] == "done" and len(calls) == 1
