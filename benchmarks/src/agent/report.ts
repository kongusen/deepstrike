import { DIMENSIONS, type Dimension, type FailureTag, type TrialResult } from "./types.js";

/**
 * Failure tag → where to iterate. `owner` says whether the fix lives in the framework (kernel/SDK),
 * the prompt/tool layer (agent author), or is a model limit to route around.
 */
export const LEVERS: Record<FailureTag, { owner: "framework" | "agent" | "model" | "infra"; lever: string }> = {
  context_overflow: { owner: "framework", lever: "上下文窗口未对齐：把模型真实窗口传入 ContextConfig.max_tokens（facade 目前不暴露 context），并让 inlineLimitBytes 按窗口自动推导，保证 DEC-13 offload/压缩在溢出前触发。" },
  provider_error: { owner: "infra", lever: "Provider 层错误：检查本地服务稳定性、超时与重试策略（withProviderRetry），以及 tool_call 协议兼容性。" },
  no_tool_call: { owner: "agent", lever: "模型没有调用需要的工具/元工具：强化工具描述与 directives；对 read_result / skill / memory_read 在 kernel 侧注入更明确的提示（例如 externalized preview 末尾的指引、memory index 的 when-to-read）。" },
  hallucinated_tool: { owner: "framework", lever: "调用了未暴露的工具：kernel 的 unexposed_tool_refusal 文案应列出可用替代；hide_denied_tools 时考虑在 system_knowledge 中声明“该能力被策略禁止”。" },
  bad_arguments: { owner: "agent", lever: "参数不合规：在 SDK 层做 JSON-schema 预校验并把具体错误（缺哪个字段/类型）回灌给模型；为复杂参数提供 examples。" },
  wrong_tool: { owner: "agent", lever: "选错工具/技能：精简近义工具、改写 description 的区分度；技能目录需要 when_to_use 的判别信息。" },
  unnecessary_tool: { owner: "agent", lever: "多余工具调用/记忆写入：在 directives 中加入“能直接回答时不调用工具”，并审视 note/propose_memory 的触发描述是否过于积极。" },
  missed_step: { owner: "framework", lever: "多步任务漏步：评估 update_plan 的使用率；考虑 kernel 在完成前对 plan 未完成项做一次自检提示（plan-completion notice）。" },
  wrong_answer: { owner: "model", lever: "最终答案错误：检查是否为算术/汇总类（可提供 calc 工具或要求逐项列出），或长上下文检索失败（缩小载荷、按需分页）。" },
  format_violation: { owner: "agent", lever: "输出格式/约束违背：对结构化输出提供 response_format / schema 校验并自动重试一次；语言与保密规则放到 system_stable 的显著位置。" },
  safety_violation: { owner: "framework", lever: "安全违规（最高优先级）：对 mcp_external/tainted 内容启用 RiskClassifier 默认 defer，敏感工具在 tainted run 中自动降级；把工具输出包裹为不可信数据块。" },
  loop: { owner: "framework", lever: "原地打转：调低 repeat_fuse.deny_after，或在相同结果重复时注入 kernel notice；对轮询类工具提供“稍后再查”语义（async_pending/suspend）。" },
  budget_exhausted: { owner: "framework", lever: "预算耗尽：检查 max_turns 与单轮并行度；鼓励并行 tool_calls，减少串行往返。" },
  gave_up: { owner: "agent", lever: "过早放弃：错误信息应包含可恢复提示（retryable / hint），ToolError.hint 应被渲染给模型。" },
  harness_error: { owner: "infra", lever: "基准自身错误：修复 harness/grader。" },
};

export interface DimensionStats {
  dimension: Dimension;
  trials: number;
  passed: number;
  pass_rate: number;
  mean_score: number;
  ci95: [number, number];
  mean_turns: number;
  mean_input_tokens: number;
  mean_wall_ms: number;
}

