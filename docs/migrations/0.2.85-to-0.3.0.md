# Migration from 0.2.85 to 0.3.0

0.3.0 is a rewrite, not an upgrade of 0.2.85. The kernel, the runtime, the SDK APIs, the
repository layout and the stored formats are all new. Nothing translates 0.2.x calls into 0.3.0
calls. This guide maps the 0.2.85 concepts to their 0.3.0 equivalents and lists what has no
equivalent yet. For the design, read `docs/v0.3/RFC-000-architecture-overview.md` first.

**Migrate to 0.3.1 or later, not 0.3.0.** 0.3.1 adds what most 0.2.85 applications still needed:

- conversation history for a run;
- images and PDFs;
- provider token streaming;
- the OpenAI Responses and Gemini providers (TypeScript);
- `@deepstrike/store-postgres` and `@deepstrike/workgraph` on npm;
- structured `ProviderError` with automatic retry before streaming, and structured `ToolError`;
- crash-recovery reconciliation (`listUnresolvedToolEffects` / `resolveToolEffect`), replay of
  failed irreversible tool calls, `triggerTrust` on `runAgent`, and `onError` on background loops.

The sections below mark these with "Since 0.3.1".

## Stored state

**0.3.0 cannot read anything 0.2.85 stored.** The crates that read 0.2.x checkpoints, journals,
session logs and memory stores were removed, and 0.3.0 has no importer. Before you upgrade:

- Let operations in flight under 0.2.85 finish, or abandon them. They cannot be resumed.
- Export any memory records you want to keep. You can write them into a 0.3.0 store with
  `upsertMemory`, or with `syncMemoryDir` from a directory of files.
- 0.3.0 creates its own tables in a new database (SQLite: `openLocalStorage(dir)`; PostgreSQL:
  `packages/store-postgres/schema/001_init.sql`). Do not point it at a 0.2.x database.

## Packages

| 0.2.85 | 0.3.0 |
| :--- | :--- |
| `@deepstrike/sdk` (`node/`) | `@deepstrike/sdk` (`sdks/typescript/`) |
| `@deepstrike/core` and `@deepstrike/core-<platform>` | `@deepstrike/core` is gone: `@deepstrike/sdk` installs the matching `@deepstrike/core-<platform>` itself |
| `deepstrike` on PyPI (`python/`) | `deepstrike` (`sdks/python/`) |
| `deepstrike-sdk` crate (`rust/`) | `deepstrike-sdk` (`sdks/rust/`), library `ds_sdk` |
| `deepstrike-core`, `deepstrike-tokenizer` | `deepstrike-kernel`, `deepstrike-runtime`, `deepstrike-store-sqlite`, `deepstrike-tokenizer` (libraries `ds_kernel`, `ds_runtime`, `ds_store_sqlite`, `ds_tokenizer`) |
| `@deepstrike/wasm` | `@deepstrike/wasm` (`sdks/wasm/`), new API |
| — | `@deepstrike/store-postgres` and `@deepstrike/workgraph` (on npm since 0.3.1); `@deepstrike/egress-proxy` and `@deepstrike/evals` (in this repository) |

From a checkout, `./scripts/build-native.sh` builds the native addon, the Python extension and
the WASM modules, and puts each next to its SDK.

## Running one agent

An agent is now a definition with no storage (`AgentSpec`). Pass a provider instance to `model`,
not a model string. A run is bounded and returns an outcome; its status is `completed`,
`suspended`, `failed` or `cancelled`.

TypeScript, 0.2.85:

```js
import { createAgent, OpenAIProvider, tool } from "@deepstrike/sdk";

const readRelease = tool("read_release", "Read the latest release note.",
  { type: "object", properties: {}, required: [] },
  async () => "R17 shipped on May 8.");

const editor = createAgent({
  name: "brief-editor",
  model: `openai/${model}`,
  runtimeBinding: { provider: new OpenAIProvider({ apiKey, model }) },
  tools: [readRelease],
});
const result = await editor.run("What shipped?");
console.log(result.output);
```

TypeScript, 0.3.0:

