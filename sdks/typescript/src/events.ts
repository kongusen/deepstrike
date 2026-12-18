import { randomUUID } from "node:crypto";
import type { ProviderDelta, RunLineage, RunOutcome, SideEffect } from "./types.js";

export type RunEventBody =
  | { type: "run_started"; tenantId: string; agentId: string; runId: string; tsMs: number }
  | { type: "provider_replayed"; runId: string; turn: number; effectId: string; digest: string; tsMs: number }
  | { type: "provider_called"; runId: string; turn: number; effectId?: string; tsMs: number;
      attempts?: number; estimatedRetryTokens?: number }
  | {
      type: "provider_result";
      runId: string;
      turn: number;
      effectId?: string;
      toolCallCount: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      tsMs: number;
    }
  /** A piece of the provider's reply as it streams in (only from providers that stream). */
  | { type: "provider_delta"; runId: string; turn: number; effectId?: string; delta: ProviderDelta; tsMs: number }
  | { type: "tool_start"; runId: string; callId: string; toolName: string; sideEffect: SideEffect; tsMs: number }
  | {
      type: "tool_end";
      runId: string;
      callId: string;
      toolName: string;
      isError: boolean;
      durationMs: number;
      effectOutcome?: "proceed" | "already_committed" | "in_flight_unknown";
      tsMs: number;
    }
  | { type: "resource_op_start"; runId: string; callId: string; op: string; tsMs: number }
  | {
      type: "resource_op_end";
      runId: string;
      callId: string;
      op: string;
      isError: boolean;
      durationMs: number;
      tsMs: number;
    }
  | { type: "suspended"; runId: string; suspensionId: string; kind: string; tsMs: number }
  | { type: "kernel_observation"; runId: string; observation: Record<string, unknown>; tsMs: number }
  | { type: "run_finished"; runId: string; status: RunOutcome["status"]; reason?: string; tsMs: number };

export type RunEvent = RunEventBody & { lineage?: RunLineage };

export interface OtelSpanLike {
  name: string;
  tracerName: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: number;
  endTimeUnixNano: number;
  attributes: Record<string, string | number | boolean>;
  status: { code: "OK" | "ERROR"; message?: string };
}

/**
 * Zero-dependency OpenTelemetry-compatible span sink.
 * Maps a `RunEvent` stream into root run spans and child provider/tool spans.
 */
