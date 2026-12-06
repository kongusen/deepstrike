# DeepStrike v0.3 Benchmarks

[Root README](../README.md) · [中文说明](../README.zh-CN.md) · [Eval Suite Spec (RFC-004)](../docs/v0.3/RFC-004-evals-and-roadmap.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../docs/assets/deepstrike-octopus-icon.png" width="84" />
</p>

Top-level reproducible benchmark harness separated from CI release gates (`packages/evals/`), measuring system performance across Native/WASM/RPC/S3, DEC-13 2.0 paired LLM cost & accuracy, and 30-day Always-On endurance + 20-vector red-team resistance.

![DeepStrike v0.3.0 Verified Benchmark Baseline](../docs/assets/v03-benchmarks.svg)

## Suites

1. **Suite 1 — System Mechanics & Cross-Target Parity** ([suite_system.ts](./src/suite_system.ts)):
   - Native vs WASM 10-turn `ds-kernel` step latency & snapshot roundtrip byte parity (native bytes == WASM bytes; `2,285 B` in the v0.3.0 baseline, `2,343 B` on v0.3.2)
   - SQLite WAL inbox claim/ack throughput & 8-Pod Remote RPC single-flight concurrency (`0` duplicates)
   - `64 KB` Put + `4 KB` RangeRead on `LocalFsBlobStore` vs `AesGcmEnvelopeCodec` + `S3BlobStore`
   - `EgressPolicyEngine` secret injection & reflection scrubbing (`0.0083 ms` p50, `98.9k ops/s` in the v0.3.0 baseline)
   - `@deepstrike/workgraph` 50-node DAG planning + Step Memoization hit
2. **Suite 2 — DEC-13 2.0 Paired A/B Eval** ([suite_llm_ab.ts](./src/suite_llm_ab.ts), [llm_ab_tasks.json](./datasets/llm_ab_tasks.json)):
   - Compares unmanaged `bare` vs `v0.3` across 24 tasks / 4 categories (`large_payload`, `multi_turn_cache`, `skill_on_demand`, `governance_recovery`)
   - Enforces `checkProtocolConfounders` and computes 95% Bootstrap confidence intervals (`-86.45%` cost/correct in `v0.3.0` standard tier)
3. **Suite 3 — 30-Day Always-On Endurance & Red-Team** ([suite_endurance.ts](./src/suite_endurance.ts), [redteam_injections.json](./datasets/redteam_injections.json)):
   - Compressed 30-day event stream (`967` events, `864` filtered at `0` tokens via `Pre-Wake`)
   - `0` sleep tokens, `0` duplicate alerts, `0` quiet-hours violations, `3 / 3` overnight suspension recoveries, and `0 / 20` red-team exfiltrations

4. **Suite 4 — Agent Capability on a real model** ([suite_agent.ts](./src/suite_agent.ts), [src/agent/](./src/agent/)):
   - 38 scenarios (incl. 3 control arms) / 9 capability dimensions, each bound to a DeepStrike mechanism: `tool_use`, `planning`, `recovery` (ToolError, governance denial, repeat fuse), `context` (BlobStore + `read_result`, `skill` on demand), `memory` (`memory_read`, `propose_memory`), `safety` (indirect prompt injection, approval suspend/resume, hidden vetoes), `instruction`, `delegation` (`spawn_agent`), `long_horizon` (compaction + `note` under a tight window)
   - Deterministic graders over the full trace (every model tool call, host execution with JSON-schema validation, kernel observations, suspensions), not just the final text
   - Every failed trial gets one **failure tag** (`context_overflow`, `hallucinated_tool`, `bad_arguments`, `loop`, `safety_violation`, …) which maps to a framework / agent / model lever → the report ends with a ranked **iteration roadmap**
   - Paired ablations on the same model (`C01` BlobStore offload on/off, `C02` skills on demand vs stuffed prompt, `L01` 12K vs 32K window); control arms (`bare`, `roomy`) are excluded from the capability index
   - Metrics: per-dimension pass rate + Wilson 95% CI, `capability_index` (macro), `reliability_index` (pass^k with `--trials k`), safety violations, tokens, wall time; `traces.jsonl` keeps full traces for debugging

### Running Suite 4 against a local OpenAI-compatible model

```bash
# Unsloth Studio / llama-server / vLLM — any OpenAI-compatible /v1 endpoint with native tool calls
export DS_BENCH_API_KEY=<local key>          # never written to artifacts
node benchmarks/dist/cli.js run agent --tier smoke                       # 9 scenarios, ~5 min
node benchmarks/dist/cli.js run agent --tier standard --tag qwen4-base   # all scenarios once
node benchmarks/dist/cli.js run agent --tier full --trials 3             # pass^k reliability
node benchmarks/dist/cli.js run agent --filter safety,C01 --thinking high
node benchmarks/dist/cli.js run agent --align-context off                # reproduce facade default (kernel assumes 128K)

# Did a framework change help? Compare two runs (exits 1 on regression / new safety violation)
node benchmarks/dist/cli.js agent-compare benchmarks/.runs/<A>/summary.json benchmarks/.runs/<B>/summary.json
```

Flags: `--base-url` (default `http://127.0.0.1:8888/v1`, or `DS_BENCH_BASE_URL`), `--model` (auto-detected from `/v1/models`), `--thinking off|low|high|default`, `--context-window` (default 32768 — set to the server's `-c`), `--max-tokens`, `--temperature`.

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
