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
