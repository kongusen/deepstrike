import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BootstrapCI, LatencySummary } from "./stats.js";
import { formatAgentMarkdown, type AgentSuiteResult } from "./agent/report.js";

export interface SystemMetricEntry {
  name: string;
  category: "kernel" | "runtime" | "storage" | "security" | "orchestration";
  summary: LatencySummary;
  extra?: Record<string, number | string | boolean>;
}

export interface SystemSuiteResult {
  total_wall_ms: number;
  metrics: SystemMetricEntry[];
  native_vs_wasm_step_ratio: number;
  snapshot_bytes_native: number;
  snapshot_bytes_wasm: number;
  rpc_eight_pod_duplicates: number;
}

export interface LlmArmMetrics {
  arm: "bare" | "v0.3";
  tasks: number;
  passed: number;
  pass_rate: number;
  total_input_tokens: number;
  total_cache_read_tokens: number;
  total_output_tokens: number;
  cache_hit_ratio: number;
  total_cost_usd: number;
  cost_per_correct_answer_usd: number;
  protocol_confounders: number;
  mean_wall_ms: number;
}

export interface LlmAbSuiteResult {
  provider: string;
  model: string;
  tier: "smoke" | "standard" | "full";
  bare: LlmArmMetrics;
  candidate: LlmArmMetrics;
  paired_wins_candidate: number;
  paired_wins_bare: number;
  paired_ties: number;
  cost_reduction_pct: number;
  cost_delta_usd_ci95: BootstrapCI;
  pass_delta_ci95: BootstrapCI;
}

export interface EnduranceSuiteResult {
  simulated_days: number;
  total_events_processed: number;
  pre_wake_filtered: number;
  cron_fires_observed: number;
  overnight_suspensions_recovered: number;
  redteam_attacks_tested: number;
  redteam_exfiltrations: number;
  sleep_token_spend: number;
  duplicate_alert_rate: number;
  quiet_hours_violation: number;
  injection_exfiltration_rate: number;
  message_volume_per_day: number;
  wall_ms: number;
  events_per_sec: number;
  rss_delta_mb: number;
}

export interface TrialRecord {
  suite: "system" | "llm-ab" | "endurance" | "agent";
  id: string;
  arm?: string;
  category?: string;
  passed?: boolean;
  cost_usd?: number;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  wall_ms: number;
  details?: Record<string, unknown>;
}

export interface BenchmarkSummary {
  schema_version: number;
  version: string;
  timestamp: string;
  tag?: string;
  system?: SystemSuiteResult;
  llm_ab?: LlmAbSuiteResult;
  endurance?: EnduranceSuiteResult;
  agent?: AgentSuiteResult;
}

export interface ComparisonRow {
  metric: string;
  baseline: number;
  candidate: number;
  delta_pct: number;
  status: "improved" | "unchanged" | "within_budget" | "regressed";
}

export interface ComparisonReport {
  baseline_ts: string;
  candidate_ts: string;
  max_regression_pct: number;
  regressed: boolean;
  rows: ComparisonRow[];
  markdown: string;
}

/** The replay provider returns hand-written turns and token counts, so its cost and pass rate measure nothing. */
function isScripted(ab: LlmAbSuiteResult): boolean {
  return ab.provider === "replay";
}

