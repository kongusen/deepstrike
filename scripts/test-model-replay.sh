#!/usr/bin/env bash
# Two independent interruptions after a provider response and before its next effect.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
sandbox=$(mktemp -d)
export DS_MODEL_DB="$sandbox/models.sqlite" DS_MODEL_TRACE="$sandbox/trace.json"
trap 'rm -f "$DS_MODEL_DB" "$DS_MODEL_DB-wal" "$DS_MODEL_DB-shm" "$DS_MODEL_TRACE"; rmdir "$sandbox"' EXIT

node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { AlwaysOnWorker, persistentProvider, recordingProvider, ReplayProvider, replayStoredDecisions, SqliteAgentStore, tool } from "./sdks/typescript/dist/index.js";
const frames = JSON.parse(readFileSync("fixtures/model_decisions.json"));
const store = SqliteAgentStore.open(process.env.DS_MODEL_DB);
await store.pushInbox({tenant_id:"default",agent_id:"review",kind:"event",source:"user",
  now_ms:1000, available_at_ms:1000, payload_json:{goal:"Read"}});
const provider = recordingProvider(persistentProvider(new ReplayProvider([frames[0].receipt.response]), store), d => {
  writeFileSync(process.env.DS_MODEL_TRACE, JSON.stringify([d]));
  throw new Error("first interruption");
});
const worker = new AlwaysOnWorker({agentId:"review",store,provider,now:()=>1000,
  tools:[tool({name:"lookup",description:"Read",execute:async()=>assert.fail("premature call")})]});
await assert.rejects(worker.tickOnce(),/first interruption/);
const runId = JSON.parse(readFileSync(process.env.DS_MODEL_TRACE))[0].receipt.scope.run_id;
const trace = await store.loadDecisionTrace("default", "review", runId);
assert.equal(trace.terminal, false);
assert.deepEqual((await replayStoredDecisions(store, "default", "review", runId)).map(e => e.kind), ["model"]);
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" <<'PY'
import asyncio
import json
import os
from pathlib import Path
from deepstrike import AlwaysOnWorker, RecordingProvider, ReplayProvider, SqliteAgentStore, replay_model_decisions, replay_stored_decisions, tool

async def main():
    trace_path = Path(os.environ["DS_MODEL_TRACE"])
    trace = json.loads(trace_path.read_text())
    store = SqliteAgentStore.open(os.environ["DS_MODEL_DB"])
    frames = json.loads(Path("fixtures/model_decisions.json").read_text())
    calls = []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    def record(d):
        if d["receipt"]["turn"] == 1:
            assert trace == [d]
            return
        trace.append(d)
        trace_path.write_text(json.dumps(trace))
        raise RuntimeError("second interruption")

    model = ReplayProvider([frames[1]["receipt"]["response"]])
    worker = AlwaysOnWorker(agent_id="review", store=store, now_fn=lambda:301000,
                            provider=RecordingProvider.persistent(RecordingProvider(model,record),store),tools=[lookup])
    try:
        await worker.tick_once()
        raise AssertionError("missing second interruption")
    except RuntimeError as exc:
        assert "second interruption" in str(exc), exc
    assert len(model.recorded_requests) == 1 and calls == [{"label":"报告","n":0.125}]
    assert replay_model_decisions("default","review",trace[0]["receipt"]["scope"]["run_id"],trace,2)[1]["content"] == "done"
    scope = ("default", "review", trace[0]["receipt"]["scope"]["run_id"])
    assert not (await store.load_decision_trace(*scope))["terminal"]
    prefix = await replay_stored_decisions(store, *scope)
    assert [e["kind"] for e in prefix] == ["model", "tool_results", "model"]
    assert [e["data"] for e in prefix if e["kind"] == "model"] == trace

asyncio.run(main())
PY

cargo test --offline -p deepstrike-sdk --test model_replay cross_sdk_model_replay -- --ignored --exact

# A separate parent and child close their runs in TypeScript. Python can
# inspect their entire history using only the database, without a provider.
node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import {
  approvalResolution, defineAgent, persistentProvider, ReplayProvider, replayStoredDecisions,
  resumeAgent, runAgent, SqliteAgentStore, tool,
} from "./sdks/typescript/dist/index.js";

