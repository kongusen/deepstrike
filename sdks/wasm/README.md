# DeepStrike WebAssembly SDK (`@deepstrike/wasm`)

[Root README](../../README.md) · [中文说明](../../README.zh-CN.md) · [Architecture (RFC-000)](../../docs/v0.3/RFC-000-architecture-overview.md) · [Release Readiness Matrix](../../docs/archive/v0.3.0-release-readiness.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../../docs/assets/deepstrike-octopus-icon.png" width="96" />
</p>

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://www.npmjs.com/package/@deepstrike/sdk"><img alt="WASM Target" src="https://img.shields.io/badge/wasm32-4.4%20MB%20C--ABI-2f79d7?style=for-the-badge&labelColor=111827"></a>
  <a href="../../LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

> **Experimental.** Built and tested in CI under the same security rules as the primary TypeScript and Python SDKs. Its API may lag behind them or change without migration notes. See the [current focus](../../CONTRIBUTING.md#current-focus-feature-freeze).

`@deepstrike/wasm` runs the exact same Rust `ds-kernel` compiled to pure `wasm32-unknown-unknown` (`4.4 MB` zero-dependency C-ABI artifact staged at [ds_bindings_wasm.wasm](./native/ds_bindings_wasm.wasm)) inside browsers, edge workers, and Node.js. Both `PreparedRequest` and `KernelSnapshot` outputs (~2.3 KB) are verified byte-identical to native builds.

![DeepStrike v0.3 Architecture](../../docs/assets/v03-architecture.svg)

## Quick Start

```ts
import { readFileSync } from "node:fs";
import {
  InMemoryWasmBlobStore,
  InMemoryWasmSuspensionStore,
  ReplayProvider,
  createRuleRiskClassifier,
  driveWasmRun,
  loadWasmRuntime,
} from "@deepstrike/wasm";

const runtime = await loadWasmRuntime(
  readFileSync("sdks/wasm/native/ds_bindings_wasm.wasm"),
);

const outcome = await driveWasmRun(
  {
    runtime,
    runId: "wasm-demo-1",
    provider: new ReplayProvider([
      { content: "Done via WASM kernel.", tool_calls: [] },
    ]),
    blobStore: new InMemoryWasmBlobStore(),
    suspensionStore: new InMemoryWasmSuspensionStore(),
    riskClassifier: createRuleRiskClassifier(),
  },
  {
    mode: "start",
    config: {
      run_id: "wasm-demo-1",
      goal: "Summarize release R17.",
      system_prompt: "You are concise.",
      directives: [],
      skills: [],
      tools: [],
    },
  },
);

console.log(outcome.status, outcome.output);
```

## Conversations, Images and Streaming (since 0.3.1)

`createWasmAgent({ runtime, model, ... }).run(goal, runId, { history, attachments, onEvent })` continues an earlier conversation (`history`, oldest first) and sends attachments with the goal. Attachments are `{ media_type, data }`, with `data` in base64. With `driveWasmRun`, pass the same values as `config.history` and `config.goal_attachments`. A tool returns images next to its text with `toolResult({ content, attachments })`. When `onEvent` is set, the provider is called with `options.onDelta`, and the run reports `provider_delta` events. `options.signal` aborts the call when the run is cancelled or runs out of time. Attachment bytes stay inline in WASM snapshots.

## Build & Verify WASM Target

```bash
./scripts/build-native.sh
node --test sdks/wasm/tests/wasm_parity.test.mjs
```
