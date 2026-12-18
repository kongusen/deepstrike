import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import pg from "pg";
import { replayGoal } from "@deepstrike/sdk/goals";
import { SqliteGoalStore, goalKey } from "@deepstrike/sdk/goals/store";
import { SqliteAgentStore, LocalFsBlobStore } from "@deepstrike/sdk";
import { PostgresGoalStore, PostgresAgentStore, MemoryS3Client, S3BlobStore } from "../dist/index.js";

const url = process.env.DEEPSTRIKE_PG_URL;
const ref = { tenantId: "one", goalId: "design/评审" };
const spec = {
  goalId: ref.goalId, version: 1, owner: "Lin", target: { component: "23", draft: "v1" },
  criteria: ["structure", "coverage"], checkerVersion: "review-v1", requireApproval: true, limits: { budget: 5 },
};
const proof = Buffer.from("verified observation");
const signed = Buffer.from("verified signature");
const begin = Date.UTC(2026, 0, 1);
const day = 86_400_000;

async function database(t, kind, clock, blobs) {
  const options = { clock, blobs };
  if (kind === "sqlite") {
    const root = mkdtempSync(join(tmpdir(), "ds-goal-"));
    const location = join(root, "test.sqlite");
    const open = () => new SqliteGoalStore(location, options);
    const store = open();
    t.after(() => {
      store.close();
      rmSync(root, { force: true, recursive: true });
    });
    await store.migrate();
    return { kind, location, store, open };
  }
  const location = "goal_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query("CREATE SCHEMA " + location);
  const pool = new pg.Pool({ connectionString: url, options: "-c search_path=" + location, max: 12 });
  t.after(async () => {
    await pool.end();
    await admin.query("DROP SCHEMA " + location + " CASCADE");
    await admin.end();
  });
  const open = () => new PostgresGoalStore(pool, options);
  const store = open();
  await store.migrate();
  return { kind, location, store, open, pool };
}

async function scenario(t, kind) {
  let at = begin;
  const { store: s } = await database(t, kind, () => at);
  const owner = goalKey();
  await s.create(ref.tenantId, spec, owner);
  const primary = await s.grant(ref, owner, 1, "A", ["structure"]);
  const backup = await s.grant(ref, owner, 1, "B", spec.criteria);
  const other = { ...ref, tenantId: "two" };
  await s.create(other.tenantId, spec, goalKey());
  await assert.rejects(s.read(other, owner), /unauthorized/);
  await assert.rejects(s.grant(ref, primary, 1, "self", spec.criteria), /unauthorized/);
  await assert.rejects(s.claim(ref, primary, 1, "coverage", 100), /out_of_scope/);
  const first = await s.claim(ref, primary, 1, "structure", 100);
  at += 90;
  const renewed = await s.renew(ref, primary, first, 100);
  at += 10;
  assert.equal(await s.claim(ref, backup, 1, "structure", 100), null);
  await assert.rejects(s.complete(ref, primary, first, "pass", proof), /stale_lease/);
  const grantSeq = (await s.read(ref, owner)).grants.find(g => g.host === "A").grantSeq;
  assert.equal(await s.revoke(ref, owner, 1, "A", grantSeq), true);
  assert.equal(await s.revoke(ref, owner, 1, "A", grantSeq), false);
  await assert.rejects(s.renew(ref, primary, renewed, 100), /unauthorized/);
  await assert.rejects(s.complete(ref, primary, renewed, "pass", proof), /unauthorized/);
  const again = await s.grant(ref, owner, 1, "A", ["structure"]);
  assert.equal(await s.revoke(ref, owner, 1, "A", grantSeq), false);
  await assert.rejects(s.claim(ref, primary, 1, "structure", 100), /unauthorized/);
  await assert.rejects(s.complete(ref, again, renewed, "pass", proof), /stale_lease/);
  const second = await s.claim(ref, backup, 1, "structure", 100);
  at += 100;
  await assert.rejects(s.renew(ref, backup, second, 100), /stale_lease/);
  const third = await s.claim(ref, backup, 1, "structure", 100);
  assert.equal(third.charge, 3);
  await assert.rejects(s.complete(ref, backup, second, "pass", proof), /stale_lease/);
  const results = await Promise.all([1, 2].map(() => s.complete(ref, backup, third, "pass", proof)));
  assert.deepEqual(results.sort(), [false, true]);
  await assert.rejects(s.complete(ref, backup, third, "fail", proof), /result_conflict/);
  await assert.rejects(s.complete(ref, backup, third, "pass", signed), /result_conflict/);
  assert.equal(await s.claim(ref, backup, 1, "structure", 100), null);
  const fourth = await s.claim(ref, backup, 1, "coverage", 100);
  await s.complete(ref, backup, fourth, "unknown", proof);
  const fifth = await s.claim(ref, backup, 1, "coverage", 100);
  const pending = await s.read(ref, owner);
  assert.equal(pending.projection.used, 5);
  await s.complete(ref, backup, fifth, "pass", proof);
  await assert.rejects(s.approve(ref, backup, 1, signed), /unauthorized/);
  at += 40 * day;
  assert.equal((await s.read(ref, owner)).projection.status, "awaiting_approval");
  await s.approve(ref, owner, 1, signed);
  assert.equal(await s.claim(ref, backup, 1, "coverage", 100), null);
  const final = await s.read(ref, owner);
  assert.equal(final.projection.status, "accepted");
  const { entries, ledger } = await s.audit(ref, owner);
  assert.deepEqual(replayGoal(ledger), final.projection);
  assert.deepEqual(await s.evidence(ref, owner, final.seq), signed);
  await s.revise(ref, owner, 1, { draft: "v2" });
  await assert.rejects(s.approve(ref, owner, 1, signed), /stale_version/);
  await assert.rejects(s.claim(ref, backup, 2, "coverage", 100), /unauthorized/);
  const revised = await s.read(ref, owner);
  assert.equal(revised.projection.status, "budget_exhausted");
  assert.deepEqual(revised.projection.passed, {});
  await s.audit(ref, owner);
  return { ledger, pending: pending.projection, final, revised, kinds: entries.map(e => e.kind) };
}

