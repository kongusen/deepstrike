import { providerModelId, resolveRecovery } from "./providers.js";
import { archiveStore, DecisionArchiveError } from "./archive.js";
import { createHash } from "node:crypto";
import {
  hydrateRequestAttachments,
  isChildRunsPending,
  isToolResultWithAttachments,
  offloadAttachments,
  offloadConfigAttachments,
} from "./attachments.js";
import type { RunEvent } from "./events.js";
import type { SubagentCoordinator } from "./subagents.js";
import type { AgentStore, BlobStore } from "./native.js";
import { hostPlanMemory, hostPlanSubagent, hostPlanTools, RunKernelHandle, type CallOutcome, type RunMarks, type ToolGate } from "./native.js";
import { formatToolError, formatToolOutputWithBlob, ToolRegistry } from "./tools.js";
import type {
  AuthorizedToolCall,
  ControlPoller,
  HostControlCommand,
  KernelEffect,
  LeaseToken,
  LLMProvider,
  RecoveryPolicy,
  MemoryProposalHandler,
  MemorySlot,
  ModelAttempt,
  ModelDecision,
  ProviderTurnResult,
  PreparedRequest,
  ProviderDelta,
  ResourceOpRequest,
  RiskClassifier,
  RunConfig,
  RunLineage,
  RunEffect,
  RunOutcome,
  RunSnapshot,
  StepOutput,
  SuspensionSpec,
  ToolDef,
  ToolResultEnvelope,
} from "./types.js";

export { DecisionArchiveError } from "./archive.js";

export interface DriveRunContext {
  tenantId: string;
  agentId: string;
  runId: string;
  provider: LLMProvider;
  recovery?: RecoveryPolicy;
  /** Keep this run's decision history in `store`; see `AgentSpec.archive`. */
  archive?: boolean;
  tools: ToolRegistry;
  store?: AgentStore;
  blobStore?: BlobStore;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: RunEvent) => void;
  triggerTrust?: "trusted" | "untrusted_external";
  /**
   * Set it to start the run tainted. From then on the kernel owns the flag: reading this property
   * asks the kernel, setting it reports taint, and nothing clears it.
   */
  tainted?: boolean;
  /**
   * Taint guard. With `"defer"` (the default), once a run is tainted (untrusted trigger, or an
   * `mcp_external` tool result has entered the context) every `write_irreversible` or `sensitive`
   * tool call is suspended for human approval instead of executing. `"off"` disables it and
   * leaves gating to governance rules and the risk classifier.
   */
  taintGuard?: "defer" | "off";
  /** How long a person has to answer an approval of this run. Unset waits forever. */
  approvalTimeoutMs?: number;
  lease?: LeaseToken | null;
  ackedInboxIds?: string[];
  approvalChannel?: string;
  inlineLimitBytes?: number;
  now?: () => number;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
  /** Whose documents a `shared:` id in this run's memory index refers to. */
  sharedMemoryAgentId?: string;
  /** Set by `driveRun` from the run's own config: the records this run was told about. */
  memoryIndex?: RunConfig["memory_index"];
  lineage?: RunLineage;
  onPreparedRequest?: (req: PreparedRequest) => void;
  /**
   * Once aborted, the run stops before its next effect or tool execution and rejects with the
   * signal's reason. The Always-On worker aborts it when it loses its lease, so a run another
   * worker now owns does not keep executing tools.
   */
  signal?: AbortSignal;
  /** Cooperative run cancellation signal mapped to `KernelInput::Cancel`. */
  cancelSignal?: AbortSignal;
  /** A delegated run checks its execution right at dispatch and inherits any new group taint. */
  childOwnerId?: string;
  coordinator?: SubagentCoordinator;
  checkpointDelegations?: boolean;
  checkChildExecution?: (waiting?: boolean) => Promise<boolean>;
  yieldToChildren?: () => Promise<boolean>;
  reenterAfterChildren?: (signal: AbortSignal) => Promise<boolean>;
  onInterruptedUsage?: (usage: Record<string, unknown>) => void;
  /** The worker's suspension commit releases its lease, including authority over children. */
  beforeLeaseRelease?: (handoff: boolean) => Promise<void>;
}

async function checkChildExecution(ctx: DriveRunContext, batchSignal?: AbortSignal, waiting = false): Promise<void> {
  batchSignal?.throwIfAborted();
  if (await ctx.checkChildExecution?.(waiting)) ctx.tainted = true;
  batchSignal?.throwIfAborted();
  ctx.signal?.throwIfAborted();
  ctx.cancelSignal?.throwIfAborted();
}

/** A rejected sibling must not publish a terminal child while another call is unwinding. */
async function gatherEffects<T>(ctx: DriveRunContext, work: Promise<T>[]): Promise<T[]> {
  try {
    return await Promise.all(work);
  } catch (err) {
    if (ctx.checkChildExecution) await Promise.allSettled(work);
    throw err;
  }
}

export type DriveRunMode =
  | { mode: "start"; config: RunConfig }
  | { mode: "resume"; snapshot: unknown; input: unknown }
  /** Restore a checkpoint and re-issue the effects it was about to dispatch. */
  | { mode: "checkpoint"; snapshot: unknown };

/** Whether the runtime wants a checkpoint before these effects are dispatched. */
function savesFirst(
  ctx: DriveRunContext, effects: StepOutput["effects"], claim_approval: boolean, provider_call: boolean,
): boolean {
  const calls: [string, boolean][] = [];
  for (const { effect } of effects) {
    if (effect.type !== "execute_tools") continue;
    for (const { call } of effect.calls) {
      calls.push([call.name, ctx.tools.get(call.name)?.sideEffect === "write_irreversible"]);
    }
  }
  return hostPlanSubagent({
    op: "checkpoint", stored: Boolean(ctx.store), durable_child: Boolean(ctx.childOwnerId), leased: Boolean(ctx.lease),
    durable_delegations: Boolean(ctx.checkpointDelegations), claim_approval, provider_call, calls,
  }).save;
}

type KernelCancelReason =
  | "user_requested"
  | "timeout"
  | "group_cancelled"
  | "host_shutdown"
  | { other: string };

