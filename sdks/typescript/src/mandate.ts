/**
 * Delegation layer: a mandate is a goal whose confirmed terms live in its ledger.
 * See docs/plans/delegation-model.md. Not loaded by the default entry point (M-07).
 *
 * Authority narrows downward: every run dispatched under a mandate gets a governance
 * policy derived from the terms, and every tool call is fenced by the mandate's lease.
 * Attention aggregates upward: suspensions, unknown effects and goal states form one
 * decision queue, and interrupts are capped by the terms.
 *
 * M-08: a model only proposes. Acceptance comes from the host's `verify`, sign-off and
 * approvals from people, and every state change from GoalStore's deterministic rules.
 */
import { DeepStrikeError } from "./error.js";
import { archiveStore } from "./archive.js";
import { createHash } from "node:crypto";
import { collectDecisions, pendingDecisions, type DecisionKind, type DecisionLevel, type PendingDecision } from "./decisions.js";
import type { RunEvent } from "./events.js";
import { approvalResolution } from "./tools.js";
import { waitContracts } from "./subagents.js";
import { resumeAnswered, runAgent, type AgentDefinition, type AgentSpec, type RunAgentOptions } from "./facade.js";
import { GoalRuntime } from "./goals.js";
import type { Decision, Evidence, GoalUsage } from "./goals.js";
import { effectRunId, type GoalLease, type GoalRef, type GoalStore, type StoredContract } from "./goal_store.js";
import { hostPlanSubagent, type AgentStore, type ToolEffectRecord } from "./native.js";
import type {
  GovernancePolicy, OutboxPolicy, PermissionAction, RiskClassifier, RunOutcome, SideEffect, SuspensionKind, SuspensionResolution, ToolDef,
} from "./types.js";

export type MandateAction = Exclude<PermissionAction, "deny">;

/** Exactly what the owner confirms. Unknown fields are rejected, so nothing unconfirmed can steer work. */
export interface MandateTerms {
  /** The owner's own words. Recorded for audit, never executed or sent to a model by this module. */
  intent: string;
  owner: string;
  criteria: string[];
  checkerVersion: string;
  signOff: "manual" | "automatic";
  /**
   * Tools not listed are denied. A tool above `maxSideEffect` is denied even when listed.
   * `spend` limits a priced tool, in micro-units of the budget's currency: a call the host
   * prices above zero runs only if its tool is listed here and the price fits both `cap`
   * and what is left of `budget.costMicros`.
   */
  authority: { tools: Record<string, MandateAction>; maxSideEffect?: SideEffect; spend?: Record<string, SpendLimit> };
  /**
   * `attempts` counts dispatches. The other caps apply to recorded usage across all runs.
   * `costMicros` covers model cost and tool spend together.
   */
  budget: { attempts: number; tokens?: number; toolCalls?: number; costMicros?: number; deadline?: number };
  attention?: { maxInterrupts?: number; levels?: Partial<Record<DecisionKind, DecisionLevel>> };
  /**
   * Pre-confirmed widenings, applied in order by `advance` once the host's measured metrics
   * reach every threshold of the next rung. The owner confirms the ladder with the terms;
   * no model and no fresh signature is involved in climbing it (M-08).
   */
  ladder?: Rung[];
  /** How many rungs of `ladder` are applied. Written by `advance`. */
  rung?: number;
  /** Application terms (scope, ordering…). Confirmed and recorded, never interpreted here. */
  app?: Record<string, unknown>;
}

/**
 * `cap`: the most one call may cost. `approveAbove`: calls priced above it wait for a person,
 * calls at or below it run on their own. It requires the tool's action to be `auto_or_defer`.
 */
export interface SpendLimit { cap: number; approveAbove?: number }

export interface Rung {
  name: string;
  /** Metric name to minimum value. Every threshold must be met. */
  when: Record<string, number>;
  /** Replaces the listed entries; everything else stays. */
  grant: {
    tools?: Record<string, MandateAction>;
    spend?: Record<string, SpendLimit>;
    budget?: Partial<Omit<MandateTerms["budget"], "deadline">>;
  };
}

const actions: readonly string[] = ["allow", "auto_or_defer", "defer"];
const strictness: Record<PermissionAction, number> = { allow: 0, auto_or_defer: 1, defer: 2, deny: 3 };
const sideEffects: readonly SideEffect[] = ["read_only", "write_reversible", "write_irreversible"];
const kinds: readonly string[] = ["approve_calls", "reconcile_effect", "sign_off", "unblock", "budget"];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function fail(code: string, detail?: string): never {
  throw new DeepStrikeError(code, detail === undefined ? code : `${code}:${detail}`);
}

/** RFC 8785 (JCS) for JSON values: sorted keys, ECMAScript number and string forms. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : fail("invalid_terms");
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return "{" + entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  }
  return fail("invalid_terms");
}

const label = (s: unknown, max = 512) =>
  typeof s === "string" && !!s.trim() && s.length <= max && !s.includes("\0");
const count = (n: unknown, min = 0) => Number.isSafeInteger(n) && (n as number) >= min;
const plain = (o: unknown): o is Record<string, unknown> =>
  !!o && typeof o === "object" && !Array.isArray(o);
function only(o: Record<string, unknown>, keys: string[]) {
  if (Object.keys(o).some(k => !keys.includes(k))) fail("invalid_terms");
}
/** A rule pattern is an exact name: the kernel would read a leading or trailing `*` as a glob. */
const toolName = (s: unknown) => label(s, 128) && !(s as string).startsWith("*") && !(s as string).endsWith("*");

