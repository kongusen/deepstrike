// Reconstruct which requests lost their tools, then reconcile each worker's
// measured traffic against the archived full-list packet sizes.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { draw } from "../dist/transport.js";
import { modes } from "../dist/policy.js";

const [root, save] = process.argv.slice(2);
assert.ok(!save || save === "--save", "expected experiment directory and optional --save");
const report = name => new URL("../reports/" + name, import.meta.url);
const unpack = name => gunzipSync(readFileSync(report(name))).toString();
const parse = raw => raw.trim().split("\n").map(line => JSON.parse(line));
const raw = root ? Array.from({ length: 30 }, (_, i) =>
  readFileSync(join(root, String(i + 1), "samples.jsonl"), "utf8")).join("") : unpack("schema-resend.jsonl.gz");
const controls = parse(unpack("schema-boundary.jsonl.gz")).filter(r =>
  r.transfer.schema === "full" && r.updatePct === 0);
const business = ({ transfer, updatePct, missPct, ...rest }) => rest;
const sum = xs => xs.reduce((a, b) => a + b, 0);
const pct = (a, b) => (100 * a / b).toFixed(4);
const data = parse(raw);
const rates = [...new Set(data.map(r => r.missPct))].sort((a, b) => a - b);
const key = (mode, seed, rate, scope) => [mode, seed, rate, scope].join("/");
const samples = new Map(data.map(r => [key(r.mode, r.seed, r.missPct, r.transfer.resend), r]));
assert.equal(rates.length, 18);
assert.equal(controls.length, 120);
assert.equal(samples.size, data.length);
assert.equal(data.length, controls.length * rates.length * 2);

const totals = new Map(rates.map(p => [p, {}]));
const eligible = [];
for (const mode of modes) for (let seed = 1; seed <= 30; seed++) {
  const full = controls.find(r => r.mode === mode && r.seed === seed);
  const f = full.transfer;
  assert.equal(f.packetSizes.length, full.model);
  assert.equal(sum(f.packetSizes), f.requestBytes);
  const list = f.sdkSchemaBytes / full.model;
  const packets = f.packetSizes.slice(1).map((packet, i) => ({
    draw: draw(seed, mode, i + 1, "miss"), packet, schema: list + 44, saving: list - 53
  }));
  eligible.push(...packets);
  const potential = packets.length * (list - 53);
  const hitBytes = f.requestBytes - potential;
  for (const rate of rates) {
    const lost = packets.filter(p => p.draw < rate);
    const row = totals.get(rate);
    function add(name, n) { row[name] = (row[name] ?? 0) + n; }
    for (const scope of ["packet", "schema"]) {
      const id = key(mode, seed, rate, scope);
      const r = samples.get(id);
      assert.ok(r, id);
      const t = r.transfer;
      assert.deepEqual(business(r), business(full), id);
      assert.deepEqual([t.strategy, t.schema, t.updates, t.misses], ["delta", "reference", 0, 0]);
      assert.equal(t.transcript, f.transcript);
      assert.equal(t.verified, r.model);
      assert.equal(t.stateHits, f.stateHits);
      assert.equal(t.visibleBytes, r.sdkBytes);
      assert.equal(t.visibleSchemaBytes, f.sdkSchemaBytes);
      assert.equal(t.sdkSchemaBytes, f.sdkSchemaBytes);
      const extraTrips = t.patches + t.fullFrames + t.supplements - r.model;
      assert.deepEqual([t.schemaMisses, t.resends, extraTrips], [lost.length, lost.length, lost.length]);
      assert.equal(t.schemaRefs, packets.length);
      assert.equal(t.eligibleRequestBytes, f.requestBytes - f.packetSizes[0]);
      assert.equal(t.schemaFull, 1 + lost.length);
      assert.equal(t.supplements, scope === "schema" ? lost.length : 0);
      assert.equal(t.wireSchemaBytes, t.schemaFull * list + t.schemaRefs * 53);
      if (scope === "schema" || !lost.length) assert.equal(t.wireBytes, f.wireBytes);
      assert.equal(t.resendBytes, sum(lost.map(p => p[scope])));
      assert.equal(t.nackBytes, lost.length * (scope === "packet" ? 17 : 51));
      assert.equal(t.requestBytes, hitBytes + t.resendBytes);
      add(scope + "Up", t.requestBytes);
      add(scope + "ResendBytes", t.resendBytes);
      add(scope + "Context", t.wireBytes);
      add(scope + "Nack", t.nackBytes);
      add(scope + "WithNack", t.requestBytes + t.nackBytes);
      // Shared metrics appear once per pair after checking both arms above.
      if (scope === "schema") {
        for (const [name, n] of Object.entries({ fullUp: f.requestBytes, refs: t.schemaRefs, resends: t.resends,
          extraTrips, wireSchema: t.wireSchemaBytes, model: r.model, tools: r.tools, days: r.days, formulas: r.metric,
          cases: r.caseDays, rules: r.caseRules, relations: r.caseRelations, profit: r.profit, accepted: Number(r.accepted) }))
          add(name, n);
      }
    }
  }
}

