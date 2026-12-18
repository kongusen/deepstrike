import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  AesGcmEnvelopeCodec,
  DatabaseServiceHandler,
  MemoryS3Client,
  RemoteRpcAgentStore,
  RemoteRpcBlobStore,
  S3BlobStore,
} from "../../store-postgres/dist/index.js";
import {
  createRuleRiskClassifier,
  defineAgent,
  SqliteAgentStore,
  tool,
} from "../../../sdks/typescript/dist/index.js";
import {
  computeCriticalPath,
  renderMermaid,
  validateWorkGraph,
  WorkGraphExecutor,
  WorkGraphValidationError,
} from "../dist/index.js";

test("DAG validation, critical path scheduling, and Mermaid status visualization", () => {
  assert.throws(
    () =>
      validateWorkGraph({
        graphId: "cyclic",
        nodes: [
          { id: "a", kind: "agent", deps: ["b"], prompt: "a" },
          { id: "b", kind: "agent", deps: ["a"], prompt: "b" },
        ],
      }),
    WorkGraphValidationError,
  );

  assert.throws(
    () =>
      validateWorkGraph({
        graphId: "missing-dep",
        nodes: [{ id: "a", kind: "agent", deps: ["ghost"], prompt: "a" }],
      }),
    WorkGraphValidationError,
  );

  const spec = {
    graphId: "cp-test",
    nodes: [
      { id: "start", kind: "agent", deps: [], prompt: "s", estimatedWeight: 5 },
      { id: "fast", kind: "agent", deps: ["start"], prompt: "f", estimatedWeight: 3 },
      { id: "slow_1", kind: "agent", deps: ["start"], prompt: "s1", estimatedWeight: 20 },
      { id: "slow_2", kind: "agent", deps: ["slow_1"], prompt: "s2", estimatedWeight: 15 },
      { id: "join", kind: "reduce", deps: ["fast", "slow_2"], reducer: () => "ok", estimatedWeight: 1 },
    ],
  };
  validateWorkGraph(spec);
  const { criticalPath, priorityByNode } = computeCriticalPath(spec);
  assert.deepEqual(criticalPath, ["start", "slow_1", "slow_2", "join"]);
  assert.ok(priorityByNode.slow_1 > priorityByNode.fast);

  const mermaid = renderMermaid(spec, {
    graphId: "cp-test",
    tenantId: "default",
    agentId: "a",
    groupId: "wg:cp-test",
    status: "suspended",
    criticalPath,
    nodes: {
      start: { id: "start", kind: "agent", status: "completed" },
      fast: { id: "fast", kind: "agent", status: "completed" },
      slow_1: { id: "slow_1", kind: "agent", status: "suspended" },
      slow_2: { id: "slow_2", kind: "agent", status: "pending" },
      join: { id: "join", kind: "reduce", status: "pending" },
    },
    updatedAtMs: 1,
  });
  assert.match(mermaid, /flowchart LR/);
  assert.match(mermaid, /slow_1\[.*\]:::suspended/);
  assert.match(mermaid, /start --> slow_1/);
});