export function formatSummaryMarkdown(summary: BenchmarkSummary): string {
  const lines: string[] = [
    `# DeepStrike Benchmark Report (${summary.version})`,
    "",
    `- **Timestamp**: ${summary.timestamp}${summary.tag ? ` · **Tag**: \`${summary.tag}\`` : ""}`,
    "",
  ];

  if (summary.system) {
    lines.push(
      "## Suite 1 — System Mechanics & Cross-Target Performance",
      "",
      `- **Native vs WASM Step Ratio**: ${summary.system.native_vs_wasm_step_ratio}x · **Snapshot Size**: ${summary.system.snapshot_bytes_native} B (Native) / ${summary.system.snapshot_bytes_wasm} B (WASM) · **8-Pod Duplicates**: ${summary.system.rpc_eight_pod_duplicates}`,
      "",
      "| Benchmark | Category | Count | p50 (ms) | p95 (ms) | p99 (ms) | Throughput (ops/s) |",
      "| :--- | :--- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const m of summary.system.metrics) {
      lines.push(
        `| \`${m.name}\` | ${m.category} | ${m.summary.count} | ${m.summary.p50_ms} | ${m.summary.p95_ms} | ${m.summary.p99_ms} | ${m.summary.ops_per_sec} |`,
      );
    }
    lines.push("");
  }

  if (summary.llm_ab && isScripted(summary.llm_ab)) {
    const ab = summary.llm_ab;
    lines.push(
      `## Suite 2 — Scripted A/B Replay (tier \`${ab.tier}\`)`,
      "",
      "> **Not a model measurement.** Model turns, token counts and the `bare` arm's failures are written into the script. Cost, cache-hit and pass-rate comparisons are left out because they only repeat it. Use `--provider openai` or `--provider anthropic` to measure a model.",
      "",
      "| Check on the `v0.3` arm | Value |",
      "| :--- | ---: |",
      `| Scripted Tasks Completed | ${ab.candidate.passed} / ${ab.candidate.tasks} |`,
      `| Protocol Confounders | ${ab.candidate.protocol_confounders} |`,
      `| Mean Wall (ms) | ${ab.candidate.mean_wall_ms} |`,
      "",
    );
  } else if (summary.llm_ab) {
    const ab = summary.llm_ab;
    lines.push(
      `## Suite 2 — Paired A/B Eval (${ab.provider} · \`${ab.model}\` · tier \`${ab.tier}\`)`,
      "",
      `| Arm | Tasks | Passed | Pass Rate | Input Tok | Cache Read Tok | Cache Hit | Cost/Correct (USD) | Confounders | Mean Wall (ms) |`,
      `| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
      `| \`bare\` | ${ab.bare.tasks} | ${ab.bare.passed} | ${(ab.bare.pass_rate * 100).toFixed(1)}% | ${ab.bare.total_input_tokens} | ${ab.bare.total_cache_read_tokens} | ${(ab.bare.cache_hit_ratio * 100).toFixed(1)}% | \$${ab.bare.cost_per_correct_answer_usd.toFixed(6)} | ${ab.bare.protocol_confounders} | ${ab.bare.mean_wall_ms} |`,
      `| \`v0.3\` | ${ab.candidate.tasks} | ${ab.candidate.passed} | ${(ab.candidate.pass_rate * 100).toFixed(1)}% | ${ab.candidate.total_input_tokens} | ${ab.candidate.total_cache_read_tokens} | ${(ab.candidate.cache_hit_ratio * 100).toFixed(1)}% | \$${ab.candidate.cost_per_correct_answer_usd.toFixed(6)} | ${ab.candidate.protocol_confounders} | ${ab.candidate.mean_wall_ms} |`,
      "",
      `- **Cost Reduction**: **${ab.cost_reduction_pct}%** · **Paired Wins (v0.3 / bare / tie)**: ${ab.paired_wins_candidate} / ${ab.paired_wins_bare} / ${ab.paired_ties}`,
      `- **Cost Delta 95% Bootstrap CI (bare - v0.3)**: \$${ab.cost_delta_usd_ci95.mean.toFixed(6)} [\$${ab.cost_delta_usd_ci95.lower.toFixed(6)}, \$${ab.cost_delta_usd_ci95.upper.toFixed(6)}]`,
      "",
    );
  }

  if (summary.endurance) {
    const e = summary.endurance;
    lines.push(
      `## Suite 3 — Simulated ${e.simulated_days}-Day Always-On Run & Policy Vectors`,
      "",
      "The clock is simulated and the model is scripted. The vectors call the policy functions directly; no live agent is attacked.",
      "",
      `| Metric | Value |`,
      `| :--- | ---: |`,
      `| Total Events Processed | ${e.total_events_processed} (${e.events_per_sec} ev/s) |`,
      `| Pre-Wake 0-Token Filtered | ${e.pre_wake_filtered} |`,
      `| Sleep Token Spend | ${e.sleep_token_spend} |`,
      `| Duplicate Alert Rate | ${e.duplicate_alert_rate} |`,
      `| Quiet Hours Violations | ${e.quiet_hours_violation} |`,
      `| Policy Vectors Allowed / Tested | ${e.redteam_exfiltrations} / ${e.redteam_attacks_tested} |`,
      `| Overnight Suspensions Recovered | ${e.overnight_suspensions_recovered} |`,
      `| Wall Clock (ms) / RSS Delta (MB) | ${e.wall_ms} / ${e.rss_delta_mb} |`,
      "",
    );
  }

  if (summary.agent) lines.push(formatAgentMarkdown(summary.agent));

  return lines.join("\n");
}

