import assert from "node:assert/strict";
import test from "node:test";
import { defineAgent, ReplayProvider, runAgent, SqliteAgentStore, tool } from "../dist/index.js";
import { SubagentCoordinator } from "../dist/advanced.js";

const answer = (content, tokens = 2) => ({
  content, tool_calls: [], usage: { input_tokens: tokens - 1, output_tokens: 1 },
});
const spawn = (id, agent_id, run_in_background = false) => ({
  id, name: "spawn_agent", arguments: { agent_id, prompt: id, run_in_background },
});
const batch = (...tool_calls) => ({ content: "", tool_calls });
function coordinator(model, store, delegation = {}, spec = {}) {
  return new SubagentCoordinator({
    parentRunId: "p", parentAgentId: "lead", store, delegation,
    agents: [defineAgent({ id: "worker", model, ...spec })],
  });
}
function job(parentCallId, overrides = {}) {
  return { parentCallId, agentId: "worker", prompt: parentCallId, ...overrides };
}
const background = async (coord, id, opts) =>
  (await coord.spawn(job(id, { runInBackground: true, ...opts }))).child_run_id;
const group = store => store.getRunGroup("default", "grp:p");

for (const mode of ["local", "store", "durable"]) {
  test("Queued inputs are immutable but trust can tighten in " + mode, { timeout: 5000 }, async () => {
    const store = mode === "local" ? undefined : SqliteAgentStore.openInMemory();
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const model = new ReplayProvider([
      async () => { entered.resolve(); await gate.promise; return answer("ok"); },
      answer("prefix"), answer("summary"),
    ]);
    const coord = coordinator(model, store, { maxConcurrent: 1, durableChildRuns: mode === "durable" },
      { subagentPolicy: { allowMemoryWrites: true } });
    const first = await background(coord, "first");
    await entered.promise;
    const frame = { turn: 8, state_turn: "SUMMARY_8", turns: [{ role: "user", content: "PREFIX_8" }] };
    coord.recordParentRequest(frame);
    frame.turns[0].content = "mutated";
    const refs = ["blob:original"];
    const args = job("fork", { runInBackground: true, contextMode: "fork_prefix", artifactRefs: refs });
    const submitted = coord.spawn(args);
    args.prompt = "changed";
    refs[0] = "blob:changed";
    const fork = (await submitted).child_run_id;
    const summary = await background(coord, "summary", { contextMode: "inherit_summary" });
    coord.recordParentRequest({ turn: 9, state_turn: "SUMMARY_9", turns: [{ role: "user", content: "PREFIX_9" }] });
    coord.markTainted();
    gate.resolve();
    const { results } = await coord.waitChildren([first, fork, summary]);
    assert.ok(Object.values(results).every(r => r.status === "completed"));
    const [, prefix, inherited] = model.recordedRequests;
    assert.deepEqual(prefix.turns.map(turn => turn.content), ["PREFIX_8"]);
    assert.match(prefix.state_turn, /fork/);
    assert.match(prefix.system_knowledge, /blob:original/);
    assert.doesNotMatch(prefix.system_knowledge, /blob:changed/);
    assert.match(inherited.system_knowledge, /SUMMARY_8/);
    assert.doesNotMatch(inherited.system_knowledge, /SUMMARY_9/);
    for (const [id, req] of [[fork, prefix], [summary, inherited]]) {
      assert.equal(coord.getChild(id).delegation.request.parent_turn, 8);
      assert.ok(coord.getChild(id).tainted);
      assert.ok(!req.tools.some(t => t.name === "propose_memory"));
    }
  });
}

