from __future__ import annotations

import asyncio
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    FlowSuspendedError,
    ReplayProvider,
    SqliteAgentStore,
    approval_resolution,
    create_otel_event_sink,
    create_runtime,
    define_agent,
    durable_flow,
    host_compute_step_digest,
    host_merge_outbox_policy,
    resume_agent,
    run_agent,
    stream_agent,
    tool,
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
