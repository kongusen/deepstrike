import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  AlwaysOnWorker,
  hostPlanApproval,
  listUnresolvedToolEffects,
  resolveToolEffect,
  SqliteAgentStore,
  tool,
  ToolError,
} from "../dist/index.js";

const LEASE_MS = 30_000;

const toolMessages = (req) => req.turns.filter((m) => m.role === "tool").map((m) => m.content);

/**
 * Behaves like a real model: it reads the conversation, asks for the next tool in `plan` until
 * each has a result, then reports the results. Like real providers it names every call anew, so
 * a retry that asks it again gets the same request under a different call id.
 */
function modelFollowing(plan) {
  const provider = {
    calls: 0,
    async complete(req) {
      provider.calls += 1;
      const results = toolMessages(req);
      const next = plan[results.length];
      return next
        ? { content: "", tool_calls: [{ id: `toolu_${randomUUID()}`, name: next, arguments: {} }] }
        : { content: results.join(" | "), tool_calls: [] };
    },
  };
  return provider;
}

/** An irreversible tool whose first execution never returns: the process "dies" inside it. */
function crashOnFirstRun(name, counts) {
  counts[name] = 0;
  let release;
  const stuck = new Promise((resolve) => {
    release = resolve;
  });
  const def = tool({
    name,
    description: `Run ${name}`,
    sideEffect: "write_irreversible",
    execute: async () => {
      counts[name] += 1;
      if (counts[name] === 1) await stuck;
      return `${name} done`;
    },
  });
  return { def, release: () => release() };
}

function irreversible(name, counts) {
  counts[name] = 0;
  return tool({
    name,
    description: `Run ${name}`,
    sideEffect: "write_irreversible",
    execute: async () => {
      counts[name] += 1;
      return `${name} done`;
    },
  });
}

async function until(cond) {
  for (let i = 0; i < 200 && !cond(); i++) await sleep(5);
  assert.ok(cond(), "condition not reached");
}

function pushEvent(store, nowMs) {
  return store.pushInbox({
    tenant_id: "default",
    agent_id: "ops",
    source: "user",
    kind: "event",
    priority: 50,
    payload_json: { goal: "Do the job" },
    available_at_ms: nowMs,
    now_ms: nowMs,
  });
}

test("a wakeup that failed before any checkpoint starts over on retry", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  const model = modelFollowing([]);
  let failures = 0;
  const provider = {
    complete: (req) => (failures++ === 0 ? Promise.reject(new Error("529 overloaded")) : model.complete(req)),
  };
  const worker = new AlwaysOnWorker({ agentId: "ops", store, provider, now: () => now });
  await pushEvent(store, now);

  await assert.rejects(worker.tickOnce(), /529 overloaded/);
  now += 10 * 60_000; // past the nack backoff
  const retried = await worker.tickOnce();
  assert.equal(retried.outcome?.status, "completed");
  assert.equal(model.calls, 1);
});

test("a crash inside an irreversible tool does not run it again when another worker retries", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  const counts = {};
  const charge = crashOnFirstRun("charge", counts);
  const provider = modelFollowing(["charge"]);
  const worker = (workerId) =>
    new AlwaysOnWorker({ agentId: "ops", workerId, store, provider, tools: [charge.def], leaseMs: LEASE_MS, now: () => now });
  await pushEvent(store, now);

  const crashed = worker("w-a").tickOnce();
  await until(() => counts.charge === 1);

  now += 5 * 60_000; // w-a's lease has long expired
  const retried = await worker("w-b").tickOnce();
  assert.equal(retried.outcome?.status, "completed");
  assert.equal(counts.charge, 1, "the charge must not run twice");
  assert.equal(provider.calls, 2, "the retry resumes at the checkpoint instead of asking the model again");
  assert.match(retried.outcome?.output ?? "", /EFFECT_OUTCOME_UNKNOWN/);
  assert.equal(await store.loadRunCheckpoint("default", retried.outcome.runId), null, "cleared on completion");

  // The crashed worker finally returns: it is fenced off and changes nothing.
  charge.release();
  await assert.rejects(crashed);
  assert.equal(counts.charge, 1);
});

