// Exercise the actual SQLite/blob adapters, not just the shared wire fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { replayGoal } from "@deepstrike/sdk/goals";
import { loadWasmRuntime } from "@deepstrike/wasm";
import { leaseMs } from "../release-acceptance/dist/worker.js";
import { review } from "../aiprd-review/dist/worker.js";

const cwd = resolve(import.meta.dirname, "../..");
const options = { cwd, encoding: "utf8", stdio: "pipe" };
const node = (...args) => JSON.parse(execFileSync(process.execPath, args.map(String), options));
const python = process.env.DEEPSTRIKE_PYTHON ??
  (spawnSync("python3.12", ["--version"]).status === 0 ? "python3.12" : "python3");
const wasm = await Promise.all(["", "_lite"].map(suffix =>
  loadWasmRuntime(readFileSync(join(cwd, "sdks/wasm/native/ds_bindings_wasm" + suffix + ".wasm")))));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "goal-wire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function compare(app, dir) {
  const ledger = node("examples/goal-core/export.mjs", app, dir);
  const prefixes = ledger.events.map((_, i) => ({ ...ledger, events: ledger.events.slice(0, i + 1) }));
  const expected = prefixes.map(replayGoal);
  for (const rt of wasm)
    assert.deepEqual(prefixes.map(input => rt.replayGoal(input)), expected);
  const input = JSON.stringify(ledger);
  const rust = execFileSync("cargo", ["run", "--offline", "--quiet", "-p", "deepstrike-sdk",
    "--example", "replay_goal"], { ...options, input });
  assert.deepEqual(rust.trim().split("\n").map(line => JSON.parse(line)), expected);
  const py = execFileSync(python, ["-c", `
import json, sys
from deepstrike import replay_goal
log = json.load(sys.stdin)
print(json.dumps([replay_goal({**log, "events": log["events"][:i+1]}) for i in range(len(log["events"]))]))
`], { ...options, input, env: { ...process.env, PYTHONPATH: join(cwd, "sdks/python") } });
  assert.deepEqual(JSON.parse(py), expected);
  return expected;
}

test("release: crash after observation, lease replacement, retry of the only failed check", t => {
  const dir = setup(t);
  const time = 1_800_000_000_000;
  const scenario = "examples/release-acceptance/scenario.mjs";
  const crash = spawnSync(process.execPath, [scenario, dir, "start", String(time), "observed",
    JSON.stringify({ budget: 5, allowReviewer: true })], options);
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  const resumed = node(scenario, dir, "tick", time + leaseMs + 1);
  const state = node(scenario, dir, "tick", resumed.pending[0].due);
  const projections = compare("release", dir);
  assert.deepEqual(projections[0].inFlight, { artifacts: 1 });
  assert.deepEqual(projections[1].inFlight, { artifacts: 2 });
  const final = projections.at(-1);
  assert.ok(Number.isSafeInteger(final.usage.durationMs));
  assert.equal(final.usage.tokens, 0);
  assert.equal(final.status, "accepted");
  assert.equal(final.used, 5);
  assert.equal(final.passed.website, state.checks.website.evidence.sha256);
  assert.equal(final.passed.artifacts, resumed.checks.artifacts.evidence.sha256);
  t.diagnostic("release: " + projections.length + " prefixes, 5 starts, 0 approvals");
});

test("review: handoff, superseded worker result, revision and second signature", async t => {
  const work = setup(t);
  const dir = join(work, "goal");
  const bundle = join(cwd, "examples/aiprd-review/sample");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = join(work, "key.pem");
  const pub = join(work, "key.pub");
  writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const cli = (action, ...args) => node("examples/aiprd-review/dist/review.js", action, dir, ...args);
  cli("start", bundle, "--owner", "Lin", "--allow-backup", "--public-key", pub, "--budget", 5);
  cli("tick", "--executor", "primary", "--if-version", 1);
  await review(dir, { action: "tick", version: 1, executor: "primary" }, async () => {
    cli("handoff", "--if-version", 1, "--from", "primary", "--to", "backup");
    cli("tick", "--executor", "backup", "--if-version", 1);
    cli("approve", bundle, "--key", key, "--if-version", 1);
  });
  cli("revise", bundle, "--if-version", 1);
  cli("tick", "--executor", "backup", "--if-version", 2);
  cli("tick", "--executor", "backup", "--if-version", 2);
  const signed = cli("approve", bundle, "--key", key, "--if-version", 2);
  const projections = compare("aiprd", dir);
  const revision = projections.find(p => p.version === 2);
  assert.deepEqual(revision.passed, {});
  assert.equal(revision.used, 3);
  assert.equal(projections.at(-2).status, "awaiting_approval");
  const final = projections.at(-1);
  assert.ok(Number.isSafeInteger(final.usage.durationMs));
  assert.equal(final.usage.tokens, 0);
  assert.equal(final.status, "accepted");
  assert.equal(final.late, 1);
  assert.equal(final.used, 5);
  assert.equal(final.passed.coverage, signed.checks.coverage.evidence.sha256);
  t.diagnostic("review: " + projections.length + " prefixes, 5 starts, 2 approvals");
});