function validTools(tools: unknown) {
  return plain(tools) && Object.entries(tools).every(([name, action]) => toolName(name) && actions.includes(action as string));
}
function validSpend(spend: unknown) {
  return plain(spend) && Object.entries(spend).every(([name, limit]) => toolName(name) && plain(limit) &&
    Object.keys(limit).every(k => k === "cap" || k === "approveAbove") && count(limit.cap, 1) &&
    (limit.approveAbove === undefined || (count(limit.approveAbove) && (limit.approveAbove as number) < (limit.cap as number))));
}
const budgetKeys = ["attempts", "tokens", "toolCalls", "costMicros"] as const;

function validateLadder(ladder: unknown, rung: unknown) {
  if (!Array.isArray(ladder) || !ladder.length) fail("invalid_ladder");
  for (const r of ladder) {
    if (!plain(r)) fail("invalid_ladder");
    only(r, ["name", "when", "grant"]);
    if (!label(r.name, 128) || !plain(r.when) || !Object.keys(r.when).length ||
        !Object.entries(r.when).every(([k, v]) => label(k, 128) && typeof v === "number" && Number.isFinite(v)) ||
        !plain(r.grant)) fail("invalid_ladder");
    const g = r.grant as Rung["grant"];
    only(g as Record<string, unknown>, ["tools", "spend", "budget"]);
    if ((g.tools !== undefined && !validTools(g.tools)) || (g.spend !== undefined && !validSpend(g.spend)))
      fail("invalid_ladder");
    if (g.budget !== undefined) {
      if (!plain(g.budget)) fail("invalid_ladder");
      only(g.budget, [...budgetKeys]);
      for (const k of budgetKeys) if (g.budget[k] !== undefined && !count(g.budget[k], k === "attempts" ? 1 : 0))
        fail("invalid_ladder");
    }
  }
  if (rung !== undefined && (!count(rung) || (rung as number) > ladder.length)) fail("invalid_ladder");
}

function validate(t: MandateTerms) {
  if (!plain(t)) fail("invalid_terms");
  only(t as unknown as Record<string, unknown>,
    ["intent", "owner", "criteria", "checkerVersion", "signOff", "authority", "budget", "attention", "ladder", "rung", "app"]);
  if (!label(t.intent, 4096) || !label(t.owner) || !label(t.checkerVersion)) fail("invalid_terms");
  if (!Array.isArray(t.criteria) || !t.criteria.length || !t.criteria.every(c => label(c)) ||
      new Set(t.criteria).size !== t.criteria.length) fail("invalid_criteria");
  if (t.signOff !== "manual" && t.signOff !== "automatic") fail("invalid_sign_off");
  const { authority: a, budget: b, attention: n } = t;
  if (!plain(a) || !validTools(a.tools)) fail("invalid_authority");
  only(a, ["tools", "maxSideEffect", "spend"]);
  if (a.spend !== undefined && !validSpend(a.spend)) fail("invalid_authority");
  // A threshold is only meaningful where the mandate lets small calls run on their own.
  for (const [name, limit] of Object.entries(a.spend ?? {}))
    if (limit.approveAbove !== undefined && a.tools[name] !== "auto_or_defer") fail("invalid_authority");
  if (a.maxSideEffect !== undefined && !sideEffects.includes(a.maxSideEffect)) fail("invalid_authority");
  if (!plain(b) || !count(b.attempts, 1)) fail("invalid_budget");
  only(b, ["attempts", "tokens", "toolCalls", "costMicros", "deadline"]);
  for (const k of ["tokens", "toolCalls", "costMicros", "deadline"] as const)
    if (b[k] !== undefined && !count(b[k])) fail("invalid_budget");
  if (n !== undefined) {
    if (!plain(n)) fail("invalid_attention");
    only(n, ["maxInterrupts", "levels"]);
    if (n.maxInterrupts !== undefined && !count(n.maxInterrupts)) fail("invalid_attention");
    if (n.levels !== undefined && (!plain(n.levels) || Object.entries(n.levels)
      .some(([k, v]) => !kinds.includes(k) || (v !== "interrupt" && v !== "digest")))) fail("invalid_attention");
  }
  if (t.ladder !== undefined) validateLadder(t.ladder, t.rung);
  else if (t.rung !== undefined) fail("invalid_ladder");
  if (t.app !== undefined && !plain(t.app)) fail("invalid_terms");
}

/** Normalize terms and compute the digest the owner confirms. */
export function draft(terms: MandateTerms) {
  validate(terms);
  const text = canonical(terms);
  return { terms: JSON.parse(text) as MandateTerms, digest: sha(text) };
}

/** The confirmed terms of a stored mandate contract. */
export function termsOf(contract: StoredContract): MandateTerms {
  const terms = contract.terms as unknown as MandateTerms | undefined;
  if (!terms) fail("not_a_mandate");
  validate(terms);
  if (terms.owner !== contract.owner || canonical(terms.criteria) !== canonical(contract.criteria) ||
      terms.checkerVersion !== contract.checkerVersion) fail("terms_mismatch");
  return terms;
}

function contractFields(terms: MandateTerms) {
  const { attempts, deadline } = terms.budget;
  const interrupts = terms.attention?.maxInterrupts;
  return {
    requireApproval: terms.signOff === "manual",
    limits: { budget: attempts, ...(deadline !== undefined ? { deadline } : {}),
      ...(interrupts !== undefined ? { interrupts } : {}) },
    terms: terms as unknown as Record<string, unknown>,
  };
}

function confirmed(terms: MandateTerms, digest: string) {
  const d = draft(terms);
  if (d.digest !== digest) fail("confirmation_required");
  return d.terms;
}

/** Create the mandate. Only terms whose digest the owner confirmed are accepted. */
export async function issue(store: GoalStore, input: {
  tenantId: string; mandateId: string; target: unknown; terms: MandateTerms; digest: string; ownerKey: string;
}) {
  const terms = confirmed(input.terms, input.digest);
  return store.create(input.tenantId, {
    goalId: input.mandateId, version: 1, owner: terms.owner, target: input.target,
    criteria: terms.criteria, checkerVersion: terms.checkerVersion, ...contractFields(terms),
  }, input.ownerKey);
}

