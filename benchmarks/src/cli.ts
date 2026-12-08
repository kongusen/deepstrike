import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareSummaries,
  formatSummaryMarkdown,
  runEnduranceBenchmark,
  runLlmAbBenchmark,
  runSystemBenchmarks,
  runAgentBenchmark,
  compareAgentResults,
  writeRunArtifacts,
  type AbProviderMode,
  type AbTier,
  type BenchmarkSummary,
  type TrialRecord,
} from "./index.js";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "../..");

function parseArgs(argv: string[]) {
  const cmd = argv[0] ?? "run";
  const target = argv[1] ?? "all";
  const flags: Record<string, string> = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length) {
      flags[a.slice(2)] = argv[++i];
    }
  }
  return { cmd, target, flags };
}

async function main() {
  const { cmd, target, flags } = parseArgs(process.argv.slice(2));

  if (cmd === "compare") {
    const pathA = resolve(process.cwd(), process.argv[3] ?? "");
    const pathB = resolve(process.cwd(), process.argv[4] ?? "");
    if (!process.argv[3] || !process.argv[4]) {
      console.error("Usage: bench compare <baseline.json> <candidate.json> [--max-regression-pct 25]");
      process.exit(1);
    }
    let maxPct = 25;
    for (let i = 5; i < process.argv.length; i++) {
      if (process.argv[i] === "--max-regression-pct" && i + 1 < process.argv.length) {
        maxPct = Number(process.argv[i + 1]);
      }
    }
    const base = JSON.parse(readFileSync(pathA, "utf8")) as BenchmarkSummary;
    const cand = JSON.parse(readFileSync(pathB, "utf8")) as BenchmarkSummary;
    const rep = compareSummaries(base, cand, maxPct);
    console.log(rep.markdown);
    if (rep.regressed) process.exit(1);
    return;
  }

  if (cmd === "agent-compare") {
    if (!process.argv[3] || !process.argv[4]) {
      console.error("Usage: bench agent-compare <base summary.json> <candidate summary.json> [--tolerance 0.1]");
      process.exit(1);
    }
    const base = JSON.parse(readFileSync(resolve(process.cwd(), process.argv[3]), "utf8")) as BenchmarkSummary;
    const cand = JSON.parse(readFileSync(resolve(process.cwd(), process.argv[4]), "utf8")) as BenchmarkSummary;
    if (!base.agent || !cand.agent) {
      console.error("Both summaries must contain an `agent` section (bench run agent ...).");
      process.exit(1);
    }
    const tolIdx = process.argv.indexOf("--tolerance");
    const rep = compareAgentResults(base.agent, cand.agent, tolIdx > 0 ? Number(process.argv[tolIdx + 1]) : 0.1);
    console.log(rep.markdown);
    if (rep.regressed) process.exit(1);
    return;
  }

  if (cmd !== "run") {
    console.error("Usage: bench run [system|llm-ab|endurance|all] [--tier smoke|standard|full] [--provider replay|openai|anthropic]\n       bench run agent [--tier smoke|standard|full] [--trials N] [--filter T01,safety] [--base-url URL] [--model ID] [--thinking off|low|high|default] [--context-window 32768] [--align-context on|off] [--taint-guard defer|off] [--seed N]  (API key: DS_BENCH_API_KEY) [--model <id>] [--tag <name>] [--save-baseline <name>]");
    process.exit(1);
  }

  const version = readFileSync(resolve(rootDir, "VERSION"), "utf8").trim();
  const timestamp = new Date().toISOString();
  const runSlug = timestamp.replace(/[:.]/g, "-");
  const tier = (flags.tier as AbTier) ?? "standard";
  const provider = (flags.provider as AbProviderMode) ?? "replay";

  const summary: BenchmarkSummary = {
    schema_version: 1,
    version,
    timestamp,
    ...(flags.tag ? { tag: flags.tag } : {}),
  };
  const allTrials: TrialRecord[] = [];

  if (target === "system" || target === "all") {
    const sys = await runSystemBenchmarks();
    summary.system = sys.result;
    allTrials.push(...sys.trials);
  }
  if (target === "llm-ab" || target === "all") {
    const ab = await runLlmAbBenchmark({ tier, provider, model: flags.model });
    summary.llm_ab = ab.result;
    allTrials.push(...ab.trials);
  }
  if (target === "endurance" || target === "all") {
    const end = await runEnduranceBenchmark();
    summary.endurance = end.result;
    allTrials.push(...end.trials);
  }

  const runDir = resolve(here, `../.runs/${runSlug}-${target}`);

  if (target === "agent") {
    const baseUrl = flags["base-url"] ?? process.env.DS_BENCH_BASE_URL ?? "http://127.0.0.1:8888/v1";
    const apiKey = process.env.DS_BENCH_API_KEY ?? "local";
    const model = flags.model ?? process.env.DS_BENCH_MODEL ?? (await detectModel(baseUrl, apiKey));
    const agent = await runAgentBenchmark({
      model: {
        baseUrl,
        apiKey,
        model,
        thinking: (flags.thinking as "off" | "low" | "high" | "default") ?? "default",
        contextWindow: Number(flags["context-window"] ?? 32768),
        maxTokens: Number(flags["max-tokens"] ?? 4096),
        ...(flags.temperature ? { temperature: Number(flags.temperature) } : {}),
        ...(flags.seed ? { seed: Number(flags.seed) } : {}),
      },
      tier: flags.tier as "smoke" | "standard" | "full" | undefined,
      trials: flags.trials ? Number(flags.trials) : undefined,
      filter: flags.filter,
      alignContextWindow: (flags["align-context"] ?? "on") !== "off",
      ...(flags["taint-guard"] ? { taintGuard: flags["taint-guard"] === "off" ? ("off" as const) : ("defer" as const) } : {}),
      traceDir: runDir,
    });
    summary.agent = agent.result;
    allTrials.push(
      ...agent.trials.map((t) => ({
        suite: "agent" as const,
        id: `${t.scenario_id}#${t.trial}`,
        ...(t.arm ? { arm: t.arm } : {}),
        category: t.dimension,
        passed: t.passed,
        input_tokens: t.input_tokens,
        output_tokens: t.output_tokens,
        wall_ms: t.wall_ms,
        details: { score: t.score, failure_tag: t.failure_tag, turns: t.turns, tool_calls: t.tool_calls, status: t.status, reason: t.reason, failed_checks: t.checks.filter((c) => !c.pass), output: t.output_excerpt },
      })),
    );
  }

  writeRunArtifacts(runDir, summary, allTrials);

  if (flags["save-baseline"]) {
    const baseDir = resolve(here, "../baselines");
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(
      resolve(baseDir, `${flags["save-baseline"]}.json`),
      JSON.stringify(summary, null, 2) + "\n",
      "utf8",
    );
  }

  console.log(formatSummaryMarkdown(summary));
  console.log(`Artifacts written to: ${runDir}`);
}

async function detectModel(baseUrl: string, apiKey: string): Promise<string> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) throw new Error(`GET /models failed: HTTP ${res.status} (set DS_BENCH_API_KEY / --base-url)`);
  const data = (await res.json()) as { data?: Array<{ id: string; loaded?: boolean }> };
  const pick = data.data?.find((m) => m.loaded !== false) ?? data.data?.[0];
  if (!pick) throw new Error("no model served at " + baseUrl);
  return pick.id;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
