from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    AgentSpec,
    AlwaysOnWorker,
    LeaseLostError,
    ReplayProvider,
    SqliteAgentStore,
    SubagentCoordinator,
    create_otel_event_sink,
    create_runtime,
    define_agent,
    durable_flow,
    host_plan_memory,
    host_plan_subagent,
    run_agent,
    tool,
)


def test_shared_memory_plans_through_python_binding() -> None:
    path = Path(__file__).resolve().parents[3] / "fixtures" / "memory_plan_cases.json"
    for case in json.loads(path.read_text(encoding="utf-8")):
        assert host_plan_memory(case["input"]) == case["expected"], case["name"]


def test_shared_subagent_plans_through_python_binding() -> None:
    path = Path(__file__).resolve().parents[3] / "fixtures" / "subagent_plan_cases.json"
    for case in json.loads(path.read_text(encoding="utf-8")):
        assert host_plan_subagent(case["input"]) == case["expected"], case["name"]


def test_subagent_memory_counts_utf8_bytes_and_notices_count_unicode_scalars() -> None:
    knowledge = host_plan_subagent({
        "op": "knowledge", "index_memory": True,
        "own": [{"id": "1", "slot": "note", "name": "a", "pinned": True, "body_markdown": "🌐" * 4096}],
        "shared": [{"id": "2", "slot": "note", "name": "b", "pinned": True, "body_markdown": "x", "summary": "overflow"}],
    })
    own, shared = knowledge["initial_knowledge"]
    assert own["key"] == "memory:note:a" and own["pinned"] and own["content"].endswith("🌐" * 4096)
    assert shared == {
        "key": "shared_memory:note:b", "pinned": False,
        "content": "[SHARED_MEMORY name=b kind=note view=summary]\noverflow",
    }
    assert knowledge["memory_index"] == []
    notice = host_plan_subagent({
        "op": "notice", "run_id": "r", "agent_id": "a", "status": "completed", "detail": "🌐" * 601,
    })
    assert notice["text"] == "[SUBAGENT_EVENT run_id=r agent_id=a status=completed] " + "🌐" * 600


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
                    {"id": "w1", "name": "wait_agents", "arguments": {"run_ids": [bg_run_id, slow_id]}},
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


async def test_subagent_memory_with_custom_store_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    from datetime import datetime

    store = SqliteAgentStore.open_in_memory()

    async def documents(_tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        if agent_id == "child":
            return [
                {"id": "a", "slot": "instructions", "name": "own", "pinned": True,
                 "body_markdown": "OWN_RULE", "updated_at": datetime(2026, 1, 1)},
                {"id": "b", "slot": "instructions", "name": "index", "pinned": False,
                 "summary": "OWN_INDEX", "body_markdown": b"NOT_INLINE"},
            ]
        assert agent_id == "team"
        return [
            {"id": "c", "slot": "instructions", "name": "shared", "pinned": True,
             "body_markdown": "TEAM_RULE", "etag": b"version"},
            {"pinned": False, "summary": "PRIVATE_INDEX"},
        ]

    monkeypatch.setattr(store, "list_memory_documents", documents)
    model = ReplayProvider([{"content": "ok", "tool_calls": []}])
    child = define_agent(id="child", model=model, subagent_policy={"memory_policy": "own_namespace"})
    coord = SubagentCoordinator(
        agents=[child], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"shared_memory_agent_id": "team"},
    )
    result = await coord.spawn(agent_id="child", prompt="Check", parent_call_id="c1")
    assert result["status"] == "completed", result
    knowledge = model.recorded_requests[0]["system_knowledge"]
    assert "OWN_RULE" in knowledge and "TEAM_RULE" in knowledge and "OWN_INDEX" in knowledge
    assert "NOT_INLINE" not in knowledge and "PRIVATE_INDEX" not in knowledge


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


async def _defer_signoff(_inp: dict[str, Any]) -> dict[str, Any]:
    return {"decision": "defer", "reason": "signoff", "risk_hint": "prod"}


async def test_inv11_send_to_agent_inherits_taint_of_the_run_it_continues() -> None:
    seen_taint: list[bool] = []

    @tool("ext_fetch", "Read external MCP", trust_tier="mcp_external", side_effect="read_only")
    async def _ext_fetch(_args: dict) -> str:
        return "external payload"

    @tool("probe", "Inspect taint")
    async def _probe(_args: dict, ctx: dict) -> str:
        seen_taint.append(bool(ctx.get("tainted")))
        return "probed"

    class _Reader:
        async def complete(self, req: dict, **_kw) -> dict:
            follow_up = "Followup" in req["state_turn"]
            tool_ids = [m.get("call_id") for m in req["turns"] if m["role"] == "tool"]
            if not follow_up and not tool_ids:
                return {"content": "", "tool_calls": [{"id": "x1", "name": "ext_fetch", "arguments": {}}]}
            if follow_up and "p1" not in tool_ids:
                return {"content": "", "tool_calls": [{"id": "p1", "name": "probe", "arguments": {}}]}
            return {"content": "FOLLOWED_UP" if follow_up else "READ_DONE", "tool_calls": []}

    worker = define_agent(id="reader", tools=[_ext_fetch, _probe], model=_Reader())
    # The parent never reads the first result through a tool, so nothing marks the coordinator.
    coord = SubagentCoordinator(agents=[worker], parent_run_id="p-send", parent_agent_id="lead")
    first = await coord.spawn(agent_id="reader", prompt="Read it", parent_call_id="c1", run_in_background=True)
    second = await coord.send_to_child(
        child_run_id=first["child_run_id"], message="Followup: go on", parent_call_id="c2"
    )

    assert second["status"] == "completed", second
    assert coord.get_child(first["child_run_id"]).tainted is True
    assert coord.get_child(second["child_run_id"]).tainted is True
    assert seen_taint == [True]
    assert coord.children_tainted([second["child_run_id"]])


