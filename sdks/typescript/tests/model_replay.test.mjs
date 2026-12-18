import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AlwaysOnWorker, approvalResolution, defineAgent, hostPlanSubagent, persistentProvider, recordingProvider,
  ReplayProvider, replayModelDecisions, replayStoredDecisions, resumeAgent, runAgent, SqliteAgentStore, tool,
} from "../dist/index.js";

const frames = JSON.parse(readFileSync(new URL("../../../fixtures/model_decisions.json", import.meta.url)));
const replay = trace => replayModelDecisions("default", "review", "trace", trace, 2);
const scope = { tenant_id: "default", agent_id: "review" };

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
    store, agentId: "review", provider: persistentProvider(parent, store), now: () => now,
    subagents: [defineAgent({ id: "worker", model: record ? persistentProvider(child, store) : child })],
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
  const events = await replayStoredDecisions(store, "default", "review", outcome.runId);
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
  const agent = defineAgent({ ...options, model: persistentProvider(provider, store) });
  const ids = ["default", "review", "review-1"];
  const parked = await runAgent(agent, "Read", { store, runId: ids[2] });
  assert.equal(parked.status, "suspended");
  assert.equal((await store.loadDecisionTrace(...ids)).terminal, false);
  const resume = {
    runId: ids[2], suspensionId: parked.suspensionId, snapshot: parked.snapshot,
    resolution: approvalResolution(parked.suspensionKind, { approved: true, responder: "alice" }),
  };
  await assert.rejects(resumeAgent(defineAgent({ ...options, model: provider }), resume, { store }),
    /decision_archive_required/);
  assert.equal(calls.length, 0);
  const result = await resumeAgent(agent, resume, { store });
  assert.equal(result.output, "done");
  const events = await replayStoredDecisions(store, ...ids);
  assert.deepEqual(events.map(e => e.kind), ["model", "approval", "tool_results", "model", "terminal"]);
  assert.equal(events[1].data.resolution.decisions[0].responder, "alice");
  assert.equal(events[2].data.results[0].content, "found");
  assert.equal(events[4].data.usage.total_tokens, 11);
  await store.appendDecision(events[1]);
  const trace = await store.loadDecisionTrace(...ids);
  assert.equal(trace.count, events.length);
  assert.equal(trace.terminal, true);
  for (const edit of [
    t => t.events.pop(), t => t.events.reverse(), t => { t.events[1].event.tenant_id = "other"; },
    t => { t.events[2].event.data.results[0].content = "different"; },
    t => { t.events[4].event.data.usage.total_tokens++; },
  ]) {
    const copy = structuredClone(trace);
    edit(copy);
    assert.throws(() => hostPlanSubagent({ op: "decision_replay", ...scope, run_id: ids[2], trace: copy }),
      /decision_trace_mismatch/);
  }
  await assert.rejects(replayStoredDecisions(store, "other", ids[1], ids[2]), /decision_trace_not_found/);
  assert.equal(provider.recordedRequests.length, 2);
  assert.deepEqual(calls, [{ label: "报告", n: 0.125 }]);
});

test("portable decision replay checks the whole request, recorded proposals, order and scope", () => {
  assert.deepEqual(replay(frames), frames.map(d => d.receipt.response));
  assert.throws(() => replayModelDecisions("other", "review", "trace", frames, 2), /model_decision_mismatch/);
  for (const mutate of [
    d => d.reverse(), d => d.pop(), d => d.push(d[1]), d => { d[1] = d[0]; },
    d => { d[0].request.state_turn += "!"; }, d => { d[1].request.turns[1].content += "!"; },
    d => { d[0].receipt.response.tool_calls[0].arguments.n = 2; },
    d => { d[0].receipt.model_id = "another"; }, d => { d[0].receipt.version++; },
    d => { d[0].receipt.scope.effect_id = "stale"; }, d => { d[1].receipt.response.usage.output_tokens++; },
    // A separately valid second turn from a different history cannot be spliced in.
    d => { d[1].receipt = hostPlanSubagent({
      op: "model_record", request: d[1].request, scope: d[1].receipt.scope, response: d[1].receipt.response,
      model_id: "mock-v1", recorded_at_ms: 1000, previous_digest: "another",
    }); },
  ]) {
    const trace = structuredClone(frames);
    mutate(trace);
    assert.throws(() => replay(trace), /model_decision_mismatch/);
  }
});

test("lost decision acknowledgement replays once without a second model call or token charge", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000, calls = 0;
  await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {goal: "read"}, now_ms: now, available_at_ms: now });
  const trace = [], events = [];
  const worker = (provider, record) => new AlwaysOnWorker({
    agentId: "review", store, now: () => now, onEvent: e => events.push(e.type),
    provider: recordingProvider(provider, record),
    tools: [tool({ name: "lookup", description: "Read", execute: async () => { calls++; return "found"; } })],
  });
  const first = new ReplayProvider([frames[0].receipt.response]);
  await assert.rejects(worker(first, d => { trace.push(d); throw new Error("lost ack"); }).tickOnce(), /lost ack/);
  assert.equal(calls, 0);
  assert.equal(first.recordedRequests.length, 1);
  const { run_id } = trace[0].receipt.scope;
  const saved = await store.loadRunCheckpoint("default", run_id);
  assert.deepEqual(saved.snapshot.config.host_metadata.model_decision, trace[0].receipt);
  now += 300000;
  const second = new ReplayProvider([frames[1].receipt.response]);
  const resumed = await worker(second, d => {
    if (d.receipt.turn === 1) assert.deepEqual(d, trace[0]);
    else trace.push(d);
  }).tickOnce();
  assert.equal(resumed.outcome.output, "done");
  assert.equal(resumed.outcome.usage.total_tokens, 11);
  assert.equal(second.recordedRequests.length, 1);
  assert.equal(calls, 1);
  assert.equal(events.filter(e => e === "provider_replayed").length, 1);
  assert.equal(events.filter(e => e === "provider_called").length, 2);
  assert.deepEqual(replayModelDecisions("default", "review", run_id, trace, 2), frames.map(d => d.receipt.response));
  assert.equal(await store.loadRunCheckpoint("default", run_id), null);
  assert.equal((await worker(second, () => assert.fail()).tickOnce()).woke, false);
});

test("a mismatched committed decision cannot fall back to a new model call", async () => {
  const store = SqliteAgentStore.openInMemory();
  let now = 1000;
  await store.pushInbox({ ...scope, source: "user", kind: "event", payload_json: {}, now_ms: now, available_at_ms: now });
  const provider = new ReplayProvider([frames[1].receipt.response]);
  const worker = new AlwaysOnWorker({ agentId: "review", store, now: () => now,
    provider: recordingProvider(provider, () => { throw new Error("stop"); }) });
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
      agentId: "review", store, now: () => 1000, tools: [lookup("Read")],
      provider: recordingProvider(model, () => { throw new Error("stop"); }),
    });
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
