"""Conversation history, attachments (images), streamed provider deltas, and provider wire formats."""

from __future__ import annotations

import base64
import json
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

import pytest

from deepstrike import (
    AnthropicProvider,
    DeepStrikeError,
    GeminiProvider,
    OpenAIProvider,
    OpenAIResponsesProvider,
    ProviderError,
    ReplayProvider,
    attachment,
    create_runtime,
    define_agent,
    open_local_storage,
    run_agent,
    stream_agent,
    tool,
    tool_result,
)

PNG = bytes.fromhex("89504e470d0a1a0a0000000d49484452")
PNG_B64 = base64.b64encode(PNG).decode()

CONVERSATION = [
    {"role": "user", "content": "What is on the home page?"},
    {"role": "assistant", "content": "", "tool_calls": [{"id": "h1", "name": "look", "arguments": {}}]},
    {"role": "tool", "call_id": "h1", "tool_name": "look", "content": "a hero banner", "is_error": False},
    {"role": "assistant", "content": "A hero banner."},
]


def as_rendered(turns: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The kernel renders assistant messages with every field present."""
    return [{"tool_calls": [], "replay_envelope": None, **m} if m["role"] == "assistant" else m for m in turns]


async def test_run_agent_continues_from_history() -> None:
    provider = ReplayProvider([{"content": "It is green now."}])
    outcome = await run_agent(define_agent(id="chat", model=provider), "Make it green.", history=CONVERSATION)
    assert outcome["status"] == "completed"
    req = provider.recorded_requests[0]
    assert req["turns"] == as_rendered(CONVERSATION)
    assert "goal: Make it green." in req["state_turn"]


async def test_continue_from_preserves_visible_messages_attachments_and_trust() -> None:
    @tool(name="lookup", description="Read", side_effect="read_only")
    async def lookup(_args: dict) -> str:
        return "private result"

    model = ReplayProvider([
        {"content": "private plan", "replay_envelope": {"reasoning_content": "hidden"},
         "tool_calls": [{"id": "q", "name": "lookup", "arguments": {}}]},
        {"content": "42"}, {"content": "84"}, {"content": "85"},
    ])
    agent = define_agent(id="chat", model=model, tools=[lookup])
    first = await agent.run("Read", attachments=[attachment("image/png", PNG)], trigger_trust="untrusted_external")
    assert first["status"] == "completed"
    assert [(m["role"], m["content"]) for m in first["messages"]] == [("user", "Read"), ("assistant", "42")]
    assert first["messages"][0]["attachments"][0]["data"] == PNG_B64
    assert "hidden" not in json.dumps(first["messages"]) and "private" not in json.dumps(first["messages"])
    with pytest.raises(DeepStrikeError) as error:
        await agent.run("Invalid", history=[], continue_from=first)
    assert error.value.code == "invalid_conversation"
    second = await stream_agent(agent, "Double", continue_from=json.loads(json.dumps(first))).outcome()
    assert first["run_id"] != second["run_id"]
    assert model.recorded_requests[2]["turns"] == first["messages"]
    assert second["tainted"] is True
    third = await agent.run("Add one", continue_from=second)
    assert model.recorded_requests[3]["turns"] == second["messages"]
    assert [m["content"] for m in third["messages"]] == ["Read", "42", "Double", "84", "Add one", "85"]
    assert third["tainted"] is True


async def test_malformed_history_is_rejected() -> None:
    agent = define_agent(id="chat", model=ReplayProvider([]))
    bad = [{"role": "tool", "call_id": "zz", "tool_name": "t", "content": "", "is_error": False}]
    with pytest.raises(Exception, match="no assistant tool call"):
        await run_agent(agent, "x", history=bad)


async def test_goal_attachment_goes_to_blob_store_and_back(tmp_path) -> None:
    storage = open_local_storage(str(tmp_path))

    @tool(name="send", description="send", side_effect="write_irreversible")
    async def send(_args: dict) -> str:
        return "sent"

    provider = ReplayProvider([{"content": "", "tool_calls": [{"id": "c1", "name": "send", "arguments": {}}]}])
    agent = define_agent(
        id="vision", model=provider, tools=[send], governance={"rules": [{"tool_pattern": "send", "action": "defer"}]}
    )
    outcome = await run_agent(
        agent,
        "Describe and send.",
        store=storage.store,
        blob_store=storage.blob_store,
        attachments=[attachment("image/png", PNG, name="screen.png")],
    )
    assert outcome["status"] == "suspended"
    sent = provider.recorded_requests[0]["state_attachments"][0]
    assert sent["data"] == PNG_B64
    assert sent["blob_ref"]
    assert sent["byte_len"] == len(PNG)
    snapshot = json.dumps(outcome["snapshot"])
    assert PNG_B64 not in snapshot
    assert sent["blob_ref"] in snapshot


async def test_tool_returns_screenshot_with_tool_result(tmp_path) -> None:
    storage = open_local_storage(str(tmp_path))

    @tool(name="screenshot", description="screenshot")
    async def screenshot(_args: dict) -> Any:
        return tool_result({"width": 4}, [attachment("image/png", PNG)])

    provider = ReplayProvider(
        [
            {"content": "", "tool_calls": [{"id": "s1", "name": "screenshot", "arguments": {}}]},
            {"content": "Looks fine."},
        ]
    )
    outcome = await run_agent(
        define_agent(id="qa", model=provider, tools=[screenshot]),
        "Check.",
        store=storage.store,
        blob_store=storage.blob_store,
    )
    assert outcome["status"] == "completed"
    tool_msg = next(m for m in provider.recorded_requests[1]["turns"] if m["role"] == "tool")
    assert tool_msg["content"] == json.dumps({"width": 4})
    assert tool_msg["attachments"][0]["data"] == PNG_B64
    assert tool_msg["attachments"][0]["blob_ref"]


async def test_inbox_event_carries_attachments_and_history(tmp_path) -> None:
    storage = open_local_storage(str(tmp_path))
    provider = ReplayProvider([{"content": "Seen."}])
    runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)
    handle = runtime.mount(define_agent(id="inbox-agent", model=provider))
    await handle.push_inbox(
        source="user",
        payload={"goal": "And this one?", "attachments": [attachment("image/png", PNG)], "history": CONVERSATION},
    )
    report = await handle.tick_once()
    assert report["outcome"]["status"] == "completed"
    req = provider.recorded_requests[0]
    assert req["turns"] == as_rendered(CONVERSATION)
    assert req["state_attachments"][0]["data"] == PNG_B64


async def test_streamed_deltas_become_provider_delta_events() -> None:
    @tool(name="noop", description="noop")
    async def noop(_args: dict) -> str:
        return "ok"

    provider = ReplayProvider(
        [{"content": "", "tool_calls": [{"id": "t1", "name": "noop", "arguments": {"a": 1}}]}, {"content": "Done."}],
        stream_deltas=True,
    )
    events = [ev async for ev in stream_agent(define_agent(id="s", model=provider, tools=[noop]), "Go.")]
    types = [e["type"] for e in events]
    first = types.index("provider_delta")
    assert types.index("provider_called") < first < types.index("provider_result")
    assert [(e["turn"], e["delta"]) for e in events if e["type"] == "provider_delta"] == [
        (1, {"type": "tool_call", "index": 0, "id": "t1", "name": "noop", "arguments": '{"a":1}'}),
        (2, {"type": "text", "text": "Done."}),
    ]


# ── Provider wire formats against a local server ────────────────────────────


class _LocalHTTPServer(ThreadingHTTPServer):
    def server_bind(self) -> None:
        # HTTPServer.server_bind resolves the host's FQDN, which can take seconds; skip it.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]


class _Server:
    def __init__(self, respond: Callable[[dict[str, Any], BaseHTTPRequestHandler], None]) -> None:
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append({"path": self.path, "headers": dict(self.headers), "body": body})
                respond(body, self)

            def log_message(self, *_args: Any) -> None:
                pass

        self._httpd = _LocalHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._httpd.server_address[1]}"
        threading.Thread(target=self._httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._httpd.shutdown()


def _sse(handler: BaseHTTPRequestHandler, events: list[Any]) -> None:
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    for ev in events:
        data = ev if isinstance(ev, str) else json.dumps(ev)
        handler.wfile.write(f"data: {data}\n\n".encode())
        handler.wfile.flush()


IMG = {"media_type": "image/png", "data": PNG_B64}


def _request() -> dict[str, Any]:
    return {
        "turn": 2,
        "system_stable": "sys",
        "system_knowledge": "",
        "turns": [
            {"role": "user", "content": "look", "attachments": [IMG]},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "name": "shot", "arguments": {}}]},
            {"role": "tool", "call_id": "c1", "tool_name": "shot", "content": "taken", "is_error": False, "attachments": [IMG]},
        ],
        "state_turn": "[TASK STATE]\ngoal: g",
        "state_attachments": [IMG],
        "tools": [{"name": "shot", "description": "screenshot", "parameters": {"type": "object", "properties": {}}}],
        "allow_tools": True,
    }


async def test_openai_provider_images_and_streaming() -> None:
    server = _Server(
        lambda _body, h: _sse(
            h,
            [
                {"choices": [{"delta": {"reasoning_content": "hmm"}}]},
                {"choices": [{"delta": {"reasoning": "ok"}}]},
                {"choices": [{"delta": {"content": "Hel"}}]},
                {"choices": [{"delta": {"content": "lo"}}]},
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "x1", "function": {"name": "shot", "arguments": '{"a"'}}]}}]},
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": ":2}"}}]}}]},
                {"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 3, "prompt_tokens_details": {"cached_tokens": 4}}},
                "[DONE]",
            ],
        )
    )
    try:
        deltas: list[dict[str, Any]] = []
        p = OpenAIProvider("k", "m", server.base, max_tokens=99, extra_body={"temperature": 0})
        turn = await p.complete(_request(), on_delta=deltas.append)
        assert turn["content"] == "Hello"
        assert turn["tool_calls"] == [{"id": "x1", "name": "shot", "arguments": {"a": 2}}]
        assert turn["usage"] == {"input_tokens": 10, "output_tokens": 3, "cache_read_tokens": 4}
        assert [d["type"] for d in deltas] == ["reasoning", "reasoning", "text", "text", "tool_call", "tool_call"]
        assert [d["text"] for d in deltas[:2]] == ["hmm", "ok"]
        body = server.requests[0]["body"]
        assert body["stream"] is True and body["max_tokens"] == 99 and body["temperature"] == 0
        url = f"data:image/png;base64,{PNG_B64}"
        assert body["messages"][1]["content"] == [
            {"type": "text", "text": "look"},
            {"type": "image_url", "image_url": {"url": url}},
        ]
        assert body["messages"][3] == {"role": "tool", "tool_call_id": "c1", "content": "taken"}
        assert body["messages"][4]["role"] == "user"
        assert body["messages"][4]["content"][1] == {"type": "image_url", "image_url": {"url": url}}
    finally:
        server.close()


async def test_anthropic_provider_streamed_blocks_and_images() -> None:
    server = _Server(
        lambda _body, h: _sse(
            h,
            [
                {"type": "message_start", "message": {"usage": {"input_tokens": 20, "cache_read_input_tokens": 5}}},
                {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
                {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "plan"}},
                {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig=="}},
                {"type": "content_block_stop", "index": 0},
                {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "tu1", "name": "shot", "input": {}}},
                {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '{"q":"x"}'}},
                {"type": "content_block_stop", "index": 1},
                {"type": "message_delta", "usage": {"output_tokens": 7}},
                {"type": "message_stop"},
            ],
        )
    )
    try:
        deltas: list[dict[str, Any]] = []
        p = AnthropicProvider("k", "m", base_url=server.base)
        turn = await p.complete(_request(), on_delta=deltas.append)
        assert turn["tool_calls"] == [{"id": "tu1", "name": "shot", "arguments": {"q": "x"}}]
        assert turn["replay_envelope"] == [
            {"type": "thinking", "thinking": "plan", "signature": "sig=="},
            {"type": "tool_use", "id": "tu1", "name": "shot", "input": {"q": "x"}},
        ]
        assert turn["usage"] == {"input_tokens": 20, "output_tokens": 7, "cache_read_tokens": 5, "cache_write_tokens": 0}
        assert deltas[0] == {"type": "reasoning", "text": "plan"}
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG_B64}}
        messages = server.requests[0]["body"]["messages"]
        assert messages[0]["content"] == [{"type": "text", "text": "look"}, image]
        assert messages[2]["content"][0]["content"] == [{"type": "text", "text": "taken"}, image]
    finally:
        server.close()


async def test_http_errors_carry_status_and_body() -> None:
    def fail(_body: dict[str, Any], h: BaseHTTPRequestHandler) -> None:
        h.send_response(429)
        h.end_headers()
        h.wfile.write(b'{"error":"slow down"}')

    server = _Server(fail)
    try:
        with pytest.raises(ProviderError, match=r"OpenAI HTTP 429: .*slow down") as info:
            await OpenAIProvider("k", "m", server.base, retry=False).complete(_request(), on_delta=lambda _d: None)
        assert info.value.http_status == 429
        assert info.value.kind == "rate_limit"
    finally:
        server.close()


def _json_reply(h: BaseHTTPRequestHandler, body: Any) -> None:
    raw = json.dumps(body).encode()
    h.send_response(200)
    h.send_header("Content-Type", "application/json")
    h.send_header("Content-Length", str(len(raw)))
    h.end_headers()
    h.wfile.write(raw)


def test_openai_max_tokens_param_by_endpoint() -> None:
    from deepstrike.providers import openai_max_tokens_param

    assert openai_max_tokens_param("https://api.openai.com/v1") == "max_completion_tokens"
    assert openai_max_tokens_param("https://api.deepseek.com/v1") == "max_tokens"
    assert openai_max_tokens_param("http://127.0.0.1:11434/v1") == "max_tokens"


async def test_openai_provider_max_tokens_field_can_be_overridden() -> None:
    server = _Server(lambda _b, h: _json_reply(h, {"choices": [{"message": {"content": "ok"}}]}))
    try:
        await OpenAIProvider("k", "m", server.base, max_tokens=50).complete(_request())
        await OpenAIProvider("k", "m", server.base, max_tokens=50, max_tokens_param="max_completion_tokens").complete(
            _request()
        )
        bodies = [r["body"] for r in server.requests]
        assert (bodies[0].get("max_tokens"), bodies[0].get("max_completion_tokens")) == (50, None)
        assert (bodies[1].get("max_tokens"), bodies[1].get("max_completion_tokens")) == (None, 50)
    finally:
        server.close()


async def test_anthropic_caches_the_conversation_up_to_the_state_turn() -> None:
    server = _Server(lambda _b, h: _json_reply(h, {"content": [{"type": "text", "text": "ok"}], "usage": {}}))
    try:
        p = AnthropicProvider("k", "m", base_url=server.base)
        await p.complete(_request())
        msgs = server.requests[0]["body"]["messages"]
        marked = [
            (i, b)
            for i, m in enumerate(msgs)
            if isinstance(m["content"], list)
            for b in m["content"]
            if "cache_control" in b
        ]
        assert len(marked) == 1
        assert marked[0][0] == len(msgs) - 2 and marked[0][1]["type"] == "tool_result"
        assert server.requests[0]["body"]["system"][0]["cache_control"] == {"type": "ephemeral"}

        req = _request()
        req["turns"] = [
            {"role": "user", "content": "q"},
            {
                "role": "assistant",
                "content": "a",
                "replay_envelope": [{"type": "text", "text": "a"}, {"type": "thinking", "thinking": "t", "signature": "s"}],
            },
        ]
        req["state_attachments"] = None
        await p.complete(req)
        assistant = server.requests[1]["body"]["messages"][1]["content"]
        assert assistant[0]["cache_control"] == {"type": "ephemeral"} and "cache_control" not in assistant[1]

        await AnthropicProvider("k", "m", base_url=server.base, prompt_cache=False).complete(_request())
        assert "cache_control" not in json.dumps(server.requests[2]["body"])
    finally:
        server.close()


async def test_openai_responses_provider_replays_reasoning_and_streams() -> None:
    output = [
        {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "enc"},
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Taking one."}]},
        {"type": "function_call", "id": "fc_1", "call_id": "call_9", "name": "shot", "arguments": '{"z":1}'},
    ]

    def respond(body: dict[str, Any], h: BaseHTTPRequestHandler) -> None:
        if body.get("stream"):
            _sse(
                h,
                [
                    {"type": "response.output_text.delta", "delta": "Taking "},
                    {"type": "response.output_text.delta", "delta": "one."},
                    {
                        "type": "response.output_item.added",
                        "output_index": 2,
                        "item": {"type": "function_call", "call_id": "call_9", "name": "shot"},
                    },
                    {"type": "response.function_call_arguments.delta", "output_index": 2, "delta": '{"z":1}'},
                    {
                        "type": "response.completed",
                        "response": {
                            "output": output,
                            "usage": {"input_tokens": 9, "output_tokens": 2, "input_tokens_details": {"cached_tokens": 1}},
                        },
                    },
                ],
            )
        else:
            _json_reply(h, {"output": output, "usage": {"input_tokens": 9, "output_tokens": 2}})

    server = _Server(respond)
    try:
        p = OpenAIResponsesProvider("k", "m", server.base, reasoning={"effort": "low"})
        plain = await p.complete(_request())
        assert plain["content"] == "Taking one."
        assert plain["tool_calls"] == [{"id": "call_9", "name": "shot", "arguments": {"z": 1}}]

        deltas: list[dict[str, Any]] = []
        streamed = await p.complete(_request(), on_delta=deltas.append)
        assert streamed["usage"] == {"input_tokens": 9, "output_tokens": 2, "cache_read_tokens": 1}
        assert streamed["tool_calls"] == plain["tool_calls"]
        assert [d for d in deltas if d["type"] == "tool_call"] == [
            {"type": "tool_call", "index": 0, "id": "call_9", "name": "shot"},
            {"type": "tool_call", "index": 0, "arguments": '{"z":1}'},
        ]

        body = server.requests[0]["body"]
        assert body["store"] is False and body["instructions"] == "sys"
        assert body["include"] == ["reasoning.encrypted_content"]
        img_part = {"type": "input_image", "image_url": f"data:image/png;base64,{PNG_B64}"}
        assert body["input"][0]["content"][1] == img_part
        assert body["input"][2] == {
            "type": "function_call_output",
            "call_id": "c1",
            "output": [{"type": "input_text", "text": "taken"}, img_part],
        }

        req = _request()
        req["turns"] = [
            {"role": "user", "content": "go"},
            {
                "role": "assistant",
                "content": plain["content"],
                "tool_calls": plain["tool_calls"],
                "replay_envelope": plain["replay_envelope"],
            },
            {"role": "tool", "call_id": "call_9", "tool_name": "shot", "content": "ok", "is_error": False},
        ]
        await p.complete(req)
        assert server.requests[2]["body"]["input"][1:4] == [
            {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "enc"},
            {"role": "assistant", "content": "Taking one."},
            {"type": "function_call", "call_id": "call_9", "name": "shot", "arguments": '{"z":1}'},
        ]
    finally:
        server.close()


async def test_gemini_provider_keeps_thought_signatures_and_replays_parts() -> None:
    def respond(_body: dict[str, Any], h: BaseHTTPRequestHandler) -> None:
        assert "models/gemini-x:streamGenerateContent?alt=sse" in h.path
        _sse(
            h,
            [
                {"candidates": [{"content": {"role": "model", "parts": [{"text": "Let me ", "thought": True}]}}]},
                {"candidates": [{"content": {"role": "model", "parts": [{"text": "check."}]}}]},
                {
                    "candidates": [
                        {
                            "content": {
                                "role": "model",
                                "parts": [{"functionCall": {"name": "shot", "args": {"n": 1}}, "thoughtSignature": "TS1"}],
                            }
                        }
                    ],
                    "usageMetadata": {
                        "promptTokenCount": 12,
                        "candidatesTokenCount": 4,
                        "thoughtsTokenCount": 2,
                        "cachedContentTokenCount": 3,
                    },
                },
            ],
        )

    server = _Server(respond)
    try:
        deltas: list[dict[str, Any]] = []
        p = GeminiProvider("k", "gemini-x", server.base, thinking={"includeThoughts": True})
        req = _request()
        req["turns"] = [{"role": "user", "content": "hi", "attachments": [IMG]}]
        turn = await p.complete(req, on_delta=deltas.append)
        assert turn["content"] == "check."
        assert turn["tool_calls"] == [{"id": "gemini-call-2-0", "name": "shot", "arguments": {"n": 1}}]
        assert turn["replay_envelope"] == [
            {"text": "Let me ", "thought": True},
            {"text": "check."},
            {"functionCall": {"name": "shot", "args": {"n": 1}}, "thoughtSignature": "TS1"},
        ]
        assert turn["usage"] == {"input_tokens": 12, "output_tokens": 6, "cache_read_tokens": 3}
        assert [d["type"] for d in deltas] == ["reasoning", "text", "tool_call"]

        first = server.requests[0]
        assert {k.lower(): v for k, v in first["headers"].items()}.get("x-goog-api-key") == "k"
        body = first["body"]
        assert body["systemInstruction"] == {"parts": [{"text": "sys"}]}
        assert body["generationConfig"] == {"thinkingConfig": {"includeThoughts": True}}
        assert body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"] == {"type": "object", "properties": {}}
        assert len(body["contents"]) == 1
        assert body["contents"][0]["parts"][1] == {"inlineData": {"mimeType": "image/png", "data": PNG_B64}}

        nxt = _request()
        nxt["turns"] = [
            {"role": "user", "content": "hi"},
            {
                "role": "assistant",
                "content": turn["content"],
                "tool_calls": turn["tool_calls"],
                "replay_envelope": turn["replay_envelope"],
            },
            {
                "role": "tool",
                "call_id": "gemini-call-2-0",
                "tool_name": "shot",
                "content": "done",
                "is_error": False,
                "attachments": [IMG],
            },
        ]
        nxt["state_attachments"] = None
        await p.complete(nxt, on_delta=lambda _d: None)
        contents = server.requests[1]["body"]["contents"]
        assert contents[1] == {"role": "model", "parts": turn["replay_envelope"]}
        assert contents[2]["parts"][:2] == [
            {"functionResponse": {"name": "shot", "response": {"result": "done"}}},
            {"inlineData": {"mimeType": "image/png", "data": PNG_B64}},
        ]
    finally:
        server.close()


async def test_openai_provider_keeps_and_replays_reasoning_content() -> None:
    """DeepSeek, Kimi, GLM and Qwen want reasoning_content back on the assistant message."""
    reply = {
        "choices": [
            {
                "message": {
                    "content": "",
                    "reasoning_content": "plan",
                    "tool_calls": [{"id": "c9", "function": {"name": "shot", "arguments": "{}"}}],
                }
            }
        ]
    }
    server = _Server(lambda _b, h: _json_reply(h, reply))
    try:
        p = OpenAIProvider("k", "m", server.base)
        turn = await p.complete(_request())
        assert turn["replay_envelope"] == {"reasoning_content": "plan"}
        req = _request()
        req["state_attachments"] = []
        req["turns"] = [
            {"role": "user", "content": "q"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "c9", "name": "shot", "arguments": {}}],
                "replay_envelope": turn["replay_envelope"],
            },
            {"role": "tool", "call_id": "c9", "tool_name": "shot", "content": "ok", "is_error": False},
            {"role": "assistant", "content": "a", "replay_envelope": [{"type": "text", "text": "a"}]},
            {"role": "assistant", "content": "b", "replay_envelope": None},
        ]
        await p.complete(req)
        assistants = [m for m in server.requests[1]["body"]["messages"] if m["role"] == "assistant"]
        assert [m.get("reasoning_content") for m in assistants] == ["plan", None, None]
    finally:
        server.close()


async def test_streamed_reasoning_content_survives_the_kernel_into_the_next_request() -> None:
    replies = [
        [
            {"choices": [{"delta": {"reasoning_content": "need "}}]},
            {"choices": [{"delta": {"reasoning_content": "a shot"}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "s1", "function": {"name": "shot", "arguments": "{}"}}]}}]},
            "[DONE]",
        ],
        [{"choices": [{"delta": {"reasoning": "done"}}]}, {"choices": [{"delta": {"content": "Done."}}]}, "[DONE]"],
    ]
    server = _Server(lambda _b, h: _sse(h, replies[len(server.requests) - 1]))

    @tool(name="shot", description="screenshot")
    async def shot(_args: dict) -> str:
        return "taken"

    try:
        agent = define_agent(id="think", model=OpenAIProvider("k", "m", server.base), tools=[shot])
        events = [ev async for ev in stream_agent(agent, "Look.")]
        assert events[-1]["type"] == "run_finished" and events[-1]["status"] == "completed"
        assert len(server.requests) == 2
        replayed = next(m for m in server.requests[1]["body"]["messages"] if m["role"] == "assistant")
        assert replayed["reasoning_content"] == "need a shot"
        assert replayed["tool_calls"][0]["id"] == "s1"
    finally:
        server.close()
