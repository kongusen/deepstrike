import { randomUUID } from "node:crypto";
import { driveRun, type DriveRunMode } from "./driver.js";
import type { RunEvent } from "./events.js";
import {
  hostComputeStepDigest,
  hostDeriveWakeupRunId,
  hostMergeOutboxPolicy,
  hostPlanWakeup,
  type AgentStore,
  type BlobStore,
} from "./native.js";
import { createAlwaysOnTools, ToolRegistry } from "./tools.js";
import type {
  GovernancePolicy,
  LLMProvider,
  OutboxMessageRecord,
  OutboxPolicy,
  RiskClassifier,
  RunOutcome,
  SkillMetadata,
  ToolDef,
  WakeupBatch,
} from "./types.js";

export class FlowSuspendedError extends Error {
  readonly runId: string;
  readonly suspensionId: string;
  readonly suspensionKind: unknown;
  readonly stepKey: string;
  readonly snapshot: unknown;

  constructor(opts: {
    runId: string;
    suspensionId: string;
    suspensionKind: unknown;
    stepKey: string;
    snapshot: unknown;
  }) {
    super(`durableFlow step '${opts.stepKey}' suspended on '${opts.suspensionId}'`);
    this.name = "FlowSuspendedError";
    this.runId = opts.runId;
    this.suspensionId = opts.suspensionId;
    this.suspensionKind = opts.suspensionKind;
    this.stepKey = opts.stepKey;
    this.snapshot = opts.snapshot;
  }
}

export interface AlwaysOnWorkerOptions {
  tenantId?: string;
  agentId: string;
  workerId?: string;
  store: AgentStore;
  blobStore?: BlobStore;
  provider: LLMProvider;
  systemPrompt?: string;
  directives?: string[];
  tools?: ToolDef[];
  skills?: SkillMetadata[];
  governance?: GovernancePolicy;
  outboxPolicy?: Partial<OutboxPolicy>;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
  cancelSignal?: AbortSignal;
  /** Optional 0-token Pre-Wake filter: return false to ack and stay asleep without invoking LLM. */
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
  /** Optional outbound delivery hook for Outbox messages. */
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  leaseMs?: number;
  /** How often a running wakeup renews its lease. Default: a third of `leaseMs`, at least 1 s. */
  leaseRenewIntervalMs?: number;
  pollIntervalMs?: number;
  approvalChannel?: string;
  now?: () => number;
}

/**
 * The worker could not renew its lease mid-run, so another worker may now own the agent.
 * The run was stopped before its next effect; the wakeup is retried once the lease is free.
 */
export class LeaseLostError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LeaseLostError";
  }
}

