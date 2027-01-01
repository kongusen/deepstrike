import { DeepStrikeError } from "./error.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { childRunsPending, offloadPayloadAttachments } from "./attachments.js";
import { listArchives, readArchive } from "./archive.js";
import { driveRun } from "./driver.js";
import type { DriveRunContext } from "./driver.js";
import type { RunEvent } from "./events.js";
import { hostPlanApproval, hostPlanSubagent, hostMergeOutboxPolicy, LocalFsBlobStore, SqliteAgentStore } from "./native.js";
import type { AgentStore, ArchiveListOptions, BlobStore, RunArchive, ToolEffectRecord } from "./native.js";
import { createSubagentTools, hasDelegations, SubagentCoordinator } from "./subagents.js";
import { approvalResolution, buildApprovalDecisions, childRunsResolution, tool, ToolRegistry } from "./tools.js";
import type {
  ApprovalInput,
  Attachment,
  CompletedOutcome,
  ControlPoller,
  DelegationPolicy,
  GovernancePolicy,
  InitialKnowledgeItem,
  LLMProvider,
  RecoveryPolicy,
  MemoryIndexEntry,
  MemoryProposalHandler,
  RunFailedHandler,
  OutboxMessageRecord,
  OutboxPolicy,
  PreparedRequest,
  RiskClassifier,
  RunConfig,
  RunLineage,
  RunOutcome,
  SkillMetadata,
  SubagentPolicy,
  SuspendedOutcome,
  SuspensionResolution,
  SuspensionSpec,
  ToolDef,
  TurnMessage,
  WakeupBatch,
} from "./types.js";
import { AlwaysOnWorker, type BackgroundErrorInfo, reportBackgroundError } from "./worker.js";

export { approvalResolution, buildApprovalDecisions, childRunsResolution };
export type { ApprovalInput };

export interface AgentScheduleSpec {
  name: string;
  cron: string;
  timezone?: string;
  goal: string;
}

/**
 * Pure, stateless declarative specification of an Agent.
 * Holds NO store, blobStore, or filesystem paths — storage belongs to AgentRuntime / execution options.
 */
export interface AgentSpec {
  id?: string;
  /** Concise description shown to parent agents when used as a delegated sub-agent or peer. */
  description?: string;
  model: LLMProvider;
  /** How to handle an interrupted model request. Defaults to the provider policy. */
  recovery?: RecoveryPolicy;
  /**
   * Keep every run's decision history (model requests and replies, approvals, tool results,
   * children, terminal state) in the run's store. It can hold private prompts and outputs.
   * Read it with `readArchive`. A sub-agent is archived only if its own spec says so.
   */
  archive?: boolean;
  systemPrompt?: string;
  directives?: string[];
  tools?: ToolDef[];
  skills?: SkillMetadata[];
  governance?: GovernancePolicy;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  /** Taint guard; see `DriveRunContext.taintGuard`. Default `"defer"`. */
  taintGuard?: "defer" | "off";
  /**
   * How long a person has to answer an approval of this agent's own runs. Unset waits forever.
   * After that an answer is refused with `suspension_expired`. A started runtime then continues a
   * mounted agent's run by itself, and the calls that waited fail with a timeout. For other runs,
   * resume with `{ kind: "timed_out", reason }`. Runs of this agent as a sub-agent do not expire.
   */
  approvalTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
  maxTurns?: number;
  inlineLimitBytes?: number;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  /**
   * Also offer `propose_memory` to a mounted agent's runs that start from untrusted content. Needs
   * `onMemoryProposal`, which must review `proposal.tainted` content: what it accepts is read by
   * later trusted runs. Without this, only a run tainted after it started can propose. Default `false`.
   */
  taintedMemoryProposals?: boolean;
  /** Policy applied when this agent is invoked as a sub-agent. */
  subagentPolicy?: SubagentPolicy;
  /** Declarative sub-agent roster exposed via `spawn_agent` / `send_to_agent` / `wait_agents` / `cancel_agent`. */
  subagents?: Array<AgentDefinition | AgentSpec>;
  /** Budget, concurrency, approval bubbling, and shared memory settings for delegated sub-agents. */
  delegation?: DelegationPolicy;
  /** Optional host cost estimator for computing `cost_used_usd` from provider `usage`. */
  estimateCostUsd?: (usage: Record<string, unknown>) => number;
  schedules?: AgentScheduleSpec[];
  /** Delivery policy only. Set the delivery callback on the agent itself. */
  outbox?: Partial<OutboxPolicy>;
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
  /**
   * Called when a run of the mounted agent ends as `failed`, for example with `max_turns`. Its
   * inbox events count as handled either way. Return a follow-up to queue new work in the same
   * transaction that stores the result. Check `attempt` to stop retrying, and `outcome.effects`
   * before repeating work. If it throws, nothing is stored and the wakeup is retried. Not called for
   * cancelled runs, or for requests of another agent, which receives the error itself.
   */
  onRunFailed?: RunFailedHandler;
}

