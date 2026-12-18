import assert from "node:assert/strict";
import test from "node:test";
import {
  createRuntime,
  defineAgent,
  ReplayProvider,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";
import { AlwaysOnWorker, durableFlow } from "../dist/advanced.js";

const answer = (content) => ({ content, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } });
const calls = (...tool_calls) => ({ content: "", tool_calls });
const spawn = (id, run_in_background = false) => ({
  id, name: "spawn_agent", arguments: { agent_id: "child", prompt: id, run_in_background },
});
const scope = { tenant_id: "default", agent_id: "lead" };
const results = req => req.turns.filter(t => t.role === "tool").map(t => JSON.parse(t.content));

async function setup(provider, model, options = {}) {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000, n = 0;
  await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {}, available_at_ms: now, now_ms: now });
  const tick = (overrides = {}) => new AlwaysOnWorker({
    agentId: scope.agent_id, workerId: "worker-" + (++n), store, provider, now: () => now,
    subagents: [defineAgent({ id: "child", model })], delegation: { durableChildWaits: true },
    shouldWake: b => b.primary.kind === "event",
    onChildRunsSuspended: () => assert.fail("managed waits must not be externally resolved"),
    ...options, ...overrides,
  }).tickOnce();
  return { store, tick, advance: () => now += 100_000 };
}

test("Durable wait parks before dispatch, joins concurrent siblings once in submission order", { timeout: 10000 }, async () => {
  const parent = new ReplayProvider([calls(spawn("z"), spawn("a")), answer("joined")]);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  // Provider invocation order is scheduler dependent. Bind each answer to its goal.
  const respond = async req => {
    if (req.state_turn.includes("goal: z\n")) { await release.promise; return answer("first"); }
    assert.ok(req.state_turn.includes("goal: a\n"));
    entered.resolve();
    return answer("second");
  };
  const child = new ReplayProvider([respond, respond]);
  const { store, tick } = await setup(parent, child);
  const parked = (await tick()).outcome;
  assert.equal(parked.status, "suspended");
  assert.equal(child.recordedRequests.length, 0);
  assert.equal(parent.recordedRequests.length, 1);
  const dispatch = tick();
  try { await entered.promise; } finally { release.resolve(); }
  assert.equal((await dispatch).outcome, undefined);
  assert.equal(parent.recordedRequests.length, 1);
  assert.equal((await tick()).outcome.output, "joined");
  assert.deepEqual(results(parent.recordedRequests[1]).map(r => r.output), ["first", "second"]);
  const group = await store.getRunGroup("default", "grp:" + parked.runId);
  assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [2, 0, 4]);
  for (const kind of ["subagent_dispatch", "subagent_ready"]) {
    await store.pushInbox({ ...scope, kind, source: "agent", payload_json: {
      run_id: parked.runId, suspension_id: parked.suspensionId,
    }, now_ms: 1000, available_at_ms: 1000 });
    assert.equal((await tick()).outcome, undefined);
  }
  assert.equal((await tick()).woke, false);
  assert.equal(parent.recordedRequests.length, 2);
  assert.equal(child.recordedRequests.length, 2);
});

test("Lost dispatch after child commit reuses the settled child, then resumes send_to_agent via checkpoint", async () => {
  const parent = new ReplayProvider([
    calls(spawn("s")),
    req => calls({ id: "next", name: "send_to_agent", arguments: {
      child_run_id: results(req)[0].child_run_id, message: "continue",
    } }),
    answer("done"),
  ]);
  const child = new ReplayProvider([answer("one"), answer("two")]);
  const { store, tick, advance } = await setup(parent, child);
  const parked = (await tick()).outcome;
  const commit = store.commitSuspension.bind(store);
  let lost = false;
  store.commitSuspension = cmd => {
    if (!lost && cmd.follow_up_inbox_events?.[0]?.kind === "subagent_ready") {
      lost = true;
      throw new Error("dispatch interrupted");
    }
    return commit(cmd);
  };
  await assert.rejects(tick(), /dispatch interrupted/);
  advance();
  await tick();
  assert.equal(child.recordedRequests.length, 1);
  const save = store.saveRunCheckpoint.bind(store);
  let interrupted = false;
  store.saveRunCheckpoint = async cmd => {
    await save(cmd);
    if (cmd.agent_id === "lead" && !interrupted) {
      interrupted = true;
      throw new Error("lost ready ack");
    }
  };
  await assert.rejects(tick(), /lost ready ack/);
  advance();
  assert.equal((await tick()).outcome.status, "suspended");
  await tick();
  assert.equal((await tick()).outcome.output, "done");
  assert.equal(child.recordedRequests.length, 2);
  assert.ok(JSON.stringify(child.recordedRequests[1].turns).includes("one"));
  assert.equal((await store.getRunGroup("default", "grp:" + parked.runId)).runs_started, 2);
  assert.equal(parent.recordedRequests.length, 3);
});

