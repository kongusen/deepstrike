import { randomUUID } from "node:crypto";
import type { RunOutcome, SideEffect } from "./types.js";

export type RunEvent =
  | { type: "run_started"; tenantId: string; agentId: string; runId: string; tsMs: number }
  | { type: "provider_called"; runId: string; turn: number; tsMs: number }
  | {
      type: "provider_result";
      runId: string;
      turn: number;
      toolCallCount: number;
      inputTokens?: number;
      outputTokens?: number;
      tsMs: number;
    }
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
  | { type: "suspended"; runId: string; suspensionId: string; kind: string; tsMs: number }
  | { type: "kernel_observation"; runId: string; observation: Record<string, unknown>; tsMs: number }
  | { type: "run_finished"; runId: string; status: RunOutcome["status"]; reason?: string; tsMs: number };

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
  const runSpans = new Map<string, { traceId: string; spanId: string; startMs: number; attrs: Record<string, string | number | boolean> }>();
  const toolStarts = new Map<string, { spanId: string; startMs: number; attrs: Record<string, string | number | boolean> }>();
  const providerStarts = new Map<string, { spanId: string; startMs: number }>();

  const makeId = () => randomUUID().replace(/-/g, "");

  return (event: RunEvent) => {
    if (!onSpan) return;
    if (event.type === "run_started") {
      runSpans.set(event.runId, {
        traceId: makeId(),
        spanId: makeId().slice(0, 16),
        startMs: event.tsMs,
        attrs: { "ds.tenant_id": event.tenantId, "ds.agent_id": event.agentId, "ds.run_id": event.runId },
      });
    } else if (event.type === "provider_called") {
      providerStarts.set(`${event.runId}:${event.turn}`, { spanId: makeId().slice(0, 16), startMs: event.tsMs });
    } else if (event.type === "provider_result") {
      const root = runSpans.get(event.runId);
      const started = providerStarts.get(`${event.runId}:${event.turn}`);
      providerStarts.delete(`${event.runId}:${event.turn}`);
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
            "ds.tool_call_count": event.toolCallCount,
            ...(event.inputTokens !== undefined ? { "gen_ai.usage.input_tokens": event.inputTokens } : {}),
            ...(event.outputTokens !== undefined ? { "gen_ai.usage.output_tokens": event.outputTokens } : {}),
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
    } else if (event.type === "run_finished") {
      const root = runSpans.get(event.runId);
      runSpans.delete(event.runId);
      if (root) {
        onSpan({
          name: "ds.run",
          tracerName,
          traceId: root.traceId,
          spanId: root.spanId,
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