export interface RunAgentOptions {
  runId?: string;
  /** Supply explicit turns, oldest first. Use continueFrom instead for a previous result. */
  history?: TurnMessage[];
  /**
   * Start a fresh run with the prior visible conversation and its trust boundary. Turns that
   * context compaction already removed are not carried over; keep them yourself and pass `history`.
   */
  continueFrom?: CompletedOutcome;
  /** Attachments of the goal, such as images the user sent with it (see `attachment()`). */
  attachments?: Attachment[];
  /**
   * Where the goal came from. `untrusted_external` (a web page, an email, another system's
   * message) marks the run tainted: the risk classifier gets `triggerTrust` and `tainted`, and
   * checkpoints record the taint. Default `trusted`. The snapshot retains an untrusted trigger across resumes.
   */
  triggerTrust?: "trusted" | "untrusted_external";
  tenantId?: string;
  nowMs?: number;
  store?: AgentStore;
  blobStore?: BlobStore;
  signal?: AbortSignal;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  lineage?: RunLineage;
  initialKnowledge?: InitialKnowledgeItem[];
  memoryIndex?: MemoryIndexEntry[];
  memoryWritesEnabled?: boolean;
  onPreparedRequest?: (req: PreparedRequest) => void;
  /** Called before persisting a suspension. A rejected promise prevents the write. */
  beforeSuspend?: () => Promise<void>;
  /** Caps for this run. Each limit can only tighten the agent's own (`maxTurns`). */
  budget?: RunConfig["budget"];
}

export interface AgentDefinition {
  readonly id: string;
  readonly spec: Readonly<AgentSpec>;
  run(goal: string, opts?: RunAgentOptions): Promise<RunOutcome>;
}

function checkOutbox(spec: AgentSpec): void {
  if (spec.outbox && "deliver" in spec.outbox) {
    throw new DeepStrikeError("invalid_outbox", "Move outbox.deliver to the agent's top-level deliver callback.");
  }
}

/** Define a stateless, portable Agent specification decoupled from any storage backend. */
export function defineAgent(spec: AgentSpec): AgentDefinition {
  checkOutbox(spec);
  const id = spec.id ?? "default-agent";
  const frozenSpec = Object.freeze({ ...spec, id });
  const def: AgentDefinition = {
    id,
    spec: frozenSpec,
    run(goal: string, opts?: RunAgentOptions): Promise<RunOutcome> {
      return runAgent(def, goal, opts);
    },
  };
  return def;
}

function unwrapSpec(agent: AgentDefinition | AgentSpec): { id: string; spec: AgentSpec } {
  if ("spec" in agent && "run" in agent) {
    return { id: agent.id, spec: agent.spec };
  }
  checkOutbox(agent);
  return { id: agent.id ?? "default-agent", spec: agent };
}

function runContext(
  id: string,
  spec: AgentSpec,
  registry: ToolRegistry,
  runId: string,
  opts?: Omit<RunAgentOptions, "runId">,
): DriveRunContext {
  const nowMs = opts?.nowMs;
  const specEvent = spec.onEvent;
  const optEvent = opts?.onEvent;
  const onEvent =
    specEvent && optEvent
      ? (ev: RunEvent) => {
          specEvent(ev);
          optEvent(ev);
        }
      : optEvent ?? specEvent;

  return {
    tenantId: opts?.tenantId ?? "default",
    agentId: id,
    runId,
    provider: spec.model,
    recovery: spec.recovery,
    archive: spec.archive,
    tools: registry,
    store: opts?.store,
    blobStore: opts?.blobStore,
    riskClassifier: spec.riskClassifier,
    riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
    taintGuard: spec.taintGuard,
    approvalTimeoutMs: spec.approvalTimeoutMs,
    defaultToolTimeoutMs: opts?.defaultToolTimeoutMs ?? spec.defaultToolTimeoutMs,
    maxRunWallMs: opts?.maxRunWallMs ?? spec.maxRunWallMs,
    onEvent,
    triggerTrust: opts?.triggerTrust ?? "trusted",
    tainted: opts?.triggerTrust === "untrusted_external" || opts?.continueFrom?.tainted === true,
    cancelSignal: opts?.signal,
    inlineLimitBytes: spec.inlineLimitBytes,
    pollControl: opts?.pollControl ?? spec.pollControl,
    onMemoryProposal: opts?.onMemoryProposal ?? spec.onMemoryProposal,
    sharedMemoryAgentId: spec.delegation?.sharedMemoryAgentId,
    lineage: opts?.lineage,
    onPreparedRequest: opts?.onPreparedRequest,
    beforeLeaseRelease: opts?.beforeSuspend,
    now: nowMs !== undefined ? () => nowMs : Date.now,
  };
}

function runBudget(maxTurns: number | undefined, caps: RunConfig["budget"]): RunConfig["budget"] {
  if (!caps) return maxTurns ? { max_turns: maxTurns } : undefined;
  const min = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));
  const budget = { max_turns: min(maxTurns || undefined, caps.max_turns), max_tokens: caps.max_tokens,
    max_wall_clock_ms: caps.max_wall_clock_ms };
  for (const [k, v] of Object.entries(budget)) {
    if (v === undefined) delete budget[k as keyof typeof budget];
    else if (!Number.isSafeInteger(v) || v < 1) throw new DeepStrikeError("invalid_budget", "invalid_budget: use positive integer limits.");
  }
  return budget;
}

/**
 * Execute a bounded single-run turn of an AgentSpec with optional host-supplied storage.
 *
 * If the run suspends (for example on an approval), the outcome carries `snapshot`.
 * Without a `store`, the SDK keeps no copy: persist `outcome.snapshot` yourself and
 * continue the run with `resumeAgent`.
 */
