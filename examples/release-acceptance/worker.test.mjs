import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteAgentStore } from "@deepstrike/sdk";
import { spec } from "./dist/fixtures.js";
import { lookup, parsePage, website } from "./dist/registry.js";
import { check } from "./dist/rules.js";
import { scope, leaseMs, retryMs } from "./dist/worker.js";
import { run } from "./dist/ledger.js";

const start = 1_800_000_000_000;
const restart = start + leaseMs + 1;
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ds-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function child(action, time, fault = "") {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "scenario.mjs"),
      dir, action, String(time), fault], { encoding: "utf8", timeout: 15_000 });
    if (fault === "expiry") {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /lease/i);
    } else if (fault) {
      assert.equal(result.signal, "SIGKILL", result.stderr);
      assert.ifError(result.error);
    } else {
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
  }
  function rows(file, sql) {
    const db = new DatabaseSync(join(dir, file + ".sqlite"), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  const calls = () => readFileSync(join(dir, "observed"), "utf8").trim().split("\n");
  return { dir, child, rows, calls };
}

for (const point of ["registered", "delivered", "observed", "uncommitted", "committed", "timer", "expiry"]) {
  test("process recovery at " + point + " preserves one result per attempt", t => {
    const { child, rows, calls } = setup(t);
    child("start", start, point);
    if (["observed", "uncommitted", "committed"].includes(point))
      assert.equal(child("tick", start + 1).checks.website, undefined, "respect the active lease");
    const state = child("tick", restart);
    assert.equal(state.status, "waiting");
    assert.deepEqual(state.remaining, ["website"]);
    assert.equal(state.pending.length, 1);
    const [{ due, attempt }] = state.pending;
    assert.equal(attempt, 2);
    assert.ok(due >= start + retryMs);
    assert.deepEqual(child("tick", due - 1), state);
    const final = child("tick", due);
    assert.equal(final.status, "accepted");
    assert.deepEqual(final.pending, []);
    assert.deepEqual(child("tick", due + retryMs), final);
    assert.equal(rows("goal", "SELECT id FROM events WHERE json_extract(body,'$.type')='checked'").length, 4);
    assert.equal(rows("goal", "SELECT id FROM events WHERE json_extract(body,'$.type')='started'").length, calls().length);
    assert.equal(final.used, calls().length);
    const inbox = rows("runtime", "SELECT status FROM inbox_events");
    assert.equal(inbox.length, 4);
    assert.ok(inbox.every(row => row.status === "done"));
    assert.equal(rows("runtime", "SELECT * FROM timers WHERE enabled = 1").length, 0);
    assert.equal(new Set(calls()).size, 4);
    assert.equal(calls().length, ["observed", "uncommitted", "expiry"].includes(point) ? 5 : 4);
  });
}

test("duplicate keys, distinct envelopes and stale work do not repeat checks", async t => {
  const { dir, child, calls } = setup(t);
  const state = child("start", start);
  const store = SqliteAgentStore.open(join(dir, "runtime.sqlite"));
  const key = state.checks.artifacts.attemptId;
  const send = dedupe_key => store.pushInbox({ ...scope, source: "release", kind: "check",
    trigger_trust: "trusted", payload_json: { attemptId: key }, dedupe_key,
    available_at_ms: start, now_ms: start });
  assert.equal((await send(key)).deduplicated, true);
  assert.equal((await send("distinct")).deduplicated, false);
  assert.deepEqual(child("tick", restart), state);
  assert.equal(calls().length, 3);
  const final = child("tick", state.pending[0].due);
  assert.equal(final.status, "accepted");
  await send("late");
  assert.deepEqual(child("tick", start + 2 * retryMs), final);
  assert.equal(calls().length, 4);
  await assert.rejects(run(dir, "site-fixed"), /Synthetic/);
});

test("a timer delivery also survives a crash after checking but before commit", t => {
  const { child, calls } = setup(t);
  const [{ due }] = child("start", start).pending;
  child("tick", due, "observed");
  assert.equal(child("tick", due + leaseMs + 1).status, "accepted");
  assert.equal(calls().length, 5);
  assert.equal(calls()[3], calls()[4]);
});

test("unknown registries defer smoke and two timers due together each make progress", t => {
  const { child, calls } = setup(t);
  const first = child("delayed", start);
  assert.equal(first.checks.artifacts.verdict, "unknown");
  assert.equal(first.checks.smoke, undefined);
  assert.equal(first.pending.length, 2);
  assert.deepEqual(first.pending.map(row => row.due), [start + retryMs, start + retryMs]);
  assert.equal(child("tick", start + retryMs).status, "accepted");
  assert.equal(calls().filter(id => id.includes(":smoke:")).length, 1);
  assert.equal(calls().length, 5);
});

test("timeouts, incomplete registries and incorrect native pins cannot count as publication", async () => {
  const fake = (status, body = {}) => async () => ({ status, body: Buffer.from(JSON.stringify(body)) });
  const pkg = "npm:@deepstrike/sdk";
  for (const read of [fake(503), fake(200), async () => { throw Error("timeout"); }])
    assert.equal(await lookup(spec, pkg, read), "timeout");
  assert.equal(await lookup(spec, pkg, fake(404)), "not-found");
  const item = await lookup(spec, pkg, fake(200, { name: "@deepstrike/sdk", version: "0.3.3",
    dist: { integrity: "sha512-" + "A".repeat(86) + "==" } }));
  assert.match(item.mismatch, /原生/);
});

test("web evidence excludes the navigation and captures npm, pip and Rust pins", async () => {
  const html = '<nav>DeepStrike 0.3.1</nav><article><p>DeepStrike 0.3.3 ships</p>' +
    '<code>@deepstrike/sdk@0.3.3 pip install deepstrike==0.3.3 deepstrike-sdk = &quot;0.3.2&quot;</code></article>';
  const page = parsePage("https://deepstrike.cc", html);
  assert.equal(page.declared, "0.3.3");
  assert.deepEqual(page.pins, ["0.3.3", "0.3.3", "0.3.2"]);
  const observation = await website(async () => ({ status: 200, body: Buffer.from(html) }));
  assert.equal(check(spec, observation).verdict, "fail");
  assert.equal(parsePage("url", "<nav>DeepStrike 0.3.3</nav>"), undefined);
});
