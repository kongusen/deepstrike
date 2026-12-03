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
  execute: (
    args: Record<string, unknown>,
    ctx: { runId: string; callId: string; signal?: AbortSignal },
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
}) => Promise<WasmRiskClassification>;

export interface WasmLLMProvider {
  complete(request: Record<string, unknown>): Promise<Record<string, unknown>>;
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
  defaultToolTimeoutMs?: number;
  maxRunWallMs?: number;
  cancelSignal?: AbortSignal;
  onEvent?: (event: Record<string, unknown>) => void;
  inlineLimitBytes?: number;
  now?: () => number;
}

async function raceWasmInterrupts<T>(
  work: Promise<T>,
  cancelSignal: AbortSignal | undefined,
  wallDeadline: number | undefined,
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
        return;
      }
      onCancel = () => resolve({ kind: "cancelled", reason: normalizeCancelReason(cancelSignal.reason) });
      cancelSignal.addEventListener("abort", onCancel, { once: true });
    }
    if (wallDeadline !== undefined) {
      wallTimer = setTimeout(
        () => resolve({ kind: "cancelled", reason: "timeout" }),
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
  if (mode.mode === "start") {
    const started = WasmRunKernelHandle.start(ctx.runtime, mode.config, nowFn());
    kernel = started.kernel;
    step = started.initialStep;
  } else {
    kernel = WasmRunKernelHandle.restore(ctx.runtime, mode.snapshot);
    step = kernel.step(mode.input, nowFn());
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
      const raced = await raceWasmInterrupts(
        Promise.all(
          blocking.map(async (env) => {
            const eff = env.effect;
            if (eff.type === "call_provider") {
              emitWasm(ctx, { type: "provider_called", runId: ctx.runId, turn: eff.turn ?? 0, tsMs: nowFn() });
              const turn = await ctx.provider.complete(eff);
              emitWasm(ctx, {
                type: "provider_result",
                runId: ctx.runId,
                turn: eff.turn ?? 0,
                toolCallCount: Array.isArray(turn.tool_calls) ? turn.tool_calls.length : 0,
                tsMs: nowFn(),
              });
              return { type: "provider_turn", effect_id: env.effect_id, turn };
            }
            if (eff.type === "execute_tools") {
              const calls = (eff.calls as Array<{ call: { id: string; name: string; arguments: Record<string, unknown> }; requires_risk_check: boolean }>) ?? [];
              const results = await Promise.all(
                calls.map(async ({ call, requires_risk_check }) => {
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
                          triggerTrust: "trusted",
                          tainted: false,
                          toolName: call.name,
                          arguments: call.arguments,
                          trustTier: def.trustTier,
                          sideEffect: def.sideEffect,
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
                    const content = typeof raw === "string" ? raw : JSON.stringify(raw);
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
                      return { kind: "external", call_id: call.id, handle: { ...handle, preview }, is_error: false };
                    }
                    return { kind: "inline", call_id: call.id, content, is_error: false };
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
                    if (toolTimer !== undefined) clearTimeout(toolTimer);
                  }
                }),
              );
              return { type: "tool_results", effect_id: env.effect_id, results };
            }
            if (eff.type === "resource_op") {
              if (eff.op === "read_payload_page" && ctx.blobStore) {
                const page = await ctx.blobStore.readRange(String(eff.blob_ref), Number(eff.offset), Number(eff.limit));
                return {
                  type: "resource_result",
                  effect_id: env.effect_id,
                  result: {
                    op: "payload_page",
                    call_id: eff.call_id,
                    content: textDecoder.decode(page.content),
                    total_bytes: page.total_bytes,
                    has_more: page.has_more,
                  },
                };
              }
              return {
                type: "resource_result",
                effect_id: env.effect_id,
                result: { op: "error", call_id: eff.call_id, message: `unsupported resource_op '${String(eff.op)}' in WASM` },
              };
            }
            throw new Error(`unexpected WASM effect '${String(eff.type)}'`);
          }),
        ),
        ctx.cancelSignal,
        wallDeadline,
      );

      if (raced.kind === "cancelled") {
        step = kernel.step({ type: "cancel", reason: raced.reason }, nowFn());
        continue;
      }

      for (const inp of raced.value) {
        step = kernel.step(inp, nowFn());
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
    callOpts?: { cancelSignal?: AbortSignal; defaultToolTimeoutMs?: number; maxRunWallMs?: number; onEvent?: (ev: Record<string, unknown>) => void },
  ): WasmDriveContext => ({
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
          defaultToolTimeoutMs: runOpts?.defaultToolTimeoutMs ?? opts.defaultToolTimeoutMs,
          maxRunWallMs: runOpts?.maxRunWallMs ?? opts.maxRunWallMs,
          onEvent: runOpts?.onEvent ?? opts.onEvent,
          cancelSignal: runOpts?.cancelSignal,
          inlineLimitBytes: opts.inlineLimitBytes,
        },
        {
          mode: "start",
          config: {
            run_id: runId,
            goal,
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
