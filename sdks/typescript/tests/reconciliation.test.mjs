import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
  ToolError,
} from "../dist/index.js";
import {
  hostPlanSubagent,
  listUnresolvedToolEffects,
  reconcileToolEffect,
} from "../dist/advanced.js";

const f = JSON.parse(readFileSync(new URL("../../../fixtures/reconciliation_cases.json", import.meta.url)));
const { intent, receipt } = f;
const { tenant_id, run_id, call_id, tool_name, args_sha256, side_effect } = intent;
const begin = { tenant_id, run_id, call_id, tool_name, args_sha256, side_effect, lease: null, now_ms: 100 };

async function run(store, sent, args = f.arguments) {
  const model = new ReplayProvider([
    { content: "", tool_calls: [{ id: call_id, name: tool_name, arguments: args }] },
    { content: "done", tool_calls: [] },
  ]);
  const publish = tool({
    name: tool_name, description: "Publish", sideEffect: side_effect,
    execute: (_, ctx) => {
      sent.push(ctx.idempotencyKey);
      throw new ToolError("lost response", { code: "effect_outcome_unknown" });
    },
  });
  await runAgent({ model, tools: [publish] }, "publish", { store, tenantId: tenant_id, runId: run_id, nowMs: 100 });
  return model.recordedRequests[1].turns.find(turn => turn.role === "tool");
}

test("unknown external outcomes need a receipt for the original intent and retry only replays the result", async () => {
  const store = SqliteAgentStore.openInMemory();
  const sent = [];
  assert.match((await run(store, sent)).content, /EFFECT_OUTCOME_UNKNOWN/);
  assert.deepEqual(sent, [receipt.idempotency_key]);
  const pending = () => listUnresolvedToolEffects(store, { tenantId: tenant_id, runId: run_id });
  assert.deepEqual(await pending(), [intent]);
  await assert.rejects(reconcileToolEffect(store, intent, () => { throw new Error("lookup unavailable"); }), /unavailable/);
  assert.equal(await reconcileToolEffect(store, intent, query => {
    assert.equal(query.idempotency_key, sent[0]);
    return { outcome: "pending" };
  }), null);
  for (const c of f.invalid) {
    await assert.rejects(reconcileToolEffect(store, { ...intent, ...c.intent }, () => ({ ...receipt, ...c.receipt })),
      new RegExp(c.error));
  }
  assert.deepEqual(await pending(), [intent]);
  const finish = () => reconcileToolEffect(store, intent, async () => receipt, 200);
  assert.deepEqual(await Promise.all([finish(), finish()]), ["committed", "committed"]);
  assert.equal(await reconcileToolEffect(store, intent, () => receipt, 300), "committed");
  assert.deepEqual(await pending(), []);
  for (const patch of [{ outcome: "failed" }, { receipt_id: "other" }, { content: "other" }]) {
    await assert.rejects(reconcileToolEffect(store, intent, () => ({ ...receipt, ...patch })), /conflicting external receipt/);
  }
  const [row] = await store.listToolEffects({ tenant_id });
  assert.equal(row.updated_at_ms, 200);
  assert.equal(row.result_envelope_json.ds_reconciliation.receipt_id, receipt.receipt_id);
  const replay = await run(store, sent);
  assert.equal(replay.content, receipt.content);
  assert.ok(!JSON.stringify(replay).includes(receipt.receipt_id));
  await assert.rejects(run(store, sent, { ...f.arguments, qty: 2 }), /identity mismatch/);
  assert.deepEqual(sent, [receipt.idempotency_key]);
});

test("a verified negative receipt persists a replayable failure and retains the first outcome", async () => {
  const store = SqliteAgentStore.openInMemory();
  await store.beginToolEffect(begin);
  const failed = { ...receipt, content: "declined", outcome: "failed" };
  assert.equal(await reconcileToolEffect(store, intent, () => failed), "failed");
  await assert.rejects(reconcileToolEffect(store, intent, () => receipt), /conflicting external receipt/);
  const recorded = await store.beginToolEffect(begin);
  assert.equal(recorded.status, "already_committed");
  assert.equal(recorded.result_envelope_json.is_error, true);
  assert.equal(recorded.result_envelope_json.content, "declined");
});

