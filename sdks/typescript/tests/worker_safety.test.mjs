import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  AlwaysOnWorker,
  createRuntime,
  defineAgent,
  LeaseLostError,
  ReplayProvider,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";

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