function normalizeCancelReason(reason: unknown): KernelCancelReason {
  if (
    reason === "user_requested" ||
    reason === "timeout" ||
    reason === "group_cancelled" ||
    reason === "host_shutdown"
  ) {
    return reason;
  }
  if (typeof reason === "string" && reason.length > 0) return { other: reason };
  if (reason instanceof Error && reason.name !== "AbortError" && reason.message) {
    return { other: reason.message };
  }
  return "user_requested";
}

function canonicalJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalJsonValue);
  if (val && typeof val === "object") {
    // Preserve every JSON key in legacy root effect hashes, including __proto__.
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[k];
      if (child !== undefined) out[k] = canonicalJsonValue(child);
    }
    return out;
  }
  return val;
}

function sha256Canonical(val: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalJsonValue(val ?? {})))
    .digest("hex");
}

function createCombinedSignal(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal | undefined;
  dispose: () => void;
} {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (active.length === 0) return { signal: undefined, dispose: () => {} };
  const ctrl = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const src of active) {
    if (src.aborted) {
      ctrl.abort(src.reason);
      break;
    }
    const handler = () => ctrl.abort(src.reason);
    src.addEventListener("abort", handler, { once: true });
    cleanups.push(() => src.removeEventListener("abort", handler));
  }
  return {
    signal: ctrl.signal,
    dispose: () => {
      for (const fn of cleanups) fn();
    },
  };
}

function emit(ctx: DriveRunContext, event: RunEvent): void {
  try {
    const out = ctx.lineage && !event.lineage ? { ...event, lineage: ctx.lineage } : event;
    ctx.onEvent?.(out);
  } catch {
    // Telemetry listeners must not crash agent runs.
  }
}

/** Hand the run's taint to the kernel (INV-11). `ctx.tainted` reads and reports to it from here on. */
function bindTaint(ctx: DriveRunContext, kernel: RunKernelHandle): void {
  if (ctx.tainted || ctx.triggerTrust === "untrusted_external") kernel.markTainted();
  Object.defineProperty(ctx, "tainted", {
    configurable: true,
    enumerable: true,
    get: () => kernel.tainted(),
    set: (tainted: unknown) => {
      if (tainted) kernel.markTainted();
    },
  });
}

/**
 * Taint is monotonic (INV-11): a resumed run stays tainted even when the caller didn't pass
 * `triggerTrust`/`tainted` again. The suspension record kept the flag when the run parked.
 */
async function restoreTaint(ctx: DriveRunContext, input: unknown): Promise<void> {
  const resolved = input as { type?: string; suspension_id?: string } | null;
  if (ctx.tainted || !ctx.store || resolved?.type !== "suspension_resolved" || !resolved.suspension_id) return;
  const record = await ctx.store.loadSuspension(ctx.tenantId, resolved.suspension_id);
  if (record?.tainted) ctx.tainted = true;
}

/** What a stopped run already did. The run has ended either way, so an unreadable journal is no error. */
async function stoppedEffects(ctx: DriveRunContext): Promise<{ effects?: RunEffect[] }> {
  if (!ctx.store?.listToolEffects) return {};
  try {
    const rows = await ctx.store.listToolEffects({ tenant_id: ctx.tenantId, run_id: ctx.runId, limit: 1000 });
    return { effects: rows.filter(r => r.status !== "failed").map(r => ({
      callId: r.call_id, toolName: r.tool_name, status: r.status === "committed" ? "committed" : "unresolved",
    })) };
  } catch {
    return {};
  }
}