```js
import { defineAgent, OpenAIProvider, runAgent, tool } from "@deepstrike/sdk";

const readRelease = tool({
  name: "read_release",
  description: "Read the latest release note.",
  execute: async () => "R17 shipped on May 8.",
});

const editor = defineAgent({
  id: "brief-editor",
  model: new OpenAIProvider({ apiKey, model }),
  tools: [readRelease],
});
const outcome = await runAgent(editor, "What shipped?");
console.log(outcome.status, outcome.output);
```

Python, 0.3.0. `tool` takes a name and a description, and the function receives the arguments
as one dict, not as keyword parameters:

```python
import asyncio

from deepstrike import OpenAIProvider, define_agent, run_agent, tool

@tool(
    name="add",
    description="Add two numbers.",
    parameters={"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
)
async def add(args: dict) -> str:
    return str(args["x"] + args["y"])

agent = define_agent(id="math", model=OpenAIProvider(api_key="sk-...", model="gpt-5-mini"), tools=[add])
outcome = asyncio.run(run_agent(agent, "What is 17 + 28?"))
print(outcome["status"], outcome["output"])
```

Rust, 0.3.0. Depend on `deepstrike-sdk = "0.3"`; the library is `ds_sdk`. `RuntimeRunner`,
`RuntimeOptions` and `LocalExecutionPlane` are replaced by `AgentSpec` and `run_agent`:

```rust
use std::sync::Arc;
use ds_sdk::{AgentSpec, OpenAiProvider, RunAgentOptions, RunOutcome, SideEffect, TrustTier, fn_tool, run_agent};
use serde_json::json;

let add = fn_tool(
    "add",
    "Add two numbers.",
    json!({ "type": "object", "properties": { "x": { "type": "integer" }, "y": { "type": "integer" } } }),
    TrustTier::HostTrusted,
    SideEffect::ReadOnly,
    |args, _ctx| async move {
        Ok((args["x"].as_i64().unwrap_or(0) + args["y"].as_i64().unwrap_or(0)).to_string())
    },
);
let agent = AgentSpec::new("math", Arc::new(OpenAiProvider::new("sk-...", "gpt-5-mini"))).with_tools([add]);
if let RunOutcome::Completed { output, .. } = run_agent(&agent, "What is 17 + 28?", RunAgentOptions::default()).await? {
    println!("{output}");
}
```

## Tools

- **Declare the side effect.** `sideEffect` / `side_effect` is `read_only` (the default),
  `write_reversible` or `write_irreversible`. An irreversible tool is journaled: after a crash, a
  retry does not run it a second time (see "Crash recovery" below). Mark every tool that charges,
  sends, deploys or deletes as `write_irreversible`.
- `trustTier` / `trust_tier` is `host_trusted` (the default), `sandboxed` or `mcp_external`.
- A tool timeout is `timeoutMs` / `timeout_s`; the agent-wide default is `defaultToolTimeoutMs` /
  `default_tool_timeout_s`.
- `streamingTool`, `safeTool` and the `ok` / `fail` envelopes are gone. Return a string or a
  JSON-serializable value, and throw on error.

Since 0.3.1, tools can throw or return `ToolError` with a machine-readable `code` and a `hint`
(`formatToolError` / `format_tool_error`; `ToolError::new(msg).with_code(...).with_hint(...)` in
Rust), sending structured JSON `{"message", "code", "hint"}` to the model. Plain errors still
reach the model as plain text.

## Providers

0.3.0 ships `OpenAIProvider` (Chat Completions), `AnthropicProvider` and `ReplayProvider` (for
tests). `createProvider`, the backend profiles and the backend-specific classes (DeepSeek, Kimi,
Qwen, GLM, Gemini, Ollama, MiniMax, OpenAI Responses) are gone. Reach an OpenAI-compatible
endpoint with `new OpenAIProvider({ apiKey, model, baseUrl })` (Python: `base_url`; Rust:
`OpenAiProvider::new(key, model).with_base_url(url)`). Anything else implements `LLMProvider`:
one `complete(request)` method that returns `{ content, tool_calls }`.

Since 0.3.1:

- `OpenAIResponsesProvider` and `GeminiProvider` are back, in TypeScript, Python and Rust (Rust:
  `OpenAiResponsesProvider`, `GeminiProvider`).
- `OpenAIProvider` sends the token cap as `max_completion_tokens` when it talks to
  api.openai.com, and as `max_tokens` to other endpoints (`maxTokensParam`; Python
  `max_tokens_param`; Rust `with_max_completion_tokens`).