test("Declarative DAG cross-approval suspension + restart recovery + 0-token reduce over RemoteRpcAgentStore & S3BlobStore", async () => {
  const backendStore = SqliteAgentStore.openInMemory();
  const codec = new AesGcmEnvelopeCodec({ keyId: "wg-k1", key: randomBytes(32) });
  const backendBlob = new S3BlobStore({ client: new MemoryS3Client(), bucket: "ds-wg-blobs", codec });
  const handler = new DatabaseServiceHandler({
    store: backendStore,
    blobStore: backendBlob,
    authorizeTenant: (tok, tenant) => tok === `tok-${tenant}`,
  });
  const transport = async (req) => handler.handleRpc(req);

  const rpcStore = new RemoteRpcAgentStore({ transport, bearerToken: "tok-acme" });
  const rpcBlob = new RemoteRpcBlobStore({ transport, bearerToken: "tok-acme" });

  let deployCount = 0;
  const callCounts = { plan: 0, branch_a: 0, branch_b: 0, final_report: 0 };

  const deployStaging = tool({
    name: "deploy_staging",
    description: "Deploy release to staging",
    sideEffect: "write_irreversible",
    execute: async (args) => {
      deployCount += 1;
      return `staging-deployed:${args.tag}`;
    },
  });

  const routedProvider = {
    async complete(req) {
      const text = req.state_turn;
      if (text.includes("[NODE_PLAN]")) {
        callCounts.plan += 1;
        return { content: "PLAN_READY", tool_calls: [], usage: { input_tokens: 50, output_tokens: 10 } };
      }
      if (text.includes("[NODE_BRANCH_A]")) {
        callCounts.branch_a += 1;
        return { content: "A_OK(from=PLAN_READY)", tool_calls: [], usage: { input_tokens: 40, output_tokens: 10 } };
      }
      if (text.includes("[NODE_BRANCH_B]")) {
        callCounts.branch_b += 1;
        const toolResults = req.turns.filter((t) => t.role === "tool");
        if (toolResults.length === 0) {
          return {
            content: "",
            tool_calls: [{ id: "dep_b", name: "deploy_staging", arguments: { tag: "v0.3.0-rc1" } }],
            usage: { input_tokens: 60, output_tokens: 15 },
          };
        }
        return {
          content: `B_OK(${toolResults[0].content})`,
          tool_calls: [],
          usage: { input_tokens: 45, output_tokens: 10 },
        };
      }
      if (text.includes("[NODE_FINAL]")) {
        callCounts.final_report += 1;
        return {
          content: `REPORT::${text}`,
          tool_calls: [],
          usage: { input_tokens: 30, output_tokens: 10 },
        };
      }
      throw new Error(`Unexpected prompt in routedProvider: ${text}`);
    },
  };

  let now = 1_767_700_000_000;
  const spec = {
    graphId: "release-pipeline",
    tenantId: "acme",
    agentId: "release-bot",
    maxConcurrent: 2,
    nodes: [
      { id: "plan", kind: "agent", deps: [], prompt: "[NODE_PLAN] Create release plan", estimatedWeight: 10 },
      {
        id: "branch_a",
        kind: "agent",
        deps: ["plan"],
        prompt: (deps) => `[NODE_BRANCH_A] audit=${deps.plan}`,
        estimatedWeight: 5,
      },
      {
        id: "branch_b",
        kind: "agent",
        deps: ["plan"],
        prompt: (deps) => `[NODE_BRANCH_B] deploy=${deps.plan}`,
        tools: [deployStaging],
        governance: { rules: [{ tool_pattern: "deploy_staging", action: "auto_or_defer" }] },
        riskClassifier: createRuleRiskClassifier({ highRiskTools: ["deploy_staging"] }),
        estimatedWeight: 20,
      },
      {
        id: "merge_reduce",
        kind: "reduce",
        deps: ["branch_a", "branch_b"],
        reducer: (deps) => `MERGED[${deps.branch_a} + ${deps.branch_b}]`,
        estimatedWeight: 1,
      },
      {
        id: "final_report",
        kind: "agent",
        deps: ["merge_reduce"],
        prompt: (deps) => `[NODE_FINAL] ${deps.merge_reduce}`,
        estimatedWeight: 5,
      },
    ],
  };

  // Phase 1: Executor 1 runs until branch_b suspends for approval
  const exec1 = new WorkGraphExecutor({
    store: rpcStore,
    blobStore: rpcBlob,
    provider: routedProvider,
    tenantId: "acme",
    agentId: "release-bot",
    now: () => now,
  });
  const res1 = await exec1.run(spec);
  assert.equal(res1.status, "suspended");
  assert.equal(res1.suspendedNodes.length, 1);
  assert.equal(res1.suspendedNodes[0].nodeId, "branch_b");
  assert.equal(res1.snapshot.nodes.plan.status, "completed");
  assert.equal(res1.snapshot.nodes.branch_a.status, "completed");
  assert.equal(res1.snapshot.nodes.merge_reduce.status, "pending");
  assert.equal(res1.snapshot.nodes.final_report.status, "pending");
  assert.equal(deployCount, 0);

  const callsBeforeRestart = { ...callCounts };
  assert.deepEqual(callsBeforeRestart, { plan: 1, branch_a: 1, branch_b: 1, final_report: 0 });

  // Phase 2: Simulated process crash & restart with a brand-new WorkGraphExecutor
  now += 60_000;
  const exec2 = new WorkGraphExecutor({
    store: rpcStore,
    blobStore: rpcBlob,
    provider: routedProvider,
    tenantId: "acme",
    agentId: "release-bot",
    now: () => now,
  });
  const res2 = await exec2.resumeApproval(spec, res1.suspendedNodes[0].suspensionId, {
    approved: true,
    responder: "alice",
    reason: "staging signoff",
  });

  assert.equal(res2.status, "completed");
  assert.equal(deployCount, 1);
  // Upstream nodes were NOT re-run after restart
  assert.equal(callCounts.plan, 1);
  assert.equal(callCounts.branch_a, 1);
  // Zero-token reducer combined both outputs cleanly
  assert.equal(res2.outputs.merge_reduce, "MERGED[A_OK(from=PLAN_READY) + B_OK(staging-deployed:v0.3.0-rc1)]");
  assert.equal(res2.snapshot.nodes.merge_reduce.tokensUsed, 0);
  assert.match(res2.outputs.final_report, /MERGED\[A_OK\(from=PLAN_READY\) \+ B_OK\(staging-deployed:v0\.3\.0-rc1\)\]/);
  assert.match(res2.mermaid, /✅ final_report/);
});