async def test_inv12_resumed_child_is_completed_accounted_and_keeps_history() -> None:
    store = SqliteAgentStore.open_in_memory()

    @tool(name="deploy_prod", description="Irreversible deploy", side_effect="write_irreversible")
    async def _deploy(_args: dict[str, Any]) -> str:
        return "deployed"

    class _Deployer:
        async def complete(self, req: dict, **_kw) -> dict:
            if "Followup" in req["state_turn"]:
                return {"content": "FOLLOW_OK", "tool_calls": [], "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10}}
            if not any(m["role"] == "tool" for m in req["turns"]):
                return {
                    "content": "",
                    "tool_calls": [{"id": "d1", "name": "deploy_prod", "arguments": {}}],
                    "usage": {"input_tokens": 20, "output_tokens": 10, "total_tokens": 30},
                }
            return {"content": "DEPLOY_DONE", "tool_calls": [], "usage": {"input_tokens": 10, "output_tokens": 10, "total_tokens": 20}}

    deployer = define_agent(
        id="deployer",
        tools=[_deploy],
        governance={"rules": [{"tool_pattern": "deploy_prod", "action": "auto_or_defer"}]},
        risk_classifier=_defer_signoff,
        model=_Deployer(),
    )
    coord = SubagentCoordinator(
        agents=[deployer],
        parent_run_id="p-resume",
        parent_agent_id="lead",
        store=store,
        delegation={"max_concurrent": 1},
    )
    suspended = await coord.spawn(agent_id="deployer", prompt="Ship it", parent_call_id="c1")
    assert suspended["status"] == "suspended", suspended
    child_id = suspended["child_run_id"]
    assert (await coord.wait_children([child_id]))["results"][child_id] == suspended
    group = await store.get_run_group("default", coord.group_id)
    assert int(group["runs_active"]) == 1

    resumed = await coord.resume_child_approval(
        suspended["child_run_id"], suspended["suspension_id"], {"approved": True, "responder": "alice"}
    )
    assert resumed["status"] == "completed", resumed
    assert resumed["output"] == "DEPLOY_DONE"
    assert (await coord.wait_children([child_id]))["results"][child_id] == resumed

    group = await store.get_run_group("default", coord.group_id)
    assert int(group["runs_active"]) == 0, "the resumed run frees its group slot"
    assert int(group["tokens_used"]) == 50, "the resumed run's cumulative usage is charged once"

    rec = coord.get_child(suspended["child_run_id"])
    assert any(m["role"] == "user" and m["content"] == "Ship it" for m in rec.history), rec.history
    follow = await coord.send_to_child(
        child_run_id=suspended["child_run_id"], message="Followup", parent_call_id="c2"
    )
    assert follow["status"] == "completed", follow
    group = await store.get_run_group("default", coord.group_id)
    assert int(group["runs_active"]) == 0


def _approval_worker(
    agent_id: str = "deployer", *, calls: list[str] | None = None, call_ids: tuple[str, ...] = ("d1",),
) -> AgentSpec:
    @tool(name="deploy_prod", description="Deploy", side_effect="write_irreversible")
    async def _deploy(_args: dict[str, Any], ctx: dict[str, Any]) -> str:
        if calls is not None:
            calls.append(ctx["call_id"])
        return "ok"

    turns = [
        {
            "content": "",
            "tool_calls": [{"id": call_id, "name": "deploy_prod", "arguments": {}}],
            "usage": {"input_tokens": 20, "output_tokens": 10, "total_tokens": 30},
        }
        for call_id in call_ids
    ]
    return define_agent(
        id=agent_id,
        tools=[_deploy],
        governance={"rules": [{"tool_pattern": "deploy_prod", "action": "auto_or_defer"}]},
        risk_classifier=_defer_signoff,
        model=ReplayProvider([*turns, {"content": "done", "tool_calls": []}]),
    )


@pytest.mark.parametrize("persistent", [False, True])
async def test_child_approval_is_single_use_and_bound_to_the_exact_round(persistent: bool) -> None:
    store = SqliteAgentStore.open_in_memory() if persistent else None
    calls = []
    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls, call_ids=("x", "y"))],
        parent_run_id="p", parent_agent_id="lead", store=store,
    )
    first = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    rid = first["child_run_id"]
    decision = {"approved": True, "responder": "alice"}
    first_sid = first["suspension_id"]
    for invalid in (
        {"per_call": {"y": True}},
        {"per_call": {"x": {"approved": "false"}}},
        {"per_call": {"x": None}},
        {"approved": "false"},
        {"responder": " "},
    ):
        with pytest.raises(ValueError):
            await coord.resume_child_approval(rid, first_sid, {**decision, **invalid})
        assert (await coord.wait_children([rid]))["results"][rid] == first
        assert calls == []
    # Neither a mutated response nor reuse of its id may approve the next call.
    first["requests"][0]["call_id"] = "y"
    waited = (await coord.wait_children([rid]))["results"][rid]
    assert waited["requests"][0]["call_id"] == "x"
    waited["requests"].clear()
    assert (await coord.wait_children([rid]))["results"][rid]["requests"][0]["call_id"] == "x"
    second, duplicate = await asyncio.gather(
        coord.resume_child_approval(rid, first_sid, decision),
        coord.resume_child_approval(rid, first_sid, decision),
        return_exceptions=True,
    )
    assert isinstance(duplicate, RuntimeError) and "child_not_suspended" in str(duplicate)
    assert calls == ["x"] and second["status"] == "suspended"
    assert second["requests"][0]["call_id"] == "y" and second["suspension_id"] != first_sid
    with pytest.raises(RuntimeError, match="stale_child_approval"):
        await coord.resume_child_approval(rid, first_sid, decision)
    assert calls == ["x"] and (await coord.wait_children([rid]))["results"][rid] == second
    second["requests"].clear()
    assert (await coord.wait_children([rid]))["results"][rid]["requests"][0]["call_id"] == "y"
    terminal = await coord.resume_child_approval(rid, second["suspension_id"], decision)
    assert terminal["status"] == "completed" and calls == ["x", "y"]
    if store is not None:
        group = await store.get_run_group("default", coord.group_id)
        assert group["runs_active"] == 0 and group["tokens_used"] == 60


@pytest.mark.parametrize("automatic", [False, True])
async def test_group_cancellation_blocks_child_approval(automatic: bool) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []

    async def approve(_request: dict) -> dict:
        assert await store.cancel_run_group("default", coord.group_id, "stop", 100) == 1
        return {"approved": True, "responder": "alice"}

    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"on_child_approval": approve if automatic else None},
    )
    result = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    if not automatic:
        result = await coord.resume_child_approval(result["child_run_id"], result["suspension_id"], await approve({}))
    assert result["status"] == "cancelled" and result["error"] == "group_cancelled"
    assert calls == []
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


