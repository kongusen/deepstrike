from __future__ import annotations

import uuid
from typing import Any, Callable


def create_otel_event_sink(
    *,
    tracer_name: str = "deepstrike.sdk",
    on_span: Callable[[dict[str, Any]], None] | None = None,
) -> Callable[[dict[str, Any]], None]:
    """Zero-dependency OpenTelemetry-compatible span sink consuming RunEvent dicts."""
    run_spans: dict[str, dict[str, Any]] = {}
    tool_starts: dict[str, dict[str, Any]] = {}
    provider_starts: dict[str, dict[str, Any]] = {}

    def _id() -> str:
        return uuid.uuid4().hex

    def _sink(event: dict[str, Any]) -> None:
        if on_span is None:
            return
        etype = event.get("type")
        run_id = str(event.get("run_id", ""))
        ts_ms = int(event.get("ts_ms", 0))

        if etype == "run_started":
            run_spans[run_id] = {
                "trace_id": _id(),
                "span_id": _id()[:16],
                "start_ms": ts_ms,
                "attrs": {
                    "ds.tenant_id": event.get("tenant_id", "default"),
                    "ds.agent_id": event.get("agent_id", ""),
                    "ds.run_id": run_id,
                },
            }
        elif etype == "provider_called":
            turn = event.get("turn", 0)
            provider_starts[f"{run_id}:{turn}"] = {"span_id": _id()[:16], "start_ms": ts_ms}
        elif etype == "provider_result":
            turn = event.get("turn", 0)
            root = run_spans.get(run_id)
            started = provider_starts.pop(f"{run_id}:{turn}", None)
            if root and started:
                attrs: dict[str, Any] = {
                    "ds.run_id": run_id,
                    "ds.turn": turn,
                    "ds.tool_call_count": event.get("tool_call_count", 0),
                }
                if event.get("input_tokens") is not None:
                    attrs["gen_ai.usage.input_tokens"] = event["input_tokens"]
                if event.get("output_tokens") is not None:
                    attrs["gen_ai.usage.output_tokens"] = event["output_tokens"]
                on_span(
                    {
                        "name": "ds.provider.complete",
                        "tracer_name": tracer_name,
                        "trace_id": root["trace_id"],
                        "span_id": started["span_id"],
                        "parent_span_id": root["span_id"],
                        "start_time_unix_nano": started["start_ms"] * 1_000_000,
                        "end_time_unix_nano": ts_ms * 1_000_000,
                        "attributes": attrs,
                        "status": {"code": "OK"},
                    }
                )
        elif etype == "tool_start":
            cid = str(event.get("call_id", ""))
            tool_starts[f"{run_id}:{cid}"] = {
                "span_id": _id()[:16],
                "start_ms": ts_ms,
                "attrs": {
                    "ds.run_id": run_id,
                    "ds.call_id": cid,
                    "ds.tool_name": event.get("tool_name", ""),
                    "ds.side_effect": event.get("side_effect", "read_only"),
                },
            }
        elif etype == "tool_end":
            cid = str(event.get("call_id", ""))
            root = run_spans.get(run_id)
            started = tool_starts.pop(f"{run_id}:{cid}", None)
            if root and started:
                attrs = {**started["attrs"], "ds.duration_ms": event.get("duration_ms", 0)}
                if event.get("effect_outcome") is not None:
                    attrs["ds.effect_outcome"] = event["effect_outcome"]
                on_span(
                    {
                        "name": f"ds.tool.{event.get('tool_name', '')}",
                        "tracer_name": tracer_name,
                        "trace_id": root["trace_id"],
                        "span_id": started["span_id"],
                        "parent_span_id": root["span_id"],
                        "start_time_unix_nano": started["start_ms"] * 1_000_000,
                        "end_time_unix_nano": ts_ms * 1_000_000,
                        "attributes": attrs,
                        "status": {"code": "ERROR" if event.get("is_error") else "OK"},
                    }
                )
        elif etype == "run_finished":
            root = run_spans.pop(run_id, None)
            if root:
                status = str(event.get("status", "failed"))
                attrs = dict(root["attrs"])
                attrs["ds.status"] = status
                if event.get("reason") is not None:
                    attrs["ds.reason"] = event["reason"]
                on_span(
                    {
                        "name": "ds.run",
                        "tracer_name": tracer_name,
                        "trace_id": root["trace_id"],
                        "span_id": root["span_id"],
                        "start_time_unix_nano": root["start_ms"] * 1_000_000,
                        "end_time_unix_nano": ts_ms * 1_000_000,
                        "attributes": attrs,
                        "status": {
                            "code": "ERROR" if status == "failed" else "OK",
                            "message": event.get("reason"),
                        },
                    }
                )

    return _sink
