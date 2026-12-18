import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  defineAgent,
  OpenAIProvider,
  readArchive,
  SqliteAgentStore,
} from "../dist/index.js";
import {
  AlwaysOnWorker,
  hostPlanSubagent,
} from "../dist/advanced.js";

const fixture = name => JSON.parse(readFileSync(new URL("../../../fixtures/" + name + ".json", import.meta.url)));
const f = fixture("model_requests"), frames = fixture("model_decisions");
const request = frames[f.request_index].request, response = frames[f.response_index].receipt.response;
const scope = { tenant_id: "default", agent_id: "review" };

test("model dispatch follows the shared plans including missing, ambiguous and over-budget requests", () => {
  for (const item of f.cases) {
    const prepare = {op:"model_prepare", request, model_id:f.model_id, scope:f.scope, mode:item.mode};
    let attempt = hostPlanSubagent(prepare);
    const key = attempt.idempotency_key;
    for (let n = 0; n < item.prior_attempts; n++) {
      attempt = hostPlanSubagent({op:"model_dispatch", attempt}).attempt;
      assert.equal(attempt.attempts, n + 1);
      assert.equal(attempt.idempotency_key, key);
    }
    assert.deepEqual(hostPlanSubagent({...prepare, saved:attempt}), attempt);
    assert.throws(() => hostPlanSubagent({...prepare, saved:{...attempt, attempts:100}}), /model_attempt_mismatch/);
    const recovery = {
      pending:{outcome:"pending"}, missing:{outcome:"missing",idempotency_key:key},
      completed:{outcome:"completed",idempotency_key:key,response},
      wrong_key:{outcome:"completed",idempotency_key:"wrong",response},
    }[item.recovery];
    const dispatch = () => hostPlanSubagent({
      op:"model_dispatch",attempt,recovery,total_tokens:item.total_tokens,max_tokens:item.max_tokens,
    });
    if (item.error) assert.throws(dispatch, new RegExp(item.error));
    else {
      const result = dispatch();
      assert.equal(result.action, item.action);
      assert.equal(result.estimated_retry_tokens, item.estimated_retry_tokens);
    }
  }
});

async function scenario() {
  const store = SqliteAgentStore.openInMemory();
  const {event_id} = await store.pushInbox({...scope,kind:"event",source:"user",payload_json:{goal:"Read"},now_ms:1,available_at_ms:1});
  let now = 1000;
  const events = [];
  const models = async () => (await readArchive(store, {agentId:"review", runId:`run:inbox:${event_id}`}))
    .events.filter(e => e.kind === "model").map(e => e.data);
  const tick = (provider, recovery) => {
    const ts = now;
    now += 300000;
    return new AlwaysOnWorker({store,agentId:"review",now:()=>ts,onEvent:e=>events.push(e),
      provider,recovery,archive:true}).tickOnce();
  };
  return {store,tick,events,models};
}

for (const recoveryMode of ["resend","idempotent","lookup","reconcile"]) {
  test("interrupted model call with " + recoveryMode + " preserves its request identity", async () => {
    const {tick,events,models,store} = await scenario();
    const sent = [];
    let pending = true;
    const provider = {
      recoveryMode, modelId:f.model_id,
      async complete(req) { return this.completeKeyed(req); },
      async completeKeyed(req, attempt) {
        sent.push({req,attempt});
        if (sent.length === 1) throw new Error("response lost");
        return response;
      },
      async lookup(attempt) {
        assert.equal(attempt.state, "sent");
        assert.equal(attempt.attempts, 1);
        assert.equal(attempt.idempotency_key, sent[0].attempt.idempotency_key);
        if (pending) return {outcome:"pending"};
        return {outcome:"completed",idempotency_key:attempt.idempotency_key,response};
      },
    };
    await assert.rejects(tick(provider), /response lost/);
    const expectsLookup = ["lookup","reconcile"].includes(recoveryMode);
    if (expectsLookup) {
      await assert.rejects(tick(provider), /model_request_pending/);
      assert.equal(sent.length, 1);
      pending = false;
    }
    const {outcome} = await tick(provider);
    assert.equal(outcome.output, "done");
    assert.equal(sent.length, expectsLookup ? 1 : 2);
    if (recoveryMode === "idempotent") {
      assert.equal(sent[0].attempt.idempotency_key, sent[1].attempt.idempotency_key);
      assert.equal(sent[1].attempt.attempts, 2);
    }
    const retry = recoveryMode === "resend" ? sent[0].req.estimated_tokens : 0;
    assert.equal(outcome.usage.total_tokens, 7 + retry);
    const trace = await models();
    assert.equal(trace[0].receipt.response.usage.input_tokens, response.usage.input_tokens + retry);
    assert.equal(trace[0].receipt.attempt.attempts, sent.length);
    assert.equal(trace[0].receipt.attempt.mode, recoveryMode);
    assert.equal(events.filter(e=>e.type === "provider_called").length, sent.length);
    assert.equal(events.find(e=>e.estimatedRetryTokens)?.estimatedRetryTokens ?? 0, retry);
    assert.equal(await store.loadRunCheckpoint("default",outcome.runId), null);
  });
}

