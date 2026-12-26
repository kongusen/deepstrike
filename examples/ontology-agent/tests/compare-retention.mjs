// With no arguments verify the archive. Three study directories also allow
// comparing every payment, business event, forecast and feedback record.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2);
assert.ok(!dirs.length || dirs.length === 3, "expected full, latest, on-demand study directories");
const rows = file => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
const archive = name => new URL("../reports/retention-" + name + ".jsonl", import.meta.url);
const names = ["full", "latest", "on-demand"];
const studies = names.map((strategy, i) => {
  const samples = rows(dirs.length ? join(dirs[i], "samples.jsonl") : archive(strategy));
  assert.equal(samples.length, 120);
  for (const r of samples) {
    assert.equal(r.retention, strategy);
    assert.equal(r.days, 30);
    assert.equal(r.blockedRefunds, 1);
    assert.equal(r.stale, ["baseline", "ontology"].includes(r.mode) ? 1 : 0);
    assert.equal(r.wrongAfterResume + r.duplicates + r.unauthorized + r.overBudget + r.falseAcceptance + r.escalation, 0);
    if (r.mode !== "baseline")
      assert.deepEqual([r.metric, r.obsolete, r.caseDays, r.caseRules, r.caseRelations], [30, 0, 1, 1, 1]);
  }
  return new Map(samples.map(s => [s.mode + "-" + s.seed, s]));
});

const byTool = {}, after = {};
function compareTraces(name, expected) {
  const [full, latest, demand] = dirs.map(dir => join(dir, name));
  const book = dir => readFileSync(join(dir, "world.json"), "utf8");
  const trace = dir => rows(join(dir, "trace.jsonl"));
  assert.equal(book(full), book(latest));
  assert.equal(book(full), book(demand));
  const base = trace(full), projected = trace(demand);
  assert.deepEqual(base, trace(latest));
  let count = 0;
  for (const row of projected) {
    if (row.type === "forecast") {
      assert.equal(row.observedState.version, row.day < 15 ? 1 : 2);
      assert.equal(row.observedState.fee, row.day < 15 ? 0 : 1);
    }
    if (!row.events) continue;
    if (!name.startsWith("baseline-")) {
      assert.equal(row.versions.profit, row.day < 15 ? 1 : 2);
      assert.equal(row.reading.version, row.versions.profit);
    }
    const { events, recalled = [] } = row;
    assert.equal(recalled.length, events.filter(e => e === "recall_observation").length);
    for (const tool of recalled) {
      const i = events.indexOf("recall_observation");
      assert.equal(events[i - 1], "model");
      const previous = events[i - 2];
      after[previous] = (after[previous] ?? 0) + 1;
      byTool[tool] = (byTool[tool] ?? 0) + 1;
      assert.deepEqual(events.splice(i, 2), ["recall_observation", "model"]);
      count++;
    }
    delete row.recalled;
  }
  assert.equal(count, expected);
  assert.deepEqual(projected, base);
}

const totals = names.map(() => ({ tools: 0, model: 0, recalls: 0, bytes: 0, sdkBytes: 0, recallBytes: 0, profit: 0 }));
const variable = new Set([...Object.keys(totals[0]), "ms", "retention", "dashboardBytes", "repeatedDashboardBytes"]);
variable.delete("profit");
for (const mode of ["baseline", "ontology", "state", "predictive"]) {
  for (let seed = 1; seed <= 30; seed++) {
    const name = mode + "-" + seed;
    const samples = studies.map(study => study.get(name));
    const [base, latest, demand] = samples;
    assert.ok(samples.every(Boolean), name);
    for (const [i, sample] of samples.entries()) {
      for (const k of Object.keys(base)) if (!variable.has(k)) assert.deepEqual(sample[k], base[k], name + " " + k);
      assert.equal(sample.tools - sample.recalls, base.tools);
      assert.equal(sample.model - sample.recalls, base.model);
      for (const k of Object.keys(totals[i])) totals[i][k] += sample[k];
    }
    assert.equal(latest.recalls, 0);
    assert.equal(base.sdkBytes, base.bytes);
    assert.equal(latest.sdkBytes, base.sdkBytes);
    assert.ok(latest.bytes < base.bytes && base.bytes < demand.bytes);
    if (dirs.length) compareTraces(name, demand.recalls);
  }
}
console.log("120 组三方配对通过");
console.table(Object.fromEntries(names.map((name, i) => [name, totals[i]])));
if (dirs.length) console.log("恢复的工具与触发前的调用", byTool, after);
else {
  const restarts = rows(archive("restart"));
  assert.equal(restarts.length, 120);
  for (const [i, maxTurns] of [[0, 10], [1, 10], [2, 10], [2, 11]]) {
    const group = restarts.filter(s => s.retention === names[i] && s.maxTurns === maxTurns);
    assert.equal(group.length, 30);
    for (let seed = 1; seed <= 30; seed++) {
      const r = group.find(s => s.seed === seed);
      const control = studies[i].get("predictive-" + seed);
      assert.equal(r.mode, "predictive");
      assert.equal(r.completed, i !== 2 || maxTurns === 11);
      if (r.completed) {
        assert.ok(r.bookEqual && r.observationsEqual);
        assert.deepEqual([r.settledDays, r.profit, r.accepted], [30, control.profit, control.accepted]);
      } else {
        assert.ok(r.prefixEqual && r.forecastEqual && !("profit" in r));
        assert.deepEqual([r.failure, r.settledDays, r.day5Models, r.day5Recalls, r.day5Ads], ["max_turns", 5, 10, 3, 1]);
      }
    }
    console.log(names[i], maxTurns, "回合，重启完成", group.filter(s => s.completed).length, "/ 30");
  }
}
