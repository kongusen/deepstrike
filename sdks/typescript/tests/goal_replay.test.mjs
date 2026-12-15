import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { replayGoal } from "@deepstrike/sdk/goals";
import { loadWasmRuntime } from "@deepstrike/wasm";

const read = path => readFileSync(new URL(path, import.meta.url));
const suites = JSON.parse(read("../../../fixtures/goal_replay_cases.json"));
const runtimes = await Promise.all(["", "_lite"].map(suffix =>
  loadWasmRuntime(read("../../wasm/native/ds_bindings_wasm" + suffix + ".wasm"))));

for (const { contract, pool, cases } of suites) {
  for (const { name, order, expect, error } of cases) {
    test(contract.goalId + " / " + name, () => {
      const ledger = { ...contract, events: order.map(id => pool[id]) };
      for (const replay of [replayGoal, ...runtimes.map(rt => rt.replayGoal.bind(rt))]) {
        if (error) assert.throws(() => replay(ledger), { message: error });
        else assert.deepEqual(replay(ledger), expect);
      }
    });
  }
}

test("non-finite budget cannot silently become unlimited during JSON serialization", () => {
  const ledger = { ...suites[0].contract, events: [], policy: { requireApproval: false, budget: NaN } };
  assert.throws(() => replayGoal(ledger), /invalid_input/);
  for (const rt of runtimes) assert.throws(() => rt.replayGoal(ledger), /invalid_input/);
});

test("public API rejects stale evidence, invalid entries and obsolete proposals", async () => {
  const { gap, remaining, admit, attemptId } = await import("@deepstrike/sdk/goals");
  const spec = { goalId: "app", version: 1, checkerVersion: "1", criteria: ["a", "b"], limits: { budget: 1 } };
  const proposal = gap(spec, {}, "b", 1);
  assert.equal(admit(spec, proposal, 1).graphId, "app:1:b:1:1");
  assert.throws(() => admit(spec, proposal, 2), /budget/);
  assert.throws(() => attemptId(spec, "other", 1), /criterion/);
  const newSpec = { ...spec, version: 2 };
  const checks = { a: { criterionId: "a", goalId: "app", checkerVersion: "1", goalVersion: 1, verdict: "pass" } };
  assert.throws(() => remaining(newSpec, checks), /contracts/);
  assert.throws(() => gap(newSpec, checks, "b", 1), /contracts/);
  assert.throws(() => admit(newSpec, proposal, 1), /contract/);
});

test("host checks admission and settlement clocks and drains renewals before settlement", async () => {
  const { GoalRuntime } = await import("@deepstrike/sdk/goals");
  let now = 5;
  const base = { version: 2, now: () => now, deadline: 10 };
  const result = await GoalRuntime.run({
    ...base,
    async execute(active) {
      assert.equal(active(), true);
      now = 10;
      assert.equal(active(), false);
      return "candidate";
    },
    async settle(value, current) {
      assert.equal(current(1, 5), false);
      assert.equal(current(2), false);
      return value;
    },
  });
  assert.equal(result, "candidate");
  await assert.rejects(GoalRuntime.run({
    ...base, execute: assert.fail, settle: assert.fail,
  }), /attempt_expired/);

  const started = Promise.withResolvers();
  const renewal = Promise.withResolvers();
  const attempt = GoalRuntime.run({
    version: 1,
    heartbeat: { everyMs: 1, renew() { started.resolve(); return renewal.promise; } },
    async execute() { await started.promise; return true; },
    settle: assert.fail,
  });
  await started.promise;
  renewal.reject(new Error("fenced"));
  await assert.rejects(attempt, /attempt_lease_lost/);
});
