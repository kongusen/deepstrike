import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteAgentStore } from "@deepstrike/sdk";
import { govern, scope } from "./dist/governance.js";
import { retryMs, leaseMs } from "./dist/worker.js";

const start = 1_800_000_000_000;
const due = start + retryMs;
const scenario = join(import.meta.dirname, "scenario.mjs");
const cli = join(import.meta.dirname, "dist/goal.js");
const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ds-govern-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const invoke = (action, ...args) => execFileSync(process.execPath, [cli, action, dir, ...args], opts);
  const child = (time, action = "tick", limits = {}, fault = "") => JSON.parse(execFileSync(process.execPath,
    [scenario, dir, action, String(time), fault, JSON.stringify(limits)], opts));
  const create = (limits = {}) => child(start, "start", limits);
  function counts() {
    const db = new DatabaseSync(join(dir, "runtime.sqlite"), { readOnly: true });
    try {
      const count = sql => db.prepare("SELECT COUNT(*) AS n FROM " + sql).get().n;
      const log = join(dir, "observed");
      return { calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0,
        inbox: count("inbox_events"), timers: count("timers"), enabled: count("timers WHERE enabled=1") };
    } finally { db.close(); }
  }
  async function hold(time) {
    const worker = fork(scenario, [dir, "tick", String(time), "hold"], { silent: true, timeout: 15_000 });
    const finished = once(worker, "close");
    t.after(() => { if (worker.exitCode === null) worker.kill(); });
    let error = "";
    worker.stderr.on("data", data => error += data);
    const [key] = await once(worker, "message", { signal: AbortSignal.timeout(10_000) });
    assert.match(key, /:1:website:2$/);
    return async () => {
      worker.send("finish");
      const [code] = await finished;
      assert.equal(code, 0, error);
    };
  }
  return { dir, invoke, child, create, counts, hold };
}

for (const action of ["revise", "cancel"]) {
  test(action + " during the last check keeps its late pass only in the audit log", async t => {
    const { create, invoke, child, counts, hold } = setup(t);
    create({ budget: 9 });
    const finish = await hold(due);
    invoke(action, "--if-version", "1");
    const before = counts();
    await finish();
    const state = JSON.parse(invoke("status", "--json"));
    assert.deepEqual(counts(), before, "the old worker cannot dispatch work for another version");
    assert.equal(state.used, 4);
    const late = state.audit.at(-1);
    assert.equal(late.type, "late");
    assert.equal(late.result.verdict, "pass");
    assert.equal(late.result.goalVersion, 1);
    assert.equal(late.reason, action === "revise" ? "superseded" : "cancelled");
    if (action === "revise") {
      assert.equal(state.status, "waiting");
      assert.equal(state.spec.version, 2);
      assert.deepEqual(state.checks, {});
      assert.ok(state.pending.every(job => job.id.includes(":2:") && !job.sent));
      assert.throws(() => invoke("cancel", "--if-version", "1"), /Stale contract/);
      const next = child(due + 1);
      assert.equal(next.checks.website.verdict, "fail");
      assert.equal(next.checks.artifacts.goalVersion, 2);
      assert.equal(next.used, 7);
      assert.equal(child(due + 1 + retryMs).status, "accepted");
    } else {
      assert.equal(state.status, "cancelled");
      assert.equal(state.checks.website.verdict, "fail");
      assert.deepEqual(child(due + retryMs), state);
      assert.deepEqual(counts(), before);
    }
  });
}

test("old result after lease takeover cannot replace or acknowledge the new version", async t => {
  const { create, child, invoke, counts, hold } = setup(t);
  create();
  const finish = await hold(due);
  invoke("revise", "--if-version", "1");
  const takeover = due + leaseMs + 1;
  const next = child(takeover);
  assert.equal(next.spec.version, 2);
  assert.equal(next.checks.website.verdict, "fail");
  const accepted = child(takeover + retryMs);
  assert.equal(accepted.status, "accepted");
  const before = counts();
  await finish();
  const after = child(takeover + 2 * retryMs);
  assert.equal(after.status, "accepted");
  assert.deepEqual(after.checks, accepted.checks);
  assert.equal(after.audit.at(-1).reason, "superseded");
  assert.deepEqual(counts(), before);
});

test("cancellation disables the timer, survives restart and drains a stale Inbox without checking", async t => {
  const { dir, create, invoke, child, counts } = setup(t);
  const first = create();
  assert.equal(counts().enabled, 1);
  const store = SqliteAgentStore.open(join(dir, "runtime.sqlite"));
  await store.pushInbox({ ...scope, source: "release", kind: "check", trigger_trust: "trusted",
    payload_json: { attemptId: first.checks.artifacts.attemptId }, available_at_ms: start, now_ms: start });
  invoke("cancel", "--if-version", "1");
  invoke("cancel", "--if-version", "1");
  const before = counts();
  assert.equal(before.enabled, 0);
  const state = child(due);
  assert.equal(state.status, "cancelled");
  assert.equal(state.audit.length, 1);
  assert.deepEqual(state.pending, []);
  assert.deepEqual(child(due + retryMs), state);
  assert.deepEqual(counts(), before);
  assert.equal(await store.claimNextWakeup({ ...scope, worker_id: "inspect", now_ms: due + retryMs, lease_ms: leaseMs }), null);
  assert.throws(() => invoke("revise", "--if-version", "1"), /already cancelled/);
});