/**
 * New confirmed terms as a new version: grants, leases and evidence of the old version
 * end, cumulative usage carries over. Criteria and checker stay fixed for a mandate's life.
 */
export async function amend(store: GoalStore, input: {
  ref: GoalRef; ownerKey: string; version: number; target: unknown; terms: MandateTerms; digest: string;
}) {
  const terms = confirmed(input.terms, input.digest);
  const head = await store.read(input.ref, input.ownerKey);
  const prior = termsOf(head.contract);
  if (canonical(prior.criteria) !== canonical(terms.criteria) || prior.checkerVersion !== terms.checkerVersion ||
      prior.owner !== terms.owner) fail("criteria_fixed");
  await store.revise(input.ref, input.ownerKey, input.version, input.target, contractFields(terms));
}

/**
 * The terms after every rung whose thresholds `metrics` meet, in ladder order, stopping at
 * the first rung not met. Pure: the same terms and metrics always give the same result.
 */
export function climb(terms: MandateTerms, metrics: Record<string, number>) {
  validate(terms);
  if (!plain(metrics) || !Object.values(metrics).every(v => typeof v === "number" && Number.isFinite(v)))
    fail("invalid_metrics");
  const next = JSON.parse(canonical(terms)) as MandateTerms;
  const reached: Rung[] = [];
  const ladder = next.ladder ?? [];
  let at = next.rung ?? 0;
  while (at < ladder.length) {
    const r = ladder[at];
    if (!Object.entries(r.when).every(([k, min]) => Object.hasOwn(metrics, k) && metrics[k] >= min)) break;
    next.authority.tools = { ...next.authority.tools, ...r.grant.tools };
    if (r.grant.spend) next.authority.spend = { ...next.authority.spend, ...r.grant.spend };
    next.budget = { ...next.budget, ...r.grant.budget };
    reached.push(r);
    next.rung = ++at;
  }
  return { ...draft(next), reached };
}

/**
 * Climb the confirmed ladder with metrics the host measured (never a model's report). Each
 * climb is a revision, so grants and leases of the old version end. Refused while a run waits
 * on a decision: the revision would drop it.
 */
export async function advance(store: GoalStore, input: { ref: GoalRef; ownerKey: string; metrics: Record<string, number> }) {
  const head = await store.read(input.ref, input.ownerKey);
  const status = head.projection.status;
  if (status === "accepted" || status === "cancelled" || status === "expired") return { reached: [] as Rung[] };
  const { terms, reached } = climb(termsOf(head.contract), input.metrics);
  if (!reached.length) return { reached };
  if (head.lease?.parked) fail("run_parked");
  await store.revise(input.ref, input.ownerKey, head.contract.version, head.contract.target, contractFields(terms));
  return { reached, version: head.contract.version + 1, terms };
}

function resolve(policy: GovernancePolicy, tool: string): PermissionAction {
  if (policy.vetoes?.includes(tool)) return "deny";
  for (const rule of policy.rules ?? []) {
    const p = rule.tool_pattern;
    if (p === "*" || p === tool || (p.endsWith("*") && tool.startsWith(p.slice(0, -1))) ||
        (p.startsWith("*") && tool.endsWith(p.slice(1)))) return rule.action;
  }
  return policy.default_action ?? "allow";
}

/** Kernel tools that pass governance. They have no `ToolDef`, so their side effects are listed here. */
const kernelTools: Record<string, ToolDef["sideEffect"]> = {
  read_result: "read_only", memory_read: "read_only", skill: "read_only", propose_memory: "write_reversible",
};

/** `policy` without rules for kernel tools, as mandates issued runs up to 0.3.8. */
function hostRules(policy: GovernancePolicy, tools: readonly ToolDef[]): GovernancePolicy {
  const host = new Set(tools.map(t => t.schema.name));
  return { ...policy, rules: policy.rules!.filter(r => host.has(r.tool_pattern) || !Object.hasOwn(kernelTools, r.tool_pattern)) };
}

/**
 * Governance for one run: for each tool, the strictest of the mandate and every given
 * policy. Unlisted tools are denied. Vetoes, rate limits and constraints carry over.
 *
 * Kernel tools follow the same rule, except that `read_result` is allowed unless the terms or a
 * policy say otherwise: it only returns the rest of a result this run already received. No risk
 * classifier sees kernel tools, so the kernel asks a person about an `auto_or_defer` call to one of
 * the others.
 */
export function authority(terms: MandateTerms, tools: readonly ToolDef[], ...policies: Array<GovernancePolicy | undefined>): GovernancePolicy {
  const given = policies.filter((p): p is GovernancePolicy => !!p);
  const cap = terms.authority.maxSideEffect;
  const rule = (name: string, sideEffect: ToolDef["sideEffect"], unlisted: PermissionAction) => {
    let action: PermissionAction = Object.hasOwn(terms.authority.tools, name) ? terms.authority.tools[name] : unlisted;
    if (cap && sideEffects.indexOf(sideEffect) > sideEffects.indexOf(cap)) action = "deny";
    for (const p of given) {
      const other = resolve(p, name);
      if (strictness[other] > strictness[action]) action = other;
    }
    return { tool_pattern: name, action };
  };
  const rules = tools.map(def => {
    if (!toolName(def.schema.name)) fail("invalid_tool_name");
    return rule(def.schema.name, def.sideEffect, "deny");
  });
  const host = new Set(tools.map(t => t.schema.name));
  for (const [name, sideEffect] of Object.entries(kernelTools)) {
    if (host.has(name)) continue;
    const { action } = rule(name, sideEffect, name === "read_result" ? "allow" : "deny");
    // The default already denies the rest.
    if (action !== "deny") rules.push({ tool_pattern: name, action });
  }
  return {
    default_action: "deny", rules, hide_denied_tools: true,
    vetoes: given.flatMap(p => p.vetoes ?? []),
    rate_limits: given.flatMap(p => p.rate_limits ?? []),
    constraints: given.flatMap(p => p.constraints ?? []),
  };
}

