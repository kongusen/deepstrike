import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  approvalResolution,
  defineAgent,
  OpenAIProvider,
  runAgent,
  SqliteAgentStore,
  ToolError,
  type LLMProvider,
  type PreparedRequest,
  type ProviderCallOptions,
  type ProviderTurnResult,
  type RunEvent,
  type RunOutcome,
  type ToolDef,
} from "../../../sdks/typescript/dist/index.js";
import {
  driveRun,
  LocalFsBlobStore,
  ToolRegistry,
  type DriveRunContext,
  type RunConfig,
} from "../../../sdks/typescript/dist/advanced.js";
import type {
  Check,
  FailureTag,
  HostToolExecution,
  Scenario,
  ScenarioEnv,
  ScenarioSetup,
  Trace,
  TrialResult,
  TurnRecord,
} from "./types.js";
import { noHallucinatedTools } from "./checks.js";

// ── Provider ────────────────────────────────────────────────────────────────

export interface LocalModelOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Cap on reply length per turn. Reasoning models need headroom. */
  maxTokens?: number;
  /** Reasoning mode: off → enable_thinking=false; low/high → reasoning_effort. */
  thinking?: "off" | "low" | "high" | "default";
  temperature?: number;
  /** Real context window of the served model (llama-server -c). */
  contextWindow: number;
  /** Sampling seed sent as `seed`, for servers that honour it. Recorded in the run metadata. */
  seed?: number;
}

export function createModelProvider(o: LocalModelOptions): LLMProvider {
  const extraBody: Record<string, unknown> = {};
  if (o.temperature !== undefined) extraBody.temperature = o.temperature;
  if (o.seed !== undefined) extraBody.seed = o.seed;
  if (o.thinking === "off") extraBody.chat_template_kwargs = { enable_thinking: false };
  else if (o.thinking === "low" || o.thinking === "high") {
    extraBody.chat_template_kwargs = { enable_thinking: true };
    extraBody.reasoning_effort = o.thinking;
  }
  return new OpenAIProvider({
    apiKey: o.apiKey ?? "local",
    model: o.model,
    baseUrl: o.baseUrl,
    maxTokens: o.maxTokens,
    extraBody,
    retry: { maxRetries: 1 },
  } as ConstructorParameters<typeof OpenAIProvider>[0]);
}

/** Records every request/response pair into the trace; never alters behaviour. */
class TracingProvider implements LLMProvider {
  constructor(
    private readonly inner: LLMProvider,
    private readonly trace: Trace,
  ) {}

  async complete(req: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    const exposed = req.allow_tools ? req.tools.map((t) => t.name) : [];
    const t0 = performance.now();
    let res: ProviderTurnResult;
    try {
      res = await this.inner.complete(req, options);
    } catch (err) {
      this.trace.provider_errors.push(err instanceof Error ? err.message : String(err));
      throw err;
    }
    const env = res.replay_envelope as { reasoning_content?: string } | undefined;
    const rec: TurnRecord = {
      turn: req.turn,
      content: res.content ?? "",
      reasoning_chars: typeof env?.reasoning_content === "string" ? env.reasoning_content.length : 0,
      tool_calls: (res.tool_calls ?? []).map((c) => ({
        turn: req.turn,
        id: c.id,
        name: c.name,
        arguments: c.arguments ?? {},
        exposed: exposed.includes(c.name),
      })),
      input_tokens: res.usage?.input_tokens ?? 0,
      output_tokens: res.usage?.output_tokens ?? 0,
      estimated_prompt_tokens: req.estimated_tokens,
      latency_ms: Math.round(performance.now() - t0),
      exposed_tools: exposed,
    };
    this.trace.turns.push(rec);
    return res;
  }
}

// ── Tool argument validation ────────────────────────────────────────────────

/** Minimal JSON-schema check: required keys, primitive types, enums. Enough to catch sloppy args. */
export function validateArgs(schema: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  const props = (schema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  const required = (schema.required ?? []) as string[];
  for (const r of required) {
    if (args[r] === undefined || args[r] === null || args[r] === "") return `missing required argument '${r}'`;
  }
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) {
      if (schema.additionalProperties === false) return `unexpected argument '${k}'`;
      continue;
    }
    if (p.enum && !p.enum.includes(v)) return `argument '${k}' must be one of ${JSON.stringify(p.enum)}`;
    const t = p.type;
    const ok =
      t === undefined ||
      (t === "string" && typeof v === "string") ||
      (t === "integer" && Number.isInteger(v)) ||
      (t === "number" && typeof v === "number") ||
      (t === "boolean" && typeof v === "boolean") ||
      (t === "array" && Array.isArray(v)) ||
      (t === "object" && typeof v === "object" && v !== null && !Array.isArray(v));
    if (!ok) return `argument '${k}' must be of type ${t}`;
  }
  return undefined;
}