- `OpenAIProvider` sends a thinking model's `reasoning_content` (DeepSeek, Kimi, GLM, Qwen) back
  on its assistant message, so DeepSeek's thinking mode works with tools.
- `AnthropicProvider` also caches the conversation before the state turn, not only the system
  prompt (`promptCache: false`; Python `prompt_cache=False`; Rust `with_prompt_cache(false)`).
- Every built-in HTTP provider takes `maxTokens`, `extraBody`, `headers`, and `retry` (Python
  `max_tokens`, `extra_body`, `headers`, `retry`; Rust `with_max_tokens`, `with_extra_body`,
  `with_header`, `with_retry`, `without_retry`).
- Built-in HTTP providers raise/return `ProviderError` (`kind`, `retryable`, `httpStatus`,
  `providerCode`, `retryAfterMs`; Rust `SdkError::ProviderCall(ProviderError)`), and
  automatically retry retryable failures (429, 5xx except 501, transport errors) before any output
  has streamed. Custom providers can map arbitrary failures with `classifyProviderError` (Python
  `classify_provider_error`, Rust `ProviderError::classify`).
- Images and PDFs reach the model. Pass them with `attachments` on the goal, or return them from
  a tool with `toolResult({ content, attachments })`. Build each one with `attachment(mediaType,
  bytes)`.

## Sessions and memory

There are no sessions (`session_id`, `agent.session(...)`, `AgentSession`). A run does not carry
its conversation into the next run. Long-lived state lives in the store as memory documents
(`upsertMemory`); a run started by the runtime sees their index, and the model opens a document
with the `memory_read` tool. An agent that needs to remember between runs is mounted on an
`AgentRuntime` (below), not called again with the same session id.

Since 0.3.1, a run can continue a conversation the host kept: pass the earlier messages as
`history` (`runAgent(agent, goal, { history })`, Python `history=`, Rust
`RunAgentOptions::history`, or `"history"` in an inbox payload). This replaces a 0.2.x session
for a chat-style application. Keep each exchange: the user's goal and the run's output
(`outcome.output`). Pass them back with the next goal as `user` and `assistant` messages, oldest
first.

## Storage, Always-On agents and approvals

Storage is no longer part of the agent. Pass it to a run, or to a runtime:

```js
import { createRuntime, openLocalStorage, runAgent } from "@deepstrike/sdk";

const { store, blobStore } = openLocalStorage("./data");

// One durable run:
await runAgent(editor, "What shipped?", { store, blobStore });

// An Always-On agent: sleeps at zero tokens and wakes on inbox events and schedules.
const runtime = createRuntime({ store, blobStore });
const handle = runtime.mount(editor);
await handle.inbox.push({ source: "user", payload: { goal: "Write this week's brief." } });
await runtime.start();
```

A tool the governance policy defers (`governance: { rules: [{ tool_pattern, action: "defer" }] }`)
suspends the run, and the runtime persists the run until someone decides:

```js
await handle.resolveApproval(suspensionId, {
  approved: true,
  responder: "editor@example.com",
  perCall: { [callId]: false }, // optional: override single calls
});
```

Without a store, the suspended outcome carries the only copy of the run's `snapshot`. Keep it and
continue with `resumeAgent(editor, { runId, snapshot, suspensionId, resolution })`, where
`resolution` comes from `approvalResolution(outcome.suspensionKind, { approved, responder })`.

Since 0.3.1:

- `createRuntime` and `AlwaysOnWorker` accept an `onError` callback (Python `on_error`, Rust
  `AgentRuntime::with_on_error` / `AlwaysOnWorkerOptions.on_error`) for `poll`, `run`, and
  `deliver` errors in background loops.
- `runAgent`, `streamAgent`, and `resumeAgent` accept `triggerTrust: "trusted" | "untrusted_external"`
  (Python `trigger_trust`, Rust `RunAgentOptions.trigger_trust`) to mark runs triggered by external
  input as tainted for the risk classifier and checkpoints.

## Workflows and multi-agent

`createWorkflow`, dynamic workflows (`ctx.agent`, `ctx.parallel`), `run_fanout` and handoffs have
no direct equivalent. 0.3.0 offers:

