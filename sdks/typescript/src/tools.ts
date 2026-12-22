import { DeepStrikeError } from "./error.js";
import { hostPlanDelivery, hostPlanSubagent } from "./native.js";
import type { AgentStore, BlobStore } from "./native.js";
import type {
  ApprovalDecision,
  ApprovalInput,
  ApprovalRequestItem,
  Attachment,
  OutboxPolicy,
  OutboxPriority,
  SideEffect,
  SuspensionKind,
  SuspensionResolution,
  ToolDef,
  ToolExecutionContext,
  ToolResultEnvelope,
  ToolSchema,
  TrustTier,
} from "./types.js";

/**
 * An error a tool throws to tell the model what went wrong in a form it can act on: `code` is a
 * stable machine-readable reason, `hint` a short next step ("call list_files first"). The model
 * receives `{"message", "code", "hint"}` as the tool's error result.
 */
export class ToolError extends Error {
  code: string;
  hint?: string;
  constructor(message: string, opts: { code?: string; hint?: string; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ToolError";
    this.code = opts.code ?? "internal";
    if (opts.hint !== undefined) this.hint = opts.hint;
  }
}

/**
 * The text a thrown tool error becomes in the model's tool result.
 *
 * - An `Error` without `code`, `hint` or `cause`: its message.
 * - An `Error` with any of them (a `ToolError`, or any error that sets `code`):
 *   JSON `{message, name?, code?, hint?, cause?}`.
 * - A plain object: its JSON. Anything else: `String(value)`.
 */
export function formatToolError(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err === "string") return err;
  if (err instanceof Error) {
    const { code, hint, cause } = err as Error & { code?: unknown; hint?: unknown; cause?: unknown };
    if (code === undefined && hint === undefined && cause === undefined) return err.message || err.name || "Error";
    const payload: Record<string, unknown> = { message: err.message };
    if (err.name && err.name !== "Error" && err.name !== "ToolError") payload.name = err.name;
    if (code !== undefined) payload.code = code;
    if (hint !== undefined) payload.hint = hint;
    if (cause !== undefined) payload.cause = cause instanceof Error ? cause.message : cause;
    try {
      return JSON.stringify(payload);
    } catch {
      return err.message || err.name || "Error";
    }
  }
  if (typeof err === "object") {
    try {
      return JSON.stringify(err);
    } catch {
      return Object.prototype.toString.call(err);
    }
  }
  return String(err);
}

type Validation<T> = { value: T; issues?: undefined } | { issues: readonly { message: string }[] };

/** Structural subset of Standard Schema v1 and the optional Standard JSON Schema converter. */
export interface StandardToolSchema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: unknown; readonly output: T };
    validate(value: unknown): Validation<T> | Promise<Validation<T>>;
    jsonSchema?: { input(options: { target: "draft-07" }): Record<string, unknown> };
  };
}

interface ToolOptions<T> {
  name: string;
  description: string;
  trustTier?: TrustTier;
  /**
   * What running the tool does to the outside world. Defaults to `"write_irreversible"`, the
   * strictest value: the taint guard then holds the call for approval in a tainted run, and an
   * interrupted call is never retried blindly. Declare `"read_only"` for tools that only read.
   */
  sideEffect?: SideEffect;
  businessKey?: ToolDef["businessKey"];
  sensitive?: boolean;
  taintGuardExempt?: boolean;
  timeoutMs?: number;
  execute: (args: T, ctx: ToolExecutionContext) => unknown;
}

type RawToolOptions = ToolOptions<Record<string, unknown>> & {
  parameters?: Record<string, unknown> & { "~standard"?: never };
};
type ValidatedToolOptions<T> = ToolOptions<T> & {
  parameters: StandardToolSchema<T>;
  /** Input schema sent to the model when the validator has no JSON Schema converter. */
  jsonSchema?: Record<string, unknown>;
};

function hasValidator<T>(options: RawToolOptions | ValidatedToolOptions<T>): options is ValidatedToolOptions<T> {
  return !!options.parameters && "~standard" in options.parameters;
}