export async function runAgent(
  agent: AgentDefinition | AgentSpec,
  goal: string,
  opts?: RunAgentOptions,
): Promise<RunOutcome> {
  const { id, spec } = unwrapSpec(agent);
  const prior = opts?.continueFrom;
  if (prior !== undefined && (opts?.history !== undefined || prior?.status !== "completed"
    || !Array.isArray(prior.messages) || typeof prior.tainted !== "boolean")) {
    throw new DeepStrikeError("invalid_conversation", "Pass a completed result as continueFrom or supply history separately.");
  }
  const history = prior?.messages ?? opts?.history;
  const runId = opts?.runId ?? `run-${randomUUID()}`;
  const { ctx, coordinator } = coordinatedContext(id, spec, runId, opts);
  const config: RunConfig = {
    run_id: runId,
    goal,
    ...(coordinator && opts?.lineage && { host_metadata: {
      delegation_lineage: { group_id: opts.lineage.groupId, depth: opts.lineage.depth },
    } }),
    ...(opts?.attachments?.length ? { goal_attachments: opts.attachments } : {}),
    ...(history?.length ? { history } : {}),
    system_prompt: spec.systemPrompt ?? "You are a helpful assistant.",
    directives: spec.directives ?? [],
    ...(opts?.initialKnowledge?.length ? { initial_knowledge: opts.initialKnowledge } : {}),
    ...(opts?.memoryIndex?.length ? { memory_index: opts.memoryIndex } : {}),
    ...(opts?.memoryWritesEnabled !== undefined ? { memory_writes_enabled: opts.memoryWritesEnabled } : {}),
    skills: spec.skills ?? [],
    tools: ctx.tools.schemas(),
    governance: spec.governance,
    budget: runBudget(spec.maxTurns, opts?.budget),
  };
  return driveCoordinated(ctx, coordinator, { mode: "start", config });
}

function coordinatedContext(
  id: string, spec: AgentSpec, runId: string, opts?: Omit<RunAgentOptions, "runId">, snapshot?: unknown,
) {
  const baseTools = spec.tools ?? [];

  let coordinator: SubagentCoordinator | undefined;
  let tools = baseTools;
  const baseCtx = runContext(id, spec, new ToolRegistry(baseTools), runId, opts);

  if ((snapshot as { context?: { tainted?: boolean } })?.context?.tainted) baseCtx.tainted = true;
  if (spec.subagents?.length || hasDelegations(snapshot)) {
    coordinator = new SubagentCoordinator({
      archive: spec.archive,
      agents: spec.subagents ?? [],
      persistByDefault: true,
      parentRunId: runId,
      parentAgentId: id,
      tenantId: baseCtx.tenantId,
      groupId: opts?.lineage?.groupId ?? `grp:${runId}`,
      depth: opts?.lineage?.depth ?? 0,
      tainted: baseCtx.tainted,
      store: opts?.store,
      blobStore: opts?.blobStore,
      onEvent: baseCtx.onEvent,
      parentSignal: opts?.signal,
      delegation: spec.delegation,
      now: baseCtx.now,
    });
    tools = [...baseTools, ...createSubagentTools(coordinator)];
  }

  const registry = new ToolRegistry(tools);
  const userPoll = baseCtx.pollControl;
  const userPrepared = baseCtx.onPreparedRequest;
  const ctx: DriveRunContext = {
    ...baseCtx,
    coordinator,
    tools: registry,
    pollControl: coordinator
      ? async (info) => {
          const u = userPoll ? (await userPoll(info)) ?? [] : [];
          return [...u, ...coordinator!.drainVisibleNotices()];
        }
      : userPoll,
    onPreparedRequest: coordinator
      ? (req) => {
          coordinator!.recordParentRequest(req);
          userPrepared?.(req);
        }
      : userPrepared,
  };

  return { ctx, coordinator };
}

async function driveCoordinated(
  ctx: DriveRunContext, coordinator: SubagentCoordinator | undefined, mode: Parameters<typeof driveRun>[1],
): Promise<RunOutcome> {
  let outcome: RunOutcome | undefined;
  try {
    if (mode.mode !== "start") coordinator?.restoreParentContext(mode.snapshot);
    await coordinator?.restoreChildren();
    outcome = await driveRun(ctx, mode);
    return outcome;
  } finally {
    await coordinator?.cancelAll(outcome?.status === "suspended" ? "parent_suspended" : "parent_finished");
  }
}

/** One run, with a live event iterator and a reusable promise for its result. */
export interface RunStream extends AsyncGenerator<RunEvent, RunOutcome, void> {
  outcome(): Promise<RunOutcome>;
  /** Final output, or undefined when the run suspended without producing one. */
  text(): Promise<string | undefined>;
}

