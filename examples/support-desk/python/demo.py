from __future__ import annotations

import argparse
import asyncio
import json
import sys

from scenario import run_support_desk


async def main() -> None:
    parser = argparse.ArgumentParser(description="DeepStrike Support Desk Demo (Python)")
    parser.add_argument("--dir", dest="dir_path", default=None)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    def log(line: str = "") -> None:
        if not args.quiet:
            print(line)

    log("DeepStrike Support Desk Demo (Python)")
    log("=====================================")

    streaming_prefix_printed = False

    def flush_stream_line() -> None:
        nonlocal streaming_prefix_printed
        if streaming_prefix_printed:
            sys.stdout.write("\n")
            streaming_prefix_printed = False

    def on_delta(chunk: str) -> None:
        nonlocal streaming_prefix_printed
        if not streaming_prefix_printed:
            sys.stdout.write("  [stream] ")
            streaming_prefix_printed = True
        sys.stdout.write(chunk)
        sys.stdout.flush()

    def on_tool_end(info: dict) -> None:
        flush_stream_line()
        status = "error" if info["is_error"] else "ok"
        log(f"  [tool] {info['run_id']} -> {info['tool_name']} ({status})")

    def on_approval(info: dict) -> None:
        flush_stream_line()
        verdict = "APPROVED" if info["approved"] else "DENIED"
        log(f"  [approval:{info['act']}] {info['tool']}({json.dumps(info['args'])}) -> {verdict}")

    def on_outbox(msg: dict) -> None:
        flush_stream_line()
        log(f"  [outbox:{msg['channel']}] {msg['subject']}")

    report = await run_support_desk(
        dir_path=args.dir_path,
        on_delta=None if args.quiet else on_delta,
        on_tool_end=None if args.quiet else on_tool_end,
        on_approval=None if args.quiet else on_approval,
        on_outbox=None if args.quiet else on_outbox,
    )
    flush_stream_line()

    log()
    log(
        f"Act 1: status={report['act1']['outcome']['status']}, "
        f"tainted={report['act1']['outcome']['tainted']}, "
        f"self_healed={report['act1']['saw_order_not_found_error']}"
    )
    log(
        f"Act 2: resumed={report['act2']['resumed']['status']}, "
        f"ORD-1001 refunded={report['ord1001_refunded']}, "
        f"ORD-1002 refunded={report['ord1002_refunded']}"
    )
    log(
        f"Act 3: heartbeat_outcome={report['act3']['heartbeat_outcome']} "
        f"(llm_delta={report['act3']['heartbeat_llm_calls_delta']}), "
        f"outbox={report['act3']['outbox_delivered_count']}, "
        f"webhook_final={report['act3']['resumed_status']}"
    )
    log(f"Act 4: pages={json.dumps(report['act4']['pages'])}")
    for arc in report["act4"]["archives"]:
        kinds = " -> ".join(e["kind"] for e in arc["events"])
        log(
            f"  archive {arc['run_id']}: complete={arc['complete']}, "
            f"digest={arc['digest'][:12]}..., events=[{kinds}]"
        )


if __name__ == "__main__":
    asyncio.run(main())
