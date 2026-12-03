import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalResolution,
  buildApprovalDecisions,
  createRuntime,
  defineAgent,
  ReplayProvider,
  resumeAgent,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";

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
