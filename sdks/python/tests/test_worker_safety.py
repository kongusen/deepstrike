import asyncio

import pytest

from deepstrike import (
    AlwaysOnWorker,
    LeaseLostError,
    ReplayProvider,
    SqliteAgentStore,
    create_runtime,
    define_agent,
    tool,
)

NO_CAPS = {"dedupe_window_ms": 1, "default_batch_key": "digest"}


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
