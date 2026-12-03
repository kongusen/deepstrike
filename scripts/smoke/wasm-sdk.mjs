// Release smoke test for the packed @deepstrike/wasm: copy it into a directory where the packed
// package is installed, and run it there. Both modules (full and lite) must load and complete a run.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  InMemoryWasmBlobStore,
  InMemoryWasmSuspensionStore,
  ReplayProvider,
  createRuleRiskClassifier,
  driveWasmRun,
  loadWasmRuntime,
} from "@deepstrike/wasm";

for (const file of ["ds_bindings_wasm.wasm", "ds_bindings_wasm_lite.wasm"]) {
  const bytes = readFileSync(fileURLToPath(import.meta.resolve(`@deepstrike/wasm/native/${file}`)));
  const runtime = await loadWasmRuntime(bytes);
  const outcome = await driveWasmRun(
    {
      runtime,
      runId: "smoke",
      provider: new ReplayProvider([{ content: "ok", tool_calls: [] }]),
      blobStore: new InMemoryWasmBlobStore(),
      suspensionStore: new InMemoryWasmSuspensionStore(),
      riskClassifier: createRuleRiskClassifier(),
    },
    {
      mode: "start",
      config: { run_id: "smoke", goal: "Say ok.", system_prompt: "", directives: [], skills: [], tools: [] },
    },
  );
  if (outcome.status !== "completed" || outcome.output !== "ok") {
    throw new Error(`${file}: unexpected outcome: ${JSON.stringify(outcome)}`);
  }
  console.log(`@deepstrike/wasm smoke test passed with ${file}`);
}
