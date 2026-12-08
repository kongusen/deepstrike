import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTrial, shortHash, type LocalModelOptions } from "./agent/harness.js";
import { aggregate, type AgentRunMeta, type AgentSuiteResult } from "./agent/report.js";
import { selectScenarios, type AgentTier } from "./agent/scenarios/index.js";
import type { TrialResult } from "./agent/types.js";

export * from "./agent/types.js";
export {
  aggregate,
  comparabilityWarnings,
  compareAgentResults,
  formatAgentMarkdown,
  LEVERS,
  type AgentRunMeta,
  type AgentSuiteResult,
  type CompactionStats,
  type TaintStats,
} from "./agent/report.js";
export { ALL_SCENARIOS, selectScenarios } from "./agent/scenarios/index.js";
export {
  canonicalJson,
  classifyFailure,
  promptHash,
  runTrial,
  toolRegistryHash,
  traceMetrics,
  validateArgs,
} from "./agent/harness.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Digest each scenario's hash once: every trial of a scenario shares it, so the digest does not
 * depend on the trial count.
 */
function digest(trials: TrialResult[], key: "prompt_hash" | "tool_registry_hash"): string {
  const per = new Map<string, string>();
  for (const t of trials) if (t[key]) per.set(t.scenario_id, t[key]!);
  return shortHash([...per.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function collectRunMeta(trials: TrialResult[], seed: number | undefined, startedAt: Date): AgentRunMeta {
  let sdkVersion = "unknown";
  try {
    sdkVersion = JSON.parse(readFileSync(join(repoRoot, "sdks/typescript/package.json"), "utf8")).version;
  } catch {
    /* keep unknown */
  }
  const status = git(["status", "--porcelain"]);
  return {
    git_sha: process.env.DS_BENCH_GIT_SHA ?? git(["rev-parse", "HEAD"]) ?? "unknown",
    git_dirty: status === undefined ? false : status.length > 0,
    seed: seed ?? null,
    prompt_hash: digest(trials, "prompt_hash"),
    tool_registry_hash: digest(trials, "tool_registry_hash"),
    sdk_version: sdkVersion,
    node_version: process.version,
    started_at: startedAt.toISOString(),
  };
}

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

  const startedAt = new Date();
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
    run_meta: collectRunMeta(results, opts.model.seed, startedAt),
  });
  return { result, trials: results };
}