export async function driveRun(ctx: DriveRunContext, startOrResume: DriveRunMode): Promise<RunOutcome> {
  const nowFn = ctx.now ?? Date.now;
  const wallDeadline =
    ctx.maxRunWallMs !== undefined ? Date.now() + Math.max(1, ctx.maxRunWallMs) : undefined;
  let kernel: RunKernelHandle;
  let step: StepOutput;
  const { mode, lookup } = resolveRecovery(ctx.provider, ctx.recovery);
  const archive = ctx.archive ? archiveStore(ctx.store, ctx.agentId) : undefined;
  const append = async (kind: string, data: unknown) => {
    ctx.signal?.throwIfAborted();
    try {
      await archive!.appendDecision!({
        tenant_id: ctx.tenantId, agent_id: ctx.agentId, run_id: ctx.runId, kind, data,
      });
    } catch (err) {
      throw new DecisionArchiveError(err);
    }
    ctx.signal?.throwIfAborted();
  };
  if (startOrResume.mode !== "start") {
    const { config } = startOrResume.snapshot as { config: RunConfig };
    hostPlanSubagent({ op: "archive_check", metadata: config.host_metadata, enabled: Boolean(archive) });
  }
  const saved = startOrResume.mode === "start" ? undefined : startOrResume.snapshot as { config: RunConfig };
  ctx.memoryIndex = (startOrResume.mode === "start" ? startOrResume.config : saved!.config).memory_index;
  const opened = hostPlanSubagent({
    op: "run_open", mode: startOrResume.mode, stored: Boolean(ctx.store), leased: Boolean(ctx.lease),
    durable_child: Boolean(ctx.childOwnerId), host_metadata: saved?.config.host_metadata,
  });
  const { durable } = opened;
  let previous = opened.model_cursor ?? undefined;
  let replay = opened.replay ?? undefined;
  let pending = opened.pending ?? undefined;
  let claimApproval = opened.claim_approval;
  const writer = () => ({
    tenant_id: ctx.tenantId, run_id: ctx.runId, agent_id: ctx.agentId, lease: ctx.lease, owner_id: ctx.childOwnerId,
  });
  /** The kernel state, and the host facts the runtime saves inside it. */
  const takeSnapshot = () => {
    const snapshot = kernel.snapshot() as RunSnapshot;
    ctx.onInterruptedUsage?.(snapshot.budget_used);
    const marks: RunMarks = {
      trigger_trust: ctx.triggerTrust, archived: Boolean(archive), model_cursor: previous,
      delegations: ctx.coordinator?.savedDelegations(),
    };
    return { snapshot, marks };
  };
  const saveCheckpoint = async (model?: { attempt: ModelAttempt } | { receipt: ModelDecision["receipt"] }) => {
    const { snapshot, marks } = takeSnapshot();
    const { cmd, host_metadata } = hostPlanSubagent({
      op: "run_checkpoint", writer: writer(), tainted: Boolean(ctx.tainted), marks, model, now_ms: nowFn(),
      host_metadata: snapshot.config.host_metadata,
    });
    if (host_metadata) snapshot.config.host_metadata = host_metadata;
    await ctx.store!.saveRunCheckpoint({ ...cmd, snapshot });
  };
  if (startOrResume.mode === "start") {
    const config = await offloadConfigAttachments(startOrResume.config, ctx.tenantId, ctx.blobStore);
    const started = RunKernelHandle.start({
      ...config, offload_results: Boolean(ctx.blobStore),
      ...(ctx.approvalTimeoutMs !== undefined && { approval_timeout_ms: ctx.approvalTimeoutMs }),
    }, nowFn());
    kernel = started.kernel;
    bindTaint(ctx, kernel);
    step = started.initialStep;
  } else if (startOrResume.mode === "resume") {
    kernel = RunKernelHandle.restore(startOrResume.snapshot);
    bindTaint(ctx, kernel);
    await restoreTaint(ctx, startOrResume.input);
    step = kernel.step(startOrResume.input, nowFn());
    if (archive) {
      const saved = startOrResume.snapshot as {turn_settlement?: {active_suspension?: SuspensionSpec}};
      const suspension = saved.turn_settlement?.active_suspension;
      const input = startOrResume.input as {suspension_id: string; resolution: unknown};
      if (suspension) await append(suspension.kind.kind === "approval" ? "approval" : "tool_resolution", {
        suspension_id: input.suspension_id, kind: suspension.kind, resolution: input.resolution,
      });
    }
  } else {
    kernel = RunKernelHandle.restore(
      opened.host_metadata ? { ...saved!, config: { ...saved!.config, host_metadata: opened.host_metadata } } : saved!,
    );
    bindTaint(ctx, kernel);
    step = kernel.outstandingEffects();
  }

  emit(ctx, {
    type: "run_started",
    tenantId: ctx.tenantId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    tsMs: nowFn(),
  });

  const maybeCancelReason = (): KernelCancelReason | null => {
    if (ctx.cancelSignal?.aborted) return normalizeCancelReason(ctx.cancelSignal.reason);
    if (wallDeadline !== undefined && Date.now() >= wallDeadline) return "timeout";
    return null;
  };

  for (;;) {
    ctx.signal?.throwIfAborted();
    if (step.observations.length > 0) {
      for (const obs of step.observations) {
        emit(ctx, {
          type: "kernel_observation",
          runId: ctx.runId,
          observation: obs,
          tsMs: nowFn(),
        });
        if (ctx.store) {
          await ctx.store.appendAudit({
            tenant_id: ctx.tenantId,
            agent_id: ctx.agentId,
            run_id: ctx.runId,
            ts_ms: nowFn(),
            category: "kernel",
            kind: String(obs.kind ?? "observation"),
            payload_json: obs,
          });
        }
      }
    }

    if (step.phase === "terminal") {
      const done = step.effects.find((e) => e.effect.type === "complete");
      if (!done || done.effect.type !== "complete") {
        const failedOutcome: RunOutcome = {
          status: "failed",
          runId: ctx.runId,
          reason: "missing complete effect",
          ...await stoppedEffects(ctx),
        };
        emit(ctx, {
          type: "run_finished",
          runId: ctx.runId,
          status: "failed",
          reason: failedOutcome.reason,
          tsMs: nowFn(),
        });
        return failedOutcome;
      }
      const term = done.effect;
      const status =
        term.reason === "completed"
          ? "completed"
          : term.reason === "cancelled"
            ? "cancelled"
            : "failed";
      if (archive) {
        await ctx.coordinator?.cancelAll("parent_finished");
        ctx.coordinator?.checkArchive();
        ctx.signal?.throwIfAborted();
        await append("terminal", { status, output: term.output, usage: term.usage });
      }
      emit(ctx, {
        type: "run_finished",
        runId: ctx.runId,
        status,
        reason: term.reason,
        tsMs: nowFn(),
      });
      const result = { runId: ctx.runId, output: term.output, reason: term.reason, usage: term.usage };
      return status === "completed"
        ? { ...result, status, messages: kernel.conversationMessages(), tainted: Boolean(ctx.tainted) }
        : { ...result, status, ...await stoppedEffects(ctx) };
    }

    if (step.phase === "suspended") {
      const suspEff = step.effects.find((e) => e.effect.type === "suspend");
      if (!suspEff || suspEff.effect.type !== "suspend") {
        throw new Error("kernel entered suspended phase without Suspend effect");
      }
      const spec = suspEff.effect as { type: "suspend" } & SuspensionSpec;
      const { snapshot, marks } = takeSnapshot();
      const handoff = hostPlanSubagent({
        op: "run_hands_off", kind: spec.kind, stored: Boolean(ctx.store), leased: Boolean(ctx.lease),
      });
      if (ctx.store && ctx.beforeLeaseRelease) {
        await ctx.beforeLeaseRelease(handoff);
        ctx.signal?.throwIfAborted();
      }
      const { cmd, host_metadata } = hostPlanSubagent({
        op: "run_suspend", writer: writer(), stored: Boolean(ctx.store), suspension_id: spec.suspension_id, kind: spec.kind,
        expires_at_ms: spec.expires_at_ms, acked_inbox_ids: ctx.ackedInboxIds ?? [],
        approval_channel: ctx.approvalChannel, tainted: Boolean(ctx.tainted), marks, now_ms: nowFn(),
        host_metadata: snapshot.config.host_metadata,
      });
      if (host_metadata) snapshot.config.host_metadata = host_metadata;
      if (ctx.store) await ctx.store.commitSuspension({ ...cmd, snapshot });
      emit(ctx, {
        type: "suspended",
        runId: ctx.runId,
        suspensionId: spec.suspension_id,
        kind: spec.kind.kind,
        tsMs: nowFn(),
      });
      // Always hand the snapshot back: without a store it is the only way to resume.
      return {
        status: "suspended",
        runId: ctx.runId,
        suspensionId: spec.suspension_id,
        suspensionKind: spec.kind,
        snapshot,
      };
    }

    const immediateCancel = maybeCancelReason();
    if (immediateCancel) {
      step = kernel.step({ type: "cancel", reason: immediateCancel }, nowFn());
      continue;
    }

    // Dispatch independent effects in this step concurrently; skip non-blocking ArchiveContext
    const blocking = step.effects.filter((e) => e.effect.type !== "archive_context");
    for (const env of step.effects) {
      if (env.effect.type === "archive_context" && ctx.blobStore) {
        await ctx.blobStore.put(ctx.tenantId, Buffer.from(JSON.stringify(env.effect), "utf8"));
      }
    }

    const call = blocking.length === 1 && blocking[0].effect.type === "call_provider" ? blocking[0] : undefined;
    if ((replay || pending) && !call) throw new Error("model_decision_mismatch");
    // Keep the request before hydration and before any provider or user callback can mutate it.
    const capture = call && (durable || archive || replay || pending || mode !== "resend")
      ? structuredClone(call.effect as PreparedRequest & { type?: string }) : undefined;
    if (capture) delete capture.type;
    let attempt: ModelAttempt | undefined;
    if (call && capture && !replay && (durable || pending || mode !== "resend")) {
      attempt = hostPlanSubagent({
        op: "model_prepare", scope: modelScope(ctx, call.effect_id), request: capture,
        model_id: providerModelId(ctx.provider), previous_digest: previous, mode, saved: pending,
      });
      pending = undefined;
    }
    if (savesFirst(ctx, blocking, claimApproval, Boolean(call))) {
      claimApproval = false;
      await saveCheckpoint(attempt && { attempt });
    }

    // Let `raceWithInterrupts` settle the race before aborting `providerStop`, so a provider
    // reacting to `signal` never beats the clean `cancelled` / `LeaseLostError` settlement.
    const providerStop = new AbortController();
    const work = call && capture && replay
      ? replayProvider(ctx, call.effect_id, capture, replay, providerStop.signal, previous)
      : attempt && capture
        ? dispatchAttempt(ctx, capture, attempt, lookup, providerStop.signal, nowFn, () => takeSnapshot().snapshot, async sent => {
            if (durable) await saveCheckpoint({ attempt: sent });
            attempt = sent;
          })
        : dispatchStep(blocking, ctx, nowFn, providerStop.signal);
    const raced = await raceWithInterrupts(
      work,
      ctx.signal,
      ctx.cancelSignal,
      wallDeadline,
      providerStop,
    ).catch(err => {
      // A rejected dispatch can still follow a billed provider turn.
      ctx.onInterruptedUsage?.((kernel.snapshot() as { budget_used: Record<string, unknown> }).budget_used);
      throw err;
    });
    ctx.signal?.throwIfAborted();

    if (raced.kind === "cancelled") {
      // Keep the child in cancelling until its outstanding calls acknowledge
      // cancellation. The coordinator bounds how long the parent waits.
      if (ctx.checkChildExecution && ctx.cancelSignal?.aborted) await work.catch(() => {});
      step = kernel.step({ type: "cancel", reason: raced.reason }, nowFn());
      continue;
    }

    if (call) {
      let { turn } = raced.inputs[0] as { turn: ProviderTurnResult };
      if (capture) {
        const receipt = replay ?? hostPlanSubagent({
          op: "model_record", scope: modelScope(ctx, call.effect_id), request: capture, response: turn,
          model_id: providerModelId(ctx.provider), recorded_at_ms: nowFn(), previous_digest: previous, attempt,
        });
        if (durable && !replay) await saveCheckpoint({ receipt });
        ctx.signal?.throwIfAborted();
        if (archive) await append("model", structuredClone({ request: capture, receipt }));
        ctx.signal?.throwIfAborted();
        previous = receipt.digest;
        // Apply exactly the committed response even if a callback retained a mutable reference.
        turn = receipt.response;
        raced.inputs[0] = { type: "provider_turn", effect_id: call.effect_id, turn };
      }
      if (replay) {
        emit(ctx, { type: "provider_replayed", runId: ctx.runId, turn: replay.turn, effectId: call.effect_id,
          digest: replay.digest, tsMs: nowFn() });
        replay = undefined;
      } else {
        emit(ctx, {
          type: "provider_result", runId: ctx.runId, turn: kernel.turn(), effectId: call.effect_id,
          toolCallCount: turn.tool_calls?.length ?? 0, inputTokens: turn.usage?.input_tokens,
          outputTokens: turn.usage?.output_tokens, cacheReadTokens: turn.usage?.cache_read_tokens,
          cacheWriteTokens: turn.usage?.cache_write_tokens, tsMs: nowFn(),
        });
      }
    }

    if (archive) {
      ctx.coordinator?.checkArchive();
      for (const input of raced.inputs) {
        const { type } = input as { type: string };
        if (type === "tool_results" || type === "resource_result") await append(type, input);
      }
      ctx.signal?.throwIfAborted();
    }
    if (ctx.pollControl) {
      const cmds = await ctx.pollControl({ runId: ctx.runId, turn: kernel.turn() });
      for (const rawCmd of cmds ?? []) {
        // A notice carrying untrusted content taints the run before it enters the context.
        const { tainted: cmdTainted, ...cmd } = rawCmd as HostControlCommand & { tainted?: boolean };
        if (cmdTainted) ctx.tainted = true;
        const ctrlStep = kernel.step({ type: "host_control", ...cmd }, nowFn());
        for (const obs of ctrlStep.observations) {
          emit(ctx, { type: "kernel_observation", runId: ctx.runId, observation: obs, tsMs: nowFn() });
        }
      }
    }

    for (const input of raced.inputs) {
      step = kernel.step(input, nowFn());
    }
  }
}

