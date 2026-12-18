"""What the model sees when a tool fails, and how provider failures are classified and retried."""

from __future__ import annotations

import asyncio
import json
import socketserver
import threading
import time
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

import pytest

from deepstrike import (
    AnthropicProvider,
    OpenAIProvider,
    ProviderError,
    ProviderRetry,
    ReplayProvider,
    ToolError,
    define_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import classify_provider_error, format_tool_error

# ── Tool errors ─────────────────────────────────────────────────────────────


async def _tool_message_after(fn: Callable[[dict[str, Any]], Any]) -> dict[str, Any]:
    provider = ReplayProvider(
        [
            {"content": "", "tool_calls": [{"id": "c1", "name": "lookup", "arguments": {}}]},
            {"content": "done"},
        ]
    )
    lookup = tool(name="lookup", description="lookup")(fn)
    outcome = await run_agent(define_agent(id="tool-errors", model=provider, tools=[lookup]), "Look it up.")
    assert outcome["status"] == "completed"
    return next(m for m in provider.recorded_requests[1]["turns"] if m["role"] == "tool")


async def test_tool_error_reaches_the_model_as_message_code_hint() -> None:
    def fail(_args: dict[str, Any]) -> Any:
        raise ToolError("no such file: a.txt", code="not_found", hint="call list_files first")

    msg = await _tool_message_after(fail)
    assert msg["is_error"] is True
    assert json.loads(msg["content"]) == {
        "message": "no such file: a.txt",
        "code": "not_found",
        "hint": "call list_files first",
    }


async def test_plain_exception_reaches_the_model_as_its_message() -> None:
    def fail(_args: dict[str, Any]) -> Any:
        raise RuntimeError("disk full")

    msg = await _tool_message_after(fail)
    assert msg["is_error"] is True
    assert msg["content"] == "disk full"


def test_format_tool_error_keeps_code_cause_and_custom_name() -> None:
    class QuotaError(Exception):
        code = "quota"

    assert json.loads(format_tool_error(QuotaError("over quota"))) == {
        "message": "over quota",
        "name": "QuotaError",
        "code": "quota",
    }
    assert json.loads(format_tool_error(ToolError("failed", cause=OSError("socket closed")))) == {
        "message": "failed",
        "code": "internal",
        "cause": "socket closed",
    }


# ── Provider errors ─────────────────────────────────────────────────────────


class _HTTPError(Exception):
    def __init__(self, status: int, message: str = "", body: Any = None) -> None:
        super().__init__(message or f"HTTP {status}")
        self.status_code = status
        self.body = body


def test_classify_provider_error_sorts_failures_into_kinds() -> None:
    def c(err: BaseException) -> tuple[str, bool]:
        e = classify_provider_error("p", err)
        return e.kind, e.retryable

    assert c(_HTTPError(429)) == ("rate_limit", True)
    assert c(_HTTPError(429, body={"error": {"code": "insufficient_quota"}})) == ("rate_limit", False)
    assert c(_HTTPError(503)) == ("model_unavailable", True)
    assert c(_HTTPError(529, body={"type": "error", "error": {"type": "overloaded_error"}})) == ("model_unavailable", True)
    assert c(_HTTPError(404)) == ("model_unavailable", False)
    assert c(_HTTPError(401)) == ("auth", False)
    assert c(_HTTPError(413)) == ("context_overflow", False)
    assert c(_HTTPError(400, "prompt is too long: 210000 tokens > 200000 maximum")) == ("context_overflow", False)
    assert c(ConnectionResetError(54, "Connection reset by peer")) == ("transport", True)
    assert c(urllib.error.URLError(ConnectionRefusedError(61, "refused"))) == ("transport", True)
    assert c(ValueError("something else")) == ("unknown", False)
    own = ProviderError("m", provider="x", kind="auth", retryable=False)
    assert classify_provider_error("p", own) is own


class _LocalHTTPServer(ThreadingHTTPServer):
    def server_bind(self) -> None:
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]