const kinds = url ? ["sqlite", "pg"] : ["sqlite"];
test("same host commands and normalized ledger on both SQL engines", async t => {
  const sqlite = await scenario(t, "sqlite");
  if (url) assert.deepEqual(await scenario(t, "pg"), sqlite);
});

for (const kind of kinds) {
  test(kind + " / parked leases fence every earlier generation without charging a new attempt", async t => {
    let now = begin;
    const { store, open } = await database(t, kind, () => now);
    const peer = open();
    t.after(() => peer.close?.());
    const owner = goalKey();
    const deadline = begin + 100;
    await store.create(ref.tenantId, { ...spec, limits: { budget: 2, deadline } }, owner);
    const worker = await store.grant(ref, owner, 1, "host", spec.criteria);
    const run = { runId: "r", suspensionId: "s" };
    const first = await store.claim(ref, worker, 1, "structure", 100);
    const parked = await store.park(ref, worker, first, run);
    assert.notEqual(parked.generation, first.generation);
    assert.equal(await peer.claim(ref, worker, 1, "coverage", 100), null);
    await assert.rejects(peer.unpark(ref, worker, { ...first, parked: run }, 100), /stale_lease/);
    const attempts = await Promise.allSettled([store, peer].map(s => s.unpark(ref, worker, parked, 100)));
    assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
    assert.match(attempts.find(a => a.status === "rejected").reason.message, /stale_lease/);
    const { lease: resumed, run: saved } = attempts.find(a => a.status === "fulfilled").value;
    assert.deepEqual(saved, run);
    assert.equal(resumed.charge, first.charge);
    assert.equal(resumed.expiresAt, first.expiresAt);
    assert.notEqual(resumed.generation, first.generation);
    assert.notEqual(resumed.generation, parked.generation);
    await assert.rejects(store.complete(ref, worker, first, "pass", proof), /stale_lease/);
    await assert.rejects(store.renew(ref, worker, first, 100), /stale_lease/);
    await assert.rejects(peer.park(ref, worker, first, run), /stale_lease/);

    // Same suspension metadata and same expiry after deadline clamping.
    now += 5;
    const again = await peer.park(ref, worker, resumed, run);
    await assert.rejects(store.unpark(ref, worker, parked, 100), /stale_lease/);
    const { lease } = await store.unpark(ref, worker, again, 100);
    assert.equal(lease.expiresAt, resumed.expiresAt);
    await assert.rejects(peer.check(ref, worker, resumed), /stale_lease/);
    await assert.rejects(peer.complete(ref, worker, resumed, "pass", proof), /stale_lease/);
    assert.equal(await peer.complete(ref, worker, lease, "pass", proof), true);
    assert.equal(await store.complete(ref, worker, lease, "pass", proof), false);
    assert.equal((await store.read(ref, owner)).projection.used, 1);

    const next = await store.claim(ref, worker, 1, "coverage", 1);
    const pending = await peer.park(ref, worker, next, run);
    now += 2;
    assert.equal(await store.claim(ref, worker, 1, "coverage", 100), null);
    now = deadline;
    await assert.rejects(store.unpark(ref, worker, pending, 100), /stale_lease/);
    assert.equal((await peer.read(ref, owner)).projection.status, "expired");
    const { ledger, entries } = await store.audit(ref, owner);
    assert.equal(entries.filter(e => e.kind === "unparked").length, 2);
    assert.deepEqual(replayGoal(ledger), (await store.read(ref, owner)).projection);
  });

  test(kind + " / eight processes race on one goal; a dead worker can only lose its lease", { timeout: 30000 }, async t => {
    const { store, location } = await database(t, kind);
    const key = goalKey();
    await store.create(ref.tenantId, spec, key);
    const credential = await store.grant(ref, key, 1, "group", spec.criteria);
    const workers = Array.from({ length: 8 }, () => {
      const child = fork(new URL("./goal_worker.mjs", import.meta.url), [kind, location], { execArgv: [] });
      t.after(() => { if (child.exitCode === null) child.kill(); });
      return { child, ready: once(child, "message"), exit: once(child, "exit") };
    });
    await Promise.all(workers.map(w => w.ready));
    const duration = 2000;
    const results = await Promise.all(workers.map(async ({ child }) => {
      const response = once(child, "message");
      child.send({ ref, key: credential, duration });
      return (await response)[0].lease;
    }));
    assert.equal(results.filter(Boolean).length, 1);
    for (const worker of workers) assert.equal((await worker.exit)[0], 0);
    const loser = results.find(Boolean);
    assert.equal((await store.read(ref, key)).projection.used, 1);
    // PostgreSQL uses its own wall clock. Wait a whole lease interval after
    // the winner exits, regardless of the offset between database and host.
    await new Promise(resolve => setTimeout(resolve, duration + 80));
    const replacement = await store.claim(ref, credential, 1, "structure", 10000);
    assert.equal(replacement.charge, 2);
    assert.notEqual(replacement.generation, loser.generation);
    await assert.rejects(store.complete(ref, credential, loser, "pass", proof), /stale_lease/);
    await store.complete(ref, credential, replacement, "pass", proof);
    await store.audit(ref, key);
  });

  test(kind + " / ninety simulated days, restarts, renewal, bounded hot state and deadline", async t => {
    let now = begin;
    const { store, open } = await database(t, kind, () => now);
    const key = goalKey();
    await store.create(ref.tenantId, { ...spec, limits: { budget: 100, deadline: begin + 90 * day } }, key);
    const worker = await store.grant(ref, key, 1, "A", spec.criteria);
    for (let i = 0; i < 90; i++) {
      now = begin + i * day;
      const s = open();
      try {
        const lease = await s.claim(ref, worker, 1, "coverage", 120000);
        assert.equal(lease.charge, i + 1);
        now += 500;
        const renewed = await s.renew(ref, worker, lease, day);
        if (i === 89) {
          now = begin + 90 * day;
          await assert.rejects(s.complete(ref, worker, renewed, "pass", proof), /stale_lease/);
        } else await s.complete(ref, worker, renewed, "unknown", proof);
      } finally { s.close?.(); }
    }
    const last = await store.read(ref, key);
    assert.equal(last.projection.status, "expired");
    assert.equal(last.projection.used, 90);
    assert.equal(last.seq, 272);
    assert.ok(JSON.stringify(last).length < 1500);
    assert.equal((await store.audit(ref, key)).entries.length, last.seq);
    assert.equal(await store.claim(ref, worker, 1, "coverage", 100), null);
  });
}