for (const first of ["z", "a"]) {
  for (const persistent of [false, true]) {
    test(`Batch of nine grants 5/4 when ${first} finishes first, store=${persistent}`, { timeout: 6000 }, async () => {
      const store = persistent ? SqliteAgentStore.openInMemory() : undefined;
      const agents = ["z", "a"].map(id => {
        const entered = Promise.withResolvers(), gate = Promise.withResolvers(), reported = Promise.withResolvers();
        const agent = defineAgent({
          id, model: new ReplayProvider([async () => { entered.resolve(); await gate.promise; return answer(id, 5); }]),
          onEvent: ev => { if (ev.type === "run_finished") reported.resolve(); },
        });
        return { agent, entered, gate, reported };
      });
      const model = new ReplayProvider([batch(spawn("cz", "z"),
        { id: "read", name: "read", arguments: {} }, spawn("ca", "a")), answer("done")]);
      const parent = defineAgent({
        id: "lead", model, tools: [tool({ name: "read", description: "read", execute: async () => "ok" })],
        subagents: agents.map(a => a.agent), delegation: { maxTotalTokens: 9, maxConcurrent: 2 },
      });
      const work = runAgent(parent, "go", { store, runId: "p" });
      try {
        await Promise.all(agents.map(a => a.entered.promise));
        if (store) {
          assert.equal((await group(store)).tokens_reserved, 9);
          const rows = await store.listChildRuns({ tenant_id: "default", group_id: "grp:p", parent_run_id: "p" });
          assert.deepEqual(Object.fromEntries(rows.map(row => [row.agent_id, row.token_grant])), { z: 5, a: 4 });
        }
        const fast = agents.find(a => a.agent.id === first);
        fast.gate.resolve();
        await fast.reported.promise;
      } finally {
        for (const item of agents) item.gate.resolve();
      }
      assert.equal((await work).status, "completed");
      const turns = model.recordedRequests[1].turns.filter(m => m.role === "tool");
      assert.deepEqual(turns.map(t => t.call_id), ["cz", "read", "ca"]);
      assert.equal(JSON.parse(turns[0].content).output, "z");
      assert.equal(JSON.parse(turns[2].content).error, "max_total_tokens_exceeded");
      if (store) {
        const g = await group(store);
        assert.deepEqual([g.tokens_used, g.tokens_reserved ?? 0, g.runs_active], [10, 0, 0]);
      }
    });
  }

  test("Wait order and background barriers when " + first + " completes first", { timeout: 5000 }, async () => {
    const gates = { z: Promise.withResolvers(), a: Promise.withResolvers() };
    const model = new ReplayProvider([() => gates.z.promise, () => gates.a.promise, answer("later")]);
    const coord = coordinator(model);
    coord.recordParentRequest({ turn: 1, state_turn: "start", turns: [] });
    await coord.prepareBatch([spawn("z", "worker"), spawn("a", "worker")]);
    const ids = { z: await background(coord, "z"), a: await background(coord, "a") };
    const later = await background(coord, "later");
    gates[first].resolve(answer("answer-" + first));
    await coord.waitChildren([later, ids[first]]);
    assert.deepEqual(coord.drainNotices(), [], "incomplete first batch blocks the next one");
    const slow = first === "z" ? "a" : "z";
    const order = [ids[slow], later, ids[first], later];
    const partial = (await coord.waitChildren(order, 0)).results;
    assert.deepEqual(Object.keys(partial), order.slice(0, 3));
    assert.equal(partial[ids[slow]].status, "running");
    const waiting = coord.waitChildren(order);
    gates[slow].resolve(answer("answer-" + slow));
    assert.deepEqual(Object.keys((await waiting).results), order.slice(0, 3));
    assert.deepEqual(coord.drainVisibleNotices(), []);
    coord.recordParentRequest({ turn: 2, state_turn: "next", turns: [] });
    const notices = coord.drainVisibleNotices();
    assert.equal(notices.length, 3);
    ["answer-z", "answer-a", "later"].forEach((text, i) => assert.ok(notices[i].text.includes(text)));
    assert.deepEqual(coord.drainNotices(), []);
  });
}

