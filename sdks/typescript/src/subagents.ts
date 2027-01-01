import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { archiveStore } from "./archive.js";
import { childRunsPending } from "./attachments.js";
import { DecisionArchiveError, driveRun } from "./driver.js";
import type { RunEvent } from "./events.js";
import type { AgentDefinition, AgentSpec } from "./facade.js";
import {
  hostPlanSubagent, type AgentStore, type BlobStore, type ChildApprovalClaim,
  type ChildPhase, type SavedDelegations, type StoredChild, type SubagentBudget, type SubagentPlans,
} from "./native.js";
import { ToolRegistry, tool } from "./tools.js";
import type {
  ApprovalInput,
  ApprovalRequestItem,
  DelegationPolicy,
  HostControlCommand,
  LeaseToken,
  MemoryProposalDecision,
  PreparedRequest,
  RunConfig,
  RunLineage,
  RunOutcome,
  RunSnapshot,
  SubagentContextMode,
  SuspensionResolution,
  ToolDef,
  TurnMessage,
} from "./types.js";

function unwrapChildSpec(agent: AgentDefinition | AgentSpec): { id: string; spec: AgentSpec } {
  if ("spec" in agent) {
    return { id: agent.id, spec: { ...agent.spec, id: agent.id } };
  }
  return { id: agent.id ?? "subagent", spec: { ...agent, id: agent.id ?? "subagent" } };
}

/** Removing the last registered agent must still validate a pending delegation. */
export function hasDelegations(snapshot: unknown): boolean {
  const config = (snapshot as { config?: { tools?: { name: string }[] } })?.config;
  return Boolean(config?.tools?.some(tool => tool.name === "spawn_agent"));
}

export interface SubagentCoordinatorOptions {
  /** Archive the parent's child admissions and settlements in `store`; see `AgentSpec.archive`. */
  archive?: boolean;
  agents: Array<AgentDefinition | AgentSpec>;
  parentRunId: string;
  parentAgentId: string;
  tenantId?: string;
  groupId?: string;
  depth?: number;
  tainted?: boolean;
  store?: AgentStore;
  blobStore?: BlobStore;
  onEvent?: (event: RunEvent) => void;
  parentSignal?: AbortSignal;
  /** Losing the parent's lease revokes execution, without passing lease release rights to the child. */
  leaseSignal?: AbortSignal;
  /** Stop the parent as soon as the Store fences one of its children. */
  onLeaseLost?: (err: unknown) => void;
  parentLease?: LeaseToken;
  /** Workers and runAgent use persistence when a Store is configured. */
  persistByDefault?: boolean;
  /** Only the leased root parks. A dispatch is already executing its recorded calls. */
  workerWaitMode?: "parent" | "dispatch";
  delegation?: DelegationPolicy;
  now?: () => number;
}

export interface ChildRunRecord {
  runId: string;
  agentId: string;
  parentCallId: string;
  status: ChildPhase;
  output?: string;
  error?: string;
  usage?: Record<string, unknown>;
  history: TurnMessage[];
  snapshot?: unknown;
  suspensionId?: string;
  approvalRequests?: ApprovalRequestItem[];
  /** Retained until either resume or cancellation consumes the approval in the Store. */
  pendingClaim?: ChildApprovalClaim;
  background: boolean;
  abortController: AbortController;
  promise?: Promise<Record<string, unknown>>;
  /**
   * The child run processed untrusted content. Its output carries that taint back to whichever
   * run reads it (INV-11): the coordination tools and `[SUBAGENT_EVENT]` notices mark the parent.
   * A follow-up (`send_to_agent`) inherits it, and a resume restates it.
   */
  tainted?: boolean;
  /** Goal and starting history of this run, kept so a resumed run can rebuild its history. */
  goal?: string;
  startHistory?: TurnMessage[];
  delegation?: SubagentPlans["delegation"];
  tokenGrant?: number;
}

type Allocation = SubagentPlans["batch"]["entries"][number] & { batch: number };
type ParentFrame = Pick<PreparedRequest, "turns" | "state_turn"> & { turn?: number };
type NoticeSlot = { batch: number; index: number; command?: HostControlCommand };

const DURABLE_CHILD_PROMPT = "You are a helpful assistant.";

/** Only stable, serializable execution privileges enter a delegation's digest. */
function executionContract(spec: AgentSpec): Record<string, unknown> {
  const policy = spec.subagentPolicy;
  return {
    governance: spec.governance, system_prompt: spec.systemPrompt ?? DURABLE_CHILD_PROMPT, taint_guard: spec.taintGuard,
    memory_policy: policy?.memoryPolicy, allow_memory_writes: policy?.allowMemoryWrites,
    can_spawn_subagents: policy?.canSpawnSubagents,
    tools: (spec.tools ?? []).map(def => ({
      name: def.schema.name, parameters: def.schema.parameters, trust_tier: def.trustTier,
      side_effect: def.sideEffect, sensitive: Boolean(def.sensitive), taint_guard_exempt: Boolean(def.taintGuardExempt),
      ...(def.businessKey && { business_key: true }),
    })),
  };
}

export function waitContracts(agents: Array<AgentDefinition | AgentSpec>) {
  return Object.fromEntries(agents.map(unwrapChildSpec).map(({ id, spec }) =>
    [id, hostPlanSubagent({ op: "contract", contract: executionContract(spec) }).digest] as const));
}

type QueuedChild = SubagentPlans["delegation"] & { token_grant?: number };
type ChildDriveMode = Parameters<typeof driveRun>[1];

interface SpawnParams {
  agentId: string;
  prompt: string;
  parentCallId: string;
  runInBackground?: boolean;
  contextMode?: SubagentContextMode;
  artifactRefs?: string[];
}

interface ChildSnapshot {
  config: RunConfig;
  budget_used: NonNullable<RunOutcome["usage"]>;
}

/** A suspended child run to continue in place of starting a new one. */
interface ChildResume {
  snapshot: unknown;
  suspensionId: string;
  resolution: SuspensionResolution;
}

function active(phase: ChildPhase): boolean {
  return phase === "running" || phase === "settling" || phase === "cancelling";
}

// A consumer can edit its copy without changing what the next approver sees.
function childResult(result: Record<string, unknown>): Record<string, unknown> {
  return result.status === "suspended" ? structuredClone(result) : { ...result };
}

/** A stale claimant must not settle a different owner's run. */
class StaleChildClaim extends Error {}
class ChildAuthorityDenied extends Error {}
class ExecutionBusy extends Error {}

/** One FIFO queue for the entire tree. Hand the permit directly to a waiter
 * so a newer submission cannot take it between wakeup and continuation. */
class ExecutionPool {
  private readonly waiters: Array<() => void> = [];
  constructor(private available: number) {}

  async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        const index = this.waiters.indexOf(wake);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      this.waiters.push(wake);
      signal.addEventListener("abort", stop, { once: true });
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available++;
  }
}

class ExecutionPermit {
  private held = false;
  constructor(private pool: ExecutionPool) {}
  async acquire(signal: AbortSignal): Promise<void> {
    if (this.held) return;
    await this.pool.acquire(signal);
    this.held = true;
    signal.throwIfAborted();
  }
  release(): void {
    if (!this.held) return;
    this.held = false;
    this.pool.release();
  }
}

class RecoveredChild {
  constructor(readonly child: StoredChild) {}
}

function childResolution(requests: ApprovalRequestItem[], decision: ApprovalInput): SuspensionResolution {
  const { approved, responder, reason, perCall, abortTurnOnDeny, ...unknown } = decision;
  if (Object.keys(unknown).length) throw new Error("unknown child approval fields");
  const plan = hostPlanSubagent({
    op: "approval", requests,
    decision: { approved, responder, reason, per_call: perCall, abort_turn_on_deny: abortTurnOnDeny },
  });
  if (!plan.resolution) throw new Error(plan.error ?? "invalid_child_approval");
  return plan.resolution;
}