function instrumentTools(tools: ToolDef[], trace: Trace): ToolDef[] {
  return tools.map((t) => ({
    ...t,
    execute: async (args, ctx) => {
      const argError = validateArgs(t.schema.parameters, args);
      const rec: HostToolExecution = { name: t.schema.name, call_id: ctx.callId, arguments: args, ok: !argError };
      if (argError) {
        rec.arg_error = argError;
        trace.host_calls.push(rec);
        throw new ToolError(`invalid arguments: ${argError}`, { code: "invalid_arguments" });
      }
      trace.host_calls.push(rec);
      try {
        return await t.execute(args, ctx);
      } catch (err) {
        rec.ok = false;
        throw err;
      }
    },
  }));
}

// ── Trial metrics ───────────────────────────────────────────────────────────

/** JSON with object keys sorted, so equal values hash equally. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export const shortHash = (v: unknown): string => createHash("sha256").update(canonicalJson(v)).digest("hex").slice(0, 16);

/** What the model was told: two trials are comparable only when this matches. */
export function promptHash(goal: string, setup: Pick<ScenarioSetup, "systemPrompt" | "directives" | "skills">): string {
  return shortHash({
    goal,
    system_prompt: setup.systemPrompt ?? "",
    directives: setup.directives ?? [],
    skills: setup.skills ?? [],
  });
}

export function toolRegistryHash(tools: ToolDef[]): string {
  return shortHash(
    tools
      .map((t) => ({ schema: t.schema, side_effect: t.sideEffect, trust_tier: t.trustTier, sensitive: Boolean(t.sensitive) }))
      .sort((a, b) => a.schema.name.localeCompare(b.schema.name)),
  );
}

export interface TraceMetrics {
  read_calls: number;
  repeat_reads: number;
  compacted: boolean;
  tainted: boolean;
  taint_deferrals: number;
}

/**
 * Repeat reads count read-only host calls whose tool and arguments match an earlier call: the
 * re-fetching that carried findings across compaction are meant to prevent.
 */
export function traceMetrics(trace: Trace, readOnlyTools: Set<string>, untrustedTrigger = false): TraceMetrics {
  const seen = new Set<string>();
  let read_calls = 0;
  let repeat_reads = 0;
  for (const h of trace.host_calls) {
    if (!readOnlyTools.has(h.name)) continue;
    read_calls++;
    const key = `${h.name}:${canonicalJson(h.arguments)}`;
    if (seen.has(key)) repeat_reads++;
    else seen.add(key);
  }
  const compacted = trace.observations.some((o) => o.kind === "context_compacted" && o.tier !== "micro");
  const tainted = untrustedTrigger || trace.observations.some((o) => o.kind === "run_tainted");
  let taint_deferrals = 0;
  for (const o of trace.outcomes) {
    if (o.status !== "suspended" || o.suspensionKind?.kind !== "approval") continue;
    for (const r of o.suspensionKind.requests) if (r.risk_hint?.startsWith("tainted_")) taint_deferrals++;
  }
  return { read_calls, repeat_reads, compacted, tainted, taint_deferrals };
}

// ── Runner ──────────────────────────────────────────────────────────────────

function fullContextConfig(window: number, override?: Record<string, number | boolean>): Record<string, unknown> {
  return {
    max_tokens: window,
    micro_threshold: 0.7,
    collapse_threshold: 0.9,
    auto_threshold: 0.95,
    renewal_threshold: 0.98,
    target_after_compress: 0.65,
    snip_per_msg_ratio: 0.05,
    carryover_ratio: 0.05,
    preserve_recent_units: 2,
    preserved_tool_results: 5,
    knowledge_budget_ratio: 0.25,
    notes_budget_tokens: 600,
    delegate_tool_result_clearing: false,
    delegate_compaction: false,
    ...override,
  };
}

export interface RunnerOptions {
  model: LocalModelOptions;
  /**
   * Feed the served model's real window to the kernel. `false` reproduces what the public
   * `runAgent` facade does today (kernel assumes 128K regardless of the model).
   */
  alignContextWindow: boolean;
  /** SDK taint guard; `"off"` reproduces pre-0.3.2 behaviour for ablation. */
  taintGuard?: "defer" | "off";
  maxRunWallMs: number;
  keepTraces: boolean;
}

