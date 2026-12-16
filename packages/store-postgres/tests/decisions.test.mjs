import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { createRuntime, defineAgent, ReplayProvider, SqliteAgentStore, tool } from "@deepstrike/sdk";
import { collectDecisions } from "@deepstrike/sdk/decisions";
import { effectRunId, goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { PostgresAgentStore, PostgresGoalStore } from "../dist/index.js";

const url = process.env.DEEPSTRIKE_PG_URL;
const kinds = url ? ["sqlite", "pg"] : ["sqlite"];
const ref = { tenantId: "one", goalId: "release/决定队列" };
const spec = {
  goalId: ref.goalId, version: 1, owner: "Lin", target: { tag: "v0.3.5" },
  criteria: ["structure"], checkerVersion: "decisions-v1", requireApproval: true, limits: { budget: 5 },
};
const proof = Buffer.from("verified observation");
const settleMs = 60_000;

async function stores(t, kind) {
  if (kind === "sqlite") {
    const root = mkdtempSync(join(tmpdir(), "ds-decisions-"));
    const location = join(root, "goals.sqlite");
    const goals = new SqliteGoalStore(location);
    t.after(() => {
      goals.close();
      rmSync(root, { force: true, recursive: true });
    });
    await goals.migrate();
    return { location, goals, agents: SqliteAgentStore.open(location + ".agents") };
  }
  const location = "decisions_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query("CREATE SCHEMA " + location);
  const pool = new pg.Pool({ connectionString: url, options: "-c search_path=" + location, max: 6 });
  t.after(async () => {
    await pool.end();
    await admin.query("DROP SCHEMA " + location + " CASCADE");
    await admin.end();
  });
  const goals = new PostgresGoalStore(pool);
  const agents = new PostgresAgentStore(pool);
  await goals.migrate();
  await agents.migrate();
  return { location, goals, agents };
}

async function restarted(kind, location, message) {
  const child = fork(new URL("./decisions_worker.mjs", import.meta.url), [kind, location]);
  const [ready] = await once(child, "message");
  assert.equal(ready, "ready");
  child.send(message);
  const [reply] = await once(child, "message");
  await once(child, "exit");
  if (reply.error) throw new Error(reply.error);
  return reply.queue;
}

for (const kind of kinds) {
  test(kind + " / decision queue gathers every waiting decision and keeps its IDs across a restart", async t => {
    const { location, goals, agents } = await stores(t, kind);
    const owner = goalKey();
    await goals.create(ref.tenantId, spec, owner);
    const key = await goals.grant(ref, owner, 1, "A", ["structure"]);
    const lease = await goals.claim(ref, key, 1, "structure", 600_000);

    // The worker dies after dispatching an irreversible effect, before recording its outcome.
    await assert.rejects(goals.runEffect(ref, key, lease, agents, "submit", proof, async () => {
      throw new Error("worker_crashed");
    }), /worker_crashed/);
    const collect = extra => collectDecisions({ goal: { store: goals, ref, ownerKey: owner }, agentStore: agents,
      settleMs, ...extra });
    // Within the settle window the call may still be running: nothing to decide yet.
    assert.deepEqual((await collect({ now: Date.now() })).items, []);

    await goals.complete(ref, key, lease, "pass", proof);
    const provider = new ReplayProvider([
      { content: "", tool_calls: [{ id: "c_deploy", name: "deploy", arguments: {} }] },
      { content: "Skipped.", tool_calls: [] },
    ]);
    const agent = defineAgent({
      id: "ops", model: provider, deliver: async () => {},
      tools: [tool({ name: "deploy", description: "Deploy", sideEffect: "write_irreversible", execute: async () => "done" })],
      governance: { default_action: "allow", rules: [{ tool_pattern: "deploy", action: "defer" }] },
    });
    const mounted = createRuntime({ store: agents, tenantId: ref.tenantId }).mount(agent);
    await mounted.inbox.push({ source: "user", payload: { goal: "Deploy" } });
    const suspended = (await mounted.tickOnce()).outcome;
    assert.equal(suspended.status, "suspended");
    // Unknown effects of other runs belong to other mandates.
    await agents.beginToolEffect({ tenant_id: ref.tenantId, run_id: "unrelated", call_id: "x", tool_name: "t",
      args_sha256: "0".repeat(64), side_effect: "write_irreversible", lease: null, now_ms: 1 });

    const message = { ref, key: owner, suspensionIds: [suspended.suspensionId], now: Date.now() + settleMs + 1, settleMs };
    const before = await collect(message);
    assert.equal(before.truncated, false);
    assert.deepEqual(before.items.map(d => [d.kind, d.level, d.version, d.decidedBy]), [
      ["approve_calls", "interrupt", 0, "approver"],
      ["reconcile_effect", "interrupt", 0, "owner"],
      ["sign_off", "digest", 1, "owner"],
    ]);
    const effectRun = effectRunId(ref, 1, "structure");
    assert.equal(before.items[1].detail.runId, effectRun);
    assert.deepEqual(before.items[0].detail.calls.map(c => c.callId), ["c_deploy"]);
    assert.equal(before.items[2].id, JSON.stringify([ref.goalId, 1, "sign_off", "goal"]));

    // A fresh process rebuilds the same queue, item for item.
    const { head: _, ...queue } = before;
    assert.deepEqual(await restarted(kind, location, message), queue);

    // Only decisions resolve items. Each disappears with its own resolution.
    await goals.approve(ref, owner, 1, Buffer.from("verified signature"));
    await mounted.resolveApproval(suspended.suspensionId, { approved: false, responder: "alice" });
    assert.equal((await mounted.tickOnce()).outcome.status, "completed");
    assert.deepEqual((await collect(message)).items.map(d => d.kind), ["reconcile_effect"]);
    await agents.finishToolEffect({ tenant_id: ref.tenantId, run_id: effectRun, call_id: "effect", status: "committed",
      result_envelope_json: { reconciled: true }, lease: null, now_ms: Date.now() });
    assert.deepEqual((await collect(message)).items, []);
  });
}
