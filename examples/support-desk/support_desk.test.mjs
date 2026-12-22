import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalResolution,
  DeepStrikeError,
  defineAgent,
  ReplayProvider,
  runAgent,
  tool,
} from "@deepstrike/sdk";
import { numField, objectSchema, strField } from "./dist/schema.js";
import { runSupportDesk } from "./dist/scenario.js";

test("support desk 4-act workflow covers streaming, continueFrom, approvals, inbox, and paginated archives", async () => {
  const streamedChunks = [];
  const report = await runSupportDesk({
    hooks: {
      onDelta(chunk) {
        streamedChunks.push(chunk);
      },
    },
  });

  // Act 1: streaming triage + ToolError self-healing + taint latch
  assert.equal(report.act1.outcome.status, "completed");
  assert.equal(report.act1.outcome.tainted, true);
  assert.ok(report.act1.outcome.messages.length > 0);
  assert.equal(report.act1.sawOrderNotFoundError, true);
  assert.ok(report.act1.streamedText.length > 0);
  assert.equal(report.act1.streamTextMethod, report.act1.outcome.output);
  assert.ok(streamedChunks.join("").includes(report.act1.streamedText));

  // Act 2: continueFrom preserves taint; selective perCall approves ORD-1001 and denies ORD-1002
  assert.equal(report.act2.suspendedRunId, "run-02-refund");
  assert.deepEqual(report.act2.requestedTools, ["issue_refund", "issue_refund"]);
  assert.equal(report.act2.resumed.status, "completed");
  assert.equal(report.ord1001Refunded, true);
  assert.equal(report.ord1002Refunded, false);
  assert.equal(report.refunds.length, 1);
  assert.equal(report.refunds[0].orderId, "ORD-1001");
  assert.equal(report.refunds[0].amountUsd, 29);
  assert.ok(report.refunds[0].idempotencyKey && report.refunds[0].idempotencyKey.length > 0);

  // Act 3: heartbeat noise filtered at 0 LLM calls; webhook triggers approval + outbox alert, denied cleanly
  assert.equal(report.act3.heartbeatOutcome, undefined);
  assert.equal(report.act3.heartbeatLlmCallsDelta, 0);
  assert.ok(report.act3.outboxDeliveredCount >= 1);
  assert.ok(report.act3.outboxSubjects.some((s) => s.includes(report.act3.webhookSuspensionId)));
  assert.equal(report.act3.resumedStatus, "completed");
  assert.equal(report.ord1002Refunded, false);

  // Act 4: paginated archives across all 3 runs with complete, verified event chains
  assert.ok(report.act4.pages.length >= 2);
  assert.deepEqual(
    report.act4.runIds,
    ["run-01-triage", "run-02-refund", report.act3.webhookSuspendedRunId].sort(),
  );
  assert.equal(report.act4.archives.length, 3);
  for (const arc of report.act4.archives) {
    assert.equal(arc.complete, true);
    assert.ok(arc.digest.length > 0);
    assert.equal(arc.events[arc.events.length - 1].kind, "terminal");
  }
  const byRunId = new Map(report.act4.archives.map((a) => [a.run_id, a]));
  assert.ok(byRunId.get("run-02-refund").events.some((e) => e.kind === "approval"));
  assert.ok(byRunId.get(report.act3.webhookSuspendedRunId).events.some((e) => e.kind === "approval"));
});

test("StandardToolSchema rejects invalid arguments with invalid_tool_arguments", async () => {
  let called = false;
  const refundCheck = tool({
    name: "refund_check",
    description: "Check a refund amount.",
    parameters: objectSchema({
      order_id: strField("Order ID"),
      amount_usd: numField("Amount in USD", { gt: 0 }),
    }),
    execute: () => {
      called = true;
      return "ok";
    },
  });

  const provider = new ReplayProvider([
    {
      content: "",
      tool_calls: [{ id: "c1", name: "refund_check", arguments: { order_id: "ORD-1", amount_usd: -5 } }],
    },
    { content: "done" },
  ]);
  const agent = defineAgent({ id: "schema-check", model: provider, tools: [refundCheck] });
  const outcome = await runAgent(agent, "check");
  assert.equal(outcome.status, "completed");
  assert.equal(called, false);
  const toolTurn = provider.recordedRequests[1].turns.find((t) => t.role === "tool");
  assert.ok(toolTurn && toolTurn.role === "tool" && toolTurn.is_error);
  assert.equal(JSON.parse(toolTurn.content).code, "invalid_tool_arguments");
});

test("root DeepStrikeError exposes machine-readable codes for archive and approval misuse", async () => {
  const archivedAgent = defineAgent({
    id: "needs-store",
    model: new ReplayProvider([{ content: "ok" }]),
    archive: true,
  });
  await assert.rejects(
    () => runAgent(archivedAgent, "hi"),
    (err) => err instanceof DeepStrikeError && err.code === "decision_store_required",
  );

  assert.throws(
    () =>
      approvalResolution(
        { kind: "external_tool", call_id: "c1", tool_name: "t", external_job_id: "j1", summary: "s" },
        { approved: true, responder: "supervisor@desk" },
      ),
    (err) => err instanceof DeepStrikeError && err.code === "not_an_approval",
  );
});
