import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RunKernelHandle } from "../../typescript/dist/index.js";
import {
  createWasmAgent,
  InMemoryWasmBlobStore,
  InMemoryWasmSuspensionStore,
  loadWasmRuntime,
  normalizeProviderTurn,
  ReplayProvider,
  WasmRunKernelHandle,
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const wasmBytes = readFileSync(resolve(here, "../native/ds_bindings_wasm.wasm"));

test("WASM SDK multi-turn BlobStore offload and read_result slicing", async () => {
  const runtime = await loadWasmRuntime(wasmBytes);
  const blobStore = new InMemoryWasmBlobStore();

  const hugeTool = {
    schema: { name: "fetch_blob", description: "Fetch big text", parameters: { type: "object", properties: {} } },
    trustTier: "host_trusted",
    sideEffect: "read_only",
    execute: async () => `WASM_HEAD:${"X".repeat(200)}:WASM_TAIL`,
  };

  const provider = new ReplayProvider([
    { content: "", tool_calls: [{ id: "wc1", name: "fetch_blob", arguments: {} }] },
    (req) => {
      assert.ok(req.tools.some((t) => t.name === "read_result"));
      return { content: "", tool_calls: [{ id: "wc2", name: "read_result", arguments: { call_id: "wc1", offset: 0, limit: 16 } }] };
    },
    (req) => {
      const lastTool = req.turns.filter((m) => m.role === "tool").pop();
      assert.ok(lastTool && lastTool.content.includes("WASM_HEAD:XXXXXX"));
      return { content: "WASM slice ok.", tool_calls: [] };
    },
  ]);

  const agent = createWasmAgent({
    runtime,
    model: provider,
    tools: [hugeTool],
    blobStore,
    inlineLimitBytes: 40,
  });
  const res = await agent.run("Read WASM blob");
  assert.equal(res.status, "completed");
  assert.equal(res.output, "WASM slice ok.");
});

test("WASM AutoOrDefer timeout fail-closed -> snapshot -> brand-new WasmKernelRuntime -> restore -> approval resume", async () => {
  const rt1 = await loadWasmRuntime(wasmBytes);
  const suspensionStore = new InMemoryWasmSuspensionStore();
  let executed = 0;

  const dangerTool = {
    schema: { name: "publish_pkg", description: "Publish", parameters: { type: "object", properties: {} } },
    trustTier: "host_trusted",
    sideEffect: "write_irreversible",
    execute: async () => {
      executed += 1;
      return "published";
    },
  };

  const agent1 = createWasmAgent({
    runtime: rt1,
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "wp1", name: "publish_pkg", arguments: { ver: "0.3.0" } }] },
    ]),
    tools: [dangerTool],
    governance: { rules: [{ tool_pattern: "publish_pkg", action: "auto_or_defer" }] },
    suspensionStore,
    riskClassifierTimeoutMs: 50,
    riskClassifier: async () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ decision: "allow" }), 300);
      }),
  });

  const susp = await agent1.run("Publish package");
  assert.equal(susp.status, "suspended");
  assert.equal(susp.suspensionKind.requests[0].risk_hint, "classifier_timeout");
  assert.equal(executed, 0);

  // Simulate worker isolate eviction: create brand-new WasmKernelRuntime + restore snapshot!
  const rt2 = await loadWasmRuntime(wasmBytes);
  const agent2 = createWasmAgent({
    runtime: rt2,
    model: new ReplayProvider([{ content: "Published cleanly.", tool_calls: [] }]),
    tools: [dangerTool],
    governance: { rules: [{ tool_pattern: "publish_pkg", action: "auto_or_defer" }] },
    suspensionStore,
  });
  const done = await agent2.resumeApproval(susp.suspensionId, {
    approved: true,
    responder: "release-eng",
    reason: "verified",
  });
  assert.equal(done.status, "completed");
  assert.equal(done.output, "Published cleanly.");
  assert.equal(executed, 1);
});

test("Cross-Target Native vs WASM differential invariance produces byte-identical PreparedRequest & KernelSnapshot", async () => {
  const rt = await loadWasmRuntime(wasmBytes);
  const now = 1_767_800_000_000;
  const cfg = {
    run_id: "diff-run-1",
    goal: "Compare native vs wasm determinism",
    system_prompt: "Deterministic microkernel test.",
    directives: ["Check hashes"],
    tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }],
  };

  const nat = RunKernelHandle.start(cfg, now);
  const wasm = WasmRunKernelHandle.start(rt, cfg, now);
  try {
    assert.deepEqual(wasm.initialStep, nat.initialStep);
    const callEffId = nat.initialStep.effects[0].effect_id;

    const turnInput = {
      type: "provider_turn",
      effect_id: callEffId,
      turn: {
        content: "",
        tool_calls: [{ id: "tc_1", name: "ping", arguments: { n: 1 } }],
      },
    };
    const natStep2 = nat.kernel.step(turnInput, now + 10);
    const wasmStep2 = wasm.kernel.step(turnInput, now + 10);
    assert.deepEqual(wasmStep2, natStep2);

    const toolEffId = natStep2.effects[0].effect_id;
    const toolInput = {
      type: "tool_results",
      effect_id: toolEffId,
      results: [{ kind: "inline", call_id: "tc_1", content: "pong", is_error: false }],
    };
    const natStep3 = nat.kernel.step(toolInput, now + 20);
    const wasmStep3 = wasm.kernel.step(toolInput, now + 20);
    assert.deepEqual(wasmStep3, natStep3);
    assert.deepEqual(wasm.kernel.snapshot(), nat.kernel.snapshot());
    assert.equal(wasm.kernel.phase(), nat.kernel.phase());
    assert.equal(wasm.kernel.turn(), nat.kernel.turn());
  } finally {
    wasm.kernel.free();
  }
});

test("WASM SDK matches shared provider_protocol_cases.json normalization fixtures", () => {
  const fixturePath = resolve(here, "../../../fixtures/provider_protocol_cases.json");
  const fixtures = JSON.parse(readFileSync(fixturePath, "utf8"));
  for (const c of fixtures.turn_normalization_cases) {
    const out = normalizeProviderTurn(c.input);
    assert.deepEqual(out.tool_calls.map((t) => t.id), c.expected_ids, c.name);
    assert.deepEqual(out.tool_calls.map((t) => t.arguments), c.expected_arguments, c.name);
    if (c.expected_content !== undefined) {
      assert.equal(out.content, c.expected_content, c.name);
    }
  }
});
