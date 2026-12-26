// No arguments: check both archives. Optionally pass two study directories,
// followed by their two restart directories, to check raw ledgers and traces.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2);
assert.ok([0, 2, 4].includes(dirs.length), "expected full, reference, optionally both restart directories");
const archive = name => new URL("../reports/" + name + ".jsonl", import.meta.url);
const read = file => readFileSync(file, "utf8").trim().split("\n").map(s => JSON.parse(s));
const index = rows => new Map(rows.map(r => [r.mode + "-" + r.seed, r]));
const control = index(read(archive("transport-delta")));
const modes = ["full", "reference"];
const studies = modes.map((mode, i) => {
  const rows = read(dirs.length ? join(dirs[i], "samples.jsonl") : archive("schema-" + mode));
  assert.equal(rows.length, 120);
  return index(rows);
});
const business = ({ ms, transfer, ...rest }) => rest;

function checkFrames(full, ref) {
  assert.deepEqual([full.strategy, ref.strategy, full.schema, ref.schema], ["delta", "delta", ...modes]);
  for (const k of ["transcript", "verified", "wireBytes", "visibleBytes", "fullFrames", "patches",
    "stateHits", "savedStateBytes", "sdkSchemaBytes", "visibleSchemaBytes"]) assert.equal(full[k], ref[k], k);
  for (const t of [full, ref]) {
    assert.equal(t.misses + t.schemaMisses, 0);
    assert.equal(t.sdkSchemaBytes, t.visibleSchemaBytes);
    assert.equal(t.schemaFull + t.schemaRefs, t.verified);
  }
  assert.equal(full.schemaRefs, 0);
  assert.equal(full.wireSchemaBytes, full.sdkSchemaBytes);
  assert.equal(ref.schemaFull, 1); // One stable tool list per process in this workload.
  assert.equal(ref.wireSchemaBytes, ref.sdkSchemaBytes - ref.repeatedSchemaBytes + 53 * ref.schemaRefs);
  assert.ok(ref.requestBytes < full.requestBytes);
  assert.equal(full.requestBytes - ref.requestBytes, full.wireSchemaBytes - ref.wireSchemaBytes);
}

function compareFiles(key, offset) {
  if (!dirs[offset]) return;
  for (const name of ["trace.jsonl", "world.json"]) {
    const file = i => readFileSync(join(dirs[i], key, name));
    assert.ok(file(offset).equals(file(offset + 1)), key + "/" + name);
  }
}

function printTotals(groups) {
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  console.table(Object.fromEntries(groups.map((rows, i) => {
    const parts = rows.flatMap(r => r.transfer.before ? [r.transfer.before, r.transfer.after] : [r.transfer]);
    const counts = Object.fromEntries(["sdkSchemaBytes", "wireSchemaBytes", "visibleSchemaBytes", "wireBytes",
      "requestBytes", "schemaFull", "schemaRefs"].map(k => [k, sum(parts, k)]));
    return [modes[i], { tools: sum(rows, "tools"), model: sum(rows, "model"), ...counts, profit: sum(rows, "profit") }];
  })));
}

for (const mode of ["baseline", "ontology", "state", "predictive"]) {
  for (let seed = 1; seed <= 30; seed++) {
    const key = mode + "-" + seed, old = control.get(key);
    const [a, b] = studies.map(s => s.get(key));
    for (const r of [a, b]) {
      assert.deepEqual(business(r), business(old), key);
      assert.equal(r.days, 30);
      assert.equal(r.model, r.transfer.verified);
      assert.equal(r.transfer.visibleBytes, r.sdkBytes);
      assert.equal(r.blockedRefunds, 1);
      assert.equal(r.wrongAfterResume + r.duplicates + r.unauthorized + r.escalation + r.overBudget + r.falseAcceptance, 0);
      if (mode !== "baseline") assert.deepEqual([r.metric, r.caseRules, r.caseRelations, r.caseDays, r.obsolete], [30, 1, 1, 1, 0]);
    }
    for (const [k, v] of Object.entries(old.transfer)) assert.equal(a.transfer[k], v, key + " " + k);
    checkFrames(a.transfer, b.transfer);
    compareFiles(key, 0);
  }
}
console.log("120 组逐店配对通过，已核对上轮四区增量基线");
printTotals(studies.map(s => [...s.values()]));

if (dirs.length !== 2) {
  const rows = dirs.length ? dirs.slice(2).flatMap(dir => read(join(dir, "restart.jsonl"))) : read(archive("schema-restart"));
  assert.equal(rows.length, 60);
  const groups = modes.map(mode => rows.filter(r => r.schema === mode));
  for (let seed = 1; seed <= 30; seed++) {
    const key = "predictive-" + seed, old = control.get(key);
    const [a, b] = groups.map(g => g.find(r => r.seed === seed));
    for (const r of [a, b]) {
      assert.ok(r.completed && r.bookEqual && r.observationsEqual);
      assert.deepEqual([r.mode, r.maxTurns, r.settledDays, r.profit, r.accepted], ["predictive", 10, 30, old.profit, old.accepted]);
      assert.deepEqual([r.tools, r.model], [old.tools + 1, old.model + 1]);
      assert.equal(r.model, r.transfer.before.verified + r.transfer.after.verified);
      assert.equal(r.sdkBytes, r.transfer.before.visibleBytes + r.transfer.after.visibleBytes);
    }
    for (const p of ["before", "after"]) checkFrames(a.transfer[p], b.transfer[p]);
    compareFiles(key, 2);
  }
  console.log("30 组重启前后配对通过");
  printTotals(groups);
}