@pytest.mark.parametrize("cancel", [False, True])
async def test_losing_a_store_approval_claim_never_settles_another_owner(cancel: bool) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []
    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
    )
    first = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    rid = first["child_run_id"]
    check = {"tenant_id": "default", "group_id": coord.group_id, "run_id": rid, "now_ms": 100}
    claim = {"suspension_id": first["suspension_id"], "requests": first["requests"]}
    assert (await store.child_run_authority({**check, "claim": claim}))["status"] == "running"
    if cancel:
        assert coord.cancel_child(rid)["cancelled"]
        result = (await coord.wait_children([rid]))["results"][rid]
    else:
        result = await coord.resume_child_approval(rid, first["suspension_id"], {"approved": True, "responder": "alice"})
    assert result["status"] == "failed" and result["error"] == "stale_child_approval"
    assert calls == [] and (await store.child_run_authority(check))["status"] == "running"
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 1 and group["tokens_used"] == 0


async def test_group_cancellation_before_tool_dispatch_keeps_known_usage() -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []

    @tool("check", "Read only")
    async def check(_args: dict) -> str:
        calls.append("check")
        return "ok"

    async def respond(_request: dict) -> dict:
        await store.cancel_run_group("default", coord.group_id, "stop", 100)
        return {"content": "", "tool_calls": [{"id": "x", "name": "check", "arguments": {}}],
                "usage": {"input_tokens": 8, "output_tokens": 2}}

    model = ReplayProvider([respond])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", tools=[check], model=model)],
        parent_run_id="p", parent_agent_id="lead", store=store,
    )
    result = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    assert result["status"] == "cancelled" and result["error"] == "group_cancelled"
    assert calls == [] and len(model.recorded_requests) == 1
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 10


async def test_group_cancellation_after_journal_intent_blocks_irreversible_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls, intents = [], []
    begin = store.begin_tool_effect

    async def cancel_after_intent(cmd: dict) -> dict:
        result = await begin(cmd)
        intents.append(cmd["call_id"])
        await store.cancel_run_group("default", coord.group_id, "stop", 100)
        return result

    monkeypatch.setattr(store, "begin_tool_effect", cancel_after_intent)
    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"on_child_approval": lambda req: {"approved": True, "responder": "alice"}},
    )
    result = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    assert result["status"] == "cancelled" and result["error"] == "group_cancelled"
    assert intents == ["d1"] and calls == []
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_child_completion_does_not_publish_success_if_group_cancellation_wins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = SqliteAgentStore.open_in_memory()
    model = ReplayProvider([{"content": "done", "tool_calls": [], "usage": {"input_tokens": 3, "output_tokens": 1}}])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
    )
    complete = store.complete_run

    async def cancel_before_commit(cmd: dict) -> None:
        assert cmd["status"] == "completed"
        await store.cancel_run_group("default", coord.group_id, "stop", 100)
        await complete(cmd)

    monkeypatch.setattr(store, "complete_run", cancel_before_commit)
    result = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    assert result["status"] == "cancelled" and result["error"] == "group_cancelled"
    assert not result.get("output")
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 4


@pytest.mark.parametrize("timeout_ms", [0, 10])
async def test_approval_callback_timeout_cancels_the_handler_and_settles_usage(timeout_ms: int) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []
    stopped = asyncio.Event()

    async def signoff(_request: dict) -> None:
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"on_child_approval": signoff, "approval_timeout_ms": timeout_ms},
    )
    result = await asyncio.wait_for(coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1"), 2)
    assert result["status"] == "failed" and result["error"] == "child_approval_timeout"
    assert stopped.is_set() == (timeout_ms > 0) and calls == []
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_late_synchronous_child_approval_is_ignored() -> None:
    calls = []

    def signoff(_request: dict) -> dict:
        time.sleep(0.01)
        return {"approved": True, "responder": "alice"}

    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead",
        delegation={"on_child_approval": signoff, "approval_timeout_ms": 1},
    )
    result = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    assert result["status"] == "failed" and result["error"] == "child_approval_timeout"
    assert calls == []


async def test_child_approval_expiry_blocks_dispatch_and_settles_usage(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []
    commit = store.commit_suspension

    async def expire(cmd: dict) -> None:
        await commit({**cmd, "expires_at_ms": cmd["now_ms"]})

    monkeypatch.setattr(store, "commit_suspension", expire)
    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
    )
    suspended = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    result = await coord.resume_child_approval(
        suspended["child_run_id"], suspended["suspension_id"], {"approved": True, "responder": "alice"},
    )
    assert result["status"] == "failed" and result["error"] == "child_approval_expired"
    assert calls == []
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_parent_lease_loss_interrupts_child_approval_before_claim(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls, claims = [], []
    stopped = asyncio.Event()
    now = [1_000_000]
    authority = store.child_run_authority

    async def check(cmd: dict) -> dict:
        if cmd.get("claim"):
            claims.append(cmd)
        return await authority(cmd)

    monkeypatch.setattr(store, "child_run_authority", check)

    async def signoff(_request: dict) -> None:
        now[0] += 60_000  # The parent will lose its lease on renewal.
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    worker = AlwaysOnWorker(
        agent_id="lead", store=store,
        provider=ReplayProvider([{
            "content": "", "tool_calls": [
                {"id": "s", "name": "spawn_agent", "arguments": {"agent_id": "deployer", "prompt": "Ship"}},
            ],
        }]),
        subagents=[_approval_worker(calls=calls)], delegation={"on_child_approval": signoff},
        lease_ms=30_000, lease_renew_interval_s=0.005, now_fn=lambda: now[0],
    )
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Ship"}, "available_at_ms": now[0], "now_ms": now[0],
    })
    with pytest.raises(LeaseLostError):
        await asyncio.wait_for(worker.tick_once(), 2)
    assert stopped.is_set() and calls == claims == []