test("interrupted move, retry after lost ACK, fresh authority and return to original store", async t => {
  const src = (await database(t, "sqlite")).store;
  const target = await database(t, url ? "pg" : "sqlite");
  const dst = target.store;
  const other = (await database(t, "sqlite")).store;
  const owner = goalKey();
  await src.create(ref.tenantId, spec, owner);
  const worker = await src.grant(ref, owner, 1, "A", spec.criteria);
  const structure = await src.claim(ref, worker, 1, "structure", 30000);
  await src.complete(ref, worker, structure, "pass", proof);
  const checked = await src.read(ref, owner);
  const flight = await src.claim(ref, worker, 1, "coverage", 30000);
  await assert.rejects(src.moveTo(ref, owner, checked.seq, dst), /stale_sequence/);
  const base = await src.read(ref, owner);
  // Abort after copying the journal but before publishing the destination head.
  const sqlite = target.pool ? null : new DatabaseSync(target.location);
  if (sqlite) sqlite.exec("CREATE TRIGGER fail_move BEFORE INSERT ON ds_goal_heads_v1 BEGIN SELECT RAISE(ABORT, 'fail_move'); END");
  else await target.pool.query("ALTER TABLE ds_goal_heads_v1 ADD CONSTRAINT fail_move CHECK (false)");
  await assert.rejects(src.moveTo(ref, owner, base.seq, dst), /fail_move/);
  assert.ok((await src.read(ref, owner)).frozen);
  await assert.rejects(dst.read(ref, owner), /goal_not_found/);
  await assert.rejects(src.complete(ref, worker, flight, "pass", proof), /goal_moved/);
  await assert.rejects(src.claim(ref, worker, 1, "coverage", 100), /goal_moved/);
  await assert.rejects(src.moveTo(ref, owner, base.seq, other), /different_transfer/);
  if (sqlite) {
    sqlite.exec("DROP TRIGGER fail_move");
    sqlite.close();
  } else await target.pool.query("ALTER TABLE ds_goal_heads_v1 DROP CONSTRAINT fail_move");
  assert.equal(await src.moveTo(ref, owner, base.seq, dst), true);
  const moved = await dst.read(ref, owner);
  assert.equal(moved.lease, undefined);
  assert.deepEqual(moved.grants, []);
  assert.deepEqual(moved.projection.passed, checked.projection.passed);
  assert.equal(moved.projection.used, 2);
  assert.deepEqual(await dst.evidence(ref, owner, checked.seq), proof);
  await assert.rejects(dst.claim(ref, worker, 1, "coverage", 100), /unauthorized/);
  const fresh = await dst.grant(ref, owner, 1, "B", ["coverage"]);
  const final = await dst.claim(ref, fresh, 1, "coverage", 30000);
  assert.equal(await src.moveTo(ref, owner, base.seq, dst), false);
  assert.deepEqual((await dst.read(ref, owner)).lease, final);
  await dst.complete(ref, fresh, final, "pass", proof);
  await dst.approve(ref, owner, 1, signed);
  const accepted = await dst.read(ref, owner);
  assert.equal(await dst.moveTo(ref, owner, accepted.seq, src), true);
  assert.deepEqual((await src.read(ref, owner)).projection, accepted.projection);
  assert.deepEqual(await src.evidence(ref, owner, accepted.seq), signed);
  assert.equal(await dst.moveTo(ref, owner, accepted.seq, src), false);
  await assert.rejects(src.moveTo(ref, owner, base.seq, dst), /stale_sequence/);
  await src.audit(ref, owner);
});

test("evidence tamper and independent destination collision cannot replace a goal", async t => {
  const { store, location } = await database(t, "sqlite");
  const { store: dest } = await database(t, url ? "pg" : "sqlite");
  const owner = goalKey();
  await store.create(ref.tenantId, spec, owner);
  const worker = await store.grant(ref, owner, 1, "A", spec.criteria);
  const lease = await store.claim(ref, worker, 1, "coverage", 10000);
  await store.complete(ref, worker, lease, "pass", proof);
  const state = await store.read(ref, owner);
  const db = new DatabaseSync(location);
  db.prepare("UPDATE ds_goal_log_v1 SET bytes=? WHERE seq=?").run(signed, state.seq);
  await assert.rejects(store.moveTo(ref, owner, state.seq, dest), /corrupt_evidence/);
  assert.equal((await store.read(ref, owner)).frozen, undefined);
  db.prepare("UPDATE ds_goal_log_v1 SET bytes=? WHERE seq=?").run(proof, state.seq);
  db.close();
  await dest.create(ref.tenantId, spec, owner);
  await assert.rejects(store.moveTo(ref, owner, state.seq, dest), /destination_exists/);
  assert.deepEqual(await store.read(ref, owner), state);
});

