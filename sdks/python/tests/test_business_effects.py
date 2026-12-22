"""One issuer per tenant and business operation even when call IDs change."""
import json
from pathlib import Path

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    ToolError,
    define_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import list_unresolved_tool_effects, reconcile_tool_effect

F = json.loads((Path(__file__).resolve().parents[3] / "fixtures/business_effects.json").read_text())


async def refund(store, run_id, sent, args=None, *, tenant=F["tenant_id"], lost=False):
    @tool("refund", "Refund", side_effect="write_irreversible", business_key=lambda a: "refund:" + a["order"])
    async def issue(_args, ctx):
        sent.append(ctx["idempotency_key"])
        if lost:
            raise ToolError("lost", code="effect_outcome_unknown")
        return F["receipt"]["content"]

    model = ReplayProvider([
        {"content": "", "tool_calls": [{"id": run_id, "name": "refund", "arguments": args or F["arguments"]}]},
        {"content": "done", "tool_calls": []},
    ])
    await run_agent(define_agent(model=model, tools=[issue]), "refund", run_id=run_id, tenant_id=tenant, store=store)
    msg = next(m for m in model.recorded_requests[1]["turns"] if m["role"] == "tool")
    assert msg["call_id"] == run_id
    return msg["content"]


async def test_cross_run_idempotency_and_unknown_resolution(tmp_path):
    path = str(tmp_path / "business.sqlite")
    store, sent = SqliteAgentStore.open(path), []
    assert "EFFECT_OUTCOME_UNKNOWN" in await refund(store, "first", sent, lost=True)
    store = SqliteAgentStore.open(path)
    assert "EFFECT_OUTCOME_UNKNOWN" in await refund(store, "retry", sent)
    with pytest.raises(RuntimeError, match="business_key_conflict"):
        await refund(store, "changed", sent, F["conflict"])
    original, = await list_unresolved_tool_effects(store, tenant_id=F["tenant_id"])
    assert original["run_id"] == "first"

    async def lookup(query):
        assert query["idempotency_key"] == sent[0]
        return F["receipt"]

    await reconcile_tool_effect(store, original, lookup)
    assert await refund(store, "third", sent) == F["receipt"]["content"]
    assert sent == [F["receipt"]["idempotency_key"]]
    await refund(store, "first", sent, tenant="beta")
    assert len(sent) == 2 and sent[0] != sent[1]


async def test_failed_original_replays_its_failure_for_the_same_business_key():
    store, calls = SqliteAgentStore.open_in_memory(), []

    async def failing(run_id):
        @tool("refund", "Refund", side_effect="write_irreversible", business_key=lambda a: "refund:" + a["order"])
        async def issue(_args):
            calls.append(run_id)
            raise ToolError("card declined", code="card_declined")

        model = ReplayProvider([
            {"content": "", "tool_calls": [{"id": run_id, "name": "refund", "arguments": F["arguments"]}]},
            {"content": "done", "tool_calls": []},
        ])
        await run_agent(define_agent(model=model, tools=[issue]), "refund", run_id=run_id,
                        tenant_id=F["tenant_id"], store=store)
        return next(m for m in model.recorded_requests[1]["turns"] if m["role"] == "tool")

    first, second = await failing("a"), await failing("b")
    assert calls == ["a"]
    assert first["is_error"] and second["is_error"]
    assert second["content"] == first["content"] and "card_declined" in first["content"]


@pytest.mark.parametrize("side_effect", ["read_only", "write_reversible"])
def test_business_key_requires_an_irreversible_tool(side_effect):
    with pytest.raises(ValueError, match="business_key_requires_write_irreversible: refund"):
        tool("refund", "Refund", side_effect=side_effect, business_key=lambda a: "x")


def test_business_key_accepts_an_undeclared_side_effect():
    undeclared = tool("refund", "Refund", business_key=lambda a: "x")(lambda args: "ok")
    assert undeclared.side_effect == "write_irreversible"