test("competing receipt writers cannot silently replace an opposite outcome", async () => {
  const store = SqliteAgentStore.openInMemory();
  await store.beginToolEffect(begin);
  const results = await Promise.allSettled(["committed", "failed"].map(outcome =>
    reconcileToolEffect(store, intent, () => ({ ...receipt, outcome }))));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(String(results.find(r => r.status === "rejected").reason), /conflicting external receipt/);
  const [row] = await store.listToolEffects({ tenant_id });
  assert.equal(row.status, results.find(r => r.status === "fulfilled").value);
});

test("legacy TypeScript root hashes still replay for the same argument body after migration", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ds-effect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "legacy.sqlite");
  const before = SqliteAgentStore.open(path);
  assert.notEqual(hostPlanSubagent({ op: "tool_digest", arguments: f.arguments }).digest, f.legacy.typescript);
  await before.beginToolEffect({ ...begin, args_sha256: f.legacy.typescript });
  // Recreate the previous schema. pg_swap supplies a private schema per test.
  const dropVersion = "ALTER TABLE tool_effect_journal DROP COLUMN args_version";
  if (before.pool) {
    await before.pool.query(dropVersion);
  } else {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    try { db.exec(dropVersion); } finally { db.close(); }
  }
  const store = SqliteAgentStore.open(path);
  const [old] = await listUnresolvedToolEffects(store, { tenantId: tenant_id });
  const replay = { ...begin, legacy_args_sha256: old.args_sha256 };
  assert.equal((await store.beginToolEffect(replay)).status, "in_flight_unknown");
  await assert.rejects(store.beginToolEffect({ ...replay, owner_id: "child" }), /identity mismatch/);
  await assert.rejects(store.beginToolEffect({ ...replay, tool_name: "other" }), /identity mismatch/);
  await reconcileToolEffect(store, old, () => receipt);
  const sent = [];
  assert.equal((await run(store, sent)).content, receipt.content);
  assert.deepEqual(sent, []);
});

test("a legacy alias never matches a new journal entry", async () => {
  const store = SqliteAgentStore.openInMemory();
  await store.beginToolEffect(begin);
  const other = { ...begin, args_sha256: f.legacy.typescript, legacy_args_sha256: args_sha256 };
  await assert.rejects(store.beginToolEffect(other), /identity mismatch/);
  await reconcileToolEffect(store, intent, () => receipt);
  await assert.rejects(store.beginToolEffect(other), /identity mismatch/);
});

test("a delayed dispatch result cannot replace a verified external failure", async () => {
  const store = SqliteAgentStore.openInMemory();
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const model = new ReplayProvider([{ content: "", tool_calls: [
    { id: call_id, name: tool_name, arguments: f.arguments },
  ] }]);
  const publish = tool({
    name: tool_name, description: "Publish", sideEffect: side_effect,
    execute: async () => { started.resolve(); await gate.promise; return "late success"; },
  });
  const worker = runAgent({ model, tools: [publish] }, "publish", { store, tenantId: tenant_id, runId: run_id, nowMs: 100 });
  await Promise.race([started.promise, worker]);
  try {
    await reconcileToolEffect(store, intent, () => ({ ...receipt, outcome: "failed", content: "declined" }), 200);
  } finally {
    gate.resolve();
  }
  await assert.rejects(worker, /already in terminal state/);
  const result = await store.beginToolEffect(begin);
  assert.equal(result.status, "already_committed");
  assert.equal(result.result_envelope_json.content, "declined");
  assert.equal(result.result_envelope_json.is_error, true);
});

test("a failure during cancellation keeps the intent open", async () => {
  const store = SqliteAgentStore.openInMemory();
  const cancel = new AbortController();
  const ended = Promise.withResolvers();
  const publish = tool({
    name: tool_name, description: "Publish", sideEffect: side_effect,
    execute: async () => {
      cancel.abort("user");
      throw new Error("interrupted");
    },
  });
  const model = new ReplayProvider([{ content: "", tool_calls: [{ id: call_id, name: tool_name, arguments: f.arguments }] }]);
  const out = await runAgent({ model, tools: [publish] }, "publish", {
    store, tenantId: tenant_id, runId: run_id, nowMs: 100, signal: cancel.signal,
    onEvent: (e) => { if (e.type === "tool_end") ended.resolve(e); },
  });
  assert.equal(out.status, "cancelled");
  assert.equal((await ended.promise).effectOutcome, "in_flight_unknown");
  assert.equal((await listUnresolvedToolEffects(store, { tenantId: tenant_id, runId: run_id })).length, 1);
});