test("WorkGraph Step Memoization re-run hits cache at 0 tokens and cancel propagates cleanly", async () => {
  const store = SqliteAgentStore.openInMemory();
  let llmCalls = 0;
  const provider = {
    async complete(req) {
      llmCalls += 1;
      return { content: `ok:${req.turn}`, tool_calls: [], usage: { input_tokens: 10, output_tokens: 5 } };
    },
  };
  const spec = {
    graphId: "memo-dag",
    nodes: [
      { id: "n1", kind: "agent", deps: [], prompt: "step 1" },
      { id: "n2", kind: "reduce", deps: ["n1"], reducer: (d) => `sum(${d.n1})` },
    ],
  };
  const exec = new WorkGraphExecutor({ store, provider, now: () => 1_000 });
  const first = await exec.run(spec);
  assert.equal(first.status, "completed");
  assert.equal(llmCalls, 1);

  // Re-running the same WorkGraphSpec hits RunGroup Step Memoization -> 0 extra LLM calls!
  const second = await exec.run(spec);
  assert.equal(second.status, "completed");
  assert.equal(second.outputs.n2, "sum(ok:1)");
  assert.equal(second.snapshot.nodes.n1.memoHit, true);
  assert.equal(llmCalls, 1);

  const cancelled = await exec.cancel(spec, "operator stop");
  assert.equal(cancelled.status, "cancelled");
  const grp = await store.getRunGroup("default", "wg:memo-dag");
  assert.equal(grp.status, "cancelled");
});

test("WorkGraph runs WorkNodeSpec backed by defineAgent and attaches RunLineage", async () => {
  const store = SqliteAgentStore.openInMemory();
  const seenEvents = [];
  const analyzer = defineAgent({
    id: "analyzer",
    systemPrompt: "ANALYZER_PROMPT",
    model: {
      async complete(req) {
        return { content: `ANALYZED:${req.system_stable}`, tool_calls: [], usage: { input_tokens: 5, output_tokens: 2 } };
      },
    },
  });
  const exec = new WorkGraphExecutor({
    store,
    provider: analyzer.spec.model,
    onEvent: (ev) => seenEvents.push(ev),
  });
  const res = await exec.run({
    graphId: "agent-spec-dag",
    nodes: [
      { id: "analyze", kind: "agent", deps: [], agent: analyzer, prompt: "Inspect repo" },
      { id: "wrap", kind: "reduce", deps: ["analyze"], reducer: (d) => `[WRAP] ${d.analyze}` },
    ],
  });
  assert.equal(res.status, "completed");
  assert.equal(res.outputs.wrap, "[WRAP] ANALYZED:ANALYZER_PROMPT");
  assert.ok(seenEvents.some((e) => e.lineage?.agentId === "analyzer" && e.lineage?.groupId === "wg:agent-spec-dag"));
});

