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
import { AlwaysOnWorker, recordingProvider, ReplayProvider, SqliteAgentStore, tool } from "./sdks/typescript/dist/index.js";
const frames = JSON.parse(readFileSync("fixtures/model_decisions.json"));
const store = SqliteAgentStore.open(process.env.DS_MODEL_DB);
await store.pushInbox({tenant_id:"default",agent_id:"review",kind:"event",source:"user",
  now_ms:1000, available_at_ms:1000, payload_json:{goal:"Read"}});
const provider = recordingProvider(new ReplayProvider([frames[0].receipt.response]), d => {
  writeFileSync(process.env.DS_MODEL_TRACE, JSON.stringify([d]));
  throw new Error("first interruption");
});
const worker = new AlwaysOnWorker({agentId:"review",store,provider,now:()=>1000,
  tools:[tool({name:"lookup",description:"Read",execute:async()=>assert.fail("premature call")})]});
await assert.rejects(worker.tickOnce(),/first interruption/);
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" <<'PY'
import asyncio
import json
import os
from pathlib import Path
from deepstrike import AlwaysOnWorker, RecordingProvider, ReplayProvider, SqliteAgentStore, replay_model_decisions, tool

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
                            provider=RecordingProvider(model,record),tools=[lookup])
    try:
        await worker.tick_once()
        raise AssertionError("missing second interruption")
    except RuntimeError as exc:
        assert "second interruption" in str(exc), exc
    assert len(model.recorded_requests) == 1 and calls == [{"label":"报告","n":0.125}]
    assert replay_model_decisions("default","review",trace[0]["receipt"]["scope"]["run_id"],trace,2)[1]["content"] == "done"

asyncio.run(main())
PY

cargo test --offline -p deepstrike-sdk --test model_replay cross_sdk_model_replay -- --ignored --exact
