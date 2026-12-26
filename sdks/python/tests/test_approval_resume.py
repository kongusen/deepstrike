import asyncio
import json
import time

import pytest

from deepstrike import (
    DeepStrikeError,
    ReplayProvider,
    SqliteAgentStore,
    ToolError,
    approval_resolution,
    create_runtime,
    define_agent,
    resume_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import build_approval_decisions

DEFER_BOTH = {
    "default_action": "allow",
    "rules": [
        {"tool_pattern": "deploy_a", "action": "defer"},
        {"tool_pattern": "deploy_b", "action": "defer"},
    ],
}


def counting_tools(counts: dict[str, int], *names: str):
    defs = []
    for name in names:
        counts[name] = 0

        def make(n: str):
            @tool(name=n, description=f"Run {n}", side_effect="write_irreversible")
            def _run(_: dict) -> str:
                counts[n] += 1
                return f"{n} done"

            return _run

        defs.append(make(name))
    return defs


def tool_messages(req: dict) -> list[str]:
    return [m["content"] for m in req["turns"] if m["role"] == "tool"]


async def test_run_agent_without_store_returns_resumable_snapshot():
    counts: dict[str, int] = {}

    def turn2(req: dict) -> dict:
        assert any("deploy_a done" in c for c in tool_messages(req))
        return {"content": "Deployed.", "tool_calls": []}

    agent = define_agent(
        model=ReplayProvider(
            [{"content": "", "tool_calls": [{"id": "c_a", "name": "deploy_a", "arguments": {}}]}, turn2]
        ),
        tools=counting_tools(counts, "deploy_a"),
        governance={"default_action": "allow", "rules": [{"tool_pattern": "deploy_a", "action": "defer"}]},
    )

    suspended = await run_agent(agent, "Deploy A")
    assert suspended["status"] == "suspended"
    assert counts["deploy_a"] == 0
    assert suspended["snapshot"], "a storeless suspension must return its snapshot"

    # The host owns persistence: round-trip the snapshot through JSON as a real store would.
    persisted = json.loads(json.dumps(suspended["snapshot"]))
    done = await resume_agent(
        agent,
        run_id=suspended["run_id"],
        snapshot=persisted,
        suspension_id=suspended["suspension_id"],
        resolution=approval_resolution(suspended["suspension_kind"], approved=True, responder="alice"),
    )
    assert done["status"] == "completed"
    assert done["output"] == "Deployed."
    assert counts["deploy_a"] == 1


async def test_per_call_approval_decides_every_pending_call():
    counts: dict[str, int] = {}

    def turn2(req: dict) -> dict:
        results = tool_messages(req)
        assert any("deploy_a done" in c for c in results)
        assert any("bob" in c and "not today" in c for c in results)
        return {"content": "A only.", "tool_calls": []}

    agent = define_agent(
        model=ReplayProvider(
            [
                {
                    "content": "",
                    "tool_calls": [
                        {"id": "c_a", "name": "deploy_a", "arguments": {}},
                        {"id": "c_b", "name": "deploy_b", "arguments": {}},
                    ],
                },
                turn2,
            ]
        ),
        tools=counting_tools(counts, "deploy_a", "deploy_b"),
        governance=DEFER_BOTH,
    )

    suspended = await run_agent(agent, "Deploy A and B")
    assert suspended["status"] == "suspended"
    resolution = approval_resolution(
        suspended["suspension_kind"],
        approved=False,
        responder="bob",
        reason="not today",
        per_call={"c_a": True},
    )
    assert [(d["call_id"], d["approved"]) for d in resolution["decisions"]] == [("c_a", True), ("c_b", False)]

    done = await resume_agent(
        agent,
        run_id=suspended["run_id"],
        snapshot=suspended["snapshot"],
        suspension_id=suspended["suspension_id"],
        resolution=resolution,
    )
    assert done["status"] == "completed"
    assert counts == {"deploy_a": 1, "deploy_b": 0}


def test_per_call_rejects_call_ids_that_are_not_pending():
    requests = [{"call_id": "c_a", "tool_name": "deploy_a", "arguments_json": {}, "policy_reason": "defer"}]
    with pytest.raises(ValueError, match="c_zzz"):
        build_approval_decisions(requests, approved=True, responder="x", per_call={"c_zzz": True})
    with pytest.raises(ValueError, match="approval"):
        approval_resolution({"kind": "external_tool"}, approved=True, responder="x")


async def test_mounted_resolve_approval_per_call_runs_only_approved_call():
    counts: dict[str, int] = {}
    agent = define_agent(
        id="ops",
        model=ReplayProvider(
            [
                {
                    "content": "",
                    "tool_calls": [
                        {"id": "c_a", "name": "deploy_a", "arguments": {}},
                        {"id": "c_b", "name": "deploy_b", "arguments": {}},
                    ],
                },
                {"content": "Handled.", "tool_calls": []},
            ]
        ),
        tools=counting_tools(counts, "deploy_a", "deploy_b"),
        governance=DEFER_BOTH,
        deliver=lambda msg: None,
    )
    runtime = create_runtime(store=SqliteAgentStore.open_in_memory())
    mounted = runtime.mount(agent)

    await mounted.push_inbox(source="user", payload={"goal": "Deploy A and B"})
    first = await mounted.tick_once()
    assert first["outcome"]["status"] == "suspended"
    susp_id = first["outcome"]["suspension_id"]

    with pytest.raises(ValueError, match="nope"):
        await mounted.resolve_approval(susp_id, approved=True, responder="alice", per_call={"nope": False})

    await mounted.resolve_approval(susp_id, approved=False, responder="alice", per_call={"c_a": True})
    second = await mounted.tick_once()
    assert second["outcome"]["status"] == "completed"
    assert counts == {"deploy_a": 1, "deploy_b": 0}


async def test_runtime_stream_keeps_suspension_and_archive_scope():
    store = SqliteAgentStore.open_in_memory()
    runtime = create_runtime(store=store, tenant_id="ops")
    model = ReplayProvider([
        {"content": "", "tool_calls": [{"id": "a", "name": "deploy_a", "arguments": {}}]},
        {"content": "Deployed."},
    ])
    counts = {}
    agent = define_agent(id="deploy", model=model, archive=True, tools=counting_tools(counts, "deploy_a"),
                         governance=DEFER_BOTH, max_turns=4)
    mounted = runtime.mount(agent)
    seen = []
    stream = runtime.stream(agent, "Deploy", run_id="deployment", on_event=seen.append,
                            trigger_trust="untrusted_external", budget={"max_turns": 3},
                            history=[{"role": "user", "content": "Release 42"}])
    events = [event async for event in stream]
    assert events == seen and events[-1]["type"] == "suspended"
    parked = await stream.outcome()
    assert parked["status"] == "suspended"
    assert await stream.text() is None
    with pytest.raises(DeepStrikeError) as invalid:
        await runtime.run(agent, "New", continue_from=parked)
    assert invalid.value.code == "invalid_conversation"
    assert parked["snapshot"]["config"]["budget"]["max_turns"] == 3
    assert parked["snapshot"]["config"]["host_metadata"]["trigger_trust"] == "untrusted_external"
    assert model.recorded_requests[0]["turns"][0]["content"] == "Release 42"
    assert await mounted.list_archives(limit=1) == ["deployment"]
    assert await runtime.list_archives(agent.id, after_run_id="deployment") == []
    assert await create_runtime(store=store).list_archives(agent.id) == []
    assert await runtime.list_archives("other") == []
    for limit in [True, 0, 1001]:
        with pytest.raises(DeepStrikeError) as error:
            await mounted.list_archives(limit=limit)
        assert error.value.code == "invalid_archive_limit"
    assert not (await mounted.read_archive("deployment"))["complete"]
    assert await create_runtime(store=store).read_archive(agent.id, "deployment") is None
    resolution = approval_resolution(parked["suspension_kind"], approved=True, responder="ops")
    with pytest.raises(DeepStrikeError) as conflicting:
        await resume_agent(agent, parked, resolution, run_id="another")
    assert conflicting.value.code == "invalid_suspension"
    done = await runtime.resume(agent, json.loads(json.dumps(parked)), resolution)
    assert done["output"] == "Deployed."
    assert [m["content"] for m in done["messages"]] == ["Release 42", "Deploy", "Deployed."]
    assert done["tainted"] is True
    archive = await runtime.read_archive(agent.id, "deployment")
    assert archive["complete"] and archive["tenant_id"] == "ops"
    assert [e["kind"] for e in archive["events"]] == ["model", "approval", "tool_results", "model", "terminal"]
    assert counts["deploy_a"] == 1 and len(model.recorded_requests) == 2


async def test_stream_result_survives_early_exit_direct_await_and_failure():
    runtime = create_runtime(store=SqliteAgentStore.open_in_memory())
    model = ReplayProvider([{"content": "first"}, {"content": "second"}])
    agent = define_agent(model=model)
    first = runtime.stream(agent, "1")
    async for event in first:
        assert event["type"] == "run_started"
        break
    assert await first.text() == "first"
    assert await first.outcome() is await first.outcome()
    second = runtime.stream(agent, "2")
    assert await second.text() == "second"
    assert (await second.outcome())["usage"]["turns_used"] == 1
    failed = runtime.stream(agent, "3", budget={"max_turns": 0})
    with pytest.raises(ValueError, match="invalid_budget"):
        await anext(failed)
    with pytest.raises(ValueError, match="invalid_budget"):
        await failed.outcome()
    assert len(model.recorded_requests) == 2


def refund_agent(**extra):
    """A refund waits for approval between two reads of the same order."""
    log: list[str] = []

    def make(name: str, effect: str, seconds: float):
        @tool(name=name, description=name, side_effect=effect)
        async def _run(_: dict) -> str:
            log.append(f"{name}:start")
            await asyncio.sleep(seconds)
            log.append(f"{name}:end")
            return "ok"

        return _run

    model = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "c_before", "name": "check_order", "arguments": {}},
            {"id": "c_refund", "name": "refund", "arguments": {}},
            {"id": "c_after", "name": "check_balance", "arguments": {}},
        ]},
        {"content": "Done.", "tool_calls": []},
    ])
    agent = define_agent(
        id="refunds", model=model,
        tools=[make("check_order", "read_only", 0.015), make("refund", "write_irreversible", 0.005),
               make("check_balance", "read_only", 0.015)],
        governance={"default_action": "allow", "rules": [{"tool_pattern": "refund", "action": "defer"}]},
        **extra,
    )
    return agent, log, model


