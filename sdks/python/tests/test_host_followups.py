"""Follow-ups of failed runs, memory proposals from untrusted wakeups, shared memory and memory search."""
from __future__ import annotations

import json
from typing import Any

import pytest

from deepstrike import ReplayProvider, create_runtime, define_agent, tool
from deepstrike.native import SqliteAgentStore

NOW = 1_000_000
DONE = {"content": "done", "tool_calls": []}


@tool(name="look", description="look", side_effect="read_only")
async def look(_: dict[str, Any]) -> str:
    return "ok"


@tool(name="pay", description="pay", side_effect="write_irreversible")
async def pay(_: dict[str, Any]) -> str:
    return "paid"


def _call(name: str, args: dict[str, Any] | None = None, call_id: str | None = None) -> dict[str, Any]:
    return {"content": "", "tool_calls": [{"id": call_id or name, "name": name, "arguments": args or {}}]}


def _mount(turns: list[Any], *, store: Any = None, shared: str | None = None, **spec: Any) -> Any:
    store = store or SqliteAgentStore.open_in_memory()
    model = ReplayProvider(turns)
    runtime = create_runtime(store=store, now_fn=lambda: NOW, shared_memory_agent_id=shared)
    handle = runtime.mount(define_agent(**{"id": "a", "model": model, "max_turns": 1, "tools": [look], **spec}))
    return store, model, handle


async def test_failed_run_queues_follow_up_and_counts_attempts() -> None:
    seen: list[dict[str, Any]] = []

    async def on_failed(info: dict[str, Any]) -> dict[str, Any] | None:
        seen.append(info)
        return {"payload": {"goal": info["goal"]}, "delay_ms": 1000} if info["attempt"] < 2 else None

    _, model, handle = _mount([_call("look"), _call("look")], on_run_failed=on_failed)
    await handle.push_inbox(source="user", payload={"goal": "handle the order"})
    first = (await handle.tick_once(NOW))["outcome"]
    assert first["status"] == "failed"
    assert (await handle.tick_once(NOW + 999))["woke"] is False
    second = (await handle.tick_once(NOW + 1000))["outcome"]
    assert second["run_id"] != first["run_id"]
    assert (await handle.tick_once(NOW + 60_000))["woke"] is False
    assert [(i["attempt"], i["goal"], i["tainted"]) for i in seen] == [
        (1, "handle the order", False), (2, "handle the order", False),
    ]


async def test_follow_up_of_a_tainted_run_stays_untrusted() -> None:
    taints: list[bool] = []

    def on_failed(info: dict[str, Any]) -> dict[str, Any] | None:
        taints.append(info["tainted"])
        return {"payload": {"goal": "g"}, "trigger_trust": "trusted"} if info["attempt"] == 1 else None

    _, _, handle = _mount([_call("look"), _call("look")], on_run_failed=on_failed)
    await handle.push_inbox(source="mail", trigger_trust="untrusted_external", payload={"goal": "g"})
    await handle.tick_once(NOW)
    await handle.tick_once(NOW)
    assert taints == [True, True]


async def test_failure_after_an_approval_reports_the_original_goal() -> None:
    seen: list[dict[str, Any]] = []
    _, _, handle = _mount(
        [_call("pay"), _call("look")], tools=[look, pay], max_turns=2,
        governance={"rules": [{"tool_pattern": "pay", "action": "defer"}]},
        on_run_failed=lambda info: seen.append(info),
    )
    await handle.push_inbox(source="user", payload={"goal": "settle it"})
    parked = (await handle.tick_once(NOW))["outcome"]
    assert parked["status"] == "suspended"
    await handle.resolve_approval(parked["suspension_id"], approved=True, responder="me")
    assert (await handle.tick_once(NOW))["outcome"]["status"] == "failed"
    assert seen[0]["goal"] == "settle it"
    assert seen[0]["batch"]["primary"]["kind"] == "suspension_resolved"
    assert [e["status"] for e in seen[0]["outcome"]["effects"]] == ["committed"]