- `durableFlow`, for a sequence of memoized steps that survives restarts and can suspend
  (`FlowSuspendedError` in TypeScript and Python, `SdkError::Suspended` in Rust);
- `@deepstrike/workgraph`, for a declarative DAG over run groups.

## Events

`RunEvent` reports a run's lifecycle: `run_started`, `provider_called`, `provider_result`,
`tool_start`, `tool_end`, `suspended`, `kernel_observation` and `run_finished`. Pass `onEvent` /
`on_event`, iterate `streamAgent`, or export spans with `createOtelEventSink`. The 0.2.x
session-event vocabulary (`SessionEvent`) is gone.

Since 0.3.1, token streaming is back. With an event callback, the built-in providers stream, and
`provider_delta` events carry the text, the reasoning and the tool-call pieces as they arrive.
`provider_result` also reports prompt-cache tokens.

## Crash recovery

A worker holds a lease on its agent and renews it while a run executes
(`leaseRenewIntervalMs` / `lease_renew_interval_s` / `lease_renew_interval`). If it loses the
lease, the run is aborted with `LeaseLostError` (Rust: `SdkError::LeaseLost`) and its writes are
rejected. Another worker retries the wakeup under the same run id. Before an irreversible tool
runs, the run saves a checkpoint, so the retry continues from it. A call that had committed is
replayed from the journal; a call whose outcome is unknown returns `[EFFECT_OUTCOME_UNKNOWN]` to
the model and does not run again. 0.3.0 has no API to settle an unknown call afterwards.

Since 0.3.1:

- A failed irreversible tool call records its error envelope in the journal and replays that error
  on retry instead of running the tool again.
- `listUnresolvedToolEffects` and `resolveToolEffect` (Python `list_unresolved_tool_effects` /
  `resolve_tool_effect`, Rust `list_unresolved_tool_effects` / `resolve_tool_effect`) list
  unresolved `intent` calls and record a `committed` or `failed` outcome so a later retry replays
  that result instead of `[EFFECT_OUTCOME_UNKNOWN]`.

## Custom stores

A custom `AgentStore` implements the whole 0.3.0 contract (`AgentStore` in
`sdks/typescript/src/native.ts`, the `AgentStore` trait in `ds-runtime`).
`packages/store-postgres/src/postgres_store.ts` is a complete reference implementation. If you
wrote one against a pre-release v0.3 build (the `v0.3` branch), it must also:

- implement `claimDueOutbox`, which replaces `pollDueOutbox` and marks the claimed messages
  `sending`;
- implement `claimNextReadyWakeup`, `beginToolEffect`, `finishToolEffect`, `saveRunCheckpoint`
  and `loadRunCheckpoint`;
- make `createRun` idempotent, and let `commitSuspension` insert a run that does not exist yet.

Since 0.3.1, stores can also implement the optional `listToolEffects` (`AgentStore::list_tool_effects`
in Rust) and persist/replay `result_envelope_json` on `failed` tool-effect rows. In TypeScript,
custom stores can share the Rust core's cron, outbox, and directory-scanning rules via
`hostCronNextFireAfter`, `hostDecideOutbox`, `hostScanMemoryDir`, and `hostScanSkillsDir`.
`PostgresAgentStore.migrate()` upgrades 0.3.0 schemas with `seq` columns for FIFO ordering, and
`npm run test:pg` (`packages/store-postgres/tests/conformance.test.mjs`) verifies parity against a
real PostgreSQL instance.

In Rust, `SqliteAgentStore` moved from `ds_runtime::store` to the `deepstrike-store-sqlite` crate
(library `ds_store_sqlite`; re-exported as `ds_sdk::ds_store_sqlite` with the default `sqlite`
feature).

## Removed with no replacement in 0.3.0

- guardrails, knowledge sources, MCP server declarations (`MCPServer`; `McpStdioClient` remains
  as a client), `evaluate` and the eval harnesses (`@deepstrike/evals` is the release gate this
  repository runs in CI);
- the `@deepstrike/sdk` subpaths `/providers`, `/workflow`, `/planes`, `/memory`, `/harness` and
  `/os`, and `deepstrike-lab`;
- the 0.2.x documentation site and `example/`. The v0.3 documentation is `docs/v0.3/` and the
  SDK READMEs under `sdks/`.