export function tool(opts: RawToolOptions): ToolDef;
export function tool<T>(opts: ValidatedToolOptions<T>): ToolDef;
export function tool<T>(opts: RawToolOptions | ValidatedToolOptions<T>): ToolDef {
  // A business key binds one irreversible operation. Other tools have no journal to bind.
  const sideEffect = opts.sideEffect ?? "write_irreversible";
  if (opts.businessKey && sideEffect !== "write_irreversible") {
    throw new Error(`business_key_requires_write_irreversible: ${opts.name}`);
  }
  let parameters: Record<string, unknown>;
  let execute: ToolDef["execute"];
  if (hasValidator(opts)) {
    const validator = opts.parameters["~standard"];
    if (validator?.version !== 1 || typeof validator.validate !== "function") {
      throw new TypeError(`Expected a Standard Schema v1 validator for ${opts.name}`);
    }
    const input = opts.jsonSchema ?? validator.jsonSchema?.input({ target: "draft-07" });
    if (!input) throw new TypeError(`Provide jsonSchema for ${opts.name} or use a validator with a JSON Schema converter`);
    parameters = input;
    execute = async (args, ctx) => {
      const result = await validator.validate(args);
      if (result.issues) {
        throw new ToolError(result.issues.map(issue => issue.message).join(", ") || "Invalid arguments", {
          code: "invalid_tool_arguments", hint: "Check the tool's input schema.",
        });
      }
      return opts.execute(result.value, ctx);
    };
  } else {
    parameters = opts.parameters ?? { type: "object", properties: {} };
    execute = async (args, ctx) => opts.execute(args, ctx);
  }
  return {
    schema: { name: opts.name, description: opts.description, parameters },
    trustTier: opts.trustTier ?? "host_trusted",
    sideEffect,
    ...(opts.businessKey && { businessKey: opts.businessKey }),
    ...(opts.sensitive ? { sensitive: true } : {}),
    ...(opts.taintGuardExempt ? { taintGuardExempt: true } : {}),
    timeoutMs: opts.timeoutMs,
    execute,
  };
}

export class ToolRegistry {
  private readonly map = new Map<string, ToolDef>();

  constructor(tools: ToolDef[] = []) {
    for (const t of tools) this.register(t);
  }

  register(t: ToolDef): this {
    this.map.set(t.schema.name, t);
    return this;
  }

  get(name: string): ToolDef | undefined {
    return this.map.get(name);
  }

  schemas(): ToolSchema[] {
    return [...this.map.values()].map((t) => t.schema);
  }
}

export async function formatToolOutputWithBlob(
  callId: string,
  rawResult: unknown,
  tenantId: string,
  blobStore?: BlobStore,
  inlineLimitBytes = 8192,
  attachments?: Attachment[],
): Promise<ToolResultEnvelope> {
  const content = typeof rawResult === "string" ? rawResult : (JSON.stringify(rawResult) ?? "");
  const bytes = Buffer.from(content, "utf8");
  const extra = attachments?.length ? { attachments } : {};
  if (blobStore && bytes.byteLength > inlineLimitBytes) {
    const handle = await blobStore.put(tenantId, bytes);
    const preview = bytes.subarray(0, 512).toString("utf8");
    return {
      kind: "external" as const,
      call_id: callId,
      handle: { ...handle, preview },
      is_error: false,
      ...extra,
    };
  }
  return {
    kind: "inline" as const,
    call_id: callId,
    content,
    is_error: false,
    ...extra,
  };
}

