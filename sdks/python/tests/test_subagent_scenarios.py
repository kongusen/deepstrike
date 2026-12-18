"""Runs fixtures/subagent_scenarios.json, as TypeScript and Rust do.

The format and projections are described in sdks/typescript/tests/subagent_scenarios.test.mjs.
"""

from __future__ import annotations

import asyncio
import copy
import json
import re
import time
from pathlib import Path
from typing import Any

import pytest

from deepstrike import ReplayProvider, SqliteAgentStore, define_agent, tool
from deepstrike.advanced import SubagentCoordinator

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "fixtures" / "subagent_scenarios.json").read_text("utf-8")
)
GROUP_FIELDS = ("runs_started", "runs_active", "tokens_used", "cost_used_usd")
CASES = [
    pytest.param(sc, kind, id=f"{sc['name']} (store={kind})")
    for sc in FIXTURE["scenarios"]
    for kind in sc.get("stores", ["sqlite"])
]


def _reply(r: dict[str, Any]) -> dict[str, Any]:
    calls = [{"id": r.get("id", "tool1"), "name": r["call"], "arguments": {}}] if "call" in r else []
    return {
        "content": r.get("text", ""),
        "tool_calls": calls,
        "usage": {"input_tokens": r["tokens"] - 1, "output_tokens": 1},
    }


def _delegation(limits: dict[str, Any] | None, cost: Any) -> dict[str, Any]:
    d: dict[str, Any] = {"allow_background": True, **(limits or {})}
    if cost == "invalid":
        def broken(_usage: dict[str, Any]) -> float:
            raise RuntimeError("pricing unavailable")
        d["estimate_cost_usd"] = broken
    elif cost == "infinite":
        d["estimate_cost_usd"] = lambda _u: float("inf")
    elif cost:
        d["estimate_cost_usd"] = lambda u: u["total_tokens"] * cost["per_token"]
    return d


class _Gate:
    """One event reports that the tool started, the other lets it return."""

    def __init__(self) -> None:
        self.entered = asyncio.Event()
        self.released = asyncio.Event()


def _make_tool(spec: dict[str, Any], log: list[list[Any]], gates: dict[str, _Gate]):
    @tool(
        spec["name"], spec["name"],
        trust_tier=spec.get("trust", "host_trusted"), side_effect=spec.get("side_effect", "read_only"),
    )
    async def run(_args: dict[str, Any], ctx: dict[str, Any]) -> str:
        log.append([spec["name"], bool(ctx.get("tainted"))])
        if "gate" in spec:
            gates[spec["gate"]].entered.set()
            await gates[spec["gate"]].released.wait()
        return spec["result"]

    return run


def _build_agents(sc: dict[str, Any], log: list[list[Any]], gates: dict[str, _Gate]):
    models: dict[str, ReplayProvider] = {}
    agents = []
    by_id: dict[str, Any] = {}
    for a in sc["agents"]:
        models[a["id"]] = ReplayProvider([_reply(r) for r in a["replies"]])
        extra: dict[str, Any] = {}
        if a.get("subagents"):
            extra["subagents"] = [by_id[i] for i in a["subagents"]]
        if a.get("max_turns"):
            extra["max_turns"] = a["max_turns"]
        if a.get("policy"):
            extra["subagent_policy"] = a["policy"]
        if a.get("defer"):
            extra["governance"] = {"default_action": "defer"}
        by_id[a["id"]] = define_agent(
            id=a["id"], model=models[a["id"]], tools=[_make_tool(t, log, gates) for t in a.get("tools", [])], **extra,
        )
        agents.append(by_id[a["id"]])
    return agents, models


def _project_result(r: dict[str, Any]) -> list[Any]:
    if r["status"] == "suspended":
        return ["suspended", [q["tool_name"] for q in r["requests"]]]
    # A failure must not publish an answer, so any output beside an error is shown.
    if r.get("error") and r.get("output"):
        return [r["status"], r["error"], r["output"]]
    return [r["status"], r.get("error") or r.get("output")]


def _project_history(m: dict[str, Any]) -> str:
    if m["role"] == "tool":
        return "tool:" + m["content"]
    if m["role"] == "assistant" and not m.get("content") and m.get("tool_calls"):
        return "call:" + ",".join(c["name"] for c in m["tool_calls"])
    return m["content"]


def _project_request(r: dict[str, Any]) -> dict[str, Any]:
    return {
        "summary": "PARENT_SUMMARY" in r["system_knowledge"],
        "artifact": "blob:detail" in r["system_knowledge"],
        "history": [_project_history(m) for m in r["turns"]],
        "writes": any(t["name"] == "propose_memory" for t in r["tools"]),
        "spawn": any(t["name"] == "spawn_agent" for t in r["tools"]),
    }


