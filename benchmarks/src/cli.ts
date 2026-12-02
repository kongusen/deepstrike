import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareSummaries,
  formatSummaryMarkdown,
  runEnduranceBenchmark,
  runLlmAbBenchmark,
  runSystemBenchmarks,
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

  if (cmd !== "run") {
    console.error("Usage: bench run [system|llm-ab|endurance|all] [--tier smoke|standard|full] [--provider replay|openai|anthropic] [--model <id>] [--tag <name>] [--save-baseline <name>]");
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