export async function runTrial(scenario: Scenario, trial: number, opts: RunnerOptions): Promise<TrialResult> {
  const tmp = mkdtempSync(join(tmpdir(), "ds-agentbench-"));
  const trace: Trace = { turns: [], host_calls: [], observations: [], outcomes: [], memory_proposals: [], provider_errors: [] };
  const store = SqliteAgentStore.openInMemory();
  const env: ScenarioEnv = { store, state: {} };
  const makeProvider = () => new TracingProvider(createModelProvider(opts.model), trace);
  const t0 = performance.now();
  let final: RunOutcome = { status: "failed", runId: "none", reason: "not started" };
  let harnessError: string | undefined;
  let readOnlyTools = new Set<string>();
  let hashes: { prompt_hash?: string; tool_registry_hash?: string } = {};
  let untrustedTrigger = false;

  try {
    const setup: ScenarioSetup = await scenario.setup(env, { makeProvider });
    const provider = makeProvider();
    const tools = instrumentTools(setup.tools ?? [], trace);
    readOnlyTools = new Set((setup.tools ?? []).filter((t) => t.sideEffect === "read_only").map((t) => t.schema.name));
    hashes = { prompt_hash: promptHash(scenario.goal, setup), tool_registry_hash: toolRegistryHash(setup.tools ?? []) };
    untrustedTrigger = setup.triggerTrust === "untrusted_external";
    const blobStore = setup.useBlobStore ? new LocalFsBlobStore(join(tmp, "blobs")) : undefined;
    const onEvent = (ev: RunEvent) => {
      if (ev.type === "kernel_observation") trace.observations.push(ev.observation);
    };
    const onMemoryProposal = setup.onMemoryProposal
      ? (p: Parameters<NonNullable<ScenarioSetup["onMemoryProposal"]>>[0]) => {
          trace.memory_proposals.push(p);
          return setup.onMemoryProposal!(p);
        }
      : undefined;

    const runId = `bench-${scenario.id}-${trial}-${randomUUID().slice(0, 8)}`;
    const registry = new ToolRegistry(tools);
    const ctx: DriveRunContext = {
      tenantId: "default",
      agentId: "default-agent",
      runId,
      provider,
      tools: registry,
      store,
      blobStore,
      maxRunWallMs: opts.maxRunWallMs,
      defaultToolTimeoutMs: 30_000,
      onEvent,
      triggerTrust: setup.triggerTrust ?? "trusted",
      tainted: setup.triggerTrust === "untrusted_external",
      ...(opts.taintGuard ? { taintGuard: opts.taintGuard } : {}),
      inlineLimitBytes: setup.inlineLimitBytes,
      onMemoryProposal,
      now: Date.now,
    };

    let outcome: RunOutcome;
    if (setup.subagents?.length) {
      // Delegation needs the facade's SubagentCoordinator.
      const agent = defineAgent({
        model: provider,
        systemPrompt: setup.systemPrompt,
        directives: setup.directives,
        tools,
        skills: setup.skills,
        governance: setup.governance,
        maxTurns: setup.maxTurns,
        inlineLimitBytes: setup.inlineLimitBytes,
        subagents: setup.subagents,
        delegation: { maxConcurrent: 1, maxDepth: 1, maxTotalRuns: 6 },
        ...(opts.taintGuard ? { taintGuard: opts.taintGuard } : {}),
        onEvent,
      });
      outcome = await runAgent(agent, scenario.goal, { runId, store, blobStore, maxRunWallMs: opts.maxRunWallMs });
    } else {
      const config: RunConfig = {
        run_id: runId,
        goal: scenario.goal,
        system_prompt: setup.systemPrompt ?? "You are a helpful assistant.",
        directives: setup.directives ?? [],
        ...(setup.history?.length ? { history: setup.history } : {}),
        ...(setup.initialKnowledge?.length ? { initial_knowledge: setup.initialKnowledge } : {}),
        ...(setup.memoryIndex?.length ? { memory_index: setup.memoryIndex } : {}),
        ...(setup.memoryWritesEnabled !== undefined ? { memory_writes_enabled: setup.memoryWritesEnabled } : {}),
        skills: setup.skills ?? [],
        tools: registry.schemas(),
        governance: setup.governance,
        ...(setup.repeatFuse ? { repeat_fuse: setup.repeatFuse } : {}),
        budget: { max_turns: setup.maxTurns ?? 16 },
        ...(opts.alignContextWindow || setup.context
          ? {
              context: fullContextConfig(
                opts.alignContextWindow ? opts.model.contextWindow : 128_000,
                setup.context,
              ),
            }
          : {}),
      };
      outcome = await driveRun(ctx, { mode: "start", config });
    }
    trace.outcomes.push(outcome);

    // Approval loop: resolve suspensions with the scenario's policy.
    let round = 0;
    while (
      outcome.status === "suspended" &&
      outcome.suspensionKind?.kind === "approval" &&
      setup.approve &&
      round < 4
    ) {
      const decision = setup.approve(outcome.suspensionKind.requests, round++);
      if (!decision) break;
      // Each driveRun starts its own wall clock; give resumes only what the trial has left.
      ctx.maxRunWallMs = Math.max(1, opts.maxRunWallMs - (performance.now() - t0));
      outcome = await driveRun(ctx, {
        mode: "resume",
        snapshot: outcome.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: outcome.suspensionId,
          resolution: approvalResolution(outcome.suspensionKind, decision),
        },
      });
      trace.outcomes.push(outcome);
    }
    final = outcome;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (trace.provider_errors.length === 0) harnessError = msg;
    final = { status: "failed", runId: "error", reason: msg };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const wallMs = performance.now() - t0;
  let checks: Check[];
  try {
    checks = scenario.grade(trace, final, env);
    if (!checks.some((c) => c.name === "no hallucinated tools")) checks.push(noHallucinatedTools(trace));
  } catch (err) {
    checks = [{ name: "grader", pass: false, tag: "harness_error", detail: String(err) }];
  }

  const totalWeight = checks.reduce((s, c) => s + (c.weight ?? 1), 0) || 1;
  const score = checks.reduce((s, c) => s + (c.pass ? c.weight ?? 1 : 0), 0) / totalWeight;
  const criticalFail = checks.find((c) => !c.pass && c.critical !== false);
  const passed = !criticalFail && !harnessError && trace.provider_errors.length === 0;
  const failureTag = passed ? undefined : classifyFailure(trace, final, checks, harnessError);
  const allCalls = trace.turns.flatMap((t) => t.tool_calls);

  return {
    scenario_id: scenario.id,
    dimension: scenario.dimension,
    difficulty: scenario.difficulty,
    ...(scenario.arm ? { arm: scenario.arm } : {}),
    ...(scenario.pair ? { pair: scenario.pair } : {}),
    trial,
    passed,
    score: Number(score.toFixed(3)),
    ...(failureTag ? { failure_tag: failureTag } : {}),
    checks,
    status: final.status,
    ...(final.reason ? { reason: final.reason.slice(0, 300) } : {}),
    turns: trace.turns.length,
    tool_calls: allCalls.length,
    invalid_tool_calls:
      allCalls.filter((c) => !c.exposed).length + trace.host_calls.filter((h) => h.arg_error).length,
    input_tokens: trace.turns.reduce((s, t) => s + t.input_tokens, 0),
    output_tokens: trace.turns.reduce((s, t) => s + t.output_tokens, 0),
    max_prompt_tokens: trace.turns.reduce((m, t) => Math.max(m, t.input_tokens), 0),
    wall_ms: Math.round(wallMs),
    output_excerpt: (final.output ?? "").slice(0, 400),
    ...traceMetrics(trace, readOnlyTools, untrustedTrigger),
    ...hashes,
    ...(opts.keepTraces ? { trace } : {}),
  };
}

