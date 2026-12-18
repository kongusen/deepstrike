import asyncio
import json
from pathlib import Path

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    create_runtime,
    define_agent,
    tool,
)
from deepstrike.advanced import AlwaysOnWorker, LeaseLostError

NO_CAPS = {"dedupe_window_ms": 1, "default_batch_key": "digest"}


def test_shared_delivery_plans_through_python_binding():
    from deepstrike.native import host_plan_delivery

    path = Path(__file__).resolve().parents[3] / "fixtures" / "delivery_plan_cases.json"
    for case in json.loads(path.read_text(encoding="utf-8")):
        assert host_plan_delivery(case["input"]) == case["expected"], case["name"]


async def enqueue(store, agent_id: str, subject: str, ts: int) -> None:
    await store.enqueue_outbox(
        {
            "tenant_id": "default",
            "agent_id": agent_id,
            "run_id": None,
            "channel": "email",
            "priority": "high",
            "dedupe_key": None,
            "batch_key": None,
            "subject": subject,
            "body": "body",
            "metadata_json": None,
            "policy": NO_CAPS,
            "now_ms": ts,
        }
    )


async def test_each_mounted_agent_delivers_only_its_own_outbox_messages():
    store = SqliteAgentStore.open_in_memory()
    runtime = create_runtime(store=store)
    got: dict[str, list[str]] = {"ops": [], "sales": []}

    def mount(agent_id: str):
        def deliver(msg):
            got[agent_id].append(f"{msg['agent_id']}:{msg['subject']}")

        return runtime.mount(define_agent(id=agent_id, model=ReplayProvider([]), deliver=deliver))

    ops = mount("ops")
    sales = mount("sales")
    await enqueue(store, "sales", "quote", 1_000)
    await enqueue(store, "ops", "pager", 1_000)

    assert (await ops.tick_once(10_000))["delivered_outbox"] == 1
    assert got == {"ops": ["ops:pager"], "sales": []}
    assert (await sales.tick_once(10_000))["delivered_outbox"] == 1
    assert got == {"ops": ["ops:pager"], "sales": ["sales:quote"]}

    # Sent messages are never delivered again.
    assert (await ops.tick_once(20_000))["delivered_outbox"] == 0
    assert (await sales.tick_once(20_000))["delivered_outbox"] == 0


@pytest.mark.parametrize("fail", [True, False])
async def test_stale_outbox_receipt_cannot_settle_after_takeover(fail):
    store = SqliteAgentStore.open_in_memory()
    await enqueue(store, "ops", "pager", 1_000)

    async def deliver(msg):
        [newer] = await store.claim_due_outbox(
            {"tenant_id": "default", "agent_id": "ops", "now_ms": msg["not_before_ms"], "limit": 1}
        )
        msg.update(newer)
        if fail:
            raise RuntimeError("old delivery failed")

    worker = AlwaysOnWorker(agent_id="ops", store=store, provider=ReplayProvider([]), deliver=deliver)
    with pytest.raises(Exception, match="stale outbox claim"):
        await worker.drain_outbox(1_000)
    [row] = await store.list_outbox("default", "ops")
    assert (row["status"], row["attempts"], row["not_before_ms"]) == ("sending", 0, 121_000)
    assert await store.list_memory_documents("default", "ops", "comms_history") == []


async def test_outbox_checks_each_claim_and_never_requeues_sends_on_storage_errors(monkeypatch):
    store = SqliteAgentStore.open_in_memory()
    await enqueue(store, "ops", "first", 1_000)
    await enqueue(store, "ops", "second", 1_000)
    now = [1_000]
    sent = []
    ack = store.mark_outbox_delivered

    async def slow_ack(cmd):
        await ack(cmd)
        now[0] += 60_000

    async def broken_ack(cmd):
        raise RuntimeError("storage failed")

    monkeypatch.setattr(store, "mark_outbox_delivered", slow_ack)
    worker = AlwaysOnWorker(
        agent_id="ops", store=store, provider=ReplayProvider([]),
        now_fn=lambda: now[0], deliver=lambda msg: sent.append(msg["subject"]),
    )
    assert await worker.drain_outbox() == 1
    assert sent == ["first"]
    monkeypatch.setattr(store, "mark_outbox_delivered", broken_ack)
    with pytest.raises(RuntimeError, match="storage failed"):
        await worker.drain_outbox()
    row = (await store.list_outbox("default", "ops"))[1]
    assert (row["status"], row["attempts"]) == ("sending", 0)


