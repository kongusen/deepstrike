#!/usr/bin/env bash
# Three independent SDK processes reopen the same SQLite file using only public APIs.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
test_dir=$(mktemp -d)
export DS_CROSS_SDK_DB="$test_dir/runs.sqlite"
trap 'rm -f "$DS_CROSS_SDK_DB" "$DS_CROSS_SDK_DB-wal" "$DS_CROSS_SDK_DB-shm"; rmdir "$test_dir"' EXIT

node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import {
  defineAgent,
  ReplayProvider,
  SqliteAgentStore,
  tool,
} from "./sdks/typescript/dist/index.js";
import { AlwaysOnWorker, SubagentCoordinator } from "./sdks/typescript/dist/advanced.js";
const store = SqliteAgentStore.open(process.env.DS_CROSS_SDK_DB);
// One host parks an ordinary approval, another decides, and a third dispatches.
await store.pushInbox({
  tenant_id: "default", agent_id: "review", source: "user", kind: "event",
  payload_json: { goal: "review two edits" }, available_at_ms: 1000, now_ms: 1000,
});
const review = await new AlwaysOnWorker({
  agentId: "review", store, now: () => 1000, governance: { default_action: "defer" }, archive: true,
  provider: new ReplayProvider([{ content: "", tool_calls: ["a", "b"].map(id => ({
    id, name: "edit", arguments: { id, label: "报告", weight: 0.125 },
  })) }]),
  tools: [tool({ name: "edit", description: "Edit", sideEffect: "write_irreversible",
    execute: async () => assert.fail("unapproved edit") })],
}).tickOnce();
assert.equal(review.outcome.suspensionKind.kind, "approval");

// The next process only runs the children. A third SDK resumes the parent.
await store.pushInbox({
  tenant_id: "default", agent_id: "wait-lead", source: "user", kind: "event",
  payload_json: { goal: "compare" }, available_at_ms: 1000, now_ms: 1000,
});
const deferred = new ReplayProvider([]);
const parked = await new AlwaysOnWorker({
  agentId: "wait-lead", store, now: () => 1000,
  provider: new ReplayProvider([{ content: "", tool_calls: ["z", "a"].map(id => ({
    id, name: "spawn_agent", arguments: { agent_id: "worker", prompt: id },
  })) }]),
  subagents: [defineAgent({ id: "worker", model: deferred })], delegation: { durableChildWaits: true },
}).tickOnce();
assert.equal(parked.outcome.status, "suspended");
assert.equal(deferred.recordedRequests.length, 0);

const coord = new SubagentCoordinator({
  store, parentRunId: "p", parentAgentId: "lead",
  agents: [defineAgent({ id: "worker", model: new ReplayProvider([{ content: "initial report", tool_calls: [] }]) })],
  delegation: { durableChildRuns: true },
});
const first = await coord.spawn({ agentId: "worker", prompt: "inspect", parentCallId: "s1" });
assert.equal(first.output, "initial report");

// Exit after one sibling settled and the other's receipt committed. Keep the
// latter's grant live for the next process, without replying to its driver.
const settled = Promise.withResolvers();
const complete = store.completeRun.bind(store);
store.completeRun = async cmd => {
  await complete(cmd);
  if (cmd.output_json?.output === "first result") settled.resolve();
};
const finish = store.finishToolEffect.bind(store);
store.finishToolEffect = async cmd => {
  await finish(cmd);
  if (cmd.call_id === "publish" && cmd.status === "committed" && cmd.owner_id) {
    await settled.promise;
    process.exit(0);
  }
};
const call = (name, args) => ({ content: "", tool_calls: [{ id: name, name, arguments: args }] });
const publish = tool({
  name: "publish", description: "Publish", sideEffect: "write_irreversible",
  execute: async args => "receipt-" + args.title,
});
await store.pushInbox({
  tenant_id: "default", agent_id: "lead", source: "user", kind: "event",
  payload_json: { goal: "publish" }, available_at_ms: 1000, now_ms: 1000,
});
await new AlwaysOnWorker({
  agentId: "lead", workerId: "node", store, now: () => 1000, leaseMs: 30_000,
  provider: new ReplayProvider([{ content: "", tool_calls: [
    { id: "z", name: "spawn_agent", arguments: { agent_id: "reader", prompt: "inspect" } },
    { id: "a", name: "spawn_agent", arguments: { agent_id: "worker", prompt: "publish" } },
  ] }]),
  subagents: [defineAgent({
    id: "worker", tools: [publish], model: new ReplayProvider([call("publish", { title: "报告" })]),
  }), defineAgent({ id: "reader", model: new ReplayProvider([{
    content: "first result", tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 },
  }]) })],
  delegation: { maxTotalRuns: 2, maxTotalTokens: 11 },
}).tickOnce();
assert.fail("did not reach the receipt transaction");
NODE

