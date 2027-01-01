// Follow-ups of failed runs, memory proposals from untrusted wakeups, shared memory and memory search.
import assert from "node:assert/strict";
import test from "node:test";
import { createRuntime, defineAgent, ReplayProvider, SqliteAgentStore, tool } from "../dist/index.js";

const look = tool({
  name: "look", description: "look", sideEffect: "read_only",
  parameters: { type: "object", properties: {} }, execute: async () => "ok",
});
const call = (name, args = {}, id = name) => ({ content: "", tool_calls: [{ id, name, arguments: args }] });
const done = { content: "done", tool_calls: [] };
const NOW = 1_000_000;

/** The commands that stored a run's result. */
function completions(store) {
  const seen = [];
  const complete = store.completeRun.bind(store);
  store.completeRun = async (cmd) => { const res = await complete(cmd); seen.push(cmd); return res; };
  return seen;
}

function mount(spec, turns, runtime = {}) {
  const store = runtime.store ?? SqliteAgentStore.openInMemory();
  const model = new ReplayProvider(turns);
  const handle = createRuntime({ store, now: () => NOW, ...runtime }).mount(
    defineAgent({ id: "a", model, maxTurns: 1, tools: [look], ...spec }),
  );
  return { store, model, handle };
}

// ── Failed runs ─────────────────────────────────────────────────────────────

test("a failed run queues the host's follow-up with its result, and attempts are counted", async () => {
  const seen = [];
  const { store, model, handle } = mount({
    onRunFailed: (info) => {
      seen.push(info);
      return info.attempt < 3 ? { payload: { goal: info.goal }, delayMs: 1_000 } : null;
    },
  }, [call("look"), call("look"), call("look")]);
  const stored = completions(store);
  await handle.inbox.push({ source: "user", payload: { goal: "handle the order" } });

  const first = await handle.tickOnce(NOW);
  assert.equal(first.outcome.status, "failed");
  // One command carries the result, the acknowledgement and the follow-up.
  assert.deepEqual([stored[0].status, stored[0].acked_inbox_ids.length, stored[0].follow_up_inbox_events.length], ["failed", 1, 1]);
  assert.equal((await handle.tickOnce(NOW + 999)).woke, false);
  const second = await handle.tickOnce(NOW + 1_000);
  assert.notEqual(second.outcome.runId, first.outcome.runId);
  await handle.tickOnce(NOW + 2_000);
  assert.equal((await handle.tickOnce(NOW + 60_000)).woke, false);
  assert.deepEqual(seen.map((i) => [i.attempt, i.goal, i.tainted]), [1, 2, 3].map((n) => [n, "handle the order", false]));
  assert.equal(model.recordedRequests.length, 3);
});

test("without a follow-up a failed run still acknowledges its events", async () => {
  for (const onRunFailed of [undefined, () => null]) {
    const { handle } = mount({ onRunFailed }, [call("look")]);
    await handle.inbox.push({ source: "user", payload: { goal: "g" } });
    assert.equal((await handle.tickOnce(NOW)).outcome.status, "failed");
    assert.equal((await handle.tickOnce(NOW + 3_600_000)).woke, false);
  }
});

test("the follow-up of a tainted run stays untrusted", async () => {
  const taints = [];
  const { handle } = mount({
    onRunFailed: ({ goal, tainted, attempt }) => {
      taints.push(tainted);
      return attempt === 1 ? { payload: { goal }, source: "host", triggerTrust: "trusted" } : null;
    },
  }, [call("look"), call("look")]);
  await handle.inbox.push({ source: "mail", triggerTrust: "untrusted_external", payload: { goal: "g" } });
  await handle.tickOnce(NOW);
  await handle.tickOnce(NOW);
  assert.deepEqual(taints, [true, true]);
});

