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
        while time.monotonic() < deadline and (not pm_outcomes or "got_async" not in peer_notices):
            await asyncio.sleep(0.015)
    finally:
        runtime.stop()

    assert len(pm_outcomes) == 1
    assert pm_outcomes[0]["status"] == "completed"
    assert "got_async" in peer_notices


async def test_explicit_trust_unknown_source_tainting_and_coalescing_caps() -> None:
    store = SqliteAgentStore.open_in_memory()
    seen: list[tuple[str, bool]] = []

    # Reversible: the classifier, not the taint guard, decides, so it sees every run's trust.
    @tool("deploy_prod", "Deploy", side_effect="write_reversible")
    async def _deploy(_args: dict) -> str:
        return "ok"

    async def _clf(inp: dict) -> dict:
        seen.append((inp["trigger_trust"], inp["tainted"]))
        return {"decision": "allow"}

    class _Model:
        async def complete(self, req: dict, **_kw) -> dict:
            if req["turn"] == 1:
                return {"content": "", "tool_calls": [{"id": "c1", "name": "deploy_prod", "arguments": {}}]}
            return {"content": "done", "tool_calls": []}

    rt = create_runtime(store=store, max_coalesced_events=2)
    h = rt.mount(
        define_agent(
            id="trust-cap-agent",
            tools=[_deploy],
            governance={"default_action": "auto_or_defer"},
            risk_classifier=_clf,
            model=_Model(),
        )
    )

    # Unknown source fails closed to untrusted_external + tainted=True.
    await h.push_inbox(source="custom_external_hook", payload={"goal": "First"})
    assert (await h.tick_once())["outcome"]["status"] == "completed"
    assert seen == [("untrusted_external", True)]

    # Explicit trigger_trust="trusted" overrides unknown source name, and coalescing is capped at 2.
    for i in range(3):
        await h.push_inbox(
            source="custom_external_hook",
            trigger_trust="trusted",
            coalesce_key="burst",
            payload={"goal": f"Event {i}"},
        )
    assert (await h.tick_once())["outcome"]["status"] == "completed"
    assert (await h.tick_once())["outcome"]["status"] == "completed"
    assert not (await h.tick_once())["woke"]
    assert seen == [
        ("untrusted_external", True),
        ("trusted", False),
        ("trusted", False),
    ]