@pytest.mark.parametrize("drain_fails", [False, True])
async def test_worker_drains_parked_child_before_parent_suspension_releases_lease(
    monkeypatch: pytest.MonkeyPatch, drain_fails: bool,
) -> None:
    store = SqliteAgentStore.open_in_memory()
    drains, commits, calls = [], [], []
    cancel_all = SubagentCoordinator.cancel_all
    commit = store.commit_suspension

    async def drain(coord: SubagentCoordinator, reason: str) -> None:
        drains.append(coord.parent_run_id)
        await cancel_all(coord, reason)
        if drain_fails:
            raise RuntimeError("child_drain_timeout: blocked")

    async def record_commit(cmd: dict) -> None:
        commits.append(cmd["agent_id"])
        await commit(cmd)

    monkeypatch.setattr(SubagentCoordinator, "cancel_all", drain)
    monkeypatch.setattr(store, "commit_suspension", record_commit)

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args: dict) -> str:
        calls.append("publish")
        return "done"

    model = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "spawn", "name": "spawn_agent", "arguments": {"agent_id": "deployer", "prompt": "Ship"}},
        ]},
        {"content": "", "tool_calls": [{"id": "parent", "name": "publish", "arguments": {}}]},
    ])
    worker = AlwaysOnWorker(
        agent_id="lead", store=store, provider=model, tools=[publish], subagents=[_approval_worker(calls=calls)],
        governance={"rules": [{"tool_pattern": "publish", "action": "auto_or_defer"}]},
        risk_classifier=_defer_signoff,
    )
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Ship"}, "available_at_ms": 1000, "now_ms": 1000,
    })
    if drain_fails:
        with pytest.raises(RuntimeError, match="child_drain_timeout: blocked"):
            await worker.tick_once()
        assert commits == ["deployer"]
    else:
        parent = (await worker.tick_once())["outcome"]
        assert parent["status"] == "suspended" and commits == ["deployer", "lead"]
        loaded = await store.load_suspension("default", parent["suspension_id"])
        assert loaded["run_id"] == parent["run_id"] == drains[0]
    assert len(drains) == 1 and calls == []
    group = await store.get_run_group("default", f"grp:{drains[0]}")
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_shared_memory_context_never_advertises_a_colliding_local_id() -> None:
    store = SqliteAgentStore.open_in_memory()
    key = {"tenant_id": "default", "slot": "preferences", "name": "style", "updated_by": "human", "now_ms": 1}
    await store.upsert_memory({
        **key, "agent_id": "lead", "pinned": True, "summary": "local", "body_markdown": "LOCAL_BODY",
    })
    await store.upsert_memory({
        **key, "agent_id": "team", "pinned": False, "summary": "TEAM_SUMMARY", "body_markdown": "TEAM_SECRET",
    })
    model = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": "read", "name": "memory_read", "arguments": {"record_id": "preferences-style"}},
        ]},
        {"content": "done", "tool_calls": []},
    ])
    runtime = create_runtime(store=store, shared_memory_agent_id="team")
    handle = runtime.mount(define_agent(id="lead", model=model))
    await handle.push_inbox(source="user", payload={"goal": "read"})
    await handle.tick_once()
    first, second = model.recorded_requests
    assert first["system_knowledge"].count("id=preferences-style") == 1
    assert "[SHARED_MEMORY name=style kind=preferences view=summary]\nTEAM_SUMMARY" in first["system_knowledge"]
    assert "LOCAL_BODY" in next(t["content"] for t in second["turns"] if t["role"] == "tool")
    assert "TEAM_SECRET" not in str(model.recorded_requests)


@pytest.mark.parametrize("action", ["allow", "expire", "cancel"])
async def test_child_memory_authority_after_async_decision(action: str) -> None:
    store = SqliteAgentStore.open_in_memory()
    parent = {"tenant_id": "default", "agent_id": "lead"}
    await store.push_inbox({
        **parent, "source": "user", "kind": "event", "payload_json": {}, "available_at_ms": 1, "now_ms": 1,
    })
    batch = await store.claim_next_wakeup({**parent, "worker_id": "w", "lease_ms": 10, "now_ms": 1})
    assert batch is not None
    now = 2
    callbacks = 0

    async def accept(_: dict[str, Any]) -> dict[str, Any]:
        nonlocal now, callbacks
        callbacks += 1
        if action == "expire":
            now = batch["lease"]["expires_at_ms"]
        if action == "cancel":
            await store.cancel_run_group("default", coord.group_id, "stop", now)
        return {"accepted": True, "persist": True, "record_id": "external"}

    child = define_agent(
        id="helper", subagent_policy={"memory_policy": "own_namespace", "allow_memory_writes": True},
        on_memory_proposal=accept, model=ReplayProvider([
            {"content": "", "tool_calls": [{
                "id": "m", "name": "propose_memory",
                "arguments": {"slot": "preferences", "name": "style", "summary": "summary", "content": "approved"},
            }]},
            {"content": "done", "tool_calls": []},
        ]),
    )
    coord = SubagentCoordinator(
        agents=[child], parent_run_id="p", parent_agent_id="lead", store=store, delegation={"durable_child_runs": True},
        parent_lease=batch["lease"], now_fn=lambda: now,
    )
    await coord.spawn(agent_id="helper", prompt="Go", parent_call_id="c1")
    assert callbacks == 1
    docs = await store.list_memory_documents("default", "helper")
    assert [doc["body_markdown"] for doc in docs] == (["approved"] if action == "allow" else [])


@pytest.mark.parametrize("expired", [False, True])
async def test_child_admission_binds_the_parent_lease_without_releasing_it(expired: bool) -> None:
    store = SqliteAgentStore.open_in_memory()
    now = [1_000_000]
    calls = []
    await store.push_inbox({
        "tenant_id": "default", "agent_id": "lead", "source": "user", "kind": "event",
        "payload_json": {"goal": "Ship"}, "available_at_ms": now[0], "now_ms": now[0],
    })
    batch = await store.claim_next_wakeup({
        "tenant_id": "default", "agent_id": "lead", "worker_id": "parent",
        "lease_ms": 30_000, "now_ms": now[0],
    })
    coord = SubagentCoordinator(
        agents=[_approval_worker(calls=calls)], parent_run_id="p", parent_agent_id="lead", store=store,
        parent_lease=batch["lease"], now_fn=lambda: now[0],
    )
    first = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    if expired:
        now[0] += 60_000  # The Store must fence even before the next heartbeat.
    result = await coord.resume_child_approval(
        first["child_run_id"], first["suspension_id"], {"approved": True, "responder": "alice"},
    )
    if expired:
        assert result["status"] == "failed" and "lease" in result["error"] and calls == []
    else:
        assert result["status"] == "completed" and calls == ["d1"]
        await store.ack_wakeup({
            "lease": batch["lease"], "event_ids": [batch["primary"]["id"]], "release_lease": True, "now_ms": now[0],
        })


