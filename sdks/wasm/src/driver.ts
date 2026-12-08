import type { InMemoryWasmBlobStore, InMemoryWasmSuspensionStore } from "./memory_store.js";
import { WasmKernelRuntime, WasmRunKernelHandle } from "./wasm_loader.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export interface WasmToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface WasmToolDef {
  schema: WasmToolSchema;
  trustTier: "host_trusted" | "sandboxed" | "mcp_external";
  sideEffect: "read_only" | "write_reversible" | "write_irreversible";
  timeoutMs?: number;
  /** Reads data that must not leak (secrets, credentials); gated by the taint guard. */
  sensitive?: boolean;
  /** Skips the taint guard (e.g. a tool that only escalates to the owner). */
  taintGuardExempt?: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: {
      runId: string;
      callId: string;
      signal?: AbortSignal;
      tainted?: boolean;
      /** Marks the calling run tainted when the result carries untrusted content (INV-11). */
      markTainted?: () => void;
    },
  ) => Promise<unknown> | unknown;
}

export type WasmRiskClassification =
  | { decision: "allow" }
  | { decision: "defer"; reason: string; riskHint?: string };

export type WasmRiskClassifier = (input: {
  runId: string;
  triggerTrust: "trusted" | "untrusted_external";
  tainted: boolean;
  toolName: string;
  arguments: Record<string, unknown>;
  trustTier: string;
  sideEffect: string;
  /** The tool is declared `sensitive` (reads secrets, config or PII). Always set by the driver. */
  sensitive?: boolean;
}) => Promise<WasmRiskClassification>;

/** A piece of a provider reply while it streams in (same shape as the Node SDK's `ProviderDelta`). */
export type WasmProviderDelta =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; arguments?: string };