async function raceWithInterrupts<T>(
  work: Promise<T>,
  leaseSignal: AbortSignal | undefined,
  cancelSignal: AbortSignal | undefined,
  wallDeadline: number | undefined,
  providerStop?: AbortController,
): Promise<{ kind: "ok"; inputs: T } | { kind: "cancelled"; reason: KernelCancelReason }> {
  if (!leaseSignal && !cancelSignal && wallDeadline === undefined) {
    return { kind: "ok", inputs: await work };
  }

  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let onLease: (() => void) | undefined;
  let onCancel: (() => void) | undefined;

  const interrupt = new Promise<{ kind: "cancelled"; reason: KernelCancelReason }>((resolve, reject) => {
    if (leaseSignal) {
      if (leaseSignal.aborted) {
        reject(leaseSignal.reason);
        providerStop?.abort(leaseSignal.reason);
        return;
      }
      onLease = () => {
        reject(leaseSignal.reason);
        providerStop?.abort(leaseSignal.reason);
      };
      leaseSignal.addEventListener("abort", onLease, { once: true });
    }
    if (cancelSignal) {
      if (cancelSignal.aborted) {
        resolve({ kind: "cancelled", reason: normalizeCancelReason(cancelSignal.reason) });
        providerStop?.abort(cancelSignal.reason);
        return;
      }
      onCancel = () => {
        resolve({ kind: "cancelled", reason: normalizeCancelReason(cancelSignal.reason) });
        providerStop?.abort(cancelSignal.reason);
      };
      cancelSignal.addEventListener("abort", onCancel, { once: true });
    }
    if (wallDeadline !== undefined) {
      const remaining = Math.max(0, wallDeadline - Date.now());
      wallTimer = setTimeout(() => {
        resolve({ kind: "cancelled", reason: "timeout" });
        providerStop?.abort("timeout");
      }, remaining);
    }
  });

  try {
    return await Promise.race([
      work.then((inputs) => ({ kind: "ok" as const, inputs })),
      interrupt,
    ]);
  } finally {
    if (wallTimer !== undefined) clearTimeout(wallTimer);
    if (leaseSignal && onLease) leaseSignal.removeEventListener("abort", onLease);
    if (cancelSignal && onCancel) cancelSignal.removeEventListener("abort", onCancel);
    // Avoid unhandled rejection if interrupt wins before work settles.
    work.catch(() => {});
  }
}

