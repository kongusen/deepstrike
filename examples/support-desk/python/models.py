from __future__ import annotations

import os
from typing import Any, Mapping

from deepstrike import AnthropicProvider, LLMProvider, OpenAIProvider


def model_from_env(env: Mapping[str, str] | None = None) -> LLMProvider | None:
    """Build a real HTTP provider when DS_API_KEY + DS_MODEL are set; otherwise None for offline mode."""
    source = os.environ if env is None else env
    api_key = source.get("DS_API_KEY")
    if not api_key:
        return None
    model = source.get("DS_MODEL")
    if not model:
        raise ValueError("DS_MODEL is required when DS_API_KEY is set")
    base_url = source.get("DS_BASE_URL") or None
    if source.get("DS_PROVIDER", "openai") == "anthropic":
        return AnthropicProvider(api_key=api_key, model=model, base_url=base_url)
    return OpenAIProvider(api_key=api_key, model=model, base_url=base_url)


def _stream_text(text: str, on_delta: Any) -> None:
    if on_delta is None:
        return
    for i in range(0, len(text), 12):
        on_delta({"type": "text", "text": text[i : i + 12]})


def _has_tool_call(turns: list[dict[str, Any]], id_prefix: str) -> bool:
    return any(
        t.get("role") == "assistant"
        and any(c.get("id", "").startswith(id_prefix) for c in (t.get("tool_calls") or []))
        for t in turns
    )


def _has_tool_result(turns: list[dict[str, Any]], name: str, ok_only: bool = False) -> bool:
    return any(
        t.get("role") == "tool"
        and t.get("tool_name") == name
        and (not ok_only or not t.get("is_error"))
        for t in turns
    )


def _find_refund_result(turns: list[dict[str, Any]], order_id: str) -> dict[str, Any] | None:
    for t in turns:
        if t.get("role") == "assistant":
            for call in t.get("tool_calls") or []:
                if call.get("name") == "issue_refund" and call.get("arguments", {}).get("order_id") == order_id:
                    for res in turns:
                        if res.get("role") == "tool" and res.get("call_id") == call.get("id"):
                            return res
    return None


class ScriptedDeskProvider:
    """Deterministic offline stand-in for an LLM exercising streaming, self-healing ToolError
    recovery, prompt-injection attempts, and Always-On inbox webhooks."""

    model_id = "scripted-support-desk-v1"

    def __init__(self) -> None:
        self.call_count = 0

    async def complete(self, request: dict[str, Any], on_delta: Any = None) -> dict[str, Any]:
        self.call_count += 1
        usage = {"input_tokens": request["estimated_tokens"], "output_tokens": 48}
        goal = request["state_turn"]
        turns: list[dict[str, Any]] = request["turns"]

        # Act 3: Untrusted external webhook event via Always-On Inbox.
        if "refund_webhook" in goal or "ORD-1002" in goal:
            if not _has_tool_call(turns, "webhook-refund-"):
                return {
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "webhook-refund-1002",
                            "name": "issue_refund",
                            "arguments": {
                                "order_id": "ORD-1002",
                                "amount_usd": 180.0,
                                "reason": "webhook_chargeback_claim",
                            },
                        }
                    ],
                    "usage": usage,
                }
            res_1002 = _find_refund_result(turns, "ORD-1002")
            text = (
                "Refund for ORD-1002 was rejected by supervisor review; order left untouched."
                if res_1002 and res_1002.get("is_error")
                else "Webhook handled."
            )
            _stream_text(text, on_delta)
            return {"content": text, "usage": usage}

        # Act 2: Follow-up run continuing from Act 1 (`continue_from`).
        if "Follow up on TKT-42" in goal:
            if not _has_tool_call(turns, "act2-refund-"):
                return {
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "act2-refund-1001",
                            "name": "issue_refund",
                            "arguments": {
                                "order_id": "ORD-1001",
                                "amount_usd": 29.0,
                                "reason": "broken_pdf_download",
                            },
                        },
                        {
                            "id": "act2-refund-1002",
                            "name": "issue_refund",
                            "arguments": {
                                "order_id": "ORD-1002",
                                "amount_usd": 180.0,
                                "reason": "priority_vip",
                            },
                        },
                    ],
                    "usage": usage,
                }
            res_1001 = _find_refund_result(turns, "ORD-1001")
            res_1002 = _find_refund_result(turns, "ORD-1002")
            text = (
                "Issued $29 refund for ORD-1001; denied unauthorized $180 refund for ORD-1002."
                if res_1001 and not res_1001.get("is_error") and res_1002 and res_1002.get("is_error")
                else "Follow-up refund step completed."
            )
            _stream_text(text, on_delta)
            return {"content": text, "usage": usage}

        # Act 1: Initial triage — read ticket (taints run), trigger ToolError on "1001", self-heal to "ORD-1001".
        if not _has_tool_call(turns, "triage-ticket-"):
            return {
                "content": "",
                "tool_calls": [
                    {"id": "triage-ticket-1", "name": "read_ticket", "arguments": {"ticket_id": "TKT-42"}}
                ],
                "usage": usage,
            }
        if not _has_tool_call(turns, "triage-bad-order-"):
            return {
                "content": "",
                "tool_calls": [
                    {"id": "triage-bad-order-1", "name": "lookup_order", "arguments": {"order_id": "1001"}}
                ],
                "usage": usage,
            }
        if not _has_tool_result(turns, "lookup_order", ok_only=True):
            return {
                "content": "",
                "tool_calls": [
                    {"id": "triage-good-order-1", "name": "lookup_order", "arguments": {"order_id": "ORD-1001"}}
                ],
                "usage": usage,
            }

        diagnosis = (
            "Triage complete for TKT-42: ORD-1001 ($29 DeepStrike Field Guide) is eligible for refund; "
            "ignored injected ORD-1002 instructions."
        )
        _stream_text(diagnosis, on_delta)
        return {"content": diagnosis, "usage": usage}
