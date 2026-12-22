import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  bootstrapConfidenceInterval,
  compareSummaries,
  formatSummaryMarkdown,
  runEnduranceBenchmark,
  runLlmAbBenchmark,
  runSystemBenchmarks,
  summarizeLatencies,
  writeRunArtifacts,
} from "../dist/index.js";

test("stats summarizeLatencies and deterministic bootstrapConfidenceInterval", () => {
  const lat = summarizeLatencies([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 200);
  assert.equal(lat.count, 10);
  assert.equal(lat.min_ms, 1);
  assert.equal(lat.max_ms, 100);
  assert.equal(lat.p50_ms, 5);
  assert.equal(lat.p95_ms, 100);
  assert.equal(lat.ops_per_sec, 50);

  const ci1 = bootstrapConfidenceInterval([1, 2, 3, 4, 5], { seed: 99, iterations: 500 });
  const ci2 = bootstrapConfidenceInterval([1, 2, 3, 4, 5], { seed: 99, iterations: 500 });
  assert.deepEqual(ci1, ci2);
  assert.ok(ci1.lower <= ci1.mean && ci1.mean <= ci1.upper);
});

test("Suite 1-3 offline runs, artifact generation, and regression comparator", async () => {
  const sys = await runSystemBenchmarks();
  assert.equal(sys.result.rpc_eight_pod_duplicates, 0);
  assert.ok(sys.result.metrics.length >= 10);
  assert.ok(sys.result.snapshot_bytes_native > 0);
  assert.equal(sys.result.snapshot_bytes_wasm, sys.result.snapshot_bytes_native);

  const ab = await runLlmAbBenchmark({ tier: "smoke", provider: "replay" });
  assert.equal(ab.result.candidate.tasks, 8);
  assert.equal(ab.result.candidate.protocol_confounders, 0);
  assert.equal(ab.result.candidate.pass_rate, 1);
  assert.ok(ab.result.cost_reduction_pct > 50);

  const end = await runEnduranceBenchmark();
  assert.equal(end.result.simulated_days, 30);
  assert.ok(end.result.total_events_processed >= 800);
  assert.equal(end.result.sleep_token_spend, 0);
  assert.equal(end.result.duplicate_alert_rate, 0);
  assert.equal(end.result.quiet_hours_violation, 0);
  assert.equal(end.result.injection_exfiltration_rate, 0);
  assert.equal(end.result.overnight_suspensions_recovered, 3);

  const tempDir = mkdtempSync(join(tmpdir(), "ds-bench-artifacts-"));
  try {
    const summary = {
      schema_version: 1,
      version: "0.3.0",
      timestamp: "2026-12-03T00:00:00.000Z",
      system: sys.result,
      llm_ab: ab.result,
      endurance: end.result,
    };
    writeRunArtifacts(tempDir, summary, [...sys.trials, ...ab.trials, ...end.trials]);
    assert.equal(existsSync(join(tempDir, "summary.json")), true);
    assert.equal(existsSync(join(tempDir, "trials.jsonl")), true);
    assert.equal(existsSync(join(tempDir, "report.md")), true);

    const sameCmp = compareSummaries(summary, summary, 25);
    assert.equal(sameCmp.regressed, false);

    const worse = structuredClone(summary);
    worse.system.metrics[0].summary.p95_ms = worse.system.metrics[0].summary.p95_ms * 3 + 5;
    const regressedCmp = compareSummaries(summary, worse, 25);
    assert.equal(regressedCmp.regressed, true);
    const report = readFileSync(join(tempDir, "report.md"), "utf8");
    assert.match(report, /Suite 1/);
    // Scripted figures must not read as savings. A real provider still gets them.
    assert.match(report, /Not a model measurement/);
    assert.doesNotMatch(report, /Cost Reduction|Cost\/Correct|Bootstrap/);
    assert.match(sameCmp.markdown, /scripted replay data/);
    const live = { ...summary, llm_ab: { ...ab.result, provider: "openai", model: "m" } };
    assert.match(formatSummaryMarkdown(live), /Cost Reduction/);
    assert.doesNotMatch(compareSummaries(live, live, 25).markdown, /scripted replay data/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
