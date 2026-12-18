#!/usr/bin/env bash
# Independent SDK processes replay the same application request and wakeup
# claim. Only the SQLite file survives each handoff.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
test_dir=$(mktemp -d)
export DS_RPC_TEST_DB="$test_dir/rpc.sqlite"
trap 'rm -f "$DS_RPC_TEST_DB" "$DS_RPC_TEST_DB-wal" "$DS_RPC_TEST_DB-shm"; rmdir "$test_dir"' EXIT

node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { SqliteAgentStore } from "./sdks/typescript/dist/index.js";
import { DatabaseServiceHandler } from "./packages/store-postgres/dist/index.js";
const service = new DatabaseServiceHandler({ store: SqliteAgentStore.open(process.env.DS_RPC_TEST_DB) });
const post = (method, body) => service.handleRpc({
  method: "POST", path: "/v1/store/" + method, headers: {"x-idempotency-key": "task-1"}, body,
});
const scope = { tenant_id: "team", agent_id: "ops" };
const audit = await post("appendAudit", { ...scope, ts_ms: 50, category: "test", kind: "created",
  payload_json: { count: 1, weight: 0.125, label: "报告" } });
assert.deepEqual(audit.body, { result: 1 });
const pushed = await post("pushInbox", { ...scope, source: "user", kind: "message",
  payload_json: { goal: "review" }, now_ms: 50, available_at_ms: 50 });
assert.equal(pushed.status, 200);
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" - <<'PY'
import asyncio
import os
from deepstrike import SqliteAgentStore

async def main():
    store = SqliteAgentStore.open(os.environ["DS_RPC_TEST_DB"])
    scope = {"tenant_id": "team", "agent_id": "ops"}

    async def post(method, **body):
        return await store.rpc_once({"method": method, "binding": {
            "tenant_id": "team", "key": "task-1", "body": {**scope, **body},
        }})

    audit = await post("appendAudit", kind="created", category="test", ts_ms=50,
                       payload_json={"label": "报告", "weight": 0.125, "count": 1.0})
    assert audit == {"result": 1}, audit
    pushed = await post("pushInbox", kind="message", source="user",
                        now_ms=50, available_at_ms=50, payload_json={"goal": "review"})
    claim = await post("claimNextWakeup", worker_id="worker", now_ms=51, lease_ms=600_000)
    assert claim["result"]["primary"]["id"] == pushed["result"]["event_id"]

asyncio.run(main())
PY

cargo test --offline -p deepstrike-sdk --test rpc_recovery cross_sdk_receipts -- --ignored --exact