class _Server:
    def __init__(self, respond: Callable[[int, BaseHTTPRequestHandler], None]) -> None:
        self.calls = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                self.rfile.read(int(self.headers["Content-Length"]))
                outer.calls += 1
                respond(outer.calls, self)

            def log_message(self, *_args: Any) -> None:
                pass

        self._httpd = _LocalHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._httpd.server_address[1]}"
        threading.Thread(target=self._httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


def _json(h: BaseHTTPRequestHandler, status: int, body: Any, headers: dict[str, str] | None = None) -> None:
    raw = json.dumps(body).encode()
    h.send_response(status)
    h.send_header("Content-Type", "application/json")
    h.send_header("Content-Length", str(len(raw)))
    for k, v in (headers or {}).items():
        h.send_header(k, v)
    h.end_headers()
    h.wfile.write(raw)


def _sse(h: BaseHTTPRequestHandler, events: list[Any]) -> None:
    h.send_response(200)
    h.send_header("Content-Type", "text/event-stream")
    h.end_headers()
    for ev in events:
        h.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
        h.wfile.flush()


OK = {"choices": [{"message": {"content": "hi"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}
REQUEST = {"turn": 1, "system_stable": "", "system_knowledge": "", "turns": [], "state_turn": "go", "tools": []}
FAST = ProviderRetry(base_delay=0.001, max_delay=1.0)


async def test_429_is_retried_after_retry_after_then_succeeds() -> None:
    server = _Server(
        lambda n, h: _json(h, 429, {"error": {"code": "rate_limit_exceeded", "message": "slow down"}}, {"Retry-After": "0"})
        if n == 1
        else _json(h, 200, OK)
    )
    try:
        turn = await OpenAIProvider("k", "m", server.base, retry=FAST).complete(REQUEST)
        assert turn["content"] == "hi"
        assert server.calls == 2
    finally:
        server.close()


async def test_server_errors_are_retried_then_raised_as_provider_error() -> None:
    server = _Server(lambda _n, h: _json(h, 529, {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}))
    try:
        p = AnthropicProvider("k", "m", base_url=server.base, retry=ProviderRetry(max_retries=2, base_delay=0.001))
        with pytest.raises(ProviderError) as info:
            await p.complete(REQUEST)
        err = info.value
        assert (err.provider, err.kind, err.retryable) == ("anthropic", "model_unavailable", True)
        assert (err.http_status, err.provider_code) == (529, "overloaded_error")
        assert server.calls == 3
    finally:
        server.close()


async def test_rejected_request_is_not_retried() -> None:
    server = _Server(lambda _n, h: _json(h, 400, {"error": {"type": "invalid_request_error", "code": None, "message": "bad schema"}}))
    try:
        with pytest.raises(ProviderError) as info:
            await OpenAIProvider("k", "m", server.base, retry=FAST).complete(REQUEST)
        assert (info.value.kind, info.value.retryable) == ("invalid_request", False)
        assert str(info.value).startswith("OpenAI HTTP 400: ")
        assert server.calls == 1
    finally:
        server.close()


async def test_retry_false_and_long_retry_after() -> None:
    server = _Server(lambda _n, h: _json(h, 503, {"error": {"message": "busy"}}, {"Retry-After": "120"}))
    try:
        with pytest.raises(ProviderError):
            await OpenAIProvider("k", "m", server.base, retry=False).complete(REQUEST)
        assert server.calls == 1
        started = time.monotonic()
        with pytest.raises(ProviderError) as info:
            await OpenAIProvider("k", "m", server.base, retry=FAST).complete(REQUEST)
        assert info.value.retry_after == 120
        assert server.calls == 2, "raised at once, so the caller can reschedule"
        assert time.monotonic() - started < 5
    finally:
        server.close()


async def test_stream_failing_before_output_is_retried_after_output_is_not() -> None:
    overloaded = {"error": {"type": "overloaded_error", "message": "Overloaded"}}

    def respond(n: int, h: BaseHTTPRequestHandler) -> None:
        if n == 1:
            _sse(h, [overloaded])
        elif n == 2:
            _sse(h, [{"choices": [{"delta": {"content": "Hi"}}]}, {"choices": [], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}])
        else:
            _sse(h, [{"choices": [{"delta": {"content": "par"}}]}, overloaded])

    server = _Server(respond)
    try:
        p = OpenAIProvider("k", "m", server.base, retry=FAST)
        deltas: list[str] = []
        turn = await p.complete(REQUEST, on_delta=lambda d: deltas.append(d["text"]))
        assert turn["content"] == "Hi" and deltas == ["Hi"] and server.calls == 2

        later: list[str] = []
        with pytest.raises(ProviderError) as info:
            await p.complete(REQUEST, on_delta=lambda d: later.append(d["text"]))
        assert info.value.kind == "model_unavailable" and info.value.retryable
        assert later == ["par"] and server.calls == 3
    finally:
        server.close()


async def test_connection_refused_is_a_retried_transport_error() -> None:
    server = _Server(lambda _n, h: _json(h, 200, OK))
    base = server.base
    server.close()  # nothing listens on the port now
    with pytest.raises(ProviderError) as info:
        await OpenAIProvider("k", "m", base, retry=ProviderRetry(max_retries=1, base_delay=0.001)).complete(REQUEST)
    assert (info.value.kind, info.value.retryable) == ("transport", True)


async def test_cancelling_during_backoff_stops_the_retry() -> None:
    server = _Server(lambda _n, h: _json(h, 503, {}))
    try:
        p = OpenAIProvider("k", "m", server.base, retry=ProviderRetry(base_delay=10, max_delay=20))
        task = asyncio.create_task(p.complete(REQUEST))
        await asyncio.sleep(0.3)
        started = time.monotonic()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert time.monotonic() - started < 2
        assert server.calls == 1
    finally:
        server.close()


async def test_inferred_tool_validates_named_arguments_and_injects_context():
    calls = []

    @tool
    async def refund(order_id: str, amount: float, *, ctx, flags: list[bool] | None = None):
        """Refund a purchase."""
        calls.append((order_id, amount, flags, ctx["call_id"]))
        return order_id

    assert refund.schema["name"] == "refund"
    assert refund.schema["description"] == "Refund a purchase."
    schema = refund.schema["parameters"]
    assert schema["required"] == ["order_id", "amount"]
    assert "ctx" not in schema["properties"]
    assert schema["properties"]["amount"] == {"type": "number"}
    for invalid in ({"amount": True}, {"amount": "1"}, {"flags": [1]}, {"ctx": {}}, {"extra": 3}):
        with pytest.raises(ToolError) as err:
            await refund.fn({"order_id": "r1", "amount": 1, **invalid}, {})
        assert err.value.code == "invalid_tool_arguments"
    assert not calls
    model = ReplayProvider([
        {"content": "", "tool_calls": [{"id": "a", "name": "refund",
          "arguments": {"order_id": "r1", "amount": 1.5}}]},
        {"content": "Done"},
    ])
    result = await define_agent(model=model, tools=[refund]).run("Refund")
    assert result["status"] == "completed"
    assert calls == [("r1", 1.5, None, "a")]


async def test_close_contexts_and_structured_host_errors(tmp_path):
    from deepstrike import DeepStrikeError, open_local_storage

    async with open_local_storage(str(tmp_path)) as local:
        assert await local.store.list_timers("test", "agent") == []
    local.close()
    with pytest.raises(DeepStrikeError) as closed:
        await local.store.list_timers("test", "agent")
    assert closed.value.code == "store_closed"
    with open_local_storage(str(tmp_path)) as reopened:
        assert await reopened.store.list_timers("test", "agent") == []
    with pytest.raises(DeepStrikeError) as error:
        await define_agent(model=ReplayProvider([]), archive=True).run("read")
    assert error.value.code == "decision_store_required"


async def test_named_typed_tool_infers_and_args_dict_tools_stay_explicit():
    from deepstrike import approval_resolution
    from deepstrike.errors import InvalidInput

    @tool("lookup_order", "Find an order.")
    async def lookup(order_id: str, *, ctx):
        return order_id

    assert lookup.schema["name"] == "lookup_order"
    assert lookup.schema["parameters"]["required"] == ["order_id"]
    assert await lookup.fn({"order_id": "o1"}, {}) == "o1"

    @tool("echo", "Echo.")
    async def echo(args: dict[str, Any]):
        return args

    assert echo.schema["parameters"] == {"type": "object", "properties": {}}
    assert await echo.fn({"any": 1}, {}) == {"any": 1}

    with pytest.raises(InvalidInput) as error:
        approval_resolution({"kind": "external_tool"}, approved=True, responder="alice")
    assert error.value.code == "not_an_approval"
    assert isinstance(error.value, ValueError)