@pytest.mark.parametrize("bad", [
    RuntimeError("queue offline"),
    {"payload": {}, "kind": "suspension_resolved"},
    {"payload": {}, "delayMs": 5},
])
async def test_failing_handler_retries_the_wakeup(bad: Any) -> None:
    calls = 0

    def on_failed(_: dict[str, Any]) -> Any:
        nonlocal calls
        calls += 1
        if calls > 1:
            return None
        if isinstance(bad, Exception):
            raise bad
        return bad

    _, _, handle = _mount([_call("look"), _call("look")], on_run_failed=on_failed)
    await handle.push_inbox(source="user", payload={"goal": "g"})
    with pytest.raises(Exception, match="queue offline|reserved kind|unknown field"):
        await handle.tick_once(NOW)
    assert (await handle.tick_once(NOW + 60_000))["outcome"]["status"] == "failed"
    assert calls == 2


@pytest.mark.parametrize(("option", "accepted", "offered", "stored"), [
    (False, True, False, 0), (True, None, False, 0), (True, False, True, 0), (True, True, True, 1),
])
async def test_untrusted_wakeup_proposes_memory_only_for_review(
    option: bool, accepted: bool | None, offered: bool, stored: int,
) -> None:
    seen: list[bool] = []

    def review(proposal: dict[str, Any]) -> dict[str, Any]:
        seen.append(proposal["tainted"])
        return {"accepted": accepted}

    propose = _call("propose_memory", {"slot": "preferences", "name": "style", "summary": "s", "content": "brief"})
    store, model, handle = _mount(
        [propose, DONE], max_turns=3, tainted_memory_proposals=option,
        on_memory_proposal=None if accepted is None else review,
    )
    await handle.push_inbox(source="mail", trigger_trust="untrusted_external", payload={"goal": "g"})
    await handle.tick_once(NOW)
    assert any(t["name"] == "propose_memory" for t in model.recorded_requests[0]["tools"]) is offered
    assert len(await store.list_memory_documents("default", "a")) == stored
    assert seen == ([True] if offered else [])


@pytest.mark.parametrize("trust", ["trusted", "untrusted_external"])
async def test_shared_documents_in_the_index_are_readable_in_full(trust: str) -> None:
    store = SqliteAgentStore.open_in_memory()
    await store.upsert_memory({
        "tenant_id": "default", "agent_id": "team", "slot": "active_tasks", "name": "big", "summary": "big summary",
        "body_markdown": "y" * 20_000 + "TAIL", "pinned": True, "updated_by": "host", "now_ms": 1,
    })
    _, model, handle = _mount([
        _call("memory_read", {"record_id": "shared:active_tasks-big"}, "r1"),
        _call("memory_read", {"record_id": "shared:active_tasks-other"}, "r2"),
        DONE,
    ], store=store, shared="team", max_turns=5, inline_limit_bytes=64_000)
    await handle.push_inbox(source="user", trigger_trust=trust, payload={"goal": "g"})
    await handle.tick_once(NOW)
    first, *_, last = model.recorded_requests
    assert "[MEMORY id=shared:active_tasks-big name=big kind=active_tasks] big summary" in first["system_knowledge"]
    full, denied = [t["content"] for t in last["turns"] if t["role"] == "tool"]
    assert "TAIL" in full
    assert "not found" in denied


async def test_memory_search_ranks_records_and_shows_the_model_excerpts() -> None:
    store = SqliteAgentStore.open_in_memory()
    for ts, (name, body) in enumerate([
        ("late", "x" * 9_000 + "上游数据晚到" + "y" * 9_000 + "TAIL"), ("other", "下游数据正常"),
    ]):
        await store.upsert_memory({
            "tenant_id": "default", "agent_id": "a", "slot": "active_tasks", "name": name, "summary": "s",
            "body_markdown": body, "pinned": False, "updated_by": "host", "now_ms": ts,
        })
    _, model, handle = _mount([_call("memory_read", {"query": "上游 晚到 数据"}), DONE], store=store, max_turns=3)
    await handle.push_inbox(source="user", payload={"goal": "g"})
    await handle.tick_once(NOW)
    view = json.loads(next(t["content"] for t in model.recorded_requests[1]["turns"] if t["role"] == "tool"))
    assert view["hits"][0]["record_id"] == "active_tasks-late"
    assert "上游数据晚到" in view["hits"][0]["excerpt"] and "TAIL" not in view["hits"][0]["excerpt"]
    assert "record_id" in view["note"]
    full = await store.search_memory("default", "a", "上游晚到", 5)
    assert full[0]["body_markdown"].endswith("TAIL")
