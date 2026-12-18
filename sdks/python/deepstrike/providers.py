from __future__ import annotations

import asyncio
import copy
import inspect
import json
import threading
import urllib.error
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any, AsyncIterator, Awaitable, Callable, Literal, Protocol

if TYPE_CHECKING:
    from .native import AgentStore

from .provider_error import (
    ProviderError,
    ProviderRetry,
    http_error,
    is_transport_failure,
    stream_error,
    transport_error,
    with_provider_retry,
)

DeltaCallback = Callable[[dict[str, Any]], None]


class LLMProvider(Protocol):
    """``complete(request)`` returns the whole reply.

    A provider that can stream also accepts ``on_delta``: the driver passes it when someone listens
    to the run's events, and the provider reports each piece of the reply as it arrives
    (``{"type": "text" | "reasoning", "text"}`` or
    ``{"type": "tool_call", "index", "id"?, "name"?, "arguments"?}``).

    Custom providers may declare a stable ``model_id`` and ``recovery_mode``.
    ``idempotent`` and ``lookup`` require ``complete_keyed(request, attempt, on_delta=...)``
    to propagate ``attempt["idempotency_key"]`` on every transport submission.
    ``lookup`` and ``reconcile`` can provide an async ``lookup(attempt)``. A missing
    callback leaves interrupted requests pending. The default is ``resend``.
    """

    async def complete(self, request: dict[str, Any]) -> dict[str, Any]: ...


def accepts_on_delta(complete: Callable[..., Any]) -> bool:
    """Whether the selected dispatch method takes an ``on_delta`` keyword."""
    try:
        params = inspect.signature(complete).parameters
    except (TypeError, ValueError):
        return False
    return "on_delta" in params or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())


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


def provider_model_id(provider: LLMProvider) -> str:
    return getattr(provider, "model_id", None) or getattr(provider, "model", None) or ""


class RecordingProvider:
    """Opt in to sensitive model I/O. Deduplicate repeated records by scope and digest."""

    def __init__(self, provider: LLMProvider, record: Callable[[dict[str, Any]], Any] | None) -> None:
        self._provider = provider
        self.model_id = provider_model_id(provider)
        self.complete = provider.complete
        self.recovery_mode = getattr(provider, "recovery_mode", "resend")
        self.complete_keyed = getattr(provider, "complete_keyed", None)
        self.lookup = getattr(provider, "lookup", None)
        self.record_model_decision = record
        self.decision_store: AgentStore | None = getattr(provider, "decision_store", None)

    @classmethod
    def persistent(cls, provider: LLMProvider, store: AgentStore) -> RecordingProvider:
        """Opt this provider's runs into durable recording of sensitive decisions."""
        if not all(callable(getattr(store, name, None)) for name in ("append_decision", "load_decision_trace")):
            raise ValueError("decision_store_required")
        wrapped = cls(provider, getattr(provider, "record_model_decision", None))
        wrapped.decision_store = store
        return wrapped


class RecoveryProvider:
    """Configure how a durable driver handles interrupted model requests.

    In reconcile mode the built-in HTTP providers perform one send. A custom
    adapter is responsible for disabling its own retries. An async ``lookup`` may
    return ``{"outcome": "pending"}`` or a verified ``completed`` result containing
    ``idempotency_key`` and ``response``. Only lookup mode permits another send
    after a confirmed ``missing`` result with the matching key.
    """

    def __init__(
        self,
        provider: LLMProvider,
        mode: Literal["resend", "reconcile", "lookup", "idempotent"] = "reconcile",
        lookup: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
    ) -> None:
        self.model_id = provider_model_id(provider)
        self.recovery_mode = mode
        self.record_model_decision = getattr(provider, "record_model_decision", None)
        self.decision_store = getattr(provider, "decision_store", None)
        self.lookup = lookup if lookup is not None else getattr(provider, "lookup", None)
        self.complete_keyed = getattr(provider, "complete_keyed", None)
        while isinstance(provider, RecordingProvider):
            provider = provider._provider
        if mode == "reconcile" and isinstance(provider, (OpenAIProvider, OpenAIResponsesProvider, AnthropicProvider, GeminiProvider)):
            provider = copy.copy(provider)
            provider._retry = False
        self.complete = provider.complete


async def replay_stored_decisions(
    store: AgentStore, tenant_id: str, agent_id: str, run_id: str,
) -> list[dict[str, Any]]:
    """Verify and read a recorded run or its available prefix without executing it."""
    from .native import host_plan_subagent

    if not callable(getattr(store, "load_decision_trace", None)):
        raise ValueError("decision_store_required")
    trace = await store.load_decision_trace(tenant_id, agent_id, run_id)
    if trace is None:
        raise ValueError("decision_trace_not_found")
    return host_plan_subagent({
        "op": "decision_replay", "tenant_id": tenant_id, "agent_id": agent_id,
        "run_id": run_id, "trace": trace,
    })


def replay_model_decisions(
    tenant_id: str, agent_id: str, run_id: str, decisions: list[dict[str, Any]], expected_turns: int,
) -> list[dict[str, Any]]:
    """Verify and replay model proposals without running a provider or a tool."""
    from .native import host_plan_subagent

    return host_plan_subagent({
        "op": "model_trace", "tenant_id": tenant_id, "agent_id": agent_id, "run_id": run_id,
        "decisions": decisions, "expected_turns": expected_turns,
    })


