import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { runAgent, tool } from "@deepstrike/sdk";
import { channel, schemaModes } from "../dist/transport.js";

const catalog = values => ({ name: "buy_ad", description: "购买广告", parameters: {
  type: "object", properties: { usd: { type: "integer", enum: values }, rev: { type: "string" } },
  required: ["usd", "rev"],
} });
const snapshot = { day: 1, days: 1, remaining: 1, allowed: [{ usd: 1 }], rev: "a",
  totals: { revenue: 5, fees: 0, refunds: 0, ads: 1, profit: 4 } };
const dashboard = tool({ name: "read_dashboard", description: "读取看板", sideEffect: "read_only", execute: () => snapshot });
const open = (t, schema, stress, resend) => {
  const link = channel("baseline", "delta", schema, stress, resend);
  t.after(() => link[Symbol.asyncDispose]());
  return { link, model: link.provider(() => assert.fail("no forecast expected")) };
};

test("real SDK reissues changed parameters and enforces denial with cached or repaired schemas", async t => {
  const results = [];
  for (const [schema, resend] of [...schemaModes.map(s => [s, "packet"]), ["reference", "schema"]]) {
    const { link, model } = open(t, schema, undefined, resend);
    let writes = 0;
    async function issue(values, action, hide = false) {
      const requests = [];
      const buy = tool({ ...catalog(values), sideEffect: "write_irreversible",
        execute() { writes++; return { ok: true }; } });
      const out = await runAgent({ model, maxTurns: 5, tools: [dashboard, buy], governance: {
        default_action: "allow", hide_denied_tools: hide, rules: [{ tool_pattern: "buy_ad", action }],
      } }, "probe", { onPreparedRequest: r => requests.push(r) });
      assert.equal(out.status, "completed");
      return requests;
    }
    const first = await issue([1, 3], "allow");
    const next = await issue([1, 5], "allow");
    const ad = rows => rows[0].tools.find(x => x.name === "buy_ad");
    assert.deepEqual(ad(first).parameters.properties.usd.enum, [1, 3]);
    assert.deepEqual(ad(next).parameters.properties.usd.enum, [1, 5]);
    assert.equal(writes, 2);
    if (schema === "reference") assert.equal(link.stats.schemaFull, 2);
    if (resend === "schema") link.evictTools();
    const denied = await issue([1, 5], "deny");
    assert.deepEqual(ad(denied), ad(next));
    assert.match(denied.at(-1).turns.at(-1).content, /denied by governance/);
    assert.equal(link.stats.supplements, resend === "schema" ? 1 : 0);
    if (schema === "reference") assert.equal(link.stats.schemaFull - link.stats.supplements, 2);
    const hidden = await issue([1, 5], "deny", true);
    assert.equal(ad(hidden), undefined);
    assert.deepEqual(hidden.map(r => r.turns.at(-1)?.tool_name), [undefined, "read_dashboard"]);
    assert.equal(writes, 2);
    assert.equal(link.stats.schemaFull - link.stats.supplements, schema === "reference" ? 3 : 11);
    assert.equal(link.stats.verified, 11);
    results.push(link.stats.transcript);
  }
  assert.equal(new Set(results).size, 1);
});

// Exercise the receiver directly so the sender cannot mask a rejection.
function receiver(t, resend = "packet") {
  const w = new Worker(new URL("../dist/transport.js", import.meta.url),
    { workerData: { ontologyTransport: true, mode: "baseline", resend }, env: {} });
  t.after(() => w.terminate());
  const send = async body => {
    const response = once(w, "message");
    w.postMessage(new TextEncoder().encode(JSON.stringify(body)));
    const [reply] = await response;
    return reply.nack ? JSON.parse(new TextDecoder().decode(reply.nack)) : reply;
  };
  const turns = [{ role: "tool", tool_name: "read_dashboard", content: JSON.stringify(snapshot) }];
  const request = (tools, allow_tools = true) => send([["s", "", turns, ""], { turn: 2, tools, allow_tools }]);
  return { request, send };
}

test("a reference cannot load another session's schema or revive a withdrawn list", async t => {
  const a = receiver(t).request, b = receiver(t).request, tools = [catalog([1, 3])];
  const ref = { ref: createHash("sha256").update(JSON.stringify(tools)).digest("base64url") };
  assert.equal((await a(tools)).miss, false);
  assert.equal((await b(ref)).miss, "schema");
  await b([catalog([1, 5])]);
  assert.equal((await b(ref)).miss, "schema");
  assert.equal((await a(ref)).answer.tool_calls[0].name, "buy_ad");
  assert.equal((await a([], false)).answer.tool_calls, undefined);
  assert.equal((await a(ref)).miss, "schema");
  assert.equal((await b(tools)).miss, false);
  assert.equal((await b(ref)).miss, false);
});

