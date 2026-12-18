import asyncio
import json
import uuid

import pytest

from deepstrike import (
    SqliteAgentStore,
    ToolError,
    tool,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    DriveRunContext,
    ToolRegistry,
    drive_run,
    host_plan_approval,
    list_unresolved_tool_effects,
    resolve_tool_effect,
)

LEASE_MS = 30_000


def tool_messages(req):
    return [m["content"] for m in req["turns"] if m["role"] == "tool"]


class ModelFollowing:
    """Behaves like a real model: asks for the next tool in ``plan`` until each has a result,
    then reports the results. Like real providers it names every call anew, so a retry that asks
    it again gets the same request under a different call id."""

    def __init__(self, plan):
        self.plan = plan
        self.calls = 0

    async def complete(self, req):
        self.calls += 1
        results = tool_messages(req)
        if len(results) < len(self.plan):
            name = self.plan[len(results)]
            return {"content": "", "tool_calls": [{"id": f"toolu_{uuid.uuid4()}", "name": name, "arguments": {}}]}
        return {"content": " | ".join(results), "tool_calls": []}


def crash_on_first_run(name, counts):
    """An irreversible tool whose first execution never returns: the process "dies" inside it."""
    counts[name] = 0
    stuck = asyncio.Event()

    @tool(name=name, description=f"Run {name}", side_effect="write_irreversible")
    async def run(_: dict) -> str:
        counts[name] += 1
        if counts[name] == 1:
            await stuck.wait()
        return f"{name} done"

    return run, stuck.set


def irreversible(name, counts):
    counts[name] = 0

    @tool(name=name, description=f"Run {name}", side_effect="write_irreversible")
    async def run(_: dict) -> str:
        counts[name] += 1
        return f"{name} done"

    return run


async def until(cond):
    for _ in range(200):
        if cond():
            return
        await asyncio.sleep(0.005)
    assert cond(), "condition not reached"


async def push_event(store, now_ms):
    await store.push_inbox(
        {
            "tenant_id": "default",
            "agent_id": "ops",
            "source": "user",
            "kind": "event",
            "payload_json": {"goal": "Do the job"},
            "available_at_ms": now_ms,
            "now_ms": now_ms,
        }
    )


async def test_wakeup_that_failed_before_any_checkpoint_starts_over_on_retry():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    model = ModelFollowing([])
    failures = [0]

    class Flaky:
        async def complete(self, req):
            failures[0] += 1
            if failures[0] == 1:
                raise RuntimeError("529 overloaded")
            return await model.complete(req)

    worker = AlwaysOnWorker(agent_id="ops", store=store, provider=Flaky(), now_fn=lambda: now[0])
    await push_event(store, now[0])

    with pytest.raises(RuntimeError, match="529 overloaded"):
        await worker.tick_once()
    now[0] += 10 * 60_000  # past the nack backoff
    retried = await worker.tick_once()
    assert retried["outcome"]["status"] == "completed"
    assert model.calls == 1


async def test_lease_loss_during_intent_recording_stops_a_root_tool_before_dispatch(monkeypatch):
    store = SqliteAgentStore.open_in_memory()
    begin = store.begin_tool_effect
    lost = False

    async def revoke(cmd):
        nonlocal lost
        result = await begin(cmd)
        lost = True
        return result

    def ensure_active():
        if lost:
            raise RuntimeError("lost lease")

    monkeypatch.setattr(store, "begin_tool_effect", revoke)
    counts: dict[str, int] = {}
    tools = ToolRegistry([irreversible("charge", counts)])
    ctx = DriveRunContext(
        tenant_id="default", agent_id="ops", run_id="test", provider=ModelFollowing(["charge"]),
        tools=tools, store=store, ensure_active=ensure_active,
    )
    with pytest.raises(RuntimeError, match="lost lease"):
        await drive_run(ctx, config={"run_id": "test", "goal": "charge", "tools": tools.schemas()})
    assert len(await list_unresolved_tool_effects(store)) == 1
    assert counts["charge"] == 0


