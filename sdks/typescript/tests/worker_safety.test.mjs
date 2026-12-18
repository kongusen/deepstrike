import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  createRuntime,
  defineAgent,
  ReplayProvider,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";
import {
  AlwaysOnWorker,
  createAlwaysOnTools,
  hostPlanDelivery,
  LeaseLostError,
} from "../dist/advanced.js";

test("shared delivery plans through the Node binding", () => {
  const path = new URL("../../../fixtures/delivery_plan_cases.json", import.meta.url);
  for (const { name, input, expected } of JSON.parse(readFileSync(path, "utf8"))) {
    assert.deepEqual(hostPlanDelivery(input), expected, name);
  }
});

const noCaps = { dedupe_window_ms: 1, default_batch_key: "digest" };

function enqueue(store, agentId, subject, nowMs) {
  return store.enqueueOutbox({
    tenant_id: "default",
    agent_id: agentId,
    run_id: null,
    channel: "email",
    priority: "high",
    dedupe_key: null,
    batch_key: null,
    subject,
    body: "body",
    metadata_json: null,
    policy: noCaps,
    now_ms: nowMs,
  });
}

test("outbox accepts policy only and never silently ignores a misplaced callback", () => {
  const bad = { model: new ReplayProvider([]), outbox: { deliver: async () => {} } };
  assert.throws(() => defineAgent(bad), { code: "invalid_outbox" });
  const runtime = createRuntime({ store: SqliteAgentStore.openInMemory() });
  assert.throws(() => runtime.mount({ ...bad, deliver: async () => {} }), /Move outbox.deliver/);
});

test("each mounted agent delivers only its own outbox messages", async () => {
  const store = SqliteAgentStore.openInMemory();
  const runtime = createRuntime({ store });
  const got = { ops: [], sales: [] };
  const mount = (id) =>
    runtime.mount(
      defineAgent({
        id,
        model: new ReplayProvider([]),
        deliver: async (msg) => {
          got[id].push(`${msg.agent_id}:${msg.subject}`);
        },
      }),
    );
  const ops = mount("ops");
  const sales = mount("sales");

  await enqueue(store, "sales", "quote", 1_000);
  await enqueue(store, "ops", "pager", 1_000);

  assert.equal((await ops.tickOnce(10_000)).deliveredOutbox, 1);
  assert.deepEqual(got, { ops: ["ops:pager"], sales: [] });

  assert.equal((await sales.tickOnce(10_000)).deliveredOutbox, 1);
  assert.deepEqual(got, { ops: ["ops:pager"], sales: ["sales:quote"] });

  // Sent messages are never delivered again.
  assert.equal((await ops.tickOnce(20_000)).deliveredOutbox, 0);
  assert.equal((await sales.tickOnce(20_000)).deliveredOutbox, 0);
});

test("stale success and failure cannot settle an outbox message after takeover", async () => {
  for (const fail of [true, false]) {
    const store = SqliteAgentStore.openInMemory();
    await enqueue(store, "ops", "pager", 1_000);
    const worker = new AlwaysOnWorker({
      agentId: "ops", store, provider: new ReplayProvider([]),
      deliver: async (msg) => {
        const [newer] = await store.claimDueOutbox({
          tenant_id: "default", agent_id: "ops", now_ms: msg.not_before_ms, limit: 1,
        });
        // A mutable callback argument must never become a receipt for the newer claim.
        Object.assign(msg, newer);
        if (fail) throw new Error("old delivery failed");
      },
    });
    await assert.rejects(worker.drainOutbox(1_000), /stale outbox claim/);
    const [row] = await store.listOutbox("default", "ops");
    assert.deepEqual([row.status, row.attempts, row.not_before_ms], ["sending", 0, 121_000]);
    assert.deepEqual(await store.listMemoryDocuments("default", "ops", "comms_history"), []);
  }
});

test("delivery checks each batch item and never requeues a successful send on a storage error", async () => {
  const store = SqliteAgentStore.openInMemory();
  await enqueue(store, "ops", "first", 1_000);
  await enqueue(store, "ops", "second", 1_000);
  let now = 1_000;
  const sent = [];
  const ack = store.markOutboxDelivered.bind(store);
  store.markOutboxDelivered = async (cmd) => { await ack(cmd); now += 60_000; };
  const worker = new AlwaysOnWorker({
    agentId: "ops", store, provider: new ReplayProvider([]),
    now: () => now, deliver: async (m) => { sent.push(m.subject); },
  });
  assert.equal(await worker.drainOutbox(), 1);
  assert.deepEqual(sent, ["first"]);
  store.markOutboxDelivered = async () => { throw new Error("storage failed"); };
  await assert.rejects(worker.drainOutbox(), /storage failed/);
  const row = (await store.listOutbox("default", "ops"))[1];
  assert.deepEqual([row.status, row.attempts], ["sending", 0]);
});