test("wait_agents restores both admitted and queued backgrounds at concurrency one", { timeout: 10000 }, async () => {
  const entered = Promise.withResolvers(), old = Promise.withResolvers();
  const parent = new ReplayProvider([
    calls(spawn("x", true), spawn("y", true)),
    async req => {
      await entered.promise;
      return calls({ id: "w", name: "wait_agents", arguments: { run_ids: results(req).map(r => r.child_run_id).reverse() } });
    },
    answer("joined"),
  ]);
  const child = new ReplayProvider([async () => { entered.resolve(); await old.promise; return answer("obsolete"); },
    answer("x"), answer("y")]);
  const { tick } = await setup(parent, child, { delegation: { durableChildWaits: true, maxConcurrent: 1 } });
  try {
    const parked = (await tick()).outcome;
    assert.equal(parked.status, "suspended");
    await tick();
    assert.equal((await tick()).outcome.output, "joined");
    const last = results(parent.recordedRequests[2]).at(-1);
    assert.deepEqual(Object.values(last.results).map(r => r.output), ["y","x"]);
  } finally {
    old.resolve();
  }
});

test("Durable flow claims an in-flight step before any provider call and scopes memo hits", async () => {
  const store = SqliteAgentStore.openInMemory();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const provider = { async complete() {
    if (++count === 1) { entered.resolve(); await release.promise; }
    return answer(String(count));
  } };
  await durableFlow({ store, provider, groupId: "flow-claims", maxConcurrent: 2 }, async ctx => {
    const run = (id, directives = [], tainted = false) =>
      ctx.run("same", defineAgent({ id, directives, model: provider }), "p", { tainted });
    const first = run("one");
    try {
      await entered.promise;
      await assert.rejects(run("one"), /step_in_progress/);
    } finally { release.resolve(); }
    const done = await first;
    const hit = await run("one");
    assert.equal(hit.memoHit, true);
    assert.equal(hit.runId, done.runId);
    assert.equal((await run("two")).memoHit, false);
    assert.equal((await run("two", ["new"])).memoHit, false);
    assert.equal((await run("two", ["new"], true)).memoHit, false);
    assert.equal(count, 4);
  });
});

test("Mounted scheduler serves a new event while the same agent's child is blocked", { timeout: 15000 }, async () => {
  const store = SqliteAgentStore.openInMemory();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const unrelated = Promise.withResolvers(), resumed = Promise.withResolvers();
  const failures = [];
  const rt = createRuntime({ store, pollIntervalMs: 10, maxConcurrentRuns: 2, onError: err => failures.push(err) });
  const child = new ReplayProvider([async () => { entered.resolve(); await release.promise; return answer("child-done"); }]);
  const model = new ReplayProvider([
    calls(spawn("first")), () => { unrelated.resolve(); return answer("independent"); },
    req => { resumed.resolve(results(req)); return answer("done"); },
  ]);
  const handle = rt.mount(defineAgent({ id: "lead", model, subagents: [defineAgent({ id: "child", model: child })],
    delegation: { durableChildWaits: true } }));
  await handle.inbox.push({ source:"user", payload:{goal:"first"} });
  await rt.start();
  try {
    await entered.promise;
    await handle.inbox.push({ source:"user", payload:{goal:"second"} });
    await unrelated.promise;
    assert.equal(model.recordedRequests.length, 2);
    release.resolve();
    assert.equal((await resumed.promise)[0].output, "child-done");
  } finally {
    release.resolve();
    await rt.stop();
  }
  assert.deepEqual(failures, []);
  assert.equal(model.recordedRequests.length, 3);
});

test("A stale dispatch cannot overwrite the takeover or deliver another wake", { timeout: 10000 }, async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const parent = new ReplayProvider([calls(spawn("s")), answer("joined")]);
  const child = new ReplayProvider([
    async () => { entered.resolve(); await release.promise; return answer("old"); },
    answer("new"),
  ]);
  const { store, tick, advance } = await setup(parent, child, { leaseRenewIntervalMs: 90_000 });
  const parked = (await tick()).outcome;
  const old = tick();
  await entered.promise;
  try {
    advance();
    await tick();
    assert.equal((await tick()).outcome.output, "joined");
  } finally { release.resolve(); }
  await assert.rejects(old, /lease|fencing|stale_child_owner/i);
  assert.equal(results(parent.recordedRequests[1])[0].output, "new");
  assert.equal((await tick()).woke, false);
  const group = await store.getRunGroup("default", "grp:" + parked.runId);
  assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 2 + child.recordedRequests[0].estimated_tokens]);
});

