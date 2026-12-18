import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  approvalResolution,
  defineAgent,
  listArchives,
  readArchive,
  ReplayProvider,
  resumeAgent,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";
import { AlwaysOnWorker, hostPlanSubagent } from "../dist/advanced.js";

const frames = JSON.parse(readFileSync(new URL("../../../fixtures/model_decisions.json", import.meta.url)));
const scope = { tenant_id: "default", agent_id: "review" };
const kinds = archive => archive.events.map(e => e.kind);

test("archive pages are scoped by tenant and agent and ordered by run ID", async () => {
  const store = SqliteAgentStore.openInMemory();
  for (const [tenantId, id, runId] of [
    ["ops", "a", "a"], ["ops", "a", "行"], ["ops", "a", "Z"],
    ["ops", "b", "unrelated"], ["other", "a", "unrelated"],
  ]) {
    const agent = defineAgent({ id, archive: true, model: new ReplayProvider([{ content: "done" }]) });
    await runAgent(agent, "Read", { store, tenantId, runId });
  }
  const scope = { tenantId: "ops", agentId: "a", limit: 2 };
  const page = await listArchives(store, scope);
  assert.deepEqual(page, ["Z", "a"]);
  assert.deepEqual(await listArchives(store, { ...scope, afterRunId: page.at(-1) }), ["行"]);
  for (const limit of [0, 1.5, 1001]) {
    await assert.rejects(listArchives(store, { ...scope, limit }), { code: "invalid_archive_limit" });
  }
  await assert.rejects(listArchives({}, scope), { code: "unsupported_store" });
});

/** Crash right after the checkpoint that holds a model receipt, before any tool runs. */
function stopAfterReceipt(store) {
  const save = store.saveRunCheckpoint.bind(store);
  store.saveRunCheckpoint = async cmd => {
    await save(cmd);
    if (cmd.snapshot.config.host_metadata?.model_decision) {
      store.saveRunCheckpoint = save;
      throw new Error("stop");
    }
  };
}

test("a lost child archive acknowledgement keeps the original child recoverable", async () => {
  const store = SqliteAgentStore.openInMemory();
  await store.pushInbox({ ...scope, kind: "event", source: "user", now_ms: 1000, available_at_ms: 1000,
    payload_json: { goal: "Read" } });
  const child = new ReplayProvider([frames[1].receipt.response]);
  const parent = new ReplayProvider([
    { content: "", tool_calls: [{ id: "s", name: "spawn_agent", arguments: { agent_id: "worker", prompt: "inspect" } }] },
    { content: "reviewed", tool_calls: [] },
  ]);
  const worker = (now, record = true) => new AlwaysOnWorker({
    store, agentId: "review", provider: parent, archive: true, now: () => now,
    subagents: [defineAgent({ id: "worker", model: child, archive: record })],
  });
  const append = store.appendDecision.bind(store);
  store.appendDecision = async event => {
    await append(event);
    if (event.kind === "model" && event.agent_id === "worker") throw new Error("lost child ack");
  };
  await assert.rejects(worker(1000).tickOnce(), /lost child ack/);
  assert.equal(parent.recordedRequests.length, 1);
  store.appendDecision = append;
  await assert.rejects(worker(301000, false).tickOnce(), /decision_archive_required/);
  const { outcome } = await worker(601000).tickOnce();
  assert.equal(outcome.output, "reviewed");
  assert.equal(child.recordedRequests.length, 1);
  const { events } = await readArchive(store, { agentId: "review", runId: outcome.runId });
  assert.deepEqual(events.map(e => e.kind), ["model", "child_admitted", "child_settled", "tool_results", "model", "terminal"]);
  assert.equal(events[1].data.child_run_id, events[2].data.child_run_id);
});

test("durable replay verifies approvals, tool results and final usage without running the agent", async () => {
  const store = SqliteAgentStore.openInMemory();
  const provider = new ReplayProvider(frames.map(d => d.receipt.response));
  const calls = [];
  const options = {
    id: "review", governance: { default_action: "defer" },
    tools: [tool({ name: "lookup", description: "Read", execute: async args => { calls.push(args); return "found"; } })],
  };
  const agent = defineAgent({ ...options, model: provider, archive: true });
  const ids = ["default", "review", "review-1"];
  const run = { agentId: ids[1], runId: ids[2] };
  const parked = await runAgent(agent, "Read", { store, runId: ids[2] });
  assert.equal(parked.status, "suspended");
  const prefix = await readArchive(store, run);
  assert.equal(prefix.complete, false);
  assert.deepEqual(kinds(prefix), ["model"]);
  const resume = {
    runId: ids[2], suspensionId: parked.suspensionId, snapshot: parked.snapshot,
    resolution: approvalResolution(parked.suspensionKind, { approved: true, responder: "alice" }),
  };
  await assert.rejects(resumeAgent(defineAgent({ ...options, model: provider }), resume, { store }),
    /decision_archive_required/);
  assert.equal(calls.length, 0);
  const result = await resumeAgent(agent, resume, { store });
  assert.equal(result.output, "done");
  const archive = await readArchive(store, run);
  assert.equal(archive.complete, true);
  const { events } = archive;
  assert.deepEqual(kinds(archive), ["model", "approval", "tool_results", "model", "terminal"]);
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(events[3].data.request.turns.length, 2);
  assert.equal(events[1].data.resolution.decisions[0].responder, "alice");
  assert.equal(events[2].data.results[0].content, "found");
  assert.equal(events[4].data.usage.total_tokens, 11);
  await store.appendDecision({ ...scope, run_id: ids[2], kind: events[1].kind, data: events[1].data });
  const trace = await store.loadDecisionTrace(...ids);
  assert.equal(trace.count, events.length);
  assert.equal(trace.digest, archive.digest);
  for (const edit of [
    t => t.events.pop(), t => t.events.reverse(), t => { t.events[1].event.tenant_id = "other"; },
    t => { t.events[2].event.data.results[0].content = "different"; },
    t => { t.events[4].event.data.usage.total_tokens++; },
  ]) {
    const copy = structuredClone(trace);
    edit(copy);
    assert.throws(() => hostPlanSubagent({ op: "archive_read", ...scope, run_id: ids[2], trace: copy }),
      /decision_trace_mismatch/);
  }
  assert.equal(await readArchive(store, { ...run, tenantId: "other" }), null);
  assert.equal(provider.recordedRequests.length, 2);
  assert.deepEqual(calls, [{ label: "报告", n: 0.125 }]);
});

