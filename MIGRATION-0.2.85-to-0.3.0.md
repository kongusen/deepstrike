# Migration from 0.2.85 to 0.3.0

0.3.0 is a rewrite, not an upgrade of 0.2.85. The kernel, the runtime, the SDK APIs, the
repository layout and the stored formats are all new. Nothing translates 0.2.x calls into 0.3.0
calls. This guide maps the 0.2.85 concepts to their 0.3.0 equivalents and lists what has no
equivalent yet. For the design, read `docs/v0.3/RFC-000-architecture-overview.md` first.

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
| — | `@deepstrike/store-postgres`, `@deepstrike/egress-proxy`, `@deepstrike/workgraph`, `@deepstrike/evals` |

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

## Providers

0.3.0 ships `OpenAIProvider` (Chat Completions), `AnthropicProvider` and `ReplayProvider` (for
tests). `createProvider`, the backend profiles and the backend-specific classes (DeepSeek, Kimi,
Qwen, GLM, Gemini, Ollama, MiniMax, OpenAI Responses) are gone. Reach an OpenAI-compatible
endpoint with `new OpenAIProvider({ apiKey, model, baseUrl })` (Python: `base_url`; Rust:
`OpenAiProvider::new(key, model).with_base_url(url)`). Anything else implements `LLMProvider`:
one `complete(request)` method that returns `{ content, tool_calls }`.

## Sessions and memory

There are no sessions (`session_id`, `agent.session(...)`, `AgentSession`). A run does not carry
its conversation into the next run. Long-lived state lives in the store as memory documents
(`upsertMemory`); a run started by the runtime sees their index, and the model opens a document
with the `memory_read` tool. An agent that needs to remember between runs is mounted on an
`AgentRuntime` (below), not called again with the same session id.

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

## Workflows and multi-agent

`createWorkflow`, dynamic workflows (`ctx.agent`, `ctx.parallel`), `run_fanout` and handoffs have
no direct equivalent. 0.3.0 offers:

- `durableFlow`, for a sequence of memoized steps that survives restarts and can suspend
  (`FlowSuspendedError` in TypeScript and Python, `SdkError::Suspended` in Rust);
- `@deepstrike/workgraph`, for a declarative DAG over run groups.

## Events

`RunEvent` reports a run's lifecycle: `run_started`, `provider_called`, `provider_result`,
`tool_start`, `tool_end`, `suspended`, `kernel_observation` and `run_finished`. Pass `onEvent` /
`on_event`, iterate `streamAgent`, or export spans with `createOtelEventSink`. Token streaming and
the 0.2.x session-event vocabulary (`SessionEvent`) are gone.

## Crash recovery

A worker holds a lease on its agent and renews it while a run executes
(`leaseRenewIntervalMs` / `lease_renew_interval_s` / `lease_renew_interval`). If it loses the
lease, the run is aborted with `LeaseLostError` (Rust: `SdkError::LeaseLost`) and its writes are
rejected. Another worker retries the wakeup under the same run id. Before an irreversible tool
runs, the run saves a checkpoint, so the retry continues from it. A call that had committed is
replayed from the journal; a call whose outcome is unknown returns `[EFFECT_OUTCOME_UNKNOWN]` to
the model and does not run again. 0.3.0 has no API to settle an unknown call afterwards.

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
