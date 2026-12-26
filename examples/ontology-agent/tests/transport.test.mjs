import assert from "node:assert/strict";
import test from "node:test";
import { contextBytes } from "../dist/retention.js";
import { channel, transports } from "../dist/transport.js";

const runChannel = (t, method) => {
  const link = channel("baseline", method);
  t.after(() => link[Symbol.asyncDispose]());
  const model = link.provider(() => assert.fail("no forecast expected"));
  return { link, complete: req => model.complete(req) };
};
const request = {
  turn: 1, system_stable: "规则".repeat(60), system_knowledge: "口径 v1", state_turn: "状态".repeat(50),
  turns: [{ role: "user", content: "请检查实际支付流水。" }], tools: [{ name: "read_dashboard" }],
  allow_tools: true, estimated_tokens: 20, kernel_text_tokens: 12,
  fingerprint: { system_stable_hash: "a", system_knowledge_hash: "b", turn_unit_hashes: [] },
};

test("prefix stops at a change, delta reuses independent state and both preserve the exact request", async t => {
  const inputs = [request, { ...request, turn: 2, system_knowledge: "口径 v2" },
    { ...request, turn: 3, turns: [...request.turns, { role: "assistant", content: "🧾" }] },
    { ...request, turn: 4, turns: [], state_turn: "", tools: [] },
    { ...request, turn: 5, turns: [], system_stable: "", state_turn: "新状态", allow_tools: false }];
  const bytes = inputs.reduce((sum, r) => sum + contextBytes(r), 0);
  const counts = [];
  for (const method of transports) {
    const { link, complete } = runChannel(t, method);
    for (const r of inputs) assert.equal((await complete(r)).tool_calls[0].name, "read_dashboard");
    const s = link.stats;
    assert.equal(s.visibleBytes, bytes);
    assert.equal(s.verified, inputs.length);
    assert.equal(s.requestBytes, s.wireBytes + inputs.reduce((sum, r) => {
      const { system_stable, system_knowledge, turns, state_turn, ...meta } = r;
      return sum + Buffer.byteLength(JSON.stringify(meta)) + 3;
    }, 0));
    counts.push(s);
  }
  const [full, prefix, delta] = counts;
  assert.equal(full.wireBytes, bytes);
  assert.ok(full.wireBytes > prefix.wireBytes && prefix.wireBytes > delta.wireBytes);
  assert.equal(prefix.stateHits, 0);
  assert.equal(delta.stateHits, 2);
  assert.equal(full.transcript, prefix.transcript);
  assert.equal(full.transcript, delta.transcript);
});

for (const method of ["prefix", "delta"]) test(`${method} eviction charges both sends and delivers only one answer`, async t => {
  const { link, complete } = runChannel(t, method);
  await complete(request);
  link.evict();
  const second = { ...request, turn: 2, turns: [], state_turn: "变更后" };
  const result = await complete(second);
  assert.equal(result.tool_calls[0].id, "t2-0");
  const s = link.stats;
  assert.deepEqual([s.verified, s.fullFrames, s.patches, s.misses], [2, 2, 1, 1]);
  assert.equal(s.visibleBytes, contextBytes(request) + contextBytes(second));
  assert.ok(s.wireBytes > s.visibleBytes);
});
