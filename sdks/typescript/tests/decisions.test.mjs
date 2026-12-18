import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { defineAgent, ReplayProvider, runAgent, tool } from "../dist/index.js";
import { decisionId, pendingDecisions } from "../dist/decisions.js";

test("a person who is present gets the suspension a run just returned, with no store or clock", async () => {
  const agent = defineAgent({
    model: new ReplayProvider([{ content: "", tool_calls: [{ id: "c1", name: "deploy", arguments: { env: "prod" } }] }]),
    tools: [tool({ name: "deploy", description: "Deploy", sideEffect: "write_irreversible", execute: async () => "ok" })],
    governance: { default_action: "allow", rules: [{ tool_pattern: "deploy", action: "defer" }] },
  });
  const run = await runAgent(agent, "Deploy");
  assert.equal(run.status, "suspended");
  const items = pendingDecisions({ mandate: run.runId,
    suspensions: [{ suspension_id: run.suspensionId, run_id: run.runId, kind: run.suspensionKind }] });
  assert.deepEqual(items.map(d => [d.id, d.kind, d.level, d.version]), [
    [decisionId(run.runId, 0, "approve_calls", run.suspensionId), "approve_calls", "interrupt", 0],
  ]);
  assert.deepEqual(items[0].detail.calls.map(c => [c.callId, c.tool]), [["c1", "deploy"]]);
});

test("the default entry point does not load the decision queue", () => {
  const index = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(index, /decisions/);
});

test("goal states map to owner decisions bound to the goal version", () => {
  const at = status => pendingDecisions({ mandate: "g", goal: { version: 3, status } });
  assert.deepEqual(at("awaiting_approval").map(d => [d.kind, d.id]), [["sign_off", JSON.stringify(["g", 3, "sign_off", "goal"])]]);
  assert.deepEqual(at("blocked").map(d => d.kind), ["unblock"]);
  assert.deepEqual(at("budget_exhausted").map(d => d.kind), ["budget"]);
  for (const status of ["waiting", "accepted", "cancelled", "expired"]) assert.deepEqual(at(status), []);
  assert.throws(() => pendingDecisions({ mandate: "g", goal: { version: 0, status: "blocked" } }), /invalid_version/);
});

test("machine waits are not decisions; unresolved effects need a settle window", () => {
  const machine = { suspension_id: "s1", kind: { kind: "external_tool", call_id: "c", tool_name: "t", external_job_id: "j", summary: "" } };
  assert.deepEqual(pendingDecisions({ mandate: "m", suspensions: [machine] }), []);
  const effect = { run_id: "r", call_id: "c", tool_name: "pay", status: "intent", updated_at_ms: 1_000 };
  assert.throws(() => pendingDecisions({ mandate: "m", effects: [effect] }), /invalid_settle/);
  assert.deepEqual(pendingDecisions({ mandate: "m", effects: [effect], now: 1_500, settleMs: 1_000 }), []);
  const [unknown] = pendingDecisions({ mandate: "m", effects: [effect, { ...effect, call_id: "d", status: "committed" }],
    now: 2_000, settleMs: 1_000 });
  assert.equal(unknown.id, decisionId("m", 0, "reconcile_effect", JSON.stringify(["r", "c"])));
  assert.deepEqual(unknown.detail, { runId: "r", callId: "c", tool: "pay", since: 1_000 });
});

test("interrupts come first, in a fixed order, and levels can be tightened per mandate", () => {
  const input = {
    mandate: "m", goal: { version: 1, status: "awaiting_approval" }, now: 10, settleMs: 0,
    effects: [{ run_id: "r", call_id: "c", tool_name: "t", status: "intent", updated_at_ms: 0 }],
    suspensions: [{ suspension_id: "s", kind: { kind: "approval", requests: [] } }],
  };
  assert.deepEqual(pendingDecisions(input).map(d => d.kind), ["approve_calls", "reconcile_effect", "sign_off"]);
  const tightened = pendingDecisions({ ...input, levels: { sign_off: "interrupt", approve_calls: "digest" } });
  assert.deepEqual(tightened.map(d => [d.kind, d.level]),
    [["reconcile_effect", "interrupt"], ["sign_off", "interrupt"], ["approve_calls", "digest"]]);
});

test("an expired approval disappears from the decision queue at the deadline and remains closed after polling", () => {
  const at = (now, expires_at_ms) => pendingDecisions({
    now, mandate: "test", suspensions: [{ suspension_id: "s", expires_at_ms, kind: { kind: "approval", requests: [] } }],
  });
  assert.equal(at(9, 10).length, 1);
  assert.deepEqual(at(10, 10), []);
  assert.deepEqual(at(undefined, 0), []);
  assert.equal(at(10, null).length, 1);
});
