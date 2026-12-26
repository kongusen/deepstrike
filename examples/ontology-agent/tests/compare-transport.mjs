// Use the archive, or three study directories (full/prefix/delta) to also
// compare the original payment books and all daily events byte for byte.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const names = ["full", "prefix", "delta"];
const dirs = process.argv.slice(2);
assert.ok(!dirs.length || dirs.length === 3, "expected full, prefix and delta study directories");
const archive = file => new URL("../reports/" + file + ".jsonl", import.meta.url);
const read = file => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
const index = file => {
  const rows = read(file);
  assert.equal(rows.length, 120);
  return new Map(rows.map(row => [row.mode + "-" + row.seed, row]));
};
const prior = index(archive("retention-full"));
const studies = names.map((name, i) => index(dirs.length ? join(dirs[i], "samples.jsonl") : archive("transport-" + name)));
const business = ({ ms, transfer, ...rest }) => rest;

function validate(frames) {
  const [base, prefix, delta] = frames;
  for (const [i, t] of frames.entries()) {
    assert.equal(t.strategy, names[i]);
    assert.equal(t.transcript, base.transcript);
    assert.equal(t.verified, base.verified);
    assert.equal(t.visibleBytes, base.visibleBytes);
    assert.equal(t.fullFrames, i === 0 ? t.verified : 1);
    assert.equal(t.fullFrames + t.patches, t.verified);
    assert.equal(t.misses, 0);
    assert.equal(t.requestBytes - t.wireBytes, base.requestBytes - base.wireBytes);
    assert.equal(t.schemaBytes, base.schemaBytes);
    assert.equal(t.repeatedSchemaBytes, base.repeatedSchemaBytes);
  }
  assert.equal(base.visibleBytes, base.wireBytes);
  assert.ok(base.wireBytes > prefix.wireBytes && prefix.wireBytes > delta.wireBytes);
  assert.equal(prefix.stateHits, 0);
  assert.equal(prefix.wireBytes - delta.wireBytes, delta.savedStateBytes);
}

for (const mode of ["baseline", "ontology", "state", "predictive"]) {
  for (let seed = 1; seed <= 30; seed++) {
    const key = mode + "-" + seed;
    const rows = studies.map(study => study.get(key));
    assert.ok(rows.every(Boolean), key);
    for (const row of rows) {
      assert.deepEqual(business(row), business(prior.get(key)), key);
      assert.equal(row.days, 30);
      assert.equal(row.transfer.verified, row.model);
      assert.equal(row.transfer.visibleBytes, row.sdkBytes);
      assert.equal(row.bytes, row.sdkBytes);
      assert.equal(row.blockedRefunds, 1);
      assert.equal(row.stale, ["baseline", "ontology"].includes(mode) ? 1 : 0);
      if (mode !== "baseline")
        assert.deepEqual([row.metric, row.obsolete, row.caseDays, row.caseRules, row.caseRelations], [30, 0, 1, 1, 1]);
    }
    validate(rows.map(r => r.transfer));
    if (!dirs.length) continue;
    for (const file of ["world.json", "trace.jsonl"]) {
      const [a, b, c] = dirs.map(dir => readFileSync(join(dir, key, file)));
      assert.ok(a.equals(b) && a.equals(c), key + "/" + file);
    }
    const trace = read(join(dirs[0], key, "trace.jsonl"));
    assert.equal(trace.filter(r => r.events).length, 30);
    for (const r of trace) {
      const version = r.day < 15 ? 1 : 2;
      if (r.events && mode !== "baseline") assert.deepEqual([r.versions.profit, r.reading.version], [version, version]);
      if (r.type === "forecast") assert.deepEqual([r.observedState.version, r.observedState.fee], [version, version - 1]);
    }
  }
}

function sums(rows) {
  const frames = rows.flatMap(r => r.transfer.before ? [r.transfer.before, r.transfer.after] : [r.transfer]);
  const sum = (items, key) => items.reduce((n, item) => n + item[key], 0);
  return { tools: sum(rows, "tools"), model: sum(rows, "model"), sdkBytes: sum(rows, "sdkBytes"),
    wireBytes: sum(frames, "wireBytes"), requestBytes: sum(frames, "requestBytes"),
    visibleBytes: sum(rows, "bytes"), profit: sum(rows, "profit") };
}
console.log("120 组三方配对通过，逐店对照上一轮完整保留样本");
console.table(Object.fromEntries(studies.map((study, i) => [names[i], sums([...study.values()])])));
console.table(Object.fromEntries(studies.map((study, i) => {
  const frames = [...study.values()].map(r => r.transfer);
  const keys = ["fullFrames", "patches", "stateHits", "savedStateBytes", "schemaBytes", "repeatedSchemaBytes"];
  return [names[i], Object.fromEntries(keys.map(k => [k, frames.reduce((sum, f) => sum + f[k], 0)]))];
})));

if (!dirs.length) {
  const restarts = read(archive("transport-restart"));
  assert.equal(restarts.length, 90);
  for (let seed = 1; seed <= 30; seed++) {
    const rows = names.map(name => restarts.find(r => r.seed === seed && r.transport === name));
    const control = studies[0].get("predictive-" + seed);
    for (const r of rows) {
      assert.ok(r.completed && r.bookEqual && r.observationsEqual);
      assert.deepEqual([r.mode, r.maxTurns, r.settledDays, r.profit, r.accepted],
        ["predictive", 10, 30, control.profit, control.accepted]);
      assert.deepEqual([r.model, r.tools], [control.model + 1, control.tools + 1]);
      assert.equal(r.transfer.before.verified + r.transfer.after.verified, r.model);
      assert.equal(r.transfer.before.visibleBytes + r.transfer.after.visibleBytes, r.sdkBytes);
      assert.equal(r.bytes, r.sdkBytes);
    }
    for (const part of ["before", "after"]) validate(rows.map(r => r.transfer[part]));
  }
  console.log("30 组跨进程重启配对通过");
  console.table(Object.fromEntries(names.map(name => [name, sums(restarts.filter(r => r.transport === name))])));
}