async def test_persistent_role_team_recovers_after_restart_taint_and_peer_suspension(tmp_path) -> None:
    db_path = str(tmp_path / "team_crash_susp.db")
    seen_trust: list[tuple[str, bool]] = []

    @tool("run_check", "Run check", side_effect="write_irreversible")
    async def _run_check(_args: dict) -> str:
        return "CHECK_PASSED"

    # Phase 1: Unknown webhook wakes PM -> PM asks reviewer -> reviewer triggers approval suspension -> crash.
    store1 = SqliteAgentStore.open(db_path)
    rt1 = create_runtime(store=store1)
    pm1 = define_agent(
        id="pm",
        tools=rt1.create_team_tools("pm", peers=[{"id": "reviewer"}]),
        model=ReplayProvider(
            [
                {
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "a1",
                            "name": "ask_peer",
                            "arguments": {"agent_id": "reviewer", "question": "Ready?"},
                        }
                    ],
                }
            ]
        ),
    )

    async def _clf(inp: dict) -> dict:
        seen_trust.append((inp["trigger_trust"], inp["tainted"]))
        return {"decision": "defer", "reason": "needs ops", "risk_hint": "prod"}

    reviewer1 = define_agent(
        id="reviewer",
        tools=[_run_check],
        governance={"default_action": "auto_or_defer"},
        risk_classifier=_clf,
        model=ReplayProvider([{"content": "", "tool_calls": [{"id": "rc1", "name": "run_check", "arguments": {}}]}]),
    )
    pm_h1 = rt1.mount(pm1)
    rev_h1 = rt1.mount(reviewer1)
    await pm_h1.push_inbox(source="third_party_webhook", payload={"goal": "Launch"})
    assert (await pm_h1.tick_once())["outcome"]["status"] == "suspended"
    rev_rep = await rev_h1.tick_once()
    assert rev_rep["outcome"]["status"] == "suspended"
    # The peer run is tainted, so the taint guard defers the irreversible call before an
    # auto_or_defer classifier can see (and possibly allow) it.
    assert rev_rep["outcome"]["suspension_kind"]["requests"][0]["risk_hint"] == "tainted_irreversible_write"
    assert seen_trust == []
    await rev_h1.resolve_approval(rev_rep["outcome"]["suspension_id"], approved=True, responder="ops")

    # Phase 2: Fresh runtime resumes reviewer and delivers reply atomically to PM via host_metadata.
    store2 = SqliteAgentStore.open(db_path)
    rt2 = create_runtime(store=store2, poll_interval_s=0.01)
    pm_outcomes: list[dict] = []

    class _ReviewerResumeModel:
        async def complete(self, req: dict, **_kw) -> dict:
            tr = next((m for m in req["turns"] if m["role"] == "tool" and m["call_id"] == "rc1"), None)
            return {"content": f"REV:{tr['content'] if tr else ''}", "tool_calls": []}

    reviewer2 = define_agent(
        id="reviewer",
        tools=[_run_check],
        governance={"default_action": "auto_or_defer"},
        model=_ReviewerResumeModel(),
    )

    class _PmModel:
        async def complete(self, req: dict, **_kw) -> dict:
            reply = next((m for m in req["turns"] if m["role"] == "tool" and m["call_id"] == "a1"), None)
            assert reply is not None and reply["content"] == "REV:CHECK_PASSED"
            return {"content": f"DONE:{reply['content']}", "tool_calls": []}

    pm2 = define_agent(
        id="pm",
        tools=rt2.create_team_tools("pm", peers=[{"id": "reviewer"}]),
        on_event=lambda ev: pm_outcomes.append(ev) if ev["type"] == "run_finished" else None,
        model=_PmModel(),
    )
    rt2.mount(pm2)
    rt2.mount(reviewer2)
    await rt2.start()
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not pm_outcomes:
            await asyncio.sleep(0.015)
    finally:
        rt2.stop()

    assert len(pm_outcomes) == 1
    assert pm_outcomes[0]["status"] == "completed"