# Crash with a waiting parent and its leaf holding the group's only permit.
node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { defineAgent, ReplayProvider, SqliteAgentStore } from "./sdks/typescript/dist/index.js";
import { AlwaysOnWorker } from "./sdks/typescript/dist/advanced.js";
const store = SqliteAgentStore.open(process.env.DS_CROSS_SDK_DB);
const delegate = agent_id => new ReplayProvider([{
  content: "", tool_calls: [{ id: "spawn", name: "spawn_agent", arguments: { agent_id, prompt: "inspect" } }],
}]);
const leaf = defineAgent({
  id: "leaf", model: new ReplayProvider([async () => {
    const g = await store.getRunGroup("default", "nested-group");
    assert.deepEqual([g.runs_started, g.runs_active, g.runs_executing], [2, 2, 1]);
    process.exit(0);
  }]),
});
await store.pushInbox({
  tenant_id: "default", agent_id: "supervisor", source: "user", kind: "event",
  payload_json: { goal: "inspect", group_id: "nested-group" }, available_at_ms: 1000, now_ms: 1000,
});
await new AlwaysOnWorker({
  agentId: "supervisor", workerId: "node", store, now: () => 1000, leaseMs: 30_000,
  provider: delegate("branch"),
  subagents: [defineAgent({ id: "branch", model: delegate("leaf"), subagents: [leaf] })],
  delegation: { maxConcurrent: 1, maxUnfinished: 2, maxTotalRuns: 2 },
}).tickOnce();
assert.fail("the leaf never obtained the execution permit");
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" - <<'PY'
import asyncio
import json
import os
from pathlib import Path
from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    define_agent,
    read_archive,
    tool,
)
from deepstrike.advanced import (
    AlwaysOnWorker,
    SubagentCoordinator,
    host_plan_approval,
)

