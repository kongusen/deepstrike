import { createHash, randomUUID } from "node:crypto";
import { driveRun } from "./driver.js";
import type { AgentStore, BlobStore } from "./native.js";
import { createAlwaysOnTools, ToolRegistry } from "./tools.js";
import type {
  ApprovalDecision,
  GovernancePolicy,
  LLMProvider,
  OutboxMessageRecord,
  OutboxPolicy,
  RiskClassifier,
  RunConfig,
  RunOutcome,
  ToolDef,
  WakeupBatch,
} from "./types.js";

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
  governance?: GovernancePolicy;
  outboxPolicy?: OutboxPolicy;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  /** Optional 0-token Pre-Wake filter: return false to ack and stay asleep without invoking LLM. */
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
  /** Optional outbound delivery hook for Outbox messages. */
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  leaseMs?: number;
  pollIntervalMs?: number;
  approvalChannel?: string;
  now?: () => number;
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
    this.outboxPolicy = opts.outboxPolicy ?? {
      dedupe_window_ms: 24 * 3600 * 1000,
      max_per_day: 2,
      max_per_hour: 1,
      default_batch_key: "daily-digest",
    };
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
      woke = true;
      const ackedIds = [batch.primary.id, ...batch.coalesced_items.map((e) => e.id)];
      let lease = batch.lease;
      const renewTimer = setInterval(() => {
        this.opts.store
          .renewLease({ lease, extend_ms: this.leaseMs, now_ms: clock() })
          .then((next) => {
            lease = next;
          })
          .catch(() => {});
      }, Math.max(1_000, Math.floor(this.leaseMs / 3)));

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
          outcome = await this.executeWakeupBatch(batch, ackedIds, clock);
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
      } catch (err) {
        await this.opts.store.nackWakeup({
          lease,
          event_ids: ackedIds,
          error: err instanceof Error ? err.message : String(err),
          retry_after_ms: 5_000,
          release_lease: true,
          now_ms: clock(),
        });
        throw err;
      } finally {
        clearInterval(renewTimer);
      }
    }

    let deliveredOutbox = 0;
    if (this.opts.deliver) {
      const due = await this.opts.store.pollDueOutbox(clock(), 20);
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
    }

    return { woke, outcome, deliveredOutbox };
  }

  private async executeWakeupBatch(
    batch: WakeupBatch,
    ackedIds: string[],
    nowFn: () => number,
  ): Promise<RunOutcome> {
    const isSuspensionResume = batch.primary.kind === "suspension_resolved";
    const runId = isSuspensionResume
      ? String(batch.primary.payload_json.run_id ?? `run-${randomUUID()}`)
      : `run-${randomUUID()}`;

    const alwaysOnTools = createAlwaysOnTools(this.opts.store, {
      tenantId: this.tenantId,
      agentId: this.opts.agentId,
      runId,
      outboxPolicy: this.outboxPolicy,
      now: nowFn,
    });
    const registry = new ToolRegistry([...(this.opts.tools ?? []), ...alwaysOnTools]);
    const untrusted = batch.primary.source === "webhook" || batch.primary.source === "email";

    if (isSuspensionResume) {
      const suspId = String(batch.primary.payload_json.suspension_id ?? "");
      const loaded = await this.opts.store.loadSuspension(this.tenantId, suspId);
      if (!loaded) throw new Error(`Suspended run not found for suspension_id='${suspId}'`);

      const p = batch.primary.payload_json;
      let resolution: unknown;
      if (p.timed_out) {
        resolution = { kind: "timed_out", reason: "suspension expired" };
      } else if (Array.isArray(p.decisions)) {
        resolution = {
          kind: "approval",
          decisions: p.decisions as ApprovalDecision[],
          abort_turn_on_deny: Boolean(p.abort_turn_on_deny),
        };
      } else if (p.external_tool_result) {
        resolution = { kind: "external_tool_result", result: p.external_tool_result };
      } else {
        throw new Error(`Unsupported suspension_resolved payload for '${suspId}'`);
      }

      return driveRun(
        {
          tenantId: this.tenantId,
          agentId: this.opts.agentId,
          runId: loaded.run_id,
          provider: this.opts.provider,
          tools: registry,
          store: this.opts.store,
          blobStore: this.opts.blobStore,
          riskClassifier: this.opts.riskClassifier,
          riskClassifierTimeoutMs: this.opts.riskClassifierTimeoutMs,
          triggerTrust: untrusted ? "untrusted_external" : "trusted",
          tainted: loaded.tainted,
          lease: batch.lease,
          ackedInboxIds: ackedIds,
          approvalChannel: this.opts.approvalChannel,
          now: nowFn,
        },
        {
          mode: "resume",
          snapshot: loaded.snapshot,
          input: { type: "suspension_resolved", suspension_id: suspId, resolution },
        },
      );
    }

    const memoryIndex = await this.opts.store.listMemoryIndex(this.tenantId, this.opts.agentId);
    const skills = await this.opts.store.listSkillCatalog(this.tenantId, this.opts.agentId);
    const goal =
      typeof batch.primary.payload_json.goal === "string"
        ? batch.primary.payload_json.goal
        : formatWakeupGoal(batch);

    await this.opts.store.createRun({
      tenant_id: this.tenantId,
      run_id: runId,
      agent_id: this.opts.agentId,
      spawn_depth: 0,
      tainted: untrusted,
      now_ms: nowFn(),
    });

    const config: RunConfig = {
      run_id: runId,
      goal,
      system_prompt: this.opts.systemPrompt ?? "You are an always-on assistant.",
      directives: this.opts.directives ?? [],
      memory_index: memoryIndex,
      memory_writes_enabled: true,
      skills,
      tools: registry.schemas(),
      governance: this.opts.governance,
    };

    return driveRun(
      {
        tenantId: this.tenantId,
        agentId: this.opts.agentId,
        runId,
        provider: this.opts.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: this.opts.riskClassifier,
        riskClassifierTimeoutMs: this.opts.riskClassifierTimeoutMs,
        triggerTrust: untrusted ? "untrusted_external" : "trusted",
        tainted: untrusted,
        lease: batch.lease,
        ackedInboxIds: ackedIds,
        approvalChannel: this.opts.approvalChannel,
        now: nowFn,
      },
      { mode: "start", config },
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
      const digest = createHash("sha256")
        .update(JSON.stringify({ stepKey, prompt, systemPrompt: stepOpts?.systemPrompt ?? "" }))
        .digest("hex");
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

        const registry = new ToolRegistry(stepOpts?.tools ?? []);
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
        await opts.store.completeRun({
          tenant_id: tenantId,
          run_id: runId,
          status: outcome.status === "completed" ? "completed" : "failed",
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
