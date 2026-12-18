from __future__ import annotations

import asyncio
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    approval_resolution,
    create_otel_event_sink,
    create_runtime,
    define_agent,
    resume_agent,
    run_agent,
    stream_agent,
    tool,
)
from deepstrike.advanced import (
    FlowSuspendedError,
    count_tokens,
    durable_flow,
    host_compute_step_digest,
    host_merge_outbox_policy,
)

FIXTURE_PATH = Path(__file__).resolve().parents[3] / "fixtures" / "host_scenario_cases.json"
FIXTURES = json.loads(FIXTURE_PATH.read_text("utf-8"))


async def test_python_sdk_cross_language_host_scenarios() -> None:
    for sc in FIXTURES["scenarios"]:
        kind = sc["kind"]
        if kind == "tool_roundtrip":
            store = SqliteAgentStore.open_in_memory()
            exec_count = 0
            events: list[str] = []

            @tool(sc["tool"]["name"], sc["tool"]["name"], side_effect=sc["tool"]["side_effect"])
            async def _t(args: dict[str, Any]) -> str:
                nonlocal exec_count
                exec_count += 1
                return sc["tool"]["result"]

            def _t2(req: dict[str, Any]) -> dict[str, Any]:
                last_tool = [m for m in req["turns"] if m["role"] == "tool"][-1]
                assert last_tool["content"] == sc["tool"]["result"]
                return {"content": sc["final_output"], "tool_calls": []}

            agent = define_agent(
                id="scen-agent",
                model=ReplayProvider(
                    [
                        {
                            "content": "",
                            "tool_calls": [{"id": sc["call_id"], "name": sc["tool"]["name"], "arguments": sc["arguments"]}],
                        },
                        _t2,
                    ]
                ),
                tools=[_t],
            )
            out = await run_agent(agent, sc["goal"], store=store, on_event=lambda e: events.append(e["type"]))
            assert out["status"] == sc["expected_status"], sc["name"]
            assert out["output"] == sc["final_output"], sc["name"]
            assert exec_count == sc["expected_tool_exec_count"], sc["name"]
            for exp_ev in sc["expected_events"]:
                assert exp_ev in events, f"{sc['name']} missing {exp_ev}"

        elif kind == "defer_resume":
            store = SqliteAgentStore.open_in_memory()
            exec_count = 0

            @tool(sc["tool"]["name"], sc["tool"]["name"], side_effect=sc["tool"]["side_effect"])
            async def _d(args: dict[str, Any]) -> str:
                nonlocal exec_count
                exec_count += 1
                return sc["tool"]["result"]

            gov = {"rules": [{"tool_pattern": sc["tool"]["name"], "action": "defer"}]}
            agent = define_agent(
                id="scen-defer",
                model=ReplayProvider(
                    [
                        {
                            "content": "",
                            "tool_calls": [{"id": sc["call_id"], "name": sc["tool"]["name"], "arguments": sc["arguments"]}],
                        },
                        {"content": sc["final_output"], "tool_calls": []},
                    ]
                ),
                tools=[_d],
                governance=gov,
            )
            susp = await run_agent(agent, sc["goal"], store=store)
            assert susp["status"] == sc["expected_initial_status"], sc["name"]
            assert exec_count == 0
            done = await resume_agent(
                agent,
                run_id=susp["run_id"],
                snapshot=susp["snapshot"],
                suspension_id=susp["suspension_id"],
                resolution=approval_resolution(susp["suspension_kind"], approved=True, responder="ops"),
                store=store,
            )
            assert done["status"] == sc["expected_status"], sc["name"]
            assert done["output"] == sc["final_output"], sc["name"]
            assert exec_count == sc["expected_tool_exec_count"], sc["name"]

        elif kind == "journal_preseeded":
            store = SqliteAgentStore.open_in_memory()
            exec_count = 0
            args_sha = hashlib.sha256(
                json.dumps(sc["arguments"], sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            await store.begin_tool_effect(
                {
                    "tenant_id": "default",
                    "run_id": sc["run_id"],
                    "call_id": sc["call_id"],
                    "tool_name": sc["tool"]["name"],
                    "args_sha256": args_sha,
                    "side_effect": sc["tool"]["side_effect"],
                    "lease": None,
                    "now_ms": 1_767_800_000_000,
                }
            )
            if sc["preseed_status"] == "committed":
                await store.finish_tool_effect(
                    {
                        "tenant_id": "default",
                        "run_id": sc["run_id"],
                        "call_id": sc["call_id"],
                        "status": "committed",
                        "result_envelope_json": {
                            "kind": "inline",
                            "call_id": sc["call_id"],
                            "content": sc["preseed_envelope_content"],
                            "is_error": False,
                        },
                        "lease": None,
                        "now_ms": 1_767_800_000_010,
                    }
                )

            @tool(sc["tool"]["name"], sc["tool"]["name"], side_effect=sc["tool"]["side_effect"])
            async def _j(args: dict[str, Any]) -> str:
                nonlocal exec_count
                exec_count += 1
                return sc["tool"]["result"]

            def _j2(req: dict[str, Any]) -> dict[str, Any]:
                last_tool = [m for m in req["turns"] if m["role"] == "tool"][-1]
                assert bool(last_tool["is_error"]) is bool(sc["expected_tool_is_error"]), sc["name"]
                assert sc["expected_tool_contains"] in last_tool["content"], sc["name"]
                return {"content": sc["final_output"], "tool_calls": []}

            agent = define_agent(
                id="scen-journal",
                model=ReplayProvider(
                    [
                        {
                            "content": "",
                            "tool_calls": [{"id": sc["call_id"], "name": sc["tool"]["name"], "arguments": sc["arguments"]}],
                        },
                        _j2,
                    ]
                ),
                tools=[_j],
            )
            out = await run_agent(agent, sc["goal"], run_id=sc["run_id"], store=store)
            assert out["status"] == sc["expected_status"], sc["name"]
            assert out["output"] == sc["final_output"], sc["name"]
            assert exec_count == sc["expected_tool_exec_count"], sc["name"]

        elif kind == "cancel_mid_provider":
            cancel_ev = asyncio.Event()

            class _SlowModel:
                async def complete(self, req: dict[str, Any]) -> dict[str, Any]:
                    await asyncio.sleep(sc["provider_delay_ms"] / 1000.0)
                    return {"content": "late", "tool_calls": []}

            async def _trigger() -> None:
                await asyncio.sleep(sc["cancel_after_ms"] / 1000.0)
                cancel_ev.set()

            trig_task = asyncio.create_task(_trigger())
            try:
                out = await run_agent(
                    define_agent(id="scen-cancel", model=_SlowModel()),
                    sc["goal"],
                    cancel_event=cancel_ev,
                )
            finally:
                await trig_task
            assert out["status"] == sc["expected_status"], sc["name"]

        elif kind == "tool_timeout":
            @tool(
                sc["tool"]["name"],
                sc["tool"]["name"],
                side_effect=sc["tool"]["side_effect"],
                timeout_s=sc["tool"]["timeout_ms"] / 1000.0,
            )
            async def _slow(args: dict[str, Any]) -> str:
                await asyncio.sleep(sc["tool"]["delay_ms"] / 1000.0)
                return "done"

            def _to2(req: dict[str, Any]) -> dict[str, Any]:
                last_tool = [m for m in req["turns"] if m["role"] == "tool"][-1]
                assert bool(last_tool["is_error"]) is bool(sc["expected_tool_is_error"]), sc["name"]
                assert sc["expected_tool_contains"] in last_tool["content"], sc["name"]
                return {"content": sc["final_output"], "tool_calls": []}

            agent = define_agent(
                id="scen-timeout",
                model=ReplayProvider(
                    [
                        {
                            "content": "",
                            "tool_calls": [{"id": sc["call_id"], "name": sc["tool"]["name"], "arguments": sc["arguments"]}],
                        },
                        _to2,
                    ]
                ),
                tools=[_slow],
            )
            out = await run_agent(agent, sc["goal"])
            assert out["status"] == sc["expected_status"], sc["name"]
            assert out["output"] == sc["final_output"], sc["name"]


async def test_python_runtime_scheduler_immediate_wake_streaming_and_durable_flow() -> None:
    store = SqliteAgentStore.open_in_memory()
    merged = host_merge_outbox_policy({"default_batch_key": "custom-py"})
    assert merged["max_per_day"] == 2
    assert merged["max_per_hour"] == 1
    assert merged["default_batch_key"] == "custom-py"

    # stream_agent + OTel sink
    spans: list[dict[str, Any]] = []
    sink = create_otel_event_sink(tracer_name="ds.py.test", on_span=spans.append)

    @tool("ping", "ping")
    async def ping(args: dict[str, Any]) -> str:
        return "pong"

    stream_spec = define_agent(
        id="stream-py",
        model=ReplayProvider(
            [
                {"content": "", "tool_calls": [{"id": "sp1", "name": "ping", "arguments": {}}]},
                {"content": "done", "tool_calls": []},
            ]
        ),
        tools=[ping],
    )
    ev_types = [ev["type"] async for ev in stream_agent(stream_spec, "Ping", on_event=sink)]
    assert "tool_start" in ev_types and "run_finished" in ev_types
    assert any(s["name"] == "ds.run" for s in spans)
    assert any(s["name"] == "ds.tool.ping" for s in spans)

    # RuntimeScheduler immediate wake despite 2.0s poll interval
    woke_at = 0.0
    done_ev = asyncio.Event()

    class _WakeModel:
        async def complete(self, req: dict[str, Any]) -> dict[str, Any]:
            nonlocal woke_at
            woke_at = time.monotonic()
            done_ev.set()
            return {"content": "woke-fast", "tool_calls": []}

    runtime = create_runtime(store=store, poll_interval_s=2.0, max_concurrent_runs=2)
    h1 = runtime.mount(define_agent(id="sched-py", model=_WakeModel()))
    await runtime.start()
    try:
        pushed_at = time.monotonic()
        await h1.push_inbox(source="api", payload={"goal": "wake now"})
        await asyncio.wait_for(done_ev.wait(), timeout=1.0)
        assert (woke_at - pushed_at) < 0.25
    finally:
        runtime.stop()

    # durable_flow digest + FlowSuspendedError
    d1 = host_compute_step_digest({"step_key": "s1", "prompt": "go", "tools": [], "governance": {}})
    d2 = host_compute_step_digest(
        {
            "step_key": "s1",
            "prompt": "go",
            "tools": [{"name": "deploy", "description": "d", "parameters": {}}],
            "governance": {},
        }
    )
    assert d1 != d2

    @tool("deploy", "deploy", side_effect="write_irreversible")
    async def deploy(args: dict[str, Any]) -> str:
        return "ok"

    with pytest.raises(FlowSuspendedError):
        await durable_flow(
            lambda flow: flow.agent(
                "step-1",
                "Deploy",
                tools=[deploy],
                governance={"rules": [{"tool_pattern": "deploy", "action": "defer"}]},
            ),
            store=store,
            provider=ReplayProvider(
                [{"content": "", "tool_calls": [{"id": "fs1", "name": "deploy", "arguments": {}}]}]
            ),
            group_id="py-flow-susp",
        )


async def test_run_agent_untrusted_trigger_marks_the_run_tainted() -> None:
    seen: list[tuple[str, bool]] = []

    # Reversible, so the taint guard (a floor for irreversible and sensitive tools) leaves the call
    # to the classifier, whose input is what this test checks.
    @tool(name="send", description="send", side_effect="write_reversible")
    async def send(_args: dict[str, Any]) -> str:
        return "sent"

    async def classifier(inp: dict[str, Any]) -> dict[str, Any]:
        seen.append((inp["trigger_trust"], inp["tainted"]))
        return {"decision": "allow"}

    agent = define_agent(
        id="trust",
        model=ReplayProvider(
            [
                {"content": "", "tool_calls": [{"id": "s1", "name": "send", "arguments": {}}]},
                {"content": "done"},
                {"content": "", "tool_calls": [{"id": "s2", "name": "send", "arguments": {}}]},
                {"content": "done"},
            ]
        ),
        tools=[send],
        governance={"rules": [{"tool_pattern": "send", "action": "auto_or_defer"}]},
        risk_classifier=classifier,
    )
    assert (await run_agent(agent, "Reply to this email.", trigger_trust="untrusted_external"))["status"] == "completed"
    assert (await run_agent(agent, "Reply to the boss."))["status"] == "completed"
    assert seen == [("untrusted_external", True), ("trusted", False)]


async def test_runtime_scheduler_reports_background_failures_to_on_error() -> None:
    store = SqliteAgentStore.open_in_memory()
    errors: list[tuple[str, dict[str, Any]]] = []

    class Down:
        async def complete(self, _request: dict[str, Any]) -> dict[str, Any]:
            raise RuntimeError("model down")

    def refuse(_msg: dict[str, Any]) -> None:
        raise RuntimeError("smtp refused")

    runtime = create_runtime(store=store, poll_interval_s=0.01, on_error=lambda err, info: errors.append((str(err), info)))
    handle = runtime.mount(define_agent(id="flaky", model=Down(), deliver=refuse))
    await store.enqueue_outbox(
        {
            "tenant_id": "default",
            "agent_id": "flaky",
            "run_id": None,
            "channel": "email",
            "priority": "high",
            "dedupe_key": None,
            "subject": "s",
            "body": "b",
            "policy": host_merge_outbox_policy({}),
            "now_ms": int(time.time() * 1000),
        }
    )
    await handle.push_inbox(source="user", payload={"goal": "hi"})
    await runtime.start()
    deadline = time.monotonic() + 5
    phases = lambda: {info["phase"] for _, info in errors}  # noqa: E731
    while time.monotonic() < deadline and not {"run", "deliver"} <= phases():
        await asyncio.sleep(0.01)
    runtime.stop()
    run = next(((m, i) for m, i in errors if i["phase"] == "run"), None)
    assert run is not None, errors
    assert "model down" in run[0] and run[1]["agent_id"] == "flaky"
    delivery = next((i for m, i in errors if i["phase"] == "deliver" and m == "smtp refused"), None)
    assert delivery is not None and delivery["message_id"]


async def test_count_tokens_effect_id_poll_control_and_memory_proposal() -> None:
    assert count_tokens("") == 0
    short_cnt = count_tokens("hello world")
    long_cnt = count_tokens("hello world " * 20)
    assert short_cnt > 0 and long_cnt > short_cnt

    @tool(name="ping", description="ping")
    async def ping(_args: dict[str, Any]) -> str:
        return "pong"

    seen_requests: list[dict[str, Any]] = []
    raw_events: list[dict[str, Any]] = []
    otel_spans: list[dict[str, Any]] = []
    otel = create_otel_event_sink(on_span=otel_spans.append)
    polled = False

    def poll_control(_info: dict[str, Any]) -> list[dict[str, Any]]:
        nonlocal polled
        if not polled:
            polled = True
            return [{"cmd": "inject_notice", "text": "PY_MID_NOTICE"}]
        return []

    def script_turn(req: dict[str, Any]) -> dict[str, Any]:
        seen_requests.append(req)
        if req["turn"] == 1:
            return {"content": "", "tool_calls": [{"id": "p1", "name": "ping", "arguments": {}}]}
        return {"content": "done", "tool_calls": [], "usage": {"input_tokens": 9, "output_tokens": 2}}

    def on_event(ev: dict[str, Any]) -> None:
        raw_events.append(ev)
        otel(ev)

    outcome = await run_agent(
        define_agent(
            id="hooks-py",
            tools=[ping],
            model=ReplayProvider([script_turn, script_turn], stream_deltas=True),
        ),
        "Ping",
        on_event=on_event,
        poll_control=poll_control,
    )
    assert outcome["status"] == "completed"
    assert len(seen_requests) == 2
    assert "PY_MID_NOTICE" in seen_requests[1]["state_turn"]

    called1 = next(e for e in raw_events if e["type"] == "provider_called" and e["turn"] == 1)
    delta1 = next(e for e in raw_events if e["type"] == "provider_delta" and e["turn"] == 1)
    result1 = next(e for e in raw_events if e["type"] == "provider_result" and e["turn"] == 1)
    assert called1["effect_id"] and called1["effect_id"] == delta1["effect_id"] == result1["effect_id"]
    p_span1 = next(s for s in otel_spans if s["name"] == "ds.provider.complete" and s["attributes"]["ds.turn"] == 1)
    assert p_span1["attributes"]["ds.effect_id"] == called1["effect_id"]

    # on_memory_proposal + resource_op_start/end + ds.resource.propose_memory
    store = SqliteAgentStore.open_in_memory()
    proposals: list[dict[str, Any]] = []
    modes = ["reject", "external", "persist"]
    w_requests: list[dict[str, Any]] = []
    w_events: list[dict[str, Any]] = []
    w_spans: list[dict[str, Any]] = []
    w_otel = create_otel_event_sink(on_span=w_spans.append)

    async def on_memory_proposal(proposal: dict[str, Any]) -> dict[str, Any]:
        proposals.append(proposal)
        mode = modes.pop(0)
        if mode == "reject":
            return {"accepted": False, "message": "deferred in python host"}
        if mode == "external":
            return {"accepted": True, "persist": False, "record_id": "ext-py-1", "message": "externalized"}
        return {"accepted": True}

    def w_turn(req: dict[str, Any]) -> dict[str, Any]:
        w_requests.append(req)
        if req["turn"] == 1:
            return {
                "content": "",
                "tool_calls": [
                    {
                        "id": f"pm-{len(w_requests)}",
                        "name": "propose_memory",
                        "arguments": {
                            "slot": "preferences",
                            "name": "tone",
                            "summary": "Be concise",
                            "content": "Concise answers only.",
                        },
                    }
                ],
            }
        return {"content": "noted", "tool_calls": []}

    def on_w_event(ev: dict[str, Any]) -> None:
        w_events.append(ev)
        w_otel(ev)

    rt = create_runtime(store=store)
    handle = rt.mount(
        define_agent(
            id="mem-hook-py",
            model=ReplayProvider([w_turn] * 6),
            on_event=on_w_event,
            on_memory_proposal=on_memory_proposal,
        )
    )
    for idx in range(3):
        await handle.push_inbox(source="user", payload={"goal": f"Mem {idx}"})
        tick = await handle.tick_once()
        assert tick["outcome"]["status"] == "completed"

    assert len(proposals) == 3
    replies = [next(m["content"] for m in r["turns"] if m["role"] == "tool") for r in w_requests if r["turn"] == 2]
    assert "deferred in python host" in replies[0]
    assert "ext-py-1" in replies[1] and "externalized" in replies[1]
    assert "memory persisted" in replies[2]

    stored = await store.search_memory("default", "mem-hook-py", "", 10)
    assert len(stored) == 1 and stored[0]["name"] == "tone"
    assert any(e["type"] == "resource_op_start" and e["op"] == "propose_memory" for e in w_events)
    assert any(e["type"] == "resource_op_end" and e["op"] == "propose_memory" and not e["is_error"] for e in w_events)
    assert any(s["name"] == "ds.resource.propose_memory" for s in w_spans)
