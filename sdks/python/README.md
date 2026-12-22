# DeepStrike Python SDK (`deepstrike`)

[Root README](../../README.md) · [中文说明](../../README.zh-CN.md) · [Architecture (RFC-000)](../../docs/v0.3/RFC-000-architecture-overview.md) · [SDK & Security Spec (RFC-003)](../../docs/v0.3/RFC-003-sdk-and-security.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../../docs/assets/deepstrike-octopus-icon.png" width="96" />
</p>

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://pypi.org/project/deepstrike/"><img alt="PyPI" src="https://img.shields.io/pypi/v/deepstrike?style=for-the-badge&logo=pypi&logoColor=white&label=PyPI&labelColor=111827&color=374151"></a>
  <a href="../../LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

`deepstrike` provides an async Python interface over the shared Rust `ds-kernel` + `ds-runtime` core via PyO3 (`abi3-py310`, staged at `deepstrike/_native.so`).

![How does an Always-On agent sleep at 0 tokens?](../../docs/assets/v03-dual-timescale.svg)

## Quick Start (Async Stateless Agent)

```python
import asyncio
import os
from deepstrike import OpenAIProvider, define_agent, run_agent, tool


@tool("read_release", "Read the team's latest release note.", side_effect="read_only")
async def read_release(args: dict) -> str:
    return "R17 shipped on May 8. Offline search is now available."


async def main() -> None:
    editor = define_agent(
        id="brief-editor",
        model=OpenAIProvider(
            api_key=os.environ["OPENAI_API_KEY"],
            model=os.environ["OPENAI_MODEL"],
        ),
        system_prompt="You write concise weekly release briefs.",
        tools=[read_release],
    )
    outcome = await run_agent(editor, "Use read_release. What shipped and when?")
    print(outcome["output"])


asyncio.run(main())
```

## Typed tool inputs

```python
@tool(side_effect="read_only")
async def lookup(order_id: str, include_items: bool = False):
    """Read an order."""
    return await read_order(order_id, include_items)
```

Use `@tool` or `@tool(side_effect="read_only")` to infer and validate keyword arguments.
The SDK supports strings, numbers, booleans, lists, literals and unions. Defaults make arguments
optional. A parameter named `ctx` receives the host's `ToolContext`. For other schemas, keep using
`@tool(name, description, parameters=...)` with a dictionary argument.

Declare `side_effect` on every tool. An undeclared tool counts as `write_irreversible`: in a run
that has read untrusted content it waits for approval, and an interrupted call is not retried
blindly. Mark tools that only read as `read_only`.

## Conversations, Images and Streaming

Pass a completed result to `continue_from` to start a fresh run with the previous
conversation and its untrusted-input flag. Resume a suspended run before continuing.
For host-managed turns, supply `history` instead.

The completed result’s `messages` include the user and assistant messages still in context,
including the latest goal, attachments and final answer. Tool exchanges and private reasoning
are excluded. Context compaction can remove older turns. Keep results within the same tenant
and reuse the same blob store for referenced attachments.

```python
from deepstrike import attachment, run_agent, stream_agent, tool, tool_result

first = await run_agent(editor, "What shipped in R17?")
if first["status"] == "completed":
    with open("screen.png", "rb") as image:
        follow_up = await editor.run(
            "Does this screenshot match the release note?",
            continue_from=first,
            attachments=[attachment("image/png", image.read())],
        )
    if follow_up["status"] == "completed":
        print(follow_up["output"])


# A tool can return images (or PDFs) next to its text.
@tool("screenshot", "Capture the current page.", side_effect="read_only")
async def screenshot(args: dict):
    return tool_result("Captured.", [attachment("image/png", await capture())])


# With an event listener, the provider streams: `provider_delta` carries text as it arrives.
stream = stream_agent(editor, "Write the brief.")
async for ev in stream:
    if ev["type"] == "provider_delta" and ev["delta"]["type"] == "text":
        print(ev["delta"]["text"], end="", flush=True)
result = await stream.outcome()
if result["status"] == "completed":
    print(result["usage"]["total_tokens"])
elif result["status"] == "suspended":
    print(result["suspension_id"])
```

The iterator, `await stream.outcome()` and `await stream.text()` share one run. Events are live.
Text is the final output, or `None` on suspension. Pass the suspended result and the host resolution
to `await resume_agent(editor, result, resolution)`. The snapshot preserves trigger trust and taint.

With a blob store, attachment bytes go to the blob store and runs keep only references. The built-in providers are `OpenAIProvider` (Chat Completions and compatible endpoints), `OpenAIResponsesProvider`, `AnthropicProvider` and `GeminiProvider`. All accept `max_tokens`, `extra_body`, `headers` and `retry`. `OpenAIProvider` sends `max_tokens` as `max_completion_tokens` to api.openai.com (`max_tokens_param` overrides it). It also sends a thinking model's `reasoning_content` (DeepSeek, Kimi, GLM, Qwen) back with the turn that produced it. `AnthropicProvider` caches the system prompt and the conversation so far (`prompt_cache=False` turns it off).

## Capabilities

For bounded runs, `runtime.run(editor, goal, **options)`, `runtime.stream(editor, goal, **options)`
and `await runtime.resume(editor, result, resolution)` use the runtime's storage and tenant.
For inbox work use `mounted.resolve_approval`. Set `archive=True` to read a verified history with
`await mounted.read_archive(run_id)` or `await runtime.read_archive(editor.id, run_id)`. These
histories can contain sensitive prompts and tool results. To find background runs, use
`await mounted.list_archives(limit=20)`. Results include unfinished runs in ascending run ID
order. On a full page, pass the last ID as `after_run_id` to continue.

Use `with open_local_storage(path) as storage:` or `async with` to close the SQLite handle
when the block ends. Stop any running scheduler before leaving the block.

Use `define_agent(model=model, recovery="reconcile")` to keep a lost response pending.
Set `recovery={"mode": "reconcile", "lookup": lookup}` for an async read-only lookup.
Omitting the policy uses the provider's mode, normally `resend`.

Worker loops, driver functions and store plans now live in
`deepstrike.advanced`, for example `from deepstrike.advanced import AlwaysOnWorker`.

- Use `runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)` and `mounted = runtime.mount(editor)` to share storage across agents. Outbox `deliver(msg)` callbacks are **at-least-once** and must be idempotent (key external sends on `msg["id"]` or `msg["dedupe_key"]`).
- Import `durable_flow`, `LocalFsBlobStore`, `build_isolated_env`, `McpStdioClient`, `create_sandboxed_exec_tool`, `EgressPolicyEngine`, and `InMemoryCredentialVault` from `deepstrike.advanced`. Import `create_composite_risk_classifier` from `deepstrike`.
- **Offline Test Suite**:

```bash
./scripts/build-native.sh
PYTHONPATH=sdks/python python3 -m pytest sdks/python/tests/ -v
```