export function createOtelEventSink(opts?: {
  tracerName?: string;
  onSpan?: (span: OtelSpanLike) => void;
}): (event: RunEvent) => void {
  const tracerName = opts?.tracerName ?? "deepstrike.sdk";
  const onSpan = opts?.onSpan;
  const runSpans = new Map<
    string,
    { traceId: string; spanId: string; parentSpanId?: string; startMs: number; attrs: Record<string, string | number | boolean> }
  >();
  const toolStarts = new Map<string, { spanId: string; startMs: number; attrs: Record<string, string | number | boolean> }>();
  const resourceStarts = new Map<string, { spanId: string; startMs: number; attrs: Record<string, string | number | boolean> }>();
  const providerStarts = new Map<string, { spanId: string; startMs: number }>();

  const makeId = () => randomUUID().replace(/-/g, "");

  return (event: RunEvent) => {
    if (!onSpan) return;
    if (event.type === "run_started") {
      const lin = event.lineage;
      const parentRun = lin?.parentRunId ? runSpans.get(lin.parentRunId) : undefined;
      const parentTool =
        lin?.parentRunId && lin.parentCallId ? toolStarts.get(`${lin.parentRunId}:${lin.parentCallId}`) : undefined;
      const traceId = parentRun ? parentRun.traceId : makeId();
      const parentSpanId = parentTool?.spanId ?? parentRun?.spanId;
      runSpans.set(event.runId, {
        traceId,
        spanId: makeId().slice(0, 16),
        ...(parentSpanId ? { parentSpanId } : {}),
        startMs: event.tsMs,
        attrs: {
          "ds.tenant_id": event.tenantId,
          "ds.agent_id": event.agentId,
          "ds.run_id": event.runId,
          ...(lin ? { "ds.group_id": lin.groupId, "ds.depth": lin.depth } : {}),
          ...(lin?.parentRunId ? { "ds.parent_run_id": lin.parentRunId } : {}),
          ...(lin?.parentCallId ? { "ds.parent_call_id": lin.parentCallId } : {}),
        },
      });
    } else if (event.type === "provider_called") {
      const pKey = `${event.runId}:${event.effectId ?? event.turn}`;
      providerStarts.set(pKey, { spanId: makeId().slice(0, 16), startMs: event.tsMs });
    } else if (event.type === "provider_result") {
      const root = runSpans.get(event.runId);
      const pKey = `${event.runId}:${event.effectId ?? event.turn}`;
      const started = providerStarts.get(pKey);
      providerStarts.delete(pKey);
      if (root && started) {
        onSpan({
          name: "ds.provider.complete",
          tracerName,
          traceId: root.traceId,
          spanId: started.spanId,
          parentSpanId: root.spanId,
          startTimeUnixNano: started.startMs * 1_000_000,
          endTimeUnixNano: event.tsMs * 1_000_000,
          attributes: {
            "ds.run_id": event.runId,
            "ds.turn": event.turn,
            ...(event.effectId ? { "ds.effect_id": event.effectId } : {}),
            "ds.tool_call_count": event.toolCallCount,
            ...(event.inputTokens !== undefined ? { "gen_ai.usage.input_tokens": event.inputTokens } : {}),
            ...(event.outputTokens !== undefined ? { "gen_ai.usage.output_tokens": event.outputTokens } : {}),
            ...(event.cacheReadTokens !== undefined ? { "gen_ai.usage.cache_read_tokens": event.cacheReadTokens } : {}),
            ...(event.cacheWriteTokens !== undefined ? { "gen_ai.usage.cache_write_tokens": event.cacheWriteTokens } : {}),
          },
          status: { code: "OK" },
        });
      }
    } else if (event.type === "tool_start") {
      toolStarts.set(`${event.runId}:${event.callId}`, {
        spanId: makeId().slice(0, 16),
        startMs: event.tsMs,
        attrs: {
          "ds.run_id": event.runId,
          "ds.call_id": event.callId,
          "ds.tool_name": event.toolName,
          "ds.side_effect": event.sideEffect,
        },
      });
    } else if (event.type === "tool_end") {
      const root = runSpans.get(event.runId);
      const started = toolStarts.get(`${event.runId}:${event.callId}`);
      toolStarts.delete(`${event.runId}:${event.callId}`);
      if (root && started) {
        onSpan({
          name: `ds.tool.${event.toolName}`,
          tracerName,
          traceId: root.traceId,
          spanId: started.spanId,
          parentSpanId: root.spanId,
          startTimeUnixNano: started.startMs * 1_000_000,
          endTimeUnixNano: event.tsMs * 1_000_000,
          attributes: {
            ...started.attrs,
            "ds.duration_ms": event.durationMs,
            ...(event.effectOutcome ? { "ds.effect_outcome": event.effectOutcome } : {}),
          },
          status: { code: event.isError ? "ERROR" : "OK" },
        });
      }
    } else if (event.type === "resource_op_start") {
      resourceStarts.set(`${event.runId}:${event.callId}`, {
        spanId: makeId().slice(0, 16),
        startMs: event.tsMs,
        attrs: {
          "ds.run_id": event.runId,
          "ds.call_id": event.callId,
          "ds.resource.op": event.op,
        },
      });
    } else if (event.type === "resource_op_end") {
      const root = runSpans.get(event.runId);
      const started = resourceStarts.get(`${event.runId}:${event.callId}`);
      resourceStarts.delete(`${event.runId}:${event.callId}`);
      if (root && started) {
        onSpan({
          name: `ds.resource.${event.op}`,
          tracerName,
          traceId: root.traceId,
          spanId: started.spanId,
          parentSpanId: root.spanId,
          startTimeUnixNano: started.startMs * 1_000_000,
          endTimeUnixNano: event.tsMs * 1_000_000,
          attributes: {
            ...started.attrs,
            "ds.duration_ms": event.durationMs,
          },
          status: { code: event.isError ? "ERROR" : "OK" },
        });
      }
    } else if (event.type === "run_finished") {
      const root = runSpans.get(event.runId);
      runSpans.delete(event.runId);
      if (root) {
        onSpan({
          name: "ds.run",
          tracerName,
          traceId: root.traceId,
          spanId: root.spanId,
          ...(root.parentSpanId ? { parentSpanId: root.parentSpanId } : {}),
          startTimeUnixNano: root.startMs * 1_000_000,
          endTimeUnixNano: event.tsMs * 1_000_000,
          attributes: {
            ...root.attrs,
            "ds.status": event.status,
            ...(event.reason ? { "ds.reason": event.reason } : {}),
          },
          status: { code: event.status === "failed" ? "ERROR" : "OK", message: event.reason },
        });
      }
    }
  };
}