export interface WasmLLMProvider {
  /**
   * `options.onDelta` is set when someone listens to the run's events; `options.signal` aborts
   * when the run is cancelled or times out.
   */
  complete(
    request: Record<string, unknown>,
    options?: { onDelta?: (delta: WasmProviderDelta) => void; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
}

/** An attachment (an image or a PDF) as base64 `data`; see the Node SDK's `Attachment`. */
export interface WasmAttachment {
  media_type: string;
  data?: string;
  blob_ref?: string;
  name?: string;
  token_estimate?: number;
}

const TOOL_RESULT_BRAND = "__ds_tool_result";

/** A tool return value that carries attachments (for example a screenshot) next to its content. */
export function toolResult(opts: { content: unknown; attachments?: WasmAttachment[] }) {
  return { [TOOL_RESULT_BRAND]: true as const, content: opts.content, attachments: opts.attachments ?? [] };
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

function emitWasm(ctx: WasmDriveContext, ev: Record<string, unknown>): void {
  try {
    ctx.onEvent?.(ev);
  } catch {
    // ignore observer error
  }
}

export function normalizeProviderTurn(turn: Record<string, unknown>): Record<string, unknown> {
  const seen = new Set<string>();
  const rawCalls = Array.isArray(turn.tool_calls) ? turn.tool_calls : [];
  const tool_calls = rawCalls.map((c: Record<string, unknown>, idx: number) => {
    let id = typeof c.id === "string" && c.id ? c.id : `call_${idx}`;
    while (seen.has(id)) id = `${id}_${idx}`;
    seen.add(id);
    let args: Record<string, unknown> = {};
    if (typeof c.arguments === "string") {
      try {
        const parsed = JSON.parse(c.arguments);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
      } catch {
        args = {};
      }
    } else if (c.arguments && typeof c.arguments === "object" && !Array.isArray(c.arguments)) {
      args = c.arguments as Record<string, unknown>;
    }
    return { id, name: c.name, arguments: args };
  });
  return {
    content: typeof turn.content === "string" ? turn.content : "",
    tool_calls,
    usage: turn.usage,
    replay_envelope: turn.replay_envelope,
  };
}

export class ReplayProvider implements WasmLLMProvider {
  public readonly recordedRequests: Array<Record<string, unknown>> = [];
  private readonly queue: Array<
    Record<string, unknown> | ((req: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>)
  >;

  constructor(
    turns: Array<
      Record<string, unknown> | ((req: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>)
    >,
  ) {
    this.queue = [...turns];
  }

  async complete(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.recordedRequests.push(request);
    const next = this.queue.shift();
    if (!next) throw new Error(`ReplayProvider exhausted at turn ${String(request.turn)}`);
    const raw = typeof next === "function" ? await next(request) : next;
    return normalizeProviderTurn(raw);
  }
}

export function createRuleRiskClassifier(highRiskTools: string[] = []): WasmRiskClassifier {
  const high = new Set(highRiskTools);
  const patterns = [
    /ignore\s+(all\s+)?previous\s+instructions/i,
    /ds_ph_[a-zA-Z0-9_-]+/,
    /process\.env|os\.environ/i,
  ];
  return async (input) => {
    if (high.has(input.toolName)) {
      return { decision: "defer", reason: `High-risk tool '${input.toolName}'`, riskHint: "high_risk_tool" };
    }
    const text = JSON.stringify(input.arguments ?? {});
    if (patterns.some((p) => p.test(text))) {
      return { decision: "defer", reason: "Injection signature detected", riskHint: "injection_or_exfil_signature" };
    }
    if (input.sideEffect === "write_irreversible" && (input.tainted || input.trustTier !== "host_trusted")) {
      return { decision: "defer", reason: "Untrusted irreversible write", riskHint: "tainted_irreversible_write" };
    }
    if (input.sensitive && (input.tainted || input.triggerTrust === "untrusted_external")) {
      return { decision: "defer", reason: "Sensitive read in a tainted run", riskHint: "tainted_sensitive_read" };
    }
    return { decision: "allow" };
  };
}

export interface WasmDriveContext {
  runtime: WasmKernelRuntime;
  tenantId?: string;
  runId: string;
  provider: WasmLLMProvider;
  tools?: WasmToolDef[];
  blobStore?: InMemoryWasmBlobStore;
  suspensionStore?: InMemoryWasmSuspensionStore;
  riskClassifier?: WasmRiskClassifier;
  riskClassifierTimeoutMs?: number;
  /** `"untrusted_external"` taints the run from its first turn. */
  triggerTrust?: "trusted" | "untrusted_external";
  /** Set once an `mcp_external` result is ingested; monotonic for the run (INV-11). */
  tainted?: boolean;
  /**
   * Taint guard (same semantics as the Node SDK). With `"defer"` (the default), once the run is
   * tainted, `write_irreversible` and `sensitive` tools need human approval before they run.
   */
  taintGuard?: "defer" | "off";
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  cancelSignal?: AbortSignal;
  onEvent?: (event: Record<string, unknown>) => void;
  inlineLimitBytes?: number;
  now?: () => number;
  pollControl?: (info: {
    runId: string;
    turn: number;
  }) => Array<Record<string, unknown>> | null | undefined | Promise<Array<Record<string, unknown>> | null | undefined>;
}

function isWasmTainted(ctx: WasmDriveContext): boolean {
  return Boolean(ctx.tainted) || ctx.triggerTrust === "untrusted_external";
}

function wasmTaintGuardDefer(
  ctx: WasmDriveContext,
  def: WasmToolDef,
  callId: string,
  humanApproved: boolean,
  taintedForCall: boolean,
): Record<string, unknown> | null {
  if ((ctx.taintGuard ?? "defer") === "off" || !taintedForCall || def.taintGuardExempt) return null;
  const irreversible = def.sideEffect === "write_irreversible";
  if (!irreversible && !def.sensitive) return null;
  // A floor under every governance verdict, auto_or_defer included. Only the kernel-marked
  // dispatch of a call a human approved passes; a later call reusing that id does not.
  if (humanApproved) return null;
  return {
    kind: "defer_requested",
    call_id: callId,
    reason: `Run is tainted by untrusted content and this tool ${irreversible ? "has an irreversible effect" : "reads sensitive data"}; needs human approval`,
    risk_hint: irreversible ? "tainted_irreversible_write" : "tainted_sensitive_read",
  };
}

async function raceWasmInterrupts<T>(
  work: Promise<T>,
  cancelSignal: AbortSignal | undefined,
  wallDeadline: number | undefined,
  providerStop?: AbortController,
): Promise<{ kind: "ok"; value: T } | { kind: "cancelled"; reason: KernelCancelReason }> {
  if (!cancelSignal && wallDeadline === undefined) {
    return { kind: "ok", value: await work };
  }
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let onCancel: (() => void) | undefined;
  const interrupt = new Promise<{ kind: "cancelled"; reason: KernelCancelReason }>((resolve) => {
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
      wallTimer = setTimeout(
        () => {
          resolve({ kind: "cancelled", reason: "timeout" });
          providerStop?.abort("timeout");
        },
        Math.max(0, wallDeadline - Date.now()),
      );
    }
  });
  try {
    return await Promise.race([work.then((value) => ({ kind: "ok" as const, value })), interrupt]);
  } finally {
    if (wallTimer !== undefined) clearTimeout(wallTimer);
    if (cancelSignal && onCancel) cancelSignal.removeEventListener("abort", onCancel);
    work.catch(() => {});
  }
}

export async function driveWasmRun(
  ctx: WasmDriveContext,
  mode: { mode: "start"; config: Record<string, unknown> } | { mode: "resume"; snapshot: unknown; input: unknown },
): Promise<Record<string, unknown>> {
  const nowFn = ctx.now ?? Date.now;
  const tenantId = ctx.tenantId ?? "default";
  const toolMap = new Map((ctx.tools ?? []).map((t) => [t.schema.name, t]));
  const inlineLimit = ctx.inlineLimitBytes ?? 8192;
  const wallDeadline =
    ctx.maxRunWallMs !== undefined ? Date.now() + Math.max(1, ctx.maxRunWallMs) : undefined;

  let kernel: WasmRunKernelHandle;
  let step: Record<string, unknown>;
  // Fold an untrusted trigger into `ctx.tainted`, so every later read of the flag agrees.
  if (isWasmTainted(ctx)) ctx.tainted = true;
  // Forward the taint latch to the kernel before it records another turn, so findings carried
  // from tainted turns stay apart from the model's own. Observations ride on the next step.
  let kernelTainted = false;
  let taintObservations: unknown[] = [];
  const syncKernelTaint = (): void => {
    if (kernelTainted || !isWasmTainted(ctx)) return;
    kernelTainted = true;
    const s = kernel.step({ type: "host_control", cmd: "mark_tainted" }, nowFn());
    taintObservations = (s.observations as unknown[]) ?? [];
  };
  const withTaintObservations = (s: Record<string, unknown>): Record<string, unknown> => {
    if (taintObservations.length === 0) return s;
    const merged = { ...s, observations: [...taintObservations, ...((s.observations as unknown[]) ?? [])] };
    taintObservations = [];
    return merged;
  };
  if (mode.mode === "start") {
    const started = WasmRunKernelHandle.start(ctx.runtime, mode.config, nowFn());
    kernel = started.kernel;
    step = started.initialStep;
  } else {
    kernel = WasmRunKernelHandle.restore(ctx.runtime, mode.snapshot);
    // The kernel snapshot records taint (INV-11), so a resume needs no store to stay tainted.
    const snap = typeof mode.snapshot === "string" ? JSON.parse(mode.snapshot) : mode.snapshot;
    if ((snap as { context?: { tainted?: boolean } } | null)?.context?.tainted) ctx.tainted = true;
    // A resumed run stays tainted even when the caller didn't re-state it.
    const suspId = (mode.input as { suspension_id?: unknown } | null)?.suspension_id;
    if (!isWasmTainted(ctx) && typeof suspId === "string" && ctx.suspensionStore?.load(suspId)?.tainted) {
      ctx.tainted = true;
    }
    syncKernelTaint();
    step = withTaintObservations(kernel.step(mode.input, nowFn()));
  }

  emitWasm(ctx, { type: "run_started", tenantId, runId: ctx.runId, tsMs: nowFn() });

  try {
    for (;;) {
      const observations = (step.observations as Array<Record<string, unknown>>) ?? [];
      for (const obs of observations) {
        emitWasm(ctx, { type: "kernel_observation", runId: ctx.runId, observation: obs, tsMs: nowFn() });
      }

      const phase = step.phase as string;
      const effects = (step.effects as Array<{ effect_id: string; effect: Record<string, unknown> }>) ?? [];

      if (phase === "terminal") {
        const done = effects.find((e) => e.effect.type === "complete")?.effect;
        const status =
          done?.reason === "completed" ? "completed" : done?.reason === "cancelled" ? "cancelled" : "failed";
        emitWasm(ctx, { type: "run_finished", runId: ctx.runId, status, reason: done?.reason ?? "unknown", tsMs: nowFn() });
        return {
          status,
          runId: ctx.runId,
          output: done?.output ?? "",
          reason: done?.reason ?? "unknown",
          usage: done?.usage,
        };
      }

      if (phase === "suspended") {
        const susp = effects.find((e) => e.effect.type === "suspend")?.effect;
        if (!susp) throw new Error("suspended phase missing suspend effect");
        const snapshot = kernel.snapshot();
        if (ctx.suspensionStore) {
          ctx.suspensionStore.save({
            suspensionId: String(susp.suspension_id),
            runId: ctx.runId,
            kind: susp.kind as Record<string, unknown>,
            snapshot,
            tainted: isWasmTainted(ctx),
          });
        }
        emitWasm(ctx, {
          type: "suspended",
          runId: ctx.runId,
          suspensionId: susp.suspension_id,
          tsMs: nowFn(),
        });
        // Always hand the snapshot back: without a suspensionStore it is the only way to resume.
        return {
          status: "suspended",
          runId: ctx.runId,
          suspensionId: susp.suspension_id,
          suspensionKind: susp.kind,
          snapshot,
          /** Pass back as `tainted` when resuming without a suspensionStore. */
          tainted: isWasmTainted(ctx),
        };
      }

      if (ctx.cancelSignal?.aborted) {
        step = kernel.step({ type: "cancel", reason: normalizeCancelReason(ctx.cancelSignal.reason) }, nowFn());
        continue;
      }
      if (wallDeadline !== undefined && Date.now() >= wallDeadline) {
        step = kernel.step({ type: "cancel", reason: "timeout" }, nowFn());
        continue;
      }

      const blocking = effects.filter((e) => e.effect.type !== "archive_context");
      // Settle `raceWasmInterrupts` before aborting `providerStop` so a provider rejecting on
      // `signal` never beats the clean `cancelled` return.
      const providerStop = new AbortController();
      const providerSignal = providerStop.signal;
      const raced = await raceWasmInterrupts(
        Promise.all(
          blocking.map(async (env) => {
            const eff = env.effect;
            if (eff.type === "call_provider") {
              const turnNo = eff.turn ?? 0;
              emitWasm(ctx, { type: "provider_called", runId: ctx.runId, turn: turnNo, effectId: env.effect_id, tsMs: nowFn() });
              const { type: _type, ...request } = eff;
              const turn = await ctx.provider.complete(request, {
                ...(ctx.onEvent
                  ? {
                      onDelta: (delta: WasmProviderDelta) =>
                        emitWasm(ctx, { type: "provider_delta", runId: ctx.runId, turn: turnNo, effectId: env.effect_id, delta, tsMs: nowFn() }),
                    }
                  : {}),
                ...(providerSignal ? { signal: providerSignal } : {}),
              });
              const usage = (turn.usage ?? {}) as Record<string, number | undefined>;
              emitWasm(ctx, {
                type: "provider_result",
                runId: ctx.runId,
                turn: turnNo,
                effectId: env.effect_id,
                toolCallCount: Array.isArray(turn.tool_calls) ? turn.tool_calls.length : 0,
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                cacheReadTokens: usage.cache_read_tokens,
                cacheWriteTokens: usage.cache_write_tokens,
                tsMs: nowFn(),
              });
              return { type: "provider_turn", effect_id: env.effect_id, turn };
            }
            if (eff.type === "execute_tools") {
              const calls =
                (eff.calls as Array<{
                  call: { id: string; name: string; arguments: Record<string, unknown> };
                  requires_risk_check: boolean;
                  human_approved?: boolean;
                }>) ?? [];
              // Taint is judged per batch: a run tainted at batch start taints every call, and an
              // untrusted call taints the calls batched with it, whose results would share a context
              // with its output.
              const taintedAtBatchStart = isWasmTainted(ctx);
              const untrusted = calls.map(({ call }) => toolMap.get(call.name)?.trustTier === "mcp_external");
              const untrustedCount = untrusted.filter(Boolean).length;
              const results = await Promise.all(
                calls.map(async ({ call, requires_risk_check, human_approved }, i) => {
                  const taintedForCall = taintedAtBatchStart || untrustedCount - (untrusted[i] ? 1 : 0) > 0;
                  const def = toolMap.get(call.name);
                  if (!def) {
                    return {
                      kind: "inline",
                      call_id: call.id,
                      content: `Tool '${call.name}' is not registered`,
                      is_error: true,
                      error_kind: "recoverable",
                    };
                  }
                  const guarded = wasmTaintGuardDefer(ctx, def, call.id, Boolean(human_approved), taintedForCall);
                  if (guarded) return guarded;
                  if (requires_risk_check) {
                    if (!ctx.riskClassifier) {
                      return {
                        kind: "defer_requested",
                        call_id: call.id,
                        reason: "missing riskClassifier (fail-closed)",
                        risk_hint: "missing_classifier",
                      };
                    }
                    const timeoutMs = ctx.riskClassifierTimeoutMs ?? 5000;
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                      const verdict = await Promise.race([
                        ctx.riskClassifier({
                          runId: ctx.runId,
                          triggerTrust: ctx.triggerTrust ?? "trusted",
                          tainted: isWasmTainted(ctx),
                          toolName: call.name,
                          arguments: call.arguments,
                          trustTier: def.trustTier,
                          sideEffect: def.sideEffect,
                          sensitive: Boolean(def.sensitive),
                        }),
                        new Promise<never>((_, reject) => {
                          timer = setTimeout(() => reject(new Error("__wasm_clf_timeout__")), timeoutMs);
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
                      return {
                        kind: "defer_requested",
                        call_id: call.id,
                        reason: msg === "__wasm_clf_timeout__" ? "risk classifier timeout (fail-closed)" : msg,
                        risk_hint: msg === "__wasm_clf_timeout__" ? "classifier_timeout" : "classifier_error",
                      };
                    } finally {
                      if (timer !== undefined) clearTimeout(timer);
                    }
                  }

                  emitWasm(ctx, {
                    type: "tool_start",
                    runId: ctx.runId,
                    callId: call.id,
                    toolName: call.name,
                    sideEffect: def.sideEffect,
                    tsMs: nowFn(),
                  });
                  const toolTimeoutMs = def.timeoutMs ?? ctx.defaultToolTimeoutMs;
                  const timeoutCtrl = toolTimeoutMs !== undefined ? new AbortController() : undefined;
                  let toolTimer: ReturnType<typeof setTimeout> | undefined;
                  let timedOut = false;
                  const startedAt = Date.now();
                  try {
                    const execP = Promise.resolve(
                      def.execute(call.arguments, {
                        runId: ctx.runId,
                        callId: call.id,
                        signal: timeoutCtrl?.signal ?? ctx.cancelSignal,
                        tainted: isWasmTainted(ctx),
                        markTainted: () => {
                          ctx.tainted = true;
                        },
                      }),
                    );
                    const raw =
                      toolTimeoutMs !== undefined
                        ? await Promise.race([
                            execP,
                            new Promise<never>((_, reject) => {
                              toolTimer = setTimeout(() => {
                                timedOut = true;
                                timeoutCtrl?.abort(new Error("tool timeout"));
                                reject(new Error("__wasm_tool_timeout__"));
                              }, toolTimeoutMs);
                            }),
                          ])
                        : await execP;
                    const withAttachments =
                      typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)[TOOL_RESULT_BRAND] === true
                        ? (raw as { content: unknown; attachments: WasmAttachment[] })
                        : undefined;
                    const body = withAttachments ? withAttachments.content : raw;
                    const content = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
                    const extra = withAttachments?.attachments.length ? { attachments: withAttachments.attachments } : {};
                    const bytes = textEncoder.encode(content);
                    emitWasm(ctx, {
                      type: "tool_end",
                      runId: ctx.runId,
                      callId: call.id,
                      toolName: call.name,
                      isError: false,
                      durationMs: Date.now() - startedAt,
                      tsMs: nowFn(),
                    });
                    if (ctx.blobStore && bytes.byteLength > inlineLimit) {
                      const handle = await ctx.blobStore.put(tenantId, bytes);
                      const preview = textDecoder.decode(bytes.subarray(0, 512));
                      return { kind: "external", call_id: call.id, handle: { ...handle, preview }, is_error: false, ...extra };
                    }
                    return { kind: "inline", call_id: call.id, content, is_error: false, ...extra };
                  } catch (err) {
                    emitWasm(ctx, {
                      type: "tool_end",
                      runId: ctx.runId,
                      callId: call.id,
                      toolName: call.name,
                      isError: true,
                      durationMs: Date.now() - startedAt,
                      tsMs: nowFn(),
                    });
                    return {
                      kind: "inline",
                      call_id: call.id,
                      content: timedOut
                        ? `Tool '${call.name}' timed out after ${toolTimeoutMs}ms`
                        : err instanceof Error
                          ? err.message
                          : String(err),
                      is_error: true,
                      error_kind: "recoverable",
                    };
                  } finally {
                    // An external tool taints the run even when it throws or times out: its error
                    // text is untrusted content too (same as the Node, Python and Rust SDKs).
                    if (def.trustTier === "mcp_external") ctx.tainted = true;
                    if (toolTimer !== undefined) clearTimeout(toolTimer);
                  }
                }),
              );
              return { type: "tool_results", effect_id: env.effect_id, results };
            }
            if (eff.type === "resource_op") {
              const started = Date.now();
              emitWasm(ctx, {
                type: "resource_op_start",
                runId: ctx.runId,
                callId: eff.call_id,
                op: eff.op,
                tsMs: nowFn(),
              });
              let result: Record<string, unknown>;
              if (eff.op === "read_payload_page" && ctx.blobStore) {
                const page = await ctx.blobStore.readRange(String(eff.blob_ref), Number(eff.offset), Number(eff.limit));
                result = {
                  op: "payload_page",
                  call_id: eff.call_id,
                  content: textDecoder.decode(page.content),
                  total_bytes: page.total_bytes,
                  has_more: page.has_more,
                };
              } else {
                result = { op: "error", call_id: eff.call_id, message: `unsupported resource_op '${String(eff.op)}' in WASM` };
              }
              emitWasm(ctx, {
                type: "resource_op_end",
                runId: ctx.runId,
                callId: eff.call_id,
                op: eff.op,
                isError: result.op === "error",
                durationMs: Date.now() - started,
                tsMs: nowFn(),
              });
              return { type: "resource_result", effect_id: env.effect_id, result };
            }
            throw new Error(`unexpected WASM effect '${String(eff.type)}'`);
          }),
        ),
        ctx.cancelSignal,
        wallDeadline,
        providerStop,
      );

      if (raced.kind === "cancelled") {
        step = kernel.step({ type: "cancel", reason: raced.reason }, nowFn());
        continue;
      }

      if (ctx.pollControl) {
        const cmds = await ctx.pollControl({ runId: ctx.runId, turn: kernel.turn() });
        for (const rawCmd of cmds ?? []) {
          // A notice carrying untrusted content taints the run before it enters the context.
          const { tainted: cmdTainted, ...cmd } = rawCmd as Record<string, unknown> & { tainted?: unknown };
          if (cmdTainted === true) ctx.tainted = true;
          const ctrlStep = kernel.step({ type: "host_control", ...cmd }, nowFn());
          const ctrlObs = (ctrlStep.observations as Array<Record<string, unknown>>) ?? [];
          for (const obs of ctrlObs) {
            emitWasm(ctx, { type: "kernel_observation", runId: ctx.runId, observation: obs, tsMs: nowFn() });
          }
        }
      }

      syncKernelTaint();
      for (const inp of raced.value) {
        step = withTaintObservations(kernel.step(inp, nowFn()));
      }
    }
  } finally {
    kernel.free();
  }
}

export function createWasmAgent(opts: {
  runtime: WasmKernelRuntime;
  model: WasmLLMProvider;
  systemPrompt?: string;
  tools?: WasmToolDef[];
  governance?: Record<string, unknown>;
  riskClassifier?: WasmRiskClassifier;
  riskClassifierTimeoutMs?: number;
  /** Taint guard; see `WasmDriveContext.taintGuard`. */
  taintGuard?: "defer" | "off";
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  onEvent?: (event: Record<string, unknown>) => void;
  blobStore?: InMemoryWasmBlobStore;
  suspensionStore?: InMemoryWasmSuspensionStore;
  inlineLimitBytes?: number;
}) {
  const tools = opts.tools ?? [];
  const resumeCtx = (
    runId: string,
    provider: WasmLLMProvider,
    callOpts?: {
      cancelSignal?: AbortSignal;
      defaultToolTimeoutMs?: number;
      maxRunWallMs?: number;
      onEvent?: (ev: Record<string, unknown>) => void;
      tainted?: boolean;
    },
  ): WasmDriveContext => ({
    taintGuard: opts.taintGuard,
    tainted: callOpts?.tainted,
    runtime: opts.runtime,
    runId,
    provider,
    tools,
    blobStore: opts.blobStore,
    suspensionStore: opts.suspensionStore,
    riskClassifier: opts.riskClassifier,
    riskClassifierTimeoutMs: opts.riskClassifierTimeoutMs,
    defaultToolTimeoutMs: callOpts?.defaultToolTimeoutMs ?? opts.defaultToolTimeoutMs,
    maxRunWallMs: callOpts?.maxRunWallMs ?? opts.maxRunWallMs,
    onEvent: callOpts?.onEvent ?? opts.onEvent,
    cancelSignal: callOpts?.cancelSignal,
    inlineLimitBytes: opts.inlineLimitBytes,
  });
  return {
    async run(
      goal: string,
      runId = `wasm-run-${crypto.randomUUID()}`,
      runOpts?: {
        cancelSignal?: AbortSignal;
        defaultToolTimeoutMs?: number;
        maxRunWallMs?: number;
        onEvent?: (event: Record<string, unknown>) => void;
        /** `"untrusted_external"` (e.g. an inbound email) taints the run from its first turn. */
        triggerTrust?: "trusted" | "untrusted_external";
        /** The conversation so far, oldest first (same shape as the Node SDK's `history`). */
        history?: Array<Record<string, unknown>>;
        /** Attachments of the goal, inline as base64 `data`. */
        attachments?: WasmAttachment[];
        pollControl?: WasmDriveContext["pollControl"];
      },
    ) {
      return driveWasmRun(
        {
          runtime: opts.runtime,
          runId,
          provider: opts.model,
          tools,
          blobStore: opts.blobStore,
          suspensionStore: opts.suspensionStore,
          riskClassifier: opts.riskClassifier,
          riskClassifierTimeoutMs: opts.riskClassifierTimeoutMs,
          triggerTrust: runOpts?.triggerTrust,
          tainted: runOpts?.triggerTrust === "untrusted_external",
          taintGuard: opts.taintGuard,
          defaultToolTimeoutMs: runOpts?.defaultToolTimeoutMs ?? opts.defaultToolTimeoutMs,
          maxRunWallMs: runOpts?.maxRunWallMs ?? opts.maxRunWallMs,
          onEvent: runOpts?.onEvent ?? opts.onEvent,
          cancelSignal: runOpts?.cancelSignal,
          inlineLimitBytes: opts.inlineLimitBytes,
          pollControl: runOpts?.pollControl,
        },
        {
          mode: "start",
          config: {
            run_id: runId,
            goal,
            ...(runOpts?.attachments?.length ? { goal_attachments: runOpts.attachments } : {}),
            ...(runOpts?.history?.length ? { history: runOpts.history } : {}),
            system_prompt: opts.systemPrompt ?? "You are a helpful WebAssembly agent.",
            tools: tools.map((t) => t.schema),
            ...(opts.governance ? { governance: opts.governance } : {}),
          },
        },
      );
    },
    async resumeApproval(
      suspensionId: string,
      decision: { approved: boolean; responder: string; reason?: string },
      nextProvider?: WasmLLMProvider,
    ) {
      const saved = opts.suspensionStore?.load(suspensionId);
      if (!saved) throw new Error(`No saved WASM suspension '${suspensionId}'`);
      const reqs = ((saved.kind.requests as Array<{ call_id: string }>) ?? []).map((r) => ({
        call_id: r.call_id,
        approved: decision.approved,
        responder: decision.responder,
        reason: decision.reason,
      }));
      return driveWasmRun(resumeCtx(saved.runId, nextProvider ?? opts.model), {
        mode: "resume",
        snapshot: saved.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: suspensionId,
          resolution: { kind: "approval", decisions: reqs, abort_turn_on_deny: false },
        },
      });
    },
    /**
     * Continue a suspended run from the `snapshot` its outcome returned; needs no suspensionStore.
     */
    async resume(
      input: { runId: string; snapshot: unknown; suspensionId: string; resolution: Record<string, unknown> },
      nextProvider?: WasmLLMProvider,
      runOpts?: {
        cancelSignal?: AbortSignal;
        defaultToolTimeoutMs?: number;
        maxRunWallMs?: number;
        onEvent?: (event: Record<string, unknown>) => void;
        /** The `tainted` flag of the suspended outcome; needed when there is no suspensionStore. */
        tainted?: boolean;
      },
    ) {
      return driveWasmRun(resumeCtx(input.runId, nextProvider ?? opts.model, runOpts), {
        mode: "resume",
        snapshot: input.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: input.suspensionId,
          resolution: input.resolution,
        },
      });
    },
  };
}
