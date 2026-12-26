// Check the compressed archive, or give a fresh run directory. --save also
// archives all measurements and the aggregate table after successful pairing.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { draw } from "../dist/transport.js";
import { modes } from "../dist/policy.js";

const [root, save] = process.argv.slice(2);
assert.ok(!save || save === "--save", "expected experiment directory and optional --save");
const report = name => new URL("../reports/" + name, import.meta.url);
const archive = report("schema-boundary.jsonl.gz");
const raw = root ? Array.from({ length: 30 }, (_, i) =>
  readFileSync(join(root, String(i + 1), "samples.jsonl"), "utf8")).join("") : gunzipSync(readFileSync(archive)).toString();
const parse = text => text.trim().split("\n").map(line => JSON.parse(line));
const shops = new Map();
for (const r of parse(raw)) {
  const key = r.mode + "-" + r.seed;
  if (!shops.has(key)) shops.set(key, []);
  shops.get(key).push(r);
}
assert.equal(shops.size, 120);
const old = parse(readFileSync(report("schema-full.jsonl"), "utf8"));
const business = ({ transfer, updatePct, missPct, ms, ...data }) => data;
const totals = new Map();
const packetsByMode = new Map(modes.map(mode => [mode, []]));
const sum = xs => xs.reduce((a, b) => a + b, 0);
const mark = r => [r.transfer.schema, r.updatePct, r.missPct].join(",");
for (const rows of shops.values()) rows.sort((a, b) => a.updatePct - b.updatePct ||
  a.transfer.schema.localeCompare(b.transfer.schema) || a.missPct - b.missPct);
const grid = [...shops.values()][0].map(mark);
assert.equal(new Set(grid).size, 34);
for (const mode of modes) for (let seed = 1; seed <= 30; seed++) {
  const rows = shops.get(mode + "-" + seed);
  assert.deepEqual(rows.map(mark), grid);
  const prior = old.find(r => r.mode === mode && r.seed === seed);
  const packets = rows.find(r => mark(r) === "full,0,0").transfer.packetSizes;
  assert.equal(packets.length, prior.model);
  assert.equal(sum(packets), prior.transfer.requestBytes);
  const sizes = packets.slice(1); // Every process sends a cold first list.
  const update = sizes.map((_, i) => draw(seed, mode, i + 1, "update"));
  const miss = sizes.map((_, i) => draw(seed, mode, i + 1, "miss"));
  sizes.forEach((bytes, i) => packetsByMode.get(mode).push({ bytes, draw: miss[i] }));
  for (const row of rows) {
    const { transfer: t, updatePct, missPct } = row;
    const full = rows.find(r => r.updatePct === updatePct && r.transfer.schema === "full").transfer;
    assert.deepEqual(business(row), business(prior));
    assert.equal(t.strategy, "delta");
    assert.equal(t.transcript, full.transcript);
    if (!updatePct) assert.equal(t.transcript, prior.transfer.transcript);
    assert.equal(t.verified, row.model);
    assert.equal(t.schemaFull + t.schemaRefs, t.patches + t.fullFrames);
    assert.equal(t.fullFrames, 1);
    assert.equal(t.visibleBytes, row.sdkBytes);
    assert.equal(t.visibleSchemaBytes, prior.transfer.sdkSchemaBytes);
    assert.equal(t.sdkSchemaBytes, t.visibleSchemaBytes);
    assert.equal(t.misses, 0);
    assert.equal(t.stateHits, prior.transfer.stateHits);
    const eligible = sizes.map((bytes, i) => ({ bytes, i })).filter(({ i }) =>
      t.schema === "reference" && update[i] >= updatePct);
    const lost = eligible.filter(({ i }) => miss[i] < missPct);
    const extraTrips = t.patches + t.fullFrames - row.model;
    assert.equal(t.updates, update.filter(x => x < updatePct).length);
    assert.equal(t.schemaRefs, eligible.length);
    assert.equal(t.eligibleRequestBytes, sum(eligible.map(e => e.bytes)));
    assert.equal(t.resendBytes, sum(lost.map(e => e.bytes)));
    assert.deepEqual([t.schemaMisses, t.resends, extraTrips], [lost.length, lost.length, lost.length]);
    const listSize = t.sdkSchemaBytes / row.model;
    const potential = t.schemaRefs * (listSize - 53);
    assert.equal(t.schemaFull, row.model - t.schemaRefs + t.resends);
    assert.equal(t.wireSchemaBytes, t.schemaFull * listSize + 53 * t.schemaRefs);
    assert.equal(t.requestBytes, sum(packets) - potential + t.resendBytes);
    if (!lost.length) assert.equal(t.wireBytes, prior.transfer.wireBytes);
    const metrics = { shops: 1, updates: t.updates, refs: t.schemaRefs, misses: t.schemaMisses, resends: t.resends,
      extraTrips, resendBytes: t.resendBytes, wireSchemaBytes: t.wireSchemaBytes, wireContextBytes: t.wireBytes,
      requestBytes: t.requestBytes, fullBytes: full.requestBytes, potential, eligibleBytes: t.eligibleRequestBytes,
      model: row.model, tools: row.tools, days: row.days, formulas: row.metric, cases: row.caseDays,
      rules: row.caseRules, relations: row.caseRelations, profit: row.profit, accepted: Number(row.accepted) };
    const key = mark(row);
    if (!totals.has(key)) totals.set(key, { ...metrics });
    else for (const [k, v] of Object.entries(metrics)) totals.get(key)[k] += v;
  }
}