class ReplayProvider:
    """Deterministic queue-based provider for tests.

    With ``stream_deltas=True`` a listener gets each reply as deltas (its text, then each tool call).
    """

    def __init__(
        self,
        turns: list[dict[str, Any] | Callable[[dict[str, Any]], Any]],
        *,
        stream_deltas: bool = False,
    ) -> None:
        self._queue = list(turns)
        self._stream_deltas = stream_deltas
        self.recorded_requests: list[dict[str, Any]] = []

    async def complete(self, request: dict[str, Any], on_delta: DeltaCallback | None = None) -> dict[str, Any]:
        self.recorded_requests.append(request)
        if not self._queue:
            raise RuntimeError(f"ReplayProvider queue exhausted at turn {request.get('turn')}")
        nxt = self._queue.pop(0)
        raw = nxt(request) if callable(nxt) else nxt
        if inspect.isawaitable(raw):
            raw = await raw
        turn = normalize_provider_turn(raw)
        if self._stream_deltas and on_delta is not None:
            if turn["content"]:
                on_delta({"type": "text", "text": turn["content"]})
            for index, c in enumerate(turn["tool_calls"]):
                on_delta(
                    {
                        "type": "tool_call",
                        "index": index,
                        "id": c["id"],
                        "name": c["name"],
                        "arguments": json.dumps(c["arguments"], separators=(",", ":")),
                    }
                )
        return turn


# ── HTTP helpers ────────────────────────────────────────────────────────────


_PROVIDER_IDS = {
    "OpenAI": "openai",
    "Anthropic": "anthropic",
    "OpenAI Responses": "openai_responses",
    "Gemini": "gemini",
}


def _provider_id(label: str) -> str:
    return _PROVIDER_IDS.get(label, label)


def _post_json(url: str, headers: dict[str, str], payload: dict[str, Any], label: str = "HTTP") -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        raise http_error(_provider_id(label), label, err) from None
    except Exception as err:
        if is_transport_failure(err):
            raise transport_error(_provider_id(label), label, err) from err
        raise
    try:
        return json.loads(raw)
    except ValueError as err:
        raise ProviderError(
            f"{label} returned a body that is not JSON: {raw[:200]}",
            provider=_provider_id(label),
            kind="protocol",
            retryable=False,
        ) from err


async def _sse_events(
    url: str, headers: dict[str, str], payload: dict[str, Any], label: str
) -> AsyncIterator[tuple[str | None, str]]:
    """Server-sent events of a streaming POST, as ``(event, data)``.

    The blocking read runs in a thread; events reach this coroutine through a queue, so callbacks
    run on the event loop. When the consumer stops early (the run was cancelled), the thread
    closes the response at its next line.
    """
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[Any] = asyncio.Queue()
    done = object()
    stop = threading.Event()

    def put(item: Any) -> None:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, item)
        except RuntimeError:  # the loop is closed: nobody is listening any more
            stop.set()

    def reader() -> None:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "text/event-stream", **headers},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=300) as resp:
                event: str | None = None
                data: list[str] = []
                for raw in resp:
                    if stop.is_set():
                        return
                    line = raw.decode("utf-8").rstrip("\r\n")
                    if line == "":
                        if data:
                            put((event, "\n".join(data)))
                        event, data = None, []
                        continue
                    if line.startswith(":"):
                        continue
                    field, _, value = line.partition(":")
                    value = value[1:] if value.startswith(" ") else value
                    if field == "event":
                        event = value
                    elif field == "data":
                        data.append(value)
                if data:
                    put((event, "\n".join(data)))
        except urllib.error.HTTPError as err:
            put(http_error(_provider_id(label), label, err))
        except BaseException as err:  # noqa: BLE001 - re-raised on the loop
            put(transport_error(_provider_id(label), label, err) if is_transport_failure(err) else err)
        finally:
            put(done)

    loop.run_in_executor(None, reader)
    try:
        while True:
            item = await queue.get()
            if item is done:
                return
            if isinstance(item, BaseException):
                raise item
            yield item
    finally:
        stop.set()


def _system_text(request: dict[str, Any]) -> str:
    return "\n\n".join(p for p in (request.get("system_stable"), request.get("system_knowledge")) if p)


def _data(a: dict[str, Any]) -> str:
    if a.get("data") is None:
        raise RuntimeError(
            f"attachment {a.get('blob_ref') or a.get('name') or a['media_type']} has no data: "
            "resolve blob_ref before calling the provider"
        )
    return a["data"]


def _is_image(a: dict[str, Any]) -> bool:
    return str(a.get("media_type", "")).startswith("image/")


def _is_pdf(a: dict[str, Any]) -> bool:
    return a.get("media_type") == "application/pdf"


def _unsupported(a: dict[str, Any], provider: str) -> str:
    label = f"{a['name']} ({a['media_type']})" if a.get("name") else a["media_type"]
    return f"[attachment {label} not sent: {provider} does not accept {a['media_type']}]"


# ── OpenAI Chat Completions (and compatible endpoints) ──────────────────────


def _openai_part(a: dict[str, Any]) -> dict[str, Any]:
    url = f"data:{a['media_type']};base64,{_data(a)}" if (_is_image(a) or _is_pdf(a)) else ""
    if _is_image(a):
        return {"type": "image_url", "image_url": {"url": url}}
    if _is_pdf(a):
        return {"type": "file", "file": {"filename": a.get("name") or "document.pdf", "file_data": url}}
    return {"type": "text", "text": _unsupported(a, "Chat Completions")}