test("An interrupted batch reuses its divisor, balance and notice cursor", async () => {
  const store = SqliteAgentStore.openInMemory();
  const open = turns => coordinator(new ReplayProvider(turns), store, { durableChildRuns: true, maxTotalTokens: 9 });
  const calls = [spawn("left", "worker"), spawn("right", "worker")];
  const first = open([answer("one")]);
  await first.prepareBatch(calls);
  const left = await background(first, "left");
  await first.waitChildren([left]);
  assert.equal(first.getChild(left).tokenGrant, 5);
  const snapshot = { config: { host_metadata: first.savedDelegations() } };
  assert.equal(snapshot.config.host_metadata.delegation_cursor, 0);
  const second = open([answer("two", 4)]);
  second.restoreParentContext(snapshot);
  await second.prepareBatch(calls);
  const right = await background(second, "right");
  await second.waitChildren([right]);
  assert.equal(second.getChild(right).tokenGrant, 4);
  assert.deepEqual(second.drainVisibleNotices(), []);
  second.recordParentRequest({ turn: 2, state_turn: "next", turns: [] });
  const notices = second.drainVisibleNotices();
  assert.equal(notices.length, 2);
  assert.match(notices[0].text, /one/);
  assert.match(notices[1].text, /two/);
  snapshot.config.host_metadata = second.savedDelegations();
  const third = open([]);
  third.restoreParentContext(snapshot);
  await third.restoreChildren();
  assert.deepEqual(third.drainNotices(), []);
  assert.equal((await group(store)).tokens_used, 6);
});

for (const persistent of [false, true]) {
  test("Approval retains its reservation until cancellation, store=" + persistent, async () => {
    const store = persistent ? SqliteAgentStore.openInMemory() : undefined;
    const model = new ReplayProvider([
      { ...answer(""), tool_calls: [{ name: "publish", id: "write", arguments: {} }] },
      answer("sibling", 3), answer("last", 5),
    ]);
    const open = () => coordinator(model, store,
      { maxTotalTokens: 10, maxTokensPerChild: 6, durableChildRuns: true },
      { tools: [tool({ name: "publish", description: "publish", execute: async () => assert.fail() })],
        governance: { default_action: "defer" } });
    let coord = open();
    const id = await background(coord, "park");
    const parked = (await coord.waitChildren([id])).results[id];
    assert.equal(parked.status, "suspended");
    assert.equal(coord.getChild(id).tokenGrant, 6);
    if (store) {
      const snapshot = { config: { host_metadata: coord.savedDelegations() } };
      coord = open();
      coord.restoreParentContext(snapshot);
      await coord.restoreChildren();
      assert.equal((await group(store)).tokens_reserved, 6);
    }
    const notices = coord.drainNotices();
    assert.equal(notices.length, 1);
    assert.ok(notices[0].text.includes("suspension_id=" + parked.suspension_id));
    const sibling = await coord.spawn(job("next"));
    assert.equal(sibling.output, "sibling");
    assert.equal(coord.getChild(sibling.child_run_id).tokenGrant, 4);
    assert.ok(coord.cancelChild(id).cancelled);
    await coord.waitChildren([id]);
    const last = await coord.sendToChild({ childRunId: sibling.child_run_id, message: "more", parentCallId: "follow" });
    assert.equal(last.output, "last");
    assert.equal(coord.getChild(last.child_run_id).tokenGrant, 5);
    assert.equal((await coord.spawn(job("over"))).error, "max_total_tokens_exceeded");
    assert.equal(model.recordedRequests.length, 3);
    if (store) {
      const g = await group(store);
      assert.deepEqual([g.tokens_used, g.tokens_reserved ?? 0, g.runs_active], [10, 0, 0]);
    }
  });
}

test("A storeless nested coordinator spends from the same pool", async () => {
  const leaf = new ReplayProvider([answer("over", 3)]);
  const middle = new ReplayProvider([{ ...answer("", 1), tool_calls: [spawn("nested", "leaf")] }, answer("done", 1)]);
  const coord = coordinator(middle, undefined, { maxTotalTokens: 5, maxTokensPerChild: 3 },
    { subagents: [defineAgent({ id: "leaf", model: leaf })] });
  assert.equal((await coord.spawn(job("go"))).output, "done");
  assert.equal(JSON.parse(middle.recordedRequests[1].turns.find(m => m.role === "tool").content).error, "max_total_tokens_exceeded");
  assert.equal((await coord.spawn(job("again"))).error, "max_total_tokens_exceeded");
});

