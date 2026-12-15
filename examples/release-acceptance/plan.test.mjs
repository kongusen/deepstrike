import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ReplayProvider, SqliteAgentStore } from "@deepstrike/sdk";
import { WorkGraphExecutor } from "@deepstrike/workgraph";
import { executePlan } from "./dist/graph.js";
import { openLedger, run } from "./dist/ledger.js";
import { planFor, preview as previewState } from "./dist/plan.js";
import { leaseMs, retryMs } from "./dist/worker.js";

const time = 1_800_000_000_000;
const due = time + retryMs;
const scenario = join(import.meta.dirname, "scenario.mjs");
const options = { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ds-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const invoke = (...args) => JSON.parse(execFileSync(process.execPath, args, options));
  const start = (limits, action = "start") => invoke(scenario, dir, action, String(time), "", JSON.stringify(limits));
  const tick = (at = due) => invoke(scenario, dir, "tick", String(at));
  const preview = () => invoke(join(import.meta.dirname, "dist/goal.js"), "plan", dir);
  const calls = () => readFileSync(join(dir, "executors"), "utf8").trim().split("\n");
  const store = () => SqliteAgentStore.open(join(dir, "runtime.sqlite"));
  async function snapshot(plan) {
    const graph = new WorkGraphExecutor({ store: store(), provider: new ReplayProvider([]),
      tenantId: "release", agentId: "release-" + plan.executor });
    return graph.loadSnapshot(plan.graphId);
  }
  return { dir, start, tick, preview, calls, store, snapshot };
}

test("failed graph is replaced across processes; only the missing criterion goes to the reviewer", async t => {
  const { dir, start, preview, tick, snapshot, calls } = setup(t);
  const first = start({ budget: 4, maxAttempts: 2, allowReviewer: true });
  const original = first.plans.find(plan => plan.criterion === "website");
  const failed = await snapshot(original);
  assert.equal(failed.status, "failed");
  assert.equal(failed.nodes.verify.status, "failed");
  assert.deepEqual(failed.criticalPath, ["website", "verify"]);
  const { candidates } = preview();
  assert.equal(candidates.length, 1);
  const [replacement] = candidates;
  assert.equal(replacement.executor, "reviewer");
  assert.equal(replacement.permission, "website:read");
  assert.equal(replacement.estimatedCost, 1);
  assert.equal(replacement.previous, first.checks.website.attemptId);
  assert.deepEqual(replacement.retained.map(ref => ref.sha256),
    [first.checks.artifacts.evidence.sha256, first.checks.smoke.evidence.sha256]);
  assert.deepEqual(tick(due - 1), first);
  const final = tick();
  assert.equal(final.status, "accepted");
  assert.equal(final.used, 4);
  assert.deepEqual(final.spec, first.spec);
  assert.deepEqual(final.checks.artifacts, first.checks.artifacts);
  assert.deepEqual(final.checks.smoke, first.checks.smoke);
  assert.deepEqual(calls(), ["primary:artifacts", "primary:website", "primary:smoke", "reviewer:website"]);
  const last = final.plans.at(-1);
  const completed = await snapshot(last);
  assert.notEqual(last.graphId, original.graphId);
  assert.equal(completed.agentId, "release-reviewer");
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.criticalPath, ["read_en", "read_zh", "verify"]);
  assert.deepEqual(replacement.nodes.map(node => node.id), completed.criticalPath);
  assert.deepEqual(replacement.nodes.map(node => node.deps), [[], ["read_en"], ["read_zh"]]);
  assert.deepEqual(await snapshot(original), failed);
  assert.deepEqual(await run(dir, "status"), final);
  assert.deepEqual(preview().candidates, []);
  assert.deepEqual(tick(due + retryMs), final);
});

test("a throwing executor yields unknown and a real failed node; replacement still requires approval", async t => {
  const { start, tick, snapshot } = setup(t);
  const first = start({ budget: 4, allowReviewer: true, requireApproval: true }, "broken");
  assert.equal(first.checks.website.verdict, "unknown");
  const original = first.plans.find(plan => plan.criterion === "website");
  assert.equal(original.outcome.failedNode, "website");
  assert.equal((await snapshot(original)).nodes.verify.status, "cancelled");
  const next = tick();
  assert.equal(next.plans.at(-1).reason, "unknown");
  assert.equal(next.plans.at(-1).executor, "reviewer");
  assert.equal(next.status, "awaiting_approval");
  assert.equal(next.used, 4);
});

test("registry fallback changes dependencies, preserves the digest prerequisite and never delegates smoke", async t => {
  const { start, tick, snapshot, calls } = setup(t);
  const first = start({ budget: 5, allowReviewer: true }, "delayed");
  assert.equal(first.checks.smoke, undefined);
  const next = tick();
  assert.equal(next.status, "accepted");
  const recovery = next.plans.find(plan => plan.criterion === "artifacts" && plan.attempt === 2);
  assert.equal(recovery.executor, "reviewer");
  assert.deepEqual((await snapshot(recovery)).criticalPath, ["read_npm", "read_pypi", "read_crates_io", "verify"]);
  const smoke = next.plans.find(plan => plan.criterion === "smoke");
  assert.equal(smoke.executor, "primary");
  assert.equal((await snapshot(smoke)).nodes.accepted_artifacts.output, next.checks.artifacts.evidence.sha256);
  assert.equal(calls().filter(name => name.includes("smoke")).length, 1);
});