test("a crash after publishing a timer but before recording delivery cannot resurrect work", t => {
  const { dir, child, invoke, counts } = setup(t);
  const result = spawnSync(process.execPath, [scenario, dir, "start", String(start), "timer"], opts);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(counts().enabled, 1);
  invoke("cancel", "--if-version", "1");
  const before = counts();
  assert.equal(child(due + retryMs).status, "cancelled");
  assert.equal(before.enabled, 0);
  assert.deepEqual(counts(), before);
});

test("restart reconciles a committed cancellation before polling an overdue timer", t => {
  const { create, dir, counts, child } = setup(t);
  create();
  // Kill the control process at the boundary between committing goal.sqlite and opening runtime.sqlite.
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { SqliteAgentStore } from "@deepstrike/sdk";
    import { govern } from "./dist/governance.js";
    SqliteAgentStore.open = () => process.kill(process.pid, "SIGKILL");
    await govern(process.argv[1], { action: "cancel", version: 1 });
  `, dir], { ...opts, cwd: import.meta.dirname });
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  const before = counts();
  assert.equal(before.enabled, 1);
  assert.equal(child(due + retryMs).status, "cancelled");
  assert.deepEqual(counts(), { ...before, enabled: 0 });
});

test("revision updates constraints without resetting usage or carrying over passing evidence", t => {
  const { create, invoke, child, counts } = setup(t);
  create({ budget: 8, maxAttempts: 4 });
  assert.throws(() => invoke("revise", "--if-version", "1", "--budget", "-1"), /Invalid limit/);
  assert.throws(() => invoke("revise", "--if-version", "1", "--deadline", "2027-01-01"), /time zone/);
  invoke("revise", "--if-version", "1", "--budget", "3", "--approval", "manual");
  const state = JSON.parse(invoke("status", "--json"));
  assert.equal(state.spec.version, 2);
  assert.deepEqual(state.spec.limits, { budget: 3, maxAttempts: 4, requireApproval: true });
  assert.deepEqual(state.checks, {});
  assert.equal(state.used, 3);
  assert.equal(state.status, "budget_exhausted");
  assert.equal(counts().enabled, 0);
  assert.deepEqual(child(due), state);
  assert.equal(counts().calls, 3);
});

for (const [limits, status, calls] of [
  [{ budget: 0 }, "budget_exhausted", 0],
  [{ budget: 1 }, "budget_exhausted", 1],
  [{ budget: 3 }, "budget_exhausted", 3],
  [{ maxAttempts: 1 }, "attempts_exhausted", 2],
  [{ deadline: start }, "expired", 0],
]) {
  test("no new dispatch after " + JSON.stringify(limits), t => {
    const { create, child, counts } = setup(t);
    const result = create(limits);
    assert.equal(result.status, status);
    assert.equal(result.used, calls);
    assert.deepEqual(result.pending, []);
    const before = counts();
    assert.equal(before.calls, calls);
    assert.equal(before.enabled, 0);
    if (!calls) assert.equal(before.inbox, 0);
    assert.deepEqual(child(due + retryMs), result);
    assert.deepEqual(counts(), before);
  });
}

test("an uncommitted result consumes budget across a crash; the last unit may still close the goal", t => {
  const { create, dir, child, counts } = setup(t);
  create({ budget: 4 });
  const result = spawnSync(process.execPath, [scenario, dir, "tick", String(due), "observed"], opts);
  assert.equal(result.signal, "SIGKILL");
  const state = child(due + leaseMs + 1);
  assert.equal(state.status, "budget_exhausted");
  assert.equal(counts().calls, 4);
  const other = setup(t);
  other.create({ budget: 4 });
  assert.equal(other.child(due).status, "accepted");
  const before = other.counts();
  assert.equal(other.child(due + retryMs).status, "accepted");
  assert.deepEqual(other.counts(), before);
});

test("deadline wins at equality both before a timer and while the last pass is in flight", t => {
  const { create, counts, child } = setup(t);
  create({ deadline: due });
  assert.equal(counts().enabled, 0);
  const before = counts();
  assert.equal(child(due).status, "expired");
  assert.deepEqual(counts(), before);
  const other = setup(t);
  other.create({ deadline: due + 1 });
  const late = other.child(due, "tick", {}, "deadline");
  assert.equal(late.status, "expired");
  assert.equal(late.audit.at(-1).reason, "expired");
  assert.equal(late.checks.website.verdict, "fail");
  assert.deepEqual(other.child(due + 2), late);
});

test("manual approval requires current evidence and the correct contract version", async t => {
  const { dir, create, child, counts } = setup(t);
  create({ requireApproval: true, websiteTtlMs: 1000 });
  const approve = time => govern(dir, { action: "approve", version: 1 }, () => time);
  await assert.rejects(approve(start), /all current checks/);
  assert.equal(child(due).status, "awaiting_approval");
  await assert.rejects(approve(due + 1000), /all current checks/);
  const fresh = child(due + 1001);
  assert.equal(fresh.status, "awaiting_approval");
  assert.equal(fresh.counts.website, 3);
  assert.equal(fresh.counts.smoke, 1);
  await assert.rejects(govern(dir, { action: "approve", version: 2 }, () => due + 1002), /Stale/);
  const accepted = await approve(due + 1003);
  assert.equal(accepted.status, "accepted");
  const before = counts();
  assert.deepEqual(child(due + retryMs), accepted);
  assert.deepEqual(counts(), before);
});