/** Rejects a policy that would allow any tool more than the mandate does. */
export function assertWithin(terms: MandateTerms, tools: readonly ToolDef[], policy: GovernancePolicy) {
  const bound = authority(terms, tools);
  for (const rule of bound.rules!)
    if (strictness[resolve(policy, rule.tool_pattern)] < strictness[rule.action]) fail("exceeds_mandate");
}

/** Run ID of the dispatch that spent `charge`. Stable across crash retries of that attempt. */
export function runIdFor(ref: GoalRef, charge: number) {
  return "mandate:" + sha(JSON.stringify(["run", ref.tenantId, ref.goalId, charge]));
}

const zero = (): GoalUsage => ({ tokens: 0, toolCalls: 0, durationMs: 0, costMicros: 0 });
const usageFields = ["tokens", "toolCalls", "durationMs", "costMicros"] as const;
function add(a: GoalUsage, b?: GoalUsage): GoalUsage {
  return { tokens: a.tokens + (b?.tokens ?? 0), toolCalls: a.toolCalls + (b?.toolCalls ?? 0),
    durationMs: a.durationMs + (b?.durationMs ?? 0), costMicros: a.costMicros + (b?.costMicros ?? 0) };
}

/** Usage caps reached by recorded usage. Attempts and deadline are enforced by the ledger itself. */
export function exhaustedCaps(terms: MandateTerms, usage?: GoalUsage) {
  const u = usage ?? zero();
  const { tokens, toolCalls, costMicros } = terms.budget;
  return ([["tokens", tokens], ["toolCalls", toolCalls], ["costMicros", costMicros]] as const)
    .filter(([k, cap]) => cap !== undefined && u[k] >= cap).map(([k]) => k);
}

export interface Verdict { verdict: Decision["verdict"]; evidence: Uint8Array | Evidence }
export interface DispatchInput {
  store: GoalStore;
  ref: GoalRef;
  workerKey: string;
  agent: AgentDefinition | AgentSpec;
  agentStore: AgentStore;
  /** The host's checker. The model's own claims never settle a criterion (M-08). */
  verify(outcome: RunOutcome, criterion: string): Verdict | Promise<Verdict>;
  /** Optional host policy. Rejected if looser than the mandate; otherwise intersected. */
  governance?: GovernancePolicy;
  /**
   * The host's price of one call, in micro-units, from its arguments. Deterministic host
   * code, never the model. A call priced above zero is checked against `authority.spend`
   * and `budget.costMicros` before it runs, and its price is recorded as `costMicros`.
   */
  price?(tool: string, args: Record<string, unknown>): number;
  leaseMs?: number;
  options?: Omit<RunAgentOptions, "runId" | "store" | "tenantId" | "budget" | "beforeSuspend">;
}
export type DispatchResult =
  | { status: "parked"; outcome: Extract<RunOutcome, { status: "suspended" }>; lease: GoalLease; usage: GoalUsage }
  | { status: "settled"; outcome: Exclude<RunOutcome, { status: "suspended" }>; verdict: Decision["verdict"]; usage: GoalUsage };

function unwrap(agent: AgentDefinition | AgentSpec): { id: string; spec: AgentSpec } {
  return "spec" in agent && "run" in agent ? { id: agent.id, spec: agent.spec } :
    { id: (agent as AgentSpec).id ?? "default-agent", spec: agent as AgentSpec };
}

/** Compute the effective authority before spending an attempt or consuming a parked lease. */
function planDispatch(x: DispatchInput, terms: MandateTerms) {
  const { id, spec } = unwrap(x.agent);
  // Child runs would follow their own specs, outside this mandate's authority.
  if (spec.subagents?.length) fail("subagents_not_delegable");
  const tools = spec.tools ?? [];
  if (x.governance) assertWithin(terms, tools, x.governance);
  const governance = authority(terms, tools, spec.governance, x.governance);
  // A priced call must pass the spending cap before it can reach a person. Kernel tools have no
  // price and no classifier, so theirs stays at `defer`.
  const asking = new Set(governance.rules!.filter(r => r.action === "defer" && terms.authority.spend?.[r.tool_pattern] &&
    tools.some(t => t.schema.name === r.tool_pattern))
    .map(r => r.tool_pattern));
  const runGovernance: GovernancePolicy = { ...governance,
    rules: governance.rules!.map(r => asking.has(r.tool_pattern) ? { ...r, action: "auto_or_defer" } : r) };
  // Kernel tool rules stay out of the digest, so a run parked by 0.3.8 can still be answered.
  // `validate_resume` compares the full governance with the one saved in the snapshot.
  const contract = waitContracts([{ ...spec, id, governance: hostRules(governance, tools) }])[id];
  const binding = [contract, Boolean(x.price), Boolean(spec.riskClassifier)];
  const resumeDigest = (kind: SuspensionKind) => sha(canonical(["mandate-resume-v1", binding, kind]));
  return { id, spec, tools, asking, runGovernance, resumeDigest };
}