for (const kind of kinds) {
  test(kind + " / concurrent revoke vs completion, regrant, last available charge and cancellation", async t => {
    let now = begin;
    const { store: s, open } = await database(t, kind, () => now);
    const peer = open();
    t.after(() => peer.close?.());
    const key = goalKey();
    await s.create(ref.tenantId, { ...spec, limits: { budget: 2 } }, key);
    const old = await s.grant(ref, key, 1, "A", spec.criteria);
    const lease = await s.claim(ref, old, 1, "structure", 100);
    const seq = (await s.read(ref, key)).grants[0].grantSeq;
    await assert.rejects(peer.revoke(ref, old, 1, "A", seq), /unauthorized/);
    const [revoked, finished] = await Promise.allSettled([
      peer.revoke(ref, key, 1, "A", seq),
      s.complete(ref, old, lease, "pass", proof),
    ]);
    assert.equal(revoked.value, true);
    const log = await s.audit(ref, key);
    const kinds = log.entries.map(e => e.kind);
    if (finished.status === "fulfilled") {
      assert.ok(kinds.indexOf("checked") >= 0 && kinds.indexOf("checked") < kinds.indexOf("revoked"));
    } else {
      assert.match(finished.reason.message, /unauthorized/);
      assert.ok(!kinds.includes("checked"));
    }
    assert.equal((await s.read(ref, key)).lease, undefined);
    const replacement = await s.grant(ref, key, 1, "A", spec.criteria);
    assert.equal(await peer.revoke(ref, key, 1, "A", seq), false);
    await assert.rejects(peer.complete(ref, old, lease, "pass", proof), /unauthorized/);
    const last = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      (i % 2 ? peer : s).claim(ref, replacement, 1, "coverage", 10)));
    assert.equal(last.filter(Boolean).length, 1);
    const winner = last.find(Boolean);
    assert.equal(winner.charge, 2);
    await assert.rejects(peer.renew(ref, replacement, lease, 100), /stale_lease/);
    await assert.rejects(peer.complete(ref, replacement, { ...winner, criterion: "structure" }, "pass", proof), /stale_lease/);
    now += 10;
    assert.equal(await peer.claim(ref, replacement, 1, "coverage", 100), null);
    assert.equal((await s.read(ref, key)).projection.status, "budget_exhausted");
    await s.audit(ref, key);

    const another = { ...ref, goalId: "cancel" };
    await s.create(ref.tenantId, { ...spec, goalId: another.goalId }, key);
    const token = await peer.grant(another, key, 1, "B", spec.criteria);
    const job = await s.claim(another, token, 1, "coverage", 1000);
    await s.stop(another, key, 1, "cancelled");
    await assert.rejects(peer.complete(another, token, job, "pass", proof), /stale_lease/);
    assert.equal(await peer.claim(another, token, 1, "coverage", 1000), null);
    assert.equal((await peer.read(another, key)).projection.status, "cancelled");
    await s.audit(another, key);
  });
}