/** Standard Always-On tools backed by `ds-runtime` (routed through normal Kernel Governance). */
export function createAlwaysOnTools(
  store: AgentStore,
  opts: { tenantId: string; agentId: string; runId: string; outboxPolicy: OutboxPolicy; now?: () => number },
): ToolDef[] {
  const clock = opts.now ?? Date.now;
  return [
    tool({
      name: "schedule_followup",
      description: "Schedule a one-shot follow-up wake-up timer for yourself.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          delay_seconds: { type: "integer", minimum: 60 },
          reason: { type: "string" },
        },
        required: ["name", "delay_seconds", "reason"],
      },
      sideEffect: "write_reversible",
      execute: async (args) => {
        const now = clock();
        const target = hostPlanDelivery({ op: "followup_time", now_ms: now, delay_seconds: args.delay_seconds });
        if ("invalid" in target) throw new Error(`invalid input: ${target.invalid}`);
        const rec = await store.upsertTimer({
          tenant_id: opts.tenantId,
          agent_id: opts.agentId,
          kind: "followup",
          name: String(args.name),
          cron_expr: null,
          timezone: "UTC",
          next_fire_at_ms: target.next_fire_at_ms,
          missed_policy: "coalesce",
          payload_json: { reason: String(args.reason) },
          created_by: "model",
          now_ms: now,
        });
        return JSON.stringify(rec);
      },
    }),
    tool({
      name: "cancel_followup",
      description: "Cancel an active follow-up timer by name.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      sideEffect: "write_reversible",
      execute: async (args) => {
        if (!store.cancelFollowup) throw new Error("store does not support model follow-up cancellation");
        const ok = await store.cancelFollowup(opts.tenantId, opts.agentId, String(args.name), clock());
        return JSON.stringify({ cancelled: ok });
      },
    }),
    tool({
      name: "list_followups",
      description: "List active follow-up and scheduled timers.",
      sideEffect: "read_only",
      execute: async () => JSON.stringify(await store.listTimers(opts.tenantId, opts.agentId)),
    }),
    tool({
      name: "notify_user",
      description: "Queue an outbound notification via the Outbox (subject to Quiet Hours, dedupe, and rate caps).",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string" },
          priority: { type: "string", enum: ["low", "normal", "high", "critical"] },
          subject: { type: "string" },
          body: { type: "string" },
          dedupe_key: { type: "string" },
        },
        required: ["channel", "subject", "body"],
      },
      sideEffect: "write_irreversible",
      // Reaches only the owner, through Outbox policy; it is how a tainted run escalates.
      taintGuardExempt: true,
      execute: async (args) => {
        const res = await store.enqueueOutbox({
          tenant_id: opts.tenantId,
          agent_id: opts.agentId,
          run_id: opts.runId,
          channel: String(args.channel),
          priority: (args.priority as OutboxPriority) ?? "normal",
          dedupe_key: args.dedupe_key ? String(args.dedupe_key) : null,
          subject: String(args.subject),
          body: String(args.body),
          policy: opts.outboxPolicy,
          now_ms: clock(),
        });
        return JSON.stringify(res);
      },
    }),
  ];
}

/**
 * Turn a decision into one `ApprovalDecision` per pending call.
 * Every pending call gets an explicit decision, so the kernel never denies one by omission.
 */
export function buildApprovalDecisions(
  requests: readonly ApprovalRequestItem[],
  input: ApprovalInput,
): ApprovalDecision[] {
  const { resolution, error } = hostPlanSubagent({
    op: "approval", requests: [...requests],
    decision: {
      approved: input.approved, responder: input.responder, reason: input.reason,
      per_call: input.perCall, abort_turn_on_deny: input.abortTurnOnDeny,
    },
  });
  if (resolution?.kind !== "approval") throw new Error(error ?? "Invalid approval");
  return resolution.decisions.map(d => ({ ...d, reason: d.reason ?? undefined }));
}

/** Build the resolution for an approval suspension, for `resumeAgent`. */
export function approvalResolution(
  suspensionKind: SuspensionKind | undefined,
  input: ApprovalInput,
): SuspensionResolution {
  if (suspensionKind?.kind !== "approval") {
    throw new DeepStrikeError(
      "not_an_approval", `not_an_approval: expected an approval suspension, got '${suspensionKind?.kind ?? "none"}'`,
    );
  }
  return {
    kind: "approval",
    decisions: buildApprovalDecisions(suspensionKind.requests, input),
    abort_turn_on_deny: Boolean(input.abortTurnOnDeny),
  };
}

/** Build the resolution for a `child_runs` suspension. */
export function childRunsResolution(
  callId: string,
  output: string,
  isError = false,
): SuspensionResolution {
  return {
    kind: "child_runs_result",
    call_id: callId,
    output,
    is_error: isError,
  };
}