async function execute(x: DispatchInput, terms: MandateTerms, plan: ReturnType<typeof planDispatch>,
  start: GoalLease, prior: GoalUsage | undefined, carried: GoalUsage | undefined, metered: boolean,
  run: (spec: AgentSpec, opts: RunAgentOptions) => Promise<RunOutcome>, runId: string): Promise<DispatchResult> {
  const { store, ref, workerKey, agentStore } = x;
  const { id, spec, tools, asking, runGovernance, resumeDigest } = plan;
  let lease = start;
  let renewing: Promise<void> | undefined;
  const abort = new AbortController();
  // What the run used before this stretch. Once metered it is part of `prior` already; a run
  // parked before metering existed carries it unsettled, and this stretch settles it.
  const spent = carried ?? zero();
  const unsettled = metered ? zero() : spent;
  // Usage already in the ledger plus what is still unsettled and what this stretch spends: the caps are cumulative.
  const before = add(prior ?? zero(), unsettled);
  const usage = zero();
  let reserved = 0;
  // The price of a call that may run now; throws for one that never may.
  const quote = (name: string, args: Record<string, unknown>) => {
    const micros = x.price?.(name, args) ?? 0;
    if (!count(micros)) fail("invalid_price");
    if (micros === 0) return 0;
    const cap = terms.authority.spend?.[name]?.cap;
    const limit = terms.budget.costMicros;
    if (cap === undefined || limit === undefined) fail("unbudgeted_spend", name);
    if (micros > cap) fail("exceeds_spend_cap", name);
    if (before.costMicros + usage.costMicros + reserved + micros > limit) fail("budget_exhausted", "costMicros");
    return micros;
  };
  const charge = (name: string, args: Record<string, unknown>) => {
    const micros = quote(name, args);
    reserved += micros;
    return micros;
  };
  // Every tool call re-checks the ledger: a stop, revocation or revision committed
  // before the call means it never starts, and the run is cancelled.
  // A spend threshold is the owner's verdict on that tool's money: below it the call runs, above
  // it a person decides. The taint guard would ask about every call regardless, so a tool with a
  // threshold leaves the decision to the threshold, and a call that can never run is refused
  // by the fence below instead of reaching a person. A priced tool at `defer` puts every call
  // that could run to a person anyway.
  const fenced = tools.map(def => ({
    ...def,
    ...(terms.authority.spend?.[def.schema.name]?.approveAbove !== undefined || asking.has(def.schema.name)
      ? { taintGuardExempt: true } : {}),
    async execute(args: Record<string, unknown>, ctx: Parameters<ToolDef["execute"]>[1]) {
      await renewing;
      try {
        await store.check(ref, workerKey, lease);
      } catch (error) {
        abort.abort(new DeepStrikeError("lease_lost"));
        throw error;
      }
      // A refused charge is a tool error the model sees; nothing is spent.
      const micros = charge(def.schema.name, args);
      try {
        const result = await def.execute(args, ctx);
        usage.costMicros += micros;
        return result;
      } finally {
        reserved -= micros;
      }
    },
  }));
  // Amount-based approval: the host's price decides whether an `auto_or_defer` call runs or waits.
  const own = spec.riskClassifier;
  const thresholds = Object.values(terms.authority.spend ?? {}).some(l => l.approveAbove !== undefined);
  const riskClassifier: RiskClassifier | undefined = !thresholds && !asking.size ? own : async input => {
    const limit = terms.authority.spend?.[input.toolName]?.approveAbove;
    const always = asking.has(input.toolName);
    if (limit !== undefined || always) {
      let micros: number;
      try {
        micros = quote(input.toolName, input.arguments);
      } catch {
        // It can never run: let the fence refuse it now instead of asking a person for nothing.
        return { decision: "allow" };
      }
      if (always) return { decision: "defer", reason: "the mandate requires a person for every call of this tool" };
      if (micros > limit!)
        return { decision: "defer", reason: "amount above the mandate's approval threshold", riskHint: "spend_above_threshold" };
      if (!own) return { decision: "allow" };
    }
    return own ? own(input) : { decision: "defer", reason: "auto_or_defer requires a classifier", riskHint: "missing_classifier" };
  };
  const began = Date.now();
  const onEvent = (event: RunEvent) => {
    if (event.type === "provider_result") {
      const tokens = (event.inputTokens ?? 0) + (event.outputTokens ?? 0);
      usage.tokens += tokens;
      const usd = spec.estimateCostUsd?.({ input_tokens: event.inputTokens ?? 0, output_tokens: event.outputTokens ?? 0,
        cache_read_tokens: event.cacheReadTokens ?? 0, cache_write_tokens: event.cacheWriteTokens ?? 0 });
      if (usd !== undefined && Number.isFinite(usd) && usd > 0) usage.costMicros += Math.round(usd * 1e6);
    } else if (event.type === "tool_start") usage.toolCalls++;
    x.options?.onEvent?.(event);
  };
  const leaseMs = x.leaseMs ?? 60_000;
  const signal = x.options?.signal ? AbortSignal.any([x.options.signal, abort.signal]) : abort.signal;
  const timer = setInterval(() => {
    renewing ??= store.renew(ref, workerKey, lease, leaseMs).then(l => { lease = l; })
      .catch(() => abort.abort(new DeepStrikeError("lease_lost"))).finally(() => { renewing = undefined; });
  }, Math.max(1, Math.floor(leaseMs / 3)));
  const remainingTokens = terms.budget.tokens === undefined ? undefined : terms.budget.tokens - before.tokens;
  // Freeze the amount on the first attempt. A lost reply must retry the same duration too.
  let report: GoalUsage | undefined;
  let settled = false;
  const settle = async () => {
    if (settled) return;
    if (!report) {
      usage.durationMs = Date.now() - began;
      report = add(unsettled, usage);
    }
    const amount = report;
    if (usageFields.some(k => amount[k] > 0)) await store.meter(ref, workerKey, lease, amount);
    settled = true;
  };
  const beforeSuspend = async () => {
    await settle();
    // Give a concurrent stop a row to close before checking the fence. Terminal rows reject
    // a late suspension, even when the stop races the interval between check and commit.
    try {
      await agentStore.createRun({ tenant_id: ref.tenantId, run_id: runId, agent_id: id,
        spawn_depth: 0, tainted: x.options?.triggerTrust === "untrusted_external", now_ms: Date.now() });
      await renewing;
      await store.check(ref, workerKey, lease);
    } catch (error) {
      // A stop may have finished before the insert. No suspension has been published yet.
      // Preserve the original error if cleanup also fails. Dispatch and terminate can retry.
      await closeAttempt(agentStore, ref, { runId, usage: add(spent, usage) }, "abandoned").catch(() => undefined);
      throw error;
    }
  };
  let outcome: RunOutcome | undefined;
  let failure: { error: unknown } | undefined;
  try {
    if (spec.archive) {
      await archiveStore(agentStore, id).appendDecision!({
        tenant_id: ref.tenantId, agent_id: id, run_id: runId, kind: "mandate",
        data: { mandate_id: ref.goalId, version: lease.version, terms_digest: draft(terms).digest,
          criterion: lease.criterion, charge: lease.charge, governance: runGovernance },
      });
    }
    outcome = await run({ ...spec, id, tools: fenced, governance: runGovernance, riskClassifier }, {
      ...x.options, runId, tenantId: ref.tenantId, store: agentStore, onEvent, signal, beforeSuspend,
      ...(remainingTokens !== undefined ? { budget: { max_tokens: Math.max(1, remainingTokens) } } : {}),
    });
  } catch (error) {
    failure = { error };
  } finally {
    clearInterval(timer);
    await renewing;
  }
  // On a failed run or lost lease the original error wins.
  if (failure || abort.signal.aborted) await settle().catch(() => undefined);
  else await settle();
  const total = add(spent, usage);
  if (failure) throw failure.error;
  if (abort.signal.aborted || !outcome) fail("lease_lost");
  if (outcome.status === "suspended") {
    const parked = await store.park(ref, workerKey, lease, { runId, suspensionId: outcome.suspensionId, usage: total,
      metered: true, resumeDigest: resumeDigest(outcome.suspensionKind) });
    return { status: "parked", outcome, lease: parked, usage: total };
  }
  // Close the run row so a resolved suspension never lingers in the queue.
  await agentStore.completeRun({ tenant_id: ref.tenantId, run_id: runId, status: outcome.status,
    output_json: outcome.output ?? null, tokens_used: total.tokens, cost_used_usd: total.costMicros / 1e6,
    lease: null, acked_inbox_ids: [], now_ms: Date.now() });
  const { verdict, evidence } = await x.verify(outcome, lease.criterion);
  // Usage is settled above; the verdict carries none of its own.
  await store.complete(ref, workerKey, lease, verdict, evidence);
  return { status: "settled", outcome, verdict, usage: total };
}