test("a crash later in a resumed run repeats neither the approved call nor the interrupted one", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  const counts = {};
  const deploy = irreversible("deploy", counts);
  const notify = crashOnFirstRun("notify", counts);
  const provider = modelFollowing(["deploy", "notify"]);
  let suspensionId;
  const worker = (workerId) =>
    new AlwaysOnWorker({
      agentId: "ops",
      workerId,
      store,
      provider,
      tools: [deploy, notify.def],
      governance: { default_action: "allow", rules: [{ tool_pattern: "deploy", action: "defer" }] },
      leaseMs: LEASE_MS,
      now: () => now,
      onEvent: (e) => {
        if (e.type === "suspended") suspensionId = e.suspensionId;
      },
    });
  const a = worker("w-a");
  await pushEvent(store, now);
  assert.equal((await a.tickOnce()).outcome?.status, "suspended");

  const suspension = await store.loadSuspension("default", suspensionId);
  await store.pushInbox(hostPlanApproval({ suspension, approved: true, responder: "ops", now_ms: now }));
  const crashed = a.tickOnce(); // runs the approved deploy, then dies inside notify
  await until(() => counts.notify === 1);
  assert.equal(counts.deploy, 1);

  now += 5 * 60_000;
  const retried = await worker("w-b").tickOnce();
  assert.equal(retried.outcome?.status, "completed");
  assert.deepEqual(counts, { deploy: 1, notify: 1 });
  assert.equal(provider.calls, 3, "the turn that asked for notify is not asked again");
  assert.match(retried.outcome?.output ?? "", /EFFECT_OUTCOME_UNKNOWN/);

  notify.release();
  await assert.rejects(crashed);
  assert.deepEqual(counts, { deploy: 1, notify: 1 });
});

test("a failed irreversible call is replayed, not run again, when another worker retries", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  let charges = 0;
  const charge = tool({
    name: "charge",
    description: "Charge the card",
    sideEffect: "write_irreversible",
    execute: async () => {
      charges += 1;
      throw new ToolError("card declined", { code: "card_declined", hint: "ask for another card" });
    },
  });
  // The model call after the failed charge never returns on the first worker: the process dies
  // after the failure was recorded but before the run moved on.
  const model = modelFollowing(["charge"]);
  let stuckRelease;
  const stuck = new Promise((resolve) => {
    stuckRelease = resolve;
  });
  const provider = {
    calls: 0,
    async complete(req) {
      provider.calls += 1;
      if (provider.calls === 2) await stuck;
      return model.complete(req);
    },
  };
  const worker = (workerId) =>
    new AlwaysOnWorker({ agentId: "ops", workerId, store, provider, tools: [charge], leaseMs: LEASE_MS, now: () => now });
  await pushEvent(store, now);

  const crashed = worker("w-a").tickOnce();
  await until(() => provider.calls === 2);
  assert.equal(charges, 1);

  now += 5 * 60_000;
  const retried = await worker("w-b").tickOnce();
  assert.equal(retried.outcome?.status, "completed");
  assert.equal(charges, 1, "the failed charge must not run again under the same call id");
  const reported = JSON.parse(retried.outcome?.output ?? "{}");
  assert.deepEqual(reported, { message: "card declined", code: "card_declined", hint: "ask for another card" });

  stuckRelease();
  await assert.rejects(crashed);
  assert.equal(charges, 1);
});

test("resolveToolEffect records an unknown outcome, and the retry replays it", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1_000_000;
  const counts = {};
  const charge = crashOnFirstRun("charge", counts);
  const provider = modelFollowing(["charge"]);
  const worker = (workerId) =>
    new AlwaysOnWorker({ agentId: "ops", workerId, store, provider, tools: [charge.def], leaseMs: LEASE_MS, now: () => now });
  await pushEvent(store, now);

  const crashed = worker("w-a").tickOnce();
  await until(() => counts.charge === 1);

  // An operator finds the call, checks the payment system, and records what happened.
  const [unknown, ...rest] = await listUnresolvedToolEffects(store);
  assert.equal(rest.length, 0);
  assert.equal(unknown.tool_name, "charge");
  assert.equal(unknown.status, "intent");
  await resolveToolEffect(store, {
    runId: unknown.run_id,
    callId: unknown.call_id,
    outcome: "committed",
    content: "charged $5 (verified with the payment provider)",
  });
  assert.deepEqual(await listUnresolvedToolEffects(store), []);

  now += 5 * 60_000;
  const retried = await worker("w-b").tickOnce();
  assert.equal(retried.outcome?.status, "completed");
  assert.equal(retried.outcome?.output, "charged $5 (verified with the payment provider)");
  assert.equal(counts.charge, 1);

  charge.release();
  await assert.rejects(crashed);
});
