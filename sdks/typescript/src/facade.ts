import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { driveRun } from "./driver.js";
import type { DriveRunContext } from "./driver.js";
import type { RunEvent } from "./events.js";
import { hostMergeOutboxPolicy, LocalFsBlobStore, SqliteAgentStore } from "./native.js";
import type { AgentStore, BlobStore } from "./native.js";
import { ToolRegistry } from "./tools.js";
import type {
  ApprovalDecision,
  ApprovalRequestItem,
  GovernancePolicy,
  LLMProvider,
  OutboxMessageRecord,
  OutboxPolicy,
  RiskClassifier,
  RunConfig,
  RunOutcome,
  SkillMetadata,
  SuspensionKind,
  SuspensionResolution,
  ToolDef,
  WakeupBatch,
} from "./types.js";
import { AlwaysOnWorker } from "./worker.js";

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
  schedules?: AgentScheduleSpec[];
  outbox?: Partial<OutboxPolicy> & {
    deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  };
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
}

export interface RunAgentOptions {
  runId?: string;
  tenantId?: string;
  nowMs?: number;
  store?: AgentStore;
  blobStore?: BlobStore;
  signal?: AbortSignal;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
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
    cancelSignal: opts?.signal,
    inlineLimitBytes: spec.inlineLimitBytes,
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
  const registry = new ToolRegistry(spec.tools ?? []);
  const runId = opts?.runId ?? `run-${randomUUID()}`;
  const config: RunConfig = {
    run_id: runId,
    goal,
    system_prompt: spec.systemPrompt ?? "You are a helpful assistant.",
    directives: spec.directives ?? [],
    skills: spec.skills ?? [],
    tools: registry.schemas(),
    governance: spec.governance,
    budget: spec.maxTurns ? { max_turns: spec.maxTurns } : undefined,
  };
  return driveRun(runContext(id, spec, registry, runId, opts), { mode: "start", config });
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

/** A human decision on an approval suspension. */
export interface ApprovalInput {
  /** Decision for every pending call that `perCall` does not name. */
  approved: boolean;
  responder: string;
  reason?: string;
  /** Per-call overrides, keyed by `call_id`; every key must be a call pending in this suspension. */
  perCall?: Record<string, boolean | { approved: boolean; reason?: string }>;
  abortTurnOnDeny?: boolean;
}

/**
 * Turn a decision into one `ApprovalDecision` per pending call.
 * Every pending call gets an explicit decision, so the kernel never denies one by omission.
 */
export function buildApprovalDecisions(
  requests: readonly ApprovalRequestItem[],
  input: ApprovalInput,
): ApprovalDecision[] {
  const pending = new Set(requests.map((r) => r.call_id));
  const unknown = Object.keys(input.perCall ?? {}).filter((callId) => !pending.has(callId));
  if (unknown.length > 0) {
    throw new Error(
      `perCall names calls not pending in this suspension: ${unknown.join(", ")} ` +
        `(pending: ${[...pending].join(", ")})`,
    );
  }
  return requests.map((r) => {
    const override = input.perCall?.[r.call_id];
    if (override === undefined) {
      return { call_id: r.call_id, approved: input.approved, responder: input.responder, reason: input.reason };
    }
    if (typeof override === "boolean") {
      return { call_id: r.call_id, approved: override, responder: input.responder, reason: input.reason };
    }
    return {
      call_id: r.call_id,
      approved: override.approved,
      responder: input.responder,
      reason: override.reason ?? input.reason,
    };
  });
}

/** Build the resolution for an approval suspension, for `resumeAgent`. */
export function approvalResolution(
  suspensionKind: SuspensionKind | undefined,
  input: ApprovalInput,
): SuspensionResolution {
  if (suspensionKind?.kind !== "approval") {
    throw new Error(`Expected an approval suspension, got '${suspensionKind?.kind ?? "none"}'`);
  }
  return {
    kind: "approval",
    decisions: buildApprovalDecisions(suspensionKind.requests, input),
    abort_turn_on_deny: Boolean(input.abortTurnOnDeny),
  };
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
  now?: () => number;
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
  private readonly nowFn: () => number;
  private readonly mounted = new Map<string, InternalMounted>();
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
    this.nowFn = opts.now ?? Date.now;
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
      onEvent: spec.onEvent,
      shouldWake: spec.shouldWake,
      deliver,
      pollIntervalMs: this.pollIntervalMs,
      now: this.nowFn,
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
            payload_json: ev.payload,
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
              } catch {
                // nack handled inside executeClaimedBatch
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
        } catch {
          // keep scheduler alive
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
