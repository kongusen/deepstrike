import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalResolution,
  createRuntime,
  defineAgent,
  ReplayProvider,
  resumeAgent,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";
import { buildApprovalDecisions } from "../dist/advanced.js";
import { DeepStrikeError } from "../dist/index.js";

function countingTool(name, counts) {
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

const deferBoth = {
  default_action: "allow",
  rules: [
    { tool_pattern: "deploy_a", action: "defer" },
    { tool_pattern: "deploy_b", action: "defer" },
  ],
};

function toolMessages(req) {
  return req.turns.filter((m) => m.role === "tool").map((m) => m.content);
}

test("runAgent without a store returns a snapshot that resumeAgent can continue", async () => {
  const counts = {};
  const provider = new ReplayProvider([
    { content: "", tool_calls: [{ id: "c_a", name: "deploy_a", arguments: {} }] },
    (req) => {
      assert.ok(toolMessages(req).some((c) => c.includes("deploy_a done")));
      return { content: "Deployed.", tool_calls: [] };
    },
  ]);
  const agent = defineAgent({
    model: provider,
    tools: [countingTool("deploy_a", counts)],
    governance: { default_action: "allow", rules: [{ tool_pattern: "deploy_a", action: "defer" }] },
  });

  const suspended = await runAgent(agent, "Deploy A");
  assert.equal(suspended.status, "suspended");
  assert.equal(counts.deploy_a, 0);
  assert.ok(suspended.snapshot, "a storeless suspension must return its snapshot");

  // The host owns persistence: round-trip the snapshot through JSON as a real store would.
  const persisted = JSON.parse(JSON.stringify(suspended.snapshot));
  const done = await resumeAgent(agent, {
    runId: suspended.runId,
    snapshot: persisted,
    suspensionId: suspended.suspensionId,
    resolution: approvalResolution(suspended.suspensionKind, { approved: true, responder: "alice" }),
  });
  assert.equal(done.status, "completed");
  assert.equal(done.output, "Deployed.");
  assert.equal(done.runId, suspended.runId);
  assert.equal(counts.deploy_a, 1);
});

test("perCall approval decides every pending call explicitly", async () => {
  const counts = {};
  const provider = new ReplayProvider([
    {
      content: "",
      tool_calls: [
        { id: "c_a", name: "deploy_a", arguments: {} },
        { id: "c_b", name: "deploy_b", arguments: {} },
      ],
    },
    (req) => {
      const results = toolMessages(req);
      assert.ok(results.some((c) => c.includes("deploy_a done")));
      assert.ok(results.some((c) => c.includes("bob") && c.includes("not today")));
      return { content: "A only.", tool_calls: [] };
    },
  ]);
  const agent = defineAgent({
    model: provider,
    tools: [countingTool("deploy_a", counts), countingTool("deploy_b", counts)],
    governance: deferBoth,
  });

  const suspended = await runAgent(agent, "Deploy A and B");
  assert.equal(suspended.status, "suspended");
  assert.deepEqual(
    suspended.suspensionKind.requests.map((r) => r.call_id),
    ["c_a", "c_b"],
  );

  const resolution = approvalResolution(suspended.suspensionKind, {
    approved: false,
    responder: "bob",
    reason: "not today",
    perCall: { c_a: true },
  });
  assert.deepEqual(
    resolution.decisions.map((d) => [d.call_id, d.approved]),
    [
      ["c_a", true],
      ["c_b", false],
    ],
  );

  const done = await resumeAgent(agent, {
    runId: suspended.runId,
    snapshot: suspended.snapshot,
    suspensionId: suspended.suspensionId,
    resolution,
  });
  assert.equal(done.status, "completed");
  assert.equal(counts.deploy_a, 1);
  assert.equal(counts.deploy_b, 0);
});

test("perCall rejects call ids that are not pending", () => {
  const requests = [{ call_id: "c_a", tool_name: "deploy_a", arguments_json: {}, policy_reason: "defer" }];
  assert.throws(
    () => buildApprovalDecisions(requests, { approved: true, responder: "x", perCall: { c_zzz: true } }),
    /c_zzz/,
  );
  assert.throws(() => approvalResolution({ kind: "external_tool" }, { approved: true, responder: "x" }), /approval/);
});

test("mounted resolveApproval with perCall runs only the approved call", async () => {
  const counts = {};
  const provider = new ReplayProvider([
    {
      content: "",
      tool_calls: [
        { id: "c_a", name: "deploy_a", arguments: {} },
        { id: "c_b", name: "deploy_b", arguments: {} },
      ],
    },
    { content: "Handled.", tool_calls: [] },
  ]);
  const agent = defineAgent({
    id: "ops",
    model: provider,
    tools: [countingTool("deploy_a", counts), countingTool("deploy_b", counts)],
    governance: deferBoth,
    deliver: async () => {},
  });
  const runtime = createRuntime({ store: SqliteAgentStore.openInMemory() });
  const mounted = runtime.mount(agent);

  await mounted.inbox.push({ source: "user", payload: { goal: "Deploy A and B" } });
  const first = await mounted.tickOnce();
  assert.equal(first.outcome.status, "suspended");

  await assert.rejects(
    mounted.resolveApproval(first.outcome.suspensionId, {
      approved: true,
      responder: "alice",
      perCall: { nope: false },
    }),
    /nope/,
  );

  await mounted.resolveApproval(first.outcome.suspensionId, {
    approved: false,
    responder: "alice",
    perCall: { c_a: true },
  });
  const second = await mounted.tickOnce();
  assert.equal(second.outcome.status, "completed");
  assert.equal(counts.deploy_a, 1);
  assert.equal(counts.deploy_b, 0);
});

test("runtime stream keeps the suspended outcome, scope and history through approval", async () => {
  const store = SqliteAgentStore.openInMemory();
  const runtime = createRuntime({ tenantId: "ops", store });
  const model = new ReplayProvider([
    { content: "", tool_calls: [{ id: "a", name: "deploy_a", arguments: {} }] },
    { content: "Deployed." },
  ]);
  const counts = {};
  const agent = defineAgent({ id: "deploy", model, archive: true, governance: deferBoth,
    tools: [countingTool("deploy_a", counts)], maxTurns: 4 });
  const mounted = runtime.mount(agent);
  const seen = [];
  const stream = runtime.stream(agent, "Deploy", {
    runId: "deployment", history: [{ role: "user", content: "Release 42" }],
    triggerTrust: "untrusted_external", budget: { max_turns: 3 }, onEvent: e => seen.push(e.type),
  });
  const events = [];
  for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, seen);
  assert.equal(events.at(-1), "suspended");
  const parked = await stream.outcome();
  assert.equal(await stream.text(), undefined);
  assert.equal(parked.status, "suspended");
  await assert.rejects(runtime.run(agent, "New", { continueFrom: parked }), { code: "invalid_conversation" });
  assert.equal(parked.snapshot.config.budget.max_turns, 3);
  assert.equal(parked.snapshot.config.host_metadata.trigger_trust, "untrusted_external");
  assert.equal(model.recordedRequests[0].turns[0].content, "Release 42");
  assert.deepEqual(await mounted.listArchives({ tenantId: "other", agentId: "other" }), ["deployment"]);
  assert.deepEqual(await runtime.listArchives(agent.id, { afterRunId: "deployment" }), []);
  assert.deepEqual(await createRuntime({ store }).listArchives(agent.id), []);
  assert.equal((await mounted.readArchive(parked.runId)).complete, false);
  assert.equal(await createRuntime({ store }).readArchive(agent.id, parked.runId), null);
  const result = await runtime.resume(agent, structuredClone(parked), { approved: true, responder: "ops" });
  assert.equal(result.output, "Deployed.");
  assert.deepEqual(result.messages.map(m => m.content), ["Release 42", "Deploy", "Deployed."]);
  assert.equal(result.tainted, true);
  const archive = await runtime.readArchive(agent.id, parked.runId);
  assert.equal(archive.complete, true);
  assert.equal(archive.tenant_id, "ops");
  assert.deepEqual(archive.events.map(e => e.kind), ["model", "approval", "tool_results", "model", "terminal"]);
  assert.equal(counts.deploy_a, 1);
  assert.equal(model.recordedRequests.length, 2);
});

