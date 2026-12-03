import json

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    approval_resolution,
    build_approval_decisions,
    create_runtime,
    define_agent,
    resume_agent,
    run_agent,
    tool,
)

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