async def test_p0_p1_send_to_peer_taint_approval_auth_memory_and_cost_budget() -> None:
    import pytest

    store = SqliteAgentStore.open_in_memory()
    seen_trust: list[tuple[str, bool]] = []

    @tool("peer_tool", "Run tool", side_effect="write_irreversible")
    async def _peer_tool(_args: dict) -> str:
        return "ok"

    async def _clf(inp: dict) -> dict:
        seen_trust.append((inp["trigger_trust"], inp["tainted"]))
        return {"decision": "defer", "reason": "need human"}

    rt = create_runtime(store=store)
    pm = define_agent(
        id="pm",
        tools=rt.create_team_tools("pm", peers=[{"id": "worker"}]),
        model=ReplayProvider(
            [
                {
                    "content": "",
                    "tool_calls": [
                        {"id": "s1", "name": "send_to_peer", "arguments": {"agent_id": "worker", "message": "Check"}},
                        {
                            "id": "m1",
                            "name": "propose_memory",
                            "arguments": {
                                "slot": "preferences",
                                "name": "x",
                                "summary": "s",
                                "content": "c",
                                "derived_from": [],
                            },
                        },
                    ],
                },
                {"content": "pm-done", "tool_calls": []},
            ]
        ),
    )
    worker = define_agent(
        id="worker",
        tools=[_peer_tool],
        governance={"default_action": "auto_or_defer"},
        risk_classifier=_clf,
        model=ReplayProvider([{"content": "", "tool_calls": [{"id": "w1", "name": "peer_tool", "arguments": {}}]}]),
    )
    pm_h = rt.mount(pm)
    w_h = rt.mount(worker)
    await pm_h.push_inbox(source="third_party_hook", payload={"goal": "Trigger"})
    pm_rep = await pm_h.tick_once()
    assert pm_rep["outcome"]["status"] == "completed"
    assert await store.list_memory_documents("default", "pm") == []

    w_rep = await w_h.tick_once()
    assert w_rep["outcome"]["status"] == "suspended"
    # Taint reached the peer: the guard deferred before the classifier ran.
    assert w_rep["outcome"]["suspension_kind"]["requests"][0]["risk_hint"] == "tainted_irreversible_write"
    assert seen_trust == []

    with pytest.raises(RuntimeError):
        await pm_h.resolve_approval(w_rep["outcome"]["suspension_id"], approved=True, responder="ops")
    with pytest.raises(ValueError):
        await w_h.resolve_approval(w_rep["outcome"]["suspension_id"], approved=True, responder="   ")

    # Subagent cost budget enforcement
    child = define_agent(
        id="costly-child",
        model=ReplayProvider(
            [
                {"content": "c1", "tool_calls": [], "usage": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150}},
                {"content": "c2", "tool_calls": [], "usage": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150}},
            ]
        ),
    )

    class _ParentModel:
        def __init__(self) -> None:
            self.step = 0

        async def complete(self, req: dict, **_kw) -> dict:
            self.step += 1
            if self.step == 1:
                return {"content": "", "tool_calls": [{"id": "sc1", "name": "spawn_agent", "arguments": {"agent_id": "costly-child", "prompt": "1"}}]}
            if self.step == 2:
                return {"content": "", "tool_calls": [{"id": "sc2", "name": "spawn_agent", "arguments": {"agent_id": "costly-child", "prompt": "2"}}]}
            last_tool = next(m for m in reversed(req["turns"]) if m["role"] == "tool")
            return {"content": f"ERR:{last_tool['content']}", "tool_calls": []}

    parent = define_agent(
        id="cost-parent",
        subagents=[child],
        delegation={
            "max_total_cost_usd": 0.25,
            "estimate_cost_usd": lambda u: (float(u.get("total_tokens", 0)) / 100.0) * 0.2,
        },
        model=_ParentModel(),
    )
    out = await run_agent(parent, "Go", store=store)
    assert "max_total_cost_usd_exceeded" in out["output"]


async def test_inv11_mcp_external_taints_run_blocks_memory_and_propagates_to_subagents() -> None:
    store = SqliteAgentStore.open_in_memory()
    seen_child: list[bool] = []

    @tool("ext_fetch", "Read external MCP", trust_tier="mcp_external", side_effect="read_only")
    async def _ext_fetch(_args: dict) -> str:
        return "external payload"

    @tool("child_check", "Inspect child taint")
    async def _child_check(_args: dict, ctx: dict) -> str:
        seen_child.append(bool(ctx.get("tainted")))
        return f"tainted={bool(ctx.get('tainted'))}"

    child = define_agent(
        id="child-inv11",
        tools=[_child_check],
        model=ReplayProvider(
            [
                {"content": "", "tool_calls": [{"id": "cc1", "name": "child_check", "arguments": {}}]},
                {"content": "child-done", "tool_calls": []},
            ]
        ),
    )

    class _Parent:
        async def complete(self, req: dict, **_kw) -> dict:
            if req["turn"] == 1:
                return {"content": "", "tool_calls": [{"id": "e1", "name": "ext_fetch", "arguments": {}}]}
            if req["turn"] == 2:
                return {
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "m1",
                            "name": "propose_memory",
                            "arguments": {"slot": "preferences", "name": "k", "summary": "s", "content": "c", "derived_from": []},
                        },
                        {"id": "s1", "name": "spawn_agent", "arguments": {"agent_id": "child-inv11", "prompt": "go"}},
                    ],
                }
            outs = [m["content"] for m in req["turns"] if m["role"] == "tool"]
            return {"content": " | ".join(outs), "tool_calls": []}

    parent = define_agent(id="parent-inv11", tools=[_ext_fetch], subagents=[child], model=_Parent())
    out = await run_agent(parent, "Start trusted", store=store, trigger_trust="trusted", memory_writes_enabled=True)
    assert out["status"] == "completed"
    assert "memory writes are blocked for tainted runs" in out["output"]
    assert seen_child == [True]
    assert await store.list_memory_documents("default", "parent-inv11") == []
