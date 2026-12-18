#!/usr/bin/env bash
# Both hosts exit after a remote acceptance but before returning a provider response.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
sandbox=$(mktemp -d)
export DS_REQUEST_DB="$sandbox/requests.sqlite" DS_REQUEST_RUN="$sandbox/run.txt" DS_REQUEST_KEY="$sandbox/key.txt"
trap 'rm -f "$DS_REQUEST_DB" "$DS_REQUEST_DB-shm" "$DS_REQUEST_DB-wal" "$DS_REQUEST_RUN" "$DS_REQUEST_KEY"; rmdir "$sandbox"' EXIT

node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { SqliteAgentStore, tool } from "./sdks/typescript/dist/index.js";
import { AlwaysOnWorker } from "./sdks/typescript/dist/advanced.js";
const store = SqliteAgentStore.open(process.env.DS_REQUEST_DB);
await store.pushInbox({tenant_id:"default",agent_id:"review",kind:"event",source:"user",
  now_ms:1000,available_at_ms:1000,payload_json:{goal:"Read"}});
const worker = new AlwaysOnWorker({
  agentId:"review",store,now:()=>1000,
  tools:[tool({name:"lookup",description:"Read",execute:async()=>assert.fail("premature dispatch")})],
  provider:{
    recoveryMode:"lookup", modelId:"mock-v1",
    async complete() { assert.fail("unkeyed request"); },
    async completeKeyed(_,attempt) {
      const cp = await store.loadRunCheckpoint("default",attempt.scope.run_id);
      assert.deepEqual(cp.snapshot.config.host_metadata.model_attempt,attempt);
      assert.equal(attempt.state,"sent");
      assert.equal(attempt.attempts,1);
      writeFileSync(process.env.DS_REQUEST_RUN,attempt.scope.run_id);
      writeFileSync(process.env.DS_REQUEST_KEY,attempt.idempotency_key);
      process.exit(0);
    },
  },
});
await worker.tickOnce();
assert.fail("first dispatch never started");
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" <<'PY'
import asyncio, json, os
from pathlib import Path
from deepstrike import SqliteAgentStore, tool
from deepstrike.advanced import AlwaysOnWorker

async def main():
    store = SqliteAgentStore.open(os.environ["DS_REQUEST_DB"])
    key = Path(os.environ["DS_REQUEST_KEY"]).read_text()
    response = json.loads(Path("fixtures/model_decisions.json").read_text())[0]["receipt"]["response"]
    calls = []

    @tool("lookup", "Read")
    async def lookup(args):
        calls.append(args)
        return "found"

    class Provider:
        model_id = "mock-v1"
        recovery_mode = "lookup"

        async def lookup(self, attempt):
            assert attempt["idempotency_key"] == key and attempt["attempts"] == 1
            return {"outcome":"completed","idempotency_key":key,"response":response}

        async def complete(self, request):
            raise AssertionError("unexpected resend")

        async def complete_keyed(self, request, attempt, **kwargs):
            assert calls == [{"label":"报告","n":0.125}]
            assert request["turn"] == 2 and attempt["idempotency_key"] != key
            assert attempt["attempts"] == 1 and attempt["state"] == "sent"
            os._exit(0)

    worker = AlwaysOnWorker(agent_id="review",provider=Provider(),store=store,tools=[lookup],now_fn=lambda:301000)
    await worker.tick_once()
    raise AssertionError("second dispatch never started")

asyncio.run(main())
PY
cargo test --offline -p deepstrike-sdk --test model_replay cross_sdk_request_recovery -- --ignored --exact
