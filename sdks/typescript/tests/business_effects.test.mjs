import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
  ToolError,
} from "../dist/index.js";
import { listUnresolvedToolEffects, reconcileToolEffect } from "../dist/advanced.js";

const f = JSON.parse(readFileSync(new URL("../../../fixtures/business_effects.json", import.meta.url)));
const businessKey = args => "refund:" + args.order;

async function refund(store, runId, sent, overrides = {}) {
  const args = overrides.args ?? f.arguments;
  const provider = new ReplayProvider([
    { content: "", tool_calls: [{ name: "refund", id: runId + "-call", arguments: args }] },
    { content: "done", tool_calls: [] },
  ]);
  const def = tool({
    name: "refund", description: "Refund", sideEffect: "write_irreversible",
    businessKey: overrides.key === null ? undefined : overrides.key ?? businessKey,
    execute: (_, ctx) => {
      sent.push(ctx.idempotencyKey);
      if (overrides.lost) throw new ToolError("lost", { code: "effect_outcome_unknown" });
      return f.receipt.content;
    },
  });
  await runAgent({ model: provider, tools: [def] }, "refund", {
    tenantId: overrides.tenant ?? f.tenant_id, runId, store,
  });
  const result = provider.recordedRequests[1].turns.find(m => m.role === "tool");
  assert.equal(result.call_id, runId + "-call");
  return result.content;
}

test("a business ID shares one intent across runs and reconciles only its original journal", async () => {
  const store = SqliteAgentStore.openInMemory(), sent = [];
  assert.match(await refund(store, "a", sent, { lost: true }), /EFFECT_OUTCOME_UNKNOWN/);
  assert.match(await refund(store, "b", sent), /EFFECT_OUTCOME_UNKNOWN/);
  const pending = await listUnresolvedToolEffects(store, { tenantId: f.tenant_id });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].run_id, "a");
  await reconcileToolEffect(store, pending[0], q => {
    assert.equal(q.idempotency_key, sent[0]);
    return f.receipt;
  });
  for (const run of ["a", "b", "c"]) assert.equal(await refund(store, run, sent), f.receipt.content);
  await assert.rejects(refund(store, "d", sent, { args: f.conflict }), /business_key_conflict/);
  await assert.rejects(refund(store, "b", sent, { key: null }), /business_key_conflict/);
  await assert.rejects(refund(store, "c", sent, { key: () => "other" }), /business_key_conflict/);
  await assert.rejects(refund(store, "d", sent, { key: () => " " }), /invalid_business_key/);
  await assert.rejects(refund(undefined, "d", sent), /business_effect_store_required/);
  assert.deepEqual(sent, [f.receipt.idempotency_key]);
  await refund(store, "a", sent, { tenant: "beta" });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
});

test("concurrent runs never receive duplicate business execution rights", async () => {
  const store = SqliteAgentStore.openInMemory(), sent = [];
  await Promise.all(["one", "two", "three"].map(id => refund(store, id, sent)));
  assert.deepEqual(sent, [f.receipt.idempotency_key]);
  assert.equal(await refund(store, "four", sent), f.receipt.content);
  assert.equal(sent.length, 1);
});

test("a failed original replays its failure for the same business key", async () => {
  const store = SqliteAgentStore.openInMemory();
  let calls = 0;
  const failing = async (runId) => {
    const provider = new ReplayProvider([
      { content: "", tool_calls: [{ name: "refund", id: runId + "-call", arguments: f.arguments }] },
      { content: "done", tool_calls: [] },
    ]);
    const def = tool({
      name: "refund", description: "Refund", sideEffect: "write_irreversible", businessKey,
      execute: () => { calls++; throw new ToolError("card declined", { code: "card_declined" }); },
    });
    await runAgent({ model: provider, tools: [def] }, "refund", { tenantId: f.tenant_id, runId, store });
    return provider.recordedRequests[1].turns.find(m => m.role === "tool");
  };
  const first = await failing("a");
  const second = await failing("b");
  assert.equal(calls, 1);
  assert.equal(first.is_error, true);
  assert.equal(second.is_error, true);
  assert.equal(second.content, first.content);
  assert.match(first.content, /card_declined/);
});

test("a business key requires an irreversible tool", () => {
  for (const sideEffect of ["read_only", "write_reversible"]) {
    assert.throws(
      () => tool({ name: "refund", description: "Refund", sideEffect, businessKey, execute: () => "ok" }),
      /business_key_requires_write_irreversible: refund/,
    );
  }
  const undeclared = tool({ name: "refund", description: "Refund", businessKey, execute: () => "ok" });
  assert.equal(undeclared.sideEffect, "write_irreversible");
});
