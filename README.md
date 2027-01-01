# DeepStrike

[v1.0.0 vision and v0.3.x milestones (中文)](./VISION.md) · [Venture: delegate and walk away (中文)](./examples/venture/README.md) · [Delegation layer (中文)](./docs/v0.3/MANDATE.md) · [Goals API and replay (中文)](./docs/v0.3/GOALS.md)

[中文](./README.zh-CN.md) · [Architecture](#architecture) · [Quick Start](#quick-start) · [SDKs & Packages](#four-target-sdks-and-packages) · [Benchmarks](./benchmarks/README.md) · [RFC Docs](./docs/v0.3/RFC-000-architecture-overview.md) · [Discord](https://discord.gg/cwS3RBYCv)

![DeepStrike's blue octopus holding a node in a context graph](./docs/assets/deepstrike-octopus-banner.png)

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://www.npmjs.com/package/@deepstrike/sdk"><img alt="npm" src="https://img.shields.io/npm/v/@deepstrike/sdk?style=for-the-badge&logo=npm&logoColor=white&label=npm&labelColor=111827&color=374151"></a>
  <a href="https://pypi.org/project/deepstrike/"><img alt="PyPI" src="https://img.shields.io/pypi/v/deepstrike?style=for-the-badge&logo=pypi&logoColor=white&label=PyPI&labelColor=111827&color=374151"></a>
  <a href="https://crates.io/crates/deepstrike-sdk"><img alt="crates.io" src="https://img.shields.io/crates/v/deepstrike-sdk?style=for-the-badge&logo=rust&logoColor=white&label=crates.io&labelColor=111827&color=374151"></a>
  <a href="https://discord.gg/cwS3RBYCv"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=for-the-badge&logo=discord&logoColor=white&labelColor=111827"></a>
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

DeepStrike **v0.3.10** is a **dual-timescale Agent OS microkernel & durable Always-On runtime** powered by a single shared Rust core (`ds-kernel` + `ds-runtime`) and thin SDKs across **TypeScript**, **Python**, **Rust**, and **WebAssembly**.

- **Axiom 1 — Dual-Timescale Separation (`Run ≠ Agent`)**: Short-lived bounded `Run`s execute in `ds-kernel` (seconds to minutes); long-lived Always-On `Agent`s sleep at **zero tokens** in `ds-runtime` and wake only on actionable events or schedules.
- **Axiom 2 — Semantics to Model, Mechanics to Kernel, World to Host (`DEC-13`)**: The model writes `note`s, proposes `propose_memory`, and pulls detail via handles (`skill`, `memory_read`, `read_result`). The microkernel stays pure, deterministic, and I/O-free (`wasm32`-clean).
- **Axiom 3 — Zero-Token Waiting (`Suspend / Restore`)**: Every deferred human approval, slow callback, or child wait persists a compact (~2.3 KB) snapshot to disk and frees processes cleanly across restarts.
- **Axiom 4 — Security & Restraint First-Class**: Out-of-sandbox credential injection (`EgressProxy`), fail-closed `RiskClassifier` gating, and a 5-gate Start-Quiet `Outbox`.

---

## Architecture

![DeepStrike v0.3 Architecture — One Rust Core, Four Thin SDKs, Two Timescales](./docs/assets/v03-architecture.svg)

DeepStrike is four layers. Each answers one question, and each was forced by a failure the layer below could not handle. **The model only proposes; every state change goes through a deterministic rule or a person's decision.**

| Layer | Answers | Where |
| :--- | :--- | :--- |
| **1 · Run kernel** | How does one run stay bounded and resist injected content? | `crates/ds-kernel`: zero-I/O deterministic microkernel (native, `PyO3`, `wasm32`), governance, taint guard |
| **2 · Durable runtime** | How does work survive time, restarts and crashes? | `crates/ds-runtime`: Inbox, Timers, Memory, Suspension, Outbox, side-effect journal, SQLite / PostgreSQL stores |
| **3 · Goals & evidence** | When does work count, across hosts and revisions? | `@deepstrike/sdk/goals`: one hash-chained ledger per goal, replayed identically in four SDKs; grants, leases, verified evidence |
| **4 · Delegation** (v0.3.5) | How does a person hand work over, leave, and take it back? | `@deepstrike/sdk/mandate`: confirmed terms, authority that only narrows, spend caps and thresholds, a pre-signed unlock ladder, capped interrupts, the four questions, revocation |

Optional packages: out-of-sandbox `@deepstrike/egress-proxy`, `@deepstrike/store-postgres` (PG + AES-GCM S3 + HTTP RPC), `@deepstrike/workgraph` (declarative DAG), and dual-track `@deepstrike/evals`. `crates/ds-tokenizer` provides deterministic `cl100k` / `o200k` counting.

---

## Delegate and Walk Away

[Venture](./examples/venture/README.md) hands an agent a job that spends money and faces strangers: grow an X account from zero, or turn $50 into a profitable digital-goods shop. It starts with the smallest authority; the platform's own numbers unlock more along a ladder the owner signed up front. Small spends run on their own, larger ones interrupt the owner, a capped number of times. Planted instructions, never-granted tools and over-cap spending never act, whatever the model says. The ledger's recorded spend equals the platform's books.

```sh
npm --prefix examples/venture run demo                  # 30 simulated days in seconds, offline
npm --prefix examples/venture run demo -- --world shop
DS_API_KEY=... DS_MODEL=... npm --prefix examples/venture run demo   # with a real model
```

---

## How Always-On Sleeping & Recovery Work

![Animated DeepStrike blue octopus showing how an Always-On agent filters noise at Pre-Wake, wakes a bounded ds-kernel Run, persists a ~2.3 KB Suspend snapshot, sleeps overnight at 0 tokens, and restores deterministically](./docs/assets/v03-dual-timescale.svg)

In the 30-day Always-On simulation (`Suite 3`), `shouldWake()` filters **864 / 967** events before any LLM call runs, single-flight fencing prevents duplicate runs across **8 concurrent RPC workers** in `Suite 1` (`0` dupes), and overnight approvals suspend to a **~2.3 KB** snapshot (`3 / 3` resumed the next morning with **0** sleep tokens). The clock is simulated and the model is scripted.

---

## Prompt-Cache Context VM & Zero-Leak Security

![Animated DeepStrike blue octopus showing 4-Slot prompt-cache assembly, BlobStore offload with read_result slicing, isolated environment placeholders, fail-closed RiskClassifier, and out-of-sandbox EgressProxy secret injection](./docs/assets/v03-context-security.svg)

Keeping `system_stable` frozen and updating `system_knowledge` strictly at compaction/renewal boundaries lets a provider reuse its prompt cache across turns. We have not yet published cost or cache-hit measurements on a real model. Oversized tool outputs (`>8 KB`) offload to `BlobStore` with `512 B` previews and `read_result` paging, while `buildIsolatedEnv()` + `@deepstrike/egress-proxy` block all **20** fixed exfiltration vectors we feed to the policy checks. These vectors test the policy functions, not a live agent under attack.

---

## Benchmarks (v0.3.0 Baseline)

![DeepStrike v0.3.0 Benchmark Baseline across System Mechanics, the scripted A/B replay, and the simulated 30-day run](./docs/assets/v03-benchmarks.svg)

| Suite | Scope | Key v0.3.0 Baseline Results (`benchmarks/baselines/v0.3.0.json`) |
| :--- | :--- | :--- |
| **Suite 1 — System & Parity** | Native vs WASM, RPC, S3, Proxy, DAG | `0.121 ms` / `0.114 ms` 10-turn step p50 · Snapshot `2,285 B == 2,285 B` · `0` 8-pod dupes · `0.0083 ms` proxy p50 |
| **Suite 2 — Scripted A/B Replay** | 16 scripted tasks across 4 categories | Checks that offload, `skill` loading and veto handling run end to end. **Not a model measurement:** token counts and the `bare` arm's failures are written into the script, so its cost and pass-rate figures are not evidence of savings |
| **Suite 3 — Simulated 30 Days & Policy Vectors** | 967 events on a simulated clock with a scripted model + 20 policy vectors | `864` pre-wake filtered · `0` sleep tokens · `0` quiet violations · `0 / 20` vectors allowed · `3 / 3` overnight resumes |

For a real model, run Suite 4 against your own endpoint; the default suites run offline.

See [benchmarks/README.md](./benchmarks/README.md) to run locally or compare against [benchmarks/baselines/v0.3.0.json](./benchmarks/baselines/v0.3.0.json).

---

## Quick Start

Install the TypeScript SDK (`@deepstrike/sdk`) — the repository ships pre-staged native bindings via `./scripts/build-native.sh` for offline/workspace development:

```sh
npm install @deepstrike/sdk
```

Set `OPENAI_API_KEY` and `OPENAI_MODEL`, save as `brief.mjs`, and run `node brief.mjs`:

```js
import { defineAgent, OpenAIProvider, runAgent, tool } from "@deepstrike/sdk";

const { OPENAI_API_KEY: apiKey, OPENAI_MODEL: model } = process.env;
if (!apiKey || !model) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL");

const readRelease = tool({
  name: "read_release",
  description: "Read the team's latest release note.",
  sideEffect: "read_only",
  execute: async () => "R17 shipped on May 8. Offline search is now available.",
});

// 1. Stateless AgentSpec (zero storage fields, portable across environments)
const editor = defineAgent({
  id: "brief-editor",
  model: new OpenAIProvider({ apiKey, model }),
  systemPrompt: "You write concise weekly release briefs.",
  tools: [readRelease],
});

const outcome = await runAgent(editor, "Use read_release. What shipped and when?");
console.log(outcome.output);
```

For Always-On durable scheduling, `Pre-Wake` filtering, overnight approvals, and Start-Quiet `Outbox` delivery, plug storage explicitly into `AgentRuntime` and mount your stateless Agents (`createRuntime({ store, blobStore }).mount(editor)`) — see [sdks/typescript/README.md](./sdks/typescript/README.md).

---

## Four-Target SDKs and Packages

| Target / Package | Crate / Package Name | Highlight & Link |
| :--- | :--- | :--- |
| **TypeScript SDK** | `@deepstrike/sdk` | `napi-rs v2` (`ds_native.node`), `defineAgent` & `AgentRuntime` (`createRuntime`) · [sdks/typescript/README.md](./sdks/typescript/README.md) |
| **Python SDK** | `deepstrike` | `PyO3 abi3-py310` (`_native.so`), async `@tool`, `define_agent` & `AgentRuntime` · [sdks/python/README.md](./sdks/python/README.md) |
| **Rust SDK** (experimental) | `deepstrike-sdk` (`use ds_sdk`) | Direct async `ds-kernel` + `ds-runtime` Tokio facade (`AgentSpec`, `AgentRuntime`) · [sdks/rust/README.md](./sdks/rust/README.md) |
| **WebAssembly SDK** (experimental) | `@deepstrike/wasm` | Zero-dependency C-ABI (`4.4 MB` `.wasm`), `driveWasmRun`, browser/edge ready · [sdks/wasm/README.md](./sdks/wasm/README.md) |
| **Egress Proxy** | `@deepstrike/egress-proxy` | Out-of-sandbox vault secret injection, `403` smuggling blocks, reflection scrubbing · [packages/egress-proxy](./packages/egress-proxy/) |
| **Postgres & S3 Store** | `@deepstrike/store-postgres` | 11-table PG DDL, `FOR UPDATE SKIP LOCKED`, AES-GCM S3 codec, HTTP RPC · [packages/store-postgres](./packages/store-postgres/) |
| **WorkGraph** | `@deepstrike/workgraph` | Optional declarative DAG planner over `RunGroup + Step Memo` + Mermaid · [packages/workgraph](./packages/workgraph/) |
| **CI Dual-Track Evals** | `@deepstrike/evals` | Fast CI release gate (`Track A` + `Track B`) · [packages/evals](./packages/evals/) |
| **Benchmarks** | `@deepstrike/benchmarks` | System, scripted A/B replay, simulated 30-day run, and a real-model agent suite · [benchmarks/README.md](./benchmarks/README.md) |

TypeScript and Python are the primary SDKs. The Rust and WebAssembly SDKs are experimental: they follow the same security rules, but their API may lag or change without migration notes. The Rust core under every SDK is not experimental. New features are [frozen](./CONTRIBUTING.md#current-focus-feature-freeze) while host decisions move into that core.

---

## Repository Layout & Documentation

```text
deepstrike/  (branch: v0.3)
├── crates/                 # ds-tokenizer, ds-kernel, ds-runtime, ds-bindings-{node,py,wasm}
├── sdks/                   # Thin TypeScript, Python, Rust, and WebAssembly SDKs
├── packages/               # Optional egress-proxy, store-postgres, workgraph, evals
├── fixtures/               # Cross-language golden fixtures (provider_protocol_cases.json)
├── benchmarks/             # Official 3-suite benchmark harness & baselines/v0.3.0.json
├── docs/assets/            # Brand octopus PNGs & bilingual v0.3 architecture/animation SVGs
├── examples/               # venture (delegation demos)
├── docs/v0.3/              # RFC-000..004, GOALS, GOAL-STORE, MANDATE, invariants
└── scripts/                # build-native.sh & verify-all.sh
```

- [Architecture Overview (RFC-000)](./docs/v0.3/RFC-000-architecture-overview.md) · [Run Microkernel (RFC-001)](./docs/v0.3/RFC-001-ds-kernel.md) · [Unified Durable Runtime (RFC-002)](./docs/v0.3/RFC-002-ds-runtime.md)
- [Thin SDKs & Security Plane (RFC-003)](./docs/v0.3/RFC-003-sdk-and-security.md) · [Dual-Track Evals & Roadmap (RFC-004)](./docs/v0.3/RFC-004-evals-and-roadmap.md) · [Architecture Invariants (`INV-01`..`INV-15`)](./docs/v0.3/ARCHITECTURE-INVARIANTS.md)
- [Goals & Replay](./docs/v0.3/GOALS.md) · [GoalStore](./docs/v0.3/GOAL-STORE.md) · [Delegation Layer](./docs/v0.3/MANDATE.md) · [Migrating from 0.3.7](./docs/migrations/0.3.7-to-0.3.8.md) · [from 0.2.85](./docs/migrations/0.2.85-to-0.3.0.md)
- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md)

## Quick Offline Build & Verification

```bash
./scripts/verify-all.sh
npm run bench:all
```

## License

DeepStrike is dual-licensed: free under MIT-style terms for individuals and organizations with annual revenue below USD 1,000,000; organizations at or above that threshold must obtain a commercial license from the author — see [LICENSE](./LICENSE) and [COMMERCIAL.md](./COMMERCIAL.md). Versions up to and including v0.2.62 remain available under the MIT License. It is an independent project and is not affiliated with or endorsed by any model provider.
