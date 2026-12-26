import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createRuntime,
  defineAgent,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";
import { durableFlow, LocalFsBlobStore } from "../dist/advanced.js";

const here = resolve(fileURLToPath(import.meta.url), "..");

test("cross-process kill/restart deferred approval via AgentRuntime", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ds-ts-xproc-"));
  try {
    const child = join(here, "approval_worker_child.mjs");
    const out1Raw = execFileSync(process.execPath, [child, "phase1", dataDir], { encoding: "utf8" });
    const out1 = JSON.parse(out1Raw.trim());
    assert.equal(out1.outcome.status, "suspended");
    assert.equal(out1.outcome.suspensionKind.kind, "approval");
    assert.equal(out1.deliveredCount, 1); // Approval card delivered via Outbox!

    const suspId = out1.outcome.suspensionId;
    const out2Raw = execFileSync(process.execPath, [child, "phase2", dataDir, suspId], { encoding: "utf8" });
    const out2 = JSON.parse(out2Raw.trim());
    assert.equal(out2.outcome.status, "completed");
    assert.equal(out2.outcome.output, "All done.");
    assert.equal(out2.executedCount, 1);
    assert.equal(out2.deliveredCount, 1);
    assert.equal(out2.commsCount, 1);
    assert.match(out2.commsBody, /Deploy v0\.3\.0 succeeded/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("L0/L1 defineAgent + runAgent with BlobStore offload + read_result + fail-closed RiskClassifier", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ds-ts-l1-"));
  try {
    const blobStore = new LocalFsBlobStore(join(dataDir, "blobs"));
    const hugeTool = tool({
      name: "fetch_log",
      description: "Fetch huge log",
      execute: async () => "HEADER:" + "A".repeat(200) + ":END",
    });

    const provider = new ReplayProvider([
      {
        content: "",
        tool_calls: [{ id: "c1", name: "fetch_log", arguments: {} }],
      },
      (req) => {
        assert.ok(req.tools.some((t) => t.name === "read_result"));
        return {
          content: "",
          tool_calls: [{ id: "c2", name: "read_result", arguments: { call_id: "c1", offset: 0, limit: 15 } }],
        };
      },
      (req) => {
        const lastTool = req.turns.filter((m) => m.role === "tool").pop();
        assert.ok(lastTool && lastTool.content.includes("HEADER:AAAAAAAA"));
        return { content: "Read slice ok.", tool_calls: [] };
      },
    ]);

    const agent = defineAgent({
      model: provider,
      tools: [hugeTool],
      inlineLimitBytes: 50,
    });
    assert.equal("store" in agent, false);
    assert.equal("blobStore" in agent, false);
    const res = await runAgent(agent, "Inspect the log", { blobStore });
    assert.equal(res.status, "completed");
    assert.equal(res.output, "Read slice ok.");
    // Offered from the first turn: a tool list that changes mid-run breaks the prompt cache.
    const [opening, ...later] = provider.recordedRequests.map((r) => r.tools);
    for (const list of later) assert.deepEqual(list, opening);

    // Fail-closed classifier test (classifier throws -> suspends instead of executing!)
    let ranDangerous = false;
    const dangerousTool = tool({
      name: "transfer_funds",
      description: "Transfer",
      sideEffect: "write_irreversible",
      execute: async () => {
        ranDangerous = true;
        return "sent";
      },
    });
    const p2 = new ReplayProvider([
      { content: "", tool_calls: [{ id: "c_tr", name: "transfer_funds", arguments: { amt: 500 } }] },
    ]);
    const guarded = defineAgent({
      model: p2,
      tools: [dangerousTool],
      governance: {
        rules: [{ tool_pattern: "transfer_funds", action: "auto_or_defer" }],
      },
      riskClassifier: async () => {
        throw new Error("classifier network timeout");
      },
    });
    const susp = await guarded.run("Send 500");
    assert.equal(susp.status, "suspended");
    assert.equal(ranDangerous, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Pre-Wake 0-token filter, multi-agent runtime sharing, and durableFlow Step Memoization", async () => {
  const store = SqliteAgentStore.openInMemory();
  const blobDir = mkdtempSync(join(tmpdir(), "ds-ts-blobs-"));

  try {
    // Pre-Wake filter skips redundant event at 0 LLM calls
    let llmCalled = 0;
    const p = new ReplayProvider([
      () => {
        llmCalled += 1;
        return { content: "should not run", tool_calls: [] };
      },
    ]);

    const watcherSpec = defineAgent({
      id: "quiet-watcher",
      model: p,
      shouldWake: (batch) => batch.primary.payload_json.etag !== "unchanged",
    });
    const helperSpec = defineAgent({
      id: "helper-summarizer",
      model: new ReplayProvider([{ content: "summary-ok", tool_calls: [] }]),
    });

    const runtime = createRuntime({ store, blobStore: new LocalFsBlobStore(blobDir) });
    const mountedWatcher = runtime.mount(watcherSpec);
    const mountedHelper = runtime.mount(helperSpec);
    assert.equal("store" in mountedWatcher, false);
    assert.equal("blobStore" in mountedWatcher, false);
    assert.equal(runtime.get("quiet-watcher"), mountedWatcher);

    await mountedWatcher.inbox.push({ source: "poll", payload: { etag: "unchanged" } });
    await mountedHelper.inbox.push({ source: "user", payload: { goal: "Summarize" } });
    const reports = await runtime.tickAll();
    assert.equal(reports["quiet-watcher"].woke, true);
    assert.equal(reports["quiet-watcher"].outcome, undefined);
    assert.equal(llmCalled, 0);
    assert.equal(reports["helper-summarizer"].woke, true);
    assert.equal(reports["helper-summarizer"].outcome?.output, "summary-ok");

    // durableFlow Step Memoization: step "s1" completes; simulated crash before "s2"; retry hits memo for "s1"
    let calls = 0;
    const flowProvider = new ReplayProvider([
      () => {
        calls += 1;
        return { content: "step-1-done", tool_calls: [] };
      },
      () => {
        calls += 1;
        throw new Error("simulated crash on step 2");
      },
      () => {
        calls += 1;
        return { content: "step-2-done", tool_calls: [] };
      },
    ]);

    await assert.rejects(
      durableFlow({ store, provider: flowProvider, groupId: "grp-ts-1" }, async (ctx) => {
        await ctx.agent("s1", "Do step 1");
        return ctx.agent("s2", "Do step 2");
      }),
      /simulated crash on step 2/,
    );
    assert.equal(calls, 2);

    // Retry same flow: "s1" hits memo (0 LLM calls!), only "s2" runs
    const final = await durableFlow({ store, provider: flowProvider, groupId: "grp-ts-1" }, async (ctx) => {
      const r1 = await ctx.agent("s1", "Do step 1");
      assert.equal(r1.memoHit, true);
      const r2 = await ctx.agent("s2", "Do step 2");
      assert.equal(r2.memoHit, false);
      return `${r1.output}+${r2.output}`;
    });
    assert.equal(final, "step-1-done+step-2-done");
    assert.equal(calls, 3);
  } finally {
    rmSync(blobDir, { recursive: true, force: true });
  }
});