test("lost decision acknowledgement replays once without a second model call or token charge", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000, calls = 0;
  const { event_id } = await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {goal: "read"}, now_ms: now, available_at_ms: now });
  const runId = `run:inbox:${event_id}`;
  const events = [];
  const worker = provider => new AlwaysOnWorker({
    agentId: "review", store, now: () => now, onEvent: e => events.push(e.type), provider, archive: true,
    tools: [tool({ name: "lookup", description: "Read", execute: async () => { calls++; return "found"; } })],
  });
  const append = store.appendDecision.bind(store);
  store.appendDecision = async event => {
    await append(event);
    store.appendDecision = append;
    throw new Error("lost ack");
  };
  const first = new ReplayProvider([frames[0].receipt.response]);
  await assert.rejects(worker(first).tickOnce(), /lost ack/);
  assert.equal(calls, 0);
  assert.equal(first.recordedRequests.length, 1);
  const pending = await readArchive(store, { agentId: "review", runId });
  assert.equal(pending.complete, false);
  const saved = await store.loadRunCheckpoint("default", pending.run_id);
  assert.deepEqual(saved.snapshot.config.host_metadata.model_decision, pending.events[0].data.receipt);
  now += 300000;
  const second = new ReplayProvider([frames[1].receipt.response]);
  const resumed = await worker(second).tickOnce();
  assert.equal(resumed.outcome.output, "done");
  assert.equal(resumed.outcome.usage.total_tokens, 11);
  assert.equal(second.recordedRequests.length, 1);
  assert.equal(calls, 1);
  assert.equal(events.filter(e => e === "provider_replayed").length, 1);
  assert.equal(events.filter(e => e === "provider_called").length, 2);
  const archive = await readArchive(store, { agentId: "review", runId: pending.run_id });
  assert.deepEqual(kinds(archive), ["model", "tool_results", "model", "terminal"]);
  assert.deepEqual(archive.events[0].data, pending.events[0].data);
  assert.deepEqual(archive.events.filter(e => e.kind === "model").map(e => e.data.receipt.response),
    frames.map(d => d.receipt.response));
  assert.equal(await store.loadRunCheckpoint("default", pending.run_id), null);
  assert.equal((await worker(second).tickOnce()).woke, false);
});

test("a mismatched committed decision cannot fall back to a new model call", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000;
  await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {}, now_ms: now, available_at_ms: now });
  const provider = new ReplayProvider([frames[1].receipt.response]);
  const worker = new AlwaysOnWorker({ agentId: "review", store, now: () => now, provider });
  stopAfterReceipt(store);
  await assert.rejects(worker.tickOnce(), /stop/);
  const load = store.loadRunCheckpoint.bind(store);
  store.loadRunCheckpoint = async (...args) => {
    const cp = await load(...args);
    cp.snapshot.config.host_metadata.model_decision.response.content = "changed";
    return cp;
  };
  now += 300000;
  await assert.rejects(worker.tickOnce(), /model_decision_mismatch/);
  assert.equal(provider.recordedRequests.length, 1);
});

test("a worker cannot execute a saved tool proposal after policy or schema changes", async () => {
  for (const change of ["policy", "schema", "removed"]) {
    const store = SqliteAgentStore.openInMemory();
    await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {}, now_ms: 1000, available_at_ms: 1000 });
    const model = new ReplayProvider([frames[0].receipt.response]);
    let calls = 0;
    const lookup = description => tool({ name: "lookup", description, execute: async () => { calls++; return "found"; } });
    const worker = new AlwaysOnWorker({
      agentId: "review", store, now: () => 1000, tools: [lookup("Read")], provider: model,
    });
    stopAfterReceipt(store);
    await assert.rejects(worker.tickOnce(), /stop/);
    const replacement = new AlwaysOnWorker({
      agentId: "review", store, now: () => 301000, provider: model,
      governance: change === "policy" ? { default_action: "deny" } : {},
      tools: change === "removed" ? [] : [lookup(change === "schema" ? "Changed" : "Read")],
    });
    await assert.rejects(replacement.tickOnce(), /model_contract_changed/);
    assert.equal(calls, 0);
    assert.equal(model.recordedRequests.length, 1);
  }
});

test("an archived agent needs a store that keeps decisions", async () => {
  const agent = defineAgent({ id: "review", model: new ReplayProvider([frames[1].receipt.response]), archive: true });
  await assert.rejects(runAgent(agent, "Read"), /decision_store_required.*review.*createRuntime/);
  await assert.rejects(readArchive({}, { agentId: "review", runId: "r" }), /decision_store_required.*review.*createRuntime/);
  assert.equal(await readArchive(SqliteAgentStore.openInMemory(), { agentId: "review", runId: "r" }), null);
});
