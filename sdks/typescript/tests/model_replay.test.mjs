import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AlwaysOnWorker, hostPlanSubagent, recordingProvider, ReplayProvider, replayModelDecisions, SqliteAgentStore, tool,
} from "../dist/index.js";

const frames = JSON.parse(readFileSync(new URL("../../../fixtures/model_decisions.json", import.meta.url)));
const replay = trace => replayModelDecisions("default", "review", "trace", trace, 2);
const scope = { tenant_id: "default", agent_id: "review" };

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