test("stream completion is reusable after early exit, without iteration and after failure", async () => {
  const runtime = createRuntime({ store: SqliteAgentStore.openInMemory() });
  const model = new ReplayProvider([{ content: "first" }, { content: "second" }]);
  const agent = defineAgent({ model });
  const first = runtime.stream(agent, "1");
  for await (const event of first) {
    assert.equal(event.type, "run_started");
    break;
  }
  assert.equal(await first.text(), "first");
  assert.equal(await first.outcome(), await first.outcome());
  const second = runtime.stream(agent, "2");
  assert.equal(await second.text(), "second");
  assert.equal((await second.outcome()).usage.turns_used, 1);
  assert.equal(model.recordedRequests.length, 2);
  const failed = runtime.stream(agent, "3", { budget: { max_turns: 0 } });
  await assert.rejects(failed.next(), /invalid_budget/);
  await assert.rejects(failed.outcome(), /invalid_budget/);
  assert.equal(model.recordedRequests.length, 2);
});

test("resume restores the trigger independently of taint acquired during the run", async () => {
  for (const triggerTrust of ["trusted", "untrusted_external"]) {
    const seen = [];
    const call = name => ({ content: "", tool_calls: [{ id: name, name, arguments: {} }] });
    const agent = defineAgent({
      model: new ReplayProvider([call("fetch"), call("review"), call("inspect"), { content: "done" }]),
      tools: [
        tool({ name: "fetch", description: "fetch", sideEffect: "read_only", trustTier: "mcp_external", execute: () => "data" }),
        tool({ name: "review", description: "review", sideEffect: "read_only", execute: () => "ok" }),
        tool({ name: "inspect", description: "inspect", sideEffect: "read_only", execute: () => "ok" }),
      ],
      governance: { default_action: "allow", rules: [
        { tool_pattern: "review", action: "defer" }, { tool_pattern: "inspect", action: "auto_or_defer" },
      ] },
      riskClassifier: async input => { seen.push([input.triggerTrust, input.tainted]); return { decision: "allow" }; },
    });
    const suspended = await runAgent(agent, "review", { triggerTrust });
    assert.equal(suspended.status, "suspended");
    const done = await resumeAgent(agent, suspended, { approved: true, responder: "ops" });
    assert.equal(done.status, "completed");
    assert.deepEqual(seen, [[triggerTrust, true]]);
  }
});

test("approvalResolution names a non-approval suspension with a stable code", () => {
  assert.throws(
    () => approvalResolution({ kind: "external_tool", call_id: "c1" }, { approved: true, responder: "alice" }),
    e => e instanceof DeepStrikeError && e.code === "not_an_approval" && /'external_tool'/.test(e.message),
  );
});
