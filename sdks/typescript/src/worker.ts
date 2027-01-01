import { offloadPayloadAttachments } from "./attachments.js";
import { resolveRecovery } from "./providers.js";
import { DeepStrikeError } from "./error.js";
import { randomUUID } from "node:crypto";
import { driveRun, type DriveRunMode } from "./driver.js";
import type { RunEvent } from "./events.js";
import type { AgentDefinition, AgentSpec } from "./facade.js";
import {
  hostComputeStepDigest,
  hostDeriveWakeupRunId,
  hostMergeOutboxPolicy,
  hostPlanDelivery,
  hostPlanWakeup,
  hostPlanSubagent,
  hostResolveInboxTriggerTrust,
  type AgentStore,
  type BlobStore,
  type PushInboxInput,
} from "./native.js";
import { createSubagentTools, hasDelegations, SubagentCoordinator, waitContracts } from "./subagents.js";
import { createAlwaysOnTools, ToolRegistry } from "./tools.js";
import type {
  ControlPoller,
  DelegationPolicy,
  GovernancePolicy,
  LLMProvider,
  RecoveryPolicy,
  MemoryProposalHandler,
  OutboxMessageRecord,
  OutboxPolicy,
  PreparedRequest,
  RiskClassifier,
  RunConfig,
  RunFailedHandler,
  RunLineage,
  RunOutcome,
  SkillMetadata,
  ToolDef,
  WakeupBatch,
} from "./types.js";

export class FlowSuspendedError extends DeepStrikeError {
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
    super("suspended", `durableFlow step '${opts.stepKey}' suspended on '${opts.suspensionId}'`);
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
  recovery?: RecoveryPolicy;
  /** Keep every run's decision history in `store`; see `AgentSpec.archive`. */
  archive?: boolean;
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
  /** See `AgentSpec.approvalTimeoutMs`. */
  approvalTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  maxTurns?: number;
  inlineLimitBytes?: number;
  onEvent?: (event: RunEvent) => void;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  /** See `AgentSpec.taintedMemoryProposals`. */
  taintedMemoryProposals?: boolean;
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
  /** See `AgentSpec.onRunFailed`. */
  onRunFailed?: RunFailedHandler;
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
export class LeaseLostError extends DeepStrikeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("lease_lost", message, options);
    this.name = "LeaseLostError";
  }
}

interface ExecutedWakeup {
  outcome: RunOutcome;
  goal: string;
  hostMetadata?: Record<string, unknown>;
  tainted?: boolean;
}