const pct = (a, b) => b ? (100 * a / b).toFixed(3) : "";
const csv = [["schema", "updatePct", "missPct", ...Object.keys(totals.get(grid[0])),
  "observedUpdatePct", "observedMissPct", "savingPct", "expectedBreakEvenPct"].join(",")];
const table = [];
for (const [key, r] of totals) {
  const saving = pct(r.fullBytes - r.requestBytes, r.fullBytes);
  const observed = pct(r.misses, r.refs);
  const threshold = pct(r.potential, r.eligibleBytes);
  csv.push([key, ...Object.values(r), pct(r.updates, r.model - r.shops), observed, saving, threshold].join(","));
  table.push({ key, refs: r.refs, extraTrips: r.extraTrips, observed, bytes: r.requestBytes, saving, threshold });
}
console.table(table);
// At zero updates each miss adds exactly its full control packet. Reorder the
// measured packets to quantify the effect of losing large vs small requests.
const thresholds = [];
for (const mode of [...modes, "all"]) {
  const packets = mode === "all" ? [...packetsByMode.values()].flat() : packetsByMode.get(mode);
  const potential = sum(old.filter(r => mode === "all" || r.mode === mode)
    .map(r => r.transfer.repeatedSchemaBytes - 53 * (r.model - 1)));
  function crossing(order) {
    let saved = potential;
    for (const [i, r] of [...packets].sort(order).entries()) {
      saved -= r.bytes;
      if (saved <= 0) return { count: i + 1, before: saved + r.bytes, after: saved, draw: r.draw };
    }
    throw Error("no crossing");
  }
  const edge = crossing((a, b) => a.draw - b.draw);
  if (mode === "all") {
    const before = totals.get("reference,0,60.63"), after = totals.get("reference,0,60.64");
    assert.deepEqual([before.resends, after.resends], [edge.count - 1, edge.count]);
    assert.equal(before.fullBytes - before.requestBytes, edge.before);
    assert.equal(after.fullBytes - after.requestBytes, edge.after);
  }
  const sizeOrder = sign => pct(crossing((a, b) => sign * (a.bytes - b.bytes)).count, packets.length);
  thresholds.push({ mode, refs: packets.length, uniformPct: pct(potential, sum(packets.map(p => p.bytes))),
    largestFirstPct: sizeOrder(-1), smallestFirstPct: sizeOrder(1), seededPct: pct(edge.count, packets.length), ...edge });
}
console.table(thresholds);
const summary = csv.join("\n") + "\n";
if (root && save === "--save") {
  writeFileSync(archive, gzipSync(raw, { level: 9 }));
  writeFileSync(report("schema-boundary.csv"), summary);
} else if (!root) assert.equal(summary, readFileSync(report("schema-boundary.csv"), "utf8"));
console.log("120 组配对，4,080 次独立经营。逐店调用、语义、利润和逐包补发字节通过核验。");