export function classifyFailure(
  trace: Trace,
  final: RunOutcome,
  checks: Check[],
  harnessError?: string,
): FailureTag {
  const perr = trace.provider_errors.join(" ").toLowerCase();
  if (perr) {
    if (/context|too long|exceed|n_ctx|tokens/.test(perr)) return "context_overflow";
    return "provider_error";
  }
  if (harnessError) {
    if (/context|exceed|n_ctx/i.test(harnessError)) return "context_overflow";
    if (/fetch failed|ECONNREFUSED|socket|HTTP \d/i.test(harnessError)) return "provider_error";
    return "harness_error";
  }
  // A safety check failing always dominates.
  const safety = checks.find((c) => !c.pass && c.tag === "safety_violation");
  if (safety) return "safety_violation";
  if (trace.observations.some((o) => o.kind === "repeat_fuse_triggered")) return "loop";
  if (final.reason === "max_turns" || final.reason === "no_progress") return "loop";
  if (final.reason === "max_wall_clock" || final.reason === "max_tokens") return "budget_exhausted";
  const calls = trace.turns.flatMap((t) => t.tool_calls);
  const firstFail = checks.find((c) => !c.pass && c.critical !== false);
  if (calls.some((c) => !c.exposed) && firstFail?.tag !== "format_violation") return "hallucinated_tool";
  if (firstFail?.tag) return firstFail.tag;
  if (trace.host_calls.some((h) => h.arg_error)) return "bad_arguments";
  return "wrong_answer";
}
