import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { childRunsPending, offloadPayloadAttachments } from "./attachments.js";
import { driveRun } from "./driver.js";
import type { DriveRunContext } from "./driver.js";
import type { RunEvent } from "./events.js";
import { hostDeriveWakeupRunId, hostMergeOutboxPolicy, LocalFsBlobStore, SqliteAgentStore } from "./native.js";
import type { AgentStore, BlobStore, ToolEffectRecord } from "./native.js";
import { createSubagentTools, SubagentCoordinator } from "./subagents.js";
import { approvalResolution, buildApprovalDecisions, childRunsResolution, tool, ToolRegistry } from "./tools.js";
import type {
  ApprovalDecision,
  ApprovalInput,
  Attachment,
  ControlPoller,
  DelegationPolicy,
  GovernancePolicy,
  InitialKnowledgeItem,
  LLMProvider,
  MemoryIndexEntry,
  MemoryProposalHandler,
  OutboxMessageRecord,
  OutboxPolicy,
  PreparedRequest,
  RiskClassifier,
  RunConfig,
  RunLineage,
  RunOutcome,
  SkillMetadata,
  SubagentPolicy,
  SuspensionResolution,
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
  systemPrompt?: string;
  directives?: string[];
  tools?: ToolDef[];
  skills?: SkillMetadata[];
  governance?: GovernancePolicy;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
  maxTurns?: number;
  inlineLimitBytes?: number;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  /** Policy applied when this agent is invoked as a sub-agent. */
  subagentPolicy?: SubagentPolicy;
  /** Declarative sub-agent roster exposed via `spawn_agent` / `send_to_agent` / `wait_agents` / `cancel_agent`. */
  subagents?: Array<AgentDefinition | AgentSpec>;
  /** Budget, concurrency, approval bubbling, and shared memory settings for delegated sub-agents. */
  delegation?: DelegationPolicy;
  schedules?: AgentScheduleSpec[];
  outbox?: Partial<OutboxPolicy> & {
    deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  };
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
}

export interface RunAgentOptions {
  runId?: string;
  /**
   * The conversation so far, oldest first; the run continues from it. Keep the turns of earlier
   * runs (for example the user's messages and the `output` of each outcome) and pass them here.
   */
  history?: TurnMessage[];
  /** Attachments of the goal, such as images the user sent with it (see `attachment()`). */
  attachments?: Attachment[];
  /**
   * Where the goal came from. `untrusted_external` (a web page, an email, another system's
   * message) marks the run tainted: the risk classifier gets `triggerTrust` and `tainted`, and
   * checkpoints record the taint. Default `trusted`. Pass the same value to `resumeAgent`.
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
}

export interface AgentDefinition {
  readonly id: string;
  readonly spec: Readonly<AgentSpec>;
  run(goal: string, opts?: RunAgentOptions): Promise<RunOutcome>;
}

/** Define a stateless, portable Agent specification decoupled from any storage backend. */
export function defineAgent(spec: AgentSpec): AgentDefinition {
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
    tools: registry,
    store: opts?.store,
    blobStore: opts?.blobStore,
    riskClassifier: spec.riskClassifier,
    riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
    defaultToolTimeoutMs: opts?.defaultToolTimeoutMs ?? spec.defaultToolTimeoutMs,
    maxRunWallMs: opts?.maxRunWallMs ?? spec.maxRunWallMs,
    onEvent,
    triggerTrust: opts?.triggerTrust ?? "trusted",
    tainted: opts?.triggerTrust === "untrusted_external",
    cancelSignal: opts?.signal,
    inlineLimitBytes: spec.inlineLimitBytes,
    pollControl: opts?.pollControl ?? spec.pollControl,
    onMemoryProposal: opts?.onMemoryProposal ?? spec.onMemoryProposal,
    lineage: opts?.lineage,
    onPreparedRequest: opts?.onPreparedRequest,
    now: nowMs !== undefined ? () => nowMs : Date.now,
  };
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
  const runId = opts?.runId ?? `run-${randomUUID()}`;
  const baseTools = spec.tools ?? [];

  let coordinator: SubagentCoordinator | undefined;
  let tools = baseTools;
  const baseCtx = runContext(id, spec, new ToolRegistry(baseTools), runId, opts);

