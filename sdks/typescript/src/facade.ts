import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { driveRun } from "./driver.js";
import { LocalFsBlobStore, SqliteAgentStore } from "./native.js";
import type { AgentStore, BlobStore } from "./native.js";
import { ToolRegistry } from "./tools.js";
import type {
  ApprovalDecision,
  GovernancePolicy,
  LLMProvider,
  OutboxMessageRecord,
  OutboxPolicy,
  RiskClassifier,
  RunConfig,
  RunOutcome,
  SkillMetadata,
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
  maxTurns?: number;
  inlineLimitBytes?: number;
  schedules?: AgentScheduleSpec[];
  outbox?: OutboxPolicy & {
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

/** Execute a bounded single-run turn of an AgentSpec with optional host-supplied storage. */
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
  return driveRun(
    {
      tenantId: opts?.tenantId ?? "default",
      agentId: id,
      runId,
      provider: spec.model,
      tools: registry,
      store: opts?.store,
      blobStore: opts?.blobStore,
      riskClassifier: spec.riskClassifier,
      riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
      inlineLimitBytes: spec.inlineLimitBytes,
      now: opts?.nowMs ? () => opts.nowMs! : Date.now,
    },
    { mode: "start", config },
  );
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
  resolveApproval(
    suspensionId: string,
    decision: {
      approved: boolean;
      responder: string;
      reason?: string;
      callId?: string;
      abortTurnOnDeny?: boolean;
    },
  ): Promise<unknown>;
  tickOnce(nowOverride?: number): Promise<TickReport>;
  start(): Promise<void>;
  stop(): void;
}

/**
 * Stateful host container owning storage adapters and hosting one or more stateless Agents.
 */
export class AgentRuntime {
  public readonly store: AgentStore;
  public readonly blobStore?: BlobStore;
  public readonly tenantId: string;
  private readonly pollIntervalMs?: number;
  private readonly nowFn: () => number;
  private readonly mounted = new Map<string, MountedAgentHandle>();

  constructor(opts: AgentRuntimeOptions) {
    this.store = opts.store;
    this.blobStore = opts.blobStore;
    this.tenantId = opts.tenantId ?? "default";
    this.pollIntervalMs = opts.pollIntervalMs;
    this.nowFn = opts.now ?? Date.now;
  }

  /** Mount a stateless AgentSpec onto this runtime's shared store and blobStore. */
  mount(agent: AgentDefinition | AgentSpec): MountedAgentHandle {
    const { id, spec } = unwrapSpec(agent);
    if (this.mounted.has(id)) {
      throw new Error(`Agent '${id}' is already mounted on this runtime`);
    }

    const { deliver: outboxDeliver, ...outboxPolicy } = spec.outbox ?? {
      dedupe_window_ms: 24 * 3600 * 1000,
      max_per_day: 2,
      max_per_hour: 1,
      default_batch_key: "daily-digest",
    };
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
      governance: spec.governance,
      outboxPolicy,
      riskClassifier: spec.riskClassifier,
      riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
      shouldWake: spec.shouldWake,
      deliver,
      pollIntervalMs: this.pollIntervalMs,
      now: this.nowFn,
    });

    let schedulesRegistered = false;
    const ensureSchedules = async () => {
      if (schedulesRegistered || !spec.schedules?.length) return;
      schedulesRegistered = true;
      for (const s of spec.schedules) {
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
    };

    const handle: MountedAgentHandle = {
      id,
      tenantId: this.tenantId,
      worker,
      inbox: {
        push: async (ev) =>
          this.store.pushInbox({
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
          }),
      },
      resolveApproval: async (suspensionId, decision) => {
        const loaded = await this.store.loadSuspension(this.tenantId, suspensionId);
        if (!loaded) throw new Error(`No suspended run for '${suspensionId}'`);
        if (loaded.kind.kind !== "approval") {
          throw new Error(`Suspension '${suspensionId}' is not an approval`);
        }
        const decisions: ApprovalDecision[] = loaded.kind.requests
          .filter((r) => !decision.callId || r.call_id === decision.callId)
          .map((r) => ({
            call_id: r.call_id,
            approved: decision.approved,
            responder: decision.responder,
            reason: decision.reason,
          }));
        return this.store.pushInbox({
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
    opts?: { runId?: string; nowMs?: number },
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

  async start(): Promise<void> {
    for (const handle of this.mounted.values()) {
      await handle.start();
    }
  }

  stop(): void {
    for (const handle of this.mounted.values()) {
      handle.stop();
    }
  }
}

export function createRuntime(opts: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(opts);
}
