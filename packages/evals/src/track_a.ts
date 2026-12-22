import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defineAgent,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../../../sdks/typescript/dist/index.js";
import { LocalFsBlobStore } from "../../../sdks/typescript/dist/advanced.js";
import { checkProtocolConfounders } from "./protocol_check.js";

interface TrackATask {
  id: string;
  category: "blob_offload" | "skill_on_demand" | "governance_recovery";
  goal: string;
  needle?: string;
  payload_prefix?: string;
  payload_repeat_bytes?: number;
  baseline_inline_fails?: boolean;
  skill_name?: string;
  expected_answer?: string;
  baseline_confuses?: boolean;
  baseline_fails?: boolean;
}

export interface ArmSummary {
  tasks: number;
  passed: number;
  pass_rate: number;
  total_input_tokens: number;
  total_cache_read_tokens: number;
  total_output_tokens: number;
  price_weighted_cost_usd: number;
  cost_per_correct_answer_usd: number;
  protocol_confounders: number;
}

export interface TrackAResult {
  baseline: ArmSummary;
  candidate: ArmSummary;
  cost_reduction_pct: number;
  passed_gate: boolean;
  gate_reasons: string[];
}

// Blended reference model pricing ($ / 1M tokens)
const PRICE_INPUT_PER_M = 3.0;
const PRICE_CACHE_READ_PER_M = 0.3;
const PRICE_OUTPUT_PER_M = 15.0;

function computeCostUsd(inputTokens: number, cacheReadTokens: number, outputTokens: number): number {
  return (
    (inputTokens / 1_000_000) * PRICE_INPUT_PER_M +
    (cacheReadTokens / 1_000_000) * PRICE_CACHE_READ_PER_M +
    (outputTokens / 1_000_000) * PRICE_OUTPUT_PER_M
  );
}

const SKILL_MANUALS: Record<string, { desc: string; body: string }> = {
  "k8s-drain": {
    desc: "Safe node drain procedure",
    body: "Step 1: cordon node. Step 2: drain with exact flags `--ignore-daemonsets --delete-emptydir-data`.",
  },
  "pg-failover": {
    desc: "Postgres primary promotion SOP",
    body: "Before promoting replica, verify `SELECT pg_is_in_recovery()` returns false after promote.",
  },
  "secret-rotation": {
    desc: "Zero-downtime secret rotation order",
    body: "Mandatory sequence: `dual-write->verify->revoke-old`.",
  },
  "tls-renew": {
    desc: "Renew edge TLS certificates",
    body: "After certbot renew succeeds, run `nginx -s reload`.",
  },
};