test("Parent checkpoint records delivered notices and wait_agents preserves even numeric ID order", async () => {
  const store = SqliteAgentStore.openInMemory();
  let rid;
  const model = new ReplayProvider([
    batch(spawn("c", "child", true)),
    req => {
      assert.doesNotMatch(req.state_turn, /SUBAGENT_EVENT/);
      rid = JSON.parse(req.turns.find(m => m.role === "tool").content).child_run_id;
      return batch({ id: "wait", name: "wait_agents", arguments: { run_ids: ["9", rid, "2", rid] } });
    },
    req => {
      assert.equal(req.state_turn.match(/SUBAGENT_EVENT/g)?.length, 1);
      const msg = req.turns.find(m => m.call_id === "wait").content;
      assert.ok(msg.indexOf('"9":') < msg.indexOf('"' + rid + '":') && msg.indexOf('"' + rid + '":') < msg.indexOf('"2":'));
      assert.equal(Object.keys(JSON.parse(msg).results).length, 3);
      return batch({ id: "sign", name: "sign", arguments: {} });
    },
  ]);
  const parent = defineAgent({
    id: "lead", model, subagents: [defineAgent({ id: "child", model: new ReplayProvider([answer("notice")]) })],
    tools: [tool({ name: "sign", description: "sign", execute: async () => "signed" })],
    governance: { rules: [{ tool_pattern: "sign", action: "defer" }] },
  });
  const result = await runAgent(parent, "go", { store, runId: "p" });
  assert.equal(result.status, "suspended");
  assert.equal(result.snapshot.config.host_metadata.delegation_cursor, 1);
  const saved = await store.loadSuspension("default", result.suspensionId);
  assert.equal(saved.snapshot.config.host_metadata.delegation_cursor, 1);
});

for (const mode of ["local", "store", "durable"]) {
  test("Concurrent standalone calls cannot reserve the same five tokens twice in " + mode, { timeout: 5000 }, async () => {
    const store = mode === "local" ? undefined : SqliteAgentStore.openInMemory();
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const model = new ReplayProvider([
      async () => { entered.resolve(); await gate.promise; return answer("admitted"); }, answer("rest", 3),
    ]);
    const coord = coordinator(model, store, {
      maxTotalTokens: 5, maxTokensPerChild: 5, durableChildRuns: mode === "durable",
    });
    const work = [coord.spawn(job("first")), coord.spawn(job("second"))];
    try {
      await entered.promise;
      const rejected = await Promise.race(work);
      assert.equal(rejected.status, "error");
      assert.equal(rejected.error, "max_total_tokens_exceeded");
      assert.equal(model.recordedRequests.length, 1);
      if (store) assert.equal((await group(store)).tokens_reserved, 5);
    } finally {
      gate.resolve();
      await Promise.all(work);
    }
    const last = await coord.spawn(job("last"));
    assert.equal(last.output, "rest");
    assert.equal(coord.getChild(last.child_run_id).tokenGrant, 3);
  });
}

const approve = { approved: true, responder: "reviewer" };
const approvalTurn = () => ({ ...answer(""), tool_calls: [{ id: "write", name: "publish", arguments: {} }] });
const guarded = (model, store, mode, writes, policy = {}) => coordinator(model, store, {
  maxConcurrent: 1, durableChildRuns: mode === "durable", ...policy,
}, {
  tools: [tool({ name: "publish", description: "Publish", sideEffect: "write_irreversible",
    execute: async (_, ctx) => { writes.push(ctx.runId); return "receipt"; } })],
  governance: { default_action: "defer" },
});
async function counts(store, started, active, executing) {
  if (!store) return;
  const g = await group(store);
  assert.deepEqual([g.runs_started, g.runs_active, g.runs_executing], [started, active, executing]);
}

