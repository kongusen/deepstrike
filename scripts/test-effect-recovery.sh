#!/usr/bin/env bash
# One external service receipt and one SQLite journal, reopened by three separate SDK processes.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
test_dir=$(mktemp -d)
export DS_EFFECT_DB="$test_dir/effects.sqlite"
export DS_EFFECT_RECEIPT="$test_dir/receipt.json"
trap 'rm -f "$DS_EFFECT_DB" "$DS_EFFECT_DB-wal" "$DS_EFFECT_DB-shm" "$DS_EFFECT_RECEIPT"; rmdir "$test_dir"' EXIT

node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { ReplayProvider, SqliteAgentStore, ToolError, runAgent, tool } from "./sdks/typescript/dist/index.js";

const f = JSON.parse(readFileSync("fixtures/reconciliation_cases.json"));
const { tenant_id, run_id, call_id, tool_name, side_effect } = f.intent;
const store = SqliteAgentStore.open(process.env.DS_EFFECT_DB);
const model = new ReplayProvider([
  { content: "", tool_calls: [{ id: call_id, name: tool_name, arguments: f.arguments }] },
  { content: "done", tool_calls: [] },
]);
const publish = tool({
  name: tool_name, description: "Publish", sideEffect: side_effect,
  execute: (_, ctx) => {
    // The external write succeeded, but the connection dropped before the host saw the result.
    writeFileSync(process.env.DS_EFFECT_RECEIPT, JSON.stringify({ ...f.receipt, idempotency_key: ctx.idempotencyKey }),
      { flag: "wx" });
    throw new ToolError("lost response", { code: "effect_outcome_unknown" });
  },
});
await runAgent({ model, tools: [publish] }, "publish", { store, tenantId: tenant_id, runId: run_id, nowMs: 100 });
assert.deepEqual(await store.listToolEffects({ tenant_id }), [f.intent]);
NODE

PYTHONPATH="$PWD/sdks/python" "$PY_BIN" <<'PY'
import asyncio
import json
import os
from pathlib import Path
from deepstrike import SqliteAgentStore
from deepstrike.advanced import list_unresolved_tool_effects, reconcile_tool_effect

async def main():
    store = SqliteAgentStore.open(os.environ["DS_EFFECT_DB"])
    intent, = await list_unresolved_tool_effects(store, tenant_id="alpha")

    async def lookup(query):
        receipt = json.loads(Path(os.environ["DS_EFFECT_RECEIPT"]).read_text())
        assert receipt["idempotency_key"] == query["idempotency_key"]
        return receipt

    for now in [200, 300]:
        assert await reconcile_tool_effect(store, intent, lookup, now=now) == "committed"
    row, = await store.list_tool_effects({"tenant_id": "alpha"})
    assert row["updated_at_ms"] == 200 and row["result_envelope_json"]["content"] == "published ✓"

asyncio.run(main())
PY

cargo test --offline -p deepstrike-sdk --test reconciliation cross_sdk_reconciliation -- --ignored --exact
