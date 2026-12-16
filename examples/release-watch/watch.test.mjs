import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { delegate, openWatch, propose } from "./dist/watch.js";

const intent = "持续核对 DeepStrike 每次发布的中英文安装页";
const terms = { owner: "Lin", approval: "automatic", budget: 16 };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function start(t, changes = {}) {
  const draft = propose(intent, { ...terms, ...changes });
  return delegate(directory(t), draft, draft.fingerprint);
}
function event(seq, zh = "0.3.4", en = "0.3.4", tag = "v0.3.4") {
  return { seq, tag, en, zh };
}

test("clarify before creating work and bind confirmation to actual terms", t => {
  const dir = directory(t);
  const vague = propose("帮我盯着 DeepStrike 的发布");
  assert.equal(vague.questions.length, 4);
  assert.throws(() => delegate(dir, vague, ""), /clarification_required/);
  assert.ok(propose(intent + "并自动部署", terms).questions.length);
  assert.ok(propose(intent, { ...terms, budget: -1 }).questions.length);
  const draft = propose(intent, terms);
  assert.throws(() => delegate(dir, draft, "yes"), /confirmation_required/);
  draft.contract.budget++;
  assert.throws(() => delegate(dir, draft, draft.fingerprint), /confirmation_required/);
  assert.equal(existsSync(join(dir, "watch.sqlite")), false);
});

test("CLI confirmation, replay, same-tag drift, conflict, gap and cancellation across processes", t => {
  const dir = directory(t);
  const json = value => {
    const path = join(dir, "input.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const call = (...args) => JSON.parse(execFileSync(process.execPath, ["dist/cli.js", ...args],
    { encoding: "utf8", stdio: "pipe", cwd: new URL(".", import.meta.url) }));
  const file = json({ intent, ...terms });
  const { fingerprint } = call("propose", file);
  assert.equal(call("confirm", dir, file, fingerprint).used, 0);
  assert.equal(call("observe", dir, json(event(1))).current, "accepted");
  assert.equal(call("observe", dir, json(event(1))).used, 2);
  assert.throws(() => call("observe", dir, json(event(1, null))), /event_conflict/);
  assert.throws(() => call("observe", dir, json(event(3))), /sequence_gap/);
  const drift = call("observe", dir, json(event(2, "0.3.3")));
  assert.match(drift.notice, /zh/);
  assert.equal(drift.current, "waiting");
  assert.equal(call("observe", dir, json(event(1))).notice, undefined);
  assert.equal(call("status", dir).used, 4);
  call("cancel", dir);
  assert.throws(() => call("observe", dir, json(event(3))), /cancelled/);
  assert.equal(call("status", dir).status, "cancelled");
});

test("same problem is visible but silent, recovery resets alerts and changes never inherit acceptance", async t => {
  const work = start(t);
  const first = await work.observe(event(1, "0.3.3"));
  assert.ok(first.notice);
  const second = await work.observe(event(2, "0.3.3"));
  assert.equal(second.notice, undefined);
  assert.equal(second.alert, first.alert);
  assert.deepEqual(second.rounds[1].checks, ["zh"]);
  const fixed = await work.observe(event(3));
  assert.equal(fixed.alert, undefined);
  assert.equal(fixed.current, "accepted");
  assert.deepEqual(fixed.rounds[2].checks, ["zh", "en"]);
  const again = await work.observe(event(4, "0.3.3"));
  assert.equal(again.prompts, 2);
  assert.equal(again.notice, first.notice);
  const switched = await work.observe(event(5, "0.3.4", "0.3.3"));
  assert.match(switched.notice, /en/);
  assert.equal(switched.lastFailure, "en");
  const unknown = await work.observe(event(6, "0.3.4", null));
  assert.match(unknown.notice, /缺少观测/);
  assert.equal(unknown.current, "waiting");
});

test("manual decisions remain visible every round and stale signatures are rejected", async t => {
  const work = start(t, { approval: "manual" });
  const first = await work.observe(event(1));
  assert.equal(first.current, "awaiting_approval");
  assert.match(first.notice, /签收/);
  const next = await work.observe(event(2));
  assert.match(next.notice, /第 2 轮/);
  await assert.rejects(work.approve(1, "Lin"), /stale_version/);
  await assert.rejects(work.approve(2, "Sam"), /wrong_owner/);
  assert.equal((await work.approve(2, "Lin")).current, "accepted");
  assert.equal((await work.status()).alert, undefined);
  await work.cancel();
  await assert.rejects(work.observe(event(3)), /cancelled/);
});

test("overall budget cannot reset at revision, acceptance or a duplicate event", async t => {
  const work = start(t, { budget: 3 });
  await work.observe(event(1));
  const partial = await work.observe(event(2));
  assert.equal(partial.status, "budget_exhausted");
  assert.match(partial.notice, /预算/);
  assert.deepEqual(partial.rounds[1].checks, ["en"]);
  assert.equal((await work.observe(event(2))).notice, undefined);
  await assert.rejects(work.observe(event(3)), /budget_exhausted/);
  assert.equal((await work.status()).used, 3);
});

