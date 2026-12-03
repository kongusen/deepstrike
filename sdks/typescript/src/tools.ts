import type { AgentStore, BlobStore } from "./native.js";
import type { OutboxPolicy, OutboxPriority, SideEffect, ToolDef, ToolSchema, TrustTier } from "./types.js";

export function tool(opts: {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  trustTier?: TrustTier;
  sideEffect?: SideEffect;
  timeoutMs?: number;
  execute: (
    args: Record<string, unknown>,
    ctx: { runId: string; callId: string; signal?: AbortSignal },
  ) => Promise<unknown> | unknown;
}): ToolDef {
  return {
    schema: {
      name: opts.name,
      description: opts.description,
      parameters: opts.parameters ?? { type: "object", properties: {} },
    },
    trustTier: opts.trustTier ?? "host_trusted",
    sideEffect: opts.sideEffect ?? "read_only",
    timeoutMs: opts.timeoutMs,
    execute: async (args, ctx) => opts.execute(args, ctx),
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
) {
  const content = typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
  const bytes = Buffer.from(content, "utf8");
  if (blobStore && bytes.byteLength > inlineLimitBytes) {
    const handle = await blobStore.put(tenantId, bytes);
    const preview = bytes.subarray(0, 512).toString("utf8");
    return {
      kind: "external" as const,
      call_id: callId,
      handle: { ...handle, preview },
      is_error: false,
    };
  }
  return {
    kind: "inline" as const,
    call_id: callId,
    content,
    is_error: false,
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
        const delayMs = Number(args.delay_seconds) * 1000;
        const rec = await store.upsertTimer({
          tenant_id: opts.tenantId,
          agent_id: opts.agentId,
          kind: "followup",
          name: String(args.name),
          cron_expr: null,
          timezone: "UTC",
          next_fire_at_ms: now + delayMs,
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
        const ok = await store.cancelTimer(opts.tenantId, opts.agentId, String(args.name), clock());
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