test("an executor change cannot spend another unit, override a deadline or extend a retry limit", t => {
  for (const [limits, status] of [
    [{ budget: 3 }, "budget_exhausted"], [{ deadline: due }, "expired"], [{ maxAttempts: 1 }, "attempts_exhausted"],
  ]) {
    const { start, tick, calls } = setup(t);
    const first = start({ allowReviewer: true, ...limits }, "broken");
    const next = tick();
    assert.equal(next.status, status);
    assert.deepEqual(next.plans, first.plans);
    assert.equal(calls().length, next.used);
    assert.ok(calls().every(name => name.startsWith("primary:")));
  }
});

test("denied reviewer stays denied across replans; forged routes, cost and retained evidence fail closed", async t => {
  const { start, tick, calls, store, dir } = setup(t);
  const state = start({ budget: 4 });
  const job = state.pending[0];
  const plan = planFor(state.spec, state.checks, job.criterion, job.attempt, state.used + 1);
  assert.equal(plan.executor, "primary");
  const { db, blobs } = openLedger(dir);
  try {
    for (const edit of [{ executor: "reviewer" }, { permission: "publish" }, { estimatedCost: 0 },
      { route: "sandbox" }, { retained: [] }, { version: 2 }]) {
      await assert.rejects(executePlan(store(), blobs, state, job, { ...plan, ...edit },
        () => true, () => due, async () => assert.fail("forged plan executed")), /outside authorized/);
    }
  } finally { db.close(); }
  assert.equal(tick().status, "accepted");
  assert.ok(calls().every(name => name.startsWith("primary:")));
  const ledger = new DatabaseSync(join(dir, "goal.sqlite"));
  try {
    ledger.exec("UPDATE events SET body=json_set(body,'$.plan.executor','reviewer') WHERE id='charge:4'");
  } finally { ledger.close(); }
  await assert.rejects(run(dir, "status"), /Unauthorized/);
});

test("even an explicit smoke execution failure cannot switch to a public-read executor", t => {
  const { start, tick, calls } = setup(t);
  start({ budget: 5, allowReviewer: true }, "broken-smoke");
  const result = tick();
  assert.equal(result.status, "accepted");
  assert.deepEqual(calls().filter(name => name.includes("smoke")), ["primary:smoke", "primary:smoke"]);
  const retry = result.plans.find(plan => plan.criterion === "smoke" && plan.attempt === 2);
  assert.equal(retry.permission, "sandbox:smoke");
  assert.equal(retry.route, "sandbox");
});

test("crash after reserving the last unit cannot launch another graph on recovery", async t => {
  const { dir, start, tick, calls, snapshot } = setup(t);
  start({ budget: 4, allowReviewer: true });
  const crash = spawnSync(process.execPath, [scenario, dir, "tick", String(due), "planned"], options);
  assert.equal(crash.signal, "SIGKILL");
  const next = tick(due + leaseMs + 1);
  assert.equal(next.status, "budget_exhausted");
  assert.equal(next.used, 4);
  assert.equal(await snapshot(next.plans.at(-1)), null);
  assert.equal(calls().length, 3);
});

test("a completed graph with no committed evidence does not close a goal or evade recovery charges", async t => {
  const { dir, start, tick, calls, snapshot } = setup(t);
  const first = start({ budget: 5, allowReviewer: true });
  const crash = spawnSync(process.execPath, [scenario, dir, "tick", String(due), "observed"], options);
  assert.equal(crash.signal, "SIGKILL");
  const interrupted = await run(dir, "status");
  const abandoned = interrupted.plans.at(-1);
  assert.equal((await snapshot(abandoned)).status, "completed");
  assert.equal(abandoned.outcome, undefined);
  assert.equal(interrupted.status, "waiting");
  assert.deepEqual(interrupted.checks, first.checks);
  const final = tick(due + leaseMs + 1);
  assert.equal(final.status, "accepted");
  assert.equal(final.used, 5);
  assert.equal(final.plans.at(-1).attempt, abandoned.attempt);
  assert.notEqual(final.plans.at(-1).graphId, abandoned.graphId);
  assert.equal(calls().filter(name => name === "reviewer:website").length, 2);
});

test("a new contract drops old evidence and can revoke the reviewer without refunding starts", t => {
  const { dir, start, tick, calls, preview } = setup(t);
  start({ budget: 7, allowReviewer: true });
  assert.equal(preview().candidates[0].executor, "reviewer");
  execFileSync(process.execPath, [join(import.meta.dirname, "dist/goal.js"), "revise", dir,
    "--if-version", "1", "--reviewer", "deny"], options);
  const updated = preview();
  assert.equal(updated.used, 3);
  assert.equal(updated.version, 2);
  assert.ok(updated.candidates.every(plan => plan.retained.length === 0));
  const next = tick();
  assert.equal(next.used, 6);
  assert.equal(preview().candidates[0].executor, "primary");
  const final = tick(due + retryMs);
  assert.equal(final.status, "accepted");
  assert.equal(final.used, 7);
  assert.ok(calls().every(name => name.startsWith("primary:")));
  assert.ok(final.plans.at(-1).retained.every(ref => ref.attemptId.includes(":2:")));
});

test("an expired website pass is planned again without spending or carrying stale evidence", async t => {
  const { dir, start, tick } = setup(t);
  start({ allowReviewer: true, requireApproval: true, websiteTtlMs: 1000, budget: 5 });
  const original = tick();
  assert.equal(original.status, "awaiting_approval");
  t.mock.method(Date, "now", () => due + 1000);
  const state = await run(dir, "status");
  const [plan] = previewState(state);
  assert.equal(plan.criterion, "website");
  assert.equal(plan.reason, "expired");
  assert.deepEqual(plan.retained.map(ref => ref.criterion), ["artifacts", "smoke"]);
  assert.equal(state.used, 4);
  const actual = tick(due + 1000);
  assert.equal(actual.used, 5);
  assert.equal(actual.status, "awaiting_approval");
  assert.deepEqual(actual.plans.at(-1).retained, plan.retained);
});