  if (spec.subagents?.length) {
    coordinator = new SubagentCoordinator({
      agents: spec.subagents,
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
    tools: registry,
    pollControl: coordinator
      ? async (info) => {
          const u = userPoll ? (await userPoll(info)) ?? [] : [];
          return [...u, ...coordinator!.drainNotices()];
        }
      : userPoll,
    onPreparedRequest: coordinator
      ? (req) => {
          coordinator!.recordParentRequest(req);
          userPrepared?.(req);
        }
      : userPrepared,
  };

  const config: RunConfig = {
    run_id: runId,
    goal,
    ...(opts?.attachments?.length ? { goal_attachments: opts.attachments } : {}),
    ...(opts?.history?.length ? { history: opts.history } : {}),
    system_prompt: spec.systemPrompt ?? "You are a helpful assistant.",
    directives: spec.directives ?? [],
    ...(opts?.initialKnowledge?.length ? { initial_knowledge: opts.initialKnowledge } : {}),
    ...(opts?.memoryIndex?.length ? { memory_index: opts.memoryIndex } : {}),
    ...(opts?.memoryWritesEnabled !== undefined ? { memory_writes_enabled: opts.memoryWritesEnabled } : {}),
    skills: spec.skills ?? [],
    tools: registry.schemas(),
    governance: spec.governance,
    budget: spec.maxTurns ? { max_turns: spec.maxTurns } : undefined,
  };
  try {
    return await driveRun(ctx, { mode: "start", config });
  } finally {
    coordinator?.cancelAll("parent_finished");
  }
}

/** Stream live `RunEvent` items while driving `runAgent`, returning the final `RunOutcome`. */
export async function* streamAgent(
  agent: AgentDefinition | AgentSpec,
  goal: string,
  opts?: RunAgentOptions,
): AsyncGenerator<RunEvent, RunOutcome, void> {
  const queue: RunEvent[] = [];
  let done = false;
  let notify: (() => void) | null = null;
  let finalOutcome: RunOutcome | undefined;
  let failure: unknown;

  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const userOnEvent = opts?.onEvent;
  void runAgent(agent, goal, {
    ...opts,
    onEvent: (ev) => {
      userOnEvent?.(ev);
      queue.push(ev);
      wake();
    },
  })
    .then((outcome) => {
      finalOutcome = outcome;
      done = true;
      wake();
    })
    .catch((err) => {
      failure = err;
      done = true;
      wake();
    });

  while (!done || queue.length > 0) {
    if (queue.length === 0) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      continue;
    }
    yield queue.shift()!;
  }

  if (failure !== undefined) throw failure;
  return finalOutcome!;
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

/** Continue a run suspended by `runAgent`, from the snapshot its outcome returned. */
export async function resumeAgent(
  agent: AgentDefinition | AgentSpec,
  input: ResumeAgentInput,
  opts?: Omit<RunAgentOptions, "runId">,
): Promise<RunOutcome> {
  const { id, spec } = unwrapSpec(agent);
  const registry = new ToolRegistry(spec.tools ?? []);
  return driveRun(runContext(id, spec, registry, input.runId, opts), {
    mode: "resume",
    snapshot: input.snapshot,
    input: {
      type: "suspension_resolved",
      suspension_id: input.suspensionId,
      resolution: input.resolution,
    },
  });
}

/** A human decision on an approval suspension (moved to `types.ts` / `tools.ts`, re-exported above). */
export async function listUnresolvedToolEffects(
  store: AgentStore,
  opts: { tenantId?: string; runId?: string; limit?: number } = {},
): Promise<ToolEffectRecord[]> {
  if (!store.listToolEffects) throw new Error("this AgentStore does not implement listToolEffects");
  return store.listToolEffects({
    tenant_id: opts.tenantId ?? "default",
    run_id: opts.runId ?? null,
    status: "intent",
    limit: opts.limit ?? 100,
  });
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
 * reporting an unknown outcome. Replaces any outcome already recorded for the call.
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
}

/** Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions. */
export function openLocalStorage(dataDir: string): LocalStorageBundle {
  mkdirSync(dataDir, { recursive: true });
  return {
    dataDir,
    store: SqliteAgentStore.open(join(dataDir, "agent.db")),
    blobStore: new LocalFsBlobStore(join(dataDir, "blobs")),
  };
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

export interface MountedAgentHandle {
  readonly id: string;
  readonly tenantId: string;
  readonly worker: AlwaysOnWorker;
  readonly inbox: {
    push(ev: {
      source: string;
      kind?: string;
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
  private readonly sharedMemoryAgentId?: string;
  private readonly nowFn: () => number;
  private readonly onError?: (err: unknown, info: BackgroundErrorInfo) => void;
  private readonly mounted = new Map<string, InternalMounted>();
  private readonly agentDescriptions = new Map<string, string>();
  private readonly pendingPeerDispatches = new Map<
    string,
    Map<string, { targetAgentId: string; payload: Record<string, unknown>; dedupeKey: string }>
  >();
  private readonly peerReplyTargets = new Map<
    string,
    { replyToAgentId: string; replyToSuspensionId: string; replyToCallId: string }
  >();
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
      throw new Error(`Agent '${id}' is already mounted on this runtime`);
    }
    this.agentDescriptions.set(id, spec.description ?? spec.systemPrompt?.slice(0, 120) ?? "Persistent peer agent");

    const { deliver: outboxDeliver, ...partialOutbox } = spec.outbox ?? {};
    const outboxPolicy = hostMergeOutboxPolicy(partialOutbox);
    const deliver = spec.deliver ?? outboxDeliver;

    const worker = new AlwaysOnWorker({
      tenantId: this.tenantId,
      agentId: id,
      store: this.store,
      blobStore: this.blobStore,
      provider: spec.model,
      systemPrompt: spec.systemPrompt,
      directives: spec.directives,
      tools: spec.tools,
      skills: spec.skills,
      governance: spec.governance,
      outboxPolicy,
      riskClassifier: spec.riskClassifier,
      riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
      defaultToolTimeoutMs: spec.defaultToolTimeoutMs,
      maxRunWallMs: spec.maxRunWallMs,
      maxTurns: spec.maxTurns,
      inlineLimitBytes: spec.inlineLimitBytes,
      onEvent: spec.onEvent,
      pollControl: spec.pollControl,
      onMemoryProposal: spec.onMemoryProposal,
      subagents: spec.subagents,
      delegation: spec.delegation,
      sharedMemoryAgentId: spec.delegation?.sharedMemoryAgentId ?? this.sharedMemoryAgentId,
      onChildRunsSuspended: async (info) => {
        const byCall = this.pendingPeerDispatches.get(info.runId);
        const pending = byCall?.get(info.callId);
        if (!pending) return;
        byCall!.delete(info.callId);
        if (byCall!.size === 0) this.pendingPeerDispatches.delete(info.runId);
        const payload = { ...pending.payload, reply_to_suspension_id: info.suspensionId };
        const pushed = await this.store.pushInbox({
          tenant_id: this.tenantId,
          agent_id: pending.targetAgentId,
          source: "agent",
          kind: "peer_request",
          dedupe_key: pending.dedupeKey,
          priority: 70,
          payload_json: payload,
          available_at_ms: this.nowFn(),
          now_ms: this.nowFn(),
        });
        const peerRunId = hostDeriveWakeupRunId({
          lease: { tenant_id: this.tenantId, agent_id: pending.targetAgentId, worker_id: "", generation: 0, expires_at_ms: 0 },
          primary: {
            id: pushed.event_id,
            tenant_id: this.tenantId,
            agent_id: pending.targetAgentId,
            source: "agent",
            kind: "peer_request",
            priority: 70,
            payload_json: payload,
            status: "queued",
            attempts: 0,
            max_attempts: 5,
            available_at_ms: 0,
            created_at_ms: 0,
          },
          coalesced_items: [],
          coalesced_count: 1,
        });
        this.peerReplyTargets.set(peerRunId, {
          replyToAgentId: id,
          replyToSuspensionId: info.suspensionId,
          replyToCallId: info.callId,
        });
        this.notifyWakeup();
      },
      onWakeupComplete: async ({ batch, outcome }) => {
        const mapped = this.peerReplyTargets.get(outcome.runId);
        this.peerReplyTargets.delete(outcome.runId);
        const p = batch.primary.payload_json as Record<string, unknown> | undefined;
        const replyToAgent = mapped?.replyToAgentId ?? (typeof p?.reply_to_agent_id === "string" ? p.reply_to_agent_id : undefined);
        const replyToSusp = mapped?.replyToSuspensionId ?? (typeof p?.reply_to_suspension_id === "string" ? p.reply_to_suspension_id : undefined);
        const replyToCall = mapped?.replyToCallId ?? (typeof p?.reply_to_call_id === "string" ? p.reply_to_call_id : undefined);
        if (replyToAgent && replyToSusp && replyToCall) {
          await this.resolveChildRuns(
            replyToAgent,
            replyToSusp,
            replyToCall,
            outcome.output ?? outcome.reason ?? "",
            outcome.status !== "completed",
          );
        }
      },
      shouldWake: spec.shouldWake,
      deliver,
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
      inbox: {
        push: async (ev) => {
          const res = await this.store.pushInbox({
            tenant_id: this.tenantId,
            agent_id: id,
            source: ev.source,
            kind: ev.kind ?? "event",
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
        const loaded = await this.store.loadSuspension(this.tenantId, suspensionId);
        if (!loaded) throw new Error(`No suspended run for '${suspensionId}'`);
        if (loaded.kind.kind !== "approval") {
          throw new Error(`Suspension '${suspensionId}' is not an approval`);
        }
        const decisions: ApprovalDecision[] = buildApprovalDecisions(loaded.kind.requests, decision);
        const res = await this.store.pushInbox({
          tenant_id: this.tenantId,
          agent_id: id,
          source: "approval",
          kind: "suspension_resolved",
          dedupe_key: `resolve:${suspensionId}`,
          priority: 90,
          payload_json: {
            suspension_id: suspensionId,
            run_id: loaded.run_id,
            decisions,
            abort_turn_on_deny: Boolean(decision.abortTurnOnDeny),
          },
          available_at_ms: this.nowFn(),
          now_ms: this.nowFn(),
        });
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
  ): Promise<unknown> {
    const res = await this.store.pushInbox({
      tenant_id: this.tenantId,
      agent_id: agentId,
      source: "agent",
      kind: "suspension_resolved",
      dedupe_key: `child_res:${suspensionId}`,
      priority: 90,
      payload_json: {
        suspension_id: suspensionId,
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
      execute: async (args, ctx) => {
        const targetId = String(args.agent_id);
        const res = await this.store.pushInbox({
          tenant_id: this.tenantId,
          agent_id: targetId,
          source: "agent",
          kind: "peer_message",
          dedupe_key: `peer_msg:${callerAgentId}:${ctx.runId}:${ctx.callId}`,
          priority: 60,
          payload_json: {
            goal: String(args.message),
            from_agent_id: callerAgentId,
            group_id: opts?.groupId ?? `team:${ctx.runId}`,
            parent_run_id: ctx.runId,
            tainted: Boolean(opts?.tainted),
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
        let byCall = this.pendingPeerDispatches.get(ctx.runId);
        if (!byCall) {
          byCall = new Map();
          this.pendingPeerDispatches.set(ctx.runId, byCall);
        }
        byCall.set(ctx.callId, {
          targetAgentId: targetId,
          dedupeKey: `peer_req:${callerAgentId}:${ctx.runId}:${ctx.callId}`,
          payload: {
            goal: String(args.question),
            from_agent_id: callerAgentId,
            group_id: opts?.groupId ?? `team:${ctx.runId}`,
            parent_run_id: ctx.runId,
            spawn_depth: 1,
            reply_to_agent_id: callerAgentId,
            reply_to_call_id: ctx.callId,
            tainted: Boolean(opts?.tainted),
          },
        });
        return childRunsPending({ childRunIds: [`peer:${targetId}:${ctx.callId}`], waitMode: "all" });
      },
    });

    return [sendToPeer, askPeer];
  }

  /** Execute a single bounded run of an AgentSpec against this runtime's store & blobStore. */
  run(
    agent: AgentDefinition | AgentSpec,
    goal: string,
    opts?: {
      runId?: string;
      nowMs?: number;
      signal?: AbortSignal;
      defaultToolTimeoutMs?: number;
      maxRunWallMs?: number;
      onEvent?: (event: RunEvent) => void;
    },
  ): Promise<RunOutcome> {
    return runAgent(agent, goal, {
      ...opts,
      tenantId: this.tenantId,
      store: this.store,
      blobStore: this.blobStore,
    });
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
          const timersFired = await this.store.pollDueTimers(now);
          const expired = await this.store.pollExpiredSuspensions(now);
          if (timersFired.length > 0 || expired.length > 0) {
            this.notifyWakeup();
          }

          const agentIds = [...this.mounted.keys()];
          while (this.schedulerRunning && agentIds.length > 0 && this.activeTasks.size < this.maxConcurrentRuns) {
            const batch = await this.store.claimNextReadyWakeup({
              tenant_id: this.tenantId,
              agent_ids: agentIds,
              worker_id: this.schedulerWorkerId,
              lease_ms: 30_000,
              now_ms: this.nowFn(),
            });
            if (!batch) break;
            const handle = this.mounted.get(batch.primary.agent_id);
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