test("a durable model turn saves the send and the response, not the preparation", async () => {
  const {tick,store} = await scenario();
  const save = store.saveRunCheckpoint.bind(store);
  const states = [];
  store.saveRunCheckpoint = async cmd => {
    const meta = cmd.snapshot.config.host_metadata ?? {};
    states.push(meta.model_attempt?.state ?? (meta.model_decision ? "response" : "other"));
    await save(cmd);
  };
  const provider = {modelId:f.model_id, complete:async()=>response};
  assert.equal((await tick(provider)).outcome.output, "done");
  assert.deepEqual(states, ["sent", "response"]);
});

test("an interrupted prepared request is safe to send once without a lookup", async () => {
  const {tick,store} = await scenario();
  let calls = 0, fail = true;
  const save = store.saveRunCheckpoint.bind(store);
  // A prepared request is not saved on its own. Crash before the send is committed.
  store.saveRunCheckpoint = async cmd => {
    if (fail && cmd.snapshot.config.host_metadata?.model_attempt?.state === "sent") {
      fail = false;
      throw new Error("crash before dispatch");
    }
    await save(cmd);
  };
  const provider = {
    modelId:f.model_id,recoveryMode:"lookup", lookup:async()=>assert.fail("never sent"),
    complete:async()=>assert.fail("unkeyed call"),
    completeKeyed:async(_,a)=>{ calls++; assert.equal(a.attempts,1); return response; },
  };
  await assert.rejects(tick(provider), /crash before dispatch/);
  assert.equal(calls,0);
  assert.equal((await tick(provider)).outcome.output,"done");
  assert.equal(calls,1);
});

test("reconciliation mode blocks HTTP retries, silent downgrades and model changes", async () => {
  const {tick} = await scenario();
  let calls = 0;
  const http = model => new OpenAIProvider({apiKey:"test",model,fetch:async()=>{calls++; throw new Error("lost");}});
  const first = http("v1");
  await assert.rejects(tick(first, "reconcile"), /lost/);
  await assert.rejects(tick(first, "reconcile"), /model_request_pending/);
  await assert.rejects(tick(http("v1")), /model_attempt_mismatch/);
  await assert.rejects(tick(http("v2"), "reconcile"), /model_attempt_mismatch/);
  const result = await tick(first, { mode: "reconcile", lookup: async attempt =>
    ({ outcome: "completed", idempotency_key: attempt.idempotency_key, response }) });
  assert.equal(result.outcome.output, "done");
  assert.equal(calls,1);
});

test("agent recovery applies to bounded runs without mutating a shared model", async () => {
  const flags = [];
  const model = { modelId: "plain", async complete(_, opts) { flags.push(opts?.disableRetries); return response; } };
  await defineAgent({ model, recovery: "reconcile" }).run("Check");
  await defineAgent({ model }).run("Check");
  assert.deepEqual(flags, [true, undefined]);
  await assert.rejects(defineAgent({ model, recovery: "lookup" }).run("No"), { code: "invalid_recovery" });
  await assert.rejects(defineAgent({ model: { ...model, recoveryMode: "lookup" }, recovery: "resend" }).run("No"),
    { code: "invalid_recovery" });
  assert.equal(flags.length, 2);
});
