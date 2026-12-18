"""Runs fixtures/taint_cases.json through the Python SDK and the native kernel binding."""

import json
from pathlib import Path
from typing import Any

import pytest

from deepstrike import (
    ReplayProvider,
    approval_resolution,
    define_agent,
    resume_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import RunKernelHandle

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "fixtures" / "taint_cases.json").read_text(encoding="utf-8")
)


def _make_tool(spec: dict[str, Any], counts: dict[str, int]) -> Any:
    @tool(
        name=spec["name"],
        description=spec["name"],
        trust_tier=spec["trust_tier"],
        side_effect=spec["side_effect"],
        sensitive=bool(spec.get("sensitive")),
    )
    async def run(_args: dict[str, Any], ctx: dict[str, Any]) -> str:
        counts[spec["name"]] = counts.get(spec["name"], 0) + 1
        if spec["behavior"] == "throw":
            raise RuntimeError(spec["result"])
        if spec["behavior"] == "mark_tainted":
            ctx["mark_tainted"]()
        return spec["result"]

    return run


def _check_stage(case: dict[str, Any], i: int, out: dict[str, Any], counts: dict[str, int], clf: list[Any]) -> None:
    e = case["stages"][i]["expect"]
    where = f"{case['name']} stage {i}"
    assert out["status"] == e["status"], where
    if "call_id" in e:
        assert out["suspension_kind"]["requests"][0]["call_id"] == e["call_id"], where
    if "risk_hint" in e:
        assert out["suspension_kind"]["requests"][0]["risk_hint"] == e["risk_hint"], where
    for name, n in (e.get("exec_counts") or {}).items():
        assert counts.get(name, 0) == n, f"{where}: {name}"
    if "kernel_tainted" in e:
        assert bool(out["snapshot"]["context"].get("tainted")) == e["kernel_tainted"], where
    if "classifier_calls" in e:
        assert len(clf) == e["classifier_calls"], f"{where}: classifier"


@pytest.mark.parametrize("case", FIXTURE["host_cases"], ids=lambda c: c["name"])
async def test_taint_host_case(case: dict[str, Any]) -> None:
    counts: dict[str, int] = {}
    clf: list[Any] = []

    async def allow_all(inp: dict[str, Any]) -> dict[str, Any]:
        clf.append(inp)
        return {"decision": "allow"}

    kw: dict[str, Any] = {}
    if case.get("taint_guard"):
        kw["taint_guard"] = case["taint_guard"]
    if case.get("governance"):
        kw["governance"] = case["governance"]
    if case.get("classifier") == "allow_all":
        kw["risk_classifier"] = allow_all
    agent = define_agent(
        id=f"fx-{case['name']}",
        model=ReplayProvider(case["script"]),
        tools=[_make_tool(t, counts) for t in case["tools"]],
        **kw,
    )
    out = await run_agent(agent, case["goal"], trigger_trust=case.get("trigger_trust", "trusted"))
    _check_stage(case, 0, out, counts, clf)
    for i in range(1, len(case["stages"])):
        out = await resume_agent(
            agent,
            run_id=out["run_id"],
            snapshot=out["snapshot"],
            suspension_id=out["suspension_id"],
            resolution=approval_resolution(
                out["suspension_kind"], approved=case["stages"][i]["resume"]["approved"], responder="fixture"
            ),
        )
        _check_stage(case, i, out, counts, clf)


def _section(state_turn: str, name: str) -> str | None:
    lines = state_turn.split("\n")
    for at, line in enumerate(lines):
        if line.startswith(name):
            out = [line]
            for rest in lines[at + 1 :]:
                if not rest.startswith("  "):
                    break
                out.append(rest)
            return "\n".join(out)
    return None


@pytest.mark.parametrize("case", FIXTURE["kernel_cases"], ids=lambda c: c["name"])
def test_taint_kernel_case(case: dict[str, Any]) -> None:
    now = 1_000
    kernel, out = RunKernelHandle.start(case["config"], now)
    observations = list(out.get("observations") or [])

    def effect(kind: str) -> dict[str, Any] | None:
        return next((e for e in out.get("effects") or [] if e["effect"]["type"] == kind), None)

    # A host_control step yields no effects, so remember the pending provider call.
    pending = effect("call_provider")
    last_request = pending["effect"] if pending else None

    def step(inp: dict[str, Any]) -> None:
        nonlocal out, now, pending, last_request
        now += 1
        out = kernel.step(inp, now)
        observations.extend(out.get("observations") or [])
        call = effect("call_provider")
        if call is not None:
            pending, last_request = call, call["effect"]

    for s in case["steps"]:
        if "mark_tainted" in s:
            cmd: dict[str, Any] = {"type": "host_control", "cmd": "mark_tainted"}
            if isinstance(s["mark_tainted"], str):
                cmd["source"] = s["mark_tainted"]
            step(cmd)
            continue
        assert pending is not None
        step({"type": "provider_turn", "effect_id": pending["effect_id"], "turn": s["provider"]})
        if s.get("tool_results"):
            tools_eff = effect("execute_tools")
            assert tools_eff is not None
            step(
                {
                    "type": "tool_results",
                    "effect_id": tools_eff["effect_id"],
                    "results": [
                        {
                            "kind": "inline",
                            "call_id": r["call_id"],
                            "content": r["content"] * r.get("repeat", 1),
                            "is_error": False,
                        }
                        for r in s["tool_results"]
                    ],
                }
            )

    e = case["expect"]
    snapshot = kernel.snapshot()
    state_turn = last_request["state_turn"]
    assert bool(snapshot["context"].get("tainted")) == e["snapshot_tainted"]
    for kind, n in e["observation_counts"].items():
        assert sum(1 for o in observations if o.get("kind") == kind) == n, kind
    for name, rule in e["sections"].items():
        body = _section(state_turn, name)
        if rule.get("missing"):
            assert body is None, f"{name} should be missing\n{state_turn}"
            continue
        assert body is not None, f"{name} missing\n{state_turn}"
        for text in rule["contains"]:
            assert text in body, f"{name} lacks {text}\n{state_turn}"
        for text in rule["absent"]:
            assert text not in body, f"{name} has {text}\n{state_turn}"
    for text in e["state_turn_contains"]:
        assert text in state_turn, f"lacks {text}\n{state_turn}"