for (const kind of kinds) {
  test(kind + " / metered usage settles apart from the verdict, once per stretch, and outlives the lease", async t => {
    const { store: s } = await database(t, kind, () => begin);
    const key = goalKey();
    const goal = { ...ref, goalId: "meter/" + randomUUID() };
    await s.create(ref.tenantId, { ...spec, goalId: goal.goalId, limits: { budget: 3 } }, key);
    const a = await s.grant(goal, key, 1, "A", spec.criteria);
    const b = await s.grant(goal, key, 1, "B", spec.criteria);
    const spent = { tokens: 240, toolCalls: 1, durationMs: 7, costMicros: 3_000_000 };
    const times = n => ({ tokens: 240 * n, toolCalls: n, durationMs: 7 * n, costMicros: 3_000_000 * n });
    const usage = async () => (await s.read(goal, key)).projection.usage;

    const lease = await s.claim(goal, a, 1, "structure", 100);
    assert.equal(await s.meter(goal, a, lease, spent), true);
    // A retry after a lost acknowledgement settles nothing twice; another amount is a conflict.
    assert.equal(await s.meter(goal, a, lease, spent), false);
    await assert.rejects(s.meter(goal, a, lease, { ...spent, tokens: 1 }), /usage_conflict/);
    await assert.rejects(s.meter(goal, b, lease, spent), /unauthorized/);
    await assert.rejects(s.meter(goal, a, { ...lease, charge: 2, generation: "ahead" }, spent), /invalid_meter/);
    await assert.rejects(s.meter(goal, a, { ...lease, generation: "neg" }, { ...spent, tokens: -1 }), /invalid_usage/);
    await assert.rejects(s.meter(goal, a, { ...lease, generation: "extra" }, { ...spent, extra: 1 }), /invalid_usage/);
    await assert.rejects(s.meter(goal, a, { ...lease, generation: "extra" }, spent), /invalid_meter/);
    await assert.rejects(s.meter(goal, a, { ...lease, criterion: "coverage" }, spent), /unauthorized/);
    assert.deepEqual(await usage(), spent);
    await assert.rejects(s.complete(goal, a, lease, "fail", proof, spent), /usage_conflict/);
    // A failed verdict keeps what was consumed; the verdict itself adds nothing.
    await s.complete(goal, a, lease, "fail", proof);
    assert.deepEqual(await usage(), spent);

    // The owner revokes the host while its run is still going: its last stretch still settles, once.
    const running = await s.claim(goal, b, 1, "coverage", 100);
    const seq = (await s.read(goal, key)).grants.find(g => g.host === "B").grantSeq;
    await s.revoke(goal, key, 1, "B", seq);
    await assert.rejects(s.complete(goal, b, running, "pass", proof), /unauthorized/);
    await assert.rejects(s.meter(goal, a, running, spent), /unauthorized/);
    await assert.rejects(s.meter(goal, b, { ...running, generation: lease.generation }, spent), /unauthorized/);
    assert.equal(await s.meter(goal, b, running, spent), true);
    assert.equal(await s.meter(goal, b, running, spent), false);
    await assert.rejects(s.meter(goal, b, running, { ...spent, tokens: 1 }), /usage_conflict/);
    await assert.rejects(s.meter(goal, b, { ...running, generation: "again" }, spent), /unauthorized/);
    assert.deepEqual(await usage(), times(2));

    // A revision while the run is going: recorded under the version it was earned in.
    const late = await s.claim(goal, a, 1, "structure", 100);
    await s.revise(goal, key, 1, { draft: "v2" });
    await assert.rejects(s.meter(goal, a, { ...late, version: 2 }, spent), /unauthorized/);
    assert.equal(await s.meter(goal, a, late, spent), true);
    const after = await s.read(goal, key);
    assert.deepEqual(after.projection.usage, times(3));
    assert.equal(after.projection.status, "budget_exhausted");
    // Full replay of the ledger agrees with the incremental checkpoint.
    const { ledger } = await s.audit(goal, key);
    assert.deepEqual(ledger.events.filter(e => e.action.type === "metered").map(e => e.version), [1, 1, 1]);
    assert.deepEqual(replayGoal(ledger).usage, times(3));
  });

  test(kind + " / a withdrawn grant keeps its own settlement receipt across retries and regrant", async t => {
    const { store, open } = await database(t, kind, () => begin);
    const peer = open();
    t.after(() => peer.close?.());
    const owner = goalKey();
    await store.create(ref.tenantId, spec, owner);
    const first = await store.grant(ref, owner, 1, "A", spec.criteria);
    const lease = await store.claim(ref, first, 1, "structure", 100);
    const spent = { tokens: 100, toolCalls: 0, durationMs: 1, costMicros: 0 };
    const seq = (await store.read(ref, owner)).grants[0].grantSeq;
    await store.revoke(ref, owner, 1, "A", seq);
    const replacement = await store.grant(ref, owner, 1, "A", spec.criteria);
    await assert.rejects(store.meter(ref, replacement, lease, spent), /invalid_meter/);
    const results = await Promise.all([store, peer].map(s => s.meter(ref, first, lease, spent)));
    assert.deepEqual(results.sort(), [false, true]);
    await assert.rejects(peer.meter(ref, replacement, lease, spent), /unauthorized/);
    await assert.rejects(peer.meter(ref, first, lease, { ...spent, tokens: 99 }), /usage_conflict/);
    await store.revise(ref, owner, 1, { draft: "v2" });
    assert.equal(await peer.meter(ref, first, lease, spent), false);
    assert.deepEqual((await store.read(ref, owner)).projection.usage, spent);
    assert.equal((await store.audit(ref, owner)).entries.filter(e => e.kind === "metered").length, 1);
  });

  test(kind + " / late usage belongs only to issued running generations, including before park and after expiry", async t => {
    let now = begin;
    const { store } = await database(t, kind, () => now);
    const owner = goalKey();
    await store.create(ref.tenantId, spec, owner);
    const key = await store.grant(ref, owner, 1, "A", spec.criteria);
    const spent = { tokens: 100, toolCalls: 0, durationMs: 1, costMicros: 0 };
    const first = await store.claim(ref, key, 1, "structure", 10);
    const renewed = await store.renew(ref, key, first, 20);
    const parked = await store.park(ref, key, renewed, { runId: "r", suspensionId: "s" });
    await assert.rejects(store.meter(ref, key, parked, spent), /invalid_meter/);
    const { lease } = await store.unpark(ref, key, parked, 10);
    await assert.rejects(store.meter(ref, key, parked, spent), /invalid_meter/);
    assert.equal(await store.meter(ref, key, first, spent), true);
    assert.equal(await store.meter(ref, key, renewed, spent), false);
    now += 10;
    const next = await store.claim(ref, key, 1, "coverage", 10);
    await assert.rejects(store.meter(ref, key, { ...lease, generation: next.generation }, spent), /invalid_meter/);
    assert.equal(await store.meter(ref, key, lease, spent), true);
    await store.complete(ref, key, next, "fail", proof);
    assert.equal(await store.meter(ref, key, next, spent), true);
    const last = await store.claim(ref, key, 1, "coverage", 10);
    await store.stop(ref, owner, 1, "cancelled");
    assert.equal(await store.meter(ref, key, last, spent), true);
    const { ledger } = await store.audit(ref, owner);
    assert.equal(replayGoal(ledger).usage.tokens, 400);
  });

  test(kind + " / a metering receipt still prevents double settlement after upgrading an old checkpoint", async t => {
    const { store, location, pool } = await database(t, kind, () => begin);
    const owner = goalKey();
    await store.create(ref.tenantId, spec, owner);
    const key = await store.grant(ref, owner, 1, "A", spec.criteria);
    const lease = await store.claim(ref, key, 1, "structure", 100);
    const spent = { tokens: 100, toolCalls: 0, durationMs: 1, costMicros: 0 };
    await store.meter(ref, key, lease, spent);
    // The first metering implementation wrote the receipt without these checkpoint fields.
    const db = pool ? null : new DatabaseSync(location);
    try {
      const sql = "SELECT body FROM ds_goal_heads_v1";
      const row = db ? db.prepare(sql).get() : (await pool.query(sql)).rows[0];
      const head = JSON.parse(row.body);
      delete head.settled;
      delete head.runUsage;
      const body = JSON.stringify(head);
      const hash = createHash("sha256").update(JSON.stringify([ref.tenantId, ref.goalId, body])).digest("hex");
      if (db) db.prepare("UPDATE ds_goal_heads_v1 SET body=?,hash=?").run(body, hash);
      else await pool.query("UPDATE ds_goal_heads_v1 SET body=$1,hash=$2", [body, hash]);
    } finally { db?.close(); }
    await assert.rejects(store.complete(ref, key, lease, "fail", proof, spent), /usage_conflict/);
    await assert.rejects(store.park(ref, key, lease, { runId: "r", suspensionId: "s", usage: spent }), /usage_conflict/);
    await store.complete(ref, key, lease, "fail", proof);
    assert.deepEqual(replayGoal((await store.audit(ref, owner)).ledger).usage, spent);
  });

  test(kind + " / only late first reports expire from the bounded settlement window", async t => {
    const { store } = await database(t, kind, () => begin);
    const owner = goalKey();
    await store.create(ref.tenantId, { ...spec, limits: { budget: 20 } }, owner);
    const key = await store.grant(ref, owner, 1, "A", spec.criteria);
    const spent = { tokens: 100, toolCalls: 0, durationMs: 1, costMicros: 0 };
    const leases = [];
    for (let i = 0; i < 19; i++) {
      const lease = await store.claim(ref, key, 1, "structure", 100);
      leases.push(lease);
      if (i === 0) await store.meter(ref, key, lease, spent);
      await store.complete(ref, key, lease, "fail", proof, i === 1 ? spent : undefined);
    }
    assert.equal(await store.meter(ref, key, leases[0], spent), false);
    await assert.rejects(store.meter(ref, key, leases[1], spent), /invalid_meter/);
    await assert.rejects(store.meter(ref, key, leases[2], spent), /invalid_meter/);
    assert.equal(await store.meter(ref, key, leases[3], spent), true);
    assert.equal((await store.read(ref, owner)).projection.usage.tokens, 300);
  });
}

