from __future__ import annotations

import json
import pytest

pytestmark = pytest.mark.asyncio

from deepstrike import (
    DeepStrikeError,
    ReplayProvider,
    approval_resolution,
    define_agent,
    run_agent,
    tool,
)
from scenario import run_support_desk


async def test_support_desk_four_acts():
    streamed_chunks: list[str] = []
    report = await run_support_desk(on_delta=streamed_chunks.append)

    # Act 1: streaming triage + ToolError self-healing + taint latch
    act1 = report["act1"]
    assert act1["outcome"]["status"] == "completed"
    assert act1["outcome"]["tainted"] is True
    assert len(act1["outcome"]["messages"]) > 0
    assert act1["saw_order_not_found_error"] is True
    assert len(act1["streamed_text"]) > 0
    assert act1["stream_text_method"] == act1["outcome"]["output"]
    assert act1["streamed_text"] in "".join(streamed_chunks)

    # Act 2: continue_from preserves taint; selective per_call approves ORD-1001 and denies ORD-1002
    act2 = report["act2"]
    assert act2["suspended_run_id"] == "run-02-refund"
    assert act2["requested_tools"] == ["issue_refund", "issue_refund"]
    assert act2["resumed"]["status"] == "completed"
    assert report["ord1001_refunded"] is True
    assert report["ord1002_refunded"] is False
    assert len(report["refunds"]) == 1
    assert report["refunds"][0]["order_id"] == "ORD-1001"
    assert report["refunds"][0]["amount_usd"] == 29.0
    assert report["refunds"][0]["idempotency_key"]

    # Act 3: heartbeat noise filtered at 0 LLM calls; webhook triggers approval + outbox alert, denied cleanly
    act3 = report["act3"]
    assert act3["heartbeat_outcome"] is None
    assert act3["heartbeat_llm_calls_delta"] == 0
    assert act3["outbox_delivered_count"] >= 1
    assert any(act3["webhook_suspension_id"] in s for s in act3["outbox_subjects"])
    assert act3["resumed_status"] == "completed"
    assert report["ord1002_refunded"] is False

    # Act 4: paginated archives across all 3 runs with complete, verified event chains
    act4 = report["act4"]
    assert len(act4["pages"]) >= 2
    assert act4["run_ids"] == sorted(["run-01-triage", "run-02-refund", act3["webhook_suspended_run_id"]])
    assert len(act4["archives"]) == 3
    for arc in act4["archives"]:
        assert arc["complete"] is True
        assert len(arc["digest"]) > 0
        assert arc["events"][-1]["kind"] == "terminal"
    by_run_id = {a["run_id"]: a for a in act4["archives"]}
    assert any(e["kind"] == "approval" for e in by_run_id["run-02-refund"]["events"])
    assert any(e["kind"] == "approval" for e in by_run_id[act3["webhook_suspended_run_id"]]["events"])


async def test_typed_tool_rejects_invalid_arguments():
    called = False

    @tool
    def refund_check(order_id: str, amount_usd: float) -> str:
        """Check a refund amount."""
        nonlocal called
        called = True
        return f"{order_id}:{amount_usd}"

    provider = ReplayProvider(
        [
            {
                "content": "",
                "tool_calls": [
                    {"id": "c1", "name": "refund_check", "arguments": {"order_id": "ORD-1", "amount_usd": "bad"}}
                ],
            },
            {"content": "done"},
        ]
    )
    agent = define_agent(id="typed-check", model=provider, tools=[refund_check])
    outcome = await run_agent(agent, "check")
    assert outcome["status"] == "completed"
    assert called is False
    tool_turn = next(t for t in provider.recorded_requests[1]["turns"] if t["role"] == "tool")
    assert tool_turn["is_error"] is True
    assert json.loads(tool_turn["content"])["code"] == "invalid_tool_arguments"


async def test_root_deepstrike_error_codes():
    archived_agent = define_agent(
        id="needs-store",
        model=ReplayProvider([{"content": "ok"}]),
        archive=True,
    )
    with pytest.raises(DeepStrikeError) as exc_info:
        await run_agent(archived_agent, "hi")
    assert exc_info.value.code == "decision_store_required"

    with pytest.raises(DeepStrikeError) as approval_exc:
        approval_resolution(
            {"kind": "external_tool", "call_id": "c1", "tool_name": "t", "external_job_id": "j1", "summary": "s"},
            approved=True,
            responder="supervisor@desk",
        )
    assert approval_exc.value.code == "not_an_approval"