test("model follow-up tools preserve host timers", async () => {
  const store = SqliteAgentStore.openInMemory();
  const tools = createAlwaysOnTools(store, {
    tenantId: "t", agentId: "a", runId: "r", outboxPolicy: noCaps, now: () => 1_000,
  });
  const run = (tool, name, delay_seconds = 60) => tools.find((t) => t.schema.name === tool)
    .execute({ name, delay_seconds, reason: "test" }, {});
  await assert.rejects(run("schedule_followup", "overflow", 1e17), /followup timestamp is out of range/);
  await assert.rejects(run("schedule_followup", "fraction", 60.5), /must be a non-negative integer/);
  await store.upsertTimer({
    tenant_id: "t", agent_id: "a", kind: "cron", name: "host", cron_expr: "0 * * * *",
    timezone: "UTC", missed_policy: "coalesce", payload_json: {}, created_by: "host", now_ms: 1_000,
  });
  await assert.rejects(run("schedule_followup", "host"), /own follow-up timers/);
  assert.deepEqual(JSON.parse(await run("cancel_followup", "host")), { cancelled: false });
  await run("schedule_followup", "mine");
  assert.deepEqual(JSON.parse(await run("cancel_followup", "mine")), { cancelled: true });
  assert.deepEqual((await store.listTimers("t", "a")).map(t => t.name), ["host"]);
});

test("a message claimed by one worker is not delivered by another", async () => {
  const store = SqliteAgentStore.openInMemory();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const delivered = [];
  const worker = (workerId, deliver) =>
    new AlwaysOnWorker({ agentId: "ops", workerId, store, provider: new ReplayProvider([]), deliver });

  const slow = worker("w-slow", async (msg) => {
    await gate;
    delivered.push(`slow:${msg.subject}`);
  });
  const fast = worker("w-fast", async (msg) => {
    delivered.push(`fast:${msg.subject}`);
  });

  await enqueue(store, "ops", "pager", 1_000);
  const slowTick = slow.tickOnce(10_000);
  await sleep(10); // let the slow worker claim the message and block in deliver

  assert.equal((await fast.tickOnce(10_000)).deliveredOutbox, 0);
  release();
  assert.equal((await slowTick).deliveredOutbox, 1);
  assert.deepEqual(delivered, ["slow:pager"]);
});

test("a worker that loses its lease stops the run before the next tool", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  const counts = { inspect: 0, deploy: 0 };
  const inspect = tool({
    name: "inspect",
    description: "Inspect the target",
    execute: async () => {
      counts.inspect += 1;
      now += 60_000; // past the 30 s lease: the next renewal is fenced off
      await sleep(50);
      return "inspected";
    },
  });
  const deploy = tool({
    name: "deploy",
    description: "Deploy",
    sideEffect: "write_irreversible",
    execute: async () => {
      counts.deploy += 1;
      return "deployed";
    },
  });
  const worker = new AlwaysOnWorker({
    agentId: "ops",
    store,
    provider: new ReplayProvider([
      { content: "", tool_calls: [{ id: "c1", name: "inspect", arguments: {} }] },
      { content: "", tool_calls: [{ id: "c2", name: "deploy", arguments: {} }] },
      { content: "done", tool_calls: [] },
    ]),
    tools: [inspect, deploy],
    leaseMs: 30_000,
    leaseRenewIntervalMs: 5,
    now: () => now,
  });

  await store.pushInbox({
    tenant_id: "default",
    agent_id: "ops",
    source: "user",
    kind: "event",
    priority: 50,
    payload_json: { goal: "Inspect, then deploy" },
    available_at_ms: now,
    now_ms: now,
  });

  await assert.rejects(worker.tickOnce(), (err) => {
    assert.ok(err instanceof LeaseLostError, `expected LeaseLostError, got ${err}`);
    assert.match(err.message, /lease/);
    return true;
  });
  assert.equal(counts.inspect, 1);
  assert.equal(counts.deploy, 0, "no tool may start after the lease is lost");
});

test("an inbox retry validates every event and exposes every coalesced goal exactly once", async () => {
  const store = SqliteAgentStore.openInMemory();
  const scope = { tenant_id: "default", agent_id: "ops" };
  for (const goal of ["goal-one", "goal-two"]) {
    await store.pushInbox({
      ...scope, source: "user", kind: "event", coalesce_key: "batch",
      payload_json: { goal }, available_at_ms: 1, now_ms: 1,
    });
  }
  const batch = await store.claimNextWakeup({ ...scope, worker_id: "w", lease_ms: 10, now_ms: 1 });
  const requests = [];
  let wakes = 0;
  const worker = new AlwaysOnWorker({
    agentId: "ops", store,
    shouldWake: () => { wakes++; return true; },
    provider: new ReplayProvider([req => {
      requests.push(req.state_turn);
      return { content: "done", tool_calls: [] };
    }]),
  });
  const foreign = structuredClone(batch);
  foreign.coalesced_items[0].agent_id = "other";
  await assert.rejects(worker.executeClaimedBatch(foreign, 2), /wakeup_lease_mismatch/);
  await assert.rejects(worker.executeClaimedBatch(batch, 11), LeaseLostError);
  assert.equal(wakes, 0);
  assert.ok((await worker.tickOnce(12)).woke);
  assert.equal(wakes, 1);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /goal-one[\s\S]*goal-two/);
  assert.equal((await worker.tickOnce(13)).woke, false);
});
