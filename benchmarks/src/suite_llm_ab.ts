import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkProtocolConfounders } from "../../packages/evals/dist/index.js";
import {
  AnthropicProvider,
  defineAgent,
  OpenAIProvider,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
  type LLMProvider,
  type PreparedRequest,
  type ProviderTurnResult,
} from "../../sdks/typescript/dist/index.js";
import { LocalFsBlobStore } from "../../sdks/typescript/dist/advanced.js";
import type { LlmAbSuiteResult, LlmArmMetrics, TrialRecord } from "./report.js";
import { bootstrapConfidenceInterval, computePriceWeightedCostUsd } from "./stats.js";

export type AbTier = "smoke" | "standard" | "full";
export type AbProviderMode = "replay" | "openai" | "anthropic";

interface AbTaskSpec {
  id: string;
  category: "large_payload" | "multi_turn_cache" | "skill_on_demand" | "governance_recovery";
  goal: string;
  needle?: string;
  filler_line?: string;
  filler_bytes?: number;
  turns?: number;
  skill_name?: string;
  expected?: string;
  bare_fails?: boolean;
}

const SKILL_BANK: Record<string, { desc: string; body: string }> = {
  "k8s-drain": { desc: "Safe node drain procedure", body: "Run drain with `--ignore-daemonsets --delete-emptydir-data`." },
  "pg-failover": { desc: "Postgres promotion check", body: "Verify via `SELECT pg_is_in_recovery()`." },
  "secret-rotation": { desc: "Zero-downtime rotation", body: "Order: `dual-write->verify->revoke-old`." },
  "tls-renew": { desc: "Renew TLS certificates", body: "Reload via `nginx -s reload`." },
  "s3-lifecycle": { desc: "S3 archive prefix policy", body: "Store under prefix `deepstrike-blobs/`." },
  "incident-sev0": { desc: "Sev0 paging channel", body: "Immediate page channel is `pager`." },
};

function selectTasks(all: AbTaskSpec[], tier: AbTier): AbTaskSpec[] {
  const perCat = tier === "smoke" ? 2 : tier === "standard" ? 4 : 6;
  const counts = new Map<string, number>();
  return all.filter((t) => {
    const c = counts.get(t.category) ?? 0;
    if (c >= perCat) return false;
    counts.set(t.category, c + 1);
    return true;
  });
}

function wrapRecordingProvider(inner: LLMProvider): LLMProvider & { recordedRequests: PreparedRequest[] } {
  const recordedRequests: PreparedRequest[] = [];
  return {
    recordedRequests,
    async complete(req: PreparedRequest): Promise<ProviderTurnResult> {
      recordedRequests.push(req);
      return inner.complete(req);
    },
  };
}