def yes(parked: dict) -> dict:
    return approval_resolution(parked["suspension_kind"], approved=True, responder="alice")


async def test_approved_write_runs_alone_in_the_proposed_order():
    agent, log, _ = refund_agent()
    parked = await run_agent(agent, "Refund")
    assert log == []
    assert (await resume_agent(agent, parked, yes(parked)))["status"] == "completed"
    assert log == ["check_order:start", "check_order:end", "refund:start", "refund:end",
                   "check_balance:start", "check_balance:end"]


async def test_cancelling_an_earlier_read_keeps_the_approved_write_from_starting():
    agent, log, _ = refund_agent()
    parked = await run_agent(agent, "Refund")
    task = asyncio.create_task(resume_agent(agent, parked, yes(parked)))
    while "check_order:start" not in log:
        await asyncio.sleep(0)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    await asyncio.sleep(0.04)
    assert "refund:start" not in log


async def test_late_answer_is_refused_and_the_run_continues_as_timed_out():
    agent, log, model = refund_agent(approval_timeout_ms=60_000)
    parked = await run_agent(agent, "Refund")
    late = int(time.time() * 1000) + 60_001
    with pytest.raises(DeepStrikeError) as refused:
        await resume_agent(agent, parked, yes(parked), ts_ms=late)
    assert refused.value.code == "suspension_expired"
    assert log == []
    done = await resume_agent(agent, parked, {"kind": "timed_out", "reason": "nobody answered"}, ts_ms=late)
    assert done["status"] == "completed"
    assert "refund:start" not in log
    assert any("nobody answered" in c for c in tool_messages(model.recorded_requests[-1]))