function modelScope(ctx: DriveRunContext, effect_id: string) {
  return { tenant_id: ctx.tenantId, agent_id: ctx.agentId, run_id: ctx.runId, effect_id };
}

async function replayProvider(ctx: DriveRunContext, effect_id: string, request: PreparedRequest,
  receipt: ModelDecision["receipt"], signal: AbortSignal, previous_digest?: string): Promise<unknown[]> {
  const turn = hostPlanSubagent({ op: "model_replay", scope: modelScope(ctx, effect_id), request, receipt, previous_digest });
  if (ctx.checkChildExecution) await checkChildExecution(ctx, signal);
  ctx.onPreparedRequest?.(structuredClone(request));
  return [{ type: "provider_turn", effect_id, turn }];
}

async function dispatchAttempt(
  ctx: DriveRunContext, request: PreparedRequest, attempt: ModelAttempt, lookup: LLMProvider["lookup"], signal: AbortSignal, now: () => number,
  snapshot: () => { config: RunConfig; budget_used: Record<string, unknown> },
  markSent: (sent: ModelAttempt) => Promise<void>,
): Promise<unknown[]> {
  const budget = attempt.attempts ? snapshot() : undefined;
  const input = { op: "model_dispatch" as const, attempt, max_tokens: budget?.config.budget?.max_tokens,
    total_tokens: Number(budget?.budget_used.total_tokens ?? 0) };
  let plan = hostPlanSubagent(input);
  if (plan.action === "lookup") {
    await checkChildExecution(ctx, signal);
    const recovery = await lookup?.(structuredClone(attempt), { signal });
    await checkChildExecution(ctx, signal);
    plan = hostPlanSubagent({ ...input, recovery: recovery ?? { outcome: "pending" } });
  }
  const effect_id = attempt.scope.effect_id;
  if (plan.action === "recovered") {
    ctx.onPreparedRequest?.(structuredClone(request));
    return [{ type: "provider_turn", effect_id, turn: plan.response }];
  }
  if (plan.action !== "send") throw new Error("model_request_pending");
  return [await sendProvider(ctx, effect_id, structuredClone(request), now, signal, plan, markSent)];
}

async function sendProvider(
  ctx: DriveRunContext, effectId: string, prepared: PreparedRequest, now: () => number, signal: AbortSignal,
  plan?: { attempt: ModelAttempt; estimated_retry_tokens: number }, markSent?: (sent: ModelAttempt) => Promise<void>,
) {
  const request = await hydrateRequestAttachments(prepared, ctx.blobStore);
  await checkChildExecution(ctx, signal);
  ctx.onPreparedRequest?.(structuredClone(request));
  const attempt = plan?.attempt;
  const keyed = attempt && (attempt.mode === "lookup" || attempt.mode === "idempotent"
    || (attempt.mode === "reconcile" && ctx.provider.completeKeyed));
  if (keyed && !ctx.provider.completeKeyed) throw new Error("model_keyed_dispatch_required");
  if (attempt) await markSent!(attempt);
  const frame = { runId: ctx.runId, turn: prepared.turn, effectId };
  emit(ctx, { type: "provider_called", ...frame, tsMs: now(),
    ...(attempt && { attempts: attempt.attempts }),
    ...(plan?.estimated_retry_tokens && { estimatedRetryTokens: plan.estimated_retry_tokens }),
  });
  signal.throwIfAborted();
  ctx.signal?.throwIfAborted();
  const onDelta = ctx.onEvent
    ? (delta: ProviderDelta) => emit(ctx, { type: "provider_delta", ...frame, delta, tsMs: now() })
    : undefined;
  const options = { signal, ...(onDelta && { onDelta }), ...(attempt?.mode === "reconcile" && { disableRetries: true }) };
  const turn = keyed
    ? await ctx.provider.completeKeyed!(request, structuredClone(attempt), options)
    : await ctx.provider.complete(request, options);
  return { type: "provider_turn", effect_id: effectId, turn };
}

