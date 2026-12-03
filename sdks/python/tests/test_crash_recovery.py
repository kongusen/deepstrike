import asyncio
import uuid

import pytest

from deepstrike import AlwaysOnWorker, SqliteAgentStore, host_plan_approval, tool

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