test("controlled comparison uses new observations, never a cached pass", async t => {
  const fixed = start(t, { ordering: "fixed" });
  const history = start(t);
  const stream = [event(1, "0.3.3", "0.3.3", "v0.3.3"), event(2, "0.3.3"), event(3, "0.3.3"), event(4),
    event(5, "0.3.4", "0.3.5", "v0.3.5"), event(6, "0.3.5", "0.3.5", "v0.3.5")];
  for (const snapshot of stream) {
    const a = await fixed.observe(snapshot);
    const b = await history.observe(snapshot);
    assert.equal(a.current, b.current);
    assert.equal(a.alert, b.alert);
  }
  assert.equal((await fixed.status()).used, 12);
  assert.equal((await history.status()).used, 10);
  assert.equal((await history.status()).prompts, 2);
});

test("a changed failure pattern can cost more, but history cannot authorize a pass", async t => {
  const fixed = start(t, { ordering: "fixed" });
  const history = start(t);
  for (const work of [fixed, history]) {
    await work.observe(event(1, "0.3.3"));
    const report = await work.observe(event(2, "0.3.4", "0.3.3"));
    assert.equal(report.current, "waiting");
    assert.match(report.alert, /en/);
  }
  assert.equal((await history.status()).used, 4);
  assert.equal((await fixed.status()).used, 3);
});

test("a missing ledger cannot silently replenish a confirmed budget", async t => {
  const dir = directory(t);
  const draft = propose(intent, terms);
  const work = delegate(dir, draft, draft.fingerprint);
  await work.observe(event(1));
  rmSync(join(dir, "goals.sqlite"));
  await assert.rejects(openWatch(dir).observe(event(1)), /missing_goal_ledger/);
});

test("goal commit survives a failed view transaction and the recovered decision survives a lost Outbox response", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { SqliteAgentStore } = await import("@deepstrike/sdk");
  const dir = directory(t);
  const draft = propose(intent, { ...terms, approval: "manual" });
  const work = delegate(dir, draft, draft.fingerprint);
  await work.status();
  const db = new DatabaseSync(join(dir, "watch.sqlite"));
  db.exec("CREATE TRIGGER crash BEFORE INSERT ON attention BEGIN SELECT RAISE(ABORT,'crash_before_notification'); END");
  await assert.rejects(work.observe(event(1)), /crash_before_notification/);
  db.exec("DROP TRIGGER crash");
  db.close();

  const resumed = openWatch(dir);
  const state = await resumed.status();
  assert.equal(state.current, "awaiting_approval");
  assert.equal(state.used, 2);
  assert.match(state.pending.body, /签收/);
  const { id } = state.pending;
  // The decision queue ID, rebuilt identically after the view transaction rolled back.
  assert.equal(id, JSON.stringify(["deepstrike-install", 1, "sign_off", "goal"]));
  assert.equal((await resumed.observe(event(1))).pending.id, id);
  const outbox = SqliteAgentStore.open(join(dir, "outbox.sqlite"));
  await assert.rejects(resumed.forward({
    async enqueueOutbox(cmd) {
      await outbox.enqueueOutbox(cmd);
      throw new Error("lost_ack");
    },
  }, "Lin", "local"), /lost_ack/);
  const retried = await openWatch(dir).forward(outbox, "Lin", "local");
  assert.equal(retried.pending.forwarded, 1);
  const messages = await outbox.listOutbox("demo", "Lin");
  assert.equal(messages.filter(m => m.status === "queued").length, 1);
  assert.equal(messages[0].metadata_json.attentionId, id);
  const acknowledged = await resumed.acknowledge(id);
  assert.equal(acknowledged.pending.acknowledged, 1);
  assert.equal(acknowledged.current, "awaiting_approval");
  const next = await resumed.observe(event(2));
  assert.notEqual(next.pending.id, id);
  await assert.rejects(resumed.acknowledge(id), /stale_attention/);
  assert.equal((await resumed.approve(2, "Lin")).pending, undefined);
});

test("same-tag updates, new rounds and bounded history do not need a full audit", async t => {
  const { SqliteGoalStore } = await import("@deepstrike/sdk/goals/store");
  const work = start(t, { budget: 80 });
  t.mock.method(SqliteGoalStore.prototype, "audit", () => assert.fail("full replay on hot path"));
  await work.observe(event(1));
  const updated = await work.observe(event(2));
  assert.deepEqual(updated.cycle, { revision: 1, round: 1, observation: 2 });
  for (let seq = 3; seq <= 24; seq++)
    await work.observe(event(seq, "0.3.5", "0.3.5", "v0.3.5"));
  const state = await work.status();
  assert.deepEqual(state.cycle, { revision: 1, round: 2, observation: 22 });
  assert.equal(state.seq, 24);
  assert.equal(state.rounds.length, 16);
  assert.deepEqual((await work.history(0, 2)).map(r => r.snapshot.seq), [1, 2]);
  assert.equal((await work.observe(event(1))).used, 48);
  await assert.rejects(work.observe(event(1, null)), /event_conflict/);
  await assert.rejects(work.history(-1), /invalid_cursor/);
});