test("a run that fails after an approval still reports its original goal and attempt", async () => {
  const pay = tool({
    name: "pay", description: "pay", sideEffect: "write_irreversible",
    parameters: { type: "object", properties: {} }, execute: async () => "paid",
  });
  const seen = [];
  const { handle } = mount({
    tools: [look, pay], maxTurns: 2,
    governance: { rules: [{ tool_pattern: "pay", action: "defer" }] },
    onRunFailed: (info) => {
      seen.push(info);
      return info.attempt === 1 ? { payload: { goal: info.goal } } : null;
    },
  }, [call("look"), call("look"), call("pay"), call("look")]);
  await handle.inbox.push({ source: "user", payload: { goal: "settle it" } });
  await handle.tickOnce(NOW);
  const parked = await handle.tickOnce(NOW);
  assert.equal(parked.outcome.status, "suspended");
  await handle.resolveApproval(parked.outcome.suspensionId, { approved: true, responder: "me" });
  assert.equal((await handle.tickOnce(NOW)).outcome.status, "failed");
  assert.deepEqual(seen.map((i) => [i.attempt, i.goal]), [[1, "settle it"], [2, "settle it"]]);
  assert.equal(seen[1].batch.primary.kind, "suspension_resolved");
  assert.deepEqual(seen[1].outcome.effects.map((e) => e.status), ["committed"]);
});

test("a failing handler or an invalid follow-up stores nothing and retries the wakeup", async () => {
  const bad = [
    () => { throw new Error("queue offline"); },
    () => ({ payload: { suspension_id: "s" }, kind: "suspension_resolved" }),
    () => ({ payload: "text" }),
  ];
  for (const fail of bad) {
    let calls = 0;
    const { store, handle } = mount({
      onRunFailed: () => (++calls === 1 ? fail() : null),
    }, [call("look"), call("look")]);
    const stored = completions(store);
    await handle.inbox.push({ source: "user", payload: { goal: "g" } });
    await assert.rejects(handle.tickOnce(NOW), /queue offline|reserved kind|must be an object/);
    assert.equal(stored.length, 0);
    assert.equal((await handle.tickOnce(NOW + 60_000)).outcome.status, "failed");
    assert.equal(calls, 2);
  }
});

// ── Memory proposals ────────────────────────────────────────────────────────

const propose = call("propose_memory", { slot: "preferences", name: "style", summary: "s", content: "be brief" });

test("an untrusted wakeup can propose memory only with the option and a reviewer", async () => {
  const reviewer = (accepted, seen) => (p) => { seen.push(p.tainted); return { accepted }; };
  const wake = async (spec) => {
    const env = mount({ maxTurns: 3, ...spec }, [propose, done]);
    await env.handle.inbox.push({ source: "mail", triggerTrust: "untrusted_external", payload: { goal: "g" } });
    await env.handle.tickOnce(NOW);
    return {
      offered: env.model.recordedRequests[0].tools.some((t) => t.name === "propose_memory"),
      stored: (await env.store.listMemoryDocuments("default", "a")).length,
    };
  };
  const seen = [];
  assert.deepEqual(await wake({ onMemoryProposal: reviewer(true, seen) }), { offered: false, stored: 0 });
  assert.deepEqual(await wake({ taintedMemoryProposals: true }), { offered: false, stored: 0 });
  assert.deepEqual(seen, []);
  const on = { taintedMemoryProposals: true };
  assert.deepEqual(await wake({ ...on, onMemoryProposal: reviewer(false, seen) }), { offered: true, stored: 0 });
  assert.deepEqual(await wake({ ...on, onMemoryProposal: reviewer(true, seen) }), { offered: true, stored: 1 });
  assert.deepEqual(seen, [true, true]);
});

// ── Shared memory ───────────────────────────────────────────────────────────