export function streamAgent(
  agent: AgentDefinition | AgentSpec,
  goal: string,
  opts?: RunAgentOptions,
): RunStream {
  let result: Promise<RunOutcome> | undefined;
  let queue: RunEvent[] | undefined;
  let wake: (() => void) | undefined;
  let done = false;
  const finish = () => {
    done = true;
    wake?.();
  };
  function outcome(): Promise<RunOutcome> {
    if (!result) {
      result = runAgent(agent, goal, {
        ...opts,
        onEvent(event) {
          queue?.push(event);
          wake?.();
          opts?.onEvent?.(event);
        },
      });
      // Observe failures even if the consumer stops iterating before the run ends.
      result.then(finish, finish);
    }
    return result;
  }
  async function* events(): AsyncGenerator<RunEvent, RunOutcome, void> {
    queue = [];
    const run = outcome();
    try {
      while (!done || queue.length) {
        if (queue.length) yield queue.shift()!;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
      return await run;
    } finally {
      queue = undefined;
      wake = undefined;
    }
  }
  return Object.assign(events(), { outcome, text: async () => (await outcome()).output });
}

export interface ResumeAgentInput {
  /** `runId` of the suspended outcome. */
  runId: string;
  /** `snapshot` of the suspended outcome. */
  snapshot: unknown;
  /** `suspensionId` of the suspended outcome. */
  suspensionId: string;
  /** How the suspension was resolved; for approvals build it with `approvalResolution`. */
  resolution: SuspensionResolution;
}

type ResumeArgs<Options> =
  | [input: ResumeAgentInput, opts?: Options]
  | [suspended: SuspendedOutcome, resolution: SuspensionResolution | ApprovalInput, opts?: Options];

function isResumeInput<T>(args: ResumeArgs<T>): args is [ResumeAgentInput, T?] {
  return "resolution" in args[0];
}

/** Resume from a saved input or pass a suspended outcome and a decision directly. */
export async function resumeAgent(
  agent: AgentDefinition | AgentSpec,
  ...args: ResumeArgs<Omit<RunAgentOptions, "runId" | "continueFrom" | "history">>
): Promise<RunOutcome> {
  const [input] = args;
  let resolution: SuspensionResolution;
  let opts: Omit<RunAgentOptions, "runId"> | undefined;
  if (isResumeInput(args)) {
    resolution = args[0].resolution;
    opts = args[1];
  } else {
    const choice = args[1];
    resolution = "kind" in choice ? choice : approvalResolution(args[0].suspensionKind, choice);
    opts = args[2];
  }
  const expiry = (input.snapshot as { turn_settlement?: { active_suspension?: SuspensionSpec } })
    .turn_settlement?.active_suspension?.expires_at_ms;
  if (expiry != null && (opts?.nowMs ?? Date.now()) >= expiry && resolution.kind !== "timed_out") {
    throw new DeepStrikeError("suspension_expired",
      'suspension_expired: the answer came too late. Resume with { kind: "timed_out", reason } instead.');
  }
  return resumeAnswered(agent, { ...input, resolution }, opts);
}

/** Resume with an answer already checked against the suspension's deadline. */
export async function resumeAnswered(
  agent: AgentDefinition | AgentSpec, input: ResumeAgentInput, opts?: Omit<RunAgentOptions, "runId">,
): Promise<RunOutcome> {
  const { id, spec } = unwrapSpec(agent);
  const { resolution } = input;
  const snapshot = input.snapshot as { run_id: string; config: { host_metadata?: {
    trigger_trust?: string;
    delegation_lineage?: { group_id: string; depth: number };
  } } };
  if (snapshot.run_id !== input.runId) throw new DeepStrikeError("snapshot_run_mismatch", "snapshot belongs to another run");
  const metadata = snapshot.config.host_metadata;
  const saved = metadata?.delegation_lineage;
  const { ctx, coordinator } = coordinatedContext(id, spec, input.runId, {
    ...opts,
    ...(metadata?.trigger_trust === "untrusted_external" && { triggerTrust: "untrusted_external" }),
    ...(saved && { lineage: { ...opts?.lineage, agentId: id, groupId: saved.group_id, depth: saved.depth } }),
  }, input.snapshot);
  return driveCoordinated(ctx, coordinator, {
    mode: "resume",
    snapshot: input.snapshot,
    input: { type: "suspension_resolved", suspension_id: input.suspensionId, resolution },
  });
}

/** List unresolved irreversible calls for host reconciliation. */
export async function listUnresolvedToolEffects(
  store: AgentStore,
  opts: { tenantId?: string; runId?: string; limit?: number } = {},
): Promise<ToolEffectRecord[]> {
  if (!store.listToolEffects) throw new DeepStrikeError("unsupported_store", "this AgentStore does not implement listToolEffects");
  return store.listToolEffects({
    tenant_id: opts.tenantId ?? "default",
    run_id: opts.runId ?? null,
    status: "intent",
    limit: opts.limit ?? 100,
  });
}

export type EffectLookup = Readonly<ToolEffectRecord & { idempotency_key: string }>;
export type ExternalReceipt =
  | { outcome: "pending" }
  | { outcome: "committed" | "failed"; idempotency_key: string; receipt_id: string; content: string };

/**
 * Query an external system for a journaled intent. The lookup must be read-only
 * and return a verified receipt carrying the key sent with the original request.
 * Inconclusive evidence returns null and leaves the intent open. Retrying the
 * same receipt after a lost acknowledgement is safe.
 */
export async function reconcileToolEffect(
  store: AgentStore,
  intent: ToolEffectRecord,
  lookup: (query: EffectLookup) => ExternalReceipt | Promise<ExternalReceipt>,
  nowMs?: number,
): Promise<"committed" | "failed" | null> {
  const original = { ...intent };
  const receipt = await lookup(hostPlanSubagent({ op: "effect_lookup", intent: original }));
  const cmd = hostPlanSubagent({ op: "reconcile", intent: original, receipt, now_ms: nowMs ?? Date.now() });
  if (!cmd) return null;
  await store.finishToolEffect(cmd);
  return cmd.status;
}

export interface ResolveToolEffectInput {
  tenantId?: string;
  runId: string;
  callId: string;
  /** What the call did, as found in the external system. */
  outcome: "committed" | "failed";
  /** The tool result the model gets when a retry replays this call. */
  content: string;
  nowMs?: number;
}

/**
 * Records the outcome of an irreversible call that `listUnresolvedToolEffects` returned. A later
 * retry of the call replays `content` (as an error when `outcome` is `failed`) instead of
 * reporting an unknown outcome. A conflicting terminal result is rejected.
 */
export async function resolveToolEffect(store: AgentStore, input: ResolveToolEffectInput): Promise<void> {
  const failed = input.outcome === "failed";
  await store.finishToolEffect({
    tenant_id: input.tenantId ?? "default",
    run_id: input.runId,
    call_id: input.callId,
    status: input.outcome,
    result_envelope_json: {
      kind: "inline",
      call_id: input.callId,
      content: input.content,
      is_error: failed,
      ...(failed ? { error_kind: "recoverable" } : {}),
    },
    lease: null,
    now_ms: input.nowMs ?? Date.now(),
  });
}

export interface LocalStorageBundle {
  readonly dataDir: string;
  readonly store: SqliteAgentStore;
  readonly blobStore: LocalFsBlobStore;
  close(): void;
  [Symbol.dispose](): void;
}

/** Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions. */
export function openLocalStorage(dataDir: string): LocalStorageBundle {
  mkdirSync(dataDir, { recursive: true });
  const blobStore = new LocalFsBlobStore(join(dataDir, "blobs"));
  const store = SqliteAgentStore.open(join(dataDir, "agent.db"));
  const close = () => store.close();
  return { dataDir, store, blobStore, close, [Symbol.dispose]: close };
}

export type TickReport = {
  woke: boolean;
  outcome?: RunOutcome;
  deliveredOutbox: number;
};

export interface AgentRuntimeOptions {
  store: AgentStore;
  blobStore?: BlobStore;
  tenantId?: string;
  pollIntervalMs?: number;
  maxConcurrentRuns?: number;
  maxCoalescedEvents?: number;
  maxCoalescedBytes?: number;
  maxCoalescedTokens?: number;
  /** Optional shared read-only memory agent id mounted into all agents on this runtime. */
  sharedMemoryAgentId?: string;
  now?: () => number;
  /**
   * Called when the scheduler (`start()`) or a mounted agent's loop fails: polling the store,
   * running a wakeup, or delivering an outbox message. The scheduler keeps going either way.
   * Without it these errors are not reported.
   */
  onError?: (err: unknown, info: BackgroundErrorInfo) => void;
}

export type RuntimeRunOptions = Omit<RunAgentOptions, "tenantId" | "store" | "blobStore">;

export interface MountedAgentHandle {
  listArchives(opts?: ArchiveListOptions): Promise<string[]>;
  readArchive(runId: string): Promise<RunArchive | null>;
  readonly id: string;
  readonly tenantId: string;
  readonly worker: AlwaysOnWorker;
  readonly inbox: {
    push(ev: {
      source: string;
      kind?: string;
      triggerTrust?: "trusted" | "untrusted_external";
      dedupeKey?: string;
      coalesceKey?: string;
      priority?: number;
      payload: unknown;
    }): Promise<unknown>;
  };
  /**
   * Resolve an approval suspension in one step. Every pending call gets a decision:
   * `approved` for all of them, unless `perCall` overrides a call by `call_id`.
   */
  resolveApproval(suspensionId: string, decision: ApprovalInput): Promise<unknown>;
  tickOnce(nowOverride?: number): Promise<TickReport>;
  start(): Promise<void>;
  stop(): void;
}

interface InternalMounted extends MountedAgentHandle {
  ensureSchedules(): Promise<void>;
}

/**
 * Stateful host container owning storage adapters and hosting one or more stateless Agents.
 * Uses a single `RuntimeScheduler` loop across all mounted agents when `runtime.start()` is used.
 */
export class AgentRuntime {
  public readonly store: AgentStore;
  public readonly blobStore?: BlobStore;
  public readonly tenantId: string;
  private readonly pollIntervalMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly maxCoalescedEvents?: number;
  private readonly maxCoalescedBytes?: number;
  private readonly maxCoalescedTokens?: number;
  private readonly sharedMemoryAgentId?: string;
  private readonly nowFn: () => number;
  private readonly onError?: (err: unknown, info: BackgroundErrorInfo) => void;
  private readonly mounted = new Map<string, InternalMounted>();
  private readonly agentDescriptions = new Map<string, string>();
  private readonly schedulerWorkerId = `runtime-${randomUUID()}`;
  private schedulerRunning = false;
  private schedulerLoopPromise: Promise<void> | null = null;
  private wakeResolve: (() => void) | null = null;
  private activeTasks = new Set<Promise<void>>();

  constructor(opts: AgentRuntimeOptions) {
    this.store = opts.store;
    this.blobStore = opts.blobStore;
    this.tenantId = opts.tenantId ?? "default";
    this.pollIntervalMs = opts.pollIntervalMs ?? 500;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? 4);
    this.maxCoalescedEvents = opts.maxCoalescedEvents;
    this.maxCoalescedBytes = opts.maxCoalescedBytes;
    this.maxCoalescedTokens = opts.maxCoalescedTokens;
    this.sharedMemoryAgentId = opts.sharedMemoryAgentId;
    this.nowFn = opts.now ?? Date.now;
    this.onError = opts.onError;
  }

  /** Wake the runtime scheduler immediately when new work enters in-process. */
  public notifyWakeup(): void {
    const resolve = this.wakeResolve;
    this.wakeResolve = null;
    resolve?.();
  }

  /** Mount a stateless AgentSpec onto this runtime's shared store and blobStore. */
  mount(agent: AgentDefinition | AgentSpec): MountedAgentHandle {
    const { id, spec } = unwrapSpec(agent);
    if (this.mounted.has(id)) {
      throw new DeepStrikeError("already_mounted", `Agent '${id}' is already mounted on this runtime`);
    }
    this.agentDescriptions.set(id, spec.description ?? spec.systemPrompt?.slice(0, 120) ?? "Persistent peer agent");

    const outboxPolicy = hostMergeOutboxPolicy(spec.outbox ?? {});

    const worker = new AlwaysOnWorker({
      tenantId: this.tenantId,
      agentId: id,
      store: this.store,
      blobStore: this.blobStore,
      provider: spec.model,
      recovery: spec.recovery,
      archive: spec.archive,
      systemPrompt: spec.systemPrompt,
      directives: spec.directives,
      tools: spec.tools,
      skills: spec.skills,
      governance: spec.governance,
      outboxPolicy,
      riskClassifier: spec.riskClassifier,
      riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
      taintGuard: spec.taintGuard,
    approvalTimeoutMs: spec.approvalTimeoutMs,
      defaultToolTimeoutMs: spec.defaultToolTimeoutMs,
      maxRunWallMs: spec.maxRunWallMs,
      maxTurns: spec.maxTurns,
      inlineLimitBytes: spec.inlineLimitBytes,
      onEvent: spec.onEvent,
      pollControl: spec.pollControl,
      onMemoryProposal: spec.onMemoryProposal,
      taintedMemoryProposals: spec.taintedMemoryProposals,
      subagents: spec.subagents,
      delegation: spec.delegation,
      estimateCostUsd: spec.estimateCostUsd ?? spec.delegation?.estimateCostUsd,
      sharedMemoryAgentId: spec.delegation?.sharedMemoryAgentId ?? this.sharedMemoryAgentId,
      onChildRunsSuspended: async () => {
        this.notifyWakeup();
      },
      onWakeupComplete: async () => {
        this.notifyWakeup();
      },
      shouldWake: spec.shouldWake,
      onRunFailed: spec.onRunFailed,
      deliver: spec.deliver,
      maxCoalescedEvents: this.maxCoalescedEvents,
      maxCoalescedBytes: this.maxCoalescedBytes,
      maxCoalescedTokens: this.maxCoalescedTokens,
      pollIntervalMs: this.pollIntervalMs,
      now: this.nowFn,
      onError: this.onError,
    });

    let schedulesRegistered = false;
    let inFlightSchedules: Promise<void> | null = null;
    const ensureSchedules = async () => {
      if (schedulesRegistered || !spec.schedules?.length) return;
      if (inFlightSchedules) {
        await inFlightSchedules;
        return;
      }
      inFlightSchedules = (async () => {
        for (const s of spec.schedules!) {
          await this.store.upsertTimer({
            tenant_id: this.tenantId,
            agent_id: id,
            kind: "cron",
            name: s.name,
            cron_expr: s.cron,
            timezone: s.timezone ?? "UTC",
            next_fire_at_ms: null,
            missed_policy: "coalesce",
            payload_json: { goal: s.goal },
            created_by: "host",
            now_ms: this.nowFn(),
          });
        }
        schedulesRegistered = true;
      })();
      try {
        await inFlightSchedules;
      } finally {
        inFlightSchedules = null;
      }
    };

    const handle: InternalMounted = {
      id,
      tenantId: this.tenantId,
      worker,
      ensureSchedules,
      listArchives: (opts) => this.listArchives(id, opts),
      readArchive: (runId) => this.readArchive(id, runId),
      inbox: {
        push: async (ev) => {
          const res = await this.store.pushInbox({
            tenant_id: this.tenantId,
            agent_id: id,
            source: ev.source,
            kind: ev.kind ?? "event",
            ...(ev.triggerTrust !== undefined ? { trigger_trust: ev.triggerTrust } : {}),
            dedupe_key: ev.dedupeKey,
            coalesce_key: ev.coalesceKey,
            priority: ev.priority ?? 50,
            payload_json: await offloadPayloadAttachments(ev.payload, this.tenantId, this.blobStore),
            available_at_ms: this.nowFn(),
            now_ms: this.nowFn(),
          });
          this.notifyWakeup();
          return res;
        },
      },
      resolveApproval: async (suspensionId, decision) => {
        if (!decision.responder || !decision.responder.trim()) {
          throw new DeepStrikeError("invalid_responder", "Approval responder must not be empty");
        }
        const loaded = await this.store.loadSuspension(this.tenantId, suspensionId);
        if (!loaded) throw new DeepStrikeError("suspension_not_found", `No suspended run for '${suspensionId}'`);
        const res = await this.store.pushInbox(hostPlanApproval({
          suspension: loaded,
          scope: { tenant_id: this.tenantId, agent_id: id, suspension_id: suspensionId },
          approved: decision.approved,
          responder: decision.responder,
          reason: decision.reason,
          per_call: decision.perCall,
          abort_turn_on_deny: decision.abortTurnOnDeny,
          now_ms: this.nowFn(),
        }));
        this.notifyWakeup();
        return res;
      },
      tickOnce: async (nowOverride?: number) => {
        await ensureSchedules();
        return worker.tickOnce(nowOverride);
      },
      start: async () => {
        await ensureSchedules();
        worker.start();
      },
      stop: () => {
        worker.stop();
      },
    };

    this.mounted.set(id, handle);
    return handle;
  }

  get(agentId: string): MountedAgentHandle | undefined {
    return this.mounted.get(agentId);
  }

  /** Push a `child_runs_result` suspension resolution into `agentId`'s inbox and wake scheduler. */
  async resolveChildRuns(
    agentId: string,
    suspensionId: string,
    callId: string,
    output: string,
    isError = false,
    runId?: string,
  ): Promise<unknown> {
    const res = await this.store.pushInbox({
      tenant_id: this.tenantId,
      agent_id: agentId,
      source: "agent",
      kind: "suspension_resolved",
      trigger_trust: "trusted",
      dedupe_key: `child_res:${suspensionId}`,
      priority: 90,
      payload_json: {
        suspension_id: suspensionId,
        ...(runId ? { run_id: runId } : {}),
        child_runs_result: {
          call_id: callId,
          output,
          is_error: isError,
        },
      },
      available_at_ms: this.nowFn(),
      now_ms: this.nowFn(),
    });
    this.notifyWakeup();
    return res;
  }

  /**
   * Build persistent-team tools (`send_to_peer`, `ask_peer`) for `callerAgentId` to collaborate
   * with peer `MountedAgent`s on this `AgentRuntime`. `ask_peer` suspends the caller (`child_runs`)
   * and frees its lease until the peer finishes and wakes it cleanly.
   */
  createTeamTools(
    callerAgentId: string,
    opts?: { peers?: Array<{ id: string; description?: string }>; groupId?: string; tainted?: boolean },
  ): ToolDef[] {
    const peerDesc = (opts?.peers ?? [])
      .map((p) => `- ${p.id}: ${p.description ?? this.agentDescriptions.get(p.id) ?? "Peer agent"}`)
      .join("\n");

    const sendToPeer = tool({
      name: "send_to_peer",
      description: `Send an asynchronous fire-and-forget message to a peer agent's Inbox.${peerDesc ? `\nPeers:\n${peerDesc}` : ""}`,
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string" },
          message: { type: "string" },
        },
        required: ["agent_id", "message"],
      },
      sideEffect: "write_irreversible",
      // Delivered as untrusted when this run is tainted, so taint travels with the message.
      taintGuardExempt: true,
      execute: async (args, ctx) => {
        const targetId = String(args.agent_id);
        const effectiveTainted = Boolean(opts?.tainted) || Boolean(ctx.tainted);
        const res = await this.store.pushInbox({
          tenant_id: this.tenantId,
          agent_id: targetId,
          source: "agent",
          kind: "peer_message",
          trigger_trust: effectiveTainted ? "untrusted_external" : "trusted",
          dedupe_key: `peer_msg:${callerAgentId}:${ctx.runId}:${ctx.callId}`,
          priority: 60,
          payload_json: {
            goal: String(args.message),
            from_agent_id: callerAgentId,
            group_id: opts?.groupId ?? `team:${ctx.runId}`,
            parent_run_id: ctx.runId,
            tainted: effectiveTainted,
          },
          available_at_ms: this.nowFn(),
          now_ms: this.nowFn(),
        });
        this.notifyWakeup();
        return JSON.stringify({ status: "queued", target_agent_id: targetId, ...res });
      },
    });

    const askPeer = tool({
      name: "ask_peer",
      description:
        `Ask a persistent peer agent a question and suspend this run until the peer responds.${peerDesc ? `\nPeers:\n${peerDesc}` : ""}`,
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string" },
          question: { type: "string" },
        },
        required: ["agent_id", "question"],
      },
      sideEffect: "read_only",
      execute: async (args, ctx) => {
        const targetId = String(args.agent_id);
        const tainted = Boolean(opts?.tainted);
        return childRunsPending({
          childRunIds: [`peer:${targetId}:${ctx.callId}`],
          waitMode: "all",
          metadata: {
            peer_dispatch: {
              target_agent_id: targetId,
              dedupe_key: `peer_req:${callerAgentId}:${ctx.runId}:${ctx.callId}`,
              priority: 70,
              ...(tainted ? { trigger_trust: "untrusted_external" as const } : {}),
              payload: {
                goal: String(args.question),
                from_agent_id: callerAgentId,
                group_id: opts?.groupId ?? `team:${ctx.runId}`,
                parent_run_id: ctx.runId,
                spawn_depth: 1,
                reply_to_agent_id: callerAgentId,
                reply_to_run_id: ctx.runId,
                reply_to_call_id: ctx.callId,
                tainted,
              },
            },
          },
        });
      },
    });

    return [sendToPeer, askPeer];
  }

  private bind(options?: RuntimeRunOptions): RunAgentOptions {
    return { ...options, tenantId: this.tenantId, store: this.store, blobStore: this.blobStore };
  }

  run(agent: AgentDefinition | AgentSpec, goal: string, opts?: RuntimeRunOptions): Promise<RunOutcome> {
    return runAgent(agent, goal, this.bind(opts));
  }

  stream(agent: AgentDefinition | AgentSpec, goal: string, opts?: RuntimeRunOptions): RunStream {
    return streamAgent(agent, goal, this.bind(opts));
  }

  resume(
    agent: AgentDefinition | AgentSpec,
    ...args: ResumeArgs<Omit<RuntimeRunOptions, "runId" | "continueFrom" | "history">>
  ): Promise<RunOutcome> {
    if (isResumeInput(args)) {
      return resumeAgent(agent, args[0], this.bind(args[1]));
    }
    return resumeAgent(agent, args[0], args[1], this.bind(args[2]));
  }

  listArchives(agentId: string, opts?: ArchiveListOptions): Promise<string[]> {
    return listArchives(this.store, { ...opts, tenantId: this.tenantId, agentId });
  }

  readArchive(agentId: string, runId: string): Promise<RunArchive | null> {
    return readArchive(this.store, { tenantId: this.tenantId, agentId, runId });
  }

  async tickAll(nowOverride?: number): Promise<Record<string, TickReport>> {
    const reports: Record<string, TickReport> = {};
    for (const [id, handle] of this.mounted.entries()) {
      reports[id] = await handle.tickOnce(nowOverride);
    }
    return reports;
  }

  /**
   * Run a single shared RuntimeScheduler across all mounted agents:
   * - ONE global timer + expired suspension poll per cycle
   * - Single cross-agent `claimNextReadyWakeup` bounded by `maxConcurrentRuns`
   * - Immediate in-process wake notification on `inbox.push` / `resolveApproval`
   */
  async start(): Promise<void> {
    if (this.schedulerRunning) return;
    for (const handle of this.mounted.values()) {
      await handle.ensureSchedules();
    }
    this.schedulerRunning = true;

    const runLoop = async () => {
      while (this.schedulerRunning) {
        try {
          const now = this.nowFn();
          const timersFired = await this.store.pollDueTimers(now, this.tenantId);
          const expired = await this.store.pollExpiredSuspensions(now, this.tenantId);
          if (timersFired.length > 0 || expired.length > 0) {
            this.notifyWakeup();
          }

          const lanes = new Map<string, InternalMounted>();
          for (const handle of this.mounted.values()) {
            const lane = handle.worker.childDispatchLane;
            if (lane) lanes.set(lane, handle);
          }
          const agentIds = [...this.mounted.keys(), ...lanes.keys()];
          while (this.schedulerRunning && agentIds.length > 0 && this.activeTasks.size < this.maxConcurrentRuns) {
            const batch = await this.store.claimNextReadyWakeup({
              tenant_id: this.tenantId,
              agent_ids: agentIds,
              worker_id: this.schedulerWorkerId,
              lease_ms: 30_000,
              now_ms: this.nowFn(),
              ...(this.maxCoalescedEvents !== undefined ? { max_coalesced_events: this.maxCoalescedEvents } : {}),
              ...(this.maxCoalescedBytes !== undefined ? { max_coalesced_bytes: this.maxCoalescedBytes } : {}),
              ...(this.maxCoalescedTokens !== undefined ? { max_coalesced_tokens: this.maxCoalescedTokens } : {}),
            });
            if (!batch) break;
            const handle = this.mounted.get(batch.primary.agent_id) ?? lanes.get(batch.primary.agent_id);
            if (!handle) {
              await this.store.nackWakeup({
                lease: batch.lease,
                event_ids: [batch.primary.id, ...batch.coalesced_items.map((c) => c.id)],
                error: `Agent '${batch.primary.agent_id}' is not mounted on runtime`,
                retry_after_ms: 5_000,
                release_lease: true,
                now_ms: this.nowFn(),
              });
              continue;
            }
            const task = (async () => {
              try {
                await handle.worker.executeClaimedBatch(batch);
                await handle.worker.drainOutbox();
              } catch (err) {
                // executeClaimedBatch nacked the wakeup, so it will be retried.
                reportBackgroundError(this.onError, err, { phase: "run", agentId: batch.primary.agent_id });
              }
            })();
            this.activeTasks.add(task);
            void task.finally(() => {
              this.activeTasks.delete(task);
              this.notifyWakeup();
            });
          }

          for (const handle of this.mounted.values()) {
            await handle.worker.drainOutbox();
          }
        } catch (err) {
          // The scheduler keeps running and tries again at the next poll.
          reportBackgroundError(this.onError, err, { phase: "poll" });
        }

        if (!this.schedulerRunning) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (this.wakeResolve === onWake) this.wakeResolve = null;
            resolve();
          }, this.pollIntervalMs);
          const onWake = () => {
            clearTimeout(timer);
            resolve();
          };
          this.wakeResolve = onWake;
        });
      }
    };

    this.schedulerLoopPromise = runLoop();
  }

  async stop(): Promise<void> {
    this.schedulerRunning = false;
    this.notifyWakeup();
    for (const handle of this.mounted.values()) {
      handle.stop();
    }
    if (this.schedulerLoopPromise) {
      await this.schedulerLoopPromise;
      this.schedulerLoopPromise = null;
    }
    if (this.activeTasks.size > 0) {
      await Promise.allSettled([...this.activeTasks]);
    }
  }
}

export function createRuntime(opts: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(opts);
}