export class AlwaysOnWorker {
  private readonly tenantId: string;
  private readonly workerId: string;
  private readonly outboxPolicy: OutboxPolicy;
  private readonly leaseMs: number;
  readonly childDispatchLane?: string;
  private running = false;
  private timerHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: AlwaysOnWorkerOptions) {
    if (opts.recovery !== undefined) resolveRecovery(opts.provider, opts.recovery);
    this.tenantId = opts.tenantId ?? "default";
    this.workerId = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.outboxPolicy = hostMergeOutboxPolicy(opts.outboxPolicy);
    this.leaseMs = opts.leaseMs ?? 30_000;
    if (opts.delegation?.durableChildWaits && opts.delegation.durableChildRuns !== false) {
      this.childDispatchLane = hostPlanSubagent({ op: "wait_lane", tenant_id: this.tenantId, agent_id: opts.agentId });
    }
  }

  /** Execute one complete Always-On poll cycle (timers -> expired suspensions -> 1 wakeup -> outbox). */
  async tickOnce(nowOverride?: number): Promise<{ woke: boolean; outcome?: RunOutcome; deliveredOutbox: number }> {
    const clock = nowOverride !== undefined ? () => nowOverride : (this.opts.now ?? Date.now);
    const now = clock();

    await this.opts.store.pollDueTimers(now, this.tenantId);
    await this.opts.store.pollExpiredSuspensions(now, this.tenantId);

    let woke = false;
    let outcome: RunOutcome | undefined;

    const claim = {
      tenant_id: this.tenantId,
      agent_id: this.opts.agentId,
      worker_id: this.workerId,
      lease_ms: this.leaseMs,
      now_ms: now,
      ...(this.opts.maxCoalescedEvents !== undefined ? { max_coalesced_events: this.opts.maxCoalescedEvents } : {}),
      ...(this.opts.maxCoalescedBytes !== undefined ? { max_coalesced_bytes: this.opts.maxCoalescedBytes } : {}),
      ...(this.opts.maxCoalescedTokens !== undefined ? { max_coalesced_tokens: this.opts.maxCoalescedTokens } : {}),
    };
    const batch = await this.opts.store.claimNextWakeup(claim) ??
      (this.childDispatchLane && await this.opts.store.claimNextWakeup({ ...claim, agent_id: this.childDispatchLane }));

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
    if (!hostPlanSubagent({
      op: "wait_batch", tenant_id: this.tenantId, agent_id: this.opts.agentId, dispatch_lane: this.childDispatchLane, batch,
    })) {
      throw new Error("wakeup_lease_mismatch");
    }
    const ackedIds = [batch.primary.id, ...batch.coalesced_items.map((e) => e.id)];
    // A scheduler may have queued this batch before the last lease expired.
    let lease = await this.opts.store.renewLease({ lease: batch.lease, extend_ms: this.leaseMs, now_ms: clock() })
      .catch(err => { throw new LeaseLostError(`lost the lease on agent '${this.opts.agentId}': ${String(err)}`, { cause: err }); });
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
      if ((batch.primary.agent_id === this.childDispatchLane) !== (batch.primary.kind === "subagent_dispatch")) {
        await this.opts.store.ackWakeup({ lease, event_ids: ackedIds, release_lease: true, now_ms: clock() });
        return { woke: true };
      }
      const internal = ["subagent_dispatch", "subagent_ready"].includes(batch.primary.kind);
      if (internal && await this.handleChildWait(batch, clock, leaseGuard)) return { woke: true };
      const allowWake = internal || !this.opts.shouldWake || await this.opts.shouldWake(batch);
      if (!allowWake) {
        await this.opts.store.ackWakeup({
          lease,
          event_ids: ackedIds,
          release_lease: true,
          now_ms: clock(),
        });
      } else {
        const executed = await this.executeWakeupBatch(batch, ackedIds, clock, leaseGuard);
        if (!executed) return { woke: true };
        outcome = executed.outcome;
        // A background child can lose its write acknowledgement during the final drain.
        if (outcome.status !== "suspended") leaseGuard.signal.throwIfAborted();
        if (outcome.status === "suspended") {
          if (outcome.suspensionKind?.kind === "child_runs" && !outcome.suspensionKind.metadata?.delegation_wait_v1) {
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
          const peerReply = executed.hostMetadata?.peer_reply;
          const reply = peerReply ? hostPlanSubagent({
            op: "peer_reply", tenant_id: this.tenantId, peer_reply: peerReply,
            output: outcome.output || outcome.reason || "", is_error: outcome.status !== "completed",
            tainted: Boolean(executed.tainted), now_ms: doneTs,
          }) : null;
          const costUsedUsd =
            this.opts.estimateCostUsd && outcome.usage
              ? Math.max(0, Number(this.opts.estimateCostUsd(outcome.usage) || 0))
              : 0;
          const followUp = peerReply ? null : await this.failedRunFollowUp(batch, outcome, executed, clock);
          leaseGuard.signal.throwIfAborted();
          const followUps = [reply, followUp].filter((ev) => ev !== null);
          await this.opts.store.completeRun({
            tenant_id: this.tenantId,
            run_id: outcome.runId,
            status: outcome.status,
            output_json: { output: outcome.output ?? "", reason: outcome.reason },
            tokens_used: Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0),
            cost_used_usd: costUsedUsd,
            lease,
            acked_inbox_ids: ackedIds,
            ...(followUps.length ? { follow_up_inbox_events: followUps } : {}),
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

  /** Ask the host what to queue in place of a failed run. */
  private async failedRunFollowUp(
    batch: WakeupBatch, outcome: RunOutcome, run: ExecutedWakeup, clock: () => number,
  ): Promise<PushInboxInput | null> {
    if (!this.opts.onRunFailed || outcome.status !== "failed") return null;
    const host_metadata = run.hostMetadata;
    const tainted = Boolean(run.tainted);
    const followUp = await this.opts.onRunFailed({
      batch, outcome, goal: run.goal, tainted, attempt: hostPlanSubagent({ op: "run_attempt", host_metadata }),
    });
    if (!followUp) return null;
    return hostPlanSubagent({
      op: "run_follow_up", tenant_id: this.tenantId, agent_id: this.opts.agentId, run_id: outcome.runId, host_metadata,
      follow_up: {
        payload: await offloadPayloadAttachments(followUp.payload, this.tenantId, this.opts.blobStore),
        source: followUp.source, kind: followUp.kind, trigger_trust: followUp.triggerTrust,
        dedupe_key: followUp.dedupeKey, priority: followUp.priority, delay_ms: followUp.delayMs,
      },
      tainted, now_ms: clock(),
    });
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
      const { id, tenant_id, agent_id, attempts, status, not_before_ms } = msg;
      const claim = hostPlanDelivery({
        op: "prepare", tenant_id: this.tenantId, agent_id: this.opts.agentId, now_ms: clock(),
        message: { id, tenant_id, agent_id, attempts, status, not_before_ms },
      });
      if (!claim) continue;
      const receipt = { tenant_id: this.tenantId, message_id: id, claim };
      try {
        await this.opts.deliver(msg);
      } catch (err) {
        reportBackgroundError(this.opts.onError, err, {
          phase: "deliver",
          agentId: this.opts.agentId,
          messageId: id,
        });
        await this.opts.store.markOutboxFailed({ ...receipt, retry_after_ms: 60_000, now_ms: clock() });
        continue;
      }
      // A lost acknowledgement is not a failed delivery. Leave the claim intact.
      await this.opts.store.markOutboxDelivered({ ...receipt, now_ms: clock() });
      deliveredOutbox += 1;
    }
    return deliveredOutbox;
  }

  /** A dispatch owns a fresh lease. It can run child drivers, never the parent model. */
  private async handleChildWait(batch: WakeupBatch, clock: () => number, guard: AbortController): Promise<boolean> {
    const loaded = await this.opts.store.loadSuspension(this.tenantId, String(batch.primary.payload_json.suspension_id ?? ""));
    const agents = this.opts.subagents ?? [];
    const plan = hostPlanSubagent({ op: "wait_route", batch, loaded, contracts: waitContracts(agents), now_ms: clock() });
    if (plan.action === "ready") return false;
    if (!loaded && batch.primary.kind === "subagent_ready") {
      const checkpoint = await this.opts.store.loadRunCheckpoint(this.tenantId, hostDeriveWakeupRunId(batch));
      if (checkpoint && hostPlanSubagent({ op: "wait_checkpoint", batch, checkpoint })) return false;
    }
    if (plan.action !== "dispatch" || !loaded) {
      await this.opts.store.ackWakeup({ lease: batch.lease, event_ids: [batch.primary.id], release_lease: true, now_ms: clock() });
      return true;
    }
    if (!this.opts.delegation?.durableChildWaits || this.opts.delegation.durableChildRuns === false) {
      throw new Error("durable_child_waits_disabled");
    }
    const snapshot = loaded.snapshot as {
      config: {host_metadata?: { delegation_lineage?: {group_id?: string; depth: number} }};
      turn_settlement: {assistant_turn: {tool_calls: {id: string; name: string}[]}};
    };
    const lineage = snapshot.config.host_metadata?.delegation_lineage;
    const coordinator = new SubagentCoordinator({
      archive: this.opts.archive,
      agents, parentRunId: loaded.run_id, parentAgentId: this.opts.agentId, tenantId: this.tenantId,
      depth: lineage?.depth, groupId: lineage?.group_id, tainted: loaded.tainted,
      parentSignal: this.opts.cancelSignal, leaseSignal: guard.signal, parentLease: batch.lease,
      onLeaseLost: err => guard.abort(new LeaseLostError(String(err), { cause: err })),
      persistByDefault: true, workerWaitMode: "dispatch", delegation: this.opts.delegation, now: clock,
      store: this.opts.store, blobStore: this.opts.blobStore, onEvent: this.opts.onEvent,
    });
    try {
      coordinator.restoreParentContext(snapshot);
      await coordinator.restoreChildren();
      await coordinator.prepareBatch(snapshot.turn_settlement.assistant_turn.tool_calls);
      const registry = new ToolRegistry(createSubagentTools(coordinator));
      const entries = await Promise.all(plan.calls.map(async call => {
        const output = await registry.get(call.name)!.execute(call.arguments, {
          runId: loaded.run_id, callId: call.id, tainted: loaded.tainted, signal: guard.signal,
          markTainted: () => coordinator.markTainted(),
        });
        if (typeof output !== "string") throw new Error("invalid_child_result");
        return [call.id, output] as const;
      }));
      guard.signal.throwIfAborted();
      const delegations = coordinator.savedDelegations() ?? {};
      coordinator.handOff();
      await this.opts.store.commitSuspension(hostPlanSubagent({
        op: "wait_finish", batch, loaded, outputs: Object.fromEntries(entries), delegations, tainted: coordinator.tainted, now_ms: clock(),
      }));
      return true;
    } finally {
      coordinator.handOff();
    }
  }

  private async executeWakeupBatch(
    batch: WakeupBatch,
    ackedIds: string[],
    nowFn: () => number,
    leaseGuard: AbortController,
  ): Promise<ExecutedWakeup | undefined> {
    const { signal } = leaseGuard;
    // Every attempt at this wakeup drives the same run. If an earlier attempt was interrupted
    // after checkpointing, continue from there: its calls keep their ids, so the effect journal
    // recognises the ones that already started.
    const derivedRunId = hostDeriveWakeupRunId(batch);
    const checkpoint = await this.opts.store.loadRunCheckpoint(this.tenantId, derivedRunId);

    let loaded: Awaited<ReturnType<AgentStore["loadSuspension"]>> = null;
    if (["suspension_resolved", "subagent_ready"].includes(batch.primary.kind) && !checkpoint) {
      const suspId = String(batch.primary.payload_json.suspension_id ?? "");
      loaded = await this.opts.store.loadSuspension(this.tenantId, suspId);
      if (!loaded) {
        // Another resolution (often the timeout) already consumed this round.
        await this.opts.store.ackWakeup({
          lease: batch.lease, event_ids: ackedIds, release_lease: true, now_ms: nowFn(),
        });
        return;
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
    const saved = (checkpoint?.snapshot ?? loaded?.snapshot) as { config?: { host_metadata?: {
      delegation_lineage?: { group_id?: string; depth: number };
    } } } | undefined;
    const lineage = saved?.config?.host_metadata?.delegation_lineage;
    const groupId = lineage?.group_id ?? (typeof payloadObj.group_id === "string" ? payloadObj.group_id : `grp:${runId}`);
    const depth = lineage?.depth ?? (typeof payloadObj.spawn_depth === "number" ? payloadObj.spawn_depth : 0);

    let coordinator: SubagentCoordinator | undefined;
    let tools = baseTools;
    let registry = baseRegistry;
    if (this.opts.subagents?.length || hasDelegations(saved)) {
      const batchUntrusted = [batch.primary, ...batch.coalesced_items].some(
        (ev) => hostResolveInboxTriggerTrust(ev.source, ev.trigger_trust ?? null) === "untrusted_external",
      );
      coordinator = new SubagentCoordinator({
        archive: this.opts.archive,
        agents: this.opts.subagents ?? [],
        parentRunId: runId,
        parentAgentId: this.opts.agentId,
        tenantId: this.tenantId,
        groupId,
        depth,
        tainted: Boolean(checkpoint?.tainted || loaded?.tainted || payloadObj.tainted || batchUntrusted),
        persistByDefault: true,
        workerWaitMode: this.opts.delegation?.durableChildWaits && this.opts.delegation.durableChildRuns !== false
          ? "parent" : undefined,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        onEvent: this.opts.onEvent,
        parentSignal: this.opts.cancelSignal,
        leaseSignal: signal,
        onLeaseLost: err => leaseGuard.abort(new LeaseLostError(`lost child authority: ${String(err)}`, { cause: err })),
        parentLease: batch.lease,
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
      tainted_memory_proposals: Boolean(this.opts.taintedMemoryProposals && this.opts.onMemoryProposal),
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
          return [...userCmds, ...coordinator!.drainVisibleNotices()];
        }
      : this.opts.pollControl;

    // Suspension releases this worker's lease inside driveRun. Drain before
    // that commit and share the same deadline with cleanup on every exit.
    let drain: Promise<void> | undefined;
    const finishChildren = (reason: string) => drain ??= coordinator?.cancelAll(reason);
    if (plan.tainted) coordinator?.markTainted();
    try {
      if (mode.mode !== "start") coordinator?.restoreParentContext(mode.snapshot);
      await coordinator?.restoreChildren();
      const runCtx: Parameters<typeof driveRun>[0] = {
          coordinator,
          checkpointDelegations: coordinator?.durable,
          beforeLeaseRelease: coordinator ? async handoff => {
            if (handoff) {
              coordinator!.handOff();
              drain = Promise.resolve();
            } else await finishChildren("parent_suspended");
          } : undefined,
          tenantId: this.tenantId,
          agentId: this.opts.agentId,
          runId: plan.run_id,
          provider: this.opts.provider,
          recovery: this.opts.recovery,
          archive: this.opts.archive,
          tools: registry,
          store: this.opts.store,
          blobStore: this.opts.blobStore,
          riskClassifier: this.opts.riskClassifier,
          riskClassifierTimeoutMs: this.opts.riskClassifierTimeoutMs,
          taintGuard: this.opts.taintGuard,
          approvalTimeoutMs: this.opts.approvalTimeoutMs,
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
          sharedMemoryAgentId: sharedId,
          lineage: lineage?.group_id || payloadObj.group_id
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
      const { goal } = plan.mode === "start" ? plan.config : (plan.snapshot as { config: RunConfig }).config;
      return { outcome, goal, hostMetadata, tainted: Boolean(runCtx.tainted) };
    } finally {
      await finishChildren("parent_finished");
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
    recovery?: RecoveryPolicy;
    archive?: boolean;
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
      model_id: modelId, agent_id: params.stepAgentId, directives: params.directives ?? [],
      max_turns: params.maxTurns, tainted: Boolean(params.tainted),
      tool_policy: params.tools.map(t => ({ name: t.schema.name, trust_tier: t.trustTier, side_effect: t.sideEffect,
        sensitive: Boolean(t.sensitive), taint_guard_exempt: Boolean(t.taintGuardExempt) })),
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
        const hit = slot.MemoHit.output_json as { output?: string; run_id?: string };
        return { output: hit?.output ?? "", memoHit: true, runId: hit.run_id ?? runId };
      }

      if (!slot.Admitted) throw new Error("step_in_progress");
      const checkStep = async () => {
        const group = await opts.store.getRunGroup(tenantId, opts.groupId);
        if (!group || group.status !== "active") throw new Error("group_cancelled");
        return Boolean(group.tainted);
      };
      let interruptedTokens = 0;
      const lineage: RunLineage = { groupId: opts.groupId, depth: 1, agentId: params.stepAgentId };
      const outcome = await driveRun(
        {
          tenantId,
          agentId: params.stepAgentId,
          runId,
          provider: params.provider,
          recovery: params.recovery,
          archive: params.archive,
          tools: registry,
          store: opts.store,
          blobStore: opts.blobStore,
          riskClassifier: params.riskClassifier,
          onEvent: params.onEvent,
          onMemoryProposal: params.onMemoryProposal,
          lineage,
          checkChildExecution: checkStep,
          onInterruptedUsage: usage => { interruptedTokens = Number(usage.total_tokens ?? 0); },
          tainted: Boolean(slot.Admitted.tainted),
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
      ).catch(async error => {
        // Only settle the running attempt. A lost suspension acknowledgement
        // is fenced in the Store and cannot invalidate the pending approval.
        await opts.store.completeRun({
          tenant_id: tenantId, run_id: runId, status: "failed", output_json: { host_error: true },
          tokens_used: interruptedTokens, cost_used_usd: 0, lease: null, acked_inbox_ids: [], now_ms: nowFn(),
        }).catch(() => {});
        throw error;
      });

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
        output_json: { output: outText, run_id: runId },
        tokens_used: Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0),
        cost_used_usd: 0,
        lease: null,
        acked_inbox_ids: [],
        now_ms: nowFn(),
      });

      if (outcome.status !== "completed") {
        throw new Error(`durableFlow step '${params.stepKey}' failed: ${outcome.reason}`);
      }
      await checkStep();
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
        recovery: spec.recovery,
        archive: spec.archive,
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