test("a supplement is bound to one pending request, its exact list and its worker", async t => {
  const a = receiver(t, "schema"), b = receiver(t, "schema");
  const tools = [catalog([1, 3])];
  const ref = { ref: createHash("sha256").update(JSON.stringify(tools)).digest("base64url") };
  const first = await a.request(ref), second = await b.request(ref);
  assert.equal(first.miss, "schema");
  assert.notEqual(first.ticket, second.ticket);
  assert.equal((await b.send({ ticket: first.ticket, tools })).miss, "invalid");
  assert.equal((await a.send({ ticket: first.ticket, tools: [catalog([1, 5])] })).miss, "invalid");
  assert.equal((await a.send({ ticket: first.ticket, tools })).miss, "invalid");
  const stale = await a.request(ref);
  assert.equal((await a.request([], false)).answer.tool_calls, undefined);
  assert.equal((await a.send({ ticket: stale.ticket, tools })).miss, "invalid");
  const { ticket } = await a.request(ref);
  const done = await a.send({ ticket, tools });
  assert.equal(done.answer.tool_calls[0].name, "buy_ad");
  assert.equal(done.wireBytes, 0);
  assert.equal(done.requestBytes, done.wireSchemaBytes + 44);
  assert.equal((await a.send({ ticket, tools })).miss, "invalid");
  assert.equal((await a.request(ref)).miss, false);
});

test("schema repair keeps the original delta, and a lost context still requires a complete request", async t => {
  const tools = [catalog([1, 3])];
  const req = { system_stable: "经营".repeat(80), system_knowledge: "", turns: [], state_turn: "第一天", tools, allow_tools: true };
  async function exercise(resend, evict) {
    const { link, model } = open(t, "reference", undefined, resend);
    await model.complete({ ...req, turn: 1 });
    if (evict) link[evict]();
    await model.complete({ ...req, turn: 2, state_turn: "新状态" });
    return link.stats;
  }
  const hit = await exercise("schema"), packet = await exercise("packet", "evictTools");
  const repair = await exercise("schema", "evictTools"), cold = await exercise("schema", "evict");
  for (const s of [packet, repair, cold]) {
    assert.equal(s.transcript, hit.transcript);
    assert.equal(s.verified, 2);
    assert.equal(s.resends, 1);
    assert.equal(s.fullFrames + s.patches + s.supplements, 3);
  }
  assert.equal(repair.requestBytes, hit.requestBytes + Buffer.byteLength(JSON.stringify(tools)) + 44);
  assert.ok(packet.requestBytes > repair.requestBytes);
  assert.equal(repair.wireBytes, hit.wireBytes);
  assert.deepEqual([packet.nackBytes, repair.nackBytes], [17, 51]);
  assert.deepEqual([cold.misses, cold.supplements, cold.fullFrames], [1, 0, 2]);
});

test("schema eviction charges a failed reference and full resend before one model answer", async t => {
  const { link, model } = open(t, "reference");
  const tools = [catalog([1, 3])];
  const req = { system_stable: "经营".repeat(80), system_knowledge: "", turns: [], state_turn: "第一天", tools, allow_tools: true };
  await model.complete({ ...req, turn: 1 });
  link.evictTools();
  const answer = await model.complete({ ...req, turn: 2 });
  const s = link.stats;
  assert.equal(answer.tool_calls[0].id, "t2-0");
  assert.deepEqual([s.verified, s.schemaFull, s.schemaRefs, s.schemaMisses, s.misses], [2, 2, 1, 1, 0]);
  assert.equal(s.visibleSchemaBytes, 2 * Buffer.byteLength(JSON.stringify(tools)));
  assert.equal(s.wireSchemaBytes, s.visibleSchemaBytes + 53);
  assert.equal(s.fullFrames + s.patches, 3);
});

test("known schema changes skip the cache, unexpected losses resend the whole packet without another model call", async t => {
  const tools = [{ name: "read_order", description: "查询订单的实付及已退款金额", parameters: {} }];
  const req = { system_stable: "经营".repeat(80), system_knowledge: "", turns: [], state_turn: "第一天", tools, allow_tools: true };
  const original = structuredClone(req);
  async function exercise(schema, updatePct, missPct) {
    const { link, model } = open(t, schema, { seed: 1, updatePct, missPct });
    for (let turn = 1; turn <= 5; turn++) {
      const result = await model.complete({ ...req, turn, turns: [{ role: "user", content: "订单".repeat(turn) }] });
      assert.equal(result.tool_calls[0].id, "t" + turn + "-0");
    }
    const s = link.stats;
    assert.equal(s.verified, 5);
    assert.equal(s.fullFrames + s.patches - s.verified, s.resends);
    assert.deepEqual(req, original);
    return s;
  }
  const full = await exercise("full", 0, 0);
  const hit = await exercise("reference", 0, 0);
  const miss = await exercise("reference", 0, 100);
  const changed = await exercise("reference", 100, 100);
  const changedFull = await exercise("full", 100, 0);
  assert.deepEqual([changed.updates, changed.schemaRefs, changed.resends], [4, 0, 0]);
  assert.equal(changed.transcript, changedFull.transcript);
  assert.notEqual(full.transcript, changed.transcript);
  assert.equal(changed.requestBytes, full.requestBytes);
  assert.equal(miss.transcript, full.transcript);
  assert.equal(hit.transcript, full.transcript);
  assert.deepEqual([miss.schemaRefs, miss.schemaMisses, miss.resends], [4, 4, 4]);
  assert.equal(miss.resendBytes, full.requestBytes - full.packetSizes[0]);
  assert.equal(miss.requestBytes, hit.requestBytes + miss.resendBytes);
  assert.ok(hit.requestBytes < full.requestBytes && full.requestBytes < miss.requestBytes);
});
