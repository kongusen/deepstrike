import { randomUUID } from "node:crypto";
import { driveRun, type DriveRunMode } from "./driver.js";
import type { RunEvent } from "./events.js";
import type { AgentDefinition, AgentSpec } from "./facade.js";
import {
  hostComputeStepDigest,
  hostDeriveWakeupRunId,
  hostMergeOutboxPolicy,
  hostPlanWakeup,
  hostResolveInboxTriggerTrust,
  type AgentStore,
  type BlobStore,
} from "./native.js";
import { createSubagentTools, SubagentCoordinator } from "./subagents.js";
import { createAlwaysOnTools, ToolRegistry } from "./tools.js";
import type {
  ControlPoller,
  DelegationPolicy,
  GovernancePolicy,
  LLMProvider,
  MemoryProposalHandler,
  OutboxMessageRecord,
  OutboxPolicy,
  PreparedRequest,
  RiskClassifier,
  RunLineage,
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

/** Where a background loop failed. */
export interface BackgroundErrorInfo {
  /** `poll`: reading due timers, suspensions or wakeups; `run`: running a wakeup; `deliver`: delivering an outbox message. */
  phase: "poll" | "run" | "deliver";
  agentId?: string;
  /** The outbox message, for `deliver`. */
  messageId?: string;
}

/** Hands an error of a background loop to `onError`; an error thrown by `onError` itself is dropped. */
export function reportBackgroundError(
  onError: ((err: unknown, info: BackgroundErrorInfo) => void) | undefined,
  err: unknown,
  info: BackgroundErrorInfo,
): void {
  if (!onError) return;
  try {
    onError(err, info);
  } catch {
    // The loop must keep running.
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
  /** Taint guard; see `DriveRunContext.taintGuard`. Default `"defer"`. */
  taintGuard?: "defer" | "off";
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  maxTurns?: number;
  inlineLimitBytes?: number;
  onEvent?: (event: RunEvent) => void;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  subagents?: Array<AgentDefinition | AgentSpec>;
  delegation?: DelegationPolicy;
  estimateCostUsd?: (usage: Record<string, unknown>) => number;
  sharedMemoryAgentId?: string;
  onChildRunsSuspended?: (info: {
    runId: string;
    suspensionId: string;
    callId: string;
    childRunIds: string[];
    waitMode: "all" | "any";
  }) => Promise<void> | void;
  onWakeupComplete?: (info: { batch: WakeupBatch; outcome: RunOutcome }) => Promise<void> | void;
  cancelSignal?: AbortSignal;
  /** Optional 0-token Pre-Wake filter: return false to ack and stay asleep without invoking LLM. */
  shouldWake?: (batch: WakeupBatch) => Promise<boolean> | boolean;
  /** Optional outbound delivery hook for Outbox messages. Delivery is at-least-once: `deliver` must be idempotent (key external sends on `msg.id` or `msg.dedupe_key`). */
  deliver?: (msg: OutboxMessageRecord) => Promise<void>;
  maxCoalescedEvents?: number;
  maxCoalescedBytes?: number;
  maxCoalescedTokens?: number;
  leaseMs?: number;
  /** How often a running wakeup renews its lease. Default: a third of `leaseMs`, at least 1 s. */
  leaseRenewIntervalMs?: number;
  pollIntervalMs?: number;
  approvalChannel?: string;
  now?: () => number;
  /**
   * Called when the background loop (`start()`) fails to run a wakeup, or `deliver` fails. The
   * loop keeps going either way: a failed wakeup is retried, a failed delivery is retried after
   * a minute. Without it these errors are not reported.
   */
  onError?: (err: unknown, info: BackgroundErrorInfo) => void;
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

    await this.opts.store.pollDueTimers(now, this.tenantId);
    await this.opts.store.pollExpiredSuspensions(now, this.tenantId);

    let woke = false;
    let outcome: RunOutcome | undefined;

    const batch = await this.opts.store.claimNextWakeup({
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      worker_id: this.workerId,
      lease_ms: this.leaseMs,
      now_ms: now,
      ...(this.opts.maxCoalescedEvents !== undefined ? { max_coalesced_events: this.opts.maxCoalescedEvents } : {}),
      ...(this.opts.maxCoalescedBytes !== undefined ? { max_coalesced_bytes: this.opts.maxCoalescedBytes } : {}),
      ...(this.opts.maxCoalescedTokens !== undefined ? { max_coalesced_tokens: this.opts.maxCoalescedTokens } : {}),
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
        const executed = await this.executeWakeupBatch(batch, ackedIds, clock, leaseGuard.signal);
        outcome = executed.outcome;
        if (outcome.status === "suspended") {
          if (outcome.suspensionKind?.kind === "child_runs") {
            await this.opts.onChildRunsSuspended?.({
              runId: outcome.runId,
              suspensionId: outcome.suspensionId ?? "",
              callId: outcome.suspensionKind.call_id,
              childRunIds: outcome.suspensionKind.child_run_ids,
              waitMode: outcome.suspensionKind.wait_mode,
            });
          }
        } else {
          const doneTs = clock();
          const p = (batch.primary.payload_json ?? {}) as Record<string, unknown>;
          const peerReply = executed.hostMetadata?.peer_reply as Record<string, unknown> | undefined;
          const replyAgent =
            typeof peerReply?.agent_id === "string"
              ? peerReply.agent_id
              : typeof p.reply_to_agent_id === "string"
                ? p.reply_to_agent_id
                : undefined;
          const replySusp =
            typeof peerReply?.suspension_id === "string"
              ? peerReply.suspension_id
              : typeof p.reply_to_suspension_id === "string"
                ? p.reply_to_suspension_id
                : undefined;
          const replyCall =
            typeof peerReply?.call_id === "string"
              ? peerReply.call_id
              : typeof p.reply_to_call_id === "string"
                ? p.reply_to_call_id
                : undefined;
          const replyRun =
            typeof peerReply?.run_id === "string"
              ? peerReply.run_id
              : typeof p.reply_to_run_id === "string"
                ? p.reply_to_run_id
                : undefined;
          const followUpEvents =
            replyAgent && replySusp && replyCall
              ? [
                  {
                    tenant_id: this.tenantId,
                    agent_id: replyAgent,
                    source: "agent",
                    kind: "suspension_resolved",
                    // A tainted peer's output is untrusted content: the requester resumes tainted.
                    trigger_trust: executed.tainted ? ("untrusted_external" as const) : ("trusted" as const),
                    dedupe_key: `child_res:${replySusp}`,
                    priority: 90,
                    payload_json: {
                      ...(executed.tainted ? { tainted: true } : {}),
                      suspension_id: replySusp,
                      ...(replyRun ? { run_id: replyRun } : {}),
                      child_runs_result: {
                        call_id: replyCall,
                        output: outcome.output ?? outcome.reason ?? "",
                        is_error: outcome.status !== "completed",
                      },
                    },
                    available_at_ms: doneTs,
                    now_ms: doneTs,
                  },
                ]
              : undefined;
          const costUsedUsd =
            this.opts.estimateCostUsd && outcome.usage
              ? Math.max(0, Number(this.opts.estimateCostUsd(outcome.usage) || 0))
              : 0;
          await this.opts.store.completeRun({
            tenant_id: this.tenantId,
            run_id: outcome.runId,
            status: outcome.status,
            output_json: { output: outcome.output ?? "", reason: outcome.reason },
            tokens_used: Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0),
            cost_used_usd: costUsedUsd,
            lease,
            acked_inbox_ids: ackedIds,
            ...(followUpEvents ? { follow_up_inbox_events: followUpEvents } : {}),
            now_ms: doneTs,
          });
          await this.opts.onWakeupComplete?.({ batch, outcome });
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
      } catch (err) {
        reportBackgroundError(this.opts.onError, err, {
          phase: "deliver",
          agentId: this.opts.agentId,
          messageId: msg.id,
        });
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
  ): Promise<{ outcome: RunOutcome; hostMetadata?: Record<string, unknown>; tainted?: boolean }> {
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
    const baseTools = [...(this.opts.tools ?? []), ...alwaysOnTools];
    const baseRegistry = new ToolRegistry(baseTools);

    // Only a run that starts from scratch needs memory and skills for its prompt.
    const fresh = !checkpoint && !loaded;
    const memoryDocs = fresh ? await this.opts.store.listMemoryDocuments(this.tenantId, this.opts.agentId) : [];
    const sharedId = this.opts.sharedMemoryAgentId ?? this.opts.delegation?.sharedMemoryAgentId;
    const sharedMemoryDocs =
      fresh && sharedId ? await this.opts.store.listMemoryDocuments(this.tenantId, sharedId) : [];
    const storeSkills = fresh ? await this.opts.store.listSkillCatalog(this.tenantId, this.opts.agentId) : [];
    const skills = storeSkills.length > 0 ? storeSkills : (this.opts.skills ?? []);

    // Compute preliminary schemas first; if subagents are attached we add their tools after plan/coordinator setup.
    const payloadObj =
      batch.primary.payload_json && typeof batch.primary.payload_json === "object"
        ? (batch.primary.payload_json as Record<string, unknown>)
        : {};
    const groupId = typeof payloadObj.group_id === "string" ? payloadObj.group_id : `grp:${runId}`;
    const depth = typeof payloadObj.spawn_depth === "number" ? payloadObj.spawn_depth : 0;

    let coordinator: SubagentCoordinator | undefined;
    let tools = baseTools;
    let registry = baseRegistry;
    if (this.opts.subagents?.length) {
      const batchUntrusted = [batch.primary, ...batch.coalesced_items].some(
        (ev) => hostResolveInboxTriggerTrust(ev.source, ev.trigger_trust ?? null) === "untrusted_external",
      );
      coordinator = new SubagentCoordinator({
        agents: this.opts.subagents,
        parentRunId: runId,
        parentAgentId: this.opts.agentId,
        tenantId: this.tenantId,
        groupId,
        depth,
        tainted: Boolean(loaded?.tainted ?? payloadObj.tainted ?? batchUntrusted),
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        onEvent: this.opts.onEvent,
        parentSignal: this.opts.cancelSignal,
        delegation: this.opts.delegation,
        now: nowFn,
      });
      tools = [...baseTools, ...createSubagentTools(coordinator)];
      registry = new ToolRegistry(tools);
    }

    const plan = hostPlanWakeup({
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      batch,
      suspension: loaded ?? undefined,
      checkpoint,
      system_prompt: this.opts.systemPrompt ?? "You are an always-on assistant.",
      directives: this.opts.directives ?? [],
      memory_documents: memoryDocs,
      shared_memory_documents: sharedMemoryDocs,
      skills,
      tools: registry.schemas(),
      governance: this.opts.governance ?? {},
      ...(this.opts.maxTurns !== undefined ? { max_turns: this.opts.maxTurns } : {}),
      now_ms: nowFn(),
    });

    let mode: DriveRunMode;
    let hostMetadata: Record<string, unknown> | undefined;
    if (plan.mode === "start") {
      // Idempotent: a retry after a failure before any checkpoint starts the run over.
      await this.opts.store.createRun(plan.create_run_cmd);
      hostMetadata = plan.config.host_metadata;
      mode = { mode: "start", config: plan.config };
    } else if (plan.mode === "resume") {
      hostMetadata = (plan.snapshot as { config?: { host_metadata?: Record<string, unknown> } } | undefined)?.config
        ?.host_metadata;
      mode = { mode: "resume", snapshot: plan.snapshot, input: plan.input };
    } else {
      hostMetadata = (plan.snapshot as { config?: { host_metadata?: Record<string, unknown> } } | undefined)?.config
        ?.host_metadata;
      mode = { mode: "checkpoint", snapshot: plan.snapshot };
    }

    const mergedPollControl: ControlPoller | undefined = coordinator
      ? async (info) => {
          const userCmds = this.opts.pollControl ? (await this.opts.pollControl(info)) ?? [] : [];
          return [...userCmds, ...coordinator!.drainNotices()];
        }
      : this.opts.pollControl;

    try {
      const runCtx: Parameters<typeof driveRun>[0] = {
          tenantId: this.tenantId,
          agentId: this.opts.agentId,
          runId: plan.run_id,
          provider: this.opts.provider,
          tools: registry,
          store: this.opts.store,
          blobStore: this.opts.blobStore,
          riskClassifier: this.opts.riskClassifier,
          riskClassifierTimeoutMs: this.opts.riskClassifierTimeoutMs,
          taintGuard: this.opts.taintGuard,
          defaultToolTimeoutMs: this.opts.defaultToolTimeoutMs,
          maxRunWallMs: this.opts.maxRunWallMs,
          onEvent: this.opts.onEvent,
          triggerTrust: plan.trigger_trust,
          tainted: plan.tainted,
          lease: batch.lease,
          ackedInboxIds: ackedIds,
          approvalChannel: this.opts.approvalChannel,
          inlineLimitBytes: this.opts.inlineLimitBytes,
          pollControl: mergedPollControl,
          onMemoryProposal: this.opts.onMemoryProposal,
          lineage: payloadObj.group_id
            ? {
                groupId,
                ...(typeof payloadObj.parent_run_id === "string" ? { parentRunId: payloadObj.parent_run_id } : {}),
                depth,
                agentId: this.opts.agentId,
              }
            : undefined,
          onPreparedRequest: coordinator ? (req: PreparedRequest) => coordinator!.recordParentRequest(req) : undefined,
          now: nowFn,
          signal,
          cancelSignal: this.opts.cancelSignal,
      };
      const outcome = await driveRun(runCtx, mode);
      // driveRun latches taint on the context; a peer reply must carry it back to the requester.
      return { outcome, hostMetadata, tainted: Boolean(runCtx.tainted) };
    } finally {
      coordinator?.cancelAll("parent_finished");
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tickOnce();
      } catch (err) {
        // The wakeup was nacked and will be retried; the loop keeps running.
        reportBackgroundError(this.opts.onError, err, { phase: "run", agentId: this.opts.agentId });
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
  /** Run a portable `AgentSpec` / `AgentDefinition` step with `RunGroup` + 0-token Step Memoization. */
  run(
    stepKey: string,
    agent: AgentDefinition | AgentSpec,
    prompt: string,
    opts?: { tainted?: boolean; onEvent?: (event: RunEvent) => void },
  ): Promise<{ output: string; memoHit: boolean; runId: string }>;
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

  const executeStep = async (params: {
    stepKey: string;
    prompt: string;
    stepAgentId: string;
    provider: LLMProvider;
    systemPrompt: string;
    directives?: string[];
    tools: ToolDef[];
    governance?: GovernancePolicy;
    riskClassifier?: RiskClassifier;
    maxTurns?: number;
    onMemoryProposal?: MemoryProposalHandler;
    onEvent?: (event: RunEvent) => void;
    tainted?: boolean;
  }): Promise<{ output: string; memoHit: boolean; runId: string }> => {
    const registry = new ToolRegistry(params.tools);
    const modelId =
      (params.provider as { modelId?: string; model?: string }).modelId ??
      (params.provider as { modelId?: string; model?: string }).model ??
      "";
    const digest = hostComputeStepDigest({
      step_key: params.stepKey,
      prompt: params.prompt,
      system_prompt: params.systemPrompt,
      tools: registry.schemas(),
      governance: params.governance ?? {},
      model_id: modelId,
    });
    const runId = `${opts.groupId}:${params.stepKey}:${randomUUID().slice(0, 6)}`;

    return withSemaphore(async () => {
      const slot = await opts.store.acquireGroupSlot({
        tenant_id: tenantId,
        group_id: opts.groupId,
        run_id: runId,
        agent_id: params.stepAgentId,
        parent_run_id: null,
        spawn_depth: 1,
        parent_tainted: Boolean(params.tainted),
        step_memo_key: params.stepKey,
        input_digest: digest,
        now_ms: nowFn(),
      });

      if (slot.MemoHit) {
        const hit = slot.MemoHit.output_json as { output?: string };
        return { output: hit?.output ?? "", memoHit: true, runId };
      }

      const lineage: RunLineage = { groupId: opts.groupId, depth: 1, agentId: params.stepAgentId };
      const outcome = await driveRun(
        {
          tenantId,
          agentId: params.stepAgentId,
          runId,
          provider: params.provider,
          tools: registry,
          store: opts.store,
          blobStore: opts.blobStore,
          riskClassifier: params.riskClassifier,
          onEvent: params.onEvent,
          onMemoryProposal: params.onMemoryProposal,
          lineage,
          tainted: Boolean(slot.Admitted?.tainted),
          now: nowFn,
        },
        {
          mode: "start",
          config: {
            run_id: runId,
            goal: params.prompt,
            system_prompt: params.systemPrompt,
            directives: params.directives ?? [],
            tools: registry.schemas(),
            governance: params.governance,
            budget: params.maxTurns ? { max_turns: params.maxTurns } : undefined,
          },
        },
      );

      const outText = outcome.output ?? "";
      if (outcome.status === "suspended") {
        throw new FlowSuspendedError({
          runId,
          suspensionId: outcome.suspensionId ?? "",
          suspensionKind: outcome.suspensionKind,
          stepKey: params.stepKey,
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
        throw new Error(`durableFlow step '${params.stepKey}' failed: ${outcome.reason ?? outcome.status}`);
      }
      return { output: outText, memoHit: false, runId };
    });
  };

  const ctx: DurableFlowContext = {
    async agent(stepKey, prompt, stepOpts) {
      const { output, memoHit } = await executeStep({
        stepKey,
        prompt,
        stepAgentId: agentId,
        provider: opts.provider,
        systemPrompt: stepOpts?.systemPrompt ?? "You are a focused task agent.",
        tools: stepOpts?.tools ?? [],
        governance: stepOpts?.governance,
        tainted: stepOpts?.tainted,
      });
      return { output, memoHit };
    },
    async run(stepKey, specOrDef, prompt, stepOpts) {
      const spec = "spec" in specOrDef ? specOrDef.spec : specOrDef;
      const stepAgentId = "spec" in specOrDef ? specOrDef.id : (specOrDef.id ?? agentId);
      return executeStep({
        stepKey,
        prompt,
        stepAgentId,
        provider: spec.model ?? opts.provider,
        systemPrompt: spec.systemPrompt ?? "You are a focused task agent.",
        directives: spec.directives,
        tools: spec.tools ?? [],
        governance: spec.governance,
        riskClassifier: spec.riskClassifier,
        maxTurns: spec.maxTurns,
        onMemoryProposal: spec.onMemoryProposal,
        onEvent: stepOpts?.onEvent ?? spec.onEvent,
        tainted: stepOpts?.tainted,
      });
    },
    async parallel(items, mapper) {
      return Promise.all(items.map((item, idx) => mapper(item, idx)));
    },
  };

  return fn(ctx);
}