const store = SqliteAgentStore.open(process.env.DS_MODEL_DB);
const tenantId = "archives", runId = "review-workflow", agentId = "lead";
const writes = [];
const usage = { input_tokens: 3, output_tokens: 1 };
const reviewer = new ReplayProvider([{ content: "verified", tool_calls: [], usage }]);
const parent = new ReplayProvider([
  { content: "", usage, tool_calls: [
    { id: "keep", name: "publish", arguments: { title: "报告" } },
    { id: "skip", name: "publish", arguments: { title: "other" } },
  ] },
  { content: "", usage, tool_calls: [
    { id: "delegate", name: "spawn_agent", arguments: { agent_id: "reviewer", prompt: "Check publication" } },
  ] },
  { content: "review complete", tool_calls: [], usage },
]);
const agent = defineAgent({
  id: agentId, model: persistentProvider(parent, store),
  subagents: [defineAgent({ id: "reviewer", model: persistentProvider(reviewer, store) })],
  delegation: { maxTotalTokens: 20, maxTokensPerChild: 12 },
  governance: { rules: [{ tool_pattern: "publish", action: "defer" }] },
  tools: [tool({
    name: "publish", description: "Publish", sideEffect: "write_irreversible",
    execute: async ({ title }) => { writes.push(title); return "published"; },
  })],
});
const parked = await runAgent(agent, "Publish one report and verify it", { tenantId, store, runId });
assert.equal(parked.status, "suspended");
assert.equal(parked.suspensionKind.kind, "approval");
assert.deepEqual(writes, []);
const prefix = await store.loadDecisionTrace(tenantId, agentId, runId);
assert.equal(prefix.terminal, false);
assert.deepEqual(prefix.events.map(row => row.event.kind), ["model"]);
const finished = await resumeAgent(agent, {
  runId, suspensionId: parked.suspensionId, snapshot: parked.snapshot,
  resolution: approvalResolution(parked.suspensionKind, { approved: false, perCall: { keep: true }, responder: "Lin" }),
}, { tenantId, store });
assert.equal(finished.status, "completed");
assert.equal(finished.output, "review complete");
const events = await replayStoredDecisions(store, tenantId, agentId, runId);
assert.deepEqual(events.map(e => e.kind), [
  "model", "approval", "tool_results", "model", "child_admitted", "child_settled", "tool_results", "model", "terminal",
]);
assert.equal(events[1].data.suspension_id, parked.suspensionId);
assert.deepEqual(writes, ["报告"]);
assert.equal(parent.recordedRequests.length, 3);
assert.equal(reviewer.recordedRequests.length, 1);
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" - <<'PY'
import asyncio
import copy
import json
import os
from deepstrike import SqliteAgentStore, host_plan_subagent, replay_stored_decisions

async def main():
    store = SqliteAgentStore.open(os.environ["DS_MODEL_DB"])
    scope = ("archives", "lead", "review-workflow")
    trace = await store.load_decision_trace(*scope)
    assert trace["terminal"] and trace["count"] == 9
    events = await replay_stored_decisions(store, *scope)
    # Model requests after the first are stored as what changed; replay
    # returns them whole, bound by the same receipt.
    compact = 0
    for entry, event in zip(trace["events"], events, strict=True):
        raw = entry["event"]
        if "base" in raw["data"]:
            compact += 1
            assert entry["version"] == 2 and "request" not in raw["data"]
            assert raw["data"]["receipt"] == event["data"]["receipt"]
            assert {**raw, "data": None} == {**event, "data": None}
        else:
            assert raw == event
    assert compact == 2
    assert [e["kind"] for e in events] == [
        "model", "approval", "tool_results", "model", "child_admitted", "child_settled",
        "tool_results", "model", "terminal",
    ]
    proposal, approval, tools, _, admitted, settled, reply, answer, terminal = [e["data"] for e in events]
    calls = proposal["receipt"]["response"]["tool_calls"]
    assert [c["id"] for c in calls] == ["keep", "skip"]
    assert [r["arguments_json"] for r in approval["kind"]["requests"]] == [c["arguments"] for c in calls]
    assert [(d["call_id"], d["approved"], d["responder"]) for d in approval["resolution"]["decisions"]] == [
        ("keep", True, "Lin"), ("skip", False, "Lin"),
    ]
    assert [(r["call_id"], r["content"]) for r in tools["results"]] == [("keep", "published")]
    journal = await store.list_tool_effects({"tenant_id": scope[0], "run_id": scope[2]})
    assert [(r["call_id"], r["status"]) for r in journal] == [("keep", "committed")]
    assert admitted["agent_id"] == settled["agent_id"] == "reviewer"
    assert admitted["parent_call_id"] == "delegate"
    assert admitted["token_grant"] == 12 and settled["tokens_used"] == 4
    assert (settled["status"], settled["output"]) == ("completed", "verified")
    child_id = admitted["child_run_id"]
    assert child_id == settled["child_run_id"] == json.loads(reply["results"][0]["content"])["child_run_id"]
    child = await replay_stored_decisions(store, scope[0], "reviewer", child_id)
    assert [e["kind"] for e in child] == ["model", "terminal"]
    assert child[-1]["data"]["output"] == settled["output"]
    assert terminal["output"] == answer["receipt"]["response"]["content"] == "review complete"
    assert terminal["status"] == "completed" and terminal["usage"]["total_tokens"] == 12

    # A repeated acknowledgement is harmless. A contradictory decision and
    # a modified offline export must both be rejected, even after completion.
    await store.append_decision(events[1])
    changed = copy.deepcopy(events[1])
    changed["data"]["resolution"]["decisions"][0]["approved"] = False
    try:
        await store.append_decision(changed)
        raise AssertionError("conflicting approval was accepted")
    except RuntimeError as exc:
        assert "decision_event_conflict" in str(exc), exc
    altered = copy.deepcopy(trace)
    altered["events"][5]["event"]["data"]["output"] = "forged"
    try:
        host_plan_subagent(dict(op="decision_replay", tenant_id=scope[0], agent_id=scope[1], run_id=scope[2], trace=altered))
        raise AssertionError("tampered settlement was accepted")
    except RuntimeError as exc:
        assert "decision_trace_mismatch" in str(exc), exc
    assert await store.load_decision_trace(*scope) == trace

asyncio.run(main())
PY