async function closeAttempt(agents: Pick<AgentStore, "completeRun">, ref: GoalRef,
  attempt: { runId: string; usage?: GoalUsage } | { charge: number; usage?: GoalUsage }, reason: string) {
  const runId = "runId" in attempt ? attempt.runId : runIdFor(ref, attempt.charge);
  await agents.completeRun({ tenant_id: ref.tenantId, run_id: runId, status: "cancelled",
    output_json: { reason: "mandate_" + reason }, tokens_used: attempt.usage?.tokens ?? 0,
    cost_used_usd: (attempt.usage?.costMicros ?? 0) / 1e6, lease: null, acked_inbox_ids: [], now_ms: Date.now() });
  return runId;
}

/**
 * Claim `criterion` and run the agent under the mandate. Returns null when there is
 * nothing to claim (busy, accepted, or out of attempts). A suspended run parks the lease.
 */
export async function dispatch(x: DispatchInput & { criterion: string; goal: string }) {
  const { contract, projection, lease: active, seq, abandoned } = await x.store.contractFor(x.ref, x.workerKey, { expire: true });
  const terms = termsOf(contract);
  if (abandoned) await closeAttempt(x.agentStore, x.ref, abandoned, "abandoned");
  const caps = exhaustedCaps(terms, projection.usage);
  if (caps.length) fail("budget_exhausted", caps.join(","));
  // Reject before claiming, so a refused configuration spends no attempt.
  const plan = planDispatch(x, terms);
  if (active) return null;
  const lease = await x.store.claim(x.ref, x.workerKey, contract.version, x.criterion, x.leaseMs ?? 60_000, seq);
  if (!lease) return null;
  return execute(x, terms, plan, lease, projection.usage, undefined, true, (spec, opts) => runAgent(spec, x.goal, opts),
    runIdFor(x.ref, lease.charge));
}

/** The exact round presented to the responder by pending() or dispatch(). */
interface ParkedInput extends DispatchInput {
  suspensionId: string;
}

async function continueParked(x: ParkedInput, resolve: (kind: SuspensionKind) => SuspensionResolution) {
  const { suspensionId } = x;
  const { contract, projection, lease: parked } = await x.store.contractFor(x.ref, x.workerKey);
  const terms = termsOf(contract);
  if (!parked?.parked) fail("not_parked");
  if (parked.parked.suspensionId !== suspensionId) fail("stale_suspension");
  const plan = planDispatch(x, terms);
  const suspension = await x.agentStore.loadSuspension(x.ref.tenantId, suspensionId);
  if (!suspension || suspension.tenant_id !== x.ref.tenantId || suspension.agent_id !== plan.id ||
      suspension.run_id !== parked.parked.runId || suspension.suspension_id !== suspensionId) fail("suspension_closed");
  if (parked.parked.resumeDigest !== undefined && plan.resumeDigest(suspension.kind) !== parked.parked.resumeDigest)
    fail("resume_contract_changed");
  // Only consume the observed generation after validating the entire result.
  // Invalid input leaves the original round available for the responder.
  const saved = (suspension.snapshot as { config: { governance?: GovernancePolicy } }).config.governance;
  const bare = hostRules(plan.runGovernance, plan.tools);
  // A run parked by 0.3.8 or earlier has no rules for kernel tools. It continues without them.
  const governance = saved?.rules?.length === bare.rules!.length ? bare : plan.runGovernance;
  const resolution = hostPlanSubagent({
    op: "validate_resume", loaded: suspension, governance,
    resolution: resolve(suspension.kind), now_ms: Date.now(),
  });
  const { lease, run } = await x.store.unpark(x.ref, x.workerKey, parked, x.leaseMs ?? 60_000);
  return execute(x, terms, plan, lease, projection.usage, run.usage, !!run.metered, (spec, opts) => resumeAnswered(spec,
    { runId: run.runId, snapshot: suspension.snapshot, suspensionId, resolution }, opts), run.runId);
}