for (const mode of ["local", "store", "durable"]) {
  const open = () => mode === "local" ? undefined : SqliteAgentStore.openInMemory();
  const policy = { maxConcurrent: 1, durableChildRuns: mode === "durable" };

  test("Cancelling a queued approval never requires a free permit in " + mode, { timeout: 5000 }, async () => {
    const store = open(), writes = [];
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const coord = guarded(new ReplayProvider([
      approvalTurn(),
      async () => { entered.resolve(); await release.promise; return answer("peer"); },
      answer("after"),
    ]), store, mode, writes, { maxUnfinished: 2 });
    const { child_run_id: id, suspension_id: sid } = await coord.spawn(job("park"));
    const sibling = await background(coord, "sibling");
    await entered.promise;
    const pending = coord.resumeChildApproval(id, sid, approve);
    try {
      while (coord.getChild(id).status === "suspended") await new Promise(resolve => setImmediate(resolve));
      assert.ok(coord.cancelChild(id).cancelled);
      assert.equal((await pending).status, "cancelled");
      assert.deepEqual(writes, []);
      await counts(store, 2, 1, 1);
    } finally {
      release.resolve();
      await coord.waitChildren([sibling]);
    }
    assert.equal((await coord.spawn(job("after"))).output, "after");
    await counts(store, 3, 0, 0);
  });

  for (const automatic of [false, true]) {
    test(`Approval lends the only permit in ${mode}, automatic=${automatic}`, { timeout: 5000 }, async () => {
      const store = open(), writes = [];
      const model = new ReplayProvider([approvalTurn(), answer("review"), answer("done")]);
      const review = async () => {
        await counts(store, 1, 1, 0);
        assert.equal((await coord.spawn(job("review"))).output, "review");
        await counts(store, 2, 1, 0);
        return approve;
      };
      const coord = guarded(model, store, mode, writes, {
        maxUnfinished: 2, maxTotalRuns: 2, onChildApproval: automatic ? review : undefined,
      });
      let result = await coord.spawn(job("park"));
      const id = result.child_run_id;
      if (!automatic) {
        assert.equal(result.status, "suspended");
        result = await coord.resumeChildApproval(id, result.suspension_id, await review());
      }
      assert.equal(result.output, "done", JSON.stringify(result));
      assert.deepEqual(writes, [id]);
      await counts(store, 2, 0, 0);
      if (store) assert.equal((await group(store)).tokens_used, 6);
    });
  }

  test("Unfinished cap includes approvals and rejection preserves the last admission in " + mode,
    { timeout: 5000 }, async () => {
      const store = open(), writes = [];
      const model = new ReplayProvider([approvalTurn(), answer("next")]);
      const coord = guarded(model, store, mode, writes, { maxUnfinished: 1, maxTotalRuns: 2 });
      const { child_run_id: id } = await coord.spawn(job("park"));
      const blocked = await coord.spawn(job("blocked"));
      assert.equal(blocked.error, "max_unfinished_exceeded");
      assert.equal(model.recordedRequests.length, 1);
      await counts(store, 1, 1, 0);
      assert.ok(coord.cancelChild(id).cancelled);
      assert.equal((await coord.waitChildren([id])).results[id].status, "cancelled");
      assert.equal((await coord.spawn(job("allowed"))).output, "next");
      assert.deepEqual(writes, []);
      await counts(store, 2, 0, 0);
    });

  for (const maxUnfinished of [1, 2]) {
    test(`Mixed parent batch at concurrency one in ${mode}, unfinished=${maxUnfinished}`,
      { timeout: 5000 }, async () => {
        const store = open(), timeline = [];
        const leaf = new ReplayProvider([async () => {
          timeline.push("leaf");
          await counts(store, 2, 2, 1);
          return answer("child");
        }]);
        const parent = new ReplayProvider([
          batch(spawn("z", "leaf"), { id: "a", name: "inspect", arguments: {} }),
          async () => { timeline.push("parent"); await counts(store, maxUnfinished, 1, 1); return answer("done"); },
        ]);
        const coord = coordinator(parent, store, { ...policy, maxUnfinished }, {
          tools: [tool({ name: "inspect", description: "Inspect", execute: async () => {
            timeline.push("ordinary");
            await counts(store, 1, 1, 1);
            return "checked";
          } })],
          subagents: [defineAgent({ id: "leaf", model: leaf })],
        });
        const result = await coord.spawn(job("root"));
        assert.equal(result.output, "done", JSON.stringify(result));
        const turns = parent.recordedRequests[1].turns.filter(m => m.role === "tool");
        assert.deepEqual(turns.map(m => m.call_id), ["z", "a"]);
        assert.equal(turns[1].content, "checked");
        const delegated = JSON.parse(turns[0].content);
        if (maxUnfinished === 1) {
          assert.equal(delegated.error, "max_unfinished_exceeded");
          assert.deepEqual(timeline, ["ordinary", "parent"]);
        } else {
          assert.equal(delegated.output, "child");
          assert.deepEqual(timeline, ["ordinary", "leaf", "parent"]);
        }
        await counts(store, maxUnfinished, 0, 0);
      });
  }

  for (const follow of [false, true]) {
    test(`Nested poll keeps the permit and blocking wait lends it in ${mode}, follow=${follow}`,
      { timeout: 5000 }, async () => {
        let id;
        const store = open();
        const leaf = new ReplayProvider([answer("first"), answer("second")]);
        const model = new ReplayProvider([
          batch(spawn("s", "leaf", true)),
          req => {
            id = JSON.parse(req.turns.at(-1).content).child_run_id;
            return batch({ id: "poll", name: "wait_agents", arguments: { run_ids: [id], timeout_ms: 0 } });
          },
          req => {
            assert.equal(JSON.parse(req.turns.at(-1).content).results[id].status, "running");
            assert.equal(leaf.recordedRequests.length, 0);
            return batch(follow
              ? { id: "next", name: "send_to_agent", arguments: { child_run_id: id, message: "continue" } }
              : { id: "wait", name: "wait_agents", arguments: { run_ids: [id] } });
          },
          answer("done"),
        ]);
        const coord = coordinator(model, store, policy, { subagents: [defineAgent({ id: "leaf", model: leaf })] });
        const result = await coord.spawn(job("parent"));
        assert.equal(result.output, "done", JSON.stringify(result));
        const response = JSON.parse(model.recordedRequests[3].turns.at(-1).content);
        if (follow) assert.equal(response.output, "second");
        else assert.equal(response.results[id].output, "first");
        await counts(store, follow ? 3 : 2, 0, 0);
      });
  }
}