@pytest.mark.parametrize("error", [RuntimeError, asyncio.TimeoutError])
async def test_lost_commit_receipt_does_not_record_a_success_as_a_failed_tool(monkeypatch, error):
    store = SqliteAgentStore.open_in_memory()
    finish = store.finish_tool_effect
    writes = []

    async def fail_first(cmd):
        writes.append(cmd["status"])
        if len(writes) == 1:
            raise error("receipt unavailable")
        await finish(cmd)

    monkeypatch.setattr(store, "finish_tool_effect", fail_first)
    now = [1_000_000]
    counts: dict[str, int] = {}
    worker = AlwaysOnWorker(
        agent_id="ops", store=store, provider=ModelFollowing(["charge"]),
        tools=[irreversible("charge", counts)], now_fn=lambda: now[0],
    )
    await push_event(store, now[0])
    with pytest.raises(error, match="receipt unavailable"):
        await worker.tick_once()
    assert writes == ["committed"]
    [pending] = await list_unresolved_tool_effects(store)
    await resolve_tool_effect(
        store, run_id=pending["run_id"], call_id=pending["call_id"],
        outcome="committed", content="paid", now=now[0],
    )
    now[0] += 600_000
    assert (await worker.tick_once())["outcome"]["output"] == "paid"
    assert counts["charge"] == 1


async def test_crash_inside_irreversible_tool_does_not_run_it_again_when_another_worker_retries():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    counts: dict[str, int] = {}
    charge, release = crash_on_first_run("charge", counts)
    provider = ModelFollowing(["charge"])

    def worker(worker_id):
        return AlwaysOnWorker(
            agent_id="ops",
            worker_id=worker_id,
            store=store,
            provider=provider,
            tools=[charge],
            lease_ms=LEASE_MS,
            now_fn=lambda: now[0],
        )

    await push_event(store, now[0])
    crashed = asyncio.create_task(worker("w-a").tick_once())
    await until(lambda: counts["charge"] == 1)

    now[0] += 5 * 60_000  # w-a's lease has long expired
    retried = await worker("w-b").tick_once()
    assert retried["outcome"]["status"] == "completed"
    assert counts["charge"] == 1, "the charge must not run twice"
    assert provider.calls == 2, "the retry resumes at the checkpoint instead of asking the model again"
    assert "EFFECT_OUTCOME_UNKNOWN" in retried["outcome"]["output"]
    assert await store.load_run_checkpoint("default", retried["outcome"]["run_id"]) is None

    # The crashed worker finally returns: it is fenced off and changes nothing.
    release()
    with pytest.raises(Exception):
        await crashed
    assert counts["charge"] == 1


async def test_crash_later_in_resumed_run_repeats_neither_the_approved_call_nor_the_interrupted_one():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    counts: dict[str, int] = {}
    deploy = irreversible("deploy", counts)
    notify, release = crash_on_first_run("notify", counts)
    provider = ModelFollowing(["deploy", "notify"])
    suspended: list[str] = []

    def on_event(e):
        if e["type"] == "suspended":
            suspended.append(e["suspension_id"])

    def worker(worker_id):
        return AlwaysOnWorker(
            agent_id="ops",
            worker_id=worker_id,
            store=store,
            provider=provider,
            tools=[deploy, notify],
            governance={"default_action": "allow", "rules": [{"tool_pattern": "deploy", "action": "defer"}]},
            lease_ms=LEASE_MS,
            now_fn=lambda: now[0],
            on_event=on_event,
        )

    a = worker("w-a")
    await push_event(store, now[0])
    assert (await a.tick_once())["outcome"]["status"] == "suspended"

    suspension = await store.load_suspension("default", suspended[0])
    await store.push_inbox(
        host_plan_approval({"suspension": suspension, "approved": True, "responder": "ops", "now_ms": now[0]})
    )
    crashed = asyncio.create_task(a.tick_once())  # runs the approved deploy, then dies inside notify
    await until(lambda: counts["notify"] == 1)
    assert counts["deploy"] == 1

    now[0] += 5 * 60_000
    retried = await worker("w-b").tick_once()
    assert retried["outcome"]["status"] == "completed"
    assert counts == {"deploy": 1, "notify": 1}
    assert provider.calls == 3, "the turn that asked for notify is not asked again"
    assert "EFFECT_OUTCOME_UNKNOWN" in retried["outcome"]["output"]

    release()
    with pytest.raises(Exception):
        await crashed
    assert counts == {"deploy": 1, "notify": 1}


