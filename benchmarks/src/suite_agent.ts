import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTrial, type LocalModelOptions } from "./agent/harness.js";
import { aggregate, type AgentSuiteResult } from "./agent/report.js";
import { selectScenarios, type AgentTier } from "./agent/scenarios/index.js";
import type { TrialResult } from "./agent/types.js";

export * from "./agent/types.js";
export { aggregate, compareAgentResults, formatAgentMarkdown, LEVERS, type AgentSuiteResult } from "./agent/report.js";
export { ALL_SCENARIOS, selectScenarios } from "./agent/scenarios/index.js";
export { classifyFailure, validateArgs, runTrial } from "./agent/harness.js";

export interface AgentBenchOptions {
  model: LocalModelOptions;
  tier?: AgentTier;
  trials?: number;
  filter?: string;
  alignContextWindow?: boolean;
  taintGuard?: "defer" | "off";
  maxRunWallMs?: number;
  /** Write full traces (turns, tool calls, observations) to traces.jsonl in this dir. */
  traceDir?: string;
  log?: (line: string) => void;
}

export async function runAgentBenchmark(opts: AgentBenchOptions): Promise<{ result: AgentSuiteResult; trials: TrialResult[] }> {
  const tier = opts.tier ?? "standard";
  const nTrials = opts.trials ?? (tier === "full" ? 3 : 1);
  const scenarios = selectScenarios(tier, opts.filter);
  const log = opts.log ?? ((l: string) => console.error(l));
  const align = opts.alignContextWindow ?? true;
  if (opts.traceDir) mkdirSync(opts.traceDir, { recursive: true });
  const tracePath = opts.traceDir ? join(opts.traceDir, "traces.jsonl") : undefined;
  if (tracePath) writeFileSync(tracePath, "", "utf8");

  const results: TrialResult[] = [];
  let i = 0;
  const total = scenarios.length * nTrials;
  for (const sc of scenarios) {
    for (let k = 0; k < nTrials; k++) {
      i++;
      const res = await runTrial(sc, k, {
        model: opts.model,
        alignContextWindow: align,
        ...(opts.taintGuard ? { taintGuard: opts.taintGuard } : {}),
        maxRunWallMs: opts.maxRunWallMs ?? 300_000,
        keepTraces: Boolean(tracePath),
      });
      if (tracePath) appendFileSync(tracePath, JSON.stringify(res) + "\n", "utf8");
      const { trace: _t, ...slim } = res;
      results.push(slim);
      const failed = res.checks.filter((c) => !c.pass).map((c) => c.name);
      log(
        `[${String(i).padStart(3)}/${total}] ${res.passed ? "PASS" : "FAIL"} ${sc.id}#${k} ` +
          `score=${res.score.toFixed(2)} turns=${res.turns} calls=${res.tool_calls} in=${res.input_tokens} ${(res.wall_ms / 1000).toFixed(1)}s` +
          (res.passed ? "" : ` tag=${res.failure_tag} ✗ ${failed.join(" | ").slice(0, 140)}`),
      );
    }
  }
  const result = aggregate(results, {
    model: opts.model.model,
    base_url: opts.model.baseUrl,
    thinking: opts.model.thinking ?? "default",
    context_window: opts.model.contextWindow,
    align_context_window: align,
    taint_guard: opts.taintGuard ?? "defer",
    tier,
    trials_per_scenario: nTrials,
  });
  return { result, trials: results };
}