test("long ledger: paged transfer, duplicate delivery, history extension and verified return", { timeout: 120000 }, async t => {
  const a = (await database(t, "sqlite")).store;
  const b = (await database(t, url ? "pg" : "sqlite")).store;
  const key = goalKey();
  const attempts = 512;
  await a.create(ref.tenantId, { ...spec, limits: { budget: attempts + 1 } }, key);
  const primary = await a.grant(ref, key, 1, "A", spec.criteria);
  const payload = Buffer.alloc(32768, 7);
  for (let i = 1; i <= attempts; i++) {
    const l = await a.claim(ref, primary, 1, "structure", 60000);
    payload.writeUInt32BE(i);
    await a.complete(ref, primary, l, i === attempts ? "pass" : "unknown", payload);
  }
  const start = await a.read(ref, key);
  assert.equal(start.seq, 1026);
  const delivered = await Promise.all([a.moveTo(ref, key, start.seq, b), a.moveTo(ref, key, start.seq, b)]);
  assert.deepEqual(delivered.sort(), [false, true]);
  assert.equal((await b.read(ref, key)).seq, start.seq + 2);
  for (const seq of [4, 16, 18, 512, 1024, 1026]) {
    const bytes = await b.evidence(ref, key, seq);
    assert.equal(bytes.readUInt32BE(), (seq - 2) / 2);
  }
  const next = await b.grant(ref, key, 1, "B", ["coverage"]);
  const l = await b.claim(ref, next, 1, "coverage", 30000);
  await b.complete(ref, next, l, "pass", proof);
  const reversed = Object.fromEntries(Object.entries(l).reverse());
  assert.equal(await b.complete(ref, next, reversed, "pass", proof), false);
  await b.approve(ref, key, 1, signed);
  const final = await b.read(ref, key);
  await b.moveTo(ref, key, final.seq, a);
  const restored = await a.read(ref, key);
  assert.deepEqual(restored.projection, final.projection);
  assert.equal(restored.projection.used, 513);
  assert.equal(restored.projection.status, "accepted");
  assert.ok(JSON.stringify(restored).length < 1500);
  assert.equal((await a.audit(ref, key)).entries.length, restored.seq);
  assert.deepEqual(await a.evidence(ref, key, final.seq), signed);
  t.diagnostic("1026 source records, 16 MiB evidence, " + restored.seq + " records after return");
});

test("claim racing a move cannot fork a goal; a rejected move leaves the winner's lease intact", async t => {
  const a = (await database(t, "sqlite")).store;
  const b = (await database(t, url ? "pg" : "sqlite")).store;
  const key = goalKey();
  await a.create(ref.tenantId, spec, key);
  const worker = await a.grant(ref, key, 1, "A", spec.criteria);
  const state = await a.read(ref, key);
  const [move, claim] = await Promise.allSettled([
    a.moveTo(ref, key, state.seq, b), a.claim(ref, worker, 1, "structure", 30000),
  ]);
  if (claim.status === "fulfilled") {
    assert.match(move.reason.message, /stale_sequence/);
    assert.deepEqual((await a.read(ref, key)).lease, claim.value);
    await assert.rejects(b.read(ref, key), /goal_not_found/);
    await a.moveTo(ref, key, (await a.read(ref, key)).seq, b);
    await assert.rejects(a.complete(ref, worker, claim.value, "pass", proof), /goal_moved/);
  } else {
    assert.match(claim.reason.message, /goal_moved/);
    assert.equal(move.value, true);
  }
  const active = await b.read(ref, key);
  assert.equal(active.lease, undefined);
  assert.deepEqual(active.grants, []);
  assert.equal(active.projection.used, claim.status === "fulfilled" ? 1 : 0);
  await b.audit(ref, key);
});