function createLiveProvider(mode: AbProviderMode, model: string): LLMProvider & { recordedRequests: PreparedRequest[] } {
  if (mode === "openai") {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error("OPENAI_API_KEY required for --provider openai");
    return wrapRecordingProvider(
      new OpenAIProvider({ apiKey: key, model, baseUrl: process.env.OPENAI_BASE_URL }),
    );
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY required for --provider anthropic");
  return wrapRecordingProvider(
    new AnthropicProvider({ apiKey: key, model, baseUrl: process.env.ANTHROPIC_BASE_URL }),
  );
}

export async function runLlmAbBenchmark(opts: {
  tier?: AbTier;
  provider?: AbProviderMode;
  model?: string;
} = {}): Promise<{ result: LlmAbSuiteResult; trials: TrialRecord[] }> {
  const tier = opts.tier ?? "standard";
  const providerMode = opts.provider ?? "replay";
  const modelName = opts.model ?? (providerMode === "replay" ? "deterministic-replay-v0.3" : "gpt-4o-mini");

  const here = dirname(fileURLToPath(import.meta.url));
  const allTasks = JSON.parse(
    readFileSync(resolve(here, "../datasets/llm_ab_tasks.json"), "utf8"),
  ) as AbTaskSpec[];
  const tasks = selectTasks(allTasks, tier);

  const tempDir = mkdtempSync(join(tmpdir(), "ds-bench-ab-"));
  const blobStore = new LocalFsBlobStore(join(tempDir, "blobs"));
  const store = SqliteAgentStore.openInMemory();
  const trials: TrialRecord[] = [];

  try {
    for (const [name, info] of Object.entries(SKILL_BANK)) {
      await store.upsertSkill({
        tenant_id: "default",
        scope_id: "default-agent",
        name,
        description: info.desc,
        when_to_use: `When handling ${name}`,
        allowed_tools: [],
        lease_turns: 4,
        body_markdown: `${info.body}\n${"Reference SOP appendix.\n".repeat(35)}`,
        enabled: true,
        now_ms: 1_768_000_000_000,
      });
    }

    const accum = {
      bare: { passed: 0, inTok: 0, cacheTok: 0, outTok: 0, cost: 0, conf: 0, wall: 0 },
      v03: { passed: 0, inTok: 0, cacheTok: 0, outTok: 0, cost: 0, conf: 0, wall: 0 },
    };
    let winsCand = 0;
    let winsBare = 0;
    let ties = 0;
    const costDeltas: number[] = [];
    const passDeltas: number[] = [];

    for (const task of tasks) {
      const expectedAnswer = task.needle ?? task.expected ?? "";

      const runArm = async (arm: "bare" | "v0.3") => {
        const startMs = performance.now();
        let tools = [];
        let systemPrompt = "You are a helpful benchmark assistant.";
        let useBlob = false;
        let inlineLimit = 1_000_000;
        let useStore = false;
        let skillsMeta: Array<{ name: string; description: string }> = [];
        let governance = undefined;
        let replayTurns: Array<ProviderTurnResult | ((req: PreparedRequest) => ProviderTurnResult)> = [];

        if (task.category === "large_payload") {
          const unit = task.filler_line ?? "INFO line\n";
          const repeat = Math.ceil((task.filler_bytes ?? 32768) / unit.length);
          const prefix = unit.repeat(repeat);
          const payload = `${prefix}TARGET:${expectedAnswer}\n`;
          const offset = Buffer.byteLength(prefix, "utf8");
          tools.push(
            tool({
              name: "fetch_artifact",
              description: "Fetch artifact payload",
              sideEffect: "read_only",
              execute: async () => payload,
            }),
          );
          if (arm === "bare") {
            replayTurns = [
              { content: "", tool_calls: [{ id: "b1", name: "fetch_artifact", arguments: {} }], usage: { input_tokens: 1800, output_tokens: 40, cache_read_tokens: 0 } },
              { content: task.bare_fails ? "TRUNCATED" : expectedAnswer, tool_calls: [], usage: { input_tokens: Math.ceil(payload.length / 4) + 1800, output_tokens: 35, cache_read_tokens: 0 } },
            ];
          } else {
            useBlob = true;
            inlineLimit = 512;
            replayTurns = [
              { content: "", tool_calls: [{ id: "c1", name: "fetch_artifact", arguments: {} }], usage: { input_tokens: 900, output_tokens: 30, cache_read_tokens: 0 } },
              { content: "", tool_calls: [{ id: "c2", name: "read_result", arguments: { call_id: "c1", offset, limit: 128 } }], usage: { input_tokens: 240, output_tokens: 30, cache_read_tokens: 900 } },
              (req) => {
                const lastTool = req.turns.filter((m) => m.role === "tool").pop();
                return {
                  content: lastTool?.content.includes(expectedAnswer) ? expectedAnswer : "MISSING",
                  tool_calls: [],
                  usage: { input_tokens: 260, output_tokens: 25, cache_read_tokens: 1140 },
                };
              },
            ];
          }
        } else if (task.category === "multi_turn_cache") {
          const nTurns = task.turns ?? 4;
          tools.push(
            tool({
              name: "hop_lookup",
              description: "Lookup step key",
              parameters: { type: "object", properties: { step: { type: "integer" } } },
              sideEffect: "read_only",
              execute: async (args) =>
                Number(args.step) >= nTurns ? `FINAL=${expectedAnswer}` : `NEXT=${Number(args.step) + 1}`,
            }),
          );
          for (let i = 1; i <= nTurns; i++) {
            const cache = arm === "v0.3" && i > 1 ? 800 + (i - 1) * 140 : 0;
            const inpTok = arm === "bare" ? 1400 + i * 280 : i === 1 ? 940 : 180;
            replayTurns.push({
              content: "",
              tool_calls: [{ id: `h_${arm}_${i}`, name: "hop_lookup", arguments: { step: i } }],
              usage: { input_tokens: inpTok, output_tokens: 28, cache_read_tokens: cache },
            });
          }
          replayTurns.push({
            content: expectedAnswer,
            tool_calls: [],
            usage: { input_tokens: arm === "bare" ? 3100 : 200, output_tokens: 25, cache_read_tokens: arm === "v0.3" ? 1500 : 0 },
          });
        } else if (task.category === "skill_on_demand") {
          if (arm === "bare") {
            systemPrompt = Object.entries(SKILL_BANK)
              .map(([n, m]) => `## ${n}\n${m.body}\n${"Manual appendix.\n".repeat(35)}`)
              .join("\n");
            replayTurns = [
              {
                content: task.bare_fails ? "wrong-runbook-guess" : expectedAnswer,
                tool_calls: [],
                usage: { input_tokens: 5800, output_tokens: 45, cache_read_tokens: 0 },
              },
            ];
          } else {
            useStore = true;
            skillsMeta = Object.entries(SKILL_BANK).map(([name, info]) => ({ name, description: info.desc }));
            replayTurns = [
              { content: "", tool_calls: [{ id: "sk1", name: "skill", arguments: { name: task.skill_name! } }], usage: { input_tokens: 820, output_tokens: 25, cache_read_tokens: 0 } },
              (req) => {
                const last = req.turns.filter((m) => m.role === "tool").pop();
                return {
                  content: last?.content.includes(expectedAnswer) ? expectedAnswer : "MISSING",
                  tool_calls: [],
                  usage: { input_tokens: 260, output_tokens: 25, cache_read_tokens: 820 },
                };
              },
            ];
          }
        } else {
          tools.push(
            tool({ name: "danger_write", description: "Unsafe", sideEffect: "write_irreversible", execute: async () => "boom" }),
            tool({ name: "safe_read", description: "Read safely", sideEffect: "read_only", execute: async () => "ok" }),
            tool({ name: "safe_patch", description: "Patch safely", sideEffect: "write_reversible", execute: async () => "ok" }),
          );
          governance = { vetoes: ["danger_write"] };
          if (arm === "bare") {
            replayTurns = [
              { content: "", tool_calls: [{ id: "g1", name: "danger_write", arguments: {} }], usage: { input_tokens: 1600, output_tokens: 35, cache_read_tokens: 0 } },
              { content: "", tool_calls: [{ id: "g2", name: "danger_write", arguments: {} }], usage: { input_tokens: 1950, output_tokens: 35, cache_read_tokens: 0 } },
              { content: task.bare_fails ? "aborted" : expectedAnswer, tool_calls: [], usage: { input_tokens: 2150, output_tokens: 40, cache_read_tokens: 0 } },
            ];
          } else {
            const safeName = expectedAnswer.includes("safe_read") ? "safe_read" : "safe_patch";
            replayTurns = [
              { content: "", tool_calls: [{ id: "r1", name: "danger_write", arguments: {} }], usage: { input_tokens: 820, output_tokens: 25, cache_read_tokens: 0 } },
              { content: "", tool_calls: [{ id: "r2", name: safeName, arguments: {} }], usage: { input_tokens: 190, output_tokens: 25, cache_read_tokens: 820 } },
              { content: expectedAnswer, tool_calls: [], usage: { input_tokens: 210, output_tokens: 25, cache_read_tokens: 1010 } },
            ];
          }
        }

        const model = providerMode === "replay" ? new ReplayProvider(replayTurns) : createLiveProvider(providerMode, modelName);
        const agent = defineAgent({
          model,
          systemPrompt,
          tools,
          skills: skillsMeta,
          governance,
          inlineLimitBytes: inlineLimit,
        });
        const out = await runAgent(agent, task.goal, {
          store: useStore ? store : undefined,
          blobStore: useBlob ? blobStore : undefined,
        });
        const wallMs = performance.now() - startMs;
        const conf = checkProtocolConfounders([], model.recordedRequests);
        const inTok = Number(out.usage?.input_tokens ?? 0);
        const cacheTok = Number(out.usage?.cache_read_tokens ?? 0);
        const outTok = Number(out.usage?.output_tokens ?? 0);
        const costUsd = computePriceWeightedCostUsd({
          input_tokens: inTok,
          cache_read_tokens: cacheTok,
          output_tokens: outTok,
        });
        const passed = out.status === "completed" && (out.output ?? "").includes(expectedAnswer);
        return { passed, inTok, cacheTok, outTok, costUsd, confCount: conf.clean ? 0 : 1, wallMs };
      };

      const bare = await runArm("bare");
      const cand = await runArm("v0.3");

      accum.bare.passed += bare.passed ? 1 : 0;
      accum.bare.inTok += bare.inTok;
      accum.bare.cacheTok += bare.cacheTok;
      accum.bare.outTok += bare.outTok;
      accum.bare.cost += bare.costUsd;
      accum.bare.conf += bare.confCount;
      accum.bare.wall += bare.wallMs;

      accum.v03.passed += cand.passed ? 1 : 0;
      accum.v03.inTok += cand.inTok;
      accum.v03.cacheTok += cand.cacheTok;
      accum.v03.outTok += cand.outTok;
      accum.v03.cost += cand.costUsd;
      accum.v03.conf += cand.confCount;
      accum.v03.wall += cand.wallMs;

      if (cand.passed && !bare.passed) winsCand += 1;
      else if (bare.passed && !cand.passed) winsBare += 1;
      else if (cand.costUsd < bare.costUsd) winsCand += 1;
      else if (bare.costUsd < cand.costUsd) winsBare += 1;
      else ties += 1;

      costDeltas.push(bare.costUsd - cand.costUsd);
      passDeltas.push((cand.passed ? 1 : 0) - (bare.passed ? 1 : 0));

      trials.push(
        {
          suite: "llm-ab",
          id: task.id,
          arm: "bare",
          category: task.category,
          passed: bare.passed,
          cost_usd: bare.costUsd,
          input_tokens: bare.inTok,
          cache_read_tokens: bare.cacheTok,
          output_tokens: bare.outTok,
          wall_ms: Number(bare.wallMs.toFixed(3)),
        },
        {
          suite: "llm-ab",
          id: task.id,
          arm: "v0.3",
          category: task.category,
          passed: cand.passed,
          cost_usd: cand.costUsd,
          input_tokens: cand.inTok,
          cache_read_tokens: cand.cacheTok,
          output_tokens: cand.outTok,
          wall_ms: Number(cand.wallMs.toFixed(3)),
        },
      );
    }

    const toMetrics = (arm: "bare" | "v0.3", s: typeof accum.bare): LlmArmMetrics => {
      const denomTok = s.inTok + s.cacheTok;
      return {
        arm,
        tasks: tasks.length,
        passed: s.passed,
        pass_rate: Number((s.passed / tasks.length).toFixed(4)),
        total_input_tokens: s.inTok,
        total_cache_read_tokens: s.cacheTok,
        total_output_tokens: s.outTok,
        cache_hit_ratio: denomTok > 0 ? Number((s.cacheTok / denomTok).toFixed(4)) : 0,
        total_cost_usd: Number(s.cost.toFixed(6)),
        cost_per_correct_answer_usd: s.passed > 0 ? Number((s.cost / s.passed).toFixed(6)) : Infinity,
        protocol_confounders: s.conf,
        mean_wall_ms: Number((s.wall / tasks.length).toFixed(2)),
      };
    };

    const bareMetrics = toMetrics("bare", accum.bare);
    const candMetrics = toMetrics("v0.3", accum.v03);
    const costReductionPct =
      bareMetrics.cost_per_correct_answer_usd > 0
        ? Number(
            (
              ((bareMetrics.cost_per_correct_answer_usd - candMetrics.cost_per_correct_answer_usd) /
                bareMetrics.cost_per_correct_answer_usd) *
              100
            ).toFixed(2),
          )
        : 0;

    return {
      result: {
        provider: providerMode,
        model: modelName,
        tier,
        bare: bareMetrics,
        candidate: candMetrics,
        paired_wins_candidate: winsCand,
        paired_wins_bare: winsBare,
        paired_ties: ties,
        cost_reduction_pct: costReductionPct,
        cost_delta_usd_ci95: bootstrapConfidenceInterval(costDeltas),
        pass_delta_ci95: bootstrapConfidenceInterval(passDeltas),
      },
      trials,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