const table = rates.map(missPct => {
  const r = totals.get(missPct);
  return { missPct, observedMissPct: pct(r.resends, r.refs), ...r,
    packetSavingPct: pct(r.fullUp - r.packetUp, r.fullUp), schemaSavingPct: pct(r.fullUp - r.schemaUp, r.fullUp),
    scopeSavingPct: pct(r.packetUp - r.schemaUp, r.packetUp),
    packetWithNackSavingPct: pct(r.fullUp - r.packetWithNack, r.fullUp),
    schemaWithNackSavingPct: pct(r.fullUp - r.schemaWithNack, r.fullUp) };
});
console.table(table.map(({ missPct, observedMissPct, resends, packetUp, schemaUp, scopeSavingPct }) =>
  ({ missPct, observedMissPct, resends, packetUp, schemaUp, scopeSavingPct })));
const differences = eligible.map(p => p.packet - p.schema);
console.log("每次只补列表少传的上行字节范围", Math.min(...differences), Math.max(...differences));

// Expected zero under uniform loss, then the observed adjacent requests that
// straddle zero under the nested seeded schedule. Include the two NACK formats.
eligible.sort((a, b) => a.draw - b.draw);
const edges = [];
for (const scope of ["packet", "schema"]) for (const includeNack of [false, true]) {
  const field = scope + (includeNack ? "WithNack" : "Up");
  const overhead = includeNack ? (scope === "packet" ? 17 : 51) : 0;
  const cost = p => p[scope] + overhead;
  const potential = sum(eligible.map(p => p.saving));
  const allLost = sum(eligible.map(cost));
  assert.equal(totals.get(100)[field] - totals.get(0)[field], allLost);
  let saved = potential, count = 0;
  while (saved > 0 && count < eligible.length) saved -= cost(eligible[count++]);
  const before = table.find(r => r.resends === count - 1);
  const after = table.find(r => r.resends === count);
  assert.ok(before && after && saved <= 0, "missing adjacent probes for " + field);
  assert.equal(before.fullUp - before[field], saved + cost(eligible[count - 1]));
  assert.equal(after.fullUp - after[field], saved);
  edges.push({ field, potential, allLost, expectedPct: pct(potential, allLost), count,
    observedPct: after.observedMissPct, beforePct: before.missPct, afterPct: after.missPct,
    savedBefore: before.fullUp - before[field], savedAfter: saved });
}
console.table(edges);
const csv = [Object.keys(table[0]), ...table.map(Object.values)].map(row => row.join(",")).join("\n") + "\n";
if (root && save === "--save") {
  writeFileSync(report("schema-resend.jsonl.gz"), gzipSync(raw, { level: 9 }));
  writeFileSync(report("schema-resend.csv"), csv);
} else if (!root) assert.equal(csv, readFileSync(report("schema-resend.csv"), "utf8"));
console.log("120 组店铺，18 档失效率，4,320 次独立经营。两种补发范围的业务、传输和临界点均通过核验。");
