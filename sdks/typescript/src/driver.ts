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
import { hostPlanMemory, hostPlanSubagent, RunKernelHandle } from "./native.js";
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
  tainted?: boolean;
  /**
   * Taint guard. With `"defer"` (the default), once a run is tainted (untrusted trigger, or an
   * `mcp_external` tool result has entered the context) every `write_irreversible` or `sensitive`
   * tool call is suspended for human approval instead of executing. `"off"` disables it and
   * leaves gating to governance rules and the risk classifier.
   */
  taintGuard?: "defer" | "off";
  lease?: LeaseToken | null;
  ackedInboxIds?: string[];
  approvalChannel?: string;
  inlineLimitBytes?: number;
  now?: () => number;
  pollControl?: ControlPoller;
  onMemoryProposal?: MemoryProposalHandler;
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

/**
 * A leased run is one the runtime retries if it is interrupted. Before such a run dispatches an
 * irreversible tool, the kernel is checkpointed so the retry re-issues the same calls instead of
 * asking the model again: the tool-effect journal only recognises a call by its id, and a model
 * asked again names its calls anew.
 */
function needsCheckpoint(ctx: DriveRunContext, effects: StepOutput["effects"]): boolean {
  if (!ctx.store) return false;
  const calls: [string, boolean][] = [];
  for (const { effect } of effects) {
    if (effect.type !== "execute_tools") continue;
    for (const { call } of effect.calls) {
      calls.push([call.name, ctx.tools.get(call.name)?.sideEffect === "write_irreversible"]);
    }
  }
  return hostPlanSubagent({
    op: "checkpoint", durable_child: Boolean(ctx.childOwnerId), leased: Boolean(ctx.lease),
    durable_delegations: Boolean(ctx.checkpointDelegations), calls,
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

function taintGuardDefer(
  ctx: DriveRunContext,
  def: ToolDef,
  authCall: AuthorizedToolCall,
  taintedForCall: boolean,
): ToolResultEnvelope | null {
  const callId = authCall.call.id;
  if ((ctx.taintGuard ?? "defer") === "off") return null;
  if (!taintedForCall || def.taintGuardExempt) return null;
  const irreversible = def.sideEffect === "write_irreversible";
  if (!irreversible && !def.sensitive) return null;
  // The guard is a floor under every governance verdict, auto_or_defer included: a risk
  // classifier may tighten it but never loosen it. Only the kernel-marked dispatch of a call a
  // human approved passes; a later call reusing that id does not.
  if (authCall.human_approved) return null;
  return {
    kind: "defer_requested",
    call_id: callId,
    reason: irreversible
      ? `Tool '${def.schema.name}' has an irreversible effect and this run has processed untrusted content; human approval required`
      : `Tool '${def.schema.name}' reads sensitive data and this run has processed untrusted content; human approval required`,
    risk_hint: irreversible ? "tainted_irreversible_write" : "tainted_sensitive_read",
  };
}

function isTainted(ctx: DriveRunContext): boolean {
  return Boolean(ctx.tainted) || ctx.triggerTrust === "untrusted_external";
}

/** Folds an untrusted trigger into `ctx.tainted`, so every later read of the flag agrees. */
function latchTaint(ctx: DriveRunContext): void {
  if (isTainted(ctx)) ctx.tainted = true;
}

/**
 * Taint is monotonic (INV-11): a resumed run stays tainted even when the caller didn't pass
 * `triggerTrust`/`tainted` again. The suspension record kept the flag when the run parked.
 */
async function restoreTaint(ctx: DriveRunContext, input: unknown): Promise<void> {
  const resolved = input as { type?: string; suspension_id?: string } | null;
  if (isTainted(ctx) || !ctx.store || resolved?.type !== "suspension_resolved" || !resolved.suspension_id) return;
  const record = await ctx.store.loadSuspension(ctx.tenantId, resolved.suspension_id);
  if (record?.tainted) ctx.tainted = true;
}

/** The kernel snapshot records taint (INV-11), so a resume needs no store to stay tainted. */
function latchSnapshotTaint(ctx: DriveRunContext, snapshot: unknown): void {
  if ((snapshot as { context?: { tainted?: boolean } } | null)?.context?.tainted) ctx.tainted = true;
}

export async function driveRun(ctx: DriveRunContext, startOrResume: DriveRunMode): Promise<RunOutcome> {
  const nowFn = ctx.now ?? Date.now;
  const wallDeadline =
    ctx.maxRunWallMs !== undefined ? Date.now() + Math.max(1, ctx.maxRunWallMs) : undefined;
  let kernel: RunKernelHandle;
  let step: StepOutput;
  let replay: ModelDecision["receipt"] | undefined;
  let pending: ModelAttempt | undefined;
  const { mode, lookup } = resolveRecovery(ctx.provider, ctx.recovery);
  const durable = Boolean(ctx.store && (ctx.lease || ctx.childOwnerId));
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
  let previous = startOrResume.mode === "start" ? undefined
    : (startOrResume.snapshot as {config: RunConfig}).config.host_metadata?.model_cursor as string | undefined;
  const takeSnapshot = () => {
    const snapshot = kernel.snapshot() as RunSnapshot;
    ctx.coordinator?.saveNoticeCursor(snapshot);
    ctx.onInterruptedUsage?.(snapshot.budget_used);
    if (ctx.triggerTrust === "untrusted_external") {
      snapshot.config.host_metadata = { ...snapshot.config.host_metadata, trigger_trust: ctx.triggerTrust };
    }
    if (previous) snapshot.config.host_metadata = { ...snapshot.config.host_metadata, model_cursor: previous };
    if (archive) snapshot.config.host_metadata = { ...snapshot.config.host_metadata, decision_archive: true };
    return snapshot;
  };
  const saveCheckpoint = async (receipt?: ModelDecision["receipt"], attempt?: ModelAttempt) => {
    const snapshot = takeSnapshot();
    if (receipt) snapshot.config.host_metadata = { ...snapshot.config.host_metadata, model_decision: receipt };
    if (attempt) snapshot.config.host_metadata = { ...snapshot.config.host_metadata, model_attempt: attempt };
    await ctx.store!.saveRunCheckpoint({
      tenant_id: ctx.tenantId, run_id: ctx.runId, agent_id: ctx.agentId, tainted: isTainted(ctx),
      snapshot, lease: ctx.lease ?? null, ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }), now_ms: nowFn(),
    });
  };
  latchTaint(ctx);
  // Forward the host's taint latch to the kernel before it records another turn, so findings
  // carried from tainted turns are kept apart from the model's own conclusions.
  // Its observations ride on the next step, so they are emitted after `run_started`.
  let kernelTainted = false;
  let taintObservations: StepOutput["observations"] = [];
  const syncKernelTaint = (): void => {
    if (kernelTainted || !isTainted(ctx)) return;
    kernelTainted = true;
    taintObservations = kernel.step({ type: "host_control", cmd: "mark_tainted" }, nowFn()).observations;
  };
  const withTaintObservations = (s: StepOutput): StepOutput => {
    if (taintObservations.length === 0) return s;
    const merged = { ...s, observations: [...taintObservations, ...s.observations] };
    taintObservations = [];
    return merged;
  };

  // Consume a leased approval before any resumed effect, including a read or provider call.
  let claimApproval = startOrResume.mode === "resume" && Boolean(ctx.lease) &&
    Boolean((startOrResume.snapshot as { config?: { host_metadata?: { approval_claim?: string } } })?.config?.host_metadata?.approval_claim);
  if (startOrResume.mode === "start") {
    const config = await offloadConfigAttachments(startOrResume.config, ctx.tenantId, ctx.blobStore);
    const started = RunKernelHandle.start(config, nowFn());
    kernel = started.kernel;
    step = started.initialStep;
  } else if (startOrResume.mode === "resume") {
    kernel = RunKernelHandle.restore(startOrResume.snapshot);
    latchSnapshotTaint(ctx, startOrResume.snapshot);
    await restoreTaint(ctx, startOrResume.input);
    syncKernelTaint();
    step = withTaintObservations(kernel.step(startOrResume.input, nowFn()));
    if (archive) {
      const saved = startOrResume.snapshot as {turn_settlement?: {active_suspension?: SuspensionSpec}};
      const suspension = saved.turn_settlement?.active_suspension;
      const input = startOrResume.input as {suspension_id: string; resolution: unknown};
      if (suspension) await append(suspension.kind.kind === "approval" ? "approval" : "tool_resolution", {
        suspension_id: input.suspension_id, kind: suspension.kind, resolution: input.resolution,
      });
    }
  } else {
    // Never forward a consumed receipt into a later checkpoint or suspension.
    const stored = startOrResume.snapshot as { config: RunConfig };
    let snapshot = stored;
    if (stored.config.host_metadata) {
      hostPlanSubagent({ op: "model_attempt_check", metadata: stored.config.host_metadata });
      const { model_decision, model_attempt, ...rest } = stored.config.host_metadata;
      replay = model_decision as typeof replay;
      pending = model_attempt as typeof pending;
      snapshot = { ...stored, config: { ...stored.config, host_metadata: rest } };
    }
    kernel = RunKernelHandle.restore(snapshot);
    latchSnapshotTaint(ctx, snapshot);
    syncKernelTaint();
    step = withTaintObservations(kernel.outstandingEffects());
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
        ? { ...result, status, messages: kernel.conversationMessages(), tainted: isTainted(ctx) }
        : { ...result, status };
    }

    if (step.phase === "suspended") {
      const suspEff = step.effects.find((e) => e.effect.type === "suspend");
      if (!suspEff || suspEff.effect.type !== "suspend") {
        throw new Error("kernel entered suspended phase without Suspend effect");
      }
      const spec = suspEff.effect as { type: "suspend" } & SuspensionSpec;
      const snapshot = takeSnapshot();
      if (ctx.store) {
        const handoff = spec.kind.kind === "child_runs" && !!spec.kind.metadata?.delegation_wait_v1;
        if (!handoff) {
          const metadata = (snapshot as { config: RunConfig }).config.host_metadata;
          if (metadata) delete metadata.delegation_pending;
        }
        if (ctx.beforeLeaseRelease) {
          await ctx.beforeLeaseRelease(handoff);
          ctx.signal?.throwIfAborted();
        }
        const now = nowFn();
        const followUpEvents = !handoff && spec.kind.kind === "child_runs"
          ? hostPlanSubagent({
              op: "peer_dispatch", tenant_id: ctx.tenantId, suspension_id: spec.suspension_id,
              kind: spec.kind, tainted: isTainted(ctx), now_ms: now,
            })
          : [];
        const cmd: Parameters<AgentStore["commitSuspension"]>[0] = {
          tenant_id: ctx.tenantId,
          run_id: ctx.runId,
          agent_id: ctx.agentId,
          lease: ctx.lease ?? null,
          ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }),
          suspension_id: spec.suspension_id,
          kind: spec.kind,
          expires_at_ms: spec.expires_at_ms ?? null,
          snapshot,
          acked_inbox_ids: ctx.ackedInboxIds ?? [],
          approval_channel: ctx.approvalChannel ?? "approval_ui",
          ...(followUpEvents.length > 0 ? { follow_up_inbox_events: followUpEvents } : {}),
          tainted: isTainted(ctx),
          now_ms: now,
        };
        if (handoff) {
          const event = hostPlanSubagent({ op: "wait_dispatch", cmd });
          if (!event) throw new Error("unleased_child_wait");
          cmd.follow_up_inbox_events = [event];
        }
        await ctx.store.commitSuspension(cmd);
      }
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
      // Nothing has been sent yet, so a takeover can rebuild this request from the last
      // checkpoint. Save here only to claim an approval; the send itself is saved below.
      if (durable && !pending && claimApproval) await saveCheckpoint(undefined, attempt);
      pending = undefined;
      claimApproval = false;
    } else if (!replay && (claimApproval || needsCheckpoint(ctx, blocking)) && ctx.store) {
      claimApproval = false;
      await saveCheckpoint();
    }

    // Let `raceWithInterrupts` settle the race before aborting `providerStop`, so a provider
    // reacting to `signal` never beats the clean `cancelled` / `LeaseLostError` settlement.
    const providerStop = new AbortController();
    const work = call && capture && replay
      ? replayProvider(ctx, call.effect_id, capture, replay, providerStop.signal, previous)
      : attempt && capture
        ? dispatchAttempt(ctx, capture, attempt, lookup, providerStop.signal, nowFn, takeSnapshot, async sent => {
            if (durable) await saveCheckpoint(undefined, sent);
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
        if (durable && !replay) await saveCheckpoint(receipt);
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

    syncKernelTaint();
    for (const input of raced.inputs) {
      step = withTaintObservations(kernel.step(input, nowFn()));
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
    // Taint is judged per batch: a run tainted at batch start taints every call, and an untrusted
    // call taints the calls batched with it, whose results would share a context with its output.
    const taintedAtBatchStart = isTainted(ctx);
    const untrusted = effect.calls.map((c) => ctx.tools.get(c.call.name)?.trustTier === "mcp_external");
    const untrustedCount = untrusted.filter(Boolean).length;
    const results: ToolResultEnvelope[] = new Array(effect.calls.length);
    const execute = (waiting: boolean) => gatherEffects(ctx, effect.calls.map(async (c, i) => {
      if (Boolean(waits?.[i]) !== waiting) return;
      results[i] = await executeAuthorizedCall(
        c, ctx, nowFn, taintedAtBatchStart || untrustedCount - (untrusted[i] ? 1 : 0) > 0,
        ctx.checkChildExecution ? providerSignal : undefined, waiting,
      );
    }));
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

async function executeAuthorizedCall(
  authCall: AuthorizedToolCall,
  ctx: DriveRunContext,
  nowFn: () => number,
  taintedForCall: boolean,
  batchSignal?: AbortSignal,
  waiting = false,
): Promise<ToolResultEnvelope> {
  const { call, requires_risk_check } = authCall;

  const def = ctx.tools.get(call.name);
  if (!def) {
    return {
      kind: "inline",
      call_id: call.id,
      content: `Tool '${call.name}' is not registered in ToolRegistry`,
      is_error: true,
      error_kind: "recoverable",
    };
  }

  const guarded = taintGuardDefer(ctx, def, authCall, taintedForCall);
  if (guarded) return guarded;

  // Fail-closed Auto-Mode RiskClassifier gate
  if (requires_risk_check) {
    if (!ctx.riskClassifier) {
      return {
        kind: "defer_requested",
        call_id: call.id,
        reason: "auto_or_defer policy requires a riskClassifier (fail-closed)",
        risk_hint: "missing_classifier",
      };
    }
    const timeoutMs = ctx.riskClassifierTimeoutMs ?? 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const classificationPromise = Promise.resolve(
        ctx.riskClassifier({
          runId: ctx.runId,
          triggerTrust: ctx.triggerTrust ?? "trusted",
          tainted: isTainted(ctx),
          toolName: call.name,
          arguments: call.arguments,
          trustTier: def.trustTier,
          sideEffect: def.sideEffect,
          sensitive: Boolean(def.sensitive),
        }),
      );
      const verdict = await Promise.race([
        classificationPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("__ds_classifier_timeout__")), timeoutMs);
        }),
      ]);
      if (verdict.decision !== "allow") {
        return {
          kind: "defer_requested",
          call_id: call.id,
          reason: verdict.reason,
          risk_hint: verdict.riskHint,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "__ds_classifier_timeout__") {
        return {
          kind: "defer_requested",
          call_id: call.id,
          reason: "risk classifier timeout (fail-closed)",
          risk_hint: "classifier_timeout",
        };
      }
      return {
        kind: "defer_requested",
        call_id: call.id,
        reason: `risk classifier error (fail-closed): ${msg}`,
        risk_hint: "classifier_error",
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // Checked outside the try below: a lease stop must abort the run, not become a tool error result.
  ctx.signal?.throwIfAborted();
  if (ctx.checkChildExecution) {
    await checkChildExecution(ctx, batchSignal, waiting);
    const deferred = taintGuardDefer(ctx, def, authCall, isTainted(ctx));
    if (deferred) return deferred;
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

  const useJournal = Boolean(ctx.store && def.sideEffect === "write_irreversible");
  if (def.businessKey && def.sideEffect !== "write_irreversible") {
    throw new Error("business_key_requires_write_irreversible");
  }
  if (def.businessKey && (!useJournal || !ctx.store?.beginBusinessEffect)) {
    throw new Error("business_effect_store_required");
  }
  const business = def.businessKey && hostPlanSubagent({
    op: "business_key", tenant_id: ctx.tenantId, business_key: def.businessKey(structuredClone(call.arguments)),
  });
  const idempotencyKey = business ?? (def.sideEffect === "write_irreversible"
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
      side_effect: def.sideEffect,
      lease: ctx.lease ?? null,
      ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }),
      now_ms: nowFn(),
    };
    const journalOutcome = business
      ? await ctx.store.beginBusinessEffect!({ ...intent, business_key_hash: business })
      : await ctx.store.beginToolEffect(intent);
    if (journalOutcome.status === "already_committed") {
      if (def.trustTier === "mcp_external") {
        ctx.tainted = true;
      }
      const replayed = journalOutcome.result_envelope_json as ToolResultEnvelope;
      const isErr = "is_error" in replayed ? Boolean(replayed.is_error) : false;
      emit(ctx, {
        type: "tool_end",
        runId: ctx.runId,
        callId: call.id,
        toolName: call.name,
        isError: isErr,
        durationMs: Date.now() - startedAt,
        effectOutcome: "already_committed",
        tsMs: nowFn(),
      });
      return replayed;
    }
    if (journalOutcome.status === "in_flight_unknown") {
      emit(ctx, {
        type: "tool_end",
        runId: ctx.runId,
        callId: call.id,
        toolName: call.name,
        isError: true,
        durationMs: Date.now() - startedAt,
        effectOutcome: "in_flight_unknown",
        tsMs: nowFn(),
      });
      return {
        kind: "inline",
        call_id: call.id,
        content: `[EFFECT_OUTCOME_UNKNOWN] Tool '${journalOutcome.tool_name}' (call_id=${call.id}, started_at_ms=${journalOutcome.started_at_ms}) was already started in an earlier attempt that crashed or timed out before recording completion. Do not retry irreversible actions without verifying external state first.`,
        is_error: true,
        error_kind: "recoverable",
      };
    }
  }

  // A revocation may commit while the intent reply is in flight.
  if (ctx.checkChildExecution) {
    if (useJournal) {
      await checkChildExecution(ctx, batchSignal);
      const deferred = taintGuardDefer(ctx, def, authCall, isTainted(ctx));
      if (deferred) return deferred;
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
        tainted: isTainted(ctx),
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
    if (def.trustTier === "mcp_external") {
      ctx.tainted = true;
    }

    let env: ToolResultEnvelope;
    if (isChildRunsPending(raw)) {
      emit(ctx, {
        type: "tool_end",
        runId: ctx.runId,
        callId: call.id,
        toolName: call.name,
        isError: false,
        durationMs: Date.now() - startedAt,
        tsMs: nowFn(),
      });
      return {
        kind: "child_runs_pending",
        call_id: call.id,
        child_run_ids: raw.childRunIds,
        wait_mode: raw.waitMode,
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      };
    }
    if (typeof raw === "object" && raw !== null && "__ds_async_pending" in raw) {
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

    if (useJournal && ctx.store) {
      await ctx.store.finishToolEffect({
        tenant_id: ctx.tenantId,
        run_id: ctx.runId,
        call_id: call.id,
        status: "committed",
        result_envelope_json: env,
        lease: ctx.lease ?? null,
        ...(ctx.childOwnerId && { owner_id: ctx.childOwnerId }),
        now_ms: nowFn(),
      });
    }

    const isErr = "is_error" in env ? Boolean(env.is_error) : false;
    emit(ctx, {
      type: "tool_end",
      runId: ctx.runId,
      callId: call.id,
      toolName: call.name,
      isError: isErr,
      durationMs: Date.now() - startedAt,
      effectOutcome: useJournal ? "proceed" : undefined,
      tsMs: nowFn(),
    });
    return env;
  } catch (err) {
    // A successful external call may still fail to serialize or persist its
    // receipt. Keep the original intent for reconciliation, never write failed.
    if (err instanceof DecisionArchiveError || ctx.signal?.aborted || (useJournal && toolReturned)) {
      throw err;
    }
    if (timedOut) {
      emit(ctx, {
        type: "tool_end",
        runId: ctx.runId,
        callId: call.id,
        toolName: call.name,
        isError: true,
        durationMs: Date.now() - startedAt,
        effectOutcome: useJournal ? "in_flight_unknown" : undefined,
        tsMs: nowFn(),
      });
      return {
        kind: "inline",
        call_id: call.id,
        content: useJournal
          ? `[EFFECT_OUTCOME_UNKNOWN] Tool '${call.name}' timed out after ${toolTimeoutMs}ms; irreversible outcome is unknown.`
          : `Tool '${call.name}' timed out after ${toolTimeoutMs}ms`,
        is_error: true,
        error_kind: "recoverable",
      };
    }
    const content = formatToolError(err);
    const code = (err as { code?: unknown } | null)?.code;
    const unknown = idempotencyKey && hostPlanSubagent({
      op: "effect_error", call_id: call.id, tool_name: call.name, error: content,
      code: typeof code === "string" ? code : undefined,
    });
    const failed: ToolResultEnvelope = unknown || {
      kind: "inline",
      call_id: call.id,
      content,
      is_error: true,
      error_kind: "recoverable",
    };
    if (useJournal && ctx.store && !ctx.cancelSignal?.aborted && !unknown) {
      // Recorded with the error, so a retry of this call replays the failure instead of running
      // the irreversible tool a second time.
      await ctx.store.finishToolEffect({
        tenant_id: ctx.tenantId,
        run_id: ctx.runId,
        call_id: call.id,
        status: "failed",
        result_envelope_json: failed,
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
      isError: true,
      durationMs: Date.now() - startedAt,
      effectOutcome: useJournal ? (unknown ? "in_flight_unknown" : "proceed") : undefined,
      tsMs: nowFn(),
    });
    return failed;
  } finally {
    if (def.trustTier === "mcp_external") {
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
        const doc = await ctx.store.getMemory(ctx.tenantId, ctx.agentId, op.record_id);
        return doc
          ? { op: "memory_content", call_id: op.call_id, content: `[MEMORY id=${doc.id} name=${doc.name}]\n${doc.body_markdown}` }
          : { op: "error", call_id: op.call_id, message: `Memory '${op.record_id}' not found` };
      }
      const hits = await ctx.store.searchMemory(ctx.tenantId, ctx.agentId, op.query ?? "", op.top_k);
      return { op: "memory_content", call_id: op.call_id, content: JSON.stringify(hits) };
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
        });
        decision = { accepted: d.accepted, persist: d.persist, record_id: d.recordId, message: d.message };
      }
      const { persist, ...plan } = hostPlanMemory({ op: "proposal", tainted: isTainted(ctx), decision });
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