/**
 * Continue only the suspension the host actually reviewed. After `AgentSpec.approvalTimeoutMs`
 * only `{ kind: "timed_out", reason }` is accepted: the waiting calls fail and the run goes on.
 */
export async function resume(x: ParkedInput & { resolution: SuspensionResolution }) {
  return continueParked(x, () => x.resolution);
}

/**
 * What a person must decide for the run parked under the mandate: its approval requests,
 * or null when no run waits on an approval. Read-only.
 */
export async function pending(store: GoalStore, input: {
  ref: GoalRef; ownerKey: string; agentStore: Pick<AgentStore, "loadSuspension">;
}) {
  const head = await store.read(input.ref, input.ownerKey);
  const parked = head.lease?.parked;
  if (!parked) return null;
  const suspension = await input.agentStore.loadSuspension(input.ref.tenantId, parked.suspensionId);
  if (!suspension || suspension.run_id !== parked.runId || suspension.suspension_id !== parked.suspensionId ||
      suspension.tenant_id !== input.ref.tenantId || suspension.kind.kind !== "approval" ||
      (suspension.expires_at_ms != null && Date.now() >= suspension.expires_at_ms)) return null;
  return { runId: parked.runId, suspensionId: parked.suspensionId, criterion: head.lease!.criterion,
    requests: suspension.kind.requests };
}

/**
 * Answer the parked run's approval requests and continue it. `perCall` overrides `approved`
 * for single calls. Without a default, every pending call requires an explicit boolean.
 */
export type ApprovalAnswer = { responder: string } & (
  | { approved: boolean; perCall?: Record<string, boolean> }
  | { approved?: never; perCall: Record<string, boolean> }
);

export async function decide(x: ParkedInput & ApprovalAnswer) {
  return continueParked(x, kind => {
    if (x.approved !== undefined && typeof x.approved !== "boolean") fail("invalid_approval");
    if (x.approved === undefined && kind.kind === "approval") {
      for (const { call_id } of kind.requests) {
        if (!x.perCall || !Object.hasOwn(x.perCall, call_id) || typeof x.perCall[call_id] !== "boolean") {
          fail("incomplete_approval", call_id);
        }
      }
    }
    return approvalResolution(kind, { approved: x.approved ?? false, perCall: x.perCall, responder: x.responder });
  });
}

function runIds(ref: GoalRef, contract: StoredContract, used: number) {
  const ids: string[] = [];
  for (let charge = 1; charge <= used; charge++) ids.push(runIdFor(ref, charge));
  for (let v = 1; v <= contract.version; v++)
    for (const criterion of contract.criteria) ids.push(effectRunId(ref, v, criterion));
  return ids;
}

/**
 * The four questions, answered from the ledger and the run store. No run, no model.
 * Who authorized what; which decisions still hold; where resources went; whose turn it is.
 */
export async function status(store: GoalStore, input: {
  ref: GoalRef; ownerKey: string; agentStore?: Pick<AgentStore, "loadSuspension" | "listToolEffects">;
  settleMs: number; now?: number;
}) {
  const { ref, ownerKey } = input;
  // One snapshot: terms, limits, decisions and the version reported all come from the same read.
  const head = await store.read(ref, ownerKey);
  const { contract, projection } = head;
  const terms = termsOf(contract);
  const queue = await collectDecisions({
    goal: { store, ref, ownerKey }, head, agentStore: input.agentStore, settleMs: input.settleMs, now: input.now,
    runIds: input.agentStore ? runIds(ref, contract, projection.used) : undefined,
    levels: terms.attention?.levels,
  });
  const caps = exhaustedCaps(terms, projection.usage);
  let decisions: PendingDecision[] = queue.items;
  if (caps.length && projection.status === "waiting")
    decisions = [...decisions, ...pendingDecisions({ mandate: ref.goalId,
      goal: { version: contract.version, status: "budget_exhausted" }, levels: terms.attention?.levels })];
  // A run parked before metering existed has its usage only on the lease. Show it now.
  const parked = head.lease?.parked;
  const usage = add(projection.usage ?? zero(), parked?.metered ? undefined : parked?.usage);
  const limit = (used: number, cap?: number) => ({ used, ...(cap !== undefined ? { limit: cap } : {}) });
  return {
    mandate: ref.goalId,
    version: contract.version,
    who: { owner: contract.owner, intent: terms.intent, digest: draft(terms).digest, authority: terms.authority,
      grants: head.grants },
    valid: { status: projection.status, passed: projection.passed, remaining: projection.remaining,
      cycle: projection.cycle },
    resources: {
      attempts: limit(projection.used, terms.budget.attempts),
      tokens: limit(usage.tokens, terms.budget.tokens),
      toolCalls: limit(usage.toolCalls, terms.budget.toolCalls),
      costMicros: limit(usage.costMicros, terms.budget.costMicros),
      durationMs: usage.durationMs,
      interrupts: limit(head.attention.interrupts, terms.attention?.maxInterrupts),
      digests: head.attention.digests,
      exhausted: caps,
    },
    next: {
      working: head.lease ? { host: head.lease.host, criterion: head.lease.criterion,
        ...(head.lease.parked ? { waitingOn: head.lease.parked.suspensionId } : {}) } : null,
      decisions,
      truncated: queue.truncated,
    },
  };
}

