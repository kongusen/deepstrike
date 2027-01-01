// PostgresAgentStore on a real PostgreSQL. Set DEEPSTRIKE_PG_URL to run it, for example
//   docker run -d -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16-alpine
//   DEEPSTRIKE_PG_URL=postgres://postgres:pw@127.0.0.1:5432/postgres node --test packages/store-postgres/tests/conformance.test.mjs
// Each test works in its own schema.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { checkOutboxReceipts } from "./delivery.mjs";
import * as sdk from "../../../sdks/typescript/dist/index.js";
import { checkInboxClaims } from "./inbox_claims.mjs";
import { checkChildAuthority, checkDelegationRecovery, checkExecutionCapacity, checkParentLease, checkTokenReservations } from "./child_authority.mjs";
import {
  AesGcmEnvelopeCodec, DatabaseServiceHandler, getPgInitSql, PostgresAgentStore, RemoteRpcAgentStore, StaleLeaseError,
} from "../dist/index.js";

const url = process.env.DEEPSTRIKE_PG_URL;
const skip = url ? false : "set DEEPSTRIKE_PG_URL to run the PostgreSQL conformance tests";
const pools = [];

async function freshSchema() {
  const schema = `c_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 10 });
  pools.push(pool);
  return { schema, pool };
}

async function pgStore(opts = {}) {
  const { schema, pool } = await freshSchema();
  const store = new PostgresAgentStore(pool, { notifyOnPush: false, ...opts });
  await store.migrate();
  return { store, pool, schema };
}

test("PostgreSQL persists one encoded decision chain across replicas and detects truncation", { skip }, async () => {
  const codec = new AesGcmEnvelopeCodec({ keyId: "trace", key: randomBytes(32) });
  const { pool, store } = await pgStore({ codec });
  const second = new PostgresAgentStore(pool, { codec });
  const frames = JSON.parse(readFileSync(new URL("../../../fixtures/model_decisions.json", import.meta.url)));
  const scope = { tenant_id: "default", agent_id: "review", run_id: "trace" };
  const event = { ...scope, kind: "model", data: frames[0] };
  const load = () => second.loadDecisionTrace("default", "review", "trace");
  assert.equal(await load(), null);
  const broken = new PostgresAgentStore(pool, {
    codec: {
      name: "fault", decode: input => codec.decode(input),
      encode(input) {
        if (JSON.parse(input).state) throw new Error("head failed");
        return codec.encode(input);
      },
    },
  });
  await assert.rejects(broken.appendDecision(event), /head failed/);
  assert.equal(await load(), null);
  await Promise.all([store.appendDecision(event), second.appendDecision(event)]);
  await second.migrate();
  const res = await pool.query("SELECT event_blob FROM decision_events");
  assert.equal(res.rowCount, 1);
  assert.equal(res.rows[0].event_blob.includes("system_stable"), false);
  const result = content => ({ ...scope, kind: "tool_results", data: {
    effect_id: "eff-2", results: [{ kind: "inline", call_id: "a", content, is_error: false }],
  } });
  const race = await Promise.allSettled([store.appendDecision(result("found")), second.appendDecision(result("other"))]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.match(race.find(r => r.status === "rejected").reason.message, /decision_event_conflict/);
  await store.appendDecision({ ...scope, kind: "model", data: frames[1] });
  await second.appendDecision(event);
  const trace = await load();
  assert.equal(trace.count, 3);
  assert.deepEqual(trace.events.map(e => e.event.kind), ["model", "tool_results", "model"]);
  assert.equal(trace.digest, trace.events.at(-1).digest);
  assert.equal(await second.loadDecisionTrace("default", "other", "trace"), null);
  await pool.query("DELETE FROM decision_events WHERE seq=3");
  await assert.rejects(load(), /decision_trace_mismatch/);
  await assert.rejects(store.appendDecision(event), /decision_trace_mismatch/);
  await pool.query("DELETE FROM decision_heads");
  await assert.rejects(load(), /decision_trace_mismatch/);
});

test("parallel model followups share one admission limit and preserve host timers", { skip }, async () => {
  const { store } = await pgStore({ timerLimits: { max_active_followups: 1, min_followup_delay_ms: 1 } });
  const timer = (name, created_by = "model") => store.upsertTimer({
    tenant_id: "t", agent_id: "a", name, kind: "followup", next_fire_at_ms: 100,
    timezone: "UTC", missed_policy: "coalesce", payload_json: {}, created_by, now_ms: 1,
  });
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => timer(String(i))));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  for (const r of results) if (r.status === "rejected") assert.match(r.reason.message, /quota exceeded/);
  const [active] = await store.listTimers("t", "a");
  await timer(active.name);
  assert.equal(await store.cancelFollowup("t", "a", active.name, 2), true);
  await timer("host", "host");
  await assert.rejects(timer("host"), /own follow-up timers/);
  assert.equal(await store.cancelFollowup("t", "a", "host", 3), false);
  assert.equal(await store.cancelTimer("t", "a", "host", 4), true);
});

test("PostgreSQL rejects stale outbox receipts after takeover and immediate retry", { skip }, async () => {
  const { store } = await pgStore();
  await checkOutboxReceipts(store);
});

test("PostgreSQL RPC rolls back the mutation when receipt encoding fails", { skip }, async () => {
  const codec = new AesGcmEnvelopeCodec({ keyId: "receipt", key: randomBytes(32) });
  const { pool, store } = await pgStore({ codec });
  const broken = new PostgresAgentStore(pool, {
    codec: { name: "fault", encode() { throw new Error("simulated receipt failure"); }, decode: b => b },
  });
  const client = backend => {
    const handler = new DatabaseServiceHandler({ store: backend });
    return new RemoteRpcAgentStore({ transport: req => handler.handleRpc(req), idempotencyKey: () => "operation-1" });
  };
  const failure = client(broken);
  const inbox = { tenant_id: "t", agent_id: "a", source: "user", kind: "event", payload_json: {},
    available_at_ms: 100, now_ms: 100 };
  const skill = { tenant_id: "t", scope_id: "a", name: "writer", description: "secret text",
    body_markdown: "secret text", allowed_tools: [], lease_turns: 5, now_ms: 100 };
  // Both methods that open a transaction and ordinary single queries must roll back.
  await assert.rejects(failure.pushInbox(inbox), /simulated receipt failure/);
  await assert.rejects(failure.upsertSkill(skill), /simulated receipt failure/);
  for (const table of ["inbox_events", "skill_documents", "rpc_receipts"]) {
    assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount, 0);
  }
  const success = client(store);
  const committed = await success.pushInbox(inbox);
  const doc = await success.upsertSkill(skill);
  await store.migrate();
  const restarted = client(new PostgresAgentStore(pool, { codec }));
  assert.deepEqual(await restarted.pushInbox(inbox), committed);
  assert.deepEqual(await restarted.upsertSkill(skill), doc);
  assert.equal((await pool.query("SELECT * FROM inbox_events")).rowCount, 1);
  assert.equal(Number((await pool.query("SELECT revision FROM skill_documents")).rows[0].revision), 1);
  const receipts = await pool.query("SELECT * FROM rpc_receipts");
  assert.equal(receipts.rowCount, 2);
  for (const row of receipts.rows) {
    assert.match(row.key_hash, /^[0-9a-f]{64}$/);
    assert.ok(!row.response_blob.includes("secret text"));
    assert.ok(!row.response_blob.includes(committed.event_id));
  }
});

test("PostgreSQL RPC skips idle poll receipts and refuses expired batches without renewing", { skip }, async () => {
  const { store, pool } = await pgStore();
  const handler = new DatabaseServiceHandler({ store });
  const remote = new RemoteRpcAgentStore({ transport: req => handler.handleRpc(req) });
  const scope = { tenant_id: "t", agent_id: "a" };
  const claim = { ...scope, now_ms: 100, worker_id: "worker", lease_ms: 30_000 };
  assert.equal(await remote.claimNextWakeup(claim), null);
  assert.equal(await remote.claimNextReadyWakeup({ ...claim, agent_ids: ["a"] }), null);
  assert.deepEqual(await remote.claimDueOutbox({ ...scope, limit: 10, now_ms: 100 }), []);
  assert.deepEqual(await remote.pollDueTimers(100), []);
  assert.deepEqual(await remote.pollExpiredSuspensions(100, "t"), []);
  assert.equal((await pool.query("SELECT * FROM rpc_receipts")).rowCount, 0);

  await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {}, now_ms: 100, available_at_ms: 1 });
  const request = { method: "POST", path: "/v1/store/claimNextWakeup", headers: { "x-idempotency-key": "a" }, body: claim };
  const first = await handler.handleRpc(request);
  assert.equal(first.status, 200);
  await pool.query("UPDATE rpc_receipts SET created_at_ms = created_at_ms - 30000");
  assert.equal((await handler.handleRpc(request)).body.code, "stale_lease");
  const lease = await pool.query("SELECT lease_expires_at FROM agent_leases");
  assert.equal(Number(lease.rows[0].lease_expires_at), first.body.result.lease.expires_at_ms);
});

test.after(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

// A real kernel snapshot, from a run that suspends on approval.
async function realSnapshot() {
  const deploy = sdk.tool({ name: "deploy", description: "d", sideEffect: "write_irreversible", execute: async () => "ok" });
  const agent = sdk.defineAgent({
    id: "snap",
    model: new sdk.ReplayProvider([{ content: "", tool_calls: [{ id: "c1", name: "deploy", arguments: {} }] }]),
    tools: [deploy],
    governance: { default_action: "allow", rules: [{ tool_pattern: "deploy", action: "defer" }] },
  });
  return (await sdk.runAgent(agent, "deploy")).snapshot;
}

const T = "t1";
const policy = { quiet_hours: null, max_per_day: 5, max_per_hour: 2, dedupe_window_ms: 60_000, default_batch_key: "daily" };

/** The same calls against any AgentStore; returns each step's result or error message. */
async function scenario(store, snapshot, dirs) {
  const log = [];
  const ctx = {};
  const step = async (name, fn) => {
    try {
      log.push([name, { ok: (await fn()) ?? null }]);
    } catch (err) {
      log.push([name, { error: String(err?.message ?? err) }]);
    }
  };
  const push = (o) =>
    store.pushInbox({ tenant_id: T, agent_id: "a1", source: "user", kind: "event", payload_json: { goal: "g" }, available_at_ms: 1000, now_ms: 1000, ...o });
  const claim = (agent, worker, now, lease_ms = 30_000) =>
    store.claimNextWakeup({ tenant_id: T, agent_id: agent, worker_id: worker, lease_ms, now_ms: now });
  const ids = (b) => [b.primary.id, ...b.coalesced_items.map((c) => c.id)];

  // Inbox, leases, coalescing, fencing
  await step("push e1 dedupe", () => push({ dedupe_key: "d1", priority: 50 }));
  await step("push e1 dup", () => push({ dedupe_key: "d1", priority: 50 }));
  await step("push e2 coalesce lo", () => push({ coalesce_key: "c1", priority: 10, payload_json: { goal: "c-lo" } }));
  await step("push e3 coalesce hi", () => push({ coalesce_key: "c1", priority: 90, payload_json: { goal: "c-hi" } }));
  await step("push e4 future", () => push({ available_at_ms: 50_000, payload_json: { goal: "later" } }));
  for (const n of [1, 2, 3]) await step(`push fifo ${n}`, () => push({ priority: 40, payload_json: { goal: `fifo-${n}` } }));
  await step("claim lease_ms 0", () => claim("a1", "w1", 1100, 0));
  await step("claim w1", async () => (ctx.b1 = await claim("a1", "w1", 1100)));
  await step("claim w2 while held", () => claim("a1", "w2", 1200));
  await step("claim w1 again while held", () => claim("a1", "w1", 1200));
  await step("renew ok", async () => (ctx.l1 = await store.renewLease({ lease: ctx.b1.lease, extend_ms: 30_000, now_ms: 2000 })));
  await step("renew wrong worker", () => store.renewLease({ lease: { ...ctx.l1, worker_id: "w9" }, extend_ms: 30_000, now_ms: 2100 }));
  await step("renew wrong generation", () => store.renewLease({ lease: { ...ctx.l1, generation: 7 }, extend_ms: 30_000, now_ms: 2100 }));
  await step("renew expired", () => store.renewLease({ lease: ctx.l1, extend_ms: 30_000, now_ms: 40_000 }));
  await step("nack expired lease", () => store.nackWakeup({ lease: ctx.l1, event_ids: [ctx.b1.primary.id], error: "boom", retry_after_ms: 100, release_lease: true, now_ms: 40_000 }));
  await step("claim w2 after expiry", async () => (ctx.b2 = await claim("a1", "w2", 40_001)));
  await step("ack stale gen (w1)", () => store.ackWakeup({ lease: ctx.l1, event_ids: [ctx.b1.primary.id], release_lease: true, now_ms: 40_002 }));
  await step("nack w2", () => store.nackWakeup({ lease: ctx.b2.lease, event_ids: ids(ctx.b2), error: "retry me", retry_after_ms: 1000, release_lease: true, now_ms: 40_010 }));
  await step("renew released lease", () => store.renewLease({ lease: ctx.b2.lease, extend_ms: 1000, now_ms: 40_011 }));
  await step("claim before the retry delay", async () => (ctx.early = await claim("a1", "w3", 40_500)));
  await step("ack early claim", () => store.ackWakeup({ lease: ctx.early.lease, event_ids: ids(ctx.early), release_lease: true, now_ms: 40_600 }));
  await step("claim ready none", () => store.claimNextReadyWakeup({ tenant_id: T, agent_ids: [], worker_id: "w3", lease_ms: 30_000, now_ms: 41_100 }));
  await step("claim ready a1,a2", async () => (ctx.b3 = await store.claimNextReadyWakeup({ tenant_id: T, agent_ids: ["a1", "a2"], worker_id: "w3", lease_ms: 30_000, now_ms: 41_100 })));
  await step("ack w3", () => store.ackWakeup({ lease: ctx.b3.lease, event_ids: ids(ctx.b3), release_lease: true, now_ms: 41_200 }));
  for (let i = 0; i < 6; i++) {
    await step(`drain claim ${i}`, async () => {
      const b = await claim("a1", "w4", 60_000 + i);
      if (b) await store.ackWakeup({ lease: b.lease, event_ids: ids(b), release_lease: true, now_ms: 60_000 + i });
      return b && { goal: b.primary.payload_json, coalesced: b.coalesced_items.length, attempts: b.primary.attempts, gen: b.lease.generation };
    });
  }
  // Explicit trigger_trust + coalescing cap parity
  await step("push untrusted default", () => push({ agent_id: "a_cap", source: "slack_hook", payload_json: { n: 1 } }));
  await step("push invalid trust [error-only]", () => push({ agent_id: "a_cap", source: "user", trigger_trust: "bogus", payload_json: {} }));
  for (let i = 0; i < 4; i++) {
    await step(`push cap ${i}`, () => push({ agent_id: "a_cap", source: "user", trigger_trust: "trusted", coalesce_key: "capk", payload_json: { i }, now_ms: 70_000 + i }));
  }
  await step("claim cap 2", async () => {
    const b = await store.claimNextWakeup({ tenant_id: T, agent_id: "a_cap", worker_id: "wc", lease_ms: 1000, now_ms: 71_000, max_coalesced_events: 2 });
    if (b) await store.ackWakeup({ lease: b.lease, event_ids: ids(b), release_lease: true, now_ms: 71_001 });
    return b && { trust: b.primary.trigger_trust, count: b.coalesced_count };
  });
  await step("claim cap rest", async () => {
    const b = await store.claimNextWakeup({ tenant_id: T, agent_id: "a_cap", worker_id: "wc", lease_ms: 1000, now_ms: 71_002, max_coalesced_events: 10 });
    if (b) await store.ackWakeup({ lease: b.lease, event_ids: ids(b), release_lease: true, now_ms: 71_003 });
    return b && { trust: b.primary.trigger_trust, count: b.coalesced_count };
  });
  await step("claim cap untrusted", async () => {
    const b = await store.claimNextWakeup({ tenant_id: T, agent_id: "a_cap", worker_id: "wc", lease_ms: 1000, now_ms: 71_004 });
    if (b) await store.ackWakeup({ lease: b.lease, event_ids: ids(b), release_lease: true, now_ms: 71_005 });
    return b && { trust: b.primary.trigger_trust, source: b.primary.source };
  });
  // Out of attempts: dead, after a nack and after a lease expiry.
  await step("push maxatt1", () => store.pushInbox({ tenant_id: T, agent_id: "a3", source: "s", kind: "k", payload_json: {}, max_attempts: 1, available_at_ms: 1, now_ms: 1 }));
  await step("claim maxatt1", async () => (ctx.b4 = await claim("a3", "w", 10, 1000)));
  await step("nack maxatt1", () => store.nackWakeup({ lease: ctx.b4.lease, event_ids: [ctx.b4.primary.id], error: "x", retry_after_ms: 0, release_lease: true, now_ms: 11 }));
  await step("claim dead", () => claim("a3", "w", 100, 1000));
  await step("push maxatt crash", () => store.pushInbox({ tenant_id: T, agent_id: "a3", source: "s", kind: "k", payload_json: { n: 2 }, max_attempts: 1, available_at_ms: 1, now_ms: 2 }));
  await step("claim then crash", () => claim("a3", "w", 200, 1000));
  await step("claim after crash", () => claim("a3", "w2", 5000, 1000));

  // Timers
  const timer = (o) =>
    store.upsertTimer({ tenant_id: T, agent_id: "a2", kind: "cron", name: "t", cron_expr: null, timezone: "UTC", next_fire_at_ms: null, missed_policy: "coalesce", payload_json: {}, created_by: "host", now_ms: 1000, ...o });
  await step("timer followup", () => timer({ kind: "followup", name: "f1", next_fire_at_ms: 3000, payload_json: { goal: "follow" } }));
  await step("timer followup by model", () => timer({ kind: "followup", name: "fm", next_fire_at_ms: 70_000, created_by: "model" }));
  await step("timer followup too soon", () => timer({ kind: "followup", name: "f2", next_fire_at_ms: 2000, created_by: "model" }));
  await step("timer followup no time", () => timer({ kind: "followup", name: "f3" }));
  await step("timer cron", () => timer({ name: "c1", cron_expr: "*/5 * * * *", payload_json: { goal: "cron" } }));
  await step("timer cron bad expr", () => timer({ name: "bad", cron_expr: "not a cron", missed_policy: "skip" }));
  await step("timer cron no expr", () => timer({ name: "bad2" }));
  await step("timer cron tz", () => timer({ name: "tz", cron_expr: "0 9 * * *", timezone: "+08:00", missed_policy: "skip" }));
  await step("timer cron explicit first fire", () => timer({ name: "first", cron_expr: "0 * * * *", next_fire_at_ms: 2500 }));
  await step("list timers", () => store.listTimers(T, "a2"));
  await step("poll due 4000", () => store.pollDueTimers(4000));
  await step("poll due 400000", () => store.pollDueTimers(400_000));
  await step("list timers after", () => store.listTimers(T, "a2"));
  await step("cancel f1", () => store.cancelTimer(T, "a2", "f1", 5000));
  await step("cancel c1", () => store.cancelTimer(T, "a2", "c1", 5000));
  await step("cancel missing", () => store.cancelTimer(T, "a2", "nope", 5000));
  await step("timer-fired inbox", async () => {
    const b = await claim("a2", "w", 500_000, 1000);
    return b && { source: b.primary.source, kind: b.primary.kind, payload: b.primary.payload_json, coalesced: b.coalesced_items.length };
  });

  // Run groups and memoization
  const group = (o) =>
    store.createRunGroup({ tenant_id: T, group_id: "g1", root_agent_id: "a1", max_total_runs: 3, max_concurrent: 1, max_spawn_depth: 2, max_total_tokens: 1000, max_total_cost_usd: null, tainted: false, now_ms: 1000, ...o });
  await step("group create", () => group());
  await step("group create dup [error-only]", () => group());
  await step("group create capped", () => group({ group_id: "g2", max_total_runs: 1, max_concurrent: 5, max_total_tokens: null, max_total_cost_usd: 0.5, tainted: true }));
  const slot = (run, o = {}) =>
    store.acquireGroupSlot({ tenant_id: T, group_id: "g1", run_id: run, agent_id: "a1", parent_run_id: null, spawn_depth: 1, parent_tainted: false, step_memo_key: "k1", input_digest: "dig1", now_ms: 1100, ...o });
  await step("slot r1", () => slot("r1"));
  await step("slot r2 concurrent", () => slot("r2", { step_memo_key: "k2" }));
  await step("slot depth too deep", () => slot("r3", { step_memo_key: "k3", spawn_depth: 5 }));
  await step("slot missing group", () => slot("r3", { group_id: "nope" }));
  await step("complete r1", () => store.completeRun({ tenant_id: T, run_id: "r1", status: "completed", output_json: { output: "R1" }, tokens_used: 400, cost_used_usd: 0.01, lease: null, acked_inbox_ids: [], now_ms: 1200 }));
  await step("slot r1 memo hit", () => slot("r1b"));
  await step("slot memo other digest", () => slot("r4", { input_digest: "dig2" }));
  await step("slot g2 tainted", () => slot("g2-a", { group_id: "g2", step_memo_key: null, input_digest: null }));
  await step("complete g2-a costly", () => store.completeRun({ tenant_id: T, run_id: "g2-a", status: "failed", output_json: null, tokens_used: 1, cost_used_usd: 0.75, lease: null, acked_inbox_ids: [], now_ms: 1300 }));
  await step("slot g2 over runs", () => slot("g2-b", { group_id: "g2", step_memo_key: null, input_digest: null }));
  await step("get group", () => store.getRunGroup(T, "g1"));
  await step("get group g2", () => store.getRunGroup(T, "g2"));
  await step("cancel group", () => store.cancelRunGroup(T, "g1", "stop", 1300));
  await step("slot after cancel", () => slot("r5", { step_memo_key: "k5" }));
  await step("get group missing", () => store.getRunGroup(T, "nope"));

  // Runs, suspensions, checkpoints
  await step("create run", () => store.createRun({ tenant_id: T, run_id: "run-s", agent_id: "a1", group_id: null, parent_run_id: null, spawn_depth: 0, thread_id: null, step_memo_key: null, input_digest: null, tainted: true, now_ms: 2000 }));
  await step("create run dup", () => store.createRun({ tenant_id: T, run_id: "run-s", agent_id: "a1", group_id: null, parent_run_id: null, spawn_depth: 0, thread_id: null, step_memo_key: null, input_digest: null, tainted: false, now_ms: 2000 }));
  await step("save checkpoint", () => store.saveRunCheckpoint({ tenant_id: T, run_id: "run-s", agent_id: "a1", tainted: true, snapshot, lease: null, now_ms: 2050 }));
  await step("load checkpoint", async () => {
    const c = await store.loadRunCheckpoint(T, "run-s");
    return c && { ...c, snapshot: JSON.stringify(c.snapshot) === JSON.stringify(snapshot) ? "<same>" : c.snapshot };
  });
  const approval = {
    kind: "approval",
    requests: [
      { call_id: "c1", tool_name: "deploy", arguments_json: { z: 1, a: [2, { y: 3, b: 4 }] }, policy_reason: "risky" },
      { call_id: "c2", tool_name: "rm", arguments_json: {}, policy_reason: "deny-list", risk_hint: "high" },
    ],
  };
  await step("commit suspension", () => store.commitSuspension({ tenant_id: T, run_id: "run-s", agent_id: "a1", lease: null, suspension_id: "s1", kind: approval, expires_at_ms: 9000, snapshot, acked_inbox_ids: [], approval_channel: "approval_ui", now_ms: 2100 }));
  await step("checkpoint cleared", () => store.loadRunCheckpoint(T, "run-s"));
  await step("load suspension", async () => {
    const s = await store.loadSuspension(T, "s1");
    return s && { ...s, snapshot: JSON.stringify(s.snapshot) === JSON.stringify(snapshot) ? "<same>" : "<different>" };
  });
  await step("load suspension other tenant", () => store.loadSuspension("t2", "s1"));
  await step("commit suspension new run", () => store.commitSuspension({ tenant_id: T, run_id: "run-new", agent_id: "a1", lease: null, suspension_id: "s2", kind: { kind: "external_tool", call_id: "x", tool_name: "ext", external_job_id: "job-1", summary: "waiting" }, expires_at_ms: null, snapshot, acked_inbox_ids: [], now_ms: 2200 }));
  await step("commit suspension child runs", () => store.commitSuspension({ tenant_id: T, run_id: "run-kids", agent_id: "a1", lease: null, suspension_id: "s3", kind: { kind: "child_runs", call_id: "k", child_run_ids: ["c-1", "c-2"], wait_mode: "all" }, expires_at_ms: 9500, snapshot, acked_inbox_ids: [], now_ms: 2300 }));
  await step("load suspension child runs", async () => {
    const s = await store.loadSuspension(T, "s3");
    return s && { ...s, snapshot: "<omitted>" };
  });
  await step("outbox after suspension", () => store.listOutbox(T, "a1"));
  await step("poll expired 10000", () => store.pollExpiredSuspensions(10_000));
  await step("poll expired again", () => store.pollExpiredSuspensions(10_001));
  await step("suspension timeout inbox", async () => {
    const b = await claim("a1", "w", 10_002, 1000);
    return b && { source: b.primary.source, kind: b.primary.kind, payload: b.primary.payload_json, priority: b.primary.priority, coalesced: b.coalesced_items.length };
  });
  await step("complete run-s", () => store.completeRun({ tenant_id: T, run_id: "run-s", status: "completed", output_json: { output: "done" }, tokens_used: 10, cost_used_usd: 0, lease: null, acked_inbox_ids: [], now_ms: 11_000 }));
  await step("load suspension after complete", () => store.loadSuspension(T, "s1"));
  await step("complete unknown run", () => store.completeRun({ tenant_id: T, run_id: "ghost", status: "completed", output_json: {}, tokens_used: 0, cost_used_usd: 0, lease: null, acked_inbox_ids: [], now_ms: 11_000 }));

  // Suspending and completing under a lease releases it.
  await step("push for lease", () => store.pushInbox({ tenant_id: T, agent_id: "a8", source: "s", kind: "k", payload_json: {}, available_at_ms: 1, now_ms: 1 }));
  await step("claim a8", async () => (ctx.b8 = await claim("a8", "w", 20_000, 5000)));
  await step("suspend a8 under lease", () => store.commitSuspension({ tenant_id: T, run_id: "run-a8", agent_id: "a8", lease: ctx.b8.lease, suspension_id: "s8", kind: { kind: "external_tool", call_id: "x", tool_name: "ext", external_job_id: "j", summary: "s" }, expires_at_ms: null, snapshot, acked_inbox_ids: [ctx.b8.primary.id], now_ms: 20_001 }));
  await step("renew after suspend", () => store.renewLease({ lease: ctx.b8.lease, extend_ms: 1000, now_ms: 20_002 }));
  await step("suspend with released lease", () => store.commitSuspension({ tenant_id: T, run_id: "run-a8", agent_id: "a8", lease: ctx.b8.lease, suspension_id: "s8b", kind: { kind: "external_tool", call_id: "x", tool_name: "ext", external_job_id: "j", summary: "s" }, expires_at_ms: null, snapshot, acked_inbox_ids: [], now_ms: 20_003 }));
  await step("complete with released lease", () => store.completeRun({ tenant_id: T, run_id: "run-a8", status: "completed", output_json: {}, tokens_used: 0, cost_used_usd: 0, lease: ctx.b8.lease, acked_inbox_ids: [], now_ms: 20_004 }));
  await step("checkpoint with released lease", () => store.saveRunCheckpoint({ tenant_id: T, run_id: "run-a8", agent_id: "a8", tainted: false, snapshot, lease: ctx.b8.lease, now_ms: 20_005 }));

  // Tool effect journal
  const begin = (call) =>
    store.beginToolEffect({ tenant_id: T, run_id: "run-s", call_id: call, tool_name: "deploy", args_sha256: "abc", side_effect: "write_irreversible", lease: null, now_ms: 3000 });
  await step("begin c1", () => begin("c1"));
  await step("begin c1 again", () => begin("c1"));
  await step("finish c1", () => store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c1", status: "committed", result_envelope_json: { kind: "inline", call_id: "c1", content: "deployed", is_error: false }, lease: null, now_ms: 3100 }));
  await step("begin c1 committed", () => begin("c1"));
  await step("begin c2", () => begin("c2"));
  await step("finish c2 failed", () => store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c2", status: "failed", lease: null, now_ms: 3200 }));
  await step("begin c2 after fail", () => begin("c2"));
  await step("finish missing", () => store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "nope", status: "committed", lease: null, now_ms: 3300 }));
  await step("begin c3", () => begin("c3"));
  await step("finish c3 failed with its error", () => store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c3", status: "failed", result_envelope_json: { kind: "inline", call_id: "c3", content: "card declined", is_error: true, error_kind: "recoverable" }, lease: null, now_ms: 3400 }));
  await step("begin c3 replays the failure", () => begin("c3"));
  await step("begin c1 mismatch tool [error-only]", () =>
    store.beginToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c1", tool_name: "other", args_sha256: "abc", side_effect: "write_irreversible", lease: null, now_ms: 3450 }),
  );
  await step("begin c1 mismatch args [error-only]", () =>
    store.beginToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c1", tool_name: "deploy", args_sha256: "zzz", side_effect: "write_irreversible", lease: null, now_ms: 3451 }),
  );
  await step("finish c1 terminal blocked [error-only]", () =>
    store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c1", status: "committed", result_envelope_json: { kind: "inline", call_id: "c1", content: "overwrite", is_error: false }, lease: null, now_ms: 3452 }),
  );
  await step("finish c3 terminal blocked [error-only]", () =>
    store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c3", status: "committed", result_envelope_json: { kind: "inline", call_id: "c3", content: "overwrite", is_error: false }, lease: null, now_ms: 3453 }),
  );
  await step("finish back to intent blocked [error-only]", () =>
    store.finishToolEffect({ tenant_id: T, run_id: "run-s", call_id: "c2", status: "intent", lease: null, now_ms: 3454 }),
  );
  await step("begin c4 left in flight", () => begin("c4"));
  await step("list tool effects", () => store.listToolEffects({ tenant_id: T }));
  await step("list unresolved", () => store.listToolEffects({ tenant_id: T, status: "intent" }));
  await step("list by run, limit 2", () => store.listToolEffects({ tenant_id: T, run_id: "run-s", limit: 2 }));
  await step("list other run", () => store.listToolEffects({ tenant_id: T, run_id: "nope" }));

  // Outbox
  const enq = (o) =>
    store.enqueueOutbox({ tenant_id: T, agent_id: "a4", run_id: null, channel: "slack", priority: "normal", dedupe_key: null, batch_key: null, subject: "s", body: "b", metadata_json: { m: 1 }, policy, now_ms: 100_000, ...o });
  await step("enq m1", () => enq({ dedupe_key: "k1", subject: "m1", run_id: "run-x" }));
  await step("enq m1 dup", () => enq({ dedupe_key: "k1", subject: "m1 again" }));
  await step("enq m2", () => enq({ subject: "m2" }));
  await step("enq m3 over hourly", () => enq({ subject: "m3" }));
  await step("enq m4 over hourly explicit batch", () => enq({ subject: "m4", batch_key: "weekly" }));
  await step("enq critical over cap", () => enq({ subject: "crit", priority: "critical" }));
  await step("enq quiet hours", () => enq({ subject: "quiet", policy: { ...policy, max_per_hour: null, quiet_hours: { start_hour: 0, start_minute: 0, end_hour: 23, end_minute: 59, utc_offset_minutes: 0 } } }));
  await step("enq overnight quiet hours", () => enq({ subject: "night", policy: { ...policy, max_per_hour: null, quiet_hours: { start_hour: 22, start_minute: 0, end_hour: 8, end_minute: 30, utc_offset_minutes: 480 } } }));
  await step("enq low batched", () => enq({ subject: "low", priority: "low", policy: { ...policy, max_per_hour: null } }));
  await step("enq dup after window", () => enq({ dedupe_key: "k1", subject: "m1 later", now_ms: 200_000, policy: { ...policy, max_per_hour: null, max_per_day: null } }));
  await step("claim outbox", async () => (ctx.claimed = await store.claimDueOutbox({ tenant_id: T, agent_id: "a4", now_ms: 100_001, limit: 10, claim_ttl_ms: 60_000 })));
  await step("claim outbox again", () => store.claimDueOutbox({ tenant_id: T, agent_id: "a4", now_ms: 100_002, limit: 10, claim_ttl_ms: 60_000 }));
  await step("mark delivered 1", () => store.markOutboxDelivered({ tenant_id: T, message_id: ctx.claimed[0].id, now_ms: 100_010 }));
  await step("mark delivered 1 idempotent", () => store.markOutboxDelivered({ tenant_id: T, message_id: ctx.claimed[0].id, now_ms: 100_011 }));
  await step("mark delivered 2", () => ctx.claimed[1] && store.markOutboxDelivered({ tenant_id: T, message_id: ctx.claimed[1].id, now_ms: 100_011 }));
  await step("mark failed 3", () => ctx.claimed[2] && store.markOutboxFailed({ tenant_id: T, message_id: ctx.claimed[2].id, retry_after_ms: 1000, now_ms: 100_012 }));
  await step("mark delivered missing", () => store.markOutboxDelivered({ tenant_id: T, message_id: "nope", now_ms: 100_013 }));
  await step("claim expired claims limit 2", () => store.claimDueOutbox({ tenant_id: T, agent_id: "a4", now_ms: 200_001, limit: 2 }));
  await step("mark delivered next day", async () => {
    const [m] = await store.claimDueOutbox({ tenant_id: T, agent_id: "a4", now_ms: 90_000_000, limit: 1 });
    return m && store.markOutboxDelivered({ tenant_id: T, message_id: m.id, now_ms: 90_000_001 });
  });
  await step("list outbox", () => store.listOutbox(T, "a4"));
  await step("comms docs", () => store.listMemoryDocuments(T, "a4", "comms_history"));
  await step("comms docs dir spelling", () => store.listMemoryDocuments(T, "a4", "comms-history"));
  await step("memory bad slot", () => store.listMemoryDocuments(T, "a4", "diary"));

  // Memory
  const mem = (o) =>
    store.upsertMemory({ tenant_id: T, agent_id: "a5", slot: "instructions", name: "style", summary: "Write tersely", body_markdown: "Use short sentences about deploys.", pinned: true, source_run_id: null, updated_by: "human", expected_revision: null, now_ms: 5000, ...o });
  await step("mem upsert", async () => (ctx.m1 = await mem()));
  await step("mem upsert rev1", () => mem({ body_markdown: "v2 deploy notes", expected_revision: 1, now_ms: 5100 }));
  await step("mem upsert stale rev", () => mem({ body_markdown: "v3", expected_revision: 1, now_ms: 5200 }));
  await step("mem upsert new with rev 0", () => mem({ name: "fresh", expected_revision: 0 }));
  await step("mem upsert new with rev 3", () => mem({ name: "ghost", expected_revision: 3 }));
  await step("mem model writes instructions", () => mem({ name: "hack", updated_by: "model" }));
  await step("mem model writes comms", () => mem({ slot: "comms_history", name: "hack", updated_by: "model" }));
  await step("mem model pinned blocked [error-only]", () => mem({ slot: "preferences", name: "pinhack", updated_by: "model", pinned: true }));
  await step("mem stale lease blocked [error-only]", () => mem({ slot: "preferences", name: "leasehack", pinned: false, updated_by: "model", lease: { tenant_id: T, agent_id: "a5", worker_id: "w-stale", generation: 99, expires_at_ms: 999_999 } }));
  await step("complete negative cost blocked [error-only]", () =>
    store.completeRun({ tenant_id: T, run_id: "r-neg", status: "completed", output_json: {}, tokens_used: 0, cost_used_usd: -1, lease: null, acked_inbox_ids: [], now_ms: 5400 }),
  );
  await step("mem other slot", () => mem({ slot: "preferences", name: "tz", summary: "Timezone", body_markdown: "UTC+8 100%_off", pinned: false, updated_by: "model" }));
  await step("mem active task", () => mem({ slot: "active_tasks", name: "ship", summary: "Ship it", body_markdown: "DEPLOY friday", pinned: false, now_ms: 5300 }));
  await step("mem get", () => store.getMemory(T, "a5", ctx.m1.id));
  await step("mem get missing", () => store.getMemory(T, "a5", "nope"));
  await step("mem index", () => store.listMemoryIndex(T, "a5"));
  await step("mem search deploy", () => store.searchMemory(T, "a5", "Deploy", 5));
  await step("mem search top 1", () => store.searchMemory(T, "a5", "deploy", 1));
  await step("mem search literal percent", () => store.searchMemory(T, "a5", "100%_", 5));
  await step("mem search ranks by matched terms", () => store.searchMemory(T, "a5", "friday deploy", 5));
  await step("mem search split chinese", async () => {
    await mem({ slot: "active_tasks", name: "late", summary: "批次", body_markdown: "上游数据晚到", pinned: false, now_ms: 5310 });
    const hits = await store.searchMemory(T, "a5", "上游晚到", 5);
    assert.deepEqual(hits.map((d) => d.name), ["late"]);
    return hits;
  });
  await step("mem search bare percent", () => store.searchMemory(T, "a5", "%", 5));
  await step("mem search empty lists all", () => store.searchMemory(T, "a5", "", 10));
  await step("mem search none", () => store.searchMemory(T, "a5", "zzzz", 5));
  await step("mem docs all", () => store.listMemoryDocuments(T, "a5"));
  await step("mem docs slot", () => store.listMemoryDocuments(T, "a5", "preferences"));

  // Skills
  const skill = (o) =>
    store.upsertSkill({ tenant_id: T, scope_id: "*", name: "triage", description: "Triage bugs", when_to_use: "When a bug arrives", allowed_tools: ["read"], lease_turns: 3, body_markdown: "# Triage\nSteps", enabled: true, now_ms: 6000, ...o });
  await step("skill global", () => skill());
  await step("skill global again", () => skill({ body_markdown: "# Triage v2", now_ms: 6100 }));
  await step("skill agent override", () => skill({ scope_id: "a5", description: "Agent triage", body_markdown: "agent body" }));
  await step("skill second", () => skill({ name: "Alpha", when_to_use: null, allowed_tools: [] }));
  await step("skill disabled", () => skill({ name: "off", enabled: false }));
  await step("skill catalog a5", () => store.listSkillCatalog(T, "a5"));
  await step("skill catalog a6", () => store.listSkillCatalog(T, "a6"));
  await step("skill body a5", () => store.getSkillBody(T, "a5", "triage"));
  await step("skill body a6", () => store.getSkillBody(T, "a6", "triage"));
  await step("skill body disabled", () => store.getSkillBody(T, "a5", "off"));

  // Audit: the store's own events (suspensions, outbox) are in the same log.
  await step("audit 1", () => store.appendAudit({ tenant_id: T, agent_id: "a5", run_id: "r", group_id: null, ts_ms: 7000, category: "tool", kind: "start", payload_json: { a: 1 } }));
  await step("audit 2", () => store.appendAudit({ tenant_id: T, agent_id: "a5", run_id: null, group_id: "g", ts_ms: 7001, category: "run", kind: "end", payload_json: {} }));
  await step("audit list a5", () => store.listAudit(T, "a5", 0, 10));
  await step("audit list a4", () => store.listAudit(T, "a4", 0, 100));
  await step("audit list a1", () => store.listAudit(T, "a1", 0, 100));
  await step("audit list limit", async () => (await store.listAudit(T, "a4", 0, 2)).map((e) => e.kind));

  // Directories
  await step("sync memory dir", () => store.syncMemoryDir(T, "a7", dirs.memory, 8000));
  await step("memory dir docs", () => store.listMemoryDocuments(T, "a7"));
  await step("sync memory dir again", () => store.syncMemoryDir(T, "a7", dirs.memory, 8100));
  await step("sync missing memory dir", () => store.syncMemoryDir(T, "a7", join(dirs.memory, "nope"), 8000));
  await step("load skills dir", () => store.loadSkillsDir(T, "*", dirs.skills, 8000));
  await step("skills dir catalog", () => store.listSkillCatalog(T, "a7"));
  await step("load bad skills dir", () => store.loadSkillsDir(T, "*", dirs.badSkills, 8000));
  return log;
}

/** Replaces generated ids with stable placeholders and sorts object keys. */
function normalize(value) {
  const ids = new Map();
  const walk = (v) => {
    if (typeof v === "string") {
      return v.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (m) => {
        if (!ids.has(m)) ids.set(m, `<id${ids.size}>`);
        return ids.get(m);
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk(v[k])]));
    return v;
  };
  return walk(value);
}

function fixtureDirs() {
  const memory = mkdtempSync(join(tmpdir(), "ds-pg-mem-"));
  writeFileSync(join(memory, "INSTRUCTIONS.md"), "---\nname: ignored\n---\nNot in a slot directory.\n");
  mkdirSync(join(memory, "instructions"));
  writeFileSync(join(memory, "instructions", "rules.md"), '---\nname: rules\nsummary: "House rules"\npinned: true\n---\n\nAlways be kind.\n');
  writeFileSync(join(memory, "instructions", "notes.txt"), "not markdown");
  mkdirSync(join(memory, "active-tasks"));
  writeFileSync(join(memory, "active-tasks", "ship.md"), "---\nsummary: Ship 0.3.1\n---\nCut the release.\n");
  const skills = mkdtempSync(join(tmpdir(), "ds-pg-skills-"));
  mkdirSync(join(skills, "review"));
  writeFileSync(join(skills, "review", "SKILL.md"), "---\nname: review\ndescription: Review code\nwhen_to_use: On PRs\nallowed_tools: [read, 'grep']\nlease_turns: 4\n---\n# Review\n");
  mkdirSync(join(skills, "plain"));
  writeFileSync(join(skills, "plain", "SKILL.md"), "---\nauthor: me\n---\nNo metadata.\n");
  mkdirSync(join(skills, "empty"));
  const badSkills = mkdtempSync(join(tmpdir(), "ds-pg-badskills-"));
  mkdirSync(join(badSkills, "broken"));
  writeFileSync(join(badSkills, "broken", "SKILL.md"), "no frontmatter here\n");
  return { memory, skills, badSkills };
}

test("PostgresAgentStore matches SqliteAgentStore call for call", { skip }, async () => {
  const snapshot = await realSnapshot();
  const dirs = fixtureDirs();
  const expected = normalize(await scenario(sdk.SqliteAgentStore.openInMemory(), snapshot, dirs));
  const actual = normalize(await scenario((await pgStore()).store, snapshot, dirs));
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    const [name, want] = expected[i];
    const got = actual[i][1];
    if (name.endsWith("[error-only]")) {
      assert.ok(want.error && got.error, `${name}: both stores reject it`);
    } else {
      assert.deepEqual(got, want, `step "${name}" differs`);
    }
  }
});

test("concurrent memory create with expected revision zero elects one writer", { skip }, async () => {
  const { store } = await pgStore();
  const cmd = {
    tenant_id: T, agent_id: "worker", slot: "active_tasks", name: "workgraph:daily", pinned: false,
    summary: "daily", updated_by: "system", expected_revision: 0, now_ms: 1,
  };
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
    store.upsertMemory({ ...cmd, body_markdown: String(i) })));
  const wins = results.filter(r => r.status === "fulfilled");
  assert.equal(wins.length, 1);
  assert.equal(wins[0].value.revision, 1);
  for (const r of results) {
    if (r.status === "rejected") assert.match(r.reason.message, /expected revision 0, found 1/);
  }
  assert.deepEqual(await store.getMemory(T, cmd.agent_id, wins[0].value.id), wins[0].value);
});

test("concurrent claims: one worker holds the lease, the others are fenced out", { skip }, async () => {
  const { store } = await pgStore();
  for (let i = 0; i < 5; i++) {
    await store.pushInbox({ tenant_id: T, agent_id: "a", source: "s", kind: "k", payload_json: { i }, available_at_ms: 1, now_ms: 1 });
  }
  const claims = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      store.claimNextWakeup({ tenant_id: T, agent_id: "a", worker_id: `w${i}`, lease_ms: 10_000, now_ms: 100 }),
    ),
  );
  const winners = claims.filter(Boolean);
  assert.equal(winners.length, 1, "single-flight per agent");
  const [batch] = winners;
  const loser = { ...batch.lease, worker_id: batch.lease.worker_id === "w0" ? "w1" : "w0" };
  await assert.rejects(
    () => store.ackWakeup({ lease: loser, event_ids: [batch.primary.id], release_lease: true, now_ms: 200 }),
    (err) => err instanceof StaleLeaseError && err.status === 409 && /expected worker=/.test(err.message),
  );
  await store.ackWakeup({ lease: batch.lease, event_ids: [batch.primary.id], release_lease: true, now_ms: 200 });

  // Workers draining together process every event exactly once.
  const seen = [];
  await Promise.all(
    Array.from({ length: 4 }, async (_, w) => {
      for (let n = 0; n < 20; n++) {
        const b = await store.claimNextReadyWakeup({ tenant_id: T, agent_ids: ["a"], worker_id: `d${w}`, lease_ms: 10_000, now_ms: 300 + n });
        if (!b) continue;
        seen.push(b.primary.payload_json.i);
        await store.ackWakeup({ lease: b.lease, event_ids: [b.primary.id], release_lease: true, now_ms: 300 + n });
      }
    }),
  );
  assert.deepEqual(seen.sort(), [1, 2, 3, 4]);
});

test("concurrent timer polls fire each due timer once; concurrent enqueues respect the hourly cap", { skip }, async () => {
  const { store } = await pgStore();
  for (let i = 0; i < 6; i++) {
    await store.upsertTimer({ tenant_id: T, agent_id: "a", kind: "followup", name: `f${i}`, cron_expr: null, timezone: "UTC", next_fire_at_ms: 1000, missed_policy: "coalesce", payload_json: {}, created_by: "host", now_ms: 0 });
  }
  const polls = await Promise.all(Array.from({ length: 4 }, () => store.pollDueTimers(2000)));
  assert.deepEqual(polls.flat().map((f) => f.name).sort(), ["f0", "f1", "f2", "f3", "f4", "f5"]);

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      store.enqueueOutbox({ tenant_id: T, agent_id: "a", run_id: null, channel: "c", priority: "normal", dedupe_key: null, batch_key: null, subject: `m${i}`, body: "b", metadata_json: null, policy, now_ms: 5000 }),
    ),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, ["batched", "batched", "batched", "batched", "queued", "queued"]);
});

test("snapshots are encoded at rest; pushInbox notifies ds_agent_wakeup", { skip }, async () => {
  const codec = new AesGcmEnvelopeCodec({ keyId: "k1", key: randomBytes(32) });
  const { store, pool } = await pgStore({ codec, notifyOnPush: true });
  const snapshot = await realSnapshot();
  await store.commitSuspension({ tenant_id: T, run_id: "r1", agent_id: "a", lease: null, suspension_id: "s1", kind: { kind: "external_tool", call_id: "x", tool_name: "ext", external_job_id: "j", summary: "s" }, expires_at_ms: null, snapshot, acked_inbox_ids: [], now_ms: 1 });
  const raw = await pool.query("SELECT snapshot_blob FROM runs_and_suspensions WHERE run_id = 'r1'");
  assert.equal(raw.rows[0].snapshot_blob.includes(Buffer.from(JSON.stringify(snapshot).slice(0, 40))), false);
  assert.deepEqual((await store.loadSuspension(T, "s1")).snapshot, snapshot);

  const listener = await pool.connect();
  try {
    await listener.query("LISTEN ds_agent_wakeup");
    const note = new Promise((resolve) => listener.once("notification", resolve));
    const { event_id } = await store.pushInbox({ tenant_id: T, agent_id: "a", source: "s", kind: "k", payload_json: {}, available_at_ms: 1, now_ms: 1 });
    const msg = await note;
    assert.deepEqual(JSON.parse(msg.payload), { tenant_id: T, agent_id: "a", event_id });
  } finally {
    await listener.query("UNLISTEN *");
    listener.release();
  }
});

test("migrate is repeatable and upgrades a schema created before 0.3.1", { skip }, async () => {
  const { pool } = await freshSchema();
  // The 0.3.0 tables had no `seq` or `trigger_trust` columns.
  const old = getPgInitSql()
    .replace(/^\s*seq\s+BIGSERIAL,?\n/gm, "")
    .replace(/^\s*trigger_trust\s+TEXT,?\n/gm, "")
    .replace(/sent_at\s+BIGINT,\n\);/, "sent_at BIGINT\n);")
    .split("-- `seq` keeps insertion order")[0];
  await pool.query(old);
  await pool.query(
    "INSERT INTO inbox_events (id, agent_id, source, kind, payload_json, available_at, created_at) VALUES ('old', 'a', 's', 'k', '{}', 1, 1)",
  );
  await pool.query(`
    INSERT INTO run_groups (group_id, root_agent_id, runs_started, runs_active, created_at, updated_at)
    VALUES ('legacy', 'a', 2, 2, 1, 1);
    INSERT INTO runs_and_suspensions (run_id, agent_id, status, suspension_id, created_at, updated_at)
    VALUES ('old-wait', 'b', 'suspended', 's', 1, 1), ('old-cancel', 'b', 'cancelled', NULL, 1, 1),
           ('old-run', 'b', 'running', NULL, 1, 1),
           ('run:inbox:a', 'a', 'running', NULL, 1, 1);
    UPDATE runs_and_suspensions SET group_id = 'legacy';
    UPDATE runs_and_suspensions SET parent_run_id = 'run:inbox:a' WHERE run_id = 'old-wait';
    INSERT INTO inbox_events (id, agent_id, source, kind, payload_json, dedupe_key, available_at, created_at)
    VALUES ('expired', 'b', 'timer', 'suspension_resolved', '{}', 'suspension_timeout:s', 2, 2);
  `);
  const store = new PostgresAgentStore(pool, { notifyOnPush: false });
  await store.migrate();
  await store.migrate();
  assert.equal(await store.loadDecisionTrace("default", "a", "run:inbox:a"), null);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM tool_business_calls")).rows[0].n, 0);
  const legacy = await store.getRunGroup("default", "legacy");
  assert.deepEqual([legacy.max_unfinished, legacy.runs_active, legacy.runs_executing], [undefined, 2, 1]);
  const upgraded = await pool.query("SELECT suspension_timed_out, cancel_usage_pending FROM runs_and_suspensions ORDER BY run_id");
  assert.deepEqual(upgraded.rows, [
    { suspension_timed_out: false, cancel_usage_pending: false },
    { suspension_timed_out: false, cancel_usage_pending: false },
    { suspension_timed_out: true, cancel_usage_pending: false },
    { suspension_timed_out: false, cancel_usage_pending: false },
  ]);
  const admitted = await pool.query("SELECT run_id FROM runs_and_suspensions WHERE group_admitted ORDER BY run_id");
  assert.deepEqual(admitted.rows, [{ run_id: "old-run" }, { run_id: "old-wait" }]);
  const bound = await pool.query(`
    SELECT run_id FROM runs_and_suspensions WHERE child_owner_id IS NOT NULL OR delegation_blob IS NOT NULL
      OR delegation_resume_blob IS NOT NULL OR child_history_blob IS NOT NULL OR token_grant IS NOT NULL`);
  assert.deepEqual(bound.rows, []);
  await store.pushInbox({ tenant_id: "default", agent_id: "a", source: "s", kind: "k", payload_json: {}, available_at_ms: 1, now_ms: 1 });
  const first = await store.claimNextWakeup({ tenant_id: "default", agent_id: "a", worker_id: "w", lease_ms: 1000, now_ms: 2 });
  assert.equal(first.primary.id, "old", "rows from before the upgrade keep their place");
});

test("approval claims and execution permits serialize across sibling rows", { skip }, async () => {
  const { store } = await pgStore();
  await checkExecutionCapacity(store, await realSnapshot());
});

test("child approvals have one claimant and cancelled children settle usage only once", { skip }, async () => {
  const { store } = await pgStore();
  await checkChildAuthority(store, await realSnapshot());
});

test("children are fenced by their parent's current lease and cannot release it", { skip }, async () => {
  const { store } = await pgStore();
  await checkParentLease(store, await realSnapshot());
});

test("delegations recover once, fence previous owners and encode requests and history at rest", { skip }, async () => {
  const codec = new AesGcmEnvelopeCodec({ keyId: "k1", key: randomBytes(32) });
  const { store, pool } = await pgStore({ codec });
  await checkDelegationRecovery(store, await realSnapshot());
  const { rows: [row] } = await pool.query(
    "SELECT delegation_blob, child_history_blob, output_json FROM runs_and_suspensions WHERE run_id = 'child'",
  );
  assert.equal(row.delegation_blob.includes("secret-request"), false);
  assert.equal(row.child_history_blob.includes("sensitive-history"), false);
  assert.deepEqual(row.output_json, { output: "ok" });
});

test("concurrent admissions cannot spend the same token balance", { skip }, async () => {
  const { store } = await pgStore();
  await checkTokenReservations(store);
});

test("group cancellation races with child settlement without reversing lock order", { skip }, async () => {
  const { store } = await pgStore();
  const group = { tenant_id: T, group_id: "race" };
  const child = { ...group, run_id: "r", agent_id: "worker", now_ms: 2 };
  await store.createRunGroup({
    ...group, root_agent_id: "root", max_concurrent: 1, max_spawn_depth: 2, tainted: false, now_ms: 1,
  });
  await store.acquireGroupSlot({ ...child, parent_run_id: "parent", spawn_depth: 1, parent_tainted: false, token_grant: 10 });
  assert.equal((await store.getRunGroup(T, group.group_id)).tokens_reserved, 10);
  const done = {
    ...child, status: "completed", tokens_used: 13, cost_used_usd: 0.25, output_json: { ok: true }, acked_inbox_ids: [],
  };
  const [cancelled] = await Promise.all([
    store.cancelRunGroup(T, group.group_id, "stop", 3),
    store.completeRun(done),
    store.completeRun(done),
  ]);
  const status = await store.childRunAuthority(child);
  assert.equal(status.status, cancelled ? "cancelled" : "completed");
  const after = await store.getRunGroup(T, group.group_id);
  assert.equal(after.runs_active, 0);
  assert.equal(after.tokens_reserved, undefined);
  assert.equal(after.tokens_used, 13);
  assert.equal(after.cost_used_usd, 0.25);
});

test("INV-11 and INV-14: monotonic taint and terminal run/effect stability", { skip }, async () => {
  const { store } = await pgStore();
  const snapshot = await realSnapshot();

  await store.saveRunCheckpoint({
    tenant_id: T,
    run_id: "r-inv",
    agent_id: "a",
    tainted: true,
    snapshot,
    lease: null,
    now_ms: 10,
  });
  await store.saveRunCheckpoint({
    tenant_id: T,
    run_id: "r-inv",
    agent_id: "a",
    tainted: false,
    snapshot,
    lease: null,
    now_ms: 11,
  });
  assert.equal((await store.loadRunCheckpoint(T, "r-inv")).tainted, true);

  await store.commitSuspension({
    tenant_id: T,
    run_id: "r-inv",
    agent_id: "a",
    lease: null,
    suspension_id: "s-inv-1",
    kind: { kind: "approval", requests: [] },
    expires_at_ms: null,
    snapshot,
    acked_inbox_ids: [],
    tainted: true,
    now_ms: 12,
  });
  await store.commitSuspension({
    tenant_id: T,
    run_id: "r-inv",
    agent_id: "a",
    lease: null,
    suspension_id: "s-inv-2",
    kind: { kind: "approval", requests: [] },
    expires_at_ms: null,
    snapshot,
    acked_inbox_ids: [],
    tainted: false,
    now_ms: 13,
  });
  assert.equal((await store.loadSuspension(T, "s-inv-2")).tainted, true);

  await store.completeRun({
    tenant_id: T,
    run_id: "r-inv",
    status: "completed",
    output_json: { ok: 1 },
    tokens_used: 5,
    cost_used_usd: 0,
    lease: null,
    acked_inbox_ids: [],
    now_ms: 14,
  });
  await assert.rejects(
    () =>
      store.commitSuspension({
        tenant_id: T,
        run_id: "r-inv",
        agent_id: "a",
        lease: null,
        suspension_id: "s-inv-3",
        kind: { kind: "approval", requests: [] },
        expires_at_ms: null,
        snapshot,
        acked_inbox_ids: [],
        tainted: true,
        now_ms: 15,
      }),
    /terminal state/,
  );
  await assert.rejects(
    () =>
      store.saveRunCheckpoint({
        tenant_id: T,
        run_id: "r-inv",
        agent_id: "a",
        tainted: true,
        snapshot,
        lease: null,
        now_ms: 16,
      }),
    /terminal state/,
  );
});


test("Postgres inbox claims fence all acknowledgements and retain retry membership", { skip }, async () => {
  const { store } = await pgStore();
  await checkInboxClaims(store, await realSnapshot());
});