async function dispatchStep(
  effects: StepOutput["effects"], ctx: DriveRunContext, now: () => number, signal: AbortSignal,
): Promise<unknown[]> {
  const dispatch = ({ effect, effect_id }: StepOutput["effects"][number]) =>
    dispatchBlockingEffect(effect_id, effect, ctx, now, signal);
  // The kernel emits one host call batch alongside any resource operations.
  // Finish those operations before giving up the parent's execution right.
  if (ctx.yieldToChildren) {
    for (const [i, { effect, effect_id }] of effects.entries()) {
      if (effect.type !== "execute_tools") continue;
      const { yield_for } = hostPlanSubagent({ op: "execution_batch", calls: effect.calls.map(c => c.call) });
      if (!yield_for.some(Boolean)) continue;
      const results = await gatherEffects(ctx, effects.filter((_, j) => i !== j).map(dispatch));
      results.splice(i, 0, await dispatchBlockingEffect(effect_id, effect, ctx, now, signal, yield_for));
      return results;
    }
  }
  return gatherEffects(ctx, effects.map(dispatch));
}

async function dispatchBlockingEffect(
  effectId: string,
  effect: KernelEffect,
  ctx: DriveRunContext,
  nowFn: () => number,
  providerSignal: AbortSignal,
  waits?: boolean[],
): Promise<unknown> {
  if (effect.type === "call_provider") {
    const { type: _type, ...prepared } = effect;
    return sendProvider(ctx, effectId, prepared, nowFn, providerSignal);
  }

  if (effect.type === "execute_tools") {
    // Classifiers, tool dispatch and child permits can complete out of order.
    // Allocate from the kernel's original call order before any of them run.
    await ctx.coordinator?.prepareBatch(effect.calls.map(({ call }) => ({ id: call.id, name: call.name })));
    const defs = effect.calls.map(({ call }) => ctx.tools.get(call.name));
    const gates = hostPlanTools({
      op: "batch", tainted: Boolean(ctx.tainted), guard_off: ctx.taintGuard === "off",
      classifier: Boolean(ctx.riskClassifier), store: Boolean(ctx.store),
      calls: effect.calls.map((c, i) => {
        const def = defs[i];
        return {
          id: c.call.id, name: c.call.name,
          requires_risk_check: Boolean(c.requires_risk_check), human_approved: Boolean(c.human_approved),
          tool: def ? {
            trust_tier: def.trustTier, side_effect: def.sideEffect,
            sensitive: Boolean(def.sensitive), taint_guard_exempt: Boolean(def.taintGuardExempt),
          } : null,
        };
      }),
    });
    const results: ToolResultEnvelope[] = new Array(effect.calls.length);
    const execute = async (waiting: boolean) => {
      const own = gates.map((gate, i) => ({ stage: gate.stage, i })).filter(({ i }) => Boolean(waits?.[i]) === waiting);
      const stages = [...new Set(own.map(c => c.stage))];
      for (const stage of stages) {
        // The run may have been cancelled or lost its lease while the previous stage ran.
        if (stage !== stages[0]) providerSignal.throwIfAborted();
        await gatherEffects(ctx, own.filter(c => c.stage === stage).map(async ({ i }) => {
          results[i] = await executeAuthorizedCall(
            effect.calls[i], defs[i], gates[i], ctx, nowFn,
            ctx.checkChildExecution ? providerSignal : undefined, waiting,
          );
        }));
      }
    };
    await execute(false);
    if (waits) {
      providerSignal.throwIfAborted();
      if (await ctx.yieldToChildren!()) ctx.tainted = true;
      await execute(true);
      providerSignal.throwIfAborted();
      if (await ctx.reenterAfterChildren!(providerSignal)) ctx.tainted = true;
    }
    return { type: "tool_results", effect_id: effectId, results };
  }

  if (effect.type === "resource_op") {
    if (ctx.checkChildExecution) await checkChildExecution(ctx, providerSignal);
    const startedAt = Date.now();
    emit(ctx, {
      type: "resource_op_start",
      runId: ctx.runId,
      callId: effect.call_id,
      op: effect.op,
      tsMs: nowFn(),
    });
    const result = await executeResourceOp(effect, ctx, nowFn, providerSignal);
    const resObj = result as { op?: string; accepted?: boolean };
    const isError = resObj.op === "error" || (resObj.op === "memory_proposed" && !resObj.accepted);
    emit(ctx, {
      type: "resource_op_end",
      runId: ctx.runId,
      callId: effect.call_id,
      op: effect.op,
      isError,
      durationMs: Date.now() - startedAt,
      tsMs: nowFn(),
    });
    return { type: "resource_result", effect_id: effectId, result };
  }

  throw new Error(`unexpected blocking effect type: ${effect.type}`);
}