test("a lagging page interrupts the owner for an issue; only an approved issue is filed", async t => {
  const { readFileSync: read, statSync } = await import("node:fs");
  const dir = directory(t);
  const draft = propose(intent, { ...terms, report: "issue" });
  const work = delegate(dir, draft, draft.fingerprint);
  assert.equal(statSync(join(dir, "owner.json")).mode & 0o777, 0o600);
  const asked = await work.observe(event(1, "0.3.3"));
  assert.match(asked.notice, /请批准提交 issue：v0\.3\.4 zh 安装页显示 0\.3\.3/);
  assert.equal(asked.waiting, true);
  assert.equal(asked.pending.id, JSON.parse(asked.pending.id) && asked.pending.id);
  assert.equal(JSON.parse(asked.pending.id)[2], "approve_calls");
  assert.deepEqual(asked.attention, { interrupts: 1, digests: 0 });
  // Redelivery while the owner decides changes nothing.
  assert.equal((await openWatch(dir).observe(event(1, "0.3.3"))).used, 2);
  await assert.rejects(work.decide(true, "Sam"), /wrong_owner/);
  const filed = await openWatch(dir).decide(true, "Lin");
  assert.equal(filed.waiting, false);
  assert.match(filed.alert, /zh 安装页 0\.3\.3/);
  assert.deepEqual(read(join(dir, "issues.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l).title),
    ["v0.3.4 zh 安装页显示 0.3.3"]);
  await assert.rejects(work.decide(true, "Lin"), /no_pending_issue/);

  const second = await work.observe(event(2, "0.3.3"));
  assert.equal(second.waiting, true);
  const denied = await work.decide(false, "Lin");
  assert.equal(denied.waiting, false);
  assert.equal(read(join(dir, "issues.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("the view database is disposable: delete it and the ledger restores terms, progress and decisions", async t => {
  const { writeFileSync: write, readFileSync: read } = await import("node:fs");
  const dir = directory(t);
  const draft = propose(intent, { ...terms, approval: "manual" });
  const work = delegate(dir, draft, draft.fingerprint);
  await work.observe(event(1, "0.3.3"));
  const before = await work.observe(event(2));
  rmSync(join(dir, "watch.sqlite"));
  const after = await openWatch(dir).status();
  for (const field of ["terms", "current", "seq", "used", "alert", "cycle", "attention"])
    assert.deepEqual(after[field], before[field], field);
  assert.deepEqual(after.rounds.map(r => [r.snapshot.seq, r.checks, r.issue ?? null]),
    before.rounds.map(r => [r.snapshot.seq, r.checks, r.issue ?? null]));
  assert.equal(after.pending.id, before.pending.id);
  // Once issued, the ledger alone holds the terms: an edited owner copy changes nothing.
  const tamper = path => {
    const owner = JSON.parse(read(path, "utf8"));
    owner.terms.budget.attempts = 99;
    write(path, JSON.stringify(owner));
  };
  tamper(join(dir, "owner.json"));
  assert.equal((await openWatch(dir).status()).terms.budget, 16);
  // Before issuance, an edited copy no longer matches the digest the owner confirmed.
  const fresh = directory(t);
  delegate(fresh, draft, draft.fingerprint);
  tamper(join(fresh, "owner.json"));
  await assert.rejects(openWatch(fresh).observe(event(1)), /terms_mismatch/);
});

test("cancel while an issue awaits approval closes the run in the same command; the approval can no longer land", async t => {
  const { SqliteAgentStore } = await import("@deepstrike/sdk");
  const dir = directory(t);
  const draft = propose(intent, { ...terms, report: "issue" });
  const work = delegate(dir, draft, draft.fingerprint);
  const asked = await work.observe(event(1, "0.3.3"));
  const suspensionId = JSON.parse(asked.pending.id)[3];
  const cancelled = await work.cancel();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.current, "cancelled");
  assert.equal(await SqliteAgentStore.open(join(dir, "agents.sqlite")).loadSuspension("demo", suspensionId), null);
  await assert.rejects(work.decide(true, "Lin"), /cancelled/);
  assert.equal(existsSync(join(dir, "issues.jsonl")), false);
});

test("cancelling after an accepted round records the stop in the ledger", async t => {
  const work = start(t);
  assert.equal((await work.observe(event(1))).current, "accepted");
  const stopped = await work.cancel();
  assert.equal(stopped.current, "cancelled");
  assert.equal(stopped.seq, 1);
  assert.deepEqual(stopped.rounds[0].checks, ["en", "zh"]);
});
