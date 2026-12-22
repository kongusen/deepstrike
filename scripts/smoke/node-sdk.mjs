// Release smoke test for the packed @deepstrike/sdk: copy it into a directory where the packed
// SDK and one platform package are installed, and run it there. A tool call and a file-backed
// SQLite store exercise the native addon end to end.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent, openLocalStorage, ReplayProvider, runAgent, tool } from "@deepstrike/sdk";
import * as sdk from "@deepstrike/sdk";
import { nativePackageName, AlwaysOnWorker } from "@deepstrike/sdk/advanced";

if (typeof AlwaysOnWorker !== "function" || "AlwaysOnWorker" in sdk || "hostPlanSubagent" in sdk) {
  throw new Error("unexpected SDK entry points");
}

const add = tool({ name: "add", description: "Add two numbers.", sideEffect: "read_only", execute: async ({ x, y }) => String(x + y) });
const provider = new ReplayProvider([
  { content: "", tool_calls: [{ id: "c1", name: "add", arguments: { x: 17, y: 28 } }] },
  (req) => ({ content: req.turns.filter((t) => t.role === "tool")[0].content, tool_calls: [] }),
]);
const { store, blobStore } = openLocalStorage(mkdtempSync(join(tmpdir(), "ds-smoke-")));
const outcome = await runAgent(defineAgent({ id: "smoke", model: provider, tools: [add] }), "What is 17 + 28?", {
  store,
  blobStore,
});
if (outcome.status !== "completed" || outcome.output !== "45") {
  throw new Error(`unexpected outcome: ${JSON.stringify(outcome)}`);
}
console.log(`@deepstrike/sdk smoke test passed with ${nativePackageName()}`);