test("Only original authorized calls can dispatch, no ordinary result can resolve a managed wait", async () => {
  const child = new ReplayProvider([answer("original")]);
  const parent = new ReplayProvider([calls(spawn("s")), answer("joined")]);
  const { store, tick, advance } = await setup(parent, child);
  const parked = (await tick()).outcome;
  const payload_json = { run_id: parked.runId, suspension_id: parked.suspensionId,
    child_runs_result: { call_id: "s", output: "invented" } };
  await store.pushInbox({ ...scope, source: "agent", kind: "suspension_resolved", payload_json, now_ms: 1000, available_at_ms: 1000 });
  await assert.rejects(tick({ shouldWake: () => true }), /invalid_child_wait/);
  const changed = defineAgent({ id: "child", model: child, systemPrompt: "changed" });
  await assert.rejects(tick({ subagents: [changed] }), /child_contract_changed/);
  assert.equal(child.recordedRequests.length, 0);
  assert.equal(parent.recordedRequests.length, 1);
  advance();
  await tick(); // shouldWake rejects the forged resolution on redelivery
  await tick();
  assert.equal((await tick()).outcome.output, "joined");
  assert.equal(results(parent.recordedRequests[1])[0].output, "original");
});

test("Flow cleanup after lost approval ack keeps the original suspension", async () => {
  const store = SqliteAgentStore.openInMemory();
  const commit = store.commitSuspension.bind(store);
  let parked;
  store.commitSuspension = async cmd => {
    await commit(cmd);
    parked = cmd.suspension_id;
    throw new Error("lost commit response");
  };
  const provider = new ReplayProvider([calls({ id:"publish", name:"publish", arguments:{} })]);
  const run = () => durableFlow({ store, provider, groupId:"lost-ack" }, ctx =>
    ctx.agent("publish", "go", { tools:[tool({
      name:"publish", description:"publish", sideEffect:"write_irreversible", execute: () => assert.fail(),
    })], governance:{ default_action:"defer" } }));
  await assert.rejects(run(), /lost commit response/);
  assert.ok(await store.loadSuspension("default", parked));
  await assert.rejects(run(), /step_in_progress/);
  assert.equal(provider.recordedRequests.length, 1);
});

for (const withTool of [true, false]) {
  test("Flow cancellation during model execution fences " + (withTool ? "dispatch" : "publication"), async () => {
    const store = SqliteAgentStore.openInMemory();
    let writes = 0;
    const provider = new ReplayProvider([async () => {
      await store.cancelRunGroup("default", "cancel-step", "stop", Date.now());
      return { ...answer("stale"), tool_calls: withTool ? [{ id:"a", name:"write", arguments:{} }] : [] };
    }]);
    const tools = [tool({
      name:"write", description:"write", sideEffect:"write_reversible", execute: () => { writes++; return "receipt"; },
    })];
    await assert.rejects(durableFlow({ store, provider, groupId:"cancel-step" },
      ctx => ctx.agent("s", "go", { tools })), /group_cancelled/);
    assert.equal(writes, 0);
    const group = await store.getRunGroup("default", "cancel-step");
    assert.deepEqual([group.status, group.runs_active, group.tokens_used], ["cancelled", 0, 2]);
  });
}

test("Flow observes a sibling's taint before sensitive tool dispatch", async () => {
  const store = SqliteAgentStore.openInMemory();
  let reads = 0;
  const provider = new ReplayProvider([async () => {
    await store.acquireGroupSlot({
      tenant_id:"default", group_id:"flow-taint", run_id:"sibling", agent_id:"peer", spawn_depth:1,
      parent_tainted:true, now_ms: Date.now(),
    });
    return calls({ id:"a", name:"read", arguments:{} });
  }]);
  let suspensionId;
  const tools = [tool({
    name:"read", description:"read", sensitive:true, execute: () => { reads++; return "secret"; },
  })];
  await assert.rejects(durableFlow({ store, provider, groupId:"flow-taint" },
    ctx => ctx.agent("s", "go", { tools })), err => {
    suspensionId = err.suspensionId;
    return !!suspensionId;
  });
  assert.equal(reads, 0);
  assert.equal((await store.loadSuspension("default", suspensionId)).tainted, true);
});

