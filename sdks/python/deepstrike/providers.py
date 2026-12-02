from __future__ import annotations

import asyncio
import inspect
import json
import urllib.request
from typing import Any, Callable, Protocol


class LLMProvider(Protocol):
    async def complete(self, request: dict[str, Any]) -> dict[str, Any]: ...


def _safe_json_parse_obj(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def normalize_provider_turn(turn: dict[str, Any]) -> dict[str, Any]:
    seen: set[str] = set()
    normalized_calls: list[dict[str, Any]] = []
    for idx, c in enumerate(turn.get("tool_calls") or []):
        cid = c.get("id") or f"call_{idx}"
        while cid in seen:
            cid = f"{cid}_{idx}"
        seen.add(cid)
        normalized_calls.append(
            {
                "id": cid,
                "name": c["name"],
                "arguments": _safe_json_parse_obj(c.get("arguments")),
            }
        )
    return {
        "content": turn.get("content") or "",
        "tool_calls": normalized_calls,
        "usage": turn.get("usage"),
        "replay_envelope": turn.get("replay_envelope"),
    }


class ReplayProvider:
    def __init__(
        self,
        turns: list[dict[str, Any] | Callable[[dict[str, Any]], Any]],
    ) -> None:
        self._queue = list(turns)
        self.recorded_requests: list[dict[str, Any]] = []

    async def complete(self, request: dict[str, Any]) -> dict[str, Any]:
        self.recorded_requests.append(request)
        if not self._queue:
            raise RuntimeError(f"ReplayProvider queue exhausted at turn {request.get('turn')}")
        nxt = self._queue.pop(0)
        raw = nxt(request) if callable(nxt) else nxt
        if inspect.isawaitable(raw):
            raw = await raw
        return normalize_provider_turn(raw)


def _post_json(url: str, headers: dict[str, str], payload: dict[str, Any]) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


class OpenAIProvider:
    def __init__(self, api_key: str, model: str, base_url: str = "https://api.openai.com/v1") -> None:
        self._api_key = api_key
        self._model = model
        self._base_url = base_url.rstrip("/")

    async def complete(self, request: dict[str, Any]) -> dict[str, Any]:
        sys_parts = [p for p in (request.get("system_stable"), request.get("system_knowledge")) if p]
        messages: list[dict[str, Any]] = []
        if sys_parts:
            messages.append({"role": "system", "content": "\n\n".join(sys_parts)})
        for m in request.get("turns", []):
            role = m["role"]
            if role == "user":
                messages.append({"role": "user", "content": m["content"]})
            elif role == "assistant":
                msg: dict[str, Any] = {"role": "assistant", "content": m.get("content") or None}
                if m.get("tool_calls"):
                    msg["tool_calls"] = [
                        {
                            "id": tc["id"],
                            "type": "function",
                            "function": {"name": tc["name"], "arguments": json.dumps(tc["arguments"])},
                        }
                        for tc in m["tool_calls"]
                    ]
                messages.append(msg)
            elif role == "tool":
                messages.append({"role": "tool", "tool_call_id": m["call_id"], "content": m["content"]})
        messages.append({"role": "user", "content": request["state_turn"]})

        body: dict[str, Any] = {"model": self._model, "messages": messages}
        if request.get("allow_tools") and request.get("tools"):
            body["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t["description"],
                        "parameters": t["parameters"],
                    },
                }
                for t in request["tools"]
            ]

        data = await asyncio.to_thread(
            _post_json,
            f"{self._base_url}/chat/completions",
            {"Authorization": f"Bearer {self._api_key}"},
            body,
        )
        msg = (data.get("choices") or [{}])[0].get("message", {})
        tcs = []
        for tc in msg.get("tool_calls") or []:
            try:
                args = json.loads(tc["function"]["arguments"])
            except Exception:
                args = {}
            tcs.append({"id": tc["id"], "name": tc["function"]["name"], "arguments": args})
        usage = data.get("usage")
        return normalize_provider_turn(
            {
                "content": msg.get("content") or "",
                "tool_calls": tcs,
                "usage": (
                    {
                        "input_tokens": usage.get("prompt_tokens", 0),
                        "output_tokens": usage.get("completion_tokens", 0),
                        "cache_read_tokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0),
                    }
                    if usage
                    else None
                ),
            }
        )


class AnthropicProvider:
    def __init__(
        self,
        api_key: str,
        model: str,
        max_tokens: int = 4096,
        base_url: str = "https://api.anthropic.com",
    ) -> None:
        self._api_key = api_key
        self._model = model
        self._max_tokens = max_tokens
        self._base_url = base_url.rstrip("/")

    async def complete(self, request: dict[str, Any]) -> dict[str, Any]:
        sys_blocks = []
        if request.get("system_stable"):
            sys_blocks.append(
                {"type": "text", "text": request["system_stable"], "cache_control": {"type": "ephemeral"}}
            )
        if request.get("system_knowledge"):
            sys_blocks.append(
                {"type": "text", "text": request["system_knowledge"], "cache_control": {"type": "ephemeral"}}
            )

        messages: list[dict[str, Any]] = []
        pending_tools: list[dict[str, Any]] = []

        def flush() -> None:
            if pending_tools:
                messages.append({"role": "user", "content": list(pending_tools)})
                pending_tools.clear()

        for m in request.get("turns", []):
            if m["role"] == "user":
                flush()
                messages.append({"role": "user", "content": m["content"]})
            elif m["role"] == "assistant":
                flush()
                if isinstance(m.get("replay_envelope"), list):
                    messages.append({"role": "assistant", "content": m["replay_envelope"]})
                else:
                    blocks = []
                    if m.get("content"):
                        blocks.append({"type": "text", "text": m["content"]})
                    for tc in m.get("tool_calls") or []:
                        blocks.append(
                            {"type": "tool_use", "id": tc["id"], "name": tc["name"], "input": tc["arguments"]}
                        )
                    messages.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            elif m["role"] == "tool":
                pending_tools.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": m["call_id"],
                        "content": m["content"],
                        "is_error": m.get("is_error", False),
                    }
                )
        flush()
        messages.append({"role": "user", "content": request["state_turn"]})

        body: dict[str, Any] = {
            "model": self._model,
            "max_tokens": self._max_tokens,
            "system": sys_blocks,
            "messages": messages,
        }
        if request.get("allow_tools") and request.get("tools"):
            body["tools"] = [
                {"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
                for t in request["tools"]
            ]

        data = await asyncio.to_thread(
            _post_json,
            f"{self._base_url}/v1/messages",
            {"x-api-key": self._api_key, "anthropic-version": "2023-06-01"},
            body,
        )
        texts = []
        tcs = []
        for blk in data.get("content") or []:
            if blk.get("type") == "text" and blk.get("text"):
                texts.append(blk["text"])
            elif blk.get("type") == "tool_use":
                tcs.append({"id": blk.get("id", ""), "name": blk["name"], "arguments": blk.get("input") or {}})
        usage = data.get("usage")
        return normalize_provider_turn(
            {
                "content": "\n".join(texts),
                "tool_calls": tcs,
                "replay_envelope": data.get("content"),
                "usage": (
                    {
                        "input_tokens": usage.get("input_tokens", 0),
                        "output_tokens": usage.get("output_tokens", 0),
                        "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
                        "cache_write_tokens": usage.get("cache_creation_input_tokens", 0),
                    }
                    if usage
                    else None
                ),
            }
        )
