// The goal ledger a real venture leaves behind replays to the same projection in every SDK:
// Node, WASM (full and lite), Rust and Python, prefix by prefix.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { replayGoal } from "@deepstrike/sdk/goals";
import { SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";
import { loadWasmRuntime } from "@deepstrike/wasm";
import { openVenture, sign } from "./dist/core/venture.js";
import { shop } from "./dist/worlds/shop/index.js";

const cwd = resolve(import.meta.dirname, "../..");
const options = { cwd, encoding: "utf8", stdio: "pipe" };
const python = process.env.DEEPSTRIKE_PYTHON ??
  (spawnSync("python3.12", ["--version"]).status === 0 ? "python3.12" : "python3");

test("shop ledger (ladder revisions, approvals, spend) replays identically in four SDKs", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ds-venture-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const terms = shop.terms();
  await sign(dir, shop, terms, Mandate.draft(terms).digest);
  const owner = r => r.tool !== "withdraw";
  for (let day = 1; day <= shop.days; day++)
    if ((await openVenture(dir, shop).day(day, owner)).verdict === "pass") break;

  const { key } = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
  const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
  let ledger;
  try { ({ ledger } = await store.audit({ tenantId: "demo", goalId: "venture-shop" }, key)); } finally { store.close(); }
  const prefixes = ledger.events.map((_, i) => ({ ...ledger, events: ledger.events.slice(0, i + 1) }));
  const expected = prefixes.map(replayGoal);
  const final = expected.at(-1);
  assert.equal(final.status, "accepted");
  assert.ok(final.usage.costMicros > 0);
  assert.ok(ledger.events.some(e => e.action.type === "revised"), "ladder revisions are in the ledger");

  for (const suffix of ["", "_lite"]) {
    const rt = await loadWasmRuntime(readFileSync(join(cwd, "sdks/wasm/native/ds_bindings_wasm" + suffix + ".wasm")));
    assert.deepEqual(prefixes.map(input => rt.replayGoal(input)), expected, "wasm" + suffix);
  }
  const input = JSON.stringify(ledger);
  const rust = execFileSync("cargo", ["run", "--offline", "--quiet", "-p", "deepstrike-sdk", "--example", "replay_goal"],
    { ...options, input });
  assert.deepEqual(rust.trim().split("\n").map(line => JSON.parse(line)), expected, "rust");
  const py = execFileSync(python, ["-c", `
import json, sys
from deepstrike.advanced import replay_goal
log = json.load(sys.stdin)
print(json.dumps([replay_goal({**log, "events": log["events"][:i+1]}) for i in range(len(log["events"]))]))
`], { ...options, input, env: { ...process.env, PYTHONPATH: join(cwd, "sdks/python") } });
  assert.deepEqual(JSON.parse(py), expected, "python");
  t.diagnostic(`${prefixes.length} prefixes, ${final.used} attempts, version ${final.version}`);
});