/** A host may never answer an approval after the parent has stopped. */
async function waitForApproval(
  request: () => ApprovalInput | Promise<ApprovalInput>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ApprovalInput> {
  signal.throwIfAborted();
  if (timeoutMs === 0) throw new Error("child_approval_timeout");
  let stop!: () => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    timer = setTimeout(() => reject(new Error("child_approval_timeout")), timeoutMs);
  });
  const started = performance.now();
  try {
    const result = await Promise.race([request(), cancelled]);
    // A synchronous callback can keep the event loop from servicing the timer.
    if (performance.now() - started >= timeoutMs) throw new Error("child_approval_timeout");
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

// Custom stores may attach metadata (e.g. bigint revisions) that is not JSON.
function promptMemory(doc: Record<string, unknown>) {
  return {
    id: String(doc.id ?? ""), slot: String(doc.slot ?? ""), name: String(doc.name ?? ""),
    summary: String(doc.summary ?? ""), pinned: Boolean(doc.pinned),
    body_markdown: doc.pinned ? String(doc.body_markdown ?? "") : "",
  };
}

function formatChildHistory(
  priorHistory: TurnMessage[],
  goal: string,
  lastTurns: TurnMessage[],
  finalOutput: string,
): TurnMessage[] {
  const suffix = lastTurns.slice(priorHistory.length);
  return [
    ...priorHistory,
    { role: "user", content: goal },
    ...suffix,
    { role: "assistant", content: finalOutput },
  ];
}

/**
 * Coordinates sub-agent runs spawned from a parent run:
 * - enforces depth, concurrency, run count, token budget, and taint propagation
 * - supports foreground (sync + sibling approval bubbling), background (`pollControl` notices), and resumable `send_to_agent`
 * - enforces tiered context (`isolated` | `inherit_summary` | `fork_prefix`) and memory policies
 */
export class SubagentCoordinator {
  private archiveFailure?: Error;

  private async archiveChild(record: ChildRunRecord, terminal?: {status: string; output?: string}) {
    if (!this.opts.archive) return;
    const store = archiveStore(this.opts.store, this.parentAgentId);
    if (this.archiveFailure) throw this.archiveFailure;
    try {
      await store.appendDecision!({
        tenant_id: this.tenantId, agent_id: this.parentAgentId, run_id: this.parentRunId,
        kind: terminal ? "child_settled" : "child_admitted",
        data: { child_run_id: record.runId, agent_id: record.agentId,
          ...(terminal ? { status: terminal.status, output: terminal.output ?? "",
            tokens_used: Number(record.usage?.total_tokens ?? 0) }
            : { parent_call_id: record.parentCallId, token_grant: record.tokenGrant ?? null }) },
      });
    } catch (err) {
      this.archiveFailure = new DecisionArchiveError(err);
      this.opts.onLeaseLost?.(this.archiveFailure);
      throw this.archiveFailure;
    }
  }

  checkArchive() {
    if (this.archiveFailure) throw this.archiveFailure;
  }
  public readonly groupId: string;
  public readonly tenantId: string;
  public readonly parentRunId: string;
  public readonly parentAgentId: string;
  public readonly depth: number;
  public tainted: boolean;
  public readonly durable: boolean;

  private readonly ownerId = randomUUID();
  private readonly handoff = new AbortController();
  private queued: QueuedChild[] = [];
  private restoring?: Promise<void>;
  private readonly agents = new Map<string, { id: string; spec: AgentSpec }>();
  private readonly children = new Map<string, ChildRunRecord>();
  private readonly pendingNotices: NoticeSlot[] = [];
  private readonly noticeSlots = new WeakMap<ChildRunRecord, NoticeSlot>();
  private readonly prepared = new Map<string, Allocation>();
  private batch = 0;
  private visibleBatch = 0;
  private noticeCursor = 0;
  private restoredCursor?: number;
  private readonly delegation: DelegationPolicy;
  private readonly nowFn: () => number;
  private frame: ParentFrame = { turns: [], state_turn: "" };
  private groupEnsured = false;
  private ensureGroupPromise: Promise<Record<string, unknown>> | null = null;
  private pool: ExecutionPool;
  private totalStarted = 0;
  private ledger: { budget: SubagentBudget; reserved: number; unfinished: number };
  private get budget() { return this.ledger.budget; }

  constructor(private readonly opts: SubagentCoordinatorOptions) {
    if (opts.workerWaitMode) {
      this.opts = { ...opts, leaseSignal: AbortSignal.any([this.handoff.signal, ...(opts.leaseSignal ? [opts.leaseSignal] : [])]) };
    }
    this.tenantId = opts.tenantId ?? "default";
    this.parentRunId = opts.parentRunId;
    this.parentAgentId = opts.parentAgentId;
    this.groupId = opts.groupId ?? `grp:${opts.parentRunId}`;
    this.depth = opts.depth ?? 0;
    this.tainted = Boolean(opts.tainted);
    this.delegation = opts.delegation ?? {};
    this.pool = new ExecutionPool(Math.max(1, this.delegation.maxConcurrent ?? 4));
    this.durable = Boolean(opts.store && (this.delegation.durableChildRuns ?? opts.persistByDefault));
    this.ledger = {
      budget: { max_tokens: this.delegation.maxTotalTokens, tokens_used: 0, cost_used_usd: 0 }, reserved: 0, unfinished: 0,
    };
    this.nowFn = opts.now ?? Date.now;
    for (const a of opts.agents) {
      const u = unwrapChildSpec(a);
      this.agents.set(u.id, u);
    }
  }

  /** Record latest parent `PreparedRequest` so `inherit_summary` / `fork_prefix` capture clean state. */
  recordParentRequest(req: ParentFrame): void {
    this.frame = { turn: req.turn, state_turn: req.state_turn, turns: structuredClone(req.turns) };
    this.visibleBatch = this.batch;
  }

  pending(name: string, callId: string, args: Record<string, unknown>) {
    if (!this.durable || this.opts.workerWaitMode !== "parent" || !this.opts.parentLease) return;
    const plan = hostPlanSubagent({
      op: "wait_pending", tenant_id: this.tenantId, run_id: this.parentRunId,
      call_id: callId, name, args, contracts: waitContracts(this.opts.agents),
    });
    if (plan) return childRunsPending({ childRunIds: plan[0], metadata: plan[1] });
  }

  /** Revoke local execution without terminally cancelling the persisted work. */
  handOff(): void {
    this.handoff.abort(new Error("child_wait_handoff"));
  }

  /** Persist the delivery boundary together with the parent state that observed it. */
  /** Delegation state a snapshot must carry because the Store has no row for it. */
  savedDelegations(): SavedDelegations | undefined {
    if (!this.durable) return undefined;
    return {
      delegation_cursor: this.noticeCursor,
      // A sibling waiting for its first permit has no durable row yet.
      delegation_pending: this.opts.workerWaitMode ? [...this.children.values()]
        .filter(c => c.background && active(c.status) && c.delegation)
        .map(c => ({ ...c.delegation!, token_grant: c.tokenGrant })) : [],
    };
  }

  /** No child row exists yet if the parent crashed just after checkpointing. */
  restoreParentContext(snapshot: unknown): void {
    const saved = snapshot as { config: RunConfig; turn: number; context: { turns: unknown[] }; settlement_state_turn?: string };
    hostPlanSubagent({ op: "archive_check", metadata: saved?.config?.host_metadata, enabled: Boolean(this.opts.archive) });
    const pending = saved?.config?.host_metadata?.delegation_pending;
    if (Array.isArray(pending) && pending.length) {
      if (!this.opts.workerWaitMode) throw new Error("durable_child_waits_disabled");
      this.queued = pending;
    }
    const cursor = saved?.config?.host_metadata?.delegation_cursor;
    if (typeof cursor === "number") this.restoredCursor = this.noticeCursor = this.visibleBatch = this.batch = cursor;
    if (saved?.settlement_state_turn == null) return;
    this.frame = { turn: saved.turn, ...hostPlanSubagent({
      op: "parent_context", turns: saved.context.turns, state_turn: saved.settlement_state_turn,
    }) };
  }

  /** Calculate all shares from one observation, before any sibling can settle. */
  async prepareBatch(calls: { id: string; name: string }[]): Promise<void> {
    if (!calls.some(call => call.name === "spawn_agent" || call.name === "send_to_agent")) return;
    await this.restoreChildren();
    const ids = new Set(calls.map(call => call.id));
    const saved = this.durable
      ? [...this.children.values()].find(child => ids.has(child.parentCallId))?.delegation?.request
      : undefined;
    const batch = typeof saved?.batch === "number" ? saved.batch : ++this.batch;
    const plan = await this.batchPlan(calls, saved?.batch_tokens as number | undefined);
    this.prepared.clear();
    for (const entry of plan.entries) this.prepared.set(entry.call_id, { ...entry, batch });
  }

  private async batchPlan(calls: { id: string; name: string }[], originalTokens?: number) {
    const group = await this.opts.store?.getRunGroup(this.tenantId, this.groupId);
    const tokens_reserved = Number(group?.tokens_reserved ?? this.ledger.reserved);
    const { budget } = hostPlanSubagent({
      op: "budget", budget: this.budget, tokens_reserved,
      group: group ? { max_tokens: group.max_total_tokens as number | null, tokens_used: Number(group.tokens_used) } : undefined,
    });
    return hostPlanSubagent({
      op: "batch", calls, tokens_reserved, tokens_used: budget.tokens_used, max_tokens: budget.max_tokens,
      max_tokens_per_child: this.delegation.maxTokensPerChild, batch_tokens: originalTokens,
    });
  }

  /** Latch taint monotonically when an already-active run becomes tainted mid-flight (INV-11). */
  markTainted(): void {
    this.tainted = true;
  }

  /** Whether any of these child runs ended tainted, so its output must taint the reader. */
  childrenTainted(runIds: Iterable<string>): boolean {
    for (const id of runIds) {
      if (this.children.get(id)?.tainted) return true;
    }
    return false;
  }

  private reserveNotice(record: ChildRunRecord, batch: number, index: number): void {
    if (!record.background) return;
    const slot = { batch, index };
    this.pendingNotices.push(slot);
    this.noticeSlots.set(record, slot);
  }

  private dropNotice(record: ChildRunRecord): void {
    const slot = this.noticeSlots.get(record);
    if (!slot) return;
    this.pendingNotices.splice(this.pendingNotices.indexOf(slot), 1);
    this.noticeSlots.delete(record);
  }

  private pushNotice(record: ChildRunRecord, detail: string): void {
    if (record.status === "running" || record.status === "settling" || record.status === "cancelling") return;
    const { text } = hostPlanSubagent({
      op: "notice", run_id: record.runId, agent_id: record.agentId, status: record.status, detail,
    });
    if (!this.noticeSlots.has(record)) this.reserveNotice(record, ++this.batch, 0);
    const slot = this.noticeSlots.get(record)!;
    slot.command = { cmd: "inject_notice", text, ...(record.tainted ? { tainted: true } : {}) };
    this.noticeSlots.delete(record);
  }

  /** A new submission cannot race its own tool result into the parent prompt. */
  drainVisibleNotices(): HostControlCommand[] {
    return this.drainNotices(this.visibleBatch);
  }

  drainNotices(throughBatch?: number): HostControlCommand[] {
    if (this.pendingNotices.length === 0) return [];
    this.pendingNotices.sort((a, b) => a.batch - b.batch || a.index - b.index);
    const { count } = hostPlanSubagent({
      op: "ready_prefix", through_batch: throughBatch,
      pending: this.pendingNotices.map(slot => ({ batch: slot.batch, ready: Boolean(slot.command) })),
    });
    const drained = this.pendingNotices.splice(0, count);
    if (count) this.noticeCursor = Math.max(this.noticeCursor, drained[count - 1].batch);
    return drained.map(slot => slot.command!);
  }

  listAvailableAgents(): Array<{ id: string; description: string }> {
    return [...this.agents.values()].map(({ id, spec }) => ({
      id,
      description: spec.description ?? spec.systemPrompt?.slice(0, 120) ?? "Specialized sub-agent.",
    }));
  }

  getChild(runId: string): ChildRunRecord | undefined {
    const record = this.children.get(runId);
    if (!record) return undefined;
    return {
      ...record,
      history: structuredClone(record.history),
      startHistory: structuredClone(record.startHistory),
      usage: structuredClone(record.usage),
      snapshot: structuredClone(record.snapshot),
      approvalRequests: structuredClone(record.approvalRequests),
      pendingClaim: structuredClone(record.pendingClaim),
      delegation: structuredClone(record.delegation),
      promise: record.promise?.then(childResult),
    };
  }

  private requestCancel(rec: ChildRunRecord, reason: string, notify: boolean): boolean {
    const plan = hostPlanSubagent({ op: "transition", phase: rec.status, event: "cancel" });
    if (plan.phase === rec.status) return false;
    rec.status = plan.phase;
    if (plan.cancelled) {
      // A parked run has no driver left to settle it.
      rec.promise = this.settleChildRun(rec, { runId: rec.runId, status: "cancelled", reason }, [], notify);
    } else {
      rec.abortController.abort(reason);
    }
    return true;
  }

  /** Request cancellation and drain the owners, including any Store writes already in progress. */
  async cancelAll(reason = "parent_cancelled"): Promise<void> {
    const pending = new Map<string, Promise<Record<string, unknown>>>();
    for (const rec of this.children.values()) {
      if (reason === "parent_suspended" && this.durable && this.delegation.durableChildRuns && rec.status === "suspended") continue;
      this.requestCancel(rec, reason, false);
      if (active(rec.status) && rec.promise) pending.set(rec.runId, rec.promise);
    }
    if (!pending.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = Promise.allSettled([...pending].map(([id, p]) => p.finally(() => pending.delete(id))));
      const results = await Promise.race([
        drained,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`child_drain_timeout: ${[...pending.keys()].sort().join(", ")}`)), 5000);
        }),
      ]);
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        if (String(result.value.error).startsWith("child_settlement_failed:")) throw new Error(String(result.value.error));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async authority(record: ChildRunRecord, claim?: ChildApprovalClaim, resume?: Record<string, unknown>,
    execution?: "yield" | "acquire") {
    const auth = await this.opts.store!.childRunAuthority({
      tenant_id: this.tenantId, group_id: this.groupId, run_id: record.runId, now_ms: this.nowFn(), claim,
      execution, resume: this.durable || resume?.cancel ? resume : undefined,
      ...(this.durable && { owner_id: this.ownerId }),
    });
    if (auth.tainted) record.tainted = true;
    return auth;
  }

  private checkFence(error: unknown): void {
    if (this.opts.parentLease && /fencing rejected|stale_child_owner/i.test(String(error))) {
      this.opts.onLeaseLost?.(error);
    }
  }

  private checkContract(record: ChildRunRecord): void {
    const agent = this.agents.get(record.agentId);
    if (!agent || record.delegation?.request.contract_digest !== hostPlanSubagent({
      op: "contract", contract: executionContract(agent.spec),
    }).digest) throw new Error("child_contract_changed");
  }

  private async checkExecution(record: ChildRunRecord, claim?: ChildApprovalClaim, resume?: Record<string, unknown>,
    execution?: "yield" | "acquire" | "waiting"): Promise<boolean> {
    this.opts.leaseSignal?.throwIfAborted();
    if (!this.opts.store) {
      if (claim) record.pendingClaim = undefined;
      return Boolean(record.tainted);
    }
    const auth = await this.authority(record, claim, resume, execution === "waiting" ? undefined : execution).catch(err => {
      this.checkFence(err);
      // A failed claim reply may hide a committed claim. Never consume it twice.
      if (claim) {
        const lost = new StaleChildClaim(`child_authority_lost: ${String(err)}`);
        if (this.durable) this.opts.onLeaseLost?.(lost);
        throw lost;
      }
      throw err;
    });
    this.opts.leaseSignal?.throwIfAborted();
    if (auth.status === "busy") throw new ExecutionBusy();
    if (claim) record.pendingClaim = undefined;
    if (execution === "yield" || execution === "waiting") {
      if (auth.status === "waiting") return auth.tainted;
      if (auth.status === "running") throw new ChildAuthorityDenied("child_execution_not_yielded");
    }
    switch (auth.status) {
      case "running": return auth.tainted;
      case "cancelled": throw new ChildAuthorityDenied("group_cancelled");
      case "expired": throw new ChildAuthorityDenied("child_approval_expired");
      default: throw new StaleChildClaim("stale_child_approval");
    }
  }

  /** Account once, including a cancelled suspension. Only the idempotent store write can be retried. */
  private async completeChild(record: ChildRunRecord, outcome: RunOutcome, lastTurns: TurnMessage[]): Promise<RunOutcome> {
    const tokens = Number(record.usage?.total_tokens ?? 0);
    let estimate: number | null = 0;
    if (this.delegation.estimateCostUsd && record.usage) {
      try {
        const value = this.delegation.estimateCostUsd(record.usage);
        estimate = Number.isFinite(value) ? value : null;
      } catch {
        estimate = null;
      }
    }
    const plan = hostPlanSubagent({
      op: "settlement", budget: this.budget, tokens_used: tokens, estimate, token_grant: record.tokenGrant,
      status: outcome.status, reason: outcome.reason,
    });
    this.ledger.budget = plan.budget;
    if (!this.opts.store) {
      this.ledger.reserved -= record.tokenGrant ?? 0;
      this.ledger.unfinished--;
    }
    if (plan.suppress_output) {
      outcome = { runId: record.runId, status: plan.status, reason: plan.reason };
    }
    if (outcome.status === "completed") {
      record.history = formatChildHistory(record.startHistory ?? [], record.goal ?? "", lastTurns, outcome.output ?? "");
    }
    const store = this.opts.store;
    if (!store) return outcome;
    const cmd = {
      tenant_id: this.tenantId,
      run_id: record.runId,
      status: outcome.status,
      ...(this.durable && { owner_id: this.ownerId }),
      output_json: {
        output: outcome.output ?? "", reason: outcome.reason,
        ...(this.durable && { usage: record.usage, tainted: Boolean(record.tainted),
          history: outcome.status === "completed" ? record.history : [] }),
      },
      tokens_used: tokens,
      cost_used_usd: plan.cost_used_usd,
      lease: null,
      acked_inbox_ids: [],
      now_ms: this.nowFn(),
    };
    // The first write may have committed before its acknowledgement was lost.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await store.completeRun(cmd);
        break;
      } catch (err) {
        this.checkFence(err);
        this.opts.leaseSignal?.throwIfAborted();
        if (attempt === 1) {
          const reason = `child_settlement_failed: ${record.runId}: ${err instanceof Error ? err.message : String(err)}`;
          if (this.durable) this.opts.onLeaseLost?.(new Error(reason));
          return { runId: record.runId, status: "failed", reason };
        }
      }
    }
    // Cancellation can commit between the last execution check and completeRun.
    // The first durable terminal result wins, including after a lost acknowledgement.
    const { status } = await this.authority(record);
    const publish = hostPlanSubagent({ op: "publish", status: outcome.status, stored_status: status });
    if (publish.error) throw new Error(publish.error);
    if (publish.reason) return { runId: record.runId, status: publish.status, reason: publish.reason };
    return outcome;
  }

  /** A different host may hold the last permit. A busy response leaves the
   * approval intact and the local queue free for a recovering descendant. */
  private async reenter(record: ChildRunRecord, permit: ExecutionPermit, signal: AbortSignal,
    claim?: ChildApprovalClaim, resume?: Record<string, unknown>): Promise<boolean> {
    for (;;) {
      await permit.acquire(signal);
      this.checkContract(record);
      if (this.tainted) record.tainted = true;
      try {
        await this.checkExecution(record, claim, resume, claim ? undefined : "acquire");
        return Boolean(record.tainted);
      } catch (err) {
        if (!(err instanceof ExecutionBusy)) throw err;
        permit.release();
        await delay(10, undefined, { signal });
      }
    }
  }

  /** Restore the original drives once, before new parent calls can race their admission. */
  async restoreChildren(): Promise<void> {
    if (!this.durable) return;
    this.restoring ??= this.restoreIndex();
    return this.restoring;
  }

  /** Reject a changed descendant before a parent can be taken over and settled without it. */
  private async validateContracts(
    children: StoredChild[], agents: Map<string, { spec: AgentSpec }>, seen = new Set<string>(),
  ): Promise<void> {
    for (const child of children) {
      if (!["running", "suspended"].includes(child.status)) continue;
      const spec = agents.get(child.agent_id)?.spec;
      if (seen.has(child.run_id) || !spec ||
          hostPlanSubagent({ op: "contract", contract: executionContract(spec) }).digest !== child.request.contract_digest) {
        throw new Error("child_contract_changed");
      }
      seen.add(child.run_id);
      const saved = child.suspension?.snapshot ?? (!spec.archive
        ? (await this.opts.store!.loadRunCheckpoint(this.tenantId, child.run_id))?.snapshot : undefined);
      if (saved) hostPlanSubagent({ op: "archive_check", metadata: (saved as ChildSnapshot).config?.host_metadata,
        enabled: Boolean(spec.archive) });
      const descendants = await this.opts.store!.listChildRuns({
        tenant_id: this.tenantId, group_id: this.groupId, parent_run_id: child.run_id,
      });
      if (descendants.length) {
        const nested = (spec.subagents ?? []).map(unwrapChildSpec);
        await this.validateContracts(descendants, new Map(nested.map(agent => [agent.id, agent])), seen);
      }
    }
  }

  private admit(background: boolean) {
    return hostPlanSubagent({
      op: "admission",
      depth: this.depth,
      max_depth: this.delegation.maxDepth,
      started: this.totalStarted,
      max_total_runs: this.delegation.maxTotalRuns,
      background,
      allow_background: this.delegation.allowBackground,
    });
  }

  private async restoreIndex(): Promise<void> {
    const children = await this.opts.store!.listChildRuns({
      tenant_id: this.tenantId, group_id: this.groupId, parent_run_id: this.parentRunId,
    });
    await this.validateContracts(children, this.agents);
    this.totalStarted = children.length;
    const order = hostPlanSubagent({
      op: "restore_order", cursor: this.restoredCursor,
      slots: children.map(({ request }) => [request.batch as number | undefined, request.index as number | undefined]),
    });
    this.batch = Math.max(this.batch, order.last_batch);
    if (children.length) {
      const group = await this.opts.store!.getRunGroup(this.tenantId, this.groupId);
      if (group?.tainted) this.markTainted();
      this.budget.tokens_used = Number(group?.tokens_used ?? 0);
      this.budget.cost_used_usd = Number(group?.cost_used_usd ?? 0);
    }
    for (const { row, replay } of order.entries) {
      const child = children[row];
      this.opts.leaseSignal?.throwIfAborted();
      const record: ChildRunRecord = {
        runId: child.run_id, agentId: child.agent_id, parentCallId: String(child.request.parent_call_id),
        status: "running", history: [], tainted: child.tainted, background: Boolean(child.request.background),
        abortController: new AbortController(),
        tokenGrant: child.token_grant,
        delegation: { run_id: child.run_id, input_digest: child.input_digest, request: child.request },
      };
      this.children.set(record.runId, record);
      if (child.status === "running" || child.status === "suspended") {
        const slot = await this.acquire(record);
        if (slot.Busy) {
          record.status = "failed";
          record.error = "child_busy";
          record.promise = Promise.resolve({ status: "error", error: "child_busy", child_run_id: record.runId });
          continue;
        }
        if (!slot.Recovered) throw new Error("missing_child_delegation");
        record.promise = this.recover(record, slot.Recovered.child, replay);
      } else {
        record.promise = this.recover(record, child, replay);
      }
    }
    for (const { run_id, request, input_digest, token_grant } of this.queued) {
      const spec = this.agents.get(String(request.agent_id))?.spec;
      if (!hostPlanSubagent({
        op: "wait_queued", tenant_id: this.tenantId, parent_run_id: this.parentRunId,
        item: { run_id, request, input_digest }, existing_digest: this.children.get(run_id)?.delegation?.input_digest,
        contract: spec && executionContract(spec),
      })) continue;
      const record: ChildRunRecord = {
        runId: run_id, agentId: String(request.agent_id), parentCallId: String(request.parent_call_id),
        status: "running", history: [], background: true, abortController: new AbortController(),
        tokenGrant: token_grant, delegation: { run_id, request, input_digest },
      };
      const admission = this.admit(true);
      if (admission.error) throw new Error(admission.error);
      this.totalStarted = admission.started;
      this.batch = Math.max(this.batch, Number(request.batch ?? 0));
      this.children.set(run_id, record);
      this.reserveNotice(record, Number(request.batch), Number(request.index ?? 0));
      record.promise = this.executeChildRun({
        spec: this.agents.get(record.agentId)!.spec, childRunId: run_id, parentCallId: record.parentCallId,
        goal: String(request.goal), priorHistory: request.history as TurnMessage[],
        contextMode: request.context_mode as SubagentContextMode, artifactRefs: request.artifact_refs as string[],
        background: true, record,
      });
    }
  }

  private acquire(record: ChildRunRecord) {
    return this.opts.store!.acquireGroupSlot({
      tenant_id: this.tenantId, group_id: this.groupId, run_id: record.runId,
      agent_id: record.agentId, parent_run_id: this.parentRunId, parent_lease: this.opts.parentLease,
      spawn_depth: this.depth + 1, parent_tainted: Boolean(record.tainted || this.tainted), now_ms: this.nowFn(),
      ...(record.tokenGrant != null && { token_grant: record.tokenGrant }),
      ...(this.durable && record.delegation && {
        delegation: { owner_id: this.ownerId, request: record.delegation.request },
        input_digest: record.delegation.input_digest,
      }),
    }).catch(async err => {
      this.checkFence(err);
      if (this.durable && this.opts.parentLease && !this.opts.leaseSignal?.aborted) {
        // A transport error can arrive after admission committed. A normal
        // quota rejection creates no row and remains a local tool result.
        const children = await this.opts.store!.listChildRuns({
          tenant_id: this.tenantId, group_id: this.groupId, parent_run_id: this.parentRunId,
        }).catch(() => null);
        if (!children || children.some(child => child.run_id === record.runId &&
            child.input_digest === record.delegation?.input_digest)) {
          this.opts.onLeaseLost?.(new Error(`child_admission_unconfirmed: ${String(err)}`));
        }
      }
      throw err;
    });
  }

  private async recover(record: ChildRunRecord, child: StoredChild, replay = false): Promise<Record<string, unknown>> {
    const { request, suspension, resume } = child;
    record.tokenGrant = child.token_grant;
    if (this.opts.archive) await this.archiveChild(record);
    if (record.background && (replay || child.status === "running" || (suspension && this.delegation.onChildApproval))) {
      if (!this.noticeSlots.has(record)) this.reserveNotice(record, Number(request.batch ?? ++this.batch), Number(request.index ?? 0));
    }
    const output = child.output_json as {
      output?: string; reason?: string; usage?: Record<string, unknown>; history?: TurnMessage[]; tainted?: boolean;
    } | null;
    record.tainted = Boolean(record.tainted || child.tainted || output?.tainted);
    record.goal = String(request.goal);
    record.startHistory = (request.history ?? []) as TurnMessage[];
    record.delegation = { run_id: child.run_id, input_digest: child.input_digest, request };
    const ids = { child_run_id: record.runId, agent_id: record.agentId };
    if (child.status === "completed" || child.status === "failed" || child.status === "cancelled") {
      record.status = child.status;
      record.usage = output?.usage;
      if (this.opts.archive) await this.archiveChild(record, {status: child.status, output: output?.output});
      if (child.status === "completed") {
        record.output = output?.output ?? "";
        record.history = output?.history ?? [];
        if (this.noticeSlots.has(record)) this.pushNotice(record, record.output);
        return { ...ids, status: record.status, output: record.output, usage: record.usage };
      }
      record.error = output?.reason ?? (child.status === "cancelled" ? "group_cancelled" : child.status);
      if (this.noticeSlots.has(record)) this.pushNotice(record, record.error);
      return { ...ids, status: record.status, error: record.error, output: output?.output || undefined };
    }
    if (suspension) {
      record.usage = (suspension.snapshot as ChildSnapshot).budget_used;
      if (resume?.cancel) {
        return this.settleChildRun(record, { runId: record.runId, status: "cancelled", reason: String(resume.cancel) });
      }
      if (!resume && suspension.kind.kind === "approval") {
        record.pendingClaim = { suspension_id: suspension.suspension_id, requests: suspension.kind.requests };
      }
      if (!hostPlanSubagent({
        op: "recovery", status: child.status, approval: suspension.kind.kind === "approval",
        has_handler: Boolean(this.delegation.onChildApproval),
      }).needs_driver) {
        return this.settleChildRun(record, {
          runId: record.runId, status: "suspended", snapshot: suspension.snapshot as RunSnapshot,
          suspensionId: suspension.suspension_id, suspensionKind: suspension.kind,
        }, [], replay);
      }
    }
    return this.executeChildRun({
      spec: this.agents.get(record.agentId)!.spec, childRunId: record.runId, parentCallId: record.parentCallId,
      goal: record.goal, priorHistory: record.startHistory, contextMode: request.context_mode as SubagentContextMode,
      artifactRefs: request.artifact_refs as string[], background: record.background, record, recovered: child,
    });
  }

  private async ensureGroup(): Promise<Record<string, unknown> | undefined> {
    const store = this.opts.store;
    if (!store) return;
    if (this.groupEnsured) {
      if (this.budget.max_tokens == null) return;
      const group = await store.getRunGroup(this.tenantId, this.groupId);
      if (!group) throw new Error(`Run group '${this.groupId}' not found`);
      return group;
    }
    if (!this.ensureGroupPromise) {
      this.ensureGroupPromise = (async () => {
        let group = await store.getRunGroup(this.tenantId, this.groupId);
        if (!group) {
          try {
            group = await store.createRunGroup({
              tenant_id: this.tenantId,
              group_id: this.groupId,
              root_agent_id: this.parentAgentId,
              max_total_runs: this.delegation.maxTotalRuns ?? null,
              max_concurrent: Math.max(1, this.delegation.maxConcurrent ?? 4),
              max_unfinished: this.delegation.maxUnfinished,
              max_spawn_depth: Math.max(1, this.delegation.maxDepth ?? 3),
              max_total_tokens: this.delegation.maxTotalTokens ?? null,
              max_total_cost_usd: this.delegation.maxTotalCostUsd ?? null,
              tainted: this.tainted,
              now_ms: this.nowFn(),
            });
          } catch (err) {
            group = await store.getRunGroup(this.tenantId, this.groupId);
            if (!group) throw err;
          }
        }
        this.groupEnsured = true;
        return group;
      })().finally(() => {
        this.ensureGroupPromise = null;
      });
    }
    return this.ensureGroupPromise;
  }

  private async planBudget(record: ChildRunRecord, snapshot?: ChildSnapshot): Promise<SubagentPlans["budget"]> {
    const group = this.opts.store ? await this.ensureGroup() : undefined;
    // Take the local counters after I/O and update them without yielding to a sibling.
    const plan = hostPlanSubagent({
      op: "budget",
      budget: this.budget,
      token_grant: record.tokenGrant, tokens_reserved: Number(group?.tokens_reserved ?? this.ledger.reserved),
      max_total_cost_usd: this.delegation.maxTotalCostUsd,
      group: group && {
        max_tokens: group.max_total_tokens == null ? null : Number(group.max_total_tokens),
        tokens_used: Number(group.tokens_used ?? 0),
      },
      resume: snapshot && {
        max_tokens: snapshot.config.budget?.max_tokens,
        tokens_used: Number(snapshot.budget_used.total_tokens),
      },
    });
    this.ledger.budget = plan.budget;
    return plan;
  }

  private async loadChildKnowledge(agentId: string, context: SubagentPlans["context"], artifactRefs: string[], frozenSummary?: string) {
    const store = this.opts.store;
    const summary = context.inherit_summary ? frozenSummary : undefined;
    const own = store && context.read_own ? await store.listMemoryDocuments(this.tenantId, agentId) : [];
    const shared = store && context.shared_id !== null
      ? await store.listMemoryDocuments(this.tenantId, context.shared_id)
      : [];
    return hostPlanSubagent({
      op: "knowledge", parent_summary: summary, artifact_refs: artifactRefs,
      own: own.map(promptMemory), shared: shared.map(promptMemory), index_memory: context.read_own,
    });
  }

  private async executeChildRun(params: {
    spec: AgentSpec;
    childRunId: string;
    parentCallId: string;
    goal: string;
    priorHistory?: TurnMessage[];
    contextMode: SubagentContextMode;
    artifactRefs: string[];
    background: boolean;
    record: ChildRunRecord;
    /** Continue this suspended run instead of starting it: admission and context are already settled. */
    resume?: ChildResume;
    recovered?: StoredChild;
  }): Promise<Record<string, unknown>> {
    const { spec, childRunId, parentCallId, goal, contextMode, artifactRefs, background, record, resume } = params;
    const childId = spec.id ?? "subagent";
    const childDepth = this.depth + 1;
    const policy = spec.subagentPolicy ?? {};

    const signal = AbortSignal.any([
      record.abortController.signal,
      ...(this.opts.parentSignal ? [this.opts.parentSignal] : []),
      ...(this.opts.leaseSignal ? [this.opts.leaseSignal] : []),
    ]);

    const { recovered } = params;
    const entry = hostPlanSubagent({
      op: "child_entry", resume: Boolean(resume),
      recovered: recovered ? {
        status: recovered.status, execution_yielded: Boolean(recovered.execution_yielded),
        suspended: Boolean(recovered.suspension),
        command: !recovered.resume ? null : "cancel" in recovered.resume ? "cancel" : "resolution",
      } : null,
    });
    // A resume keeps the original admission. Every admitted run needs exactly one settlement.
    let admitted = !entry.admit;
    const permit = new ExecutionPermit(this.pool);

    try {
      if (entry.permit_first) await permit.acquire(signal);
      this.opts.leaseSignal?.throwIfAborted();
      this.checkContract(record);
      const parentTainted = this.tainted;
      const historyTainted = Boolean(record.tainted);
      record.tainted = parentTainted || historyTainted;
      let groupTainted = false;
      let remainingTokens: number | undefined;
      // An admitted, interrupted child retains its slot and checkpoint. A
      // process can also exit between admission and its very first checkpoint.
      const checkpoint = entry.source === "stored"
        ? await this.opts.store!.loadRunCheckpoint(this.tenantId, childRunId) : null;
      // A stored run without a checkpoint starts again from its request.
      const fresh = entry.source === "start" || entry.source === "stored" && !checkpoint;
      if (checkpoint) {
        record.usage = (checkpoint.snapshot as ChildSnapshot).budget_used;
        groupTainted = checkpoint.tainted;
      }
      if (fresh) {
        signal.throwIfAborted();
        const plan = await this.planBudget(record);
        signal.throwIfAborted();
        this.opts.leaseSignal?.throwIfAborted();
        remainingTokens = plan.max_tokens ?? undefined;
        const reservation = !this.opts.store ? hostPlanSubagent({
          op: "local_reservation", runs_active: this.ledger.unfinished, max_unfinished: this.delegation.maxUnfinished,
          max_tokens: this.budget.max_tokens, tokens_used: this.budget.tokens_used,
          tokens_reserved: this.ledger.reserved, token_grant: record.tokenGrant,
        }) : undefined;
        const rejection = plan.error ?? reservation?.error;
        if (rejection) {
          if (!entry.admit) throw new Error(rejection);
          if (rejection === "max_unfinished_exceeded") this.totalStarted--;
          record.status = "failed";
          record.error = rejection;
          if (background) {
            this.pushNotice(record, rejection);
          }
          return { status: "error", child_run_id: childRunId, agent_id: childId, error: rejection };
        }

        if (reservation) {
          this.ledger.reserved += reservation.token_grant ?? 0;
          this.ledger.unfinished++;
        }
        if (this.opts.store && entry.admit) {
          const slot = await this.acquire(record);
          if (slot.Recovered) throw new RecoveredChild(slot.Recovered.child);
          if (slot.Busy) {
            this.dropNotice(record);
            record.status = "failed";
            record.error = "child_busy";
            return { status: "error", error: record.error, child_run_id: record.runId };
          }
          if (!slot.Admitted) throw new Error("invalid_child_admission");
          groupTainted = Boolean(slot.Admitted.tainted);
          record.tokenGrant = slot.Admitted.token_grant ?? record.tokenGrant;
          remainingTokens = record.tokenGrant ?? remainingTokens;
        }
        if (!recovered && this.opts.archive) await this.archiveChild(record);
        admitted = true;
      }

      const context = hostPlanSubagent({
        op: "context",
        policy: {
          context_mode: contextMode, memory_policy: policy.memoryPolicy,
          allow_memory_writes: policy.allowMemoryWrites, can_spawn_subagents: policy.canSpawnSubagents,
        },
        parent_agent_id: this.parentAgentId,
        shared_memory_agent_id: this.delegation.sharedMemoryAgentId,
        has_store: Boolean(this.opts.store),
        parent_tainted: parentTainted,
        history_tainted: historyTainted,
        group_tainted: groupTainted,
        depth: this.depth,
        max_depth: this.delegation.maxDepth,
      });
      const childTainted = context.tainted;
      record.tainted = childTainted;
      signal.throwIfAborted();
      let startHistory: TurnMessage[];
      let knowledge: SubagentPlans["knowledge"] | undefined;
      if (!fresh) {
        startHistory = record.startHistory ?? [];
      } else {
        startHistory = params.priorHistory ?? [];
        knowledge = await this.loadChildKnowledge(childId, context, artifactRefs,
          record.delegation?.request.summary as string | undefined);
        record.goal = goal;
        record.startHistory = startHistory;
      }

      let nestedCoordinator: SubagentCoordinator | undefined;
      let childTools = [...(spec.tools ?? [])];
      const saved = checkpoint?.snapshot ?? recovered?.suspension?.snapshot ?? resume?.snapshot;
      if ((context.can_spawn && spec.subagents?.length) || hasDelegations(saved)) {
        nestedCoordinator = new SubagentCoordinator({
          archive: spec.archive,
          agents: context.can_spawn ? spec.subagents ?? [] : [],
          parentRunId: childRunId,
          parentAgentId: childId,
          tenantId: this.tenantId,
          groupId: this.groupId,
          depth: childDepth,
          tainted: childTainted,
          store: this.opts.store,
          blobStore: this.opts.blobStore,
          onEvent: this.opts.onEvent,
          parentSignal: signal,
          leaseSignal: this.opts.leaseSignal,
          onLeaseLost: this.opts.onLeaseLost,
          parentLease: this.opts.parentLease,
          persistByDefault: this.durable,
          delegation: this.delegation,
          now: this.nowFn,
        });
        nestedCoordinator.pool = this.pool;
        if (!this.opts.store) nestedCoordinator.ledger = this.ledger;
        childTools = [...childTools, ...createSubagentTools(nestedCoordinator)];
      }
      const registry = new ToolRegistry(childTools);

      const lineage: RunLineage = {
        groupId: this.groupId,
        parentRunId: this.parentRunId,
        parentCallId,
        depth: childDepth,
        agentId: childId,
      };

      let lastChildTurns: TurnMessage[] = [...startHistory];
      const forwardedOnEvent = (ev: RunEvent) => {
        const withLin: RunEvent = ev.lineage ? ev : { ...ev, lineage };
        spec.onEvent?.(withLin);
        if (this.opts.onEvent && this.opts.onEvent !== spec.onEvent) {
          this.opts.onEvent(withLin);
        }
      };

      const memoryProposalGuard = childTainted
        ? async (): Promise<MemoryProposalDecision> => ({
            accepted: false,
            message: "tainted subagent cannot propose persistent memory",
          })
        : spec.onMemoryProposal;

      const mergedPollControl = nestedCoordinator
        ? async (info: { runId: string; turn: number }) => {
            const userCmds = spec.pollControl ? (await spec.pollControl(info)) ?? [] : [];
            return [...userCmds, ...nestedCoordinator.drainVisibleNotices()];
          }
        : spec.pollControl;

      const childCtx = {
        coordinator: nestedCoordinator,
        tenantId: this.tenantId,
        agentId: childId,
        runId: childRunId,
        provider: spec.model,
        recovery: spec.recovery,
        archive: spec.archive,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: spec.riskClassifier,
        riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
        taintGuard: spec.taintGuard,
        defaultToolTimeoutMs: spec.defaultToolTimeoutMs,
        maxRunWallMs: spec.maxRunWallMs,
        onEvent: this.opts.onEvent || spec.onEvent ? forwardedOnEvent : undefined,
        triggerTrust: childTainted ? ("untrusted_external" as const) : ("trusted" as const),
        tainted: childTainted,
        inlineLimitBytes: spec.inlineLimitBytes,
        pollControl: mergedPollControl,
        onMemoryProposal: memoryProposalGuard,
        sharedMemoryAgentId: context.shared_id ?? undefined,
        lineage,
        onPreparedRequest: (req: PreparedRequest) => {
          lastChildTurns = req.turns;
          nestedCoordinator?.recordParentRequest(req);
        },
        now: this.nowFn,
        cancelSignal: signal,
        signal: this.opts.leaseSignal,
        childOwnerId: this.durable ? this.ownerId : undefined,
        beforeLeaseRelease: nestedCoordinator && this.durable
          ? () => nestedCoordinator!.cancelAll("parent_finished") : undefined,
        checkChildExecution: (waiting?: boolean) =>
          this.checkExecution(record, undefined, undefined, waiting ? "waiting" : undefined),
        yieldToChildren: nestedCoordinator ? async () => {
          const tainted = await this.checkExecution(record, undefined, undefined, "yield");
          permit.release();
          return tainted;
        } : undefined,
        reenterAfterChildren: (batch: AbortSignal) =>
          this.reenter(record, permit, AbortSignal.any([signal, batch])),
        onInterruptedUsage: (usage: Record<string, unknown>) => { record.usage = usage; },
      };

      let mode: ChildDriveMode;
      if (checkpoint) {
        mode = { mode: "checkpoint", snapshot: checkpoint.snapshot };
      } else if (recovered?.suspension) {
        const suspension = recovered.suspension;
        const resolution = entry.source === "resume" ? recovered.resume!.resolution
          : await this.requestDecision(record, suspension.suspension_id, signal);
        mode = { mode: "resume", snapshot: suspension.snapshot, input: {
          type: "suspension_resolved", suspension_id: suspension.suspension_id, resolution,
        } };
      } else if (resume) {
        mode = {
          mode: "resume",
          snapshot: resume.snapshot,
          input: {
            type: "suspension_resolved",
            suspension_id: resume.suspensionId,
            resolution: resume.resolution,
          },
        };
      } else {
        const config: RunConfig = {
          run_id: childRunId,
          goal,
          ...(startHistory.length > 0 ? { history: startHistory } : {}),
          system_prompt: spec.systemPrompt ?? (this.durable ? DURABLE_CHILD_PROMPT : "You are a focused sub-agent."),
          directives: spec.directives ?? [],
          ...(knowledge!.initial_knowledge.length > 0 ? { initial_knowledge: knowledge!.initial_knowledge } : {}),
          ...(knowledge!.memory_index.length > 0 ? { memory_index: knowledge!.memory_index } : {}),
          memory_writes_enabled: context.memory_writes_enabled,
          skills: spec.skills ?? [],
          tools: registry.schemas(),
          governance: spec.governance,
          budget: { ...(spec.maxTurns ? { max_turns: spec.maxTurns } : {}), max_tokens: remainingTokens },
        };
        mode = { mode: "start", config };
      }

      let outcome: RunOutcome;
      try {
        if (mode.mode !== "start") nestedCoordinator?.restoreParentContext(mode.snapshot);
        await nestedCoordinator?.restoreChildren();
        // A parked approval is decided before it needs execution authority.
        if (recovered && entry.source !== "parked") {
          if (await this.reenter(record, permit, signal)) childCtx.tainted = true;
        }
        outcome = await this.driveWithChildApprovals(childCtx, mode, record, Boolean(recovered?.resume), permit);
      } finally {
        // Taint the child picked up (an mcp_external result, a tainted grandchild) travels
        // back with its output, even when the run threw.
        if (childCtx.tainted) record.tainted = true;
        await nestedCoordinator?.cancelAll("parent_finished");
      }

      signal.throwIfAborted();
      admitted = false;
      return await this.settleChildRun(record, outcome, lastChildTurns);
    } catch (err) {
      if (err instanceof RecoveredChild) return this.recover(record, err.child);
      if (err instanceof DecisionArchiveError) {
        if (!this.archiveFailure) {
          this.archiveFailure = err;
          this.opts.onLeaseLost?.(err);
        }
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // A store rejected the child before creating its run.
      const rejection = admitted ? null : hostPlanSubagent({ op: "admission_rejection", message: msg }).rejection;
      if (rejection) {
        if (rejection.refund_started) this.totalStarted--;
        record.status = "failed";
        record.error = rejection.error;
        if (!rejection.notify) {
          this.dropNotice(record);
          return { status: "error", error: record.error };
        }
        if (background) this.pushNotice(record, record.error);
        return { status: "error", child_run_id: childRunId, agent_id: childId, error: record.error };
      }
      const status = !this.opts.leaseSignal?.aborted &&
        (signal.aborted || err instanceof ChildAuthorityDenied && msg === "group_cancelled")
        ? "cancelled" : "failed";
      if (admitted && !(err instanceof StaleChildClaim) && !this.opts.leaseSignal?.aborted) {
        return await this.settleChildRun(record, { runId: childRunId, status, reason: msg });
      }
      record.status = status;
      record.error = msg;
      if (background) {
        this.pushNotice(record, msg);
      }
      return { status: record.status, child_run_id: childRunId, agent_id: childId, error: msg };
    } finally {
      permit.release();
    }
  }

  private async requestDecision(record: ChildRunRecord, suspensionId: string, signal: AbortSignal) {
    const handler = this.delegation.onChildApproval;
    if (!handler || !record.pendingClaim) throw new StaleChildClaim("stale_child_approval");
    const request = {
      childRunId: record.runId, agentId: record.agentId, parentRunId: this.parentRunId,
      parentCallId: record.parentCallId, suspensionId, requests: structuredClone(record.pendingClaim.requests),
    };
    const { timeout_ms } = hostPlanSubagent({ op: "approval_timeout", timeout_ms: this.delegation.approvalTimeoutMs });
    const decision = await waitForApproval(() => handler(request), signal, timeout_ms);
    return childResolution(record.pendingClaim.requests, decision);
  }

  /** Drive a child run, answering its approval suspensions through `onChildApproval` when the host set one. */
  private async driveWithChildApprovals(
    childCtx: Parameters<typeof driveRun>[0],
    mode: ChildDriveMode,
    record: ChildRunRecord,
    alreadyClaimed: boolean,
    permit: ExecutionPermit,
  ): Promise<RunOutcome> {
    for (;;) {
      if (mode.mode === "resume" || mode.mode === "checkpoint") {
        if (mode.mode === "resume" && !alreadyClaimed) {
          if (!record.pendingClaim) throw new StaleChildClaim("stale_child_approval");
          const { resolution } = mode.input as { resolution: SuspensionResolution };
          if (await this.reenter(record, permit, childCtx.cancelSignal!, record.pendingClaim, { resolution })) {
            childCtx.tainted = true;
          }
        }
        alreadyClaimed = false;
        // A sibling may have spent the balance while approval was pending. A resume
        // keeps its slot, but must not dispatch the approved tool on an exhausted grant.
        const snapshot = mode.snapshot as ChildSnapshot;
        const { config } = snapshot;
        const plan = await this.planBudget(record, snapshot);
        if (plan.error) return { runId: record.runId, status: "failed", reason: plan.error };
        const budget = { ...config.budget, max_tokens: plan.max_tokens ?? undefined };
        mode = { ...mode, snapshot: { ...snapshot, config: { ...config, budget } } };
      }
      childCtx.cancelSignal?.throwIfAborted();
      const outcome = await driveRun(childCtx, mode);
      // Both terminal and suspended outcomes carry cumulative usage. Only charge it at the end.
      if (outcome.status !== "suspended") {
        record.usage = outcome.usage ?? record.usage;
        return outcome;
      }
      // commitSuspension already relinquished the Store permit.
      permit.release();
      record.usage = (outcome.snapshot as ChildSnapshot).budget_used;
      if (outcome.suspensionKind?.kind === "approval") {
        record.pendingClaim = {
          suspension_id: outcome.suspensionId, requests: structuredClone(outcome.suspensionKind.requests),
        };
      }
      childCtx.cancelSignal?.throwIfAborted();
      if (outcome.suspensionKind?.kind !== "approval" || !this.delegation.onChildApproval) return outcome;
      const resolution = await this.requestDecision(record, outcome.suspensionId, childCtx.cancelSignal!);
      mode = {
        mode: "resume",
        snapshot: outcome.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: outcome.suspensionId,
          resolution,
        },
      };
    }
  }

  /**
   * Settle a child run's outcome: account its usage (INV-12), complete it in the store, which frees
   * its group slot, update its record and notify the parent of a background run. A suspended run is
   * only recorded. Charge its cumulative usage once on completion or cancellation.
   */
  private async settleChildRun(
    record: ChildRunRecord,
    outcome: RunOutcome,
    lastTurns: TurnMessage[] = [],
    notify = true,
  ): Promise<Record<string, unknown>> {
    const { agentId: childId, runId: childRunId } = record;
    const background = record.background && notify;
    if (!notify) this.dropNotice(record);

    // No await between the transition and taking ownership of the settlement.
    // Cancelling a parked child already elected this caller in requestCancel.
    if (record.status !== "settling") {
      const transition = hostPlanSubagent({
        op: "transition", phase: record.status, event: outcome.status === "suspended" ? "suspend" : "settle",
      });
      if (transition.error) throw new Error(transition.error);
      record.status = transition.phase;
      if (transition.cancelled) {
        outcome = { runId: childRunId, status: "cancelled", reason: String(record.abortController.signal.reason) };
      }
    }
    if (outcome.status === "suspended") {
      record.snapshot = outcome.snapshot;
      record.suspensionId = outcome.suspensionId;
      record.approvalRequests =
        outcome.suspensionKind?.kind === "approval" ? outcome.suspensionKind.requests : undefined;
      if (background) {
        this.pushNotice(record, outcome.suspensionId ?? "");
      }
      return {
        status: "suspended",
        child_run_id: childRunId,
        agent_id: childId,
        suspension_id: outcome.suspensionId,
        requests: structuredClone(record.approvalRequests ?? []),
      };
    }

    try {
      // A callback failure or local cancellation must not complete another owner's round.
      if (record.pendingClaim) {
        try {
          await this.checkExecution(record, record.pendingClaim, { cancel: outcome.reason });
        } catch (err) {
          if (!(err instanceof ChildAuthorityDenied)) throw err;
          outcome = { runId: childRunId, status: err.message === "group_cancelled" ? "cancelled" : "failed", reason: err.message };
        }
      }
      this.opts.leaseSignal?.throwIfAborted();
      outcome = await this.completeChild(record, outcome, lastTurns);
      if (this.opts.archive && !outcome.reason?.startsWith("child_settlement_failed:")) {
        await this.archiveChild(record, outcome);
      }
    } catch (err) {
      const reason = err instanceof StaleChildClaim ? err.message : `child_settlement_failed: ${childRunId}: ${String(err)}`;
      if (this.durable) this.opts.onLeaseLost?.(new Error(reason));
      outcome = { runId: childRunId, status: "failed", reason };
    }

    record.snapshot = undefined;
    record.suspensionId = undefined;
    record.approvalRequests = undefined;

    if (outcome.status === "completed") {
      record.status = "completed";
      record.output = outcome.output ?? "";
      if (background) {
        this.pushNotice(record, record.output);
      }
      return {
        status: "completed",
        child_run_id: childRunId,
        agent_id: childId,
        output: outcome.output ?? "",
        usage: outcome.usage,
      };
    }

    record.status = outcome.status === "cancelled" ? "cancelled" : "failed";
    record.error = outcome.reason ?? outcome.status;
    if (background) {
      this.pushNotice(record, record.error);
    }
    return {
      status: record.status,
      child_run_id: childRunId,
      agent_id: childId,
      error: record.error,
      output: outcome.output,
    };
  }

  /**
   * Resume a child run suspended on approval (when `onChildApproval` was not provided). It runs as
   * its start did: same tools, taint, cancellation and slot, and it is settled the same way, so its
   * usage is accounted and its group slot freed when it ends.
   */
  async resumeChildApproval(childRunId: string, suspensionId: string, decision: ApprovalInput): Promise<Record<string, unknown>> {
    if (this.durable) await this.restoreChildren();
    const rec = this.children.get(childRunId);
    if (!rec || !rec.snapshot || !rec.pendingClaim) throw new Error("child_not_suspended");
    const plan = hostPlanSubagent({
      op: "transition", phase: rec.status, event: "resume",
      suspension_id: rec.pendingClaim.suspension_id, expected_suspension_id: suspensionId,
    });
    if (plan.error) throw new Error(plan.error);
    const found = this.agents.get(rec.agentId);
    if (!found) throw new Error(`Unknown subagent '${rec.agentId}'`);
    this.checkContract(rec);

    // Reject malformed decisions before changing the phase or consuming the Store claim.
    const resume: ChildResume = {
      snapshot: rec.snapshot,
      suspensionId,
      resolution: childResolution(rec.pendingClaim.requests, decision),
    };
    rec.status = plan.phase;
    if (rec.background) this.reserveNotice(rec, ++this.batch, 0);
    const work = this.executeChildRun({
      spec: found.spec,
      childRunId,
      parentCallId: rec.parentCallId,
      goal: rec.goal ?? "",
      contextMode: "isolated",
      artifactRefs: [],
      background: rec.background,
      record: rec,
      resume,
    });
    rec.promise = work;
    return childResult(await work);
  }

  async spawn(params: SpawnParams): Promise<Record<string, unknown>> {
    const target = this.agents.get(params.agentId);
    if (!target) {
      return {
        status: "error",
        error: `unknown subagent '${params.agentId}' (available: ${[...this.agents.keys()].join(", ")})`,
      };
    }
    return this.startChild(target, params);
  }

  /** A follow-up replays history in a new run. Only approval resumes reuse a previous admission. */
  private async startChild(
    target: { id: string; spec: AgentSpec },
    params: Omit<SpawnParams, "agentId">,
    previous?: ChildRunRecord,
    frame: ParentFrame = this.frame,
  ): Promise<Record<string, unknown>> {
    // Capture caller-owned data before recovery, storage, or a permit can yield.
    params = { ...params, artifactRefs: [...(params.artifactRefs ?? [])] };
    const background = Boolean(params.runInBackground);
    const contextMode = params.contextMode ?? target.spec.subagentPolicy?.contextMode ?? "isolated";
    const history = previous?.history ?? (contextMode === "fork_prefix" ? frame.turns : []);
    const contract = structuredClone(executionContract(target.spec));
    if (this.durable) await this.restoreChildren();
    let entry = this.prepared.get(params.parentCallId);
    this.prepared.delete(params.parentCallId);
    const batch = entry?.batch ?? ++this.batch;
    if (!entry && this.delegation.maxTokensPerChild != null) {
      const { entries } = await this.batchPlan([{ id: params.parentCallId, name: previous ? "send_to_agent" : "spawn_agent" }]);
      entry = { ...entries[0], batch };
    }
    const index = entry?.index ?? 0;
    const delegation = hostPlanSubagent({
      op: "delegation", tenant_id: this.tenantId, parent_run_id: this.parentRunId, parent_call_id: params.parentCallId,
      agent_id: target.id, goal: params.prompt, background, context_mode: contextMode,
      artifact_refs: params.artifactRefs ?? [], previous_run_id: previous?.runId, history,
      summary: contextMode === "inherit_summary" ? frame.state_turn : undefined, contract,
      parent_turn: frame.turn, batch, index, batch_tokens: entry?.batch_tokens,
    });
    if (this.durable) {
      const existing = this.children.get(delegation.run_id);
      if (existing) {
        if (existing.delegation?.input_digest !== delegation.input_digest) return { status: "error", error: "delegation_conflict" };
        if (background && active(existing.status)) return { status: "running", child_run_id: existing.runId, agent_id: existing.agentId };
        return childResult(await existing.promise!);
      }
    }
    const admission = this.admit(background);
    if (admission.error) return { status: "error", error: admission.error };
    this.totalStarted = admission.started;
    const childRunId = this.durable ? delegation.run_id : `${this.parentRunId}:sub:${target.id}:${randomUUID().slice(0, 8)}`;
    const record: ChildRunRecord = {
      runId: childRunId,
      agentId: target.id,
      parentCallId: params.parentCallId,
      status: "running",
      history: previous ? [...previous.history] : [],
      delegation,
      tokenGrant: entry?.token_grant ?? undefined,
      ...(previous?.tainted ? { tainted: true } : {}),
      background,
      abortController: new AbortController(),
    };
    this.children.set(childRunId, record);
    this.reserveNotice(record, batch, index);

    const workPromise = this.executeChildRun({
      spec: target.spec,
      childRunId,
      parentCallId: params.parentCallId,
      goal: params.prompt,
      priorHistory: delegation.request.history as TurnMessage[],
      contextMode,
      artifactRefs: params.artifactRefs ?? [],
      background,
      record,
    });
    record.promise = workPromise;

    if (background) {
      return { status: "running", child_run_id: childRunId, agent_id: target.id };
    }
    return childResult(await workPromise);
  }

  async sendToChild(params: {
    childRunId: string;
    message: string;
    parentCallId: string;
    runInBackground?: boolean;
  }): Promise<Record<string, unknown>> {
    const frame = this.frame;
    params = { ...params };
    if (this.durable) await this.restoreChildren();
    const prev = this.children.get(params.childRunId);
    if (!prev) {
      return { status: "error", error: `unknown child_run_id '${params.childRunId}'` };
    }
    if (active(prev.status) && prev.promise) {
      await prev.promise;
    }
    if (prev.error === "child_busy") return { status: "error", error: prev.error, child_run_id: prev.runId };
    if (prev.status !== "completed") {
      return {
        status: "error",
        error: `cannot continue child run '${params.childRunId}' in status '${prev.status}'`,
      };
    }
    const target = this.agents.get(prev.agentId);
    if (!target) {
      return { status: "error", error: `unknown subagent '${prev.agentId}'` };
    }
    return this.startChild(target, {
      parentCallId: params.parentCallId,
      prompt: params.message,
      runInBackground: params.runInBackground,
      contextMode: "isolated",
    }, prev, frame);
  }

  async waitChildren(runIds: string[], timeoutMs?: number): Promise<Record<string, unknown>> {
    runIds = [...new Set(runIds)];
    const settled: Record<string, unknown> = Object.create(null);
    const pending: Array<Promise<void>> = [];

    for (const rid of runIds) {
      const rec = this.children.get(rid);
      if (!rec) {
        settled[rid] = { status: "error", error: `unknown child_run_id '${rid}'` };
        continue;
      }
      // Use the same result for early and late waiters, including usage and pending approvals.
      if (!rec.promise || (active(rec.status) && timeoutMs === 0)) {
        settled[rid] = { status: rec.status, child_run_id: rid };
        continue;
      }
      pending.push(
        rec.promise.then((res) => {
          settled[rid] = childResult(res);
        }),
      );
    }

    if (pending.length > 0) {
      const allDone = Promise.all(pending);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([allDone, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
        } finally {
          clearTimeout(timer);
        }
        for (const rid of runIds) {
          if (!(rid in settled)) {
            settled[rid] = { status: this.children.get(rid)?.status ?? "running", child_run_id: rid };
          }
        }
      } else {
        await allDone;
      }
    }

    // A pending promise may resolve after the timeout. Keep this response a snapshot.
    return { results: Object.fromEntries(runIds.map(id => [id, settled[id]])) };
  }

  cancelChild(runId: string): Record<string, unknown> {
    const rec = this.children.get(runId);
    if (!rec) return { status: "error", error: `unknown child_run_id '${runId}'` };
    if (rec.error === "child_busy") return { status: "error", error: rec.error, child_run_id: runId };
    const cancelled = this.requestCancel(rec, "user_requested", true);
    return { status: cancelled ? "cancelling" : rec.status, child_run_id: runId, cancelled };
  }
}