async def test_parent_cancel_stops_queued_child_without_waiting_for_the_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = SqliteAgentStore.open_in_memory()
    entered, proceed, parent_cancel = asyncio.Event(), asyncio.Event(), asyncio.Event()
    complete = store.complete_run

    async def paused_complete(cmd: dict) -> None:
        entered.set()
        await proceed.wait()
        await complete(cmd)

    monkeypatch.setattr(store, "complete_run", paused_complete)
    model = ReplayProvider([{"content": "done", "tool_calls": []}])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
        parent_cancel_event=parent_cancel, delegation={"max_concurrent": 1},
    )
    caller = asyncio.create_task(coord.spawn(agent_id="worker", prompt="Go", parent_call_id="first"))
    await asyncio.wait_for(entered.wait(), 2)
    caller.cancel()
    with pytest.raises(asyncio.CancelledError):
        await caller
    # The coordinator still owns the first run and its commit.
    queued = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="next", run_in_background=True)
    await asyncio.sleep(0)
    rid = queued["child_run_id"]
    assert coord.get_child(rid).waiting_for_slot
    parent_cancel.set()
    result = await asyncio.wait_for(coord.wait_children([rid]), 2)
    assert result["results"][rid]["status"] == "cancelled" and len(model.recorded_requests) == 1
    proceed.set()
    await coord.cancel_all()
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0


async def test_cancel_suspended_child_drain_timeout_preserves_the_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    coord = SubagentCoordinator(
        agents=[_approval_worker()], parent_run_id="p", parent_agent_id="lead", store=store,
    )
    first = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    rid = first["child_run_id"]
    entered, proceed = asyncio.Event(), asyncio.Event()
    complete = store.complete_run
    writes = []

    async def paused_complete(cmd: dict) -> None:
        writes.append(cmd["status"])
        entered.set()
        await proceed.wait()
        await complete(cmd)

    monkeypatch.setattr(store, "complete_run", paused_complete)
    monkeypatch.setattr("deepstrike.subagents._DRAIN_TIMEOUT_S", 0.01)
    assert coord.cancel_child(rid) == {"status": "cancelling", "child_run_id": rid, "cancelled": True}
    await asyncio.wait_for(entered.wait(), 2)
    assert not coord.cancel_child(rid)["cancelled"]
    assert (await coord.wait_children([rid], timeout_s=0))["results"][rid]["status"] == "settling"
    with pytest.raises(RuntimeError, match=f"child_drain_timeout: {rid}"):
        await coord.cancel_all()
    proceed.set()
    result = (await coord.wait_children([rid]))["results"][rid]
    assert result["status"] == "cancelled" and writes == ["cancelled"]
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_cancel_does_not_publish_terminal_state_while_effects_unwind(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    entered, unwinding, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    @tool("check", "Read only")
    async def check(_args: dict) -> str:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            unwinding.set()
            await release.wait()
        return "done"

    model = ReplayProvider([{
        "content": "", "tool_calls": [{"id": "a", "name": "check", "arguments": {}}],
        "usage": {"input_tokens": 2, "output_tokens": 3},
    }])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model, tools=[check])],
        parent_run_id="p", parent_agent_id="lead", store=store,
    )
    monkeypatch.setattr("deepstrike.subagents._DRAIN_TIMEOUT_S", 0.01)
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1", run_in_background=True)
    rid = child["child_run_id"]
    await asyncio.wait_for(entered.wait(), 2)
    assert coord.cancel_child(rid)["cancelled"]
    await asyncio.wait_for(unwinding.wait(), 2)
    with pytest.raises(RuntimeError, match=f"child_drain_timeout: {rid}"):
        await coord.cancel_all()
    assert (await coord.wait_children([rid], timeout_s=0))["results"][rid]["status"] == "cancelling"
    assert (await store.get_run_group("default", coord.group_id))["runs_active"] == 1
    release.set()
    result = await asyncio.wait_for(coord.wait_children([rid]), 2)
    assert result["results"][rid]["status"] == "cancelled"
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 5


async def test_inv12_child_left_suspended_when_parent_finishes_frees_its_slot() -> None:
    store = SqliteAgentStore.open_in_memory()
    parent = define_agent(
        id="lead-left",
        subagents=[_approval_worker()],
        delegation={"estimate_cost_usd": lambda usage: usage["total_tokens"] / 100},
        model=ReplayProvider(
            [
                {"content": "", "tool_calls": [{"id": "s1", "name": "spawn_agent", "arguments": {"agent_id": "deployer", "prompt": "Ship"}}]},
                {"content": "PARENT_DONE", "tool_calls": []},
            ]
        ),
    )
    out = await run_agent(parent, "Go", store=store, run_id="run-left")
    assert out["status"] == "completed"
    group = await store.get_run_group("default", "grp:run-left")
    assert int(group["runs_active"]) == 0
    assert group["tokens_used"] == 30
    assert group["cost_used_usd"] == pytest.approx(0.30)


async def test_inv11_admitted_group_taint_applies_before_loading_child_memory() -> None:
    store = SqliteAgentStore.open_in_memory()
    await store.create_run_group({
        "tenant_id": "default", "group_id": "shared", "root_agent_id": "lead",
        "max_concurrent": 1, "max_spawn_depth": 1, "tainted": True, "now_ms": 1,
    })
    seen: list[bool] = []

    @tool("probe", "Inspect taint")
    async def probe(_args: dict, ctx: dict) -> str:
        seen.append(ctx["tainted"])
        return "ok"

    model = ReplayProvider([
        {"content": "", "tool_calls": [{"id": "p1", "name": "probe", "arguments": {}}]},
        {"content": "done", "tool_calls": []},
    ])
    worker = define_agent(id="reader", tools=[probe], model=model, subagent_policy={"allow_memory_writes": True})
    coord = SubagentCoordinator(
        agents=[worker], parent_run_id="new", parent_agent_id="lead", group_id="shared", store=store
    )
    child = await coord.spawn(agent_id="reader", prompt="Check", parent_call_id="c1")
    assert child["status"] == "completed"
    assert seen == [True]
    assert coord.children_tainted([child["child_run_id"]])
    assert "propose_memory" not in {t["name"] for t in model.recorded_requests[0]["tools"]}