async def test_model_followup_tools_preserve_host_timers():
    from deepstrike.tools import create_always_on_tools

    store = SqliteAgentStore.open_in_memory()
    tools = create_always_on_tools(store, "t", "a", "r", NO_CAPS, lambda: 1_000)

    async def run(tool, name, delay=60):
        fn = next(t.fn for t in tools if t.schema["name"] == tool)
        return json.loads(await fn({"name": name, "delay_seconds": delay, "reason": "test"}, {}))

    with pytest.raises(ValueError, match="followup timestamp is out of range"):
        await run("schedule_followup", "overflow", 10**17)
    with pytest.raises(ValueError, match="must be a non-negative integer"):
        await run("schedule_followup", "fraction", 60.5)

    await store.upsert_timer({
        "tenant_id": "t", "agent_id": "a", "kind": "cron", "name": "host", "cron_expr": "0 * * * *",
        "timezone": "UTC", "missed_policy": "coalesce", "payload_json": {}, "created_by": "host", "now_ms": 1_000,
    })
    with pytest.raises(Exception, match="own follow-up timers"):
        await run("schedule_followup", "host")
    assert await run("cancel_followup", "host") == {"cancelled": False}
    await run("schedule_followup", "mine")
    assert await run("cancel_followup", "mine") == {"cancelled": True}
    assert [t["name"] for t in await store.list_timers("t", "a")] == ["host"]


async def test_message_claimed_by_one_worker_is_not_delivered_by_another():
    store = SqliteAgentStore.open_in_memory()
    gate = asyncio.Event()
    delivered: list[str] = []

    async def slow_deliver(msg):
        await gate.wait()
        delivered.append(f"slow:{msg['subject']}")

    def fast_deliver(msg):
        delivered.append(f"fast:{msg['subject']}")

    def worker(worker_id: str, deliver):
        return AlwaysOnWorker(
            agent_id="ops", worker_id=worker_id, store=store, provider=ReplayProvider([]), deliver=deliver
        )

    slow = worker("w-slow", slow_deliver)
    fast = worker("w-fast", fast_deliver)
    await enqueue(store, "ops", "pager", 1_000)

    slow_tick = asyncio.create_task(slow.tick_once(10_000))
    await asyncio.sleep(0.01)  # let the slow worker claim the message and block in deliver

    assert (await fast.tick_once(10_000))["delivered_outbox"] == 0
    gate.set()
    assert (await slow_tick)["delivered_outbox"] == 1
    assert delivered == ["slow:pager"]


async def test_worker_that_loses_its_lease_stops_the_run_before_the_next_tool():
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    counts = {"inspect": 0, "deploy": 0}

    @tool(name="inspect", description="Inspect the target")
    async def inspect(_: dict) -> str:
        counts["inspect"] += 1
        now[0] += 60_000  # past the 30 s lease: the next renewal is fenced off
        await asyncio.sleep(0.05)
        return "inspected"

    @tool(name="deploy", description="Deploy", side_effect="write_irreversible")
    def deploy(_: dict) -> str:
        counts["deploy"] += 1
        return "deployed"

    worker = AlwaysOnWorker(
        agent_id="ops",
        store=store,
        provider=ReplayProvider(
            [
                {"content": "", "tool_calls": [{"id": "c1", "name": "inspect", "arguments": {}}]},
                {"content": "", "tool_calls": [{"id": "c2", "name": "deploy", "arguments": {}}]},
                {"content": "done", "tool_calls": []},
            ]
        ),
        tools=[inspect, deploy],
        lease_ms=30_000,
        lease_renew_interval_s=0.005,
        now_fn=lambda: now[0],
    )
    await store.push_inbox(
        {
            "tenant_id": "default",
            "agent_id": "ops",
            "source": "user",
            "kind": "event",
            "payload_json": {"goal": "Inspect, then deploy"},
            "available_at_ms": now[0],
            "now_ms": now[0],
        }
    )

    with pytest.raises(LeaseLostError, match="lease"):
        await worker.tick_once()
    assert counts == {"inspect": 1, "deploy": 0}, "no tool may start after the lease is lost"


async def test_inbox_retry_validates_the_entire_batch_and_keeps_each_goal():
    store = SqliteAgentStore.open_in_memory()
    scope = {"tenant_id": "default", "agent_id": "ops"}
    for goal in ("goal-one", "goal-two"):
        await store.push_inbox({
            **scope, "source": "user", "kind": "event", "coalesce_key": "batch",
            "payload_json": {"goal": goal}, "available_at_ms": 1, "now_ms": 1,
        })
    batch = await store.claim_next_wakeup({**scope, "worker_id": "w", "lease_ms": 10, "now_ms": 1})
    wakes = []
    requests = []

    class Model:
        async def complete(self, request, **kwargs):
            requests.append(request["state_turn"])
            return {"content": "done", "tool_calls": []}

    worker = AlwaysOnWorker(
        agent_id="ops", store=store, provider=Model(), should_wake=lambda b: wakes.append(b) or True,
    )
    foreign = {**batch, "coalesced_items": [{**batch["coalesced_items"][0], "agent_id": "other"}]}
    with pytest.raises(RuntimeError, match="wakeup_lease_mismatch"):
        await worker.execute_claimed_batch(foreign, 2)
    with pytest.raises(LeaseLostError):
        await worker.execute_claimed_batch(batch, 11)
    assert not wakes
    assert (await worker.tick_once(12))["woke"]
    assert len(wakes) == len(requests) == 1
    assert requests[0].index("goal-one") < requests[0].index("goal-two")
    assert not (await worker.tick_once(13))["woke"]