for (const kind of kinds) {
  test(kind + " / page and external range resume, corrupt source, lost PUT reply and independent audit", async t => {
    const dir = mkdtempSync(join(tmpdir(), "ds-goal-files-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const files = new LocalFsBlobStore(dir);
    const s3 = new S3BlobStore({ client: new MemoryS3Client(), bucket: "proof" });
    const size = 256 * 1024;
    const bytes = Buffer.alloc(3 * size + 71, 3);
    bytes[size] = 8;
    const blob = await files.put(ref.tenantId, bytes);
    const offsets = [];
    let fault = "", puts = 0;
    const source = await database(t, "sqlite", undefined, {
      async readRange(id, offset, limit) {
        offsets.push(offset);
        if (offset === 2 * size && fault === "partition") throw new Error("offline");
        const range = await files.readRange(id, offset, limit);
        if (fault === "damage") range.content[0] ^= 1;
        return range;
      },
    });
    const target = await database(t, kind, undefined, {
      async readRange(...args) {
        if (fault === "timeout") throw new Error("read_timeout");
        return s3.readRange(...args);
      },
      async put(...args) {
        puts++;
        const receipt = await s3.put(...args);
        if (fault === "lost") throw new Error("lost_reply");
        return receipt;
      },
    });
    const a = source.store, b = target.store, owner = goalKey();
    await a.create(ref.tenantId, spec, owner);
    const worker = await a.grant(ref, owner, 1, "A", spec.criteria);
    let lease = await a.claim(ref, worker, 1, "structure", 30000);
    for (let i = 0; i < 16; i++) lease = await a.renew(ref, worker, lease, 30000);
    const complete = value => a.complete(ref, worker, lease, "pass", value);
    await assert.rejects(complete({ ...blob, blob_ref: "blob://other/" + blob.sha256 }), /invalid_blob_reference/);
    assert.deepEqual(offsets, []);
    await assert.rejects(complete({ ...blob, byte_len: 2 }), /blob_length_mismatch/);
    await complete(blob);
    offsets.length = 0;
    assert.equal(await complete(blob), false);
    assert.deepEqual(offsets, []);
    const { seq } = await a.read(ref, owner);
    await assert.rejects(a.moveTo(ref, owner, seq, (await database(t, "sqlite")).store), /blob_store_required/);
    assert.equal((await a.read(ref, owner)).frozen, undefined);
    const db = target.pool ? null : new DatabaseSync(target.location);
    if (db) db.exec("CREATE TRIGGER fail_page BEFORE INSERT ON ds_goal_log_v1 WHEN new.seq=19 BEGIN SELECT RAISE(ABORT,'fail_page'); END");
    else await target.pool.query("ALTER TABLE ds_goal_log_v1 ADD CONSTRAINT fail_page CHECK(seq<>19)");
    await assert.rejects(a.moveTo(ref, owner, seq, b), /fail_page/);
    await assert.rejects(b.create(ref.tenantId, spec, owner), /transfer_pending/);
    await assert.rejects(b.transferProgress(ref, worker), /unauthorized/);
    assert.deepEqual(await b.transferProgress(ref, owner), { throughSeq: 16, stagedBlobBytes: 0 });
    if (db) {
      db.exec("DROP TRIGGER fail_page");
      db.close();
    } else await target.pool.query("ALTER TABLE ds_goal_log_v1 DROP CONSTRAINT fail_page");
    fault = "partition";
    await assert.rejects(a.moveTo(ref, owner, seq, b), /offline/);
    await assert.rejects(b.read(ref, owner), /goal_not_found/);
    const restarted = target.open();
    t.after(() => restarted.close?.());
    assert.deepEqual(await restarted.transferProgress(ref, owner), { throughSeq: seq + 1, stagedBlobBytes: 2 * size });
    offsets.length = 0;
    fault = "damage";
    await assert.rejects(a.moveTo(ref, owner, seq, restarted), /corrupt_source_chunk/);
    assert.deepEqual(offsets, [2 * size]);
    offsets.length = 0;
    fault = "lost";
    await assert.rejects(a.moveTo(ref, owner, seq, restarted), /lost_reply/);
    assert.deepEqual(offsets, [2 * size, 3 * size]);
    assert.equal((await restarted.transferProgress(ref, owner)).stagedBlobBytes, bytes.length);
    await assert.rejects(restarted.read(ref, owner), /goal_not_found/);
    fault = "timeout";
    await assert.rejects(a.moveTo(ref, owner, seq, restarted), /read_timeout/);
    assert.equal(puts, 1);
    fault = "partition";
    offsets.length = 0;
    assert.equal(await a.moveTo(ref, owner, seq, restarted), true);
    assert.equal(await a.moveTo(ref, owner, seq, b), false);
    assert.equal(puts, 1);
    assert.deepEqual(offsets, []);
    assert.equal(await b.transferProgress(ref, owner), null);
    assert.deepEqual(await b.evidence(ref, owner, seq), bytes);
    assert.equal((await b.audit(ref, owner)).entries[seq - 1].blob.parts.length, 4);
    await s3.delete(blob.blob_ref);
    await assert.rejects(b.audit(ref, owner), /not found/);
  });

  test(kind + " / committed effect survives lease loss and move, unknown intent requires reconciliation", async t => {
    let now = begin;
    const origin = await database(t, kind, () => now);
    const a = origin.store;
    const b = (await database(t, "sqlite", () => now)).store;
    const owner = goalKey();
    const journal = origin.pool ? new PostgresAgentStore(origin.pool) : SqliteAgentStore.open(origin.location + ".effects");
    if (origin.pool) await journal.migrate();
    await a.create(ref.tenantId, spec, owner);
    const key = await a.grant(ref, owner, 1, "A", spec.criteria);
    const first = await a.claim(ref, key, 1, "structure", 50);
    let dispatched = 0;
    const execute = async id => ({ id, count: ++dispatched });
    const send = () => a.runEffect(ref, key, first, journal, "submit", proof, execute);
    const results = await Promise.allSettled([send(), send()]);
    const success = results.find(r => r.status === "fulfilled");
    assert.ok(success);
    assert.equal(dispatched, 1);
    await assert.rejects(a.runEffect(ref, key, first, journal, "submit", signed, execute), /effect_conflict/);
    now += 50;
    await assert.rejects(send(), /stale_lease/);
    await a.moveTo(ref, owner, (await a.read(ref, owner)).seq, b);
    const backup = await b.grant(ref, owner, 1, "B", spec.criteria);
    const next = await b.claim(ref, backup, 1, "structure", 100);
    await assert.rejects(b.runEffect(ref, backup, next, SqliteAgentStore.openInMemory(), "submit", proof, execute),
      /effect_reconciliation_required/);
    assert.deepEqual(await b.runEffect(ref, backup, next, journal, "submit", proof, execute), success.value);
    assert.equal(dispatched, 1);
    await b.complete(ref, backup, next, "pass", proof);
    const third = await b.claim(ref, backup, 1, "coverage", 100);
    let runId;
    await assert.rejects(b.runEffect(ref, backup, third, journal, "submit", proof, async id => {
      dispatched++;
      runId = id;
      throw new Error("connection_lost");
    }), /connection_lost/);
    now += 100;
    const fourth = await b.claim(ref, backup, 1, "coverage", 100);
    const recover = () => b.runEffect(ref, backup, fourth, journal, "submit", proof, execute);
    await assert.rejects(recover(), /effect_reconciliation_required/);
    await journal.finishToolEffect({ tenant_id: ref.tenantId, run_id: runId, call_id: "effect", status: "committed",
      result_envelope_json: { verified: true }, lease: null, now_ms: Date.now() });
    assert.deepEqual(await recover(), { verified: true });
    assert.equal(dispatched, 2);
    await b.complete(ref, backup, fourth, "pass", proof);
    await assert.rejects(recover(), /stale_lease/);
    assert.equal((await b.audit(ref, owner)).entries.filter(e => e.kind === "effect_intent").length, 2);
  });
}

test("revocation during external I/O fences both evidence submission and irreversible dispatch", async t => {
  const blobs = new S3BlobStore({ client: new MemoryS3Client(), bucket: "source" });
  const blob = await blobs.put(ref.tenantId, proof);
  const owner = goalKey();
  async function revoke() {
    const { grantSeq, host } = (await store.read(ref, owner)).grants[0];
    await store.revoke(ref, owner, 1, host, grantSeq);
  }
  const { store } = await database(t, "sqlite", undefined, {
    async readRange(...args) {
      await revoke();
      return blobs.readRange(...args);
    },
  });
  await store.create(ref.tenantId, spec, owner);
  const key = await store.grant(ref, owner, 1, "A", spec.criteria);
  const lease = await store.claim(ref, key, 1, "structure", 60000);
  await assert.rejects(store.complete(ref, key, lease, "pass", blob), /unauthorized/);
  const next = await store.grant(ref, owner, 1, "B", spec.criteria);
  const second = await store.claim(ref, next, 1, "structure", 60000);
  const journal = SqliteAgentStore.openInMemory();
  await assert.rejects(store.runEffect(ref, next, second, {
    async beginToolEffect(cmd) {
      const result = await journal.beginToolEffect(cmd);
      await revoke();
      return result;
    },
  }, "submit", proof, () => assert.fail("revoked host dispatched")), /unauthorized/);
  assert.deepEqual((await store.read(ref, owner)).projection.remaining, spec.criteria);
});

test("external sign-off survives transfer and verified audit detects destination corruption", async t => {
  const source = new S3BlobStore({ client: new MemoryS3Client(), bucket: "source" });
  const client = new MemoryS3Client();
  const dest = new S3BlobStore({ client, bucket: "destination" });
  const a = (await database(t, "sqlite", undefined, source)).store;
  const b = (await database(t, "sqlite", undefined, dest)).store;
  const owner = goalKey();
  await a.create(ref.tenantId, { ...spec, criteria: ["structure"] }, owner);
  const key = await a.grant(ref, owner, 1, "A", ["structure"]);
  const lease = await a.claim(ref, key, 1, "structure", 60000);
  await a.complete(ref, key, lease, "pass", proof);
  const signature = await source.put(ref.tenantId, signed);
  await a.approve(ref, owner, 1, signature);
  const { seq } = await a.read(ref, owner);
  await a.moveTo(ref, owner, seq, b);
  await source.delete(signature.blob_ref);
  assert.deepEqual(await b.evidence(ref, owner, seq), signed);
  await b.audit(ref, owner);
  client.inspectRaw("destination", dest.objectKeyFor(ref.tenantId, signature.sha256))[0] ^= 1;
  await assert.rejects(b.audit(ref, owner), /corrupt_blob/);
  await assert.rejects(b.evidence(ref, owner, seq), /corrupt_blob/);
});

for (const kind of kinds) {
  test(kind + " / history is bounded, owner-scoped, immutable across new writes and supports replay after handoff", async t => {
    const { store } = await database(t, kind);
    const owner = goalKey();
    await store.create(ref.tenantId, spec, owner);
    const a = await store.grant(ref, owner, 1, "A", spec.criteria);
    const lease = await store.claim(ref, a, 1, "structure", 60000);
    const usage = { tokens: 7, toolCalls: 1, durationMs: 12, costMicros: 456 };
    await store.complete(ref, a, lease, "pass", proof, usage);
    assert.equal(await store.complete(ref, a, lease, "pass", proof, usage), false);
    await assert.rejects(store.complete(ref, a, lease, "pass", proof, { ...usage, tokens: 5 }), /result_conflict/);
    await assert.rejects(store.changes(ref, a), /unauthorized/);
    await assert.rejects(store.changes(ref, owner, { limit: 257 }), /invalid_cursor/);
    await assert.rejects(store.changes(ref, owner, { after: 30 }), /invalid_cursor/);
    await assert.rejects(store.changes(ref, owner, { through: 2, after: 3 }), /invalid_cursor/);
    const page = await store.changes(ref, owner, { limit: 2 });
    assert.equal(page.through, 4);
    assert.deepEqual(page.items.map(item => item.seq), [1, 2]);
    assert.ok(page.hasMore);
    await store.observe(ref, owner, 1, { tag: "v2" }, "round");
    await assert.rejects(store.claim(ref, a, 2, "structure", 60000), /unauthorized/);
    const tail = await store.changes(ref, owner, { after: page.next, through: page.through });
    assert.deepEqual(tail.items.map(item => item.seq), [3, 4]);
    assert.equal(tail.hasMore, false);
    assert.equal("bytes" in tail.items[1], false);
    assert.deepEqual(tail.items[1].events[0].action.usage, usage);
    const b = await store.grant(ref, owner, 2, "B", spec.criteria);
    const second = await store.claim(ref, b, 2, "coverage", 60000);
    await store.complete(ref, b, second, "pass", proof, usage);
    await store.observe(ref, owner, 2, { tag: "v2", fixed: true }, "observation");
    const state = await store.read(ref, owner);
    assert.equal(state.projection.used, 2);
    assert.deepEqual(state.projection.usage, { tokens: 14, toolCalls: 2, durationMs: 24, costMicros: 912 });
    assert.deepEqual(state.projection.cycle, { revision: 1, round: 2, observation: 2 });
    assert.deepEqual(state.projection.passed, {});
    const other = (await database(t, "sqlite")).store;
    await store.moveTo(ref, owner, state.seq, other);
    const recovered = await other.changes(ref, owner, { after: 2, through: 4 });
    assert.deepEqual(recovered, tail);
    assert.deepEqual(replayGoal((await other.audit(ref, owner)).ledger), state.projection);
    await other.revise(ref, owner, 3, { tag: "edited" });
    assert.deepEqual((await other.read(ref, owner)).projection.cycle, { revision: 2, round: 1, observation: 1 });
  });
}

test("10,003 actual ledger records: checkpoint reads skip the log, cursor reads select only the requested range", async t => {
  const store = new SqliteGoalStore(":memory:", { clock: () => begin });
  t.after(() => store.close());
  await store.migrate();
  const owner = goalKey();
  await store.create(ref.tenantId, spec, owner);
  const worker = await store.grant(ref, owner, 1, "A", spec.criteria);
  let lease = await store.claim(ref, worker, 1, "structure", 1000);
  for (let i = 0; i < 10000; i++) lease = await store.renew(ref, worker, lease, 2000 + i);
  const queries = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(sql) {
    if (sql.includes("ds_goal_log_v1")) queries.push(sql);
    return prepare.call(this, sql);
  });
  assert.equal((await store.read(ref, owner)).seq, 10003);
  assert.equal(queries.length, 0);
  const page = await store.changes(ref, owner, { after: 10000 });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /seq>=\? AND seq<=\?/);
  assert.doesNotMatch(queries[0], /bytes/);
  assert.deepEqual(page.items.map(item => item.seq), [10001, 10002, 10003]);
  assert.equal((await store.changes(ref, owner, { after: page.next })).items.length, 0);
  assert.equal(queries.length, 1);
});