@pytest.mark.parametrize("with_store", [False, True])
async def test_inv12_followups_share_spawn_limits(with_store: bool) -> None:
    model = ReplayProvider([{"content": "ok", "tool_calls": []}] * 2)
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead",
        store=SqliteAgentStore.open_in_memory() if with_store else None,
        delegation={"max_total_runs": 2, "allow_background": False},
    )
    first = await coord.spawn(agent_id="worker", prompt="Start", parent_call_id="c1")
    follow = {"child_run_id": first["child_run_id"], "message": "More"}
    denied = await coord.send_to_child(**follow, parent_call_id="c2", run_in_background=True)
    assert denied["status"] == "error" and "background" in denied["error"]
    assert (await coord.send_to_child(**follow, parent_call_id="c3"))["status"] == "completed"
    denied = await coord.send_to_child(**follow, parent_call_id="c4")
    assert denied["status"] == "error" and "max_total_runs" in denied["error"]
    denied = await coord.spawn(agent_id="worker", prompt="Start again", parent_call_id="c5")
    assert denied["status"] == "error" and "max_total_runs" in denied["error"]
    assert len(model.recorded_requests) == 2


@pytest.mark.parametrize("failure", ["transient", "lost_ack", "persistent"])
async def test_inv12_retries_only_the_identical_completion(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    store = SqliteAgentStore.open_in_memory()
    complete = store.complete_run
    commands: list[dict[str, Any]] = []

    async def flaky_complete(cmd: dict[str, Any]) -> None:
        commands.append(dict(cmd))
        if failure == "persistent" or len(commands) == 1:
            if failure == "lost_ack":
                await complete(cmd)
            raise RuntimeError("storage failure")
        await complete(cmd)

    monkeypatch.setattr(store, "complete_run", flaky_complete)
    model = ReplayProvider([
        {"content": "ok", "tool_calls": [], "usage": {"input_tokens": 20, "output_tokens": 10}},
        {"content": "again", "tool_calls": [], "usage": {"input_tokens": 1, "output_tokens": 1}},
    ])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"max_total_tokens": 32, "estimate_cost_usd": lambda usage: usage["total_tokens"] / 100},
    )
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    assert len(model.recorded_requests) == 1
    assert len(commands) == 2 and commands[0] == commands[1]
    assert commands[0]["tokens_used"] == 30
    if failure == "persistent":
        assert child["status"] == "failed" and not child.get("output")
        assert child["error"].startswith("child_settlement_failed")
        assert child["child_run_id"] in child["error"] and "storage failure" in child["error"]
        assert coord.get_child(child["child_run_id"]).status == "failed"
    else:
        assert child["status"] == "completed"
        group = await store.get_run_group("default", coord.group_id)
        assert group["runs_active"] == 0 and group["tokens_used"] == 30
        assert group["cost_used_usd"] == pytest.approx(0.30)
        # The local accounting also happened only once, so exactly two tokens remain.
        assert (await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c2"))["status"] == "completed"
        assert (await store.get_run_group("default", coord.group_id))["tokens_used"] == 32


async def test_inv12_cancel_all_reports_failure_after_settling_other_children(monkeypatch: pytest.MonkeyPatch) -> None:
    store = SqliteAgentStore.open_in_memory()
    first = _approval_worker()
    second = _approval_worker("other")
    coord = SubagentCoordinator(agents=[first, second], parent_run_id="p", parent_agent_id="lead", store=store)
    broken = await coord.spawn(agent_id=first.id, prompt="Go", parent_call_id="c1")
    other = await coord.spawn(agent_id=second.id, prompt="Go", parent_call_id="c2")
    assert broken["status"] == other["status"] == "suspended"
    complete = store.complete_run
    attempts = []

    async def reject_one(cmd: dict[str, Any]) -> None:
        if cmd["run_id"] == broken["child_run_id"]:
            attempts.append(cmd["tokens_used"])
            raise RuntimeError("failed to complete")
        await complete(cmd)

    monkeypatch.setattr(store, "complete_run", reject_one)
    with pytest.raises(RuntimeError, match="child_settlement_failed"):
        await coord.cancel_all()
    assert attempts == [30, 30]
    assert coord.get_child(broken["child_run_id"]).status == "failed"
    assert coord.get_child(other["child_run_id"]).status == "cancelled"
    waited = (await coord.wait_children([broken["child_run_id"], other["child_run_id"]]))["results"]
    assert waited[broken["child_run_id"]]["status"] == "failed"
    assert waited[other["child_run_id"]]["status"] == "cancelled"
    group = await store.get_run_group("default", coord.group_id)
    assert group["tokens_used"] == 30 and group["runs_active"] == 1


async def test_inv12_approval_handler_failure_charges_suspended_usage() -> None:
    def fail_approval(_req: dict) -> None:
        raise RuntimeError("approval service failed")

    store = SqliteAgentStore.open_in_memory()
    coord = SubagentCoordinator(
        agents=[_approval_worker()], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"on_child_approval": fail_approval, "estimate_cost_usd": lambda u: u["total_tokens"] / 100},
    )
    child = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1")
    assert child["status"] == "failed" and "approval service failed" in child["error"]
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30
    assert group["cost_used_usd"] == pytest.approx(0.30)


@pytest.mark.parametrize("limit", [10, 30])
async def test_inv12_final_turn_charges_actual_usage_and_rejects_overrun(limit: int) -> None:
    store = SqliteAgentStore.open_in_memory()
    model = ReplayProvider([{"content": "text", "tool_calls": [], "usage": {"input_tokens": 20, "output_tokens": 10}}])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"max_total_tokens": limit},
    )
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    if limit == 30:
        assert child["status"] == "completed" and child["output"] == "text"
    else:
        assert child["status"] == "failed" and child["error"] == "max_total_tokens_exceeded"
        assert not child.get("output")
    group = await store.get_run_group("default", coord.group_id)
    assert group["tokens_used"] == 30 and group["runs_active"] == 0
    denied = await coord.spawn(agent_id="worker", prompt="Again", parent_call_id="c2")
    assert denied["error"] == "max_total_tokens_exceeded" and len(model.recorded_requests) == 1
    bg = await coord.spawn(agent_id="worker", prompt="Again", parent_call_id="c3", run_in_background=True)
    early = await coord.wait_children([bg["child_run_id"]])
    assert await coord.wait_children([bg["child_run_id"]]) == early
    assert "max_total_tokens_exceeded" in coord.drain_notices()[0]["text"]
    assert len(model.recorded_requests) == 1


