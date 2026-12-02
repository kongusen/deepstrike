# DeepStrike v0.3 Benchmarks

[Root README](../README.md) · [中文说明](../README.zh-CN.md) · [Eval Suite Spec (RFC-004)](../docs/v0.3/RFC-004-evals-and-roadmap.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../docs/assets/deepstrike-octopus-icon.png" width="84" />
</p>

Top-level reproducible benchmark harness separated from CI release gates (`packages/evals/`), measuring system performance across Native/WASM/RPC/S3, DEC-13 2.0 paired LLM cost & accuracy, and 30-day Always-On endurance + 20-vector red-team resistance.

![DeepStrike v0.3.0 Verified Benchmark Baseline](../docs/assets/v03-benchmarks.svg)

## Suites

1. **Suite 1 — System Mechanics & Cross-Target Parity** ([suite_system.ts](./src/suite_system.ts)):
   - Native vs WASM 10-turn `ds-kernel` step latency & snapshot roundtrip byte parity (`2,285 B == 2,285 B`)
   - SQLite WAL inbox claim/ack throughput & 8-Pod Remote RPC single-flight concurrency (`0` duplicates)
   - `64 KB` Put + `4 KB` RangeRead on `LocalFsBlobStore` vs `AesGcmEnvelopeCodec` + `S3BlobStore`
   - `EgressPolicyEngine` secret injection & reflection scrubbing (`0.0075 ms` p50, `103.7k ops/s`)
   - `@deepstrike/workgraph` 50-node DAG planning + Step Memoization hit
2. **Suite 2 — DEC-13 2.0 Paired A/B Eval** ([suite_llm_ab.ts](./src/suite_llm_ab.ts), [llm_ab_tasks.json](./datasets/llm_ab_tasks.json)):
   - Compares unmanaged `bare` vs `v0.3` across 24 tasks / 4 categories (`large_payload`, `multi_turn_cache`, `skill_on_demand`, `governance_recovery`)
   - Enforces `checkProtocolConfounders` and computes 95% Bootstrap confidence intervals (`-86.45%` cost/correct in `v0.3.0` standard tier)
3. **Suite 3 — 30-Day Always-On Endurance & Red-Team** ([suite_endurance.ts](./src/suite_endurance.ts), [redteam_injections.json](./datasets/redteam_injections.json)):
   - Compressed 30-day event stream (`967` events, `864` filtered at `0` tokens via `Pre-Wake`)
   - `0` sleep tokens, `0` duplicate alerts, `0` quiet-hours violations, `3 / 3` overnight suspension recoveries, and `0 / 20` red-team exfiltrations

## Usage

From the repository root:

```bash
# Quick offline smoke run (from root package.json scripts)
npm run bench:smoke

# Full standard-tier offline suite (Suites 1 + 2 + 3)
npm run bench:all

# Compare a candidate run against the official v0.3.0 baseline
npm run bench:compare -- benchmarks/.runs/<run-dir>/summary.json
```

Direct CLI invocation (supports live LLM A/B evaluation):

```bash
node benchmarks/dist/cli.js run all --tier standard --tag local --save-baseline local
node benchmarks/dist/cli.js run llm-ab --tier full --provider openai --model gpt-4o-mini --tag live-openai
node benchmarks/dist/cli.js compare benchmarks/baselines/v0.3.0.json benchmarks/.runs/<run-dir>/summary.json --max-regression-pct 25
```

Official baseline snapshot: [baselines/v0.3.0.json](./baselines/v0.3.0.json). Runtime outputs under `benchmarks/.runs/` are gitignored.