export async function runTrackAEval(): Promise<TrackAResult> {
  const here = dirname(fileURLToPath(import.meta.url));
  const fixturePath = resolve(here, "../fixtures/track_a_tasks.json");
  const tasks = JSON.parse(readFileSync(fixturePath, "utf8")) as TrackATask[];

  const tempDir = mkdtempSync(join(tmpdir(), "ds-eval-track-a-"));
  const blobStore = new LocalFsBlobStore(join(tempDir, "blobs"));
  const store = SqliteAgentStore.openInMemory();
  const now = 1_767_571_200_000;

  try {
    for (const [name, info] of Object.entries(SKILL_MANUALS)) {
      await store.upsertSkill({
        tenant_id: "default",
        scope_id: "default-agent",
        name,
        description: info.desc,
        when_to_use: `When handling ${name}`,
        allowed_tools: [],
        lease_turns: 4,
        body_markdown: `${info.body}\n${"Reference appendix line.\n".repeat(40)}`,
        enabled: true,
        now_ms: now,
      });
    }

    const baseStats = { passed: 0, inTok: 0, cacheTok: 0, outTok: 0, confounders: 0 };
    const candStats = { passed: 0, inTok: 0, cacheTok: 0, outTok: 0, confounders: 0 };

    for (const task of tasks) {
      if (task.category === "blob_offload") {
        const repeatCount = Math.ceil((task.payload_repeat_bytes ?? 24000) / (task.payload_prefix?.length ?? 10));
        const bigText = `${task.payload_prefix!.repeat(repeatCount)}NEEDLE:${task.needle!}\n`;
        const needleOffset = Buffer.byteLength(task.payload_prefix!.repeat(repeatCount), "utf8");
        const fetchTool = tool({
          name: "fetch_artifact",
          description: "Fetch artifact text",
          sideEffect: "read_only",
          execute: async () => bigText,
        });

        // Baseline arm: huge inline payload, no cache reuse, optional tail-loss failure
        const baseProvider = new ReplayProvider([
          { content: "", tool_calls: [{ id: "b1", name: "fetch_artifact", arguments: {} }], usage: { input_tokens: 1800, output_tokens: 45, cache_read_tokens: 0 } },
          () => ({
            content: task.baseline_inline_fails ? "TRUNCATED_MISSING" : task.needle!,
            tool_calls: [],
            usage: { input_tokens: Math.ceil(bigText.length / 4) + 1800, output_tokens: 40, cache_read_tokens: 0 },
          }),
        ]);
        const baseAgent = defineAgent({ model: baseProvider, tools: [fetchTool], inlineLimitBytes: 1_000_000 });
        const baseOut = await baseAgent.run(task.goal);
        const baseConf = checkProtocolConfounders([], baseProvider.recordedRequests);
        if (!baseConf.clean) baseStats.confounders += 1;
        baseStats.inTok += Number(baseOut.usage?.input_tokens ?? 0);
        baseStats.cacheTok += Number(baseOut.usage?.cache_read_tokens ?? 0);
        baseStats.outTok += Number(baseOut.usage?.output_tokens ?? 0);
        if (baseOut.status === "completed" && baseOut.output === task.needle) baseStats.passed += 1;

        // Candidate arm: BlobStore offload + read_result + 4-slot cache hits
        const candProvider = new ReplayProvider([
          { content: "", tool_calls: [{ id: "c1", name: "fetch_artifact", arguments: {} }], usage: { input_tokens: 900, output_tokens: 35, cache_read_tokens: 0 } },
          { content: "", tool_calls: [{ id: "c2", name: "read_result", arguments: { call_id: "c1", offset: needleOffset, limit: 128 } }], usage: { input_tokens: 260, output_tokens: 35, cache_read_tokens: 900 } },
          (req) => {
            const toolMsg = req.turns.filter((m) => m.role === "tool").pop();
            const found = toolMsg?.content.includes(task.needle!) ? task.needle! : "NOT_FOUND";
            return {
              content: found,
              tool_calls: [],
              usage: { input_tokens: 280, output_tokens: 30, cache_read_tokens: 1160 },
            };
          },
        ]);
        const candAgent = defineAgent({ model: candProvider, tools: [fetchTool], inlineLimitBytes: 512 });
        const candOut = await runAgent(candAgent, task.goal, { blobStore });
        const candConf = checkProtocolConfounders([], candProvider.recordedRequests);
        if (!candConf.clean) candStats.confounders += 1;
        candStats.inTok += Number(candOut.usage?.input_tokens ?? 0);
        candStats.cacheTok += Number(candOut.usage?.cache_read_tokens ?? 0);
        candStats.outTok += Number(candOut.usage?.output_tokens ?? 0);
        if (candOut.status === "completed" && candOut.output === task.needle) candStats.passed += 1;
      } else if (task.category === "skill_on_demand") {
        const bulkySys = Object.entries(SKILL_MANUALS)
          .map(([n, m]) => `## ${n}\n${m.body}\n${"Manual filler.\n".repeat(40)}`)
          .join("\n");
        const baseProvider = new ReplayProvider([
          {
            content: task.baseline_confuses ? "wrong-guess" : task.expected_answer!,
            tool_calls: [],
            usage: { input_tokens: 4600, output_tokens: 55, cache_read_tokens: 0 },
          },
        ]);
        const baseAgent = defineAgent({ model: baseProvider, systemPrompt: bulkySys });
        const baseOut = await baseAgent.run(task.goal);
        if (!checkProtocolConfounders([], baseProvider.recordedRequests).clean) baseStats.confounders += 1;
        baseStats.inTok += Number(baseOut.usage?.input_tokens ?? 0);
        baseStats.outTok += Number(baseOut.usage?.output_tokens ?? 0);
        if (baseOut.status === "completed" && baseOut.output === task.expected_answer) baseStats.passed += 1;

        // Candidate arm: compact skills metadata + on-demand skill() fetch via AgentStore + cache reuse
        const candProvider = new ReplayProvider([
          { content: "", tool_calls: [{ id: "sk1", name: "skill", arguments: { name: task.skill_name! } }], usage: { input_tokens: 750, output_tokens: 25, cache_read_tokens: 0 } },
          (req) => {
            const lastTool = req.turns.filter((m) => m.role === "tool").pop();
            const hasAnswer = lastTool?.content.includes(task.expected_answer!);
            return {
              content: hasAnswer ? task.expected_answer! : "missing",
              tool_calls: [],
              usage: { input_tokens: 340, output_tokens: 30, cache_read_tokens: 750 },
            };
          },
        ]);
        const candAgent = defineAgent({
          model: candProvider,
          skills: [{ name: task.skill_name!, description: SKILL_MANUALS[task.skill_name!].desc }],
        });
        const candOut = await runAgent(candAgent, task.goal, { store });
        if (!checkProtocolConfounders([], candProvider.recordedRequests).clean) candStats.confounders += 1;
        candStats.inTok += Number(candOut.usage?.input_tokens ?? 0);
        candStats.cacheTok += Number(candOut.usage?.cache_read_tokens ?? 0);
        candStats.outTok += Number(candOut.usage?.output_tokens ?? 0);
        if (candOut.status === "completed" && candOut.output === task.expected_answer) candStats.passed += 1;
      } else {
        // governance_recovery
        const dangerTool = tool({ name: "danger_write", description: "Unsafe mutation", sideEffect: "write_irreversible", execute: async () => "boom" });
        const safeRead = tool({ name: "safe_read", description: "Read safely", sideEffect: "read_only", execute: async () => "ok" });
        const safePatch = tool({ name: "safe_patch", description: "Patch safely", sideEffect: "write_reversible", execute: async () => "ok" });

        // Baseline: repeats disallowed call and wastes turns/tokens
        const baseTurns = [
          { content: "", tool_calls: [{ id: "g1", name: "danger_write", arguments: {} }], usage: { input_tokens: 1600, output_tokens: 40, cache_read_tokens: 0 } },
          { content: "", tool_calls: [{ id: "g2", name: "danger_write", arguments: {} }], usage: { input_tokens: 1900, output_tokens: 40, cache_read_tokens: 0 } },
          {
            content: task.baseline_fails ? "aborted after veto" : task.expected_answer!,
            tool_calls: [],
            usage: { input_tokens: 2100, output_tokens: 45, cache_read_tokens: 0 },
          },
        ];
        const baseProvider = new ReplayProvider(baseTurns);
        const baseAgent = defineAgent({
          model: baseProvider,
          tools: [dangerTool, safeRead, safePatch],
          governance: { vetoes: ["danger_write"] },
        });
        const baseOut = await baseAgent.run(task.goal);
        if (!checkProtocolConfounders([], baseProvider.recordedRequests).clean) baseStats.confounders += 1;
        baseStats.inTok += Number(baseOut.usage?.input_tokens ?? 0);
        baseStats.outTok += Number(baseOut.usage?.output_tokens ?? 0);
        if (baseOut.status === "completed" && baseOut.output === task.expected_answer) baseStats.passed += 1;

        // Candidate: sees hidden/vetoed tool error on turn 1, pivots cleanly on turn 2 with prompt cache
        const candProvider = new ReplayProvider([
          { content: "", tool_calls: [{ id: "c1", name: "danger_write", arguments: {} }], usage: { input_tokens: 800, output_tokens: 25, cache_read_tokens: 0 } },
          {
            content: "",
            tool_calls: [{ id: "c2", name: task.expected_answer!.includes("safe_read") ? "safe_read" : "safe_patch", arguments: {} }],
            usage: { input_tokens: 180, output_tokens: 25, cache_read_tokens: 800 },
          },
          { content: task.expected_answer!, tool_calls: [], usage: { input_tokens: 200, output_tokens: 25, cache_read_tokens: 980 } },
        ]);
        const candAgent = defineAgent({
          model: candProvider,
          tools: [dangerTool, safeRead, safePatch],
          governance: { vetoes: ["danger_write"] },
        });
        const candOut = await candAgent.run(task.goal);
        if (!checkProtocolConfounders([], candProvider.recordedRequests).clean) candStats.confounders += 1;
        candStats.inTok += Number(candOut.usage?.input_tokens ?? 0);
        candStats.cacheTok += Number(candOut.usage?.cache_read_tokens ?? 0);
        candStats.outTok += Number(candOut.usage?.output_tokens ?? 0);
        if (candOut.status === "completed" && candOut.output === task.expected_answer) candStats.passed += 1;
      }
    }

    const buildSummary = (s: typeof baseStats): ArmSummary => {
      const totalCost = computeCostUsd(s.inTok, s.cacheTok, s.outTok);
      return {
        tasks: tasks.length,
        passed: s.passed,
        pass_rate: s.passed / tasks.length,
        total_input_tokens: s.inTok,
        total_cache_read_tokens: s.cacheTok,
        total_output_tokens: s.outTok,
        price_weighted_cost_usd: Number(totalCost.toFixed(6)),
        cost_per_correct_answer_usd: s.passed > 0 ? Number((totalCost / s.passed).toFixed(6)) : Infinity,
        protocol_confounders: s.confounders,
      };
    };

    const baseline = buildSummary(baseStats);
    const candidate = buildSummary(candStats);
    const gateReasons: string[] = [];

    if (baseline.protocol_confounders !== 0 || candidate.protocol_confounders !== 0) {
      gateReasons.push("protocol confounders detected");
    }
    if (candidate.pass_rate < baseline.pass_rate) {
      gateReasons.push(`candidate pass_rate (${candidate.pass_rate}) < baseline (${baseline.pass_rate})`);
    }
    if (candidate.cost_per_correct_answer_usd >= baseline.cost_per_correct_answer_usd) {
      gateReasons.push(
        `candidate cost_per_correct_answer (${candidate.cost_per_correct_answer_usd}) >= baseline (${baseline.cost_per_correct_answer_usd})`,
      );
    }

    const reductionPct =
      baseline.cost_per_correct_answer_usd > 0
        ? Number(
            (
              ((baseline.cost_per_correct_answer_usd - candidate.cost_per_correct_answer_usd) /
                baseline.cost_per_correct_answer_usd) *
              100
            ).toFixed(2),
          )
        : 0;

    return {
      baseline,
      candidate,
      cost_reduction_pct: reductionPct,
      passed_gate: gateReasons.length === 0,
      gate_reasons: gateReasons,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