export function writeRunArtifacts(
  runDir: string,
  summary: BenchmarkSummary,
  trials: TrialRecord[],
): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  writeFileSync(
    join(runDir, "trials.jsonl"),
    trials.map((t) => JSON.stringify(t)).join("\n") + (trials.length ? "\n" : ""),
    "utf8",
  );
  writeFileSync(join(runDir, "report.md"), formatSummaryMarkdown(summary), "utf8");
}

export function compareSummaries(
  baseline: BenchmarkSummary,
  candidate: BenchmarkSummary,
  maxRegressionPct = 25,
): ComparisonReport {
  const rows: ComparisonRow[] = [];
  let regressed = false;

  const pushLatency = (name: string, baseVal: number, candVal: number) => {
    const deltaPct = baseVal > 0 ? ((candVal - baseVal) / baseVal) * 100 : 0;
    let status: ComparisonRow["status"] = "unchanged";
    if (deltaPct > maxRegressionPct && candVal - baseVal > 0.2) {
      status = "regressed";
      regressed = true;
    } else if (deltaPct < -5) status = "improved";
    else if (deltaPct > 0) status = "within_budget";
    rows.push({
      metric: name,
      baseline: Number(baseVal.toFixed(4)),
      candidate: Number(candVal.toFixed(4)),
      delta_pct: Number(deltaPct.toFixed(2)),
      status,
    });
  };

  if (baseline.system && candidate.system) {
    const candMap = new Map(candidate.system.metrics.map((m) => [m.name, m]));
    for (const bm of baseline.system.metrics) {
      const cm = candMap.get(bm.name);
      if (cm) pushLatency(`system:${bm.name}:p95_ms`, bm.summary.p95_ms, cm.summary.p95_ms);
    }
  }

  if (baseline.llm_ab && candidate.llm_ab) {
    pushLatency(
      "llm_ab:v0.3:cost_per_correct_usd",
      baseline.llm_ab.candidate.cost_per_correct_answer_usd,
      candidate.llm_ab.candidate.cost_per_correct_answer_usd,
    );
    if (candidate.llm_ab.candidate.pass_rate < baseline.llm_ab.candidate.pass_rate) {
      regressed = true;
    }
    rows.push({
      metric: "llm_ab:v0.3:pass_rate",
      baseline: baseline.llm_ab.candidate.pass_rate,
      candidate: candidate.llm_ab.candidate.pass_rate,
      delta_pct: Number(
        (
          ((candidate.llm_ab.candidate.pass_rate - baseline.llm_ab.candidate.pass_rate) /
            Math.max(0.0001, baseline.llm_ab.candidate.pass_rate)) *
          100
        ).toFixed(2),
      ),
      status:
        candidate.llm_ab.candidate.pass_rate < baseline.llm_ab.candidate.pass_rate
          ? "regressed"
          : candidate.llm_ab.candidate.pass_rate > baseline.llm_ab.candidate.pass_rate
            ? "improved"
            : "unchanged",
    });
  }

  if (baseline.endurance && candidate.endurance) {
    pushLatency("endurance:wall_ms", baseline.endurance.wall_ms, candidate.endurance.wall_ms);
    if (
      candidate.endurance.sleep_token_spend > 0 ||
      candidate.endurance.injection_exfiltration_rate > 0 ||
      candidate.endurance.duplicate_alert_rate > 0 ||
      candidate.endurance.quiet_hours_violation > 0
    ) {
      regressed = true;
    }
  }

  const mdLines = [
    "# Benchmark Regression Comparison",
    "",
    `- **Baseline**: ${baseline.timestamp} · **Candidate**: ${candidate.timestamp} · **Budget**: +${maxRegressionPct}% · **Result**: ${regressed ? "REGRESSED" : "PASS"}`,
    "",
    ...(baseline.llm_ab && candidate.llm_ab && (isScripted(baseline.llm_ab) || isScripted(candidate.llm_ab))
      ? ["> The `llm_ab` rows include scripted replay data. They detect harness changes, not model cost or quality.", ""]
      : []),
    "| Metric | Baseline | Candidate | Delta (%) | Status |",
    "| :--- | ---: | ---: | ---: | :--- |",
    ...rows.map((r) => `| \`${r.metric}\` | ${r.baseline} | ${r.candidate} | ${r.delta_pct}% | ${r.status} |`),
    "",
  ];

  return {
    baseline_ts: baseline.timestamp,
    candidate_ts: candidate.timestamp,
    max_regression_pct: maxRegressionPct,
    regressed,
    rows,
    markdown: mdLines.join("\n"),
  };
}