def _openai_user_content(text: str, attachments: list[dict[str, Any]] | None) -> Any:
    if not attachments:
        return text
    return ([{"type": "text", "text": text}] if text else []) + [_openai_part(a) for a in attachments]


def _openai_messages(request: dict[str, Any]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    sys = _system_text(request)
    if sys:
        messages.append({"role": "system", "content": sys})
    tool_attachments: list[dict[str, Any]] = []

    def flush() -> None:
        # A tool message carries text only: its attachments follow the turn's tool messages.
        if not tool_attachments:
            return
        parts: list[dict[str, Any]] = []
        for m in tool_attachments:
            parts.append(
                {"type": "text", "text": f"Attachments returned by tool {m['tool_name']} (call_id={m['call_id']}):"}
            )
            parts.extend(_openai_part(a) for a in m["attachments"])
        messages.append({"role": "user", "content": parts})
        tool_attachments.clear()

    for m in request.get("turns", []):
        role = m["role"]
        if role == "user":
            flush()
            messages.append({"role": "user", "content": _openai_user_content(m["content"], m.get("attachments"))})
        elif role == "assistant":
            flush()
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
            reasoning = _openai_replay_reasoning(m.get("replay_envelope"))
            if reasoning is not None:
                msg["reasoning_content"] = reasoning
            messages.append(msg)
        elif role == "tool":
            messages.append({"role": "tool", "tool_call_id": m["call_id"], "content": m["content"]})
            if m.get("attachments"):
                tool_attachments.append(m)
    flush()
    messages.append(
        {"role": "user", "content": _openai_user_content(request["state_turn"], request.get("state_attachments"))}
    )
    return messages


def _openai_usage(usage: dict[str, Any] | None) -> dict[str, Any] | None:
    if not usage:
        return None
    return {
        "input_tokens": usage.get("prompt_tokens", 0),
        "output_tokens": usage.get("completion_tokens", 0),
        "cache_read_tokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0),
    }


def openai_max_tokens_param(base_url: str) -> str:
    """The request field that caps the reply's length. OpenAI itself takes
    ``max_completion_tokens`` (its reasoning models reject ``max_tokens``); most compatible
    endpoints know only ``max_tokens``."""
    host = urllib.parse.urlsplit(base_url).hostname
    return "max_completion_tokens" if host == "api.openai.com" else "max_tokens"


def _openai_replay_reasoning(envelope: Any) -> str | None:
    """DeepSeek, Kimi, GLM and Qwen return a thinking model's reasoning as ``reasoning_content``
    and expect it back on the assistant message: DeepSeek rejects a tool-calling request without
    it (HTTP 400). The OpenAI provider keeps it as the turn's replay envelope ``{"reasoning_content"}``."""
    if isinstance(envelope, dict) and isinstance(envelope.get("reasoning_content"), str):
        return envelope["reasoning_content"]
    return None


def _openai_reasoning_envelope(reasoning: str | None) -> dict[str, str] | None:
    return {"reasoning_content": reasoning} if reasoning else None


class OpenAIProvider:
    """OpenAI Chat Completions, or any endpoint that speaks it (DeepSeek, Kimi, Qwen, GLM, Ollama, ...).

    ``max_tokens_param`` names the field that carries ``max_tokens``. Default:
    ``max_completion_tokens`` for api.openai.com, ``max_tokens`` for any other endpoint.
    """

    def __init__(
        self,
        api_key: str,
        model: str,
        base_url: str = "https://api.openai.com/v1",
        *,
        max_tokens: int | None = None,
        max_tokens_param: Literal["max_tokens", "max_completion_tokens"] | None = None,
        extra_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry: ProviderRetry | Literal[False] | None = None,
    ) -> None:
        self._api_key = api_key
        self.model_id = self._model = model
        self._base_url = base_url.rstrip("/")
        self._max_tokens = max_tokens
        self._max_tokens_param = max_tokens_param or openai_max_tokens_param(self._base_url)
        self._extra_body = dict(extra_body or {})
        self._headers = dict(headers or {})
        self._retry = retry

    async def complete(self, request: dict[str, Any], on_delta: DeltaCallback | None = None) -> dict[str, Any]:
        """One model call. Rate limits, server errors and network failures are retried with
        backoff (``retry``; ``False`` turns it off) as long as nothing has streamed."""
        return await with_provider_retry(self._retry, on_delta, lambda d: self._attempt(request, d))

    async def _attempt(self, request: dict[str, Any], on_delta: DeltaCallback | None) -> dict[str, Any]:
        body: dict[str, Any] = {"model": self._model, "messages": _openai_messages(request)}
        if self._max_tokens is not None:
            body[self._max_tokens_param] = self._max_tokens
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
        if on_delta is not None:
            body["stream"] = True
            body["stream_options"] = {"include_usage": True}
        body.update(self._extra_body)
        url = f"{self._base_url}/chat/completions"
        headers = {"Authorization": f"Bearer {self._api_key}", **self._headers}

        if on_delta is None:
            data = await asyncio.to_thread(_post_json, url, headers, body, "OpenAI")
            msg = (data.get("choices") or [{}])[0].get("message", {})
            tcs = [
                {
                    "id": tc["id"],
                    "name": tc["function"]["name"],
                    "arguments": _safe_json_parse_obj(tc["function"].get("arguments")),
                }
                for tc in msg.get("tool_calls") or []
            ]
            return normalize_provider_turn(
                {
                    "content": msg.get("content") or "",
                    "tool_calls": tcs,
                    "usage": _openai_usage(data.get("usage")),
                    "replay_envelope": _openai_reasoning_envelope(msg.get("reasoning_content")),
                }
            )

        content = ""
        reasoning_content = ""
        usage: dict[str, Any] | None = None
        calls: dict[int, dict[str, Any]] = {}
        async for _event, data in _sse_events(url, headers, body, "OpenAI"):
            if data == "[DONE]":
                break
            chunk = json.loads(data)
            if chunk.get("error"):
                raise stream_error("openai", f"OpenAI stream error: {chunk['error']}", chunk)
            if chunk.get("usage"):
                usage = chunk["usage"]
            delta = ((chunk.get("choices") or [{}])[0] or {}).get("delta") or {}
            if delta.get("reasoning_content"):
                reasoning_content += delta["reasoning_content"]
            reasoning = delta.get("reasoning_content") or delta.get("reasoning")
            if reasoning:
                on_delta({"type": "reasoning", "text": reasoning})
            if delta.get("content"):
                content += delta["content"]
                on_delta({"type": "text", "text": delta["content"]})
            for tc in delta.get("tool_calls") or []:
                index = tc.get("index", 0)
                slot = calls.setdefault(index, {"args": ""})
                fn = tc.get("function") or {}
                if tc.get("id"):
                    slot["id"] = tc["id"]
                if fn.get("name") and not slot.get("name"):
                    slot["name"] = fn["name"]
                if fn.get("arguments"):
                    slot["args"] += fn["arguments"]
                piece: dict[str, Any] = {"type": "tool_call", "index": index}
                if tc.get("id"):
                    piece["id"] = tc["id"]
                if fn.get("name"):
                    piece["name"] = fn["name"]
                if fn.get("arguments"):
                    piece["arguments"] = fn["arguments"]
                on_delta(piece)
        tool_calls = [
            {"id": c.get("id", ""), "name": c["name"], "arguments": _safe_json_parse_obj(c["args"])}
            for _, c in sorted(calls.items())
            if c.get("name")
        ]
        return normalize_provider_turn(
            {
                "content": content,
                "tool_calls": tool_calls,
                "usage": _openai_usage(usage),
                "replay_envelope": _openai_reasoning_envelope(reasoning_content),
            }
        )


# ── Anthropic Messages ──────────────────────────────────────────────────────


def _anthropic_block(a: dict[str, Any]) -> dict[str, Any]:
    if _is_image(a):
        return {"type": "image", "source": {"type": "base64", "media_type": a["media_type"], "data": _data(a)}}
    if _is_pdf(a):
        return {"type": "document", "source": {"type": "base64", "media_type": a["media_type"], "data": _data(a)}}
    return {"type": "text", "text": _unsupported(a, "Anthropic")}


def _anthropic_content(text: str, attachments: list[dict[str, Any]] | None) -> Any:
    if not attachments:
        return text
    return ([{"type": "text", "text": text}] if text else []) + [_anthropic_block(a) for a in attachments]


_CACHEABLE_BLOCKS = ("tool_use", "tool_result", "image", "document")


def _with_conversation_cache_breakpoint(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Mark the end of the conversation before the state turn as a prompt-cache breakpoint, so
    each call reads the earlier turns from the cache and writes only the new ones. Thinking
    blocks and empty text cannot carry one; the messages stay unchanged when no block can."""
    at = len(messages) - 2
    if at < 0:
        return messages
    target = messages[at]
    content = target["content"]
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    if not isinstance(content, list):
        return messages
    for i in range(len(content) - 1, -1, -1):
        block = content[i]
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if (kind == "text" and block.get("text")) or kind in _CACHEABLE_BLOCKS:
            marked = list(content)
            marked[i] = {**block, "cache_control": {"type": "ephemeral"}}
            out = list(messages)
            out[at] = {**target, "content": marked}
            return out
    return messages


def _anthropic_turn(blocks: list[dict[str, Any]], usage: dict[str, Any] | None) -> dict[str, Any]:
    texts = [b["text"] for b in blocks if b.get("type") == "text" and b.get("text")]
    tcs = [
        {"id": b.get("id", ""), "name": b["name"], "arguments": b.get("input") or {}}
        for b in blocks
        if b.get("type") == "tool_use"
    ]
    return normalize_provider_turn(
        {
            "content": "\n".join(texts),
            "tool_calls": tcs,
            "replay_envelope": blocks,
            "usage": (
                {
                    "input_tokens": usage.get("input_tokens", 0),
                    "output_tokens": usage.get("output_tokens", 0),
                    "cache_read_tokens": usage.get("cache_read_input_tokens", 0) or 0,
                    "cache_write_tokens": usage.get("cache_creation_input_tokens", 0) or 0,
                }
                if usage
                else None
            ),
        }
    )


class AnthropicProvider:
    """Anthropic Messages.

    ``prompt_cache`` (default ``True``) sets cache breakpoints after the stable system prompt,
    after the knowledge section, and after the conversation so far. ``False`` sends no
    ``cache_control``.
    """

    def __init__(
        self,
        api_key: str,
        model: str,
        max_tokens: int = 4096,
        base_url: str = "https://api.anthropic.com",
        *,
        extra_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry: ProviderRetry | Literal[False] | None = None,
        prompt_cache: bool = True,
    ) -> None:
        self._prompt_cache = prompt_cache
        self._api_key = api_key
        self.model_id = self._model = model
        self._max_tokens = max_tokens
        self._base_url = base_url.rstrip("/")
        self._extra_body = dict(extra_body or {})
        self._headers = dict(headers or {})
        self._retry = retry

    async def complete(self, request: dict[str, Any], on_delta: DeltaCallback | None = None) -> dict[str, Any]:
        """One model call, retried like ``OpenAIProvider.complete``."""
        return await with_provider_retry(self._retry, on_delta, lambda d: self._attempt(request, d))

    async def _attempt(self, request: dict[str, Any], on_delta: DeltaCallback | None) -> dict[str, Any]:
        cache = {"cache_control": {"type": "ephemeral"}} if self._prompt_cache else {}
        sys_blocks = []
        if request.get("system_stable"):
            sys_blocks.append({"type": "text", "text": request["system_stable"], **cache})
        if request.get("system_knowledge"):
            sys_blocks.append({"type": "text", "text": request["system_knowledge"], **cache})

        messages: list[dict[str, Any]] = []
        pending_tools: list[dict[str, Any]] = []

        def flush() -> None:
            if pending_tools:
                messages.append({"role": "user", "content": list(pending_tools)})
                pending_tools.clear()

        for m in request.get("turns", []):
            if m["role"] == "user":
                flush()
                messages.append({"role": "user", "content": _anthropic_content(m["content"], m.get("attachments"))})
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
                        "content": _anthropic_content(m["content"], m.get("attachments")),
                        "is_error": m.get("is_error", False),
                    }
                )
        flush()
        messages.append(
            {"role": "user", "content": _anthropic_content(request["state_turn"], request.get("state_attachments"))}
        )

        body: dict[str, Any] = {
            "model": self._model,
            "max_tokens": self._max_tokens,
            "system": sys_blocks,
            "messages": _with_conversation_cache_breakpoint(messages) if self._prompt_cache else messages,
        }
        if request.get("allow_tools") and request.get("tools"):
            body["tools"] = [
                {"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
                for t in request["tools"]
            ]
        if on_delta is not None:
            body["stream"] = True
        body.update(self._extra_body)
        url = f"{self._base_url}/v1/messages"
        headers = {"x-api-key": self._api_key, "anthropic-version": "2023-06-01", **self._headers}

        if on_delta is None:
            data = await asyncio.to_thread(_post_json, url, headers, body, "Anthropic")
            return _anthropic_turn(data.get("content") or [], data.get("usage"))

        blocks_by_index: dict[int, dict[str, Any]] = {}
        tool_json: dict[int, str] = {}
        tool_ordinal: dict[int, int] = {}
        usage: dict[str, Any] = {}
        async for _event, raw in _sse_events(url, headers, body, "Anthropic"):
            data = json.loads(raw)
            kind = data.get("type")
            if kind == "message_start":
                usage.update((data.get("message") or {}).get("usage") or {})
            elif kind == "content_block_start":
                block = dict(data["content_block"])
                blocks_by_index[data["index"]] = block
                if block.get("type") == "tool_use":
                    index = len(tool_ordinal)
                    tool_ordinal[data["index"]] = index
                    tool_json[data["index"]] = ""
                    on_delta({"type": "tool_call", "index": index, "id": block.get("id", ""), "name": block["name"]})
            elif kind == "content_block_delta":
                block = blocks_by_index.get(data["index"])
                d = data.get("delta") or {}
                if block is None:
                    continue
                if d.get("type") == "text_delta":
                    block["text"] = block.get("text", "") + d["text"]
                    on_delta({"type": "text", "text": d["text"]})
                elif d.get("type") == "input_json_delta":
                    tool_json[data["index"]] = tool_json.get(data["index"], "") + d["partial_json"]
                    on_delta(
                        {"type": "tool_call", "index": tool_ordinal.get(data["index"], 0), "arguments": d["partial_json"]}
                    )
                elif d.get("type") == "thinking_delta":
                    block["thinking"] = block.get("thinking", "") + d["thinking"]
                    on_delta({"type": "reasoning", "text": d["thinking"]})
                elif d.get("type") == "signature_delta":
                    block["signature"] = block.get("signature", "") + d["signature"]
            elif kind == "content_block_stop":
                block = blocks_by_index.get(data["index"])
                if block is not None and block.get("type") == "tool_use":
                    raw_json = tool_json.get(data["index"], "")
                    block["input"] = _safe_json_parse_obj(raw_json) if raw_json else {}
            elif kind == "message_delta":
                usage.update(data.get("usage") or {})
            elif kind == "error":
                raise stream_error("anthropic", f"Anthropic stream error: {data.get('error')}", data)
        blocks = [blocks_by_index[i] for i in sorted(blocks_by_index)]
        return _anthropic_turn(blocks, usage)


# ── OpenAI Responses ────────────────────────────────────────────────────────


def _data_url(a: dict[str, Any]) -> str:
    return f"data:{a['media_type']};base64,{_data(a)}"


def _responses_part(a: dict[str, Any]) -> dict[str, Any]:
    if _is_image(a):
        return {"type": "input_image", "image_url": _data_url(a)}
    if _is_pdf(a):
        return {"type": "input_file", "filename": a.get("name") or "document.pdf", "file_data": _data_url(a)}
    return {"type": "input_text", "text": _unsupported(a, "the Responses API")}


def _responses_content(text: str, attachments: list[dict[str, Any]] | None) -> Any:
    if not attachments:
        return text
    return ([{"type": "input_text", "text": text}] if text else []) + [_responses_part(a) for a in attachments]


def _replay_response_items(items: list[Any]) -> list[dict[str, Any]]:
    """Output items of an earlier response, made fit to send back as input with ``store: false``."""
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind == "reasoning":
            # Without encrypted content the server would look the item up, and nothing is stored.
            if item.get("encrypted_content"):
                out.append(
                    {
                        "type": "reasoning",
                        "id": item.get("id"),
                        "summary": item.get("summary") or [],
                        "encrypted_content": item["encrypted_content"],
                    }
                )
        elif kind == "function_call":
            out.append(
                {
                    "type": "function_call",
                    "call_id": item.get("call_id"),
                    "name": item.get("name"),
                    "arguments": item.get("arguments") or "{}",
                }
            )
        elif kind == "message":
            text = "".join(
                p.get("text", "") for p in item.get("content") or [] if isinstance(p, dict) and p.get("type") == "output_text"
            )
            if text:
                out.append({"role": "assistant", "content": text})
    return out


def _responses_input(request: dict[str, Any]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for m in request.get("turns", []):
        role = m["role"]
        if role == "user":
            items.append({"role": "user", "content": _responses_content(m["content"], m.get("attachments"))})
        elif role == "assistant":
            if isinstance(m.get("replay_envelope"), list):
                items.extend(_replay_response_items(m["replay_envelope"]))
            else:
                if m.get("content"):
                    items.append({"role": "assistant", "content": m["content"]})
                for tc in m.get("tool_calls") or []:
                    items.append(
                        {
                            "type": "function_call",
                            "call_id": tc["id"],
                            "name": tc["name"],
                            "arguments": json.dumps(tc["arguments"]),
                        }
                    )
        elif role == "tool":
            output: Any = m["content"]
            if m.get("attachments"):
                output = [{"type": "input_text", "text": m["content"]}] + [_responses_part(a) for a in m["attachments"]]
            items.append({"type": "function_call_output", "call_id": m["call_id"], "output": output})
    items.append({"role": "user", "content": _responses_content(request["state_turn"], request.get("state_attachments"))})
    return items


def _responses_turn(data: dict[str, Any]) -> dict[str, Any]:
    output = data.get("output") or []
    content = ""
    tool_calls: list[dict[str, Any]] = []
    for item in output:
        if item.get("type") == "message":
            for part in item.get("content") or []:
                if isinstance(part, dict) and part.get("type") == "output_text":
                    content += part.get("text") or ""
        elif item.get("type") == "function_call":
            tool_calls.append(
                {
                    "id": item.get("call_id", ""),
                    "name": item["name"],
                    "arguments": _safe_json_parse_obj(item.get("arguments") or "{}"),
                }
            )
    usage = data.get("usage")
    return normalize_provider_turn(
        {
            "content": content,
            "tool_calls": tool_calls,
            "replay_envelope": output,
            "usage": (
                {
                    "input_tokens": usage.get("input_tokens", 0),
                    "output_tokens": usage.get("output_tokens", 0),
                    "cache_read_tokens": (usage.get("input_tokens_details") or {}).get("cached_tokens", 0),
                }
                if usage
                else None
            ),
        }
    )


class OpenAIResponsesProvider:
    """OpenAI Responses API. Requests are stateless (``store: false``).

    With ``reasoning`` (for example ``{"effort": "medium", "summary": "auto"}``), the model's
    encrypted reasoning is requested and sent back on later turns, so a reasoning model keeps its
    chain of thought across tool calls.
    """

    def __init__(
        self,
        api_key: str,
        model: str,
        base_url: str = "https://api.openai.com/v1",
        *,
        max_tokens: int | None = None,
        reasoning: dict[str, Any] | None = None,
        extra_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry: ProviderRetry | Literal[False] | None = None,
    ) -> None:
        self._api_key = api_key
        self.model_id = self._model = model
        self._base_url = base_url.rstrip("/")
        self._max_tokens = max_tokens
        self._reasoning = reasoning
        self._extra_body = dict(extra_body or {})
        self._headers = dict(headers or {})
        self._retry = retry

    async def complete(self, request: dict[str, Any], on_delta: DeltaCallback | None = None) -> dict[str, Any]:
        """One model call, retried like ``OpenAIProvider.complete``."""
        return await with_provider_retry(self._retry, on_delta, lambda d: self._attempt(request, d))

    async def _attempt(self, request: dict[str, Any], on_delta: DeltaCallback | None) -> dict[str, Any]:
        body: dict[str, Any] = {"model": self._model, "input": _responses_input(request), "store": False}
        instructions = _system_text(request)
        if instructions:
            body["instructions"] = instructions
        if self._max_tokens is not None:
            body["max_output_tokens"] = self._max_tokens
        if self._reasoning:
            body["reasoning"] = self._reasoning
            body["include"] = ["reasoning.encrypted_content"]
        if request.get("allow_tools") and request.get("tools"):
            body["tools"] = [
                {
                    "type": "function",
                    "name": t["name"],
                    "description": t["description"],
                    "parameters": t["parameters"],
                    "strict": False,
                }
                for t in request["tools"]
            ]
        if on_delta is not None:
            body["stream"] = True
        body.update(self._extra_body)
        url = f"{self._base_url}/responses"
        headers = {"Authorization": f"Bearer {self._api_key}", **self._headers}

        if on_delta is None:
            return _responses_turn(await asyncio.to_thread(_post_json, url, headers, body, "OpenAI Responses"))

        tool_index: dict[int, int] = {}
        final: dict[str, Any] | None = None
        async for _event, raw in _sse_events(url, headers, body, "OpenAI Responses"):
            if raw == "[DONE]":
                break
            data = json.loads(raw)
            kind = data.get("type")
            if kind == "response.output_text.delta":
                on_delta({"type": "text", "text": data["delta"]})
            elif kind in ("response.reasoning_summary_text.delta", "response.reasoning_text.delta"):
                on_delta({"type": "reasoning", "text": data["delta"]})
            elif kind == "response.output_item.added":
                item = data.get("item") or {}
                if item.get("type") == "function_call":
                    index = len(tool_index)
                    tool_index[data.get("output_index", 0)] = index
                    on_delta({"type": "tool_call", "index": index, "id": item.get("call_id"), "name": item.get("name")})
            elif kind == "response.function_call_arguments.delta":
                on_delta(
                    {
                        "type": "tool_call",
                        "index": tool_index.get(data.get("output_index", 0), 0),
                        "arguments": data["delta"],
                    }
                )
            elif kind in ("response.completed", "response.incomplete"):
                final = data.get("response") or {}
            elif kind == "response.failed":
                response = data.get("response") or {}
                message = (response.get("error") or {}).get("message") or "unknown error"
                raise stream_error("openai_responses", f"OpenAI Responses failed: {message}", response)
            elif kind == "error":
                raise stream_error(
                    "openai_responses", f"OpenAI Responses stream error: {data.get('message') or data}", data
                )
        if final is None:
            raise ProviderError(
                "OpenAI Responses stream ended without a completed response",
                provider="openai_responses",
                kind="transport",
                retryable=True,
            )
        return _responses_turn(final)


# ── Google Gemini ───────────────────────────────────────────────────────────

#: Prefix of call ids made up for Gemini function calls that come without an id.
GEMINI_CALL_PREFIX = "gemini-call-"


def _gemini_inline(a: dict[str, Any]) -> dict[str, Any]:
    return {"inlineData": {"mimeType": a["media_type"], "data": _data(a)}}


def _gemini_parts(text: str, attachments: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = [{"text": text}] if text else []
    for a in attachments or []:
        parts.append(_gemini_inline(a) if (_is_image(a) or _is_pdf(a)) else {"text": _unsupported(a, "Gemini")})
    return parts or [{"text": ""}]


def _gemini_contents(request: dict[str, Any]) -> list[dict[str, Any]]:
    contents: list[dict[str, Any]] = []

    def push(role: str, parts: list[dict[str, Any]]) -> None:
        # Gemini expects turns to alternate: merge consecutive turns of one role.
        if contents and contents[-1]["role"] == role:
            contents[-1]["parts"].extend(parts)
        else:
            contents.append({"role": role, "parts": list(parts)})

    for m in request.get("turns", []):
        role = m["role"]
        if role == "user":
            push("user", _gemini_parts(m["content"], m.get("attachments")))
        elif role == "assistant":
            if isinstance(m.get("replay_envelope"), list):
                push("model", m["replay_envelope"])
            else:
                parts: list[dict[str, Any]] = [{"text": m["content"]}] if m.get("content") else []
                for tc in m.get("tool_calls") or []:
                    call: dict[str, Any] = {"name": tc["name"], "args": tc["arguments"]}
                    if not tc["id"].startswith(GEMINI_CALL_PREFIX):
                        call["id"] = tc["id"]
                    parts.append({"functionCall": call})
                push("model", parts or [{"text": ""}])
        elif role == "tool":
            response: dict[str, Any] = {
                "name": m["tool_name"],
                "response": {"error": m["content"]} if m.get("is_error") else {"result": m["content"]},
            }
            if not m["call_id"].startswith(GEMINI_CALL_PREFIX):
                response["id"] = m["call_id"]
            tool_parts: list[dict[str, Any]] = [{"functionResponse": response}]
            tool_parts.extend(_gemini_inline(a) for a in m.get("attachments") or [] if _is_image(a) or _is_pdf(a))
            push("user", tool_parts)
    push("user", _gemini_parts(request["state_turn"], request.get("state_attachments")))
    return contents


def _merge_gemini_parts(parts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge streamed parts: adjacent text parts of one kind join, keeping any thought signature."""
    out: list[dict[str, Any]] = []
    for p in parts:
        last = out[-1] if out else None
        if (
            last is not None
            and isinstance(p.get("text"), str)
            and not p.get("functionCall")
            and isinstance(last.get("text"), str)
            and not last.get("functionCall")
            and bool(p.get("thought")) == bool(last.get("thought"))
            and not (last.get("thoughtSignature") and p.get("thoughtSignature"))
        ):
            last["text"] += p["text"]
            if p.get("thoughtSignature"):
                last["thoughtSignature"] = p["thoughtSignature"]
        else:
            out.append(dict(p))
    return out


def _gemini_turn(parts: list[dict[str, Any]], data: dict[str, Any], turn: int) -> dict[str, Any]:
    feedback = data.get("promptFeedback") or {}
    if not data.get("candidates") and feedback.get("blockReason"):
        raise ProviderError(
            f"Gemini blocked the prompt: {feedback['blockReason']}",
            provider="gemini",
            kind="invalid_request",
            retryable=False,
            provider_code=feedback["blockReason"],
        )
    content = ""
    tool_calls: list[dict[str, Any]] = []
    for p in parts:
        if isinstance(p.get("text"), str) and not p.get("thought"):
            content += p["text"]
        if p.get("functionCall"):
            fc = p["functionCall"]
            tool_calls.append(
                {
                    "id": fc.get("id") or f"{GEMINI_CALL_PREFIX}{turn}-{len(tool_calls)}",
                    "name": fc["name"],
                    "arguments": fc.get("args") or {},
                }
            )
    u = data.get("usageMetadata")
    return normalize_provider_turn(
        {
            "content": content,
            "tool_calls": tool_calls,
            "replay_envelope": parts,
            "usage": (
                {
                    "input_tokens": u.get("promptTokenCount", 0),
                    "output_tokens": u.get("candidatesTokenCount", 0) + u.get("thoughtsTokenCount", 0),
                    "cache_read_tokens": u.get("cachedContentTokenCount", 0),
                }
                if u
                else None
            ),
        }
    )


class GeminiProvider:
    """Google Gemini (Generative Language API).

    The model's parts, thought signatures included, are sent back verbatim on later turns, as
    Gemini requires for multi-step tool use. ``thinking`` becomes ``thinkingConfig``, for example
    ``{"thinkingBudget": 1024, "includeThoughts": True}``.
    """

    def __init__(
        self,
        api_key: str,
        model: str,
        base_url: str = "https://generativelanguage.googleapis.com/v1beta",
        *,
        max_tokens: int | None = None,
        thinking: dict[str, Any] | None = None,
        extra_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry: ProviderRetry | Literal[False] | None = None,
    ) -> None:
        self._api_key = api_key
        self.model_id = self._model = model
        self._base_url = base_url.rstrip("/")
        self._max_tokens = max_tokens
        self._thinking = thinking
        self._extra_body = dict(extra_body or {})
        self._headers = dict(headers or {})
        self._retry = retry

    async def complete(self, request: dict[str, Any], on_delta: DeltaCallback | None = None) -> dict[str, Any]:
        """One model call, retried like ``OpenAIProvider.complete``."""
        return await with_provider_retry(self._retry, on_delta, lambda d: self._attempt(request, d))

    async def _attempt(self, request: dict[str, Any], on_delta: DeltaCallback | None) -> dict[str, Any]:
        generation: dict[str, Any] = {}
        if self._max_tokens is not None:
            generation["maxOutputTokens"] = self._max_tokens
        if self._thinking:
            generation["thinkingConfig"] = self._thinking
        body: dict[str, Any] = {"contents": _gemini_contents(request)}
        sys = _system_text(request)
        if sys:
            body["systemInstruction"] = {"parts": [{"text": sys}]}
        if generation:
            body["generationConfig"] = generation
        if request.get("allow_tools") and request.get("tools"):
            body["tools"] = [
                {
                    "functionDeclarations": [
                        {"name": t["name"], "description": t["description"], "parametersJsonSchema": t["parameters"]}
                        for t in request["tools"]
                    ]
                }
            ]
        body.update(self._extra_body)
        model = urllib.parse.quote(self._model, safe="")
        headers = {"x-goog-api-key": self._api_key, **self._headers}
        turn = request.get("turn", 0)

        if on_delta is None:
            data = await asyncio.to_thread(
                _post_json, f"{self._base_url}/models/{model}:generateContent", headers, body, "Gemini"
            )
            parts = ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
            return _gemini_turn(_merge_gemini_parts(parts), data, turn)

        url = f"{self._base_url}/models/{model}:streamGenerateContent?alt=sse"
        parts: list[dict[str, Any]] = []
        last: dict[str, Any] = {}
        calls = 0
        async for _event, raw in _sse_events(url, headers, body, "Gemini"):
            chunk = json.loads(raw)
            if chunk.get("error"):
                message = (chunk["error"] or {}).get("message") or chunk["error"]
                raise stream_error("gemini", f"Gemini stream error: {message}", chunk)
            last = {**last, **chunk, "usageMetadata": chunk.get("usageMetadata") or last.get("usageMetadata")}
            for p in ((chunk.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []:
                parts.append(p)
                if isinstance(p.get("text"), str) and p["text"]:
                    on_delta({"type": "reasoning" if p.get("thought") else "text", "text": p["text"]})
                if p.get("functionCall"):
                    fc = p["functionCall"]
                    on_delta(
                        {
                            "type": "tool_call",
                            "index": calls,
                            "id": fc.get("id") or f"{GEMINI_CALL_PREFIX}{turn}-{calls}",
                            "name": fc["name"],
                            "arguments": json.dumps(fc.get("args") or {}),
                        }
                    )
                    calls += 1
        return _gemini_turn(_merge_gemini_parts(parts), last, turn)
