from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    create_otel_event_sink,
    create_runtime,
    define_agent,
    durable_flow,
    run_agent,
    tool,
)


async def test_subagent_foreground_parallel_approval_bubbling_and_otel_lineage() -> None:
    events: list[dict[str, Any]] = []
    otel_spans: list[dict[str, Any]] = []
    otel = create_otel_event_sink(on_span=otel_spans.append)
    timeline: list[str] = []
    approvals: list[dict[str, Any]] = []

    @tool(name="read_fast", description="Fast read")
    async def read_fast(_args: dict[str, Any]) -> str:
        timeline.append("fast:done")
        return "fast-ok"

    @tool(name="deploy_prod", description="Irreversible deploy", side_effect="write_irreversible")
    async def deploy_prod(_args: dict[str, Any]) -> str:
        timeline.append("deploy:executed")
        return "deployed-v1"

    async def defer_classifier(_inp: dict[str, Any]) -> dict[str, Any]:
        return {"decision": "defer", "reason": "needs signoff", "risk_hint": "prod"}

    fast_agent = define_agent(
        id="fast",
        description="Fast explorer",
        tools=[read_fast],
        model=ReplayProvider([
            {"content": "", "tool_calls": [{"id": "f1", "name": "read_fast", "arguments": {}}]},
            {"content": "FAST_RESULT", "tool_calls": []},
        ]),
    )
    reviewer_agent = define_agent(
        id="reviewer",
        description="Needs approval",
        tools=[deploy_prod],
        governance={"rules": [{"tool_pattern": "deploy_prod", "action": "auto_or_defer"}]},
        risk_classifier=defer_classifier,
        model=ReplayProvider([
            {"content": "", "tool_calls": [{"id": "d1", "name": "deploy_prod", "arguments": {}}]},
            {"content": "DEPLOYED_RESULT", "tool_calls": []},
        ]),
    )

    gate = asyncio.Event()

    async def on_child_approval(req: dict[str, Any]) -> dict[str, Any]:
        approvals.append(req)
        timeline.append("approval:requested")
        await gate.wait()
        return {"approved": True, "responder": "alice", "reason": "approved prod"}

    def parent_turn(req: dict[str, Any]) -> dict[str, Any]:
        if req["turn"] == 1:
            return {
                "content": "",
                "tool_calls": [
                    {"id": "sp-fast", "name": "spawn_agent", "arguments": {"agent_id": "fast", "prompt": "Inspect"}},
                    {"id": "sp-rev", "name": "spawn_agent", "arguments": {"agent_id": "reviewer", "prompt": "Ship"}},
                ],
            }
        outs = [m["content"] for m in req["turns"] if m["role"] == "tool"]
        return {"content": f"PARENTSUM:{'|'.join(outs)}", "tool_calls": []}

    def on_event(ev: dict[str, Any]) -> None:
        events.append(ev)
        otel(ev)

    parent = define_agent(
        id="orchestrator",
        subagents=[fast_agent, reviewer_agent],
        delegation={"max_concurrent": 4, "on_child_approval": on_child_approval},
        on_event=on_event,
        model=ReplayProvider([parent_turn, parent_turn]),
    )

    task = asyncio.create_task(run_agent(parent, "Coordinate", run_id="parent-py-1"))
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and not ("fast:done" in timeline and "approval:requested" in timeline):
        await asyncio.sleep(0.01)
    assert "fast:done" in timeline, f"fast sibling should finish without blocking: {timeline}"
    assert "approval:requested" in timeline
    gate.set()

    outcome = await task
    assert outcome["status"] == "completed"
    assert "FAST_RESULT" in outcome["output"] and "DEPLOYED_RESULT" in outcome["output"]
    assert len(approvals) == 1
    assert approvals[0]["parent_run_id"] == "parent-py-1"
    assert approvals[0]["parent_call_id"] == "sp-rev"

    parent_span = next(s for s in otel_spans if s["name"] == "ds.run" and s["attributes"]["ds.run_id"] == "parent-py-1")
    child_spans = [s for s in otel_spans if s["name"] == "ds.run" and s["attributes"].get("ds.parent_run_id") == "parent-py-1"]
    assert len(child_spans) == 2
    for cs in child_spans:
        assert cs["trace_id"] == parent_span["trace_id"]
        assert cs.get("parent_span_id")