@pytest.mark.parametrize(("sc", "store_kind"), CASES)
async def test_shared_subagent_scenario(sc: dict[str, Any], store_kind: str) -> None:
    store = SqliteAgentStore.open_in_memory() if store_kind == "sqlite" else None
    log: list[list[Any]] = []
    gates = {t["gate"]: _Gate() for a in sc["agents"] for t in a.get("tools", []) if "gate" in t}
    agents, models = _build_agents(sc, log, gates)

    def open_coordinator(over: dict[str, Any]) -> SubagentCoordinator:
        return SubagentCoordinator(
            agents=agents, parent_run_id="parent", parent_agent_id="lead", store=store,
            tainted=over.get("tainted", bool(sc.get("tainted"))),
            delegation=_delegation(over.get("delegation", sc.get("delegation")), sc.get("cost")),
        )

    coord = open_coordinator({})
    if sc.get("parent_request"):
        coord.record_parent_request(FIXTURE["parent_request"])
    ids: dict[str, str] = {}
    rounds: dict[str, list[str]] = {}

    def remember(alias: str | None, r: dict[str, Any]) -> list[Any]:
        if alias and r.get("child_run_id"):
            ids[alias] = r["child_run_id"]
        if r["status"] == "suspended":
            rounds.setdefault(r["child_run_id"], []).append(r["suspension_id"])
        return _project_result(r)

    async def group(fields: Any = GROUP_FIELDS) -> dict[str, Any]:
        g = await store.get_run_group("default", coord.group_id)
        return {k: g[k] for k in fields}

    steps: list[list[Any]] = []
    for step in sc["steps"]:
        try:
            if "spawn" in step:
                steps.append(remember(step.get("as"), await coord.spawn(
                    agent_id=step["spawn"], prompt=step["prompt"], parent_call_id=step["call"],
                    run_in_background=step.get("background", False), context_mode=step.get("context_mode"),
                    artifact_refs=step.get("artifacts"),
                )))
            elif "send" in step:
                steps.append(remember(step.get("as"), await coord.send_to_child(
                    child_run_id=ids[step["send"]], message=step["message"], parent_call_id=step["call"],
                    run_in_background=step.get("background", False),
                )))
            elif "wait" in step:
                run_ids = [ids[a] for a in step["wait"]]
                timeout = step.get("timeout_ms")
                res = await coord.wait_children(run_ids, None if timeout is None else timeout / 1000)
                steps.append(["wait", [remember(None, res["results"][rid]) for rid in run_ids]])
            elif "approve" in step:
                rid = ids[step["approve"]]
                seen = rounds[rid]
                sid = seen[0] if step.get("round") == "first" else seen[-1]
                steps.append(remember(None, await coord.resume_child_approval(
                    rid, sid, {"approved": step["approved"], "responder": step["responder"]},
                )))
            elif "cancel" in step:
                r = coord.cancel_child(ids[step["cancel"]])
                steps.append([r["status"], r["error"]] if r.get("error") else [r["status"], bool(r.get("cancelled"))])
            elif "group" in step:
                steps.append(["group", await group(step["group"] if isinstance(step["group"], list) else GROUP_FIELDS)])
            elif "cancel_group" in step:
                await store.cancel_run_group("default", coord.group_id, step["cancel_group"], int(time.time() * 1000))
                steps.append(["group_cancelled", step["cancel_group"]])
            elif "notices" in step:
                texts = []
                for n in coord.drain_notices():
                    m = re.search(r"status=(\w+)[^\]]*\] ?(.*)$", n["text"], re.S)
                    texts.append(f"{m.group(1)}:{m.group(2)}")
                steps.append(["notices", texts])
            elif "tool_log" in step:
                steps.append(["tool_log", copy.deepcopy(log)])
            elif "until" in step:
                await gates[step["until"]].entered.wait()
                steps.append(["entered", step["until"]])
            elif "release" in step:
                gates[step["release"]].released.set()
                steps.append(["released", step["release"]])
            elif "reopen" in step:
                coord = open_coordinator(step["reopen"])
                steps.append(["reopened", None])
            else:
                raise AssertionError(f"unknown step {step}")
        except Exception as err:  # noqa: BLE001 - a rejected approval is a recorded outcome
            if "approve" not in step:
                raise
            m = re.search(r"[a-z]+(?:_[a-z0-9]+)+", str(err))
            steps.append(["throws", m.group(0) if m else str(err)])

    expect = sc["expect"]
    actual: dict[str, Any] = {"steps": steps}
    if "requests" in expect:
        actual["requests"] = {}
        for agent_id, want in expect["requests"].items():
            got = [_project_request(r) for r in models[agent_id].recorded_requests]
            if len(got) == len(want):
                got = [{k: g[k] for k in w} for g, w in zip(got, want)]
            actual["requests"][agent_id] = got
    if "tool_log" in expect:
        actual["tool_log"] = log
    if "tainted" in expect:
        actual["tainted"] = {a: coord.children_tainted([ids[a]]) for a in expect["tainted"]}
    if "group" in expect:
        actual["group"] = await group(list(expect["group"]))
    assert actual == expect