export class AlwaysOnWorker {
  private readonly tenantId: string;
  private readonly workerId: string;
  private readonly outboxPolicy: OutboxPolicy;
  private readonly leaseMs: number;
  private running = false;
  private timerHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: AlwaysOnWorkerOptions) {
    this.tenantId = opts.tenantId ?? "default";
    this.workerId = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.outboxPolicy = hostMergeOutboxPolicy(opts.outboxPolicy);
    this.leaseMs = opts.leaseMs ?? 30_000;
  }

  /** Execute one complete Always-On poll cycle (timers -> expired suspensions -> 1 wakeup -> outbox). */
  async tickOnce(nowOverride?: number): Promise<{ woke: boolean; outcome?: RunOutcome; deliveredOutbox: number }> {
    const clock = nowOverride !== undefined ? () => nowOverride : (this.opts.now ?? Date.now);
    const now = clock();

    await this.opts.store.pollDueTimers(now);
    await this.opts.store.pollExpiredSuspensions(now);

    let woke = false;
    let outcome: RunOutcome | undefined;

    const batch = await this.opts.store.claimNextWakeup({
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      worker_id: this.workerId,
      lease_ms: this.leaseMs,
      now_ms: now,
    });

    if (batch) {
      const execRes = await this.executeClaimedBatch(batch, nowOverride);
      woke = execRes.woke;
      outcome = execRes.outcome;
    }

    const deliveredOutbox = await this.drainOutbox(nowOverride);
    return { woke, outcome, deliveredOutbox };
  }

  /** Execute a batch that has already been claimed (used by `tickOnce` and shared `RuntimeScheduler`). */
  async executeClaimedBatch(
    batch: WakeupBatch,
    nowOverride?: number,
  ): Promise<{ woke: boolean; outcome?: RunOutcome }> {
    const clock = nowOverride !== undefined ? () => nowOverride : (this.opts.now ?? Date.now);
    const ackedIds = [batch.primary.id, ...batch.coalesced_items.map((e) => e.id)];
    let lease = batch.lease;
    const leaseGuard = new AbortController();
    const renewTimer = setInterval(() => {
      this.opts.store
        .renewLease({ lease, extend_ms: this.leaseMs, now_ms: clock() })
        .then((next) => {
          lease = next;
        })
        .catch((err) => {
          // Another worker may own this agent now: stop the run before it dispatches more effects.
          clearInterval(renewTimer);
          const reason = err instanceof Error ? err.message : String(err);
          leaseGuard.abort(
            new LeaseLostError(`lost the lease on agent '${this.opts.agentId}': ${reason}`, { cause: err }),
          );
        });
    }, this.opts.leaseRenewIntervalMs ?? Math.max(1_000, Math.floor(this.leaseMs / 3)));

    let outcome: RunOutcome | undefined;
    try {
      const allowWake = this.opts.shouldWake ? await this.opts.shouldWake(batch) : true;
      if (!allowWake) {
        await this.opts.store.ackWakeup({
          lease,
          event_ids: ackedIds,
          release_lease: true,
          now_ms: clock(),
        });
      } else {
        outcome = await this.executeWakeupBatch(batch, ackedIds, clock, leaseGuard.signal);
        if (outcome.status !== "suspended") {
          await this.opts.store.completeRun({
            tenant_id: this.tenantId,
            run_id: outcome.runId,
            status: outcome.status,
            output_json: { output: outcome.output ?? "", reason: outcome.reason },
            tokens_used: Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0),
            cost_used_usd: 0,
            lease,
            acked_inbox_ids: ackedIds,
            now_ms: clock(),
          });
        }
      }
      return { woke: true, outcome };
    } catch (err) {
      // Best effort: after a lost lease the nack is fenced off, and its error must not hide
      // why the run stopped. An event that is not nacked is retried once its lease expires.
      await this.opts.store
        .nackWakeup({
          lease,
          event_ids: ackedIds,
          error: err instanceof Error ? err.message : String(err),
          retry_after_ms: 5_000,
          release_lease: true,
          now_ms: clock(),
        })
        .catch(() => {});
      throw err;
    } finally {
      clearInterval(renewTimer);
    }
  }

  /** Claim and deliver due outbox messages for this agent. */
  async drainOutbox(nowOverride?: number): Promise<number> {
    if (!this.opts.deliver) return 0;
    const clock = nowOverride !== undefined ? () => nowOverride : (this.opts.now ?? Date.now);
    let deliveredOutbox = 0;
    const due = await this.opts.store.claimDueOutbox({
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      now_ms: clock(),
      limit: 20,
    });
    for (const msg of due) {
      try {
        await this.opts.deliver(msg);
        await this.opts.store.markOutboxDelivered({
          tenant_id: this.tenantId,
          message_id: msg.id,
          now_ms: clock(),
        });
        deliveredOutbox += 1;
      } catch {
        await this.opts.store.markOutboxFailed({
          tenant_id: this.tenantId,
          message_id: msg.id,
          retry_after_ms: 60_000,
          now_ms: clock(),
        });
      }
    }
    return deliveredOutbox;
  }

  private async executeWakeupBatch(
    batch: WakeupBatch,
    ackedIds: string[],
    nowFn: () => number,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    // Every attempt at this wakeup drives the same run. If an earlier attempt was interrupted
    // after checkpointing, continue from there: its calls keep their ids, so the effect journal
    // recognises the ones that already started.
    const derivedRunId = hostDeriveWakeupRunId(batch);
    const checkpoint = await this.opts.store.loadRunCheckpoint(this.tenantId, derivedRunId);

    let loaded: Awaited<ReturnType<AgentStore["loadSuspension"]>> = null;
    if (batch.primary.kind === "suspension_resolved" && !checkpoint) {
      const suspId = String(batch.primary.payload_json.suspension_id ?? "");
      loaded = await this.opts.store.loadSuspension(this.tenantId, suspId);
      if (!loaded) {
        throw new Error(`Suspended run not found for suspension_id='${suspId}'`);
      }
    }

    const runId = loaded?.run_id ?? derivedRunId;
    const alwaysOnTools = createAlwaysOnTools(this.opts.store, {
      tenantId: this.tenantId,
      agentId: this.opts.agentId,
      runId,
      outboxPolicy: this.outboxPolicy,
      now: nowFn,
    });
    const registry = new ToolRegistry([...(this.opts.tools ?? []), ...alwaysOnTools]);

    // Only a run that starts from scratch needs memory and skills for its prompt.
    const fresh = !checkpoint && !loaded;
    const memoryIndex = fresh ? await this.opts.store.listMemoryIndex(this.tenantId, this.opts.agentId) : [];
    const storeSkills = fresh ? await this.opts.store.listSkillCatalog(this.tenantId, this.opts.agentId) : [];
    const skills = storeSkills.length > 0 ? storeSkills : (this.opts.skills ?? []);

    const plan = hostPlanWakeup({
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      batch,
      suspension: loaded ?? undefined,
      checkpoint,
      system_prompt: this.opts.systemPrompt ?? "You are an always-on assistant.",
      directives: this.opts.directives ?? [],
      memory_index: memoryIndex,
      skills,
      tools: registry.schemas(),
      governance: this.opts.governance ?? {},
      now_ms: nowFn(),
    });

    let mode: DriveRunMode;
    if (plan.mode === "start") {
      // Idempotent: a retry after a failure before any checkpoint starts the run over.
      await this.opts.store.createRun(plan.create_run_cmd);
      mode = { mode: "start", config: plan.config };
    } else if (plan.mode === "resume") {
      mode = { mode: "resume", snapshot: plan.snapshot, input: plan.input };
    } else {
      mode = { mode: "checkpoint", snapshot: plan.snapshot };
    }

    return driveRun(
      {
        tenantId: this.tenantId,
        agentId: this.opts.agentId,
        runId: plan.run_id,
        provider: this.opts.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: this.opts.riskClassifier,
        riskClassifierTimeoutMs: this.opts.riskClassifierTimeoutMs,
        defaultToolTimeoutMs: this.opts.defaultToolTimeoutMs,
        maxRunWallMs: this.opts.maxRunWallMs,
        onEvent: this.opts.onEvent,
        triggerTrust: plan.trigger_trust,
        tainted: plan.tainted,
        lease: batch.lease,
        ackedInboxIds: ackedIds,
        approvalChannel: this.opts.approvalChannel,
        now: nowFn,
        signal,
        cancelSignal: this.opts.cancelSignal,
      },
      mode,
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tickOnce();
      } catch {
        // Nack handles retries; loop keeps running
      }
      if (this.running) {
        this.timerHandle = setTimeout(loop, this.opts.pollIntervalMs ?? 500);
      }
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }
}