test("A peer with a group label can dispatch a child and reply once to ask_peer", async () => {
  const store = SqliteAgentStore.openInMemory();
  const rt = createRuntime({ store });
  const asker = new ReplayProvider([calls({
    name:"ask_peer", id:"peer", arguments:{ agent_id:"reviewer", question:"inspect" },
  }), answer("final")]);
  const reviewer = new ReplayProvider([calls(spawn("inspect")), answer("reviewed")]);
  const child = new ReplayProvider([answer("checked")]);
  const pm = rt.mount(defineAgent({
    id:"pm", model:asker, tools:rt.createTeamTools("pm", { peers:[{id:"reviewer"}] }),
  }));
  const peer = rt.mount(defineAgent({
    id:"reviewer", model:reviewer, subagents:[defineAgent({ id:"child", model:child })],
    delegation:{ durableChildWaits:true },
  }));
  await pm.inbox.push({source:"user", payload:{goal:"start"}});
  assert.equal((await pm.tickOnce()).outcome.status, "suspended");
  assert.equal((await peer.tickOnce()).outcome.status, "suspended");
  assert.equal((await peer.tickOnce()).outcome, undefined);
  assert.equal((await peer.tickOnce()).outcome.output, "reviewed");
  assert.equal(results(reviewer.recordedRequests[1])[0].output, "checked");
  assert.equal((await pm.tickOnce()).outcome.output, "final");
  assert.equal(asker.recordedRequests[1].turns.find(t => t.role === "tool").content, "reviewed");
  assert.equal((await pm.tickOnce()).woke, false);
  assert.equal(child.recordedRequests.length, 1);
});

test("A positive wait spends time queued and returns a running observation without cancelling the child", {timeout: 9000}, async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const parent = new ReplayProvider([
    calls(spawn("bg", true)),
    async req => {
      await entered.promise;
      return calls({ id:"wait", name:"wait_agents", arguments:{
        run_ids:[results(req)[0].child_run_id], timeout_ms:60_000,
      } });
    },
    answer("done"),
  ]);
  const blocked = async () => { entered.resolve(); await gate.promise; return answer("later"); };
  const { tick, store, advance } = await setup(parent, new ReplayProvider([blocked, blocked, blocked]));
  try {
    const parked = (await tick()).outcome;
    advance();
    await tick();
    const group = await store.getRunGroup("default","grp:" + parked.runId);
    assert.equal(group.runs_active, 1);
    gate.resolve();
    assert.equal((await tick()).outcome.output, "done");
    const view = results(parent.recordedRequests[2]).at(-1).results;
    assert.equal(Object.values(view)[0].status, "running");
  } finally { gate.resolve(); }
});

test("A cancelled workflow step cannot commit a late model write or irreversible intent", async () => {
  const store = SqliteAgentStore.openInMemory();
  const step = { tenant_id:"default", agent_id:"writer", group_id:"memory-flow", run_id:"step" };
  await store.createRunGroup({
    tenant_id:step.tenant_id, root_agent_id:step.agent_id, group_id:step.group_id, max_concurrent:1,
    max_spawn_depth:1, tainted:false, now_ms:1,
  });
  await store.acquireGroupSlot({
    ...step, parent_tainted:false, spawn_depth:1, step_memo_key:"s", input_digest:"input", now_ms:2,
  });
  await store.cancelRunGroup(step.tenant_id,step.group_id,"stop",3);
  await assert.rejects(store.upsertMemory({
    ...step, source_run_id:step.run_id, updated_by:"model", slot:"preferences", name:"tone",
    summary:"tone", body_markdown:"stale", pinned:false, now_ms:4,
  }), /not authorized to dispatch/);
  await assert.rejects(store.beginToolEffect({
    ...step, call_id:"c", tool_name:"publish", side_effect:"write_irreversible", args_sha256:"h", now_ms:4,
  }), /not authorized to dispatch/);
  assert.deepEqual(await store.listMemoryDocuments("default","writer"), []);
  assert.deepEqual(await store.listToolEffects(step), []);
});

test("An interruption before committing wait_agents preserves the original call and wait set", async () => {
  const parent = new ReplayProvider([
    calls({ id:"observe", name:"wait_agents", arguments:{ run_ids:["missing","missing"] } }),
    answer("finished"),
  ]);
  const { store, tick, advance } = await setup(parent, new ReplayProvider([]));
  const commit = store.commitSuspension.bind(store);
  let failed = false;
  store.commitSuspension = async cmd => {
    if (!failed) {
      failed = true;
      throw new Error("crash before park");
    }
    await commit(cmd);
  };
  await assert.rejects(tick(), /crash before park/);
  advance();
  const retried = (await tick()).outcome;
  assert.equal(retried.suspensionKind.call_id, "observe");
  assert.deepEqual(retried.suspensionKind.child_run_ids, ["missing"]);
  await tick();
  assert.equal((await tick()).outcome.output, "finished");
  assert.equal(parent.recordedRequests.length, 2);
  assert.equal(results(parent.recordedRequests[1])[0].results.missing.status, "error");
});