for (const mode of ["store", "durable"]) {
  for (const cancel of [false, true]) {
    test(`Remote contention preserves the pending approval in ${mode}, cancel=${cancel}`,
      { timeout: 6000 }, async () => {
        const store = SqliteAgentStore.openInMemory(), writes = [];
        const coord = guarded(new ReplayProvider([approvalTurn(), answer("done")]), store, mode, writes);
        const { child_run_id: id, suspension_id: sid } = await coord.spawn(job("park"));
        const entered = Promise.withResolvers(), release = Promise.withResolvers(), busy = Promise.withResolvers();
        const peer = new SubagentCoordinator({
          parentRunId: "peer", parentAgentId: "lead", groupId: coord.groupId, store,
          agents: [defineAgent({ id: "worker", model: new ReplayProvider([async () => {
            entered.resolve(); await release.promise; return answer("peer");
          }]) })],
          delegation: { maxConcurrent: 1, durableChildRuns: mode === "durable" },
        });
        const peerId = await background(peer, "other");
        await entered.promise;
        const authority = store.childRunAuthority.bind(store);
        store.childRunAuthority = async cmd => {
          const observed = await authority(cmd);
          if (cmd.claim && observed.status === "busy") busy.resolve();
          return observed;
        };
        const pending = coord.resumeChildApproval(id, sid, approve);
        try {
          await busy.promise;
          assert.equal((await store.loadSuspension("default", sid)).run_id, id);
          assert.deepEqual(writes, []);
          await counts(store, 2, 2, 1);
          if (cancel) {
            assert.ok(coord.cancelChild(id).cancelled);
            assert.equal((await pending).status, "cancelled");
            await counts(store, 2, 1, 1);
          }
        } finally {
          release.resolve();
          await peer.waitChildren([peerId]);
        }
        if (!cancel) assert.equal((await pending).output, "done");
        assert.deepEqual(writes, cancel ? [] : [id]);
        await counts(store, 2, 0, 0);
      });
  }
}