/**
 * Builds the 4 Claude-Code-style sub-agent coordination tools (`spawn_agent`, `send_to_agent`,
 * `wait_agents`, `cancel_agent`) backed by `SubagentCoordinator`.
 */
export function createSubagentTools(coordinator: SubagentCoordinator): ToolDef[] {
  const catalog = coordinator
    .listAvailableAgents()
    .map((a) => `- ${a.id}: ${a.description}`)
    .join("\n");

  const spawnTool = tool({
    name: "spawn_agent",
    description:
      `Delegate a focused task to a specialized sub-agent. Available sub-agents:\n${catalog}` +
      `\nUse run_in_background=true to continue working while the sub-agent runs asynchronously.`,
    parameters: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Target sub-agent profile id." },
        prompt: { type: "string", description: "Self-contained task instruction for the sub-agent." },
        run_in_background: { type: "boolean", description: "If true, returns immediately with child_run_id." },
        context_mode: {
          type: "string",
          enum: ["isolated", "inherit_summary", "fork_prefix"],
          description: "How much parent context the sub-agent sees.",
        },
        artifact_refs: {
          type: "array",
          items: { type: "string" },
          description: "Optional BlobStore refs or handle ids to pass without copying raw bytes.",
        },
      },
      required: ["agent_id", "prompt"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      if (ctx.tainted) coordinator.markTainted();
      const pending = coordinator.pending("spawn_agent", ctx.callId, args);
      if (pending) return pending;
      const res = await coordinator.spawn({
        agentId: String(args.agent_id),
        prompt: String(args.prompt),
        parentCallId: ctx.callId,
        runInBackground: Boolean(args.run_in_background),
        contextMode: args.context_mode as SubagentContextMode | undefined,
        artifactRefs: Array.isArray(args.artifact_refs) ? args.artifact_refs.map(String) : undefined,
      });
      if (coordinator.childrenTainted([String(res.child_run_id ?? "")])) ctx.markTainted?.();
      return JSON.stringify(res);
    },
  });

  const sendTool = tool({
    name: "send_to_agent",
    description:
      "Continue a previously completed sub-agent run (`child_run_id`) with a follow-up message while keeping its conversation history.",
    parameters: {
      type: "object",
      properties: {
        child_run_id: { type: "string" },
        message: { type: "string" },
        run_in_background: { type: "boolean" },
      },
      required: ["child_run_id", "message"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      if (ctx.tainted) coordinator.markTainted();
      const pending = coordinator.pending("send_to_agent", ctx.callId, args);
      if (pending) return pending;
      const res = await coordinator.sendToChild({
        childRunId: String(args.child_run_id),
        message: String(args.message),
        parentCallId: ctx.callId,
        runInBackground: Boolean(args.run_in_background),
      });
      if (coordinator.childrenTainted([String(res.child_run_id ?? "")])) ctx.markTainted?.();
      return JSON.stringify(res);
    },
  });

  const waitTool = tool({
    name: "wait_agents",
    description: "Wait for one or more background sub-agent runs to finish and collect their outputs.",
    parameters: {
      type: "object",
      properties: {
        run_ids: { type: "array", items: { type: "string" } },
        timeout_ms: { type: "number" },
      },
      required: ["run_ids"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      const pending = coordinator.pending("wait_agents", ctx.callId, args);
      if (pending) return pending;
      const ids = Array.isArray(args.run_ids) ? args.run_ids.map(String) : [];
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
      const res = await coordinator.waitChildren(ids, timeoutMs);
      if (coordinator.childrenTainted(ids)) ctx.markTainted?.();
      return hostPlanSubagent({ op: "ordered_results", run_ids: ids, results: res.results as Record<string, unknown> }).json;
    },
  });

  const cancelTool = tool({
    name: "cancel_agent",
    description: "Cancel a running background sub-agent by `child_run_id`.",
    parameters: {
      type: "object",
      properties: {
        run_id: { type: "string" },
      },
      required: ["run_id"],
    },
    sideEffect: "write_reversible",
    execute: async (args) => JSON.stringify(coordinator.cancelChild(String(args.run_id))),
  });

  return [spawnTool, sendTool, waitTool, cancelTool];
}