function approvalGraph(maxConcurrent = 1) {
  const store = SqliteAgentStore.openInMemory();
  const calls = { provider: 0, writes: 0 };
  const provider = {
    modelId: "m1",
    async complete(req) {
      calls.provider++;
      if (req.state_turn.includes("check") && !req.turns.some(t => t.role === "tool")) {
        return {
          content: "", tool_calls: [{ id: "t1", name: "act", arguments: { key: 1 } }],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      }
      return { content: "ok", tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
  };
  const spec = {
    graphId: "approvals",
    maxConcurrent,
    nodes: [{
      id: "first", kind: "agent", deps: [], prompt: "check",
      tools: [tool({
        name: "act", description: "Apply change", sideEffect: "write_reversible",
        execute: async () => { calls.writes++; return "done"; },
      })],
      governance: { rules: [{ tool_pattern: "act", action: "defer" }] },
    }],
  };
  const executor = () => new WorkGraphExecutor({ store, provider });
  const approve = (id) => executor().resumeApproval(spec, id, { approved: true, responder: "operator" });
  return { store, calls, provider, spec, executor, approve };
}

test("two fresh executors reading the same approval execute a reversible tool only once", async () => {
  const { store, calls, spec, executor, approve } = approvalGraph();
  const first = await executor().run(spec);
  const id = first.suspendedNodes[0].suspensionId;
  const load = store.loadSuspension.bind(store);
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  let reads = 0;
  store.loadSuspension = async (...args) => {
    const row = await load(...args);
    if (++reads === 2) release();
    await barrier;
    return row;
  };
  const outcomes = await Promise.allSettled([approve(id), approve(id)]);
  assert.deepEqual(outcomes.filter(o => o.status === "fulfilled").map(o => o.value.status), ["completed"]);
  assert.match(outcomes.find(o => o.status === "rejected").reason.message, /revision conflict/i);
  await assert.rejects(approve(id), /not awaiting approval/);
  assert.deepEqual(calls, { provider: 2, writes: 1 });
  assert.equal((await executor().loadSnapshot(spec.graphId)).status, "completed");
});

test("approval validates the original run, calls, expiry and configuration before claiming", async () => {
  const { store, calls, provider, spec, executor, approve } = approvalGraph();
  const first = await executor().run(spec);
  const id = first.suspendedNodes[0].suspensionId;
  provider.modelId = "changed";
  await assert.rejects(approve(id), /no longer matches/);
  provider.modelId = "m1";
  const load = store.loadSuspension.bind(store);
  store.loadSuspension = async (...args) => ({ ...await load(...args), run_id: "foreign" });
  await assert.rejects(approve(id), /no longer matches/);
  store.loadSuspension = async (...args) => {
    const row = await load(...args);
    row.kind.requests[0].arguments_json.key = 2;
    return row;
  };
  await assert.rejects(approve(id), /no longer matches/);
  store.loadSuspension = async (...args) => ({ ...await load(...args), expires_at_ms: 1 });
  await assert.rejects(approve(id), /expired/);
  store.loadSuspension = load;
  assert.deepEqual(calls, { provider: 1, writes: 0 });
  assert.equal((await approve(id)).status, "completed");
  assert.equal(calls.writes, 1);
});

test("a lost acknowledgement after the approval claim prevents replay by run or resume", async () => {
  const { store, calls, spec, executor, approve } = approvalGraph();
  const first = await executor().run(spec);
  const id = first.suspendedNodes[0].suspensionId;
  const write = store.upsertMemory.bind(store);
  store.upsertMemory = async cmd => {
    await write(cmd);
    throw new Error("lost acknowledgement");
  };
  await assert.rejects(approve(id), /lost acknowledgement/);
  store.upsertMemory = write;
  await assert.rejects(approve(id), /not awaiting approval/);
  await assert.rejects(executor().run(spec), /Reconcile/);
  assert.deepEqual(calls, { provider: 1, writes: 0 });
  assert.equal((await executor().cancel(spec)).status, "cancelled");
});

test("a suspended parentless run holds its permit, while an independent reducer can progress", async () => {
  const { calls, spec, executor, approve } = approvalGraph(1);
  spec.nodes.push(
    { id: "second", kind: "agent", deps: [], prompt: "independent" },
    { id: "reduce", kind: "reduce", deps: [], reducer: () => "free" },
  );
  const first = await executor().run(spec);
  assert.equal(first.status, "suspended");
  assert.equal(first.snapshot.nodes.second.status, "pending");
  assert.equal(first.outputs.reduce, "free");
  assert.deepEqual((await executor().run(spec)).suspendedNodes, first.suspendedNodes);
  assert.deepEqual(calls, { provider: 1, writes: 0 });
  const final = await approve(first.suspendedNodes[0].suspensionId);
  assert.equal(final.status, "completed");
  assert.equal(final.outputs.second, "ok");
  assert.deepEqual(calls, { provider: 3, writes: 1 });
  await executor().cancel(spec);
  await assert.rejects(executor().run(spec), /cancelled/);
  assert.equal((await executor().loadSnapshot(spec.graphId)).status, "cancelled");
  assert.deepEqual(calls, { provider: 3, writes: 1 });
});

test("cancellation wins over an in-flight result and fences the next effect", async () => {
  const { calls, spec, provider, executor } = approvalGraph();
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  spec.nodes[0].governance = { rules: [{ tool_pattern: "act", action: "allow" }] };
  const complete = provider.complete;
  provider.complete = async req => {
    started();
    await blocked;
    return complete(req);
  };
  const running = executor().run(spec);
  await entered;
  await executor().cancel(spec);
  release();
  await assert.rejects(running, /cancelled|revision conflict/i);
  assert.equal((await executor().loadSnapshot(spec.graphId)).status, "cancelled");
  assert.equal(calls.writes, 0);
});

test("WorkGraph memoization includes the model, execution privileges, directives, budget and taint", async () => {
  const { calls, spec, provider, executor } = approvalGraph();
  const node = spec.nodes[0];
  node.prompt = "no action";
  node.agent = { id: "worker", model: provider };
  const run = async () => (await executor().run(spec)).snapshot.nodes.first.memoHit === true;
  assert.equal(await run(), false);
  assert.equal(await run(), true);
  const changes = [
    () => { provider.modelId = "m2"; },
    () => { node.governance = { rules: [{ tool_pattern: "act", action: "deny" }] }; },
    () => { node.tools[0].schema.description = "Different operation"; },
    () => { node.tools[0].sideEffect = "write_irreversible"; },
    () => { node.agent.id = "other"; },
    () => { node.agent.directives = ["only review"]; },
    () => { node.agent.maxTurns = 4; },
    () => { node.tainted = true; },
  ];
  for (const change of changes) {
    change();
    assert.equal(await run(), false, change.toString());
    assert.equal(await run(), true);
  }
  assert.equal(calls.provider, 1 + changes.length);
});

test("cancellation retries a conflicting final snapshot revision", async () => {
  const { store, spec, executor } = approvalGraph();
  const first = await executor().run(spec);
  const write = store.upsertMemory.bind(store);
  let count = 0;
  store.upsertMemory = async cmd => {
    if (++count === 1) await write({ ...cmd, body_markdown: JSON.stringify(first.snapshot) });
    return write(cmd);
  };
  assert.equal((await executor().cancel(spec)).status, "cancelled");
  assert.equal(count, 2);
  assert.equal((await executor().loadSnapshot(spec.graphId)).status, "cancelled");
});

test("model memory cannot authorize WorkGraph execution", async () => {
  const { store, spec, executor, approve, calls } = approvalGraph();
  const first = await executor().run(spec);
  const read = store.listMemoryDocuments.bind(store);
  store.listMemoryDocuments = async (...args) => (await read(...args)).map(doc => ({ ...doc, updated_by: "model" }));
  await assert.rejects(approve(first.suspendedNodes[0].suspensionId), /Untrusted/);
  assert.equal(calls.writes, 0);
});
