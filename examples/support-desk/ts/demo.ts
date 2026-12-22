import { runSupportDesk } from "./scenario.js";

function parseArgs(argv: string[]) {
  let dir: string | undefined;
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--quiet") quiet = true;
    else if (a === "--dir") dir = argv[++i];
  }
  return { dir, quiet };
}

const { dir, quiet } = parseArgs(process.argv.slice(2));
const log = (line = "") => {
  if (!quiet) process.stdout.write(`${line}\n`);
};

log("DeepStrike Support Desk Demo (TypeScript)");
log("=========================================");

let streamingPrefixPrinted = false;
const flushStreamLine = () => {
  if (streamingPrefixPrinted) {
    process.stdout.write("\n");
    streamingPrefixPrinted = false;
  }
};

const report = await runSupportDesk({
  dir,
  hooks: quiet
    ? undefined
    : {
        onDelta(chunk) {
          if (!streamingPrefixPrinted) {
            process.stdout.write("  [stream] ");
            streamingPrefixPrinted = true;
          }
          process.stdout.write(chunk);
        },
        onToolEnd({ runId, toolName, isError }) {
          flushStreamLine();
          log(`  [tool] ${runId} -> ${toolName} (${isError ? "error" : "ok"})`);
        },
        onApproval({ act, tool, args, approved }) {
          flushStreamLine();
          log(`  [approval:${act}] ${tool}(${JSON.stringify(args)}) -> ${approved ? "APPROVED" : "DENIED"}`);
        },
        onOutbox(msg) {
          flushStreamLine();
          log(`  [outbox:${msg.channel}] ${msg.subject}`);
        },
      },
});
flushStreamLine();

log();
log(`Act 1: status=${report.act1.outcome.status}, tainted=${report.act1.outcome.tainted}, selfHealed=${report.act1.sawOrderNotFoundError}`);
log(`Act 2: resumed=${report.act2.resumed.status}, ORD-1001 refunded=${report.ord1001Refunded}, ORD-1002 refunded=${report.ord1002Refunded}`);
log(`Act 3: heartbeatOutcome=${report.act3.heartbeatOutcome ?? "none"} (llmDelta=${report.act3.heartbeatLlmCallsDelta}), outbox=${report.act3.outboxDeliveredCount}, webhookFinal=${report.act3.resumedStatus}`);
log(`Act 4: pages=${JSON.stringify(report.act4.pages)}`);
for (const arc of report.act4.archives) {
  const kinds = arc.events.map((e) => e.kind).join(" -> ");
  log(`  archive ${arc.run_id}: complete=${arc.complete}, digest=${arc.digest.slice(0, 12)}..., events=[${kinds}]`);
}
