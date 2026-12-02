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

## L2/L3 Host `AgentRuntime` & Pluggable Storage

Agents never own storage adapters. Open local (`openLocalStorage("./.deepstrike")`) or cloud storage (`PostgresAgentStore` + `S3BlobStore`), inject it into `createRuntime(...)`, and mount one or more stateless agents:

```ts
import { createRuntime, openLocalStorage } from "@deepstrike/sdk";

const storage = openLocalStorage("./.deepstrike");
const runtime = createRuntime({ store: storage.store, blobStore: storage.blobStore });
const mounted = runtime.mount(editor);
await mounted.inbox.push({ source: "user", payload: { goal: "Weekly release brief" } });
await runtime.start();
```

- **Zero-Env Sandboxed Execution**: `buildIsolatedEnv()`, `McpStdioClient`, and `createSandboxedExecTool()` block `process.env` secret leakage and pair with `@deepstrike/egress-proxy`.
- **Durable Code Flows & Fail-Closed Risk Classifier**: `durableFlow()` (`RunGroup` + `Step Memoization`), `createRuleRiskClassifier()`, `createLlmRiskClassifier()`, and `createCompositeRiskClassifier()`.

## Build Native Module Locally

From the repository root:

```bash
./scripts/build-native.sh
```