async def test_mounted_run_continues_when_its_approval_expires():
    agent, log, _ = refund_agent(approval_timeout_ms=60_000, deliver=lambda msg: None)
    mounted = create_runtime(store=SqliteAgentStore.open_in_memory()).mount(agent)
    await mounted.push_inbox(source="user", payload={"goal": "Refund"})
    assert (await mounted.tick_once())["outcome"]["status"] == "suspended"
    done = await mounted.tick_once(int(time.time() * 1000) + 61_000)
    assert done["outcome"]["status"] == "completed"
    assert "refund:start" not in log


async def test_failed_run_lists_the_irreversible_calls_it_already_made():
    def make(name: str, effect: str, error: Exception | None = None):
        @tool(name=name, description=name, side_effect=effect)
        def _run(_: dict) -> str:
            if error is not None:
                raise error
            return "ok"

        return _run

    def agent():
        return define_agent(
            id="payer", max_turns=2, taint_guard="off",
            tools=[make("read", "read_only"), make("pay", "write_irreversible"),
                   make("reject", "write_irreversible", RuntimeError("card declined")),
                   make("wire", "write_irreversible", ToolError("lost", code="effect_outcome_unknown"))],
            model=ReplayProvider([{"content": "", "tool_calls": [
                {"id": n, "name": n, "arguments": {}} for n in ("read", "pay", "reject", "wire")]},
                {"content": "", "tool_calls": [{"id": "again", "name": "read", "arguments": {}}]}]),
        )

    outcome = await create_runtime(store=SqliteAgentStore.open_in_memory()).run(agent(), "Pay")
    assert (outcome["status"], outcome["reason"]) == ("failed", "max_turns")
    assert sorted(outcome["effects"], key=lambda e: e["call_id"]) == [
        {"call_id": "pay", "tool_name": "pay", "status": "committed"},
        {"call_id": "wire", "tool_name": "wire", "status": "unresolved"},
    ]
    assert "effects" not in await run_agent(agent(), "Pay")