/**
 * Deliver pending decisions to the owner. Each is recorded once in the ledger. Interrupts
 * beyond `attention.maxInterrupts` become digests. An interrupt is re-sent through the
 * outbox on every call until decided; the outbox dedupes it by decision ID.
 */
export async function deliver(store: GoalStore, input: {
  ref: GoalRef; ownerKey: string; decisions: readonly PendingDecision[];
  outbox?: Pick<AgentStore, "enqueueOutbox">; agentId?: string; channel?: string; policy?: OutboxPolicy;
  render?: (d: PendingDecision) => { subject: string; body: string };
}) {
  const interrupts: PendingDecision[] = [];
  const digests: PendingDecision[] = [];
  for (const d of input.decisions) {
    const { first, level } = await store.attend(input.ref, input.ownerKey, d.id, d.level);
    if (level === "interrupt") {
      interrupts.push(d);
      if (input.outbox) {
        const { subject, body } = input.render?.(d) ?? { subject: d.kind, body: JSON.stringify(d.detail) };
        await GoalRuntime.notify(input.outbox, input.ref, { id: d.id, agentId: input.agentId ?? "mandate",
          channel: input.channel ?? "owner", subject, body, priority: "high", policy: input.policy });
      }
    } else if (first) digests.push(d);
  }
  return { interrupts, digests };
}

/**
 * Stop the mandate (an accepted round is first reopened by an unchanged revision). The ledger
 * commits first; then close the abandoned run even if it never finished parking.
 * Effects with no recorded outcome are listed for reconciliation.
 */
export async function terminate(store: GoalStore, input: {
  ref: GoalRef; ownerKey: string; reason: "cancelled" | "blocked";
  agentStore?: Pick<AgentStore, "completeRun" | "listToolEffects">;
}) {
  const { ref, ownerKey, agentStore } = input;
  let head = await store.read(ref, ownerKey);
  const status = head.projection.status;
  // A repeated cancellation goes on: closing the dropped run may not have finished the first time.
  if (status === "cancelled" && input.reason !== "cancelled")
    return { closedRuns: [], unresolvedEffects: [] };
  // An accepted round is final for that round, not for a continuous mandate. Reopen it
  // with an unchanged revision so the stop itself is recorded in the ledger.
  if (status === "accepted") {
    await store.revise(ref, ownerKey, head.contract.version, head.contract.target);
    head = await store.read(ref, ownerKey);
  }
  const { run, abandoned } = status === "expired" ? { run: undefined, abandoned: head.abandoned } :
    await store.stop(ref, ownerKey, head.contract.version, input.reason);
  const closed: string[] = [];
  const attempt = run ?? abandoned;
  if (attempt && agentStore) closed.push(await closeAttempt(agentStore, ref, attempt, input.reason));
  let unresolved: ToolEffectRecord[] = [];
  if (agentStore?.listToolEffects) {
    const ids = new Set(runIds(ref, head.contract, head.projection.used));
    unresolved = (await agentStore.listToolEffects({ tenant_id: ref.tenantId, status: "intent", limit: 1000 }))
      .filter(e => ids.has(e.run_id));
  }
  return { closedRuns: closed, unresolvedEffects: unresolved };
}

type BoundRun = Omit<DispatchInput, "store" | "agentStore" | "ref">;
type Review = NonNullable<Awaited<ReturnType<typeof pending>>> & Awaited<ReturnType<typeof deliver>>;

/** Bind storage and owner scope without caching authority, approvals or ledger state. */
export function openMandate(input: {
  store: GoalStore; agentStore: AgentStore; ref: GoalRef; ownerKey: string; settleMs?: number;
}) {
  const { store, agentStore, ownerKey, settleMs = 60_000 } = input;
  const ref = { ...input.ref };
  const owner = { ref, ownerKey, agentStore };
  const scope = { ref, store, agentStore };
  const view = (now?: number) => status(store, { ...owner, settleMs, now });
  return {
    status: view,
    pending: () => pending(store, owner),
    advance: (metrics: Record<string, number>) => advance(store, { ref, ownerKey, metrics }),
    terminate: (reason: "cancelled" | "blocked" = "cancelled") => terminate(store, { ...owner, reason }),
    deliver: (options: Omit<Parameters<typeof deliver>[1], "ref" | "ownerKey">) =>
      deliver(store, { ...options, ref, ownerKey }),
    decide: (answer: BoundRun & { suspensionId: string } & ApprovalAnswer) => decide({ ...answer, ...scope }),
    resume: (run: BoundRun & { suspensionId: string; resolution: SuspensionResolution }) => resume({ ...run, ...scope }),
    /** No review callback means dispatch returns as soon as the run parks. */
    async dispatch(options: BoundRun & {
      criterion: string;
      goal: string;
      review?: (round: Review) => ApprovalAnswer | Promise<ApprovalAnswer>;
    }) {
      const { review, ...run } = options;
      let result = await dispatch({ ...run, ...scope });
      while (review && result?.status === "parked" && result.outcome.suspensionKind.kind === "approval") {
        const { suspensionId } = result.outcome;
        const waiting = await pending(store, owner);
        if (waiting?.suspensionId !== suspensionId || waiting.runId !== result.outcome.runId) fail("stale_suspension");
        const { next } = await view();
        if (next.working?.waitingOn !== suspensionId) fail("stale_suspension");
        const notifications = await deliver(store, { ref, ownerKey, decisions: next.decisions });
        const answer = await review({ ...waiting, ...notifications });
        // Bind the response to exactly the observed round. decide rechecks the ledger before unpark.
        const { responder, approved, perCall } = answer;
        const decision: ApprovalAnswer = approved === undefined
          ? { responder, perCall: perCall ?? {} } : { responder, approved, perCall };
        result = await decide({ ...run, ...scope, ...decision, suspensionId });
      }
      return result;
    },
  };
}
