import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  SqliteAgentStore,
  tool,
  ToolError,
} from "../dist/index.js";
import {
  AlwaysOnWorker,
  driveRun,
  hostPlanApproval,
  listUnresolvedToolEffects,
  resolveToolEffect,
  ToolRegistry,
} from "../dist/advanced.js";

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

test("lease loss during intent recording stops a root tool before dispatch", async () => {
  const store = SqliteAgentStore.openInMemory();
  const begin = store.beginToolEffect.bind(store);
  const guard = new AbortController();
  store.beginToolEffect = async (cmd) => {
    const result = await begin(cmd);
    guard.abort(new Error("lost lease"));
    return result;
  };
  const counts = {};
  const tools = new ToolRegistry([irreversible("charge", counts)]);
  await assert.rejects(driveRun({
    tenantId: "default", agentId: "ops", runId: "test", provider: modelFollowing(["charge"]),
    tools, store, signal: guard.signal, triggerTrust: "trusted",
  }, { mode: "start", config: { run_id: "test", goal: "charge", tools: tools.schemas() } }), /lost lease/);
  assert.equal((await listUnresolvedToolEffects(store)).length, 1);
  assert.equal(counts.charge, 0);
});

test("a lost commit receipt never records a successful irreversible call as a failed tool", async () => {
  const store = SqliteAgentStore.openInMemory();
  const finish = store.finishToolEffect.bind(store);
  const writes = [];
  store.finishToolEffect = async (cmd) => {
    writes.push(cmd.status);
    if (writes.length === 1) throw new Error("receipt unavailable");
    await finish(cmd);
  };
  let now = 1_000_000;
  const counts = {};
  const worker = new AlwaysOnWorker({
    agentId: "ops", store, provider: modelFollowing(["charge"]),
    tools: [irreversible("charge", counts)], now: () => now,
  });
  await pushEvent(store, now);
  await assert.rejects(worker.tickOnce(), /receipt unavailable/);
  assert.deepEqual(writes, ["committed"]);
  const [pending] = await listUnresolvedToolEffects(store);
  await resolveToolEffect(store, {
    runId: pending.run_id, callId: pending.call_id, outcome: "committed", content: "paid", nowMs: now,
  });
  now += 600_000;
  assert.equal((await worker.tickOnce()).outcome.output, "paid");
  assert.equal(counts.charge, 1);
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

test("a queued approval cannot outrun expiry and a duplicate timeout only acknowledges", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000;
  const counts = {};
  const provider = modelFollowing(["deploy"]);
  const worker = new AlwaysOnWorker({
    agentId: "ops", store, provider, tools: [irreversible("deploy", counts)],
    governance: { default_action: "defer" }, now: () => now,
  });
  await pushEvent(store, now);
  const first = (await worker.tickOnce()).outcome;
  const suspension = await store.loadSuspension("default", first.suspensionId);
  await store.commitSuspension({
    ...suspension, lease: null, acked_inbox_ids: [], expires_at_ms: now + 10, now_ms: now,
  });
  const approval = { suspension, approved: true, responder: "ops", now_ms: now };
  assert.throws(() => hostPlanApproval({ ...approval, responder: " " }), /responder/);
  assert.throws(() => hostPlanApproval({ ...approval, call_id: "wrong" }), /not pending/);
  await store.pushInbox(hostPlanApproval(approval));
  now += 10;
  assert.equal((await store.pollExpiredSuspensions(now, "default")).length, 1);
  const expired = await store.loadSuspension("default", first.suspensionId);
  assert.throws(() => hostPlanApproval({ ...approval, suspension: expired, now_ms: now }), /expired/);
  const resumed = (await worker.tickOnce()).outcome;
  assert.match(resumed.output, /suspension timed out/);
  assert.equal(counts.deploy, 0);
  const duplicate = await worker.tickOnce();
  assert.ok(duplicate.woke && !duplicate.outcome);
  assert.equal((await worker.tickOnce()).woke, false);
  assert.equal(provider.calls, 2);
});

test("invalid resolutions cannot spend a pending approval or redirect its reply", async () => {
  const { readFileSync } = await import("node:fs");
  const cases = JSON.parse(readFileSync(new URL("../../../fixtures/approval_wakeup_cases.json", import.meta.url)));
  const store = SqliteAgentStore.openInMemory();
  const provider = modelFollowing(["deploy"]);
  const counts = {};
  const worker = new AlwaysOnWorker({
    agentId: "ops", store, provider, tools: [irreversible("deploy", counts)],
    governance: { default_action: "defer" }, now: () => 1000,
  });
  await pushEvent(store, 1000);
  const first = (await worker.tickOnce()).outcome;
  const suspension = await store.loadSuspension("default", first.suspensionId);
  const valid = hostPlanApproval({ suspension, approved: true, responder: "ops", now_ms: 1000 });
  const damaged = structuredClone(suspension);
  const calls = damaged.snapshot.turn_settlement.assistant_turn.tool_calls;
  calls.push({ ...calls[0], arguments: { text: "not reviewed" } });
  assert.throws(() => hostPlanApproval({ suspension: damaged, approved: true, responder: "ops", now_ms: 1000 }),
    /duplicate tool call id/);
  const save = value => store.commitSuspension({ ...value, lease: null, acked_inbox_ids: [], now_ms: 1000 });
  await save(damaged);
  await store.pushInbox({ ...valid, dedupe_key: null });
  await assert.rejects(worker.tickOnce(), /duplicate tool call id/);
  await save(suspension);
  for (const { payload, error, ...patch } of cases) {
    await store.pushInbox({ ...valid, ...patch, payload_json: { ...valid.payload_json, ...payload }, dedupe_key: null });
    await assert.rejects(worker.tickOnce(), new RegExp(error));
  }
  assert.equal(counts.deploy, 0);
  assert.equal(provider.calls, 1);
  Object.assign(valid.payload_json, {
    reply_to_agent_id: "unrelated", reply_to_suspension_id: "other", reply_to_call_id: "other",
  });
  await store.pushInbox(valid);
  assert.equal((await worker.tickOnce()).outcome.status, "completed");
  assert.equal(counts.deploy, 1);
  assert.equal(await store.claimNextWakeup({
    tenant_id: "default", agent_id: "unrelated", worker_id: "test", lease_ms: LEASE_MS, now_ms: 1000,
  }), null);
});

test("expiry between planning and the first checkpoint blocks even a reversible tool", async () => {
  const store = SqliteAgentStore.openInMemory();
  const save = store.saveRunCheckpoint.bind(store);
  let calls = 0;
  let now = 1000;
  const worker = new AlwaysOnWorker({
    agentId: "ops", store, provider: modelFollowing(["edit"]), governance: { default_action: "defer" },
    tools: [tool({
      name: "edit", description: "Edit", sideEffect: "write_reversible",
      execute: async () => { calls++; return "edited"; },
    })], now: () => now,
  });
  await pushEvent(store, now);
  const first = (await worker.tickOnce()).outcome;
  const suspension = await store.loadSuspension("default", first.suspensionId);
  await store.commitSuspension({
    ...suspension, lease: null, acked_inbox_ids: [], expires_at_ms: now + 1, now_ms: now,
  });
  await store.pushInbox(hostPlanApproval({ suspension, approved: true, responder: "ops", now_ms: now }));
  store.saveRunCheckpoint = async cmd => {
    now++;
    await store.pollExpiredSuspensions(now, "default");
    return save({ ...cmd, now_ms: now });
  };
  await assert.rejects(worker.tickOnce(), /stale approval checkpoint/);
  assert.equal(calls, 0);
  assert.equal(await store.loadRunCheckpoint("default", first.runId), null);
  assert.match((await worker.tickOnce()).outcome.output, /suspension timed out/);
  now += 6000;
  assert.equal((await worker.tickOnce()).outcome, undefined);
  assert.equal(calls, 0);
});
