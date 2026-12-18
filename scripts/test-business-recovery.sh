#!/usr/bin/env bash
# The issuer exits inside the tool, after the bank accepted the operation.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
sandbox=$(mktemp -d)
export DS_BUSINESS_DB="$sandbox/refunds.sqlite" DS_BANK="$sandbox/bank.json"
trap 'rm -f "$DS_BUSINESS_DB" "$DS_BUSINESS_DB-shm" "$DS_BUSINESS_DB-wal" "$DS_BANK"; rmdir "$sandbox"' EXIT
node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { SqliteAgentStore, ReplayProvider, runAgent, tool } from "./sdks/typescript/dist/index.js";
const f = JSON.parse(readFileSync("fixtures/business_effects.json"));
const store = SqliteAgentStore.open(process.env.DS_BUSINESS_DB);
const model = new ReplayProvider([{ content: "", tool_calls: [{name:"refund", id:"first", arguments:f.arguments}] }]);
const refund = tool({
  name:"refund", description:"Refund", sideEffect:"write_irreversible", businessKey:a=>"refund:"+a.order,
  execute(_,ctx) {
    assert.equal(ctx.idempotencyKey, f.receipt.idempotency_key);
    writeFileSync(process.env.DS_BANK,JSON.stringify(f.receipt),{flag:"wx"});
    process.exit(0);
  },
});
await runAgent({model,tools:[refund]},"refund",{store,tenantId:f.tenant_id,runId:"typescript"});
assert.fail("refund never issued");
NODE
PYTHONPATH="$PWD/sdks/python" "$PY_BIN" <<'PY'
import asyncio, json, os
from pathlib import Path
from deepstrike import (
    SqliteAgentStore,
    ReplayProvider,
    define_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import list_unresolved_tool_effects, reconcile_tool_effect

async def main():
    store = SqliteAgentStore.open(os.environ["DS_BUSINESS_DB"])
    f = json.loads(Path("fixtures/business_effects.json").read_text())
    sent = []

    @tool("refund", "Refund", side_effect="write_irreversible", business_key=lambda a: "refund:" + a["order"])
    async def refund(args):
        sent.append(args)
        return "unexpected"

    model = ReplayProvider([{"content":"", "tool_calls":[{"id":"second","name":"refund","arguments":f["arguments"]}]},
                            {"content":"done","tool_calls":[]}])
    await run_agent(define_agent(model=model,tools=[refund]),"refund",store=store,tenant_id=f["tenant_id"],run_id="python")
    assert not sent and "EFFECT_OUTCOME_UNKNOWN" in str(model.recorded_requests[1]["turns"])
    intent, = await list_unresolved_tool_effects(store,tenant_id=f["tenant_id"])
    assert intent["run_id"] == "typescript"

    async def lookup(q):
        receipt = json.loads(Path(os.environ["DS_BANK"]).read_text())
        assert receipt["idempotency_key"] == q["idempotency_key"]
        return receipt

    assert await reconcile_tool_effect(store,intent,lookup) == "committed"

asyncio.run(main())
PY
cargo test --offline -p deepstrike-sdk --test business_effects cross_sdk_business_effect -- --ignored --exact
