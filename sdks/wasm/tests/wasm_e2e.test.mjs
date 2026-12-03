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

test("WASM run without a suspensionStore returns a snapshot that resume() continues", async () => {
  let executed = 0;
  const tool = {
    schema: { name: "publish_pkg", description: "Publish", parameters: { type: "object", properties: {} } },
    trustTier: "host_trusted",
    sideEffect: "write_irreversible",
    execute: async () => {
      executed += 1;
      return "published";
    },
  };
  const governance = { rules: [{ tool_pattern: "publish_pkg", action: "defer" }] };

  const agent1 = createWasmAgent({
    runtime: await loadWasmRuntime(wasmBytes),
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "wp1", name: "publish_pkg", arguments: {} }] },
    ]),
    tools: [tool],
    governance,
  });
  const susp = await agent1.run("Publish package");
  assert.equal(susp.status, "suspended");
  assert.ok(susp.snapshot, "a storeless suspension must return its snapshot");
  assert.equal(executed, 0);

  // Host-owned persistence, then a brand-new runtime (isolate eviction).
  const persisted = JSON.parse(JSON.stringify(susp.snapshot));
  const agent2 = createWasmAgent({
    runtime: await loadWasmRuntime(wasmBytes),
    model: new ReplayProvider([{ content: "Published.", tool_calls: [] }]),
    tools: [tool],
    governance,
  });
  const done = await agent2.resume({
    runId: susp.runId,
    snapshot: persisted,
    suspensionId: susp.suspensionId,
    resolution: {
      kind: "approval",
      decisions: [{ call_id: "wp1", approved: true, responder: "release-eng" }],
      abort_turn_on_deny: false,
    },
  });
  assert.equal(done.status, "completed");
  assert.equal(done.output, "Published.");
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

test("WASM lite build is < 1.5 MB, uses heuristic tokenizer, and emits TokenizerMismatch on cross-restore", async () => {
  const litePath = resolve(here, "../native/ds_bindings_wasm_lite.wasm");
  const liteBytes = readFileSync(litePath);
  assert.ok(liteBytes.byteLength < 1_500_000, `expected lite wasm < 1.5 MB, got ${liteBytes.byteLength}`);

  const fullRt = await loadWasmRuntime(wasmBytes);
  const liteRt = await loadWasmRuntime(liteBytes);
  const cfg = {
    run_id: "tok-run-1",
    goal: "Check tokenizer metadata",
    system_prompt: "Test",
    tools: [{ name: "deploy", description: "Deploy", parameters: { type: "object", properties: {} } }],
    governance: { rules: [{ tool_pattern: "deploy", action: "defer" }] },
  };

  // Start run with full cl100k WASM and suspend before resume in lite WASM
  const { kernel: fk, initialStep: fInit } = WasmRunKernelHandle.start(fullRt, cfg, 1_767_800_000_000);
  const fSnapFull = fk.snapshot();
  assert.equal(fSnapFull.tokenizer_id, "cl100k");
  const suspStep = fk.step(
    {
      type: "provider_turn",
      effect_id: fInit.effects[0].effect_id,
      turn: { content: "", tool_calls: [{ id: "c1", name: "deploy", arguments: {} }] },
    },
    1_767_800_000_010,
  );
  assert.equal(suspStep.phase, "suspended");
  const suspSpec = suspStep.effects.find((e) => e.effect.type === "suspend").effect;
  const fullSnap = fk.snapshot();
  fk.free();

  // Start fresh run in lite WASM to verify heuristic tokenizer_id
  const { kernel: lkCheck } = WasmRunKernelHandle.start(liteRt, cfg, 1_767_800_000_000);
  assert.equal(lkCheck.snapshot().tokenizer_id, "heuristic");
  lkCheck.free();

  // Restore cl100k snapshot in lite WASM and step once -> must emit TokenizerMismatch observation
  const lk = WasmRunKernelHandle.restore(liteRt, fullSnap);
  const resStep = lk.step(
    {
      type: "suspension_resolved",
      suspension_id: suspSpec.suspension_id,
      resolution: {
        kind: "approval",
        decisions: [{ call_id: "c1", approved: true, responder: "ops" }],
        abort_turn_on_deny: false,
      },
    },
    1_767_800_000_020,
  );
  lk.free();
  assert.ok(
    (resStep.observations ?? []).some(
      (o) =>
        o.kind === "tokenizer_mismatch" &&
        o.snapshot_tokenizer === "cl100k" &&
        o.runtime_tokenizer === "heuristic",
    ),
    `expected tokenizer_mismatch observation, got ${JSON.stringify(resStep.observations)}`,
  );
});

test("WASM cancelSignal transitions to cancelled and tool timeoutMs returns recoverable error", async () => {
  const rt = await loadWasmRuntime(wasmBytes);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort("user_requested"), 25);
  const cancelAgent = createWasmAgent({
    runtime: rt,
    model: {
      async complete() {
        await new Promise((r) => setTimeout(r, 400));
        return { content: "late", tool_calls: [] };
      },
    },
  });
  const cancelled = await cancelAgent.run("Cancel me", "wasm-cancel-1", { cancelSignal: ctrl.signal });
  assert.equal(cancelled.status, "cancelled");

  const slowTool = {
    schema: { name: "slow_op", description: "Slow", parameters: { type: "object", properties: {} } },
    trustTier: "host_trusted",
    sideEffect: "read_only",
    timeoutMs: 40,
    execute: async () => {
      await new Promise((r) => setTimeout(r, 350));
      return "ok";
    },
  };
  const timeoutAgent = createWasmAgent({
    runtime: rt,
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "wt1", name: "slow_op", arguments: {} }] },
      (req) => {
        const lastTool = req.turns.filter((m) => m.role === "tool").pop();
        assert.equal(lastTool?.is_error, true);
        assert.ok(lastTool?.content.includes("timed out"));
        return { content: "recovered", tool_calls: [] };
      },
    ]),
    tools: [slowTool],
  });
  const timedRes = await timeoutAgent.run("Test tool timeout", "wasm-timeout-1");
  assert.equal(timedRes.status, "completed");
  assert.equal(timedRes.output, "recovered");
});