async def test_failed_irreversible_call_is_replayed_not_run_again_when_another_worker_retries():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    charges = [0]

    @tool(name="charge", description="Charge the card", side_effect="write_irreversible")
    async def charge(_: dict) -> str:
        charges[0] += 1
        raise ToolError("card declined", code="card_declined", hint="ask for another card")

    # The model call after the failed charge never returns on the first worker: the process dies
    # after the failure was recorded but before the run moved on.
    model = ModelFollowing(["charge"])
    stuck = asyncio.Event()

    class StuckOnSecondCall:
        calls = 0

        async def complete(self, req):
            StuckOnSecondCall.calls += 1
            if StuckOnSecondCall.calls == 2:
                await stuck.wait()
            return await model.complete(req)

    provider = StuckOnSecondCall()

    def worker(worker_id):
        return AlwaysOnWorker(
            agent_id="ops",
            worker_id=worker_id,
            store=store,
            provider=provider,
            tools=[charge],
            lease_ms=LEASE_MS,
            now_fn=lambda: now[0],
        )

    await push_event(store, now[0])
    crashed = asyncio.create_task(worker("w-a").tick_once())
    await until(lambda: StuckOnSecondCall.calls == 2)
    assert charges[0] == 1

    now[0] += 5 * 60_000
    retried = await worker("w-b").tick_once()
    assert retried["outcome"]["status"] == "completed"
    assert charges[0] == 1, "the failed charge must not run again under the same call id"
    assert json.loads(retried["outcome"]["output"]) == {
        "message": "card declined",
        "code": "card_declined",
        "hint": "ask for another card",
    }

    stuck.set()
    with pytest.raises(Exception):
        await crashed
    assert charges[0] == 1


async def test_resolve_tool_effect_records_an_unknown_outcome_and_the_retry_replays_it():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    counts: dict[str, int] = {}
    charge, release = crash_on_first_run("charge", counts)
    provider = ModelFollowing(["charge"])

    def worker(worker_id):
        return AlwaysOnWorker(
            agent_id="ops",
            worker_id=worker_id,
            store=store,
            provider=provider,
            tools=[charge],
            lease_ms=LEASE_MS,
            now_fn=lambda: now[0],
        )

    await push_event(store, now[0])
    crashed = asyncio.create_task(worker("w-a").tick_once())
    await until(lambda: counts["charge"] == 1)

    # An operator finds the call, checks the payment system, and records what happened.
    unresolved = await list_unresolved_tool_effects(store)
    assert [(e["tool_name"], e["status"]) for e in unresolved] == [("charge", "intent")]
    await resolve_tool_effect(
        store,
        run_id=unresolved[0]["run_id"],
        call_id=unresolved[0]["call_id"],
        outcome="committed",
        content="charged $5 (verified with the payment provider)",
    )
    assert await list_unresolved_tool_effects(store) == []

    now[0] += 5 * 60_000
    retried = await worker("w-b").tick_once()
    assert retried["outcome"]["status"] == "completed"
    assert retried["outcome"]["output"] == "charged $5 (verified with the payment provider)"
    assert counts["charge"] == 1

    release()
    with pytest.raises(Exception):
        await crashed