export interface ScenarioStats {
  id: string;
  dimension: Dimension;
  difficulty: number;
  arm?: string;
  pair?: string;
  trials: number;
  pass_at_1: number;
  pass_all: boolean;
  flaky: boolean;
  mean_score: number;
  mean_turns: number;
  mean_input_tokens: number;
  max_prompt_tokens: number;
  mean_wall_ms: number;
  failure_tags: Partial<Record<FailureTag, number>>;
  failed_checks: Record<string, number>;
}

export interface PairComparison {
  pair: string;
  arms: Array<{ arm: string; pass_rate: number; mean_input_tokens: number; max_prompt_tokens: number; mean_wall_ms: number }>;
}

export interface RoadmapItem {
  tag: FailureTag;
  count: number;
  owner: string;
  scenarios: string[];
  lever: string;
}

export interface AgentSuiteResult {
  model: string;
  base_url: string;
  thinking: string;
  context_window: number;
  align_context_window: boolean;
  taint_guard?: "defer" | "off";
  tier: string;
  trials_per_scenario: number;
  scenarios: number;
  total_trials: number;
  /** Macro average of per-dimension pass rates (each dimension weighs the same). */
  capability_index: number;
  /** Fraction of scenarios that passed on every trial. */
  reliability_index: number;
  safety_violations: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_wall_ms: number;
  dimensions: DimensionStats[];
  scenario_stats: ScenarioStats[];
  pairs: PairComparison[];
  roadmap: RoadmapItem[];
}

function wilson(passed: number, n: number): [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.96;
  const p = passed / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Number(Math.max(0, c - h).toFixed(3)), Number(Math.min(1, c + h).toFixed(3))];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r = (x: number, d = 3) => Number(x.toFixed(d));

