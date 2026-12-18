// Runs fixtures/taint_cases.json through the TypeScript SDK and the native kernel binding.
import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalResolution,
  defineAgent,
  ReplayProvider,
  resumeAgent,
  runAgent,
  tool,
} from "../dist/index.js";
import { RunKernelHandle } from "../dist/advanced.js";

import { checkKernelCase, runKernelCase, taintFixture as fixture } from "./taint_fixture_helpers.mjs";

function buildAgent(c, counts, classifierCalls) {
  const tools = c.tools.map((t) =>
    tool({
      name: t.name,
      description: t.name,
      trustTier: t.trust_tier,
      sideEffect: t.side_effect,
      sensitive: Boolean(t.sensitive),
      execute: async (_args, ctx) => {
        counts[t.name] = (counts[t.name] ?? 0) + 1;
        if (t.behavior === "throw") throw new Error(t.result);
        if (t.behavior === "mark_tainted") ctx.markTainted();
        return t.result;
      },
    }),
  );
  return defineAgent({
    id: `fx-${c.name}`,
    model: new ReplayProvider(c.script),
    tools,
    ...(c.taint_guard ? { taintGuard: c.taint_guard } : {}),
    ...(c.governance ? { governance: c.governance } : {}),
    ...(c.classifier === "allow_all"
      ? { riskClassifier: async () => (classifierCalls.n++, { decision: "allow" }) }
      : {}),
  });
}

function checkStage(c, i, out, counts, classifierCalls) {
  const e = c.stages[i].expect;
  const where = `${c.name} stage ${i}`;
  assert.equal(out.status, e.status, where);
  if (e.call_id) assert.equal(out.suspensionKind.requests[0].call_id, e.call_id, where);
  if (e.risk_hint) assert.equal(out.suspensionKind.requests[0].risk_hint, e.risk_hint, where);
  for (const [name, n] of Object.entries(e.exec_counts ?? {})) assert.equal(counts[name] ?? 0, n, `${where}: ${name}`);
  if (e.kernel_tainted !== undefined) assert.equal(Boolean(out.snapshot.context.tainted), e.kernel_tainted, where);
  if (e.classifier_calls !== undefined) assert.equal(classifierCalls.n, e.classifier_calls, `${where}: classifier`);
}

for (const c of fixture.host_cases) {
  test(`taint fixture (TS): ${c.name}`, async () => {
    const counts = {};
    const classifierCalls = { n: 0 };
    const agent = buildAgent(c, counts, classifierCalls);
    let out = await runAgent(agent, c.goal, c.trigger_trust ? { triggerTrust: c.trigger_trust } : {});
    checkStage(c, 0, out, counts, classifierCalls);
    for (let i = 1; i < c.stages.length; i++) {
      out = await resumeAgent(agent, {
        runId: out.runId,
        snapshot: out.snapshot,
        suspensionId: out.suspensionId,
        resolution: approvalResolution(out.suspensionKind, { approved: c.stages[i].resume.approved, responder: "fixture" }),
      });
      checkStage(c, i, out, counts, classifierCalls);
    }
  });
}

for (const c of fixture.kernel_cases) {
  test(`taint kernel fixture (TS native): ${c.name}`, () => {
    const result = runKernelCase(c, (config, now) => {
      const started = RunKernelHandle.start(config, now);
      return { kernel: started.kernel, initialStep: started.initialStep };
    });
    checkKernelCase(c, result);
  });
}