/** Run the host's classifier. ds-kernel turns its answer, timeout or error into a deferral or `null`. */
async function classifyCall(
  ctx: DriveRunContext, call: AuthorizedToolCall["call"], def: ToolDef,
): Promise<ToolResultEnvelope | null> {
  const timedOut = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const verdict = await Promise.race([
      Promise.resolve(ctx.riskClassifier!({
        runId: ctx.runId,
        triggerTrust: ctx.triggerTrust ?? "trusted",
        tainted: Boolean(ctx.tainted),
        toolName: call.name,
        arguments: call.arguments,
        trustTier: def.trustTier,
        sideEffect: def.sideEffect,
        sensitive: Boolean(def.sensitive),
      })),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), ctx.riskClassifierTimeoutMs ?? 5_000);
      }),
    ]);
    if (verdict === timedOut) return hostPlanTools({ op: "classified", call_id: call.id, outcome: "timeout" });
    const answer = verdict as Awaited<ReturnType<RiskClassifier>>;
    return hostPlanTools({
      op: "classified", call_id: call.id, outcome: "verdict", decision: answer.decision,
      ...(answer.decision !== "allow" && { reason: answer.reason, risk_hint: answer.riskHint }),
    });
  } catch (err) {
    return hostPlanTools({
      op: "classified", call_id: call.id, outcome: "error", message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isErrorResult(env: ToolResultEnvelope): boolean {
  return "is_error" in env && Boolean(env.is_error);
}

async function executeAuthorizedCall(
  { call }: AuthorizedToolCall,
  def: ToolDef | undefined,
  gate: ToolGate,
  ctx: DriveRunContext,
  nowFn: () => number,
  batchSignal?: AbortSignal,
  waiting = false,
): Promise<ToolResultEnvelope> {
  if (gate.action === "settle") return gate.result;
  if (!def) throw new Error("unplanned_tool_call");

  if (gate.action === "classify") {
    const deferred = await classifyCall(ctx, call, def);
    if (deferred) return deferred;
  }

  // Checked outside the try below: a lease stop must abort the run, not become a tool error result.
  ctx.signal?.throwIfAborted();
  if (ctx.checkChildExecution) {
    await checkChildExecution(ctx, batchSignal, waiting);
    if (gate.if_tainted && ctx.tainted) return gate.if_tainted;
  }

  const startedAt = Date.now();
  emit(ctx, {
    type: "tool_start",
    runId: ctx.runId,
    callId: call.id,
    toolName: call.name,
    sideEffect: def.sideEffect,
    tsMs: nowFn(),
  });

  const useJournal = gate.journal;
  /** Carry out ds-kernel's settlement. `null` means the run must stop with the original error. */
  const settle = async (outcome: CallOutcome, own?: ToolResultEnvelope): Promise<ToolResultEnvelope | null> => {
    const plan = hostPlanTools({
      op: "settle", call_id: call.id, tool_name: call.name, irreversible: gate.irreversible, journal: useJournal, ...outcome,
    });
    if (plan.abort) return null;
    const result = plan.result ?? own;
    if (!result) throw new Error("unplanned_tool_result");
    if (plan.receipt) {
      await ctx.store!.finishToolEffect({
        tenant_id: ctx.tenantId,
        run_id: ctx.runId,
        call_id: call.id,
        status: plan.receipt,
        result_envelope_json: result,
        lease: ctx.lease ?? null,
        ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }),
        now_ms: nowFn(),
      });
    }
    emit(ctx, {
      type: "tool_end",
      runId: ctx.runId,
      callId: call.id,
      toolName: call.name,
      isError: plan.is_error,
      durationMs: Date.now() - startedAt,
      effectOutcome: plan.effect_outcome ?? undefined,
      tsMs: nowFn(),
    });
    return result;
  };
  if (def.businessKey && !gate.irreversible) {
    throw new Error("business_key_requires_write_irreversible");
  }
  if (def.businessKey && (!useJournal || !ctx.store?.beginBusinessEffect)) {
    throw new Error("business_effect_store_required");
  }
  const business = def.businessKey && hostPlanSubagent({
    op: "business_key", tenant_id: ctx.tenantId, business_key: def.businessKey(structuredClone(call.arguments)),
  });
  const idempotencyKey = business ?? (gate.irreversible
    ? hostPlanSubagent({ op: "effect_key", tenant_id: ctx.tenantId, run_id: ctx.runId, call_id: call.id })
    : undefined);
  if (useJournal && ctx.store) {
    const digest = hostPlanSubagent({ op: "tool_digest", arguments: call.arguments }).digest;
    const legacy = !business && !ctx.childOwnerId && call.arguments != null ? sha256Canonical(call.arguments) : undefined;
    const intent = {
      tenant_id: ctx.tenantId,
      run_id: ctx.runId,
      call_id: call.id,
      tool_name: call.name,
      args_sha256: digest,
      ...(legacy && legacy !== digest && { legacy_args_sha256: legacy }),
      side_effect: "write_irreversible",
      lease: ctx.lease ?? null,
      ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }),
      now_ms: nowFn(),
    };
    const journalOutcome = business
      ? await ctx.store.beginBusinessEffect!({ ...intent, business_key_hash: business })
      : await ctx.store.beginToolEffect(intent);
    if (journalOutcome.status === "already_committed") {
      if (gate.taints) ctx.tainted = true;
      const replayed = journalOutcome.result_envelope_json as ToolResultEnvelope;
      return (await settle({ outcome: journalOutcome.status, is_error: isErrorResult(replayed) }, replayed))!;
    }
    if (journalOutcome.status !== "proceed") {
      return (await settle({ outcome: journalOutcome.status, started_at_ms: journalOutcome.started_at_ms }))!;
    }
  }

  // A revocation may commit while the intent reply is in flight.
  if (ctx.checkChildExecution) {
    if (useJournal) {
      await checkChildExecution(ctx, batchSignal);
      if (gate.if_tainted && ctx.tainted) return gate.if_tainted;
    }
    ctx.cancelSignal?.throwIfAborted();
  }
  // A root worker can lose its lease while waiting for the intent write too.
  ctx.signal?.throwIfAborted();
  const toolTimeoutMs = def.timeoutMs ?? ctx.defaultToolTimeoutMs;
  const timeoutCtrl = toolTimeoutMs !== undefined ? new AbortController() : undefined;
  const merged = createCombinedSignal([ctx.signal, ctx.cancelSignal, batchSignal, timeoutCtrl?.signal]);
  let toolTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let toolReturned = false;

  try {
    const execPromise = Promise.resolve(
      def.execute(call.arguments, {
        runId: ctx.runId,
        callId: call.id,
        ...(idempotencyKey && { idempotencyKey }),
        signal: merged.signal,
        tainted: Boolean(ctx.tainted),
        markTainted: () => {
          ctx.tainted = true;
        },
      }),
    );
    const raw =
      toolTimeoutMs !== undefined
        ? await Promise.race([
            execPromise,
            new Promise<never>((_, reject) => {
              toolTimer = setTimeout(() => {
                timedOut = true;
                timeoutCtrl?.abort(new Error(`Tool '${call.name}' timed out after ${toolTimeoutMs}ms`));
                reject(new Error("__ds_tool_timeout__"));
              }, toolTimeoutMs);
            }),
          ])
        : await execPromise;
    toolReturned = true;

    ctx.signal?.throwIfAborted();
    if (gate.taints) {
      ctx.tainted = true;
    }

    let env: ToolResultEnvelope;
    if (isChildRunsPending(raw)) {
      env = {
        kind: "child_runs_pending",
        call_id: call.id,
        child_run_ids: raw.childRunIds,
        wait_mode: raw.waitMode,
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      };
    } else if (typeof raw === "object" && raw !== null && "__ds_async_pending" in raw) {
      const pending = raw as unknown as { external_job_id: string; summary: string };
      env = {
        kind: "async_pending",
        call_id: call.id,
        external_job_id: pending.external_job_id,
        summary: pending.summary,
      };
    } else if (isToolResultWithAttachments(raw)) {
      env = await formatToolOutputWithBlob(
        call.id,
        raw.content,
        ctx.tenantId,
        ctx.blobStore,
        ctx.inlineLimitBytes ?? 8192,
        await offloadAttachments(raw.attachments, ctx.tenantId, ctx.blobStore),
      );
    } else {
      env = await formatToolOutputWithBlob(
        call.id,
        raw,
        ctx.tenantId,
        ctx.blobStore,
        ctx.inlineLimitBytes ?? 8192,
      );
    }

    return (await settle({
      outcome: "returned", is_error: isErrorResult(env), pending_children: env.kind === "child_runs_pending",
    }, env))!;
  } catch (err) {
    if (err instanceof DecisionArchiveError || ctx.signal?.aborted) throw err;
    const code = (err as { code?: unknown } | null)?.code;
    const settled = await settle(timedOut && !toolReturned
      ? { outcome: "timed_out", timeout_ms: Math.max(0, Math.round(toolTimeoutMs ?? 0)) }
      : {
          outcome: "failed", error: formatToolError(err), code: typeof code === "string" ? code : undefined,
          returned: toolReturned, cancelled: Boolean(ctx.cancelSignal?.aborted),
        });
    if (!settled) throw err;
    return settled;
  } finally {
    if (gate.taints) {
      ctx.tainted = true;
    }
    if (toolTimer !== undefined) clearTimeout(toolTimer);
    merged.dispose();
  }
}