@pytest.mark.parametrize("group_limit,local_limit", [(10, None), (10, 20), (20, 10)])
async def test_inv12_group_remaining_budget_blocks_tools(group_limit: int, local_limit: int | None) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []

    @tool("probe", "Probe")
    async def probe(_args: dict) -> str:
        calls.append(1)
        return "ok"

    model = ReplayProvider([
        {"content": "first", "tool_calls": [], "usage": {"input_tokens": 4, "output_tokens": 2}},
        {"content": "", "tool_calls": [{"id": "t", "name": "probe", "arguments": {}}],
         "usage": {"input_tokens": 2, "output_tokens": 2}},
    ])
    worker = define_agent(id="worker", model=model, tools=[probe])
    first = SubagentCoordinator(
        agents=[worker], parent_run_id="p1", parent_agent_id="lead", group_id="shared", store=store,
        delegation={"max_total_tokens": group_limit},
    )
    second = SubagentCoordinator(
        agents=[worker], parent_run_id="p2", parent_agent_id="lead", group_id="shared", store=store,
        delegation={"max_total_tokens": local_limit},
    )
    assert (await first.spawn(agent_id="worker", prompt="Go", parent_call_id="c1"))["status"] == "completed"
    child = await second.spawn(agent_id="worker", prompt="Go", parent_call_id="c2")
    assert child["status"] == "failed" and child["error"] == "max_total_tokens_exceeded"
    assert not calls
    group = await store.get_run_group("default", "shared")
    assert group["tokens_used"] == 10 and group["runs_active"] == 0


@pytest.mark.parametrize("raises", [False, True])
async def test_inv12_cost_estimation_failure_still_releases_the_slot(raises: bool) -> None:
    def estimate(_usage: dict) -> float:
        if raises:
            raise RuntimeError("pricing unavailable")
        return float("inf")

    store = SqliteAgentStore.open_in_memory()
    model = ReplayProvider([{"content": "done", "tool_calls": [], "usage": {"input_tokens": 2, "output_tokens": 1}}])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"estimate_cost_usd": estimate},
    )
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    assert child["status"] == "failed" and child["error"] == "child_cost_estimation_failed"
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 3 and group["cost_used_usd"] == 0


async def test_inv12_concurrent_children_recheck_shared_budget_at_settlement() -> None:
    store = SqliteAgentStore.open_in_memory()
    both_started = asyncio.Event()

    async def answer(_req: dict) -> dict:
        if len(model.recorded_requests) == 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), 2)
        return {"content": "done", "tool_calls": [], "usage": {"input_tokens": 4, "output_tokens": 2}}

    model = ReplayProvider([answer, answer])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"max_total_tokens": 10, "max_concurrent": 2},
    )
    children = await asyncio.gather(
        coord.spawn(agent_id="worker", prompt="A", parent_call_id="a"),
        coord.spawn(agent_id="worker", prompt="B", parent_call_id="b"),
    )
    assert sorted(child["status"] for child in children) == ["completed", "failed"]
    rejected = next(child for child in children if child["status"] == "failed")
    assert rejected["error"] == "max_total_tokens_exceeded" and not rejected.get("output")
    group = await store.get_run_group("default", coord.group_id)
    assert group["tokens_used"] == 12 and group["runs_active"] == 0


@pytest.mark.parametrize("automatic", [False, True])
@pytest.mark.parametrize("limit", [40, 45])
async def test_inv12_resume_checks_group_budget_again_before_dispatch(automatic: bool, limit: int) -> None:
    store = SqliteAgentStore.open_in_memory()
    calls = []

    @tool("deploy", "Deploy", side_effect="write_irreversible")
    async def deploy(_args: dict) -> str:
        calls.append("deploy")
        return "ok"

    model = ReplayProvider([
        {"content": "", "tool_calls": [{"id": "d1", "name": "deploy", "arguments": {}}],
         "usage": {"input_tokens": 20, "output_tokens": 10}},
        {"content": "", "tool_calls": [{"id": "d2", "name": "deploy", "arguments": {}}],
         "usage": {"input_tokens": 3, "output_tokens": 2}},
    ])
    deployer = define_agent(
        id="worker", tools=[deploy], model=model,
        governance={"rules": [{"tool_pattern": "deploy", "action": "auto_or_defer"}]},
        risk_classifier=_defer_signoff,
    )

    async def approve(_req: dict) -> dict:
        # A different coordinator consumes 10 tokens while this child waits for signoff.
        sibling_model = ReplayProvider([{
            "content": "ok", "tool_calls": [], "usage": {"input_tokens": 6, "output_tokens": 4},
        }])
        sibling = SubagentCoordinator(
            agents=[define_agent(id="other", model=sibling_model)], parent_run_id="other",
            parent_agent_id="lead", group_id="shared", store=store,
        )
        result = await sibling.spawn(agent_id="other", prompt="Go", parent_call_id="c2")
        assert result["status"] == "completed"
        return {"approved": True, "responder": "alice"}

    coord = SubagentCoordinator(
        agents=[deployer], parent_run_id="p", parent_agent_id="lead", group_id="shared", store=store,
        delegation={"max_total_tokens": limit, "on_child_approval": approve if automatic else None},
    )
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1")
    if not automatic:
        assert child["status"] == "suspended"
        snapshot = coord.get_child(child["child_run_id"]).snapshot
        child = await coord.resume_child_approval(child["child_run_id"], child["suspension_id"], await approve({}))
        assert snapshot["config"]["budget"]["max_tokens"] == limit
    assert child["status"] == "failed" and child["error"] == "max_total_tokens_exceeded"
    assert calls == ([] if limit == 40 else ["deploy"])
    assert len(model.recorded_requests) == (1 if limit == 40 else 2)
    group = await store.get_run_group("default", "shared")
    assert group["tokens_used"] == limit and group["runs_active"] == 0


