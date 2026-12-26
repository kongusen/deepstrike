// Compare the archived samples, or supply three study directories to check raw traces too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2);
assert.ok(!dirs.length || dirs.length === 3, "expected dashboard, history and latest study directories");
const rows = file => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
const studies = ["dashboard", "profit-history", "profit"].map((name, i) => {
  const file = dirs.length ? join(dirs[i], "samples.jsonl") : new URL("../reports/" + name + ".jsonl", import.meta.url);
  const samples = rows(file);
  assert.equal(samples.length, 120);
  return new Map(samples.map(s => [s.mode + "-" + s.seed, s]));
});

function compareTraces(name) {
  const [base, history, latest] = dirs.map(dir => join(dir, name));
  const read = (dir, file) => readFileSync(join(dir, file), "utf8");
  for (const dir of [history, latest]) assert.equal(read(dir, "world.json"), read(base, "world.json"));
  assert.equal(read(history, "trace.jsonl"), read(latest, "trace.jsonl"));
  const control = rows(join(base, "trace.jsonl"));
  for (const day of control) {
    if (!day.events || !day.loaded?.includes("profit")) continue;
    const i = day.events.indexOf("read_definition");
    assert.ok(i > 0);
    assert.deepEqual(day.events.splice(i, 2), ["read_definition", "model"]);
  }
  assert.deepEqual(rows(join(latest, "trace.jsonl")), control);
}

const totals = studies.map(() => ({ tools: 0, model: 0, bytes: 0, profit: 0 }));
for (const mode of ["baseline", "ontology", "state", "predictive"]) {
  for (let seed = 1; seed <= 30; seed++) {
    const name = mode + "-" + seed;
    const samples = studies.map(s => s.get(name));
    const [base, history, latest] = samples;
    const enabled = mode !== "baseline";
    assert.equal(latest.days, 30);
    assert.equal(history.profitDelivery, enabled ? "history" : "none");
    assert.equal(latest.profitDelivery, enabled ? "latest" : "none");
    for (const sample of [history, latest]) {
      for (const key of Object.keys(base)) {
        if (key === "ms" || key === "bytes") continue;
        const reduced = enabled && ["tools", "model", "knowledge", "definitionReads"].includes(key);
        assert.deepEqual(sample[key], reduced ? base[key] - 2 : base[key], name + " " + key);
      }
      assert.equal(sample.profitDeliveries, enabled ? 2 : 0);
    }
    if (dirs.length) compareTraces(name);
    if (!enabled) {
      assert.equal(base.bytes, history.bytes);
      assert.equal(base.bytes, latest.bytes);
      continue;
    }
    assert.ok(base.bytes > history.bytes && history.bytes > latest.bytes);
    assert.equal(history.bytes - latest.bytes, history.dashboardBytes - latest.dashboardBytes);
    for (const [i, sample] of samples.entries())
      for (const key of Object.keys(totals[i])) totals[i][key] += sample[key];
  }
}
console.log("120 组三方配对通过，以下合计只含 B、C、D");
console.table({ dashboard: totals[0], history: totals[1], latest: totals[2] });