async function executeResourceOp(
  op: ResourceOpRequest,
  ctx: DriveRunContext,
  nowFn: () => number,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    if (op.op === "read_payload_page") {
      if (!ctx.blobStore) return { op: "error", call_id: op.call_id, message: "BlobStore not configured" };
      const page = await ctx.blobStore.readRange(op.blob_ref, op.offset, op.limit);
      return {
        op: "payload_page",
        call_id: op.call_id,
        content: page.content.toString("utf8"),
        total_bytes: page.total_bytes,
        has_more: page.has_more,
      };
    }
    if (op.op === "read_skill_body") {
      if (!ctx.store) return { op: "error", call_id: op.call_id, message: "AgentStore not configured" };
      const doc = await ctx.store.getSkillBody(ctx.tenantId, ctx.agentId, op.skill_name);
      if (!doc) return { op: "error", call_id: op.call_id, message: `Skill '${op.skill_name}' not found` };
      return { op: "skill_body", call_id: op.call_id, skill_name: op.skill_name, body: doc.body_markdown };
    }
    if (op.op === "read_memory") {
      if (!ctx.store) return { op: "error", call_id: op.call_id, message: "AgentStore not configured" };
      if (op.record_id) {
        const scope = hostPlanMemory({ op: "read", record_id: op.record_id, memory_index: ctx.memoryIndex });
        const owner = scope.scope === "shared" ? ctx.sharedMemoryAgentId : ctx.agentId;
        const doc = scope.scope === "denied" || !owner ? null : await ctx.store.getMemory(ctx.tenantId, owner, scope.id);
        return doc
          ? { op: "memory_content", call_id: op.call_id, content: `[MEMORY id=${op.record_id} name=${doc.name}]\n${doc.body_markdown}` }
          : { op: "error", call_id: op.call_id, message: `Memory '${op.record_id}' not found` };
      }
      const query = op.query ?? "";
      const hits = await ctx.store.searchMemory(ctx.tenantId, ctx.agentId, query, op.top_k);
      return { op: "memory_content", call_id: op.call_id, content: hostPlanMemory({ op: "search_view", query, hits }) };
    }
    if (op.op === "propose_memory") {
      let decision;
      if (ctx.onMemoryProposal) {
        const d = await ctx.onMemoryProposal({
          runId: ctx.runId,
          tenantId: ctx.tenantId,
          agentId: ctx.agentId,
          callId: op.call_id,
          slot: op.slot as MemorySlot,
          name: op.name,
          summary: op.summary,
          content: op.content,
          derivedFrom: op.derived_from,
          tainted: Boolean(ctx.tainted),
        });
        decision = { accepted: d.accepted, persist: d.persist, record_id: d.recordId, message: d.message };
      }
      const { persist, ...plan } = hostPlanMemory({ op: "proposal", tainted: Boolean(ctx.tainted), decision });
      const result = { op: "memory_proposed", call_id: op.call_id, ...plan };
      if (!persist) return result;
      if (!ctx.store) return { op: "error", call_id: op.call_id, message: "AgentStore not configured" };
      // A callback can outlive the dispatch. Check local cancellation here and
      // send both kinds of authority to the store for atomic validation.
      signal.throwIfAborted();
      ctx.signal?.throwIfAborted();
      ctx.cancelSignal?.throwIfAborted();
      const doc = await ctx.store.upsertMemory({
        tenant_id: ctx.tenantId,
        agent_id: ctx.agentId,
        slot: op.slot,
        name: op.name,
        summary: op.summary,
        body_markdown: op.content,
        pinned: false,
        source_run_id: ctx.runId,
        updated_by: "model",
        lease: ctx.lease,
        owner_id: ctx.childOwnerId,
        now_ms: nowFn(),
      });
      return { ...result, record_id: String(doc.id ?? (plan.record_id || `${op.slot}-${op.name}`)) };
    }
    return { op: "error", call_id: (op as { call_id: string }).call_id, message: "unknown resource_op" };
  } catch (err) {
    return {
      op: "error",
      call_id: op.call_id,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
