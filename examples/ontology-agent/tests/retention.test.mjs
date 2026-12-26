import assert from "node:assert/strict";
import test from "node:test";
import { observed } from "../dist/ontology.js";
import { recall, retain } from "../dist/retention.js";

const pair = (id, name, body, args = {}, meta = {}) => [
  { role: "assistant", tool_calls: [{ id, name, arguments: args }] },
  { role: "tool", call_id: id, tool_name: name, content: JSON.stringify(body), ...meta },
];
const results = req => req.turns.filter(m => m.role === "tool");

test("latest replaces only successful reads of the same resource and preserves the SDK request", async () => {
  const req = { turns: [
    ...pair("a", "read_order", { paid: 10 }, { order: "1" }),
    ...pair("b", "read_order", { paid: 20 }, { order: "2" }),
    ...pair("c", "read_order", { error: true }, { order: "1" }, { is_error: true }),
    ...pair("d", "refund", { receipt: "1" }),
    ...pair("e", "read_order", { paid: 12 }, { order: "2" }),
    ...pair("f", "read_definition", ["old"], { ids: ["returns", "model"] }),
    ...pair("g", "read_definition", ["new"], { ids: ["model", "returns"] }),
    ...pair("h", "read_order", {}, { order: "1" }, { attachments: ["receipt"] }),
  ] };
  const copy = structuredClone(req);
  const adapter = retain("latest", { complete: results }, () => {});
  const expected = results(copy).map(m => ["b", "f"].includes(m.call_id) ? { ...m, content: '{"superseded":true}' } : m);
  assert.deepEqual(await adapter.model.complete(req), expected);
  assert.deepEqual(req, copy);
  assert.deepEqual(adapter.tools, []);
});

test("latest keeps the same-version rule across a rev change and drops obsolete case documents", async () => {
  const versions = { profit: 1, returns: 1, model: 1 };
  const profitDefinition = { version: 1, from: 1, formula: "v1" };
  const history = [
    ...pair("a", "read_dashboard", { day: 5, rev: "old", versions, profitDefinition }),
    ...pair("b", "read_definition", ["case"], { ids: ["returns", "model"] }),
  ];
  const adapter = retain("latest", { complete: results }, () => {});
  for (const changed of [false, true]) {
    const next = { day: 5, rev: "new", versions: changed ? { ...versions, profit: 2, returns: 2 } : versions };
    const turns = [...history, ...pair("c", "read_dashboard", next)];
    const reads = await adapter.model.complete({ turns });
    const stub = JSON.parse(reads[0].content);
    assert.equal(stub.rev, undefined);
    assert.deepEqual(stub.profitDefinition, changed ? undefined : profitDefinition);
    assert.deepEqual(JSON.parse(reads[1].content), changed ? { superseded: true } : ["case"]);
    const info = observed(reads.reverse(), false);
    assert.deepEqual(info.dashboard, next);
    assert.deepEqual(info.rule, changed ? undefined : profitDefinition);
    assert.deepEqual(info.found, changed ? [] : ["case"]);
  }
});

test("on-demand restores only the requested read, through a visible tool reply at its original position", async () => {
  const views = [];
  const req = { turn: 3, turns: [
    ...pair("a", "read_dashboard", { rev: "old" }),
    ...pair("b", "read_dashboard", { rev: "new" }),
  ] };
  const provider = { complete: r => results(r).map(m => JSON.parse(m.content).rev) };
  const adapter = retain("on-demand", provider, view => views.push(view));
  const [tool] = adapter.tools;
  assert.equal(tool.sideEffect, "read_only");
  const answer = await adapter.model.complete(req);
  const [call] = answer.tool_calls;
  assert.equal(call.name, recall);
  assert.deepEqual(call.arguments, { call_id: "a" });
  assert.deepEqual(results(views[0]).map(m => JSON.parse(m.content)), [{ archived: true }, { rev: "new" }]);
  await assert.rejects(tool.execute({ call_id: "b" }, {}), /unknown_observation/);
  const other = retain("on-demand", provider, () => {});
  await assert.rejects(other.tools[0].execute(call.arguments, {}), /unknown_observation/);
  const content = await tool.execute(call.arguments, {});
  await assert.rejects(tool.execute(call.arguments, {}), /unknown_observation/);
  const reply = { role: "tool", tool_name: recall, call_id: call.id, content };
  const turns = [...req.turns, { role: "assistant", ...answer }, reply];
  assert.deepEqual(await adapter.model.complete({ turn: 4, turns }), ["old", "new"]);
  assert.deepEqual(results(views[1]).at(-1), reply);
  assert.deepEqual(adapter.recalls, ["read_dashboard"]);
  await assert.rejects(adapter.model.complete({ turn: 4, turns: [...turns.slice(0, -1), { ...reply, content: "{}" }] }),
    /recall_mismatch/);
});