async def main():
    store = SqliteAgentStore.open(os.environ["DS_CROSS_SDK_DB"])
    notices = await store.list_outbox("default", "review")
    assert len(notices) == 1
    pending = await store.load_suspension("default", notices[0]["metadata_json"]["suspension_id"])
    archive = await read_archive(store, agent_id="review", run_id=pending["run_id"])
    assert not archive["complete"] and [e["kind"] for e in archive["events"]] == ["model"]
    proposal = archive["events"][0]["data"]["receipt"]["response"]
    assert [r["call_id"] for r in pending["kind"]["requests"]] == [c["id"] for c in proposal["tool_calls"]] == ["a", "b"]
    await store.push_inbox(host_plan_approval({
        "suspension": pending, "approved": False, "per_call": {"b": True},
        "responder": "reviewer", "now_ms": 100_000,
    }))
    no_parent = ReplayProvider([])
    dispatch = ReplayProvider([{"content": "from-python", "tool_calls": []} for _ in range(2)])
    handoff = await AlwaysOnWorker(
        agent_id="wait-lead", worker_id="python", provider=no_parent, store=store, now_fn=lambda: 100_000,
        subagents=[define_agent(id="worker", model=dispatch)], delegation={"durable_child_waits": True},
    ).tick_once()
    assert handoff["woke"] and not handoff.get("outcome") and not no_parent.recorded_requests, handoff
    assert len(dispatch.recorded_requests) == 2
    writes = []

    @tool("publish", "Publish", side_effect="write_irreversible")
    async def publish(args):
        writes.append(args)
        return "unexpected duplicate"

    parent = ReplayProvider([{"content": "done", "tool_calls": []}])
    child = ReplayProvider([{"content": "recovered", "tool_calls": [], "usage": {"input_tokens": 4, "output_tokens": 1}}])
    reader = ReplayProvider([])
    tick = await AlwaysOnWorker(
        agent_id="lead", worker_id="python", provider=parent, store=store, now_fn=lambda: 100_000,
        subagents=[define_agent(id="worker", tools=[publish], model=child), define_agent(id="reader", model=reader)],
        delegation={"max_total_runs": 2, "max_total_tokens": 11},
    ).tick_once()
    assert tick["outcome"]["status"] == "completed" and not writes, tick
    assert any("receipt-报告" in turn["content"] for turn in child.recorded_requests[0]["turns"])
    assert not reader.recorded_requests
    replies = [m for m in parent.recorded_requests[0]["turns"] if m["role"] == "tool"]
    assert [m["call_id"] for m in replies] == ["z", "a"]
    assert [json.loads(m["content"])["output"] for m in replies] == ["first result", "recovered"]
    rid = tick["outcome"]["run_id"]
    group = await store.get_run_group("default", "grp:" + rid)
    assert (group["runs_started"], group["runs_active"], group.get("tokens_reserved", 0), group["tokens_used"]) == (2, 0, 0, 7)
    rows = await store.list_child_runs({"tenant_id": "default", "group_id": "grp:" + rid, "parent_run_id": rid})
    assert {r["agent_id"]: r["token_grant"] for r in rows} == {"reader": 6, "worker": 5}

    def report(text):
        return ReplayProvider([{"content": text, "tool_calls": []}])

    lead, branch, leaf = report("complete"), report("branch answer"), report("leaf answer")
    nested = AlwaysOnWorker(
        agent_id="supervisor", worker_id="python", provider=lead, store=store, now_fn=lambda: 100_000,
        subagents=[define_agent(id="branch", model=branch, subagents=[define_agent(id="leaf", model=leaf)])],
        delegation={"max_concurrent": 1, "max_unfinished": 2, "max_total_runs": 2},
    )
    taken = (await asyncio.wait_for(nested.tick_once(), 5))["outcome"]
    assert taken["status"] == "completed", taken
    for provider, expected in ((lead, "branch answer"), (branch, "leaf answer")):
        reply, = [m for m in provider.recorded_requests[0]["turns"] if m["role"] == "tool"]
        assert json.loads(reply["content"])["output"] == expected
    assert len(leaf.recorded_requests) == 1
    group = await store.get_run_group("default", "nested-group")
    assert (group["runs_started"], group["runs_active"], group["runs_executing"]) == (2, 0, 0)

    model = ReplayProvider([{"content": "follow-up report", "tool_calls": []}])
    coord = SubagentCoordinator(
        store=store, parent_run_id="p",
        parent_agent_id="lead", agents=[define_agent(id="worker", model=model)],
        delegation={"durable_child_runs": True},
    )
    first = await coord.spawn(agent_id="worker", prompt="inspect", parent_call_id="s1")
    assert first.get("output") == "initial report" and not model.recorded_requests, first
    second = await coord.send_to_child(child_run_id=first["child_run_id"], message="more", parent_call_id="s2")
    assert second.get("output") == "follow-up report", second
    assert any(turn["content"] == "initial report" for turn in model.recorded_requests[0]["turns"])

asyncio.run(main())
PY

cargo test --offline -p deepstrike-sdk --test subagents cross_sdk_replay -- --ignored --exact
