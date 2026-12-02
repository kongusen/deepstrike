import type { AgentStore, BlobStore } from "./native.js";
import { RunKernelHandle } from "./native.js";
import { formatToolOutputWithBlob, ToolRegistry } from "./tools.js";
import type {
  AuthorizedToolCall,
  KernelEffect,
  LeaseToken,
  LLMProvider,
  ResourceOpRequest,
  RiskClassifier,
  RunConfig,
  RunOutcome,
  StepOutput,
  SuspensionSpec,
  ToolResultEnvelope,
} from "./types.js";

export interface DriveRunContext {
  tenantId: string;
  agentId: string;
  runId: string;
  provider: LLMProvider;
  tools: ToolRegistry;
  store?: AgentStore;
  blobStore?: BlobStore;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  triggerTrust?: "trusted" | "untrusted_external";
  tainted?: boolean;
  lease?: LeaseToken | null;
  ackedInboxIds?: string[];
  approvalChannel?: string;
  inlineLimitBytes?: number;
  now?: () => number;
}

export async function driveRun(
  ctx: DriveRunContext,
  startOrResume:
    | { mode: "start"; config: RunConfig }
    | { mode: "resume"; snapshot: unknown; input: unknown },
): Promise<RunOutcome> {
  const nowFn = ctx.now ?? Date.now;
  let kernel: RunKernelHandle;
  let step: StepOutput;

  if (startOrResume.mode === "start") {
    const started = RunKernelHandle.start(startOrResume.config, nowFn());
    kernel = started.kernel;
    step = started.initialStep;
  } else {
    kernel = RunKernelHandle.restore(startOrResume.snapshot);
    step = kernel.step(startOrResume.input, nowFn());
  }

  for (;;) {
    if (ctx.store && step.observations.length > 0) {
      for (const obs of step.observations) {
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

    if (step.phase === "terminal") {
      const done = step.effects.find((e) => e.effect.type === "complete");
      if (!done || done.effect.type !== "complete") {
        return { status: "failed", runId: ctx.runId, reason: "missing complete effect" };
      }
      const term = done.effect;
      const status =
        term.reason === "completed"
          ? "completed"
          : term.reason === "cancelled"
            ? "cancelled"
            : "failed";
      return {
        status,
        runId: ctx.runId,
        output: term.output,
        reason: term.reason,
        usage: term.usage,
      };
    }

    if (step.phase === "suspended") {
      const suspEff = step.effects.find((e) => e.effect.type === "suspend");
      if (!suspEff || suspEff.effect.type !== "suspend") {
        throw new Error("kernel entered suspended phase without Suspend effect");
      }
      const spec = suspEff.effect as { type: "suspend" } & SuspensionSpec;
      if (ctx.store) {
        await ctx.store.commitSuspension({
          tenant_id: ctx.tenantId,
          run_id: ctx.runId,
          agent_id: ctx.agentId,
          lease: ctx.lease ?? null,
          suspension_id: spec.suspension_id,
          kind: spec.kind,
          expires_at_ms: spec.expires_at_ms ?? null,
          snapshot: kernel.snapshot(),
          acked_inbox_ids: ctx.ackedInboxIds ?? [],
          approval_channel: ctx.approvalChannel ?? "approval_ui",
          now_ms: nowFn(),
        });
      }
      return {
        status: "suspended",
        runId: ctx.runId,
        suspensionId: spec.suspension_id,
        suspensionKind: spec.kind,
      };
    }

    // Dispatch independent effects in this step concurrently; skip non-blocking ArchiveContext
    const blocking = step.effects.filter((e) => e.effect.type !== "archive_context");
    for (const env of step.effects) {
      if (env.effect.type === "archive_context" && ctx.blobStore) {
        await ctx.blobStore.put(ctx.tenantId, Buffer.from(JSON.stringify(env.effect), "utf8"));
      }
    }

    const inputs = await Promise.all(
      blocking.map((env) => dispatchBlockingEffect(env.effect_id, env.effect, ctx, nowFn)),
    );

    for (const input of inputs) {
      step = kernel.step(input, nowFn());
    }
  }
}

async function dispatchBlockingEffect(
  effectId: string,
  effect: KernelEffect,
  ctx: DriveRunContext,
  nowFn: () => number,
): Promise<unknown> {
  if (effect.type === "call_provider") {
    const turn = await ctx.provider.complete(effect);
    return { type: "provider_turn", effect_id: effectId, turn };
  }

  if (effect.type === "execute_tools") {
    const results = await Promise.all(effect.calls.map((c) => executeAuthorizedCall(c, ctx)));
    return { type: "tool_results", effect_id: effectId, results };
  }

  if (effect.type === "resource_op") {
    const result = await executeResourceOp(effect, ctx, nowFn);
    return { type: "resource_result", effect_id: effectId, result };
  }

  throw new Error(`unexpected blocking effect type: ${effect.type}`);
}

async function executeAuthorizedCall(
  authCall: AuthorizedToolCall,
  ctx: DriveRunContext,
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
          tainted: Boolean(ctx.tainted),
          toolName: call.name,
          arguments: call.arguments,
          trustTier: def.trustTier,
          sideEffect: def.sideEffect,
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

  try {
    const raw = await def.execute(call.arguments, { runId: ctx.runId, callId: call.id });
    if (
      typeof raw === "object" &&
      raw !== null &&
      "__ds_async_pending" in raw
    ) {
      const pending = raw as unknown as { external_job_id: string; summary: string };
      return {
        kind: "async_pending",
        call_id: call.id,
        external_job_id: pending.external_job_id,
        summary: pending.summary,
      };
    }
    return await formatToolOutputWithBlob(
      call.id,
      raw,
      ctx.tenantId,
      ctx.blobStore,
      ctx.inlineLimitBytes ?? 8192,
    );
  } catch (err) {
    return {
      kind: "inline",
      call_id: call.id,
      content: err instanceof Error ? err.message : String(err),
      is_error: true,
      error_kind: "recoverable",
    };
  }
}

async function executeResourceOp(
  op: ResourceOpRequest,
  ctx: DriveRunContext,
  nowFn: () => number,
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
      if (!ctx.store) return { op: "error", call_id: op.call_id, message: "AgentStore not configured" };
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
        now_ms: nowFn(),
      });
      return {
        op: "memory_proposed",
        call_id: op.call_id,
        record_id: String(doc.id ?? `${op.slot}-${op.name}`),
        accepted: true,
        message: "memory persisted",
      };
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