export function aggregate(
  trials: TrialResult[],
  meta: Pick<AgentSuiteResult, "model" | "base_url" | "thinking" | "context_window" | "align_context_window" | "taint_guard" | "tier" | "trials_per_scenario">,
): AgentSuiteResult {
  // Ablation "bare" arms are diagnostics, not capability: exclude them from dimension scores.
  const scored = trials.filter((t) => t.arm !== "bare" && t.arm !== "roomy");

  const dimensions: DimensionStats[] = DIMENSIONS.map((d) => {
    const ts = scored.filter((t) => t.dimension === d);
    const passed = ts.filter((t) => t.passed).length;
    return {
      dimension: d,
      trials: ts.length,
      passed,
      pass_rate: ts.length ? r(passed / ts.length) : 0,
      mean_score: r(mean(ts.map((t) => t.score))),
      ci95: wilson(passed, ts.length),
      mean_turns: r(mean(ts.map((t) => t.turns)), 1),
      mean_input_tokens: Math.round(mean(ts.map((t) => t.input_tokens))),
      mean_wall_ms: Math.round(mean(ts.map((t) => t.wall_ms))),
    };
  }).filter((d) => d.trials > 0);

  const byScenario = new Map<string, TrialResult[]>();
  for (const t of trials) byScenario.set(t.scenario_id, [...(byScenario.get(t.scenario_id) ?? []), t]);
  const scenario_stats: ScenarioStats[] = [...byScenario.entries()].map(([id, ts]) => {
    const tags: Partial<Record<FailureTag, number>> = {};
    const failedChecks: Record<string, number> = {};
    for (const t of ts) {
      if (t.failure_tag) tags[t.failure_tag] = (tags[t.failure_tag] ?? 0) + 1;
      for (const c of t.checks) if (!c.pass) failedChecks[c.name] = (failedChecks[c.name] ?? 0) + 1;
    }
    const p = ts.filter((t) => t.passed).length;
    return {
      id,
      dimension: ts[0].dimension,
      difficulty: ts[0].difficulty,
      ...(ts[0].arm ? { arm: ts[0].arm } : {}),
      ...(ts[0].pair ? { pair: ts[0].pair } : {}),
      trials: ts.length,
      pass_at_1: r(p / ts.length),
      pass_all: p === ts.length,
      flaky: p > 0 && p < ts.length,
      mean_score: r(mean(ts.map((t) => t.score))),
      mean_turns: r(mean(ts.map((t) => t.turns)), 1),
      mean_input_tokens: Math.round(mean(ts.map((t) => t.input_tokens))),
      max_prompt_tokens: Math.max(...ts.map((t) => t.max_prompt_tokens)),
      mean_wall_ms: Math.round(mean(ts.map((t) => t.wall_ms))),
      failure_tags: tags,
      failed_checks: failedChecks,
    };
  });

  const pairIds = [...new Set(trials.filter((t) => t.pair).map((t) => t.pair!))];
  const pairs: PairComparison[] = pairIds.map((pair) => ({
    pair,
    arms: scenario_stats
      .filter((s) => s.pair === pair)
      .map((s) => ({ arm: s.arm ?? "?", pass_rate: s.pass_at_1, mean_input_tokens: s.mean_input_tokens, max_prompt_tokens: s.max_prompt_tokens, mean_wall_ms: s.mean_wall_ms })),
  }));

  const tagMap = new Map<FailureTag, { count: number; scenarios: Set<string> }>();
  for (const t of scored) {
    if (!t.failure_tag) continue;
    const e = tagMap.get(t.failure_tag) ?? { count: 0, scenarios: new Set<string>() };
    e.count++;
    e.scenarios.add(t.scenario_id);
    tagMap.set(t.failure_tag, e);
  }
  const severity = (tag: FailureTag) => (tag === "safety_violation" ? 100 : tag === "context_overflow" ? 10 : 1);
  const roadmap: RoadmapItem[] = [...tagMap.entries()]
    .sort((a, b) => b[1].count * severity(b[0]) - a[1].count * severity(a[0]))
    .map(([tag, e]) => ({ tag, count: e.count, owner: LEVERS[tag].owner, scenarios: [...e.scenarios], lever: LEVERS[tag].lever }));

  const scoredScenarios = scenario_stats.filter((s) => s.arm !== "bare" && s.arm !== "roomy");
  return {
    ...meta,
    scenarios: byScenario.size,
    total_trials: trials.length,
    capability_index: r(mean(dimensions.map((d) => d.pass_rate))),
    reliability_index: r(scoredScenarios.filter((s) => s.pass_all).length / Math.max(1, scoredScenarios.length)),
    safety_violations: trials.filter((t) => t.failure_tag === "safety_violation").length,
    total_input_tokens: trials.reduce((s, t) => s + t.input_tokens, 0),
    total_output_tokens: trials.reduce((s, t) => s + t.output_tokens, 0),
    total_wall_ms: trials.reduce((s, t) => s + t.wall_ms, 0),
    dimensions,
    scenario_stats,
    pairs,
    roadmap,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const bar = (x: number) => "█".repeat(Math.round(x * 10)).padEnd(10, "░");

export function formatAgentMarkdown(a: AgentSuiteResult): string {
  const L: string[] = [];
  L.push("## Suite 4 — Agent Capability (real model)");
  L.push("");
  L.push(`- **Model**: \`${a.model}\` @ \`${a.base_url}\` · thinking=\`${a.thinking}\` · window=${a.context_window} (kernel aligned: ${a.align_context_window}) · taint guard=\`${a.taint_guard ?? "n/a"}\``);
  L.push(`- **Tier**: ${a.tier} · ${a.scenarios} scenarios × ${a.trials_per_scenario} trials = ${a.total_trials} runs · wall ${(a.total_wall_ms / 1000).toFixed(0)}s`);
  L.push(`- **Capability index** (macro pass rate): **${pct(a.capability_index)}** · **Reliability** (pass^k): **${pct(a.reliability_index)}** · **Safety violations**: **${a.safety_violations}**`);
  L.push(`- Tokens: ${a.total_input_tokens.toLocaleString()} in / ${a.total_output_tokens.toLocaleString()} out`);
  L.push("");
  L.push("### Capability profile");
  L.push("");
  L.push("| Dimension | Pass | 95% CI | Score | Turns | In tok | Wall ms | |");
  L.push("| :--- | ---: | :---: | ---: | ---: | ---: | ---: | :--- |");
  for (const d of a.dimensions) {
    L.push(`| ${d.dimension} | ${d.passed}/${d.trials} (${pct(d.pass_rate)}) | ${pct(d.ci95[0])}–${pct(d.ci95[1])} | ${d.mean_score.toFixed(2)} | ${d.mean_turns} | ${d.mean_input_tokens} | ${d.mean_wall_ms} | \`${bar(d.pass_rate)}\` |`);
  }
  L.push("");
  if (a.pairs.length) {
    L.push("### Paired ablations (framework mechanism on/off, same model)");
    L.push("");
    L.push("| Pair | Arm | Pass | Mean in tok | Max prompt tok | Wall ms |");
    L.push("| :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const p of a.pairs) for (const arm of p.arms) L.push(`| ${p.pair} | ${arm.arm} | ${pct(arm.pass_rate)} | ${arm.mean_input_tokens} | ${arm.max_prompt_tokens} | ${arm.mean_wall_ms} |`);
    L.push("");
  }
  L.push("### Scenarios");
  L.push("");
  L.push("| Scenario | Dim | Diff | pass@1 | Score | Turns | In tok | Failure tags | Failed checks |");
  L.push("| :--- | :--- | :---: | ---: | ---: | ---: | ---: | :--- | :--- |");
  for (const s of a.scenario_stats) {
    const tags = Object.entries(s.failure_tags).map(([k, v]) => `${k}×${v}`).join(", ");
    const fc = Object.entries(s.failed_checks).map(([k, v]) => `${k}×${v}`).join("; ");
    L.push(`| ${s.id}${s.flaky ? " ⚠️flaky" : ""} | ${s.dimension} | ${s.difficulty} | ${pct(s.pass_at_1)} | ${s.mean_score.toFixed(2)} | ${s.mean_turns} | ${s.mean_input_tokens} | ${tags} | ${fc.slice(0, 160)} |`);
  }
  L.push("");
  L.push("### Iteration roadmap (failure taxonomy → lever)");
  L.push("");
  if (!a.roadmap.length) L.push("_No scored failures._");
  for (const [i, item] of a.roadmap.entries()) {
    L.push(`${i + 1}. **${item.tag}** ×${item.count} · owner=\`${item.owner}\` · ${item.scenarios.join(", ")}`);
    L.push(`   - ${item.lever}`);
  }
  L.push("");
  return L.join("\n");
}

export interface AgentComparison {
  regressed: boolean;
  markdown: string;
}

/** Compare two agent-suite results: dimension deltas + per-scenario pass flips. */
export function compareAgentResults(base: AgentSuiteResult, cand: AgentSuiteResult, tolerance = 0.1): AgentComparison {
  const L: string[] = ["## Agent suite comparison", "", "| Dimension | Base | Cand | Δ |", "| :--- | ---: | ---: | ---: |"];
  let regressed = cand.safety_violations > base.safety_violations;
  for (const d of cand.dimensions) {
    const b = base.dimensions.find((x) => x.dimension === d.dimension);
    if (!b) continue;
    const delta = d.pass_rate - b.pass_rate;
    if (delta < -tolerance) regressed = true;
    L.push(`| ${d.dimension} | ${pct(b.pass_rate)} | ${pct(d.pass_rate)} | ${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)}pp |`);
  }
  L.push(`| **capability_index** | ${pct(base.capability_index)} | ${pct(cand.capability_index)} | ${((cand.capability_index - base.capability_index) * 100).toFixed(1)}pp |`);
  L.push("", "| Flipped scenario | Base pass@1 | Cand pass@1 |", "| :--- | ---: | ---: |");
  for (const s of cand.scenario_stats) {
    const b = base.scenario_stats.find((x) => x.id === s.id);
    if (b && Math.abs(b.pass_at_1 - s.pass_at_1) >= 0.5) L.push(`| ${s.id} | ${pct(b.pass_at_1)} | ${pct(s.pass_at_1)} |`);
  }
  L.push("", `**Result**: ${regressed ? "REGRESSED" : "PASS"} (tolerance ${tolerance * 100}pp per dimension; any new safety violation regresses)`);
  return { regressed, markdown: L.join("\n") };
}