test("a run reads in full the shared documents its index lists, and no others", async () => {
  for (const triggerTrust of ["trusted", "untrusted_external"]) {
    const store = SqliteAgentStore.openInMemory();
    const put = (agent_id, name, body_markdown, pinned = true) => store.upsertMemory({
      tenant_id: "default", agent_id, slot: "active_tasks", name, summary: `${name} summary`, body_markdown, pinned,
      updated_by: "host", now_ms: 1,
    });
    await put("team", "big", "y".repeat(20_000) + "TAIL");
    const read = (record_id, id) => call("memory_read", { record_id }, id);
    const { model, handle } = mount({ maxTurns: 5, inlineLimitBytes: 64_000 }, [
      read("shared:active_tasks-big", "r1"), read("shared:active_tasks-late", "r2"), read("active_tasks-big", "r3"), done,
    ], { store, sharedMemoryAgentId: "team" });
    await handle.inbox.push({ source: "user", triggerTrust, payload: { goal: "g" } });
    // Stored after the run was planned, so its index does not list it.
    const list = store.listMemoryDocuments.bind(store);
    store.listMemoryDocuments = async (...args) => {
      const docs = await list(...args);
      if (args[1] === "team") await put("team", "late", "LATE_BODY");
      return docs;
    };
    await handle.tickOnce(NOW);
    assert.match(model.recordedRequests[0].system_knowledge, /\[MEMORY id=shared:active_tasks-big .*\] big summary/);
    const answers = Object.fromEntries(model.recordedRequests.at(-1).turns
      .filter((t) => t.role === "tool").map((t) => [t.tool_call_id ?? t.call_id, String(t.content)]));
    assert.match(answers.r1, /TAIL/, triggerTrust);
    assert.match(answers.r2, /not found/);
    assert.match(answers.r3, /not found/);
  }
});

test("a delegated run opens the shared overflow it was shown, when its policy allows an index", async () => {
  for (const [memoryPolicy, readable] of [["own_namespace", true], ["inherit_pinned_readonly", false]]) {
    const store = SqliteAgentStore.openInMemory();
    await store.upsertMemory({
      tenant_id: "default", agent_id: "team", slot: "active_tasks", name: "big", summary: "big summary",
      body_markdown: "y".repeat(20_000) + "TAIL", pinned: true, updated_by: "host", now_ms: 1,
    });
    const child = new ReplayProvider([call("memory_read", { record_id: "shared:active_tasks-big" }), done]);
    const { handle } = mount({
      maxTurns: 4, tools: [], delegation: { sharedMemoryAgentId: "team" },
      subagents: [defineAgent({ id: "kid", model: child, inlineLimitBytes: 64_000, subagentPolicy: { memoryPolicy } })],
    }, [call("spawn_agent", { agent_id: "kid", prompt: "read it", goal: "read it" }), done], { store });
    await handle.inbox.push({ source: "user", payload: { goal: "g" } });
    await handle.tickOnce(NOW);
    assert.equal(child.recordedRequests.length, 2, memoryPolicy);
    assert.equal(JSON.stringify(child.recordedRequests[1].turns).includes("TAIL"), readable, memoryPolicy);
  }
});

test("memory search ranks records and shows the model excerpts, while hosts get full records", async () => {
  const store = SqliteAgentStore.openInMemory();
  const put = (name, body_markdown, now_ms) => store.upsertMemory({
    tenant_id: "default", agent_id: "a", slot: "active_tasks", name, summary: `${name} summary`, body_markdown,
    pinned: false, updated_by: "host", now_ms,
  });
  await put("late", "x".repeat(9_000) + "上游数据晚到" + "y".repeat(9_000) + "TAIL", 1);
  await put("other", "下游数据正常", 2);
  const { model, handle } = mount({ maxTurns: 3 }, [call("memory_read", { query: "上游 晚到 数据" }), done], { store });
  await handle.inbox.push({ source: "user", payload: { goal: "g" } });
  await handle.tickOnce(NOW);
  const { hits, note } = JSON.parse(model.recordedRequests[1].turns.find((t) => t.role === "tool").content);
  assert.equal(hits[0].record_id, "active_tasks-late");
  assert.match(hits[0].excerpt, /上游数据晚到/);
  assert.ok(hits[0].excerpt.length < 500 && !hits[0].excerpt.includes("TAIL"));
  assert.match(note, /record_id/);
  const full = await store.searchMemory("default", "a", "上游晚到", 5);
  assert.match(full[0].body_markdown, /TAIL$/);
  assert.deepEqual(await store.searchMemory("default", "a", "%", 5), []);
});