async def test_queued_approval_cannot_outrun_expiry_and_duplicate_timeout_only_acknowledges():
    store = SqliteAgentStore.open_in_memory()
    now = 1000
    counts = {}
    provider = ModelFollowing(["deploy"])
    worker = AlwaysOnWorker(
        agent_id="ops", store=store, provider=provider, tools=[irreversible("deploy", counts)],
        governance={"default_action": "defer"}, now_fn=lambda: now,
    )
    await push_event(store, now)
    first = (await worker.tick_once())["outcome"]
    suspension = await store.load_suspension("default", first["suspension_id"])
    await store.commit_suspension({
        **suspension, "lease": None, "acked_inbox_ids": [], "expires_at_ms": now + 10, "now_ms": now,
    })
    approval = {"suspension": suspension, "approved": True, "responder": "ops", "now_ms": now}
    with pytest.raises(RuntimeError, match="responder"):
        host_plan_approval({**approval, "responder": " "})
    with pytest.raises(RuntimeError, match="not pending"):
        host_plan_approval({**approval, "call_id": "wrong"})
    await store.push_inbox(host_plan_approval(approval))
    now += 10
    assert len(await store.poll_expired_suspensions(now, "default")) == 1
    expired = await store.load_suspension("default", first["suspension_id"])
    with pytest.raises(RuntimeError, match="expired"):
        host_plan_approval({**approval, "suspension": expired, "now_ms": now})
    resumed = (await worker.tick_once())["outcome"]
    assert "suspension timed out" in resumed["output"]
    assert counts["deploy"] == 0
    duplicate = await worker.tick_once()
    assert duplicate["woke"] and not duplicate["outcome"]
    assert not (await worker.tick_once())["woke"]
    assert provider.calls == 2


async def test_invalid_resolutions_cannot_spend_a_pending_approval_or_redirect_its_reply():
    from pathlib import Path

    cases = json.loads((Path(__file__).resolve().parents[3] / "fixtures/approval_wakeup_cases.json").read_text())
    store = SqliteAgentStore.open_in_memory()
    provider = ModelFollowing(["deploy"])
    counts = {}
    worker = AlwaysOnWorker(
        agent_id="ops", store=store, provider=provider, tools=[irreversible("deploy", counts)],
        governance={"default_action": "defer"}, now_fn=lambda: 1000,
    )
    await push_event(store, 1000)
    first = (await worker.tick_once())["outcome"]
    suspension = await store.load_suspension("default", first["suspension_id"])
    valid = host_plan_approval({"suspension": suspension, "approved": True, "responder": "ops", "now_ms": 1000})
    calls = suspension["snapshot"]["turn_settlement"]["assistant_turn"]["tool_calls"]
    calls.append({**calls[0], "arguments": {"text": "not reviewed"}})
    with pytest.raises(RuntimeError, match="duplicate tool call id"):
        host_plan_approval({"suspension": suspension, "approved": True, "responder": "ops", "now_ms": 1000})
    calls.pop()
    for case in cases:
        payload = {**valid["payload_json"], **case.pop("payload", {})}
        error = case.pop("error")
        await store.push_inbox({**valid, **case, "payload_json": payload, "dedupe_key": None})
        with pytest.raises(RuntimeError, match=error):
            await worker.tick_once()
    assert counts["deploy"] == 0 and provider.calls == 1
    valid["payload_json"].update(
        reply_to_agent_id="unrelated", reply_to_suspension_id="other", reply_to_call_id="other",
    )
    await store.push_inbox(valid)
    assert (await worker.tick_once())["outcome"]["status"] == "completed"
    assert counts["deploy"] == 1
    assert await store.claim_next_wakeup({
        "tenant_id": "default", "agent_id": "unrelated", "worker_id": "test", "lease_ms": LEASE_MS, "now_ms": 1000,
    }) is None