@pytest.mark.parametrize("stage", ["admission", "completion"])
@pytest.mark.parametrize("cancel", ["cancel_child", "cancel_all", "task"])
async def test_inv12_cancellation_does_not_interrupt_group_writes(
    monkeypatch: pytest.MonkeyPatch, stage: str, cancel: str
) -> None:
    store = SqliteAgentStore.open_in_memory()
    entered, proceed = asyncio.Event(), asyncio.Event()
    acquire, complete = store.acquire_group_slot, store.complete_run

    async def paused_acquire(cmd: dict) -> dict:
        result = await acquire(cmd)
        entered.set()
        await proceed.wait()
        return result

    async def paused_complete(cmd: dict) -> None:
        entered.set()
        await proceed.wait()
        await complete(cmd)

    if stage == "admission":
        monkeypatch.setattr(store, "acquire_group_slot", paused_acquire)
    else:
        monkeypatch.setattr(store, "complete_run", paused_complete)
    model = ReplayProvider([{"content": "done", "tool_calls": [], "usage": {"input_tokens": 3, "output_tokens": 1}}])
    coord = SubagentCoordinator(
        agents=[define_agent(id="worker", model=model)], parent_run_id="p", parent_agent_id="lead", store=store,
    )
    child = await coord.spawn(agent_id="worker", prompt="Go", parent_call_id="c1", run_in_background=True)
    record = coord.get_child(child["child_run_id"])
    await asyncio.wait_for(entered.wait(), 2)
    draining = None
    if cancel == "cancel_child":
        result = coord.cancel_child(record.run_id)
        assert result["cancelled"] == (stage == "admission")
        assert result["status"] == ("cancelling" if stage == "admission" else "settling")
        assert not coord.cancel_child(record.run_id)["cancelled"]
        assert (await coord.wait_children([record.run_id], timeout_s=0))["results"][record.run_id]["status"] == result["status"]
    elif cancel == "cancel_all":
        draining = asyncio.create_task(coord.cancel_all())
        await asyncio.sleep(0)
        assert not draining.done()
    else:
        record.task.cancel()
    proceed.set()
    result = await asyncio.wait_for(record.task, 2)
    if draining is not None:
        await asyncio.wait_for(draining, 2)
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0
    if stage == "admission":
        assert result["status"] == "cancelled" and not model.recorded_requests
        assert group["tokens_used"] == 0
    else:
        assert result["status"] == "completed" and group["tokens_used"] == 4


async def test_inv12_cancellation_interrupts_approval_handler_and_charges_usage() -> None:
    store = SqliteAgentStore.open_in_memory()
    waiting = asyncio.Event()

    async def wait_for_signoff(_req: dict) -> None:
        waiting.set()
        await asyncio.Event().wait()

    coord = SubagentCoordinator(
        agents=[_approval_worker()], parent_run_id="p", parent_agent_id="lead", store=store,
        delegation={"on_child_approval": wait_for_signoff},
    )
    child = await coord.spawn(agent_id="deployer", prompt="Go", parent_call_id="c1", run_in_background=True)
    await asyncio.wait_for(waiting.wait(), 2)
    await coord.cancel_all()
    result = await asyncio.wait_for(coord.get_child(child["child_run_id"]).task, 2)
    assert result["status"] == "cancelled"
    group = await store.get_run_group("default", coord.group_id)
    assert group["runs_active"] == 0 and group["tokens_used"] == 30


async def test_delegated_terminal_reason_uses_the_kernel_wire_name() -> None:
    @tool(name="probe", description="Probe")
    async def probe(_args: dict[str, Any]) -> str:
        return "ok"

    model = ReplayProvider([{"content": "", "tool_calls": [{"id": "t", "name": "probe", "arguments": {}}]}])
    child = define_agent(id="child", model=model, tools=[probe], max_turns=1)
    coord = SubagentCoordinator(agents=[child], parent_run_id="parent", parent_agent_id="lead")
    result = await coord.spawn(agent_id="child", prompt="work", parent_call_id="c")
    assert result["status"] == "failed"
    assert result["error"] == "max_turns"


async def test_subagent_coordinator_matches_shared_sdk_scenarios() -> None:
    path = Path(__file__).resolve().parents[3] / "fixtures" / "subagent_scenarios.json"
    fixture = json.loads(path.read_text("utf-8"))
    for sc in fixture["scenarios"]:
        store = SqliteAgentStore.open_in_memory()
        model = ReplayProvider(fixture["replies"])
        child = define_agent(
            id="child", model=model, subagent_policy={"allow_memory_writes": sc["allow_memory_writes"]},
        )
        coord = SubagentCoordinator(
            agents=[child], parent_run_id="parent", parent_agent_id="lead", store=store, tainted=sc["tainted"],
            delegation={**sc["limits"], "allow_background": False, "estimate_cost_usd": lambda u: u["total_tokens"] / 8},
        )
        coord.record_parent_request(fixture["parent_request"])
        first = await coord.spawn(
            agent_id="child", prompt="start", parent_call_id="a", context_mode=sc["context_mode"],
            artifact_refs=["blob:detail"],
        )
        assert first["usage"]["total_tokens"] == 4
        follow = {"child_run_id": first["child_run_id"], "message": "more"}
        results = [
            first,
            await coord.send_to_child(**follow, parent_call_id="b", run_in_background=True),
            await coord.send_to_child(**follow, parent_call_id="c"),
            await coord.spawn(agent_id="child", prompt="last", parent_call_id="d"),
        ]
        group = await store.get_run_group("default", coord.group_id)
        assert {
            "steps": [[r["status"], r.get("error", r.get("output"))] for r in results],
            "requests": [{
                "summary": "PARENT_SUMMARY" in r["system_knowledge"],
                "artifact": "blob:detail" in r["system_knowledge"],
                "history": [m["content"] for m in r["turns"]],
                "writes": any(t["name"] == "propose_memory" for t in r["tools"]),
            } for r in model.recorded_requests],
            "group": {k: group[k] for k in sc["expected"]["group"]},
        } == sc["expected"], sc["name"]
