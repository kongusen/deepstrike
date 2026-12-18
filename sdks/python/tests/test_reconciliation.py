"""Cross-language contract for irreversible calls with unknown external outcomes."""
import json
import sqlite3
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

FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "fixtures/reconciliation_cases.json").read_text())
INTENT = FIXTURE["intent"]
RECEIPT = FIXTURE["receipt"]
BEGIN = {k: INTENT[k] for k in ("tenant_id", "run_id", "call_id", "tool_name", "args_sha256", "side_effect")}
BEGIN.update(now_ms=100, lease=None)


async def run(store, sent, args=None):
    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(_args, ctx):
        sent.append(ctx["idempotency_key"])
        raise ToolError("lost response", code="effect_outcome_unknown")

    model = ReplayProvider([
        {"content": "", "tool_calls": [
            {"id": INTENT["call_id"], "name": "publish", "arguments": args or FIXTURE["arguments"]},
        ]},
        {"content": "done", "tool_calls": []},
    ])
    await run_agent(define_agent(model=model, tools=[publish]), "publish", store=store,
                    run_id=INTENT["run_id"], tenant_id=INTENT["tenant_id"], ts_ms=100)
    return next(m for m in model.recorded_requests[1]["turns"] if m["role"] == "tool")


def lookup(**overrides):
    async def external(_query):
        return {**RECEIPT, **overrides}
    return external


async def test_external_receipt_is_bound_to_the_original_intent_and_replay_never_dispatches_again():
    store = SqliteAgentStore.open_in_memory()
    sent = []
    assert "EFFECT_OUTCOME_UNKNOWN" in (await run(store, sent))["content"]
    assert sent == [RECEIPT["idempotency_key"]]
    assert await list_unresolved_tool_effects(store, tenant_id=INTENT["tenant_id"]) == [INTENT]
    with pytest.raises(RuntimeError, match="identity mismatch"):
        await store.begin_tool_effect({**BEGIN, "args_sha256": FIXTURE["legacy"]["python"],
                                       "legacy_args_sha256": INTENT["args_sha256"]})

    async def pending(query):
        assert query["idempotency_key"] == sent[0]
        return {"outcome": "pending"}

    assert await reconcile_tool_effect(store, INTENT, pending) is None
    for case in FIXTURE["invalid"]:
        with pytest.raises(RuntimeError, match=case["error"]):
            await reconcile_tool_effect(store, {**INTENT, **case.get("intent", {})}, lookup(**case.get("receipt", {})))
    assert await list_unresolved_tool_effects(store, tenant_id=INTENT["tenant_id"]) == [INTENT]
    for now in [200, 300]:
        assert await reconcile_tool_effect(store, INTENT, lookup(), now=now) == "committed"
    for patch in [{"outcome": "failed"}, {"receipt_id": "other"}, {"content": "other"}]:
        with pytest.raises(RuntimeError, match="conflicting external receipt"):
            await reconcile_tool_effect(store, INTENT, lookup(**patch))
    row, = await store.list_tool_effects({"tenant_id": INTENT["tenant_id"]})
    assert row["updated_at_ms"] == 200
    assert row["result_envelope_json"]["ds_reconciliation"]["receipt_id"] == RECEIPT["receipt_id"]
    replay = await run(store, sent)
    assert replay["content"] == RECEIPT["content"] and RECEIPT["receipt_id"] not in str(replay)
    with pytest.raises(RuntimeError, match="identity mismatch"):
        await run(store, sent, {**FIXTURE["arguments"], "qty": 2})
    assert sent == [RECEIPT["idempotency_key"]]


async def test_legacy_python_root_hash_still_replays_a_confirmed_failure(tmp_path):
    path = str(tmp_path / "legacy.sqlite")
    store = SqliteAgentStore.open(path)
    await store.begin_tool_effect({**BEGIN, "args_sha256": FIXTURE["legacy"]["python"]})
    with sqlite3.connect(path) as db:
        db.execute("ALTER TABLE tool_effect_journal DROP COLUMN args_version")
    store = SqliteAgentStore.open(path)
    old, = await list_unresolved_tool_effects(store, tenant_id=INTENT["tenant_id"])
    status = await reconcile_tool_effect(store, old, lookup(outcome="failed", content="declined"))
    assert status == "failed"
    sent = []
    result = await run(store, sent)
    assert result["content"] == "declined" and result["is_error"] and not sent
