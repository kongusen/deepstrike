# DeepStrike TypeScript SDK (`@deepstrike/sdk`)

[Root README](../../README.md) · [中文说明](../../README.zh-CN.md) · [Architecture (RFC-000)](../../docs/v0.3/RFC-000-architecture-overview.md) · [SDK & Security Spec (RFC-003)](../../docs/v0.3/RFC-003-sdk-and-security.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../../docs/assets/deepstrike-octopus-icon.png" width="96" />
</p>

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://www.npmjs.com/package/@deepstrike/sdk"><img alt="npm" src="https://img.shields.io/npm/v/@deepstrike/sdk?style=for-the-badge&logo=npm&logoColor=white&label=npm&labelColor=111827&color=374151"></a>
  <a href="../../LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

`@deepstrike/sdk` is the ultra-thin TypeScript facade over the Rust microkernel (`ds-kernel`) and 9-table SQLite WAL runtime (`ds-runtime`), delivered via `napi-rs v2` ([ds_native.node](./native/ds_native.node)).

![DeepStrike v0.3 Architecture](../../docs/assets/v03-architecture.svg)

## Quick Start (L0/L1 Stateless Agent)

```ts
import { defineAgent, OpenAIProvider, runAgent, tool } from "@deepstrike/sdk";

const readRelease = tool({
  name: "read_release",
  description: "Read the team's latest release note.",
  sideEffect: "read_only",
  execute: async () => "R17 shipped on May 8. Offline search is now available.",
});

const editor = defineAgent({
  id: "brief-editor",
  model: new OpenAIProvider({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  systemPrompt: "You write concise weekly release briefs.",
  tools: [readRelease],
});

const outcome = await runAgent(editor, "Use read_release. What shipped and when?");
console.log(outcome.output);
```

## Typed tool inputs

Pass a [Standard Schema](https://standardschema.dev/schema) validator as `parameters`.
The SDK sends the validator's [JSON input schema](https://standardschema.dev/json-schema)
to the model. If the validator only supports validation, supply the input JSON Schema in
`jsonSchema`. The SDK awaits validation before calling `execute` with the inferred output type.
A rejected value yields a tool error with code `invalid_tool_arguments`. Plain JSON Schema
parameters still work as before.

```ts
const lookup = tool({
  name: "lookup", description: "Read an order", parameters: orderSchema,
  sideEffect: "read_only",
  execute: ({ orderId }) => readOrder(orderId),
});
```

Declare `sideEffect` on every tool. An undeclared tool counts as `write_irreversible`: in a run
that has read untrusted content it waits for approval, and an interrupted call is not retried
blindly. Mark tools that only read as `read_only`.

## Conversations, Images and Streaming

Pass a completed result to `continueFrom` to start a fresh run with the previous
conversation and its untrusted-input flag. Resume a suspended run before continuing.
For host-managed turns, supply `history` instead.

The completed result’s `messages` include the user and assistant messages still in context,
including the latest goal, attachments and final answer. Tool exchanges and private reasoning
are excluded. Context compaction can remove older turns. Keep results within the same tenant
and reuse the same blob store for referenced attachments.

```ts
import { readFileSync } from "node:fs";
import { attachment, runAgent, streamAgent, tool, toolResult } from "@deepstrike/sdk";

const first = await runAgent(editor, "What shipped in R17?");
if (first.status === "completed") {
  const next = await editor.run("Does this screenshot match the release note?", {
    continueFrom: first,
    attachments: [attachment("image/png", readFileSync("screen.png"))],
  });
  if (next.status === "completed") console.log(next.output);
}

// A tool can return images (or PDFs) next to its text.
const screenshot = tool({
  name: "screenshot",
  description: "Capture the current page.",
  sideEffect: "read_only",
  execute: async () => toolResult({ content: "Captured.", attachments: [attachment("image/png", await capture())] }),
});

// With an event listener, the provider streams: `provider_delta` carries text as it arrives.
const stream = streamAgent(editor, "Write the brief.");
for await (const ev of stream) {
  if (ev.type === "provider_delta" && ev.delta.type === "text") process.stdout.write(ev.delta.text);
}
const result = await stream.outcome();
if (result.status === "completed") console.log(result.usage.total_tokens);
if (result.status === "suspended") console.log(result.suspensionId);
```

The iterator, `await stream.outcome()` and `await stream.text()` share one run. Events are live and
are not replayed. Text is the final output, or `undefined` on suspension. Pass the suspended result
and a host decision to `resumeAgent(editor, result, decision)`. For an approval, the decision
includes `approved` and the authenticated `responder`. The snapshot preserves trigger trust and taint.

With a blob store, attachment bytes go to the blob store and runs keep only references. `OpenAIProvider`, `OpenAIResponsesProvider`, `AnthropicProvider` and `GeminiProvider` all accept `maxTokens`, `extraBody`, `headers` and `retry`. `OpenAIProvider` sends `maxTokens` as `max_completion_tokens` to api.openai.com (`maxTokensParam` overrides it). It also sends a thinking model's `reasoning_content` (DeepSeek, Kimi, GLM, Qwen) back with the turn that produced it. `AnthropicProvider` caches the system prompt and the conversation so far (`promptCache: false` turns it off).

## L2/L3 Host `AgentRuntime` & Pluggable Storage

Agents never own storage adapters. Open local (`openLocalStorage("./.deepstrike")`) or cloud storage (`PostgresAgentStore` + `S3BlobStore`), inject it into `createRuntime(...)`, and mount one or more stateless agents:

```ts
import { createRuntime, openLocalStorage } from "@deepstrike/sdk";

const storage = openLocalStorage("./.deepstrike");
const runtime = createRuntime({ store: storage.store, blobStore: storage.blobStore });
const mounted = runtime.mount(editor);
await mounted.inbox.push({ source: "user", payload: { goal: "Weekly release brief" } });
await runtime.start();
// At shutdown, finish in-flight work before releasing the local SQLite handle.
await runtime.stop();
storage.close();
```

TypeScript callers can use `using storage = openLocalStorage("./.deepstrike")` to release
the handle on scope exit. `SqliteAgentStore` and `SqliteGoalStore` also support `using`.
Await any work that needs a store before leaving its scope.

For a bounded run, `runtime.run(editor, goal, options)` and `runtime.stream(editor, goal, options)`
accept the same options as `runAgent` except for tenant and storage. Use `runtime.resume(editor,
result, decision)` for those runs. For inbox work use `mounted.resolveApproval` so the worker
consumes the decision. Set `archive: true` on the agent to read the verified history with
`await mounted.readArchive(runId)` or `await runtime.readArchive(editor.id, runId)`. Archives can
contain sensitive prompts and tool results. Discover background run IDs with
`await mounted.listArchives({ limit: 20 })`. Results include unfinished runs in ascending run ID
order. On a full page, pass the last ID as `afterRunId` to continue.

Use `defineAgent({ model, recovery: "reconcile" })` to keep a lost response pending.
Set `recovery: { mode: "reconcile", lookup }` for a read-only receipt lookup. Without
an explicit policy, the SDK uses the provider's mode, normally `resend`.

Import worker loops, driver functions and custom store plans from
`@deepstrike/sdk/advanced`, for example `import { AlwaysOnWorker } from "@deepstrike/sdk/advanced"`.
The optional goals, decisions and mandate entry points keep their existing paths.

- Import `buildIsolatedEnv`, `McpStdioClient`, `createSandboxedExecTool`, and `durableFlow` from `@deepstrike/sdk/advanced`. The sandbox tools work with `@deepstrike/egress-proxy`.
- Import `createRuleRiskClassifier`, `createLlmRiskClassifier`, and `createCompositeRiskClassifier` from `@deepstrike/sdk`.
- Set `deliver(msg)` directly on the agent. Use `outbox` only for policy settings such as quiet hours and rate limits. Delivery is at least once, so key external sends on `msg.id` or `msg.dedupe_key`.

## Build Native Module Locally

From the repository root:

```bash
./scripts/build-native.sh
```


## Durable goals in v0.3.x

See [GoalStore and host handoff](../../docs/v0.3/GOAL-STORE.md) for the SQLite and PostgreSQL adapters, scoped worker credentials, lease fencing, evidence verification and migration recovery. The API uses `@deepstrike/sdk/goals/store` and `@deepstrike/store-postgres`. Build the native binding and TypeScript packages from the same revision.