async def test_subagent_background_notice_wait_cancel_and_resumable_send_to_agent() -> None:
    @tool(name="short_wait", description="Wait briefly")
    async def short_wait(_args: dict[str, Any]) -> str:
        await asyncio.sleep(0.04)
        return "waited"

    class SlowModel:
        async def complete(self, _req: dict[str, Any]) -> dict[str, Any]:
            await asyncio.sleep(2.0)
            return {"content": "NEVER", "tool_calls": []}

    bg_worker = define_agent(
        id="worker",
        description="Background worker",
        model=ReplayProvider([
            lambda req: {"content": f"BG_ECHO:{'FOLLOWUP' if 'Followup:' in req['state_turn'] else 'INITIAL'}", "tool_calls": []},
            lambda req: {"content": f"BG_ECHO:{'FOLLOWUP' if 'Followup:' in req['state_turn'] else 'INITIAL'}", "tool_calls": []},
        ]),
    )
    slow_worker = define_agent(id="slow", description="Slow worker", model=SlowModel())

    seen_reqs: list[dict[str, Any]] = []
    bg_run_id = ""

    def parent_turn(req: dict[str, Any]) -> dict[str, Any]:
        nonlocal bg_run_id
        seen_reqs.append(req)
        if req["turn"] == 1:
            return {
                "content": "",
                "tool_calls": [
                    {"id": "b1", "name": "spawn_agent", "arguments": {"agent_id": "worker", "prompt": "Do bg", "run_in_background": True}},
                    {"id": "b2", "name": "spawn_agent", "arguments": {"agent_id": "slow", "prompt": "Slow", "run_in_background": True}},
                ],
            }
        if req["turn"] == 2:
            msgs = [json.loads(m["content"]) for m in req["turns"] if m["role"] == "tool"]
            bg_run_id = msgs[0]["child_run_id"]
            slow_id = msgs[1]["child_run_id"]
            return {
                "content": "",
                "tool_calls": [
                    {"id": "y1", "name": "short_wait", "arguments": {}},
                    {"id": "c1", "name": "cancel_agent", "arguments": {"run_id": slow_id}},
                    {"id": "w1", "name": "wait_agents", "arguments": {"run_ids": [bg_run_id]}},
                ],
            }
        if req["turn"] == 3:
            return {
                "content": "",
                "tool_calls": [
                    {"id": "f1", "name": "send_to_agent", "arguments": {"child_run_id": bg_run_id, "message": "Followup: summary"}},
                ],
            }
        last_tool = [m for m in req["turns"] if m["role"] == "tool"][-1]
        return {"content": f"ALL_DONE:{last_tool['content']}", "tool_calls": []}

    parent = define_agent(
        id="leader",
        tools=[short_wait],
        subagents=[bg_worker, slow_worker],
        model=ReplayProvider([parent_turn] * 4),
    )
    outcome = await run_agent(parent, "Run background workflow")
    assert outcome["status"] == "completed"
    assert "BG_ECHO:FOLLOWUP" in outcome["output"]
    assert "[SUBAGENT_EVENT" in seen_reqs[2]["state_turn"]
    assert "BG_ECHO:INITIAL" in seen_reqs[2]["state_turn"]
    cancel_reply = next(m for m in seen_reqs[2]["turns"] if m["role"] == "tool" and m["call_id"] == "c1")
    assert json.loads(cancel_reply["content"])["cancelled"] is True


async def test_subagent_context_modes_and_tainted_memory_barrier() -> None:
    store = SqliteAgentStore.open_in_memory()
    await store.upsert_memory(
        {
            "tenant_id": "default",
            "agent_id": "parent-mem",
            "slot": "instructions",
            "name": "house_rule",
            "summary": "House rule",
            "body_markdown": "ALWAYS_USE_STRICT_TYPES",
            "pinned": True,
            "updated_by": "human",
            "now_ms": 1_000,
        }
    )

    child_observed: list[dict[str, Any]] = []
    child = define_agent(
        id="child",
        subagent_policy={"memory_policy": "inherit_pinned_readonly", "allow_memory_writes": True},
        model=ReplayProvider([
            lambda r: (child_observed.append(r), {"content": "child-ok", "tool_calls": []})[1],
            lambda r: (child_observed.append(r), {"content": "child-ok", "tool_calls": []})[1],
        ]),
    )

    @tool(name="prep", description="prep")
    async def prep(_args: dict[str, Any]) -> str:
        return "PREP_CONTEXT_TOKEN"

    def p_turn(req: dict[str, Any]) -> dict[str, Any]:
        if req["turn"] == 1:
            return {"content": "", "tool_calls": [{"id": "p1", "name": "prep", "arguments": {}}]}
        if req["turn"] == 2:
            return {
                "content": "",
                "tool_calls": [
                    {"id": "s1", "name": "spawn_agent", "arguments": {"agent_id": "child", "prompt": "Summary task", "context_mode": "inherit_summary"}},
                    {"id": "s2", "name": "spawn_agent", "arguments": {"agent_id": "child", "prompt": "Fork task", "context_mode": "fork_prefix"}},
                ],
            }
        return {"content": "parent-ok", "tool_calls": []}

    parent = define_agent(
        id="parent-mem",
        tools=[prep],
        subagents=[child],
        model=ReplayProvider([p_turn] * 3),
    )
    outcome = await run_agent(parent, "Untrusted", store=store, trigger_trust="untrusted_external")
    assert outcome["status"] == "completed"
    assert len(child_observed) == 2

    summary_req = next(r for r in child_observed if "Summary task" in r["state_turn"])
    fork_req = next(r for r in child_observed if "Fork task" in r["state_turn"])
    assert "ALWAYS_USE_STRICT_TYPES" in summary_req["system_knowledge"]
    assert "parent_task_summary" in summary_req["system_knowledge"]
    assert any("PREP_CONTEXT_TOKEN" in m.get("content", "") for m in fork_req["turns"])
    assert not any(t["name"] == "propose_memory" for t in summary_req["tools"])