function formatWakeupGoal(batch: WakeupBatch): string {
  const header = `[WAKEUP source=${batch.primary.source} kind=${batch.primary.kind} coalesced=${batch.coalesced_count}]`;
  if (batch.coalesced_count <= 1) {
    return `${header}\n${JSON.stringify(batch.primary.payload_json)}`;
  }
  const all = [batch.primary, ...batch.coalesced_items].map((e) => e.payload_json);
  return `${header}\nBatch payloads (${all.length} events):\n${JSON.stringify(all)}`;
}

// ── Code-Level Durable Flow (Step Memoization + RunGroup, Zero Rust DAG) ────

export interface DurableFlowContext {
  agent(
    stepKey: string,
    prompt: string,
    opts?: {
      systemPrompt?: string;
      tools?: ToolDef[];
      governance?: GovernancePolicy;
      tainted?: boolean;
    },
  ): Promise<{ output: string; memoHit: boolean }>;
  parallel<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]>;
}

export async function durableFlow<R>(
  opts: {
    store: AgentStore;
    blobStore?: BlobStore;
    provider: LLMProvider;
    tenantId?: string;
    groupId: string;
    agentId?: string;
    maxConcurrent?: number;
    maxTotalRuns?: number;
    maxTotalTokens?: number;
    maxTotalCostUsd?: number;
    now?: () => number;
  },
  fn: (ctx: DurableFlowContext) => Promise<R>,
): Promise<R> {
  const tenantId = opts.tenantId ?? "default";
  const agentId = opts.agentId ?? "flow-agent";
  const nowFn = opts.now ?? Date.now;
  const maxConcurrent = opts.maxConcurrent ?? 4;

  const existing = await opts.store.getRunGroup(tenantId, opts.groupId);
  if (!existing) {
    await opts.store.createRunGroup({
      tenant_id: tenantId,
      group_id: opts.groupId,
      root_agent_id: agentId,
      max_total_runs: opts.maxTotalRuns ?? null,
      max_concurrent: maxConcurrent,
      max_spawn_depth: 3,
      max_total_tokens: opts.maxTotalTokens ?? null,
      max_total_cost_usd: opts.maxTotalCostUsd ?? null,
      tainted: false,
      now_ms: nowFn(),
    });
  }

  let active = 0;
  const waiters: Array<() => void> = [];
  const withSemaphore = async <T>(work: () => Promise<T>): Promise<T> => {
    while (active >= maxConcurrent) {
      await new Promise<void>((res) => waiters.push(res));
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };

  const ctx: DurableFlowContext = {
    async agent(stepKey, prompt, stepOpts) {
      const registry = new ToolRegistry(stepOpts?.tools ?? []);
      const modelId =
        (opts.provider as { modelId?: string; model?: string }).modelId ??
        (opts.provider as { modelId?: string; model?: string }).model ??
        "";
      const digest = hostComputeStepDigest({
        step_key: stepKey,
        prompt,
        system_prompt: stepOpts?.systemPrompt ?? "You are a focused task agent.",
        tools: registry.schemas(),
        governance: stepOpts?.governance ?? {},
        model_id: modelId,
      });
      const runId = `${opts.groupId}:${stepKey}:${randomUUID().slice(0, 6)}`;

      return withSemaphore(async () => {
        const slot = await opts.store.acquireGroupSlot({
          tenant_id: tenantId,
          group_id: opts.groupId,
          run_id: runId,
          agent_id: agentId,
          parent_run_id: null,
          spawn_depth: 1,
          parent_tainted: Boolean(stepOpts?.tainted),
          step_memo_key: stepKey,
          input_digest: digest,
          now_ms: nowFn(),
        });

        if (slot.MemoHit) {
          const hit = slot.MemoHit.output_json as { output?: string };
          return { output: hit?.output ?? "", memoHit: true };
        }

        const outcome = await driveRun(
          {
            tenantId,
            agentId,
            runId,
            provider: opts.provider,
            tools: registry,
            store: opts.store,
            blobStore: opts.blobStore,
            tainted: Boolean(slot.Admitted?.tainted),
            now: nowFn,
          },
          {
            mode: "start",
            config: {
              run_id: runId,
              goal: prompt,
              system_prompt: stepOpts?.systemPrompt ?? "You are a focused task agent.",
              tools: registry.schemas(),
              governance: stepOpts?.governance,
            },
          },
        );

        const outText = outcome.output ?? "";
        if (outcome.status === "suspended") {
          throw new FlowSuspendedError({
            runId,
            suspensionId: outcome.suspensionId ?? "",
            suspensionKind: outcome.suspensionKind,
            stepKey,
            snapshot: outcome.snapshot,
          });
        }
        await opts.store.completeRun({
          tenant_id: tenantId,
          run_id: runId,
          status: outcome.status === "completed" ? "completed" : outcome.status === "cancelled" ? "cancelled" : "failed",
          output_json: { output: outText },
          tokens_used: Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0),
          cost_used_usd: 0,
          lease: null,
          acked_inbox_ids: [],
          now_ms: nowFn(),
        });

        if (outcome.status !== "completed") {
          throw new Error(`durableFlow step '${stepKey}' failed: ${outcome.reason ?? outcome.status}`);
        }
        return { output: outText, memoHit: false };
      });
    },
    async parallel(items, mapper) {
      return Promise.all(items.map((item, idx) => mapper(item, idx)));
    },
  };

  return fn(ctx);
}