async def test_durable_flow_run_spec_and_persistent_team_ask_peer() -> None:
    store = SqliteAgentStore.open_in_memory()
    step_calls = 0

    def step_turn(_req: dict[str, Any]) -> dict[str, Any]:
        nonlocal step_calls
        step_calls += 1
        return {"content": "FLOW_SPEC_OK", "tool_calls": [], "usage": {"input_tokens": 12, "output_tokens": 4}}

    spec_agent = define_agent(id="spec-worker", model=ReplayProvider([step_turn, step_turn]))
    first = await durable_flow(
        lambda ctx: ctx.run("step-a", spec_agent, "Do work"),
        store=store,
        provider=spec_agent.model,
        group_id="df-py-1",
    )
    assert first["output"] == "FLOW_SPEC_OK" and first["memo_hit"] is False
    second = await durable_flow(
        lambda ctx: ctx.run("step-a", spec_agent, "Do work"),
        store=store,
        provider=spec_agent.model,
        group_id="df-py-1",
    )
    assert second["output"] == "FLOW_SPEC_OK" and second["memo_hit"] is True
    assert step_calls == 1

    # Persistent Team on AgentRuntime: ask_peer -> ChildRuns suspend -> reviewer completes -> PM resumes
    runtime = create_runtime(store=store, poll_interval_s=0.01)
    peer_notices: list[str] = []
    pm_outcomes: list[dict[str, Any]] = []

    def rev_turn(req: dict[str, Any]) -> dict[str, Any]:
        if "async hello" in req["state_turn"]:
            peer_notices.append("got_async")
            return {"content": "ack", "tool_calls": []}
        return {"content": "REVIEW_APPROVED", "tool_calls": []}

    def pm_turn(req: dict[str, Any]) -> dict[str, Any]:
        if req["turn"] == 1:
            return {
                "content": "",
                "tool_calls": [
                    {"id": "m1", "name": "send_to_peer", "arguments": {"agent_id": "reviewer", "message": "async hello"}},
                    {"id": "a1", "name": "ask_peer", "arguments": {"agent_id": "reviewer", "question": "Approve launch?"}},
                ],
            }
        reply = next(m for m in req["turns"] if m["role"] == "tool" and m["call_id"] == "a1")
        return {"content": f"PM_FINAL:{reply['content']}", "tool_calls": []}

    reviewer = define_agent(id="reviewer", description="Reviewer", model=ReplayProvider([rev_turn, rev_turn]))
    pm = define_agent(
        id="pm",
        description="PM",
        tools=runtime.create_team_tools("pm", peers=[{"id": "reviewer"}]),
        on_event=lambda ev: pm_outcomes.append(ev) if ev["type"] == "run_finished" else None,
        model=ReplayProvider([pm_turn, pm_turn]),
    )
    pm_handle = runtime.mount(pm)
    runtime.mount(reviewer)

    await pm_handle.push_inbox(source="user", payload={"goal": "Launch"})
    await runtime.start()
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not pm_outcomes:
            await asyncio.sleep(0.015)
    finally:
        runtime.stop()

    assert len(pm_outcomes) == 1
    assert pm_outcomes[0]["status"] == "completed"
    assert "got_async" in peer_notices
