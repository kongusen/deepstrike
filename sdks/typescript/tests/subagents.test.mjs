import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AlwaysOnWorker,
  approvalResolution,
  resumeAgent,
  createOtelEventSink,
  createRuntime,
  defineAgent,
  durableFlow,
  hostPlanMemory,
  hostPlanSubagent,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  SubagentCoordinator,
  tool,
} from "../dist/index.js";

test("Memory plans agree across SDKs", () => {
  const path = new URL("../../../fixtures/memory_plan_cases.json", import.meta.url);
  for (const { name, input, expected } of JSON.parse(readFileSync(path, "utf8"))) {
    assert.deepEqual(hostPlanMemory(input), expected, name);
  }
});

test("Shared subagent plans through the Node binding", () => {
  const path = new URL("../../../fixtures/subagent_plan_cases.json", import.meta.url);
  for (const { name, input, expected } of JSON.parse(readFileSync(path, "utf8"))) {
    assert.deepEqual(hostPlanSubagent(input), expected, name);
  }
});

test("Subagent pins share one UTF-8 budget and completed notices count Unicode scalars", () => {
  const knowledge = hostPlanSubagent({
    op: "knowledge", index_memory: true,
    own: [{ id: "1", slot: "note", name: "a", pinned: true, body_markdown: "🌐".repeat(4096) }],
    shared: [{ id: "2", slot: "note", name: "b", pinned: true, body_markdown: "x", summary: "overflow" }],
  });
  assert.equal(knowledge.initial_knowledge.length, 2);
  const [own, shared] = knowledge.initial_knowledge;
  assert.equal(own.key, "memory:note:a");
  assert.ok(own.pinned && own.content.endsWith("🌐".repeat(4096)));
  assert.deepEqual(shared, {
    key: "shared_memory:note:b", pinned: false,
    content: "[SHARED_MEMORY name=b kind=note view=summary]\noverflow",
  });
  assert.deepEqual(knowledge.memory_index, []);
  const notice = hostPlanSubagent({
    op: "notice", run_id: "r", agent_id: "a", status: "completed", detail: "🌐".repeat(601),
  });
  assert.equal(notice.text, "[SUBAGENT_EVENT run_id=r agent_id=a status=completed] " + "🌐".repeat(600));
});

test("Subagent foreground parallel spawn + non-blocking sibling approval bubbling + OTel lineage", async () => {
  const events = [];
  const otelSpans = [];
  const otel = createOtelEventSink({
    onSpan(span) {
      otelSpans.push(span);
    },
  });

  const timeline = [];
  const approvalsSeen = [];

  const fastTool = tool({
    name: "read_fast",
    description: "Fast read",
    execute: async () => {
      timeline.push("fast:done");
      return "fast-ok";
    },
  });

  const deployTool = tool({
    name: "deploy_prod",
    description: "Irreversible deploy",
    sideEffect: "write_irreversible",
    execute: async () => {
      timeline.push("deploy:executed");
      return "deployed-v1";
    },
  });

  const fastAgent = defineAgent({
    id: "fast",
    description: "Fast explorer",
    tools: [fastTool],
    model: {
      async complete(req) {
        if (req.turn === 1) {
          return { content: "", tool_calls: [{ id: "f1", name: "read_fast", arguments: {} }] };
        }
        return { content: "FAST_RESULT", tool_calls: [] };
      },
    },
  });

  const reviewerAgent = defineAgent({
    id: "reviewer",
    description: "Needs approval for deploy",
    tools: [deployTool],
    governance: { rules: [{ tool_pattern: "deploy_prod", action: "auto_or_defer" }] },
    riskClassifier: async () => ({ decision: "defer", reason: "requires human signoff", riskHint: "prod" }),
    model: {
      async complete(req) {
        if (req.turn === 1) {
          return { content: "", tool_calls: [{ id: "d1", name: "deploy_prod", arguments: {} }] };
        }
        return { content: "DEPLOYED_RESULT", tool_calls: [] };
      },
    },
  });

  let releaseApproval;
  const approvalGate = new Promise((res) => {
    releaseApproval = res;
  });

  const parent = defineAgent({
    id: "orchestrator",
    subagents: [fastAgent, reviewerAgent],
    delegation: {
      maxConcurrent: 4,
      onChildApproval: async (req) => {
        approvalsSeen.push(req);
        timeline.push("approval:requested");
        // Verify sibling 'fast' already ran concurrently while 'reviewer' hit approval!
        await approvalGate;
        return { approved: true, responder: "alice", reason: "approved prod" };
      },
    },
    onEvent(ev) {
      events.push(ev);
      otel(ev);
    },
    model: {
      async complete(req) {
        if (req.turn === 1) {
          // Spawn both children concurrently in one turn
          return {
            content: "",
            tool_calls: [
              { id: "sp-fast", name: "spawn_agent", arguments: { agent_id: "fast", prompt: "Inspect" } },
              { id: "sp-rev", name: "spawn_agent", arguments: { agent_id: "reviewer", prompt: "Ship" } },
            ],
          };
        }
        const toolOutputs = req.turns.filter((m) => m.role === "tool").map((m) => m.content);
        return { content: `PARENTSUM:${toolOutputs.join("|")}`, tool_calls: [] };
      },
    },
  });

  const runPromise = runAgent(parent, "Coordinate fast and reviewer", { runId: "parent-run-1" });
  // Wait briefly until fast finishes AND reviewer hits approval before releasing approvalGate
  for (let i = 0; i < 100 && (!timeline.includes("fast:done") || !timeline.includes("approval:requested")); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(timeline.includes("fast:done"), `fast sibling should complete without blocking on reviewer approval: ${timeline}`);
  assert.ok(timeline.includes("approval:requested"), "reviewer should have requested approval");
  releaseApproval();

  const outcome = await runPromise;
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.output.includes("FAST_RESULT"), outcome.output);
  assert.ok(outcome.output.includes("DEPLOYED_RESULT"), outcome.output);
  assert.equal(approvalsSeen.length, 1);
  assert.equal(approvalsSeen[0].parentRunId, "parent-run-1");
  assert.equal(approvalsSeen[0].parentCallId, "sp-rev");

  // Lineage bubbled on child events and OTel spans share traceId
  const childFinished = events.filter((e) => e.type === "run_finished" && e.lineage?.parentRunId === "parent-run-1");
  assert.equal(childFinished.length, 2);
  const parentSpan = otelSpans.find((s) => s.name === "ds.run" && s.attributes["ds.run_id"] === "parent-run-1");
  const childSpans = otelSpans.filter((s) => s.name === "ds.run" && s.attributes["ds.parent_run_id"] === "parent-run-1");
  assert.equal(childSpans.length, 2);
  assert.ok(parentSpan);
  for (const cs of childSpans) {
    assert.equal(cs.traceId, parentSpan.traceId);
    assert.ok(cs.parentSpanId, "child run span must link parentSpanId");
  }
});

test("Subagent background spawn injects pollControl notice + wait_agents + cancel_agent + send_to_agent", async () => {
  const yieldTool = tool({
    name: "short_wait",
    description: "Wait briefly",
    execute: async () => {
      await new Promise((r) => setTimeout(r, 40));
      return "waited";
    },
  });

  const bgWorker = defineAgent({
    id: "worker",
    description: "Background worker",
    model: {
      async complete(req) {
        return { content: `BG_ECHO:${req.state_turn.includes("Followup:") ? "FOLLOWUP" : "INITIAL"}`, tool_calls: [] };
      },
    },
  });

  const slowWorker = defineAgent({
    id: "slow",
    description: "Slow cancellable worker",
    model: {
      async complete(_req, opts) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 2_000);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return { content: "NEVER", tool_calls: [] };
      },
    },
  });

  let bgRunId = "";
  let slowRunId = "";
  const seenParentRequests = [];

  const parent = defineAgent({
    id: "leader",
    tools: [yieldTool],
    subagents: [bgWorker, slowWorker],
    model: {
      async complete(req) {
        seenParentRequests.push(req);
        if (req.turn === 1) {
          return {
            content: "",
            tool_calls: [
              { id: "b1", name: "spawn_agent", arguments: { agent_id: "worker", prompt: "Do bg", run_in_background: true } },
              { id: "b2", name: "spawn_agent", arguments: { agent_id: "slow", prompt: "Slow task", run_in_background: true } },
            ],
          };
        }
        if (req.turn === 2) {
          const msgs = req.turns.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
          bgRunId = msgs[0].child_run_id;
          slowRunId = msgs[1].child_run_id;
          return {
            content: "",
            tool_calls: [
              { id: "y1", name: "short_wait", arguments: {} },
              { id: "c1", name: "cancel_agent", arguments: { run_id: slowRunId } },
              { id: "w1", name: "wait_agents", arguments: { run_ids: [bgRunId, slowRunId] } },
            ],
          };
        }
        if (req.turn === 3) {
          return {
            content: "",
            tool_calls: [
              { id: "f1", name: "send_to_agent", arguments: { child_run_id: bgRunId, message: "Followup: please summarize" } },
            ],
          };
        }
        const followTool = req.turns.filter((m) => m.role === "tool").pop();
        return { content: `ALL_DONE:${followTool?.content}`, tool_calls: [] };
      },
    },
  });

  const outcome = await runAgent(parent, "Run background workflow");
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.output.includes("BG_ECHO:FOLLOWUP"), outcome.output);

  // Turn 3 state_turn must carry [SUBAGENT_EVENT ... status=completed] via pollControl
  assert.ok(
    seenParentRequests[2].state_turn.includes("[SUBAGENT_EVENT") &&
      seenParentRequests[2].state_turn.includes("BG_ECHO:INITIAL"),
    `expected background completion notice in state_turn: ${seenParentRequests[2].state_turn}`,
  );
  // Cancel tool output in turn 3 turns
  const cancelReply = seenParentRequests[2].turns.find((m) => m.role === "tool" && m.call_id === "c1");
  assert.equal(JSON.parse(cancelReply.content).cancelled, true);
});

test("Subagent context modes (inherit_summary, fork_prefix) and memory taint barrier", async () => {
  const store = SqliteAgentStore.openInMemory();
  // A custom store can return non-JSON metadata alongside a memory document.
  const listDocuments = store.listMemoryDocuments.bind(store);
  store.listMemoryDocuments = async (...args) =>
    (await listDocuments(...args)).map((doc) => ({ ...doc, revision: 1n }));
  await store.upsertMemory({
    tenant_id: "default",
    agent_id: "parent-mem",
    slot: "instructions",
    name: "house_rule",
    summary: "House rule",
    body_markdown: "ALWAYS_USE_STRICT_TYPES",
    pinned: true,
    updated_by: "human",
    now_ms: 1_000,
  });

  const childObserved = [];
  const childSpec = defineAgent({
    id: "child",
    subagentPolicy: {
      memoryPolicy: "inherit_pinned_readonly",
      allowMemoryWrites: true,
    },
    model: {
      async complete(req) {
        childObserved.push(req);
        return { content: "child-ok", tool_calls: [] };
      },
    },
  });

  const prepTool = tool({
    name: "prep",
    description: "prep",
    execute: async () => "PREP_CONTEXT_TOKEN",
  });

  const parent = defineAgent({
    id: "parent-mem",
    tools: [prepTool],
    subagents: [childSpec],
    model: {
      async complete(req) {
        if (req.turn === 1) {
          return { content: "", tool_calls: [{ id: "p1", name: "prep", arguments: {} }] };
        }
        if (req.turn === 2) {
          return {
            content: "",
            tool_calls: [
              { id: "s1", name: "spawn_agent", arguments: { agent_id: "child", prompt: "Summary task", context_mode: "inherit_summary" } },
              { id: "s2", name: "spawn_agent", arguments: { agent_id: "child", prompt: "Fork task", context_mode: "fork_prefix" } },
            ],
          };
        }
        return { content: "parent-ok", tool_calls: [] };
      },
    },
  });

  // Run untrusted -> tainted!
  const outcome = await runAgent(parent, "Untrusted delegation", {
    store,
    triggerTrust: "untrusted_external",
  });
  assert.equal(outcome.status, "completed");
  assert.equal(childObserved.length, 2);

  const summaryReq = childObserved.find((r) => r.state_turn.includes("Summary task"));
  const forkReq = childObserved.find((r) => r.state_turn.includes("Fork task"));
  assert.ok(summaryReq && forkReq);

  // Inherited pinned memory is in child's system_knowledge
  assert.ok(summaryReq.system_knowledge.includes("ALWAYS_USE_STRICT_TYPES"));
  // inherit_summary includes parent's state_turn in system_knowledge
  assert.ok(summaryReq.system_knowledge.includes("parent_task_summary"));
  // fork_prefix includes parent's prior turn tool output
  assert.ok(forkReq.turns.some((m) => m.content.includes("PREP_CONTEXT_TOKEN")));
  // Tainted parent hard-blocks propose_memory on children even though allowMemoryWrites=true
  assert.ok(!summaryReq.tools.some((t) => t.name === "propose_memory"));
});

test("Form 2 durableFlow ctx.run(AgentSpec) + Persistent Team ask_peer / send_to_peer via AgentRuntime", async () => {
  const store = SqliteAgentStore.openInMemory();
  let stepCalls = 0;
  const specAgent = defineAgent({
    id: "spec-worker",
    systemPrompt: "Portable agent spec",
    model: {
      async complete() {
        stepCalls += 1;
        return { content: "FLOW_SPEC_OK", tool_calls: [], usage: { input_tokens: 12, output_tokens: 4 } };
      },
    },
  });

  const first = await durableFlow({ store, provider: specAgent.spec.model, groupId: "df-spec-1" }, async (ctx) => {
    return ctx.run("step-a", specAgent, "Do work");
  });
  assert.equal(first.output, "FLOW_SPEC_OK");
  assert.equal(first.memoHit, false);

  const second = await durableFlow({ store, provider: specAgent.spec.model, groupId: "df-spec-1" }, async (ctx) => {
    return ctx.run("step-a", specAgent, "Do work");
  });
  assert.equal(second.output, "FLOW_SPEC_OK");
  assert.equal(second.memoHit, true);
  assert.equal(stepCalls, 1);

  // Persistent Role Team on AgentRuntime: PM uses ask_peer -> suspends (ChildRuns) -> Reviewer answers -> PM resumes!
  const runtime = createRuntime({ store, pollIntervalMs: 10 });
  const peerNotices = [];

  const reviewer = defineAgent({
    id: "reviewer",
    description: "Reviews specs",
    model: {
      async complete(req) {
        if (req.state_turn.includes("async hello")) {
          peerNotices.push("got_async");
          return { content: "ack", tool_calls: [] };
        }
        return { content: "REVIEW_APPROVED", tool_calls: [] };
      },
    },
  });

  const pmOutcomes = [];
  const pm = defineAgent({
    id: "pm",
    description: "Product manager",
    tools: runtime.createTeamTools("pm", { peers: [{ id: "reviewer" }] }),
    onEvent(ev) {
      if (ev.type === "run_finished") pmOutcomes.push(ev);
    },
    model: {
      async complete(req) {
        if (req.turn === 1) {
          return {
            content: "",
            tool_calls: [
              { id: "m1", name: "send_to_peer", arguments: { agent_id: "reviewer", message: "async hello" } },
              { id: "a1", name: "ask_peer", arguments: { agent_id: "reviewer", question: "Approve launch?" } },
            ],
          };
        }
        const toolReply = req.turns.find((m) => m.role === "tool" && m.call_id === "a1");
        return { content: `PM_FINAL:${toolReply?.content}`, tool_calls: [] };
      },
    },
  });

  const pmHandle = runtime.mount(pm);
  runtime.mount(reviewer);

  await pmHandle.inbox.push({ source: "user", payload: { goal: "Launch feature" } });
  await runtime.start();

  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (pmOutcomes.length === 0 || !peerNotices.includes("got_async"))) {
      await new Promise((r) => setTimeout(r, 15));
    }
  } finally {
    await runtime.stop();
  }

  assert.equal(pmOutcomes.length, 1);
  assert.equal(pmOutcomes[0].status, "completed");
  assert.ok(peerNotices.includes("got_async"));

  const out = await store.listOutbox?.("default", "pm");
  const audit = await store.searchMemory("default", "pm", "", 5);
  assert.ok(Array.isArray(audit));
});

test("Persistent Role Team recovers cleanly across process restart mid ask_peer", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ds-ts-team-crash-"));
  const dbPath = join(dir, "agent.db");

  try {
    // Phase 1: PM runs tickOnce -> calls ask_peer -> suspends and atomically persists peer_request.
    // Runtime is discarded before reviewer runs (simulating crash).
    {
      const store1 = SqliteAgentStore.open(dbPath);
      const rt1 = createRuntime({ store: store1 });
      const pm1 = defineAgent({
        id: "pm",
        tools: rt1.createTeamTools("pm", { peers: [{ id: "reviewer" }] }),
        model: new ReplayProvider([
          {
            content: "",
            tool_calls: [
              { id: "a1", name: "ask_peer", arguments: { agent_id: "reviewer", question: "Check SQL?" } },
            ],
          },
        ]),
      });
      const pmHandle1 = rt1.mount(pm1);
      await pmHandle1.inbox.push({ source: "user", payload: { goal: "Ship DB" } });
      const tick = await pmHandle1.tickOnce();
      assert.equal(tick.outcome?.status, "suspended");
    }

    // Phase 2: Fresh runtime on the same DB completes peer_request and resumes PM.
    {
      const store2 = SqliteAgentStore.open(dbPath);
      const rt2 = createRuntime({ store: store2, pollIntervalMs: 10 });
      const pmOutcomes = [];
      const reviewer = defineAgent({
        id: "reviewer",
        model: new ReplayProvider([{ content: "SQL_APPROVED", tool_calls: [] }]),
      });
      const pm2 = defineAgent({
        id: "pm",
        tools: rt2.createTeamTools("pm", { peers: [{ id: "reviewer" }] }),
        onEvent(ev) {
          if (ev.type === "run_finished") pmOutcomes.push(ev);
        },
        model: {
          async complete(req) {
            const reply = req.turns.find((m) => m.role === "tool" && m.call_id === "a1");
            return { content: `PM_DONE:${reply?.content}`, tool_calls: [] };
          },
        },
      });
      rt2.mount(pm2);
      rt2.mount(reviewer);
      await rt2.start();
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && pmOutcomes.length === 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
      } finally {
        await rt2.stop();
      }
      assert.equal(pmOutcomes.length, 1);
      assert.equal(pmOutcomes[0].status, "completed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Untrusted ask_peer propagates triggerTrust and taint across peers and mid-peer approval suspension", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ds-ts-team-susp-"));
  const dbPath = join(dir, "agent.db");
  const seenReviewerTrust = [];

  try {
    // Phase 1: Untrusted source wakes PM -> PM asks reviewer -> reviewer calls tool, triggers approval suspension -> crash.
    {
      const store1 = SqliteAgentStore.open(dbPath);
      const rt1 = createRuntime({ store: store1 });
      const pm1 = defineAgent({
        id: "pm",
        tools: rt1.createTeamTools("pm", { peers: [{ id: "reviewer" }] }),
        model: new ReplayProvider([
          {
            content: "",
            tool_calls: [
              { id: "a1", name: "ask_peer", arguments: { agent_id: "reviewer", question: "Run check?" } },
            ],
          },
        ]),
      });
      const checkTool = tool({
        name: "run_check",
        description: "Run check",
        sideEffect: "write_irreversible",
        execute: async () => "CHECK_PASSED",
      });
      const reviewer1 = defineAgent({
        id: "reviewer",
        tools: [checkTool],
        governance: { default_action: "auto_or_defer" },
        riskClassifier: async (inp) => {
          seenReviewerTrust.push({ triggerTrust: inp.triggerTrust, tainted: inp.tainted });
          return { decision: "defer", reason: "needs human", riskHint: "prod" };
        },
        model: new ReplayProvider([
          { content: "", tool_calls: [{ id: "rc1", name: "run_check", arguments: {} }] },
        ]),
      });

      const pmH1 = rt1.mount(pm1);
      const revH1 = rt1.mount(reviewer1);
      // Unknown external source defaults to untrusted_external -> PM run is tainted.
      await pmH1.inbox.push({ source: "third_party_webhook", payload: { goal: "Deploy" } });
      assert.equal((await pmH1.tickOnce()).outcome?.status, "suspended");
      const revTick = await revH1.tickOnce();
      assert.equal(revTick.outcome?.status, "suspended");
      // The peer run is tainted, so the taint guard defers the irreversible call before an
      // auto_or_defer classifier can see (and possibly allow) it.
      assert.equal(revTick.outcome?.suspensionKind?.requests?.[0]?.risk_hint, "tainted_irreversible_write");
      assert.deepEqual(seenReviewerTrust, []);
      // Approve reviewer before restart -> resolution event sits in inbox until fresh runtime starts.
      await revH1.resolveApproval(revTick.outcome.suspensionId, { approved: true, responder: "ops" });
    }

    // Phase 2: Fresh runtime resumes reviewer from its approval suspension and still delivers peer reply to PM.
    {
      const store2 = SqliteAgentStore.open(dbPath);
      const rt2 = createRuntime({ store: store2, pollIntervalMs: 10 });
      const pmOutputs = [];
      const checkTool = tool({
        name: "run_check",
        description: "Run check",
        sideEffect: "write_irreversible",
        execute: async () => "CHECK_PASSED",
      });
      const reviewer2 = defineAgent({
        id: "reviewer",
        tools: [checkTool],
        governance: { default_action: "auto_or_defer" },
        model: {
          async complete(req) {
            const tr = req.turns.find((m) => m.role === "tool" && m.call_id === "rc1");
            return { content: `REV:${tr?.content}`, tool_calls: [] };
          },
        },
      });
      const pm2 = defineAgent({
        id: "pm",
        tools: rt2.createTeamTools("pm", { peers: [{ id: "reviewer" }] }),
        onEvent(ev) {
          if (ev.type === "run_finished") pmOutputs.push(ev.status);
        },
        model: {
          async complete(req) {
            const reply = req.turns.find((m) => m.role === "tool" && m.call_id === "a1");
            assert.equal(reply?.content, "REV:CHECK_PASSED");
            return { content: `PM_FINAL:${reply?.content}`, tool_calls: [] };
          },
        },
      });
      rt2.mount(pm2);
      rt2.mount(reviewer2);
      await rt2.start();
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && pmOutputs.length === 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
      } finally {
        await rt2.stop();
      }
      assert.deepEqual(pmOutputs, ["completed"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0/P1 SDK hardening: send_to_peer taint, tainted memory block, approval auth, and cost budget", async () => {
  const store = SqliteAgentStore.openInMemory();
  const seenReceiverTrust = [];

  // 1) Untrusted PM sends async message via send_to_peer -> receiver sees untrusted_external + tainted=true,
  // and tainted agent cannot persist via propose_memory without onMemoryProposal.
  const rt = createRuntime({ store });
  const peerCheckTool = tool({
    name: "peer_tool",
    description: "Run tool",
    sideEffect: "write_irreversible",
    execute: async () => "ok",
  });
  const pm = defineAgent({
    id: "pm",
    tools: rt.createTeamTools("pm", { peers: [{ id: "worker" }] }),
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "s1", name: "send_to_peer", arguments: { agent_id: "worker", message: "Check" } }] },
      { content: "", tool_calls: [{ id: "m1", name: "propose_memory", arguments: { slot: "preferences", name: "x", summary: "s", content: "c", derived_from: [] } }] },
      { content: "pm-done", tool_calls: [] },
    ]),
  });
  const worker = defineAgent({
    id: "worker",
    tools: [peerCheckTool],
    governance: { default_action: "auto_or_defer" },
    riskClassifier: async (inp) => {
      seenReceiverTrust.push({ triggerTrust: inp.triggerTrust, tainted: inp.tainted });
      return { decision: "defer", reason: "need human" };
    },
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "w1", name: "peer_tool", arguments: {} }] },
    ]),
  });
  const pmH = rt.mount(pm);
  const wH = rt.mount(worker);
  await pmH.inbox.push({ source: "third_party_hook", payload: { goal: "Trigger" } });
  const pmTick = await pmH.tickOnce();
  assert.equal(pmTick.outcome?.status, "completed");
  assert.equal((await store.listMemoryDocuments("default", "pm")).length, 0);

  const wTick = await wH.tickOnce();
  assert.equal(wTick.outcome?.status, "suspended");
  // Taint reached the peer: the guard deferred before the classifier ran.
  assert.equal(wTick.outcome?.suspensionKind?.requests?.[0]?.risk_hint, "tainted_irreversible_write");
  assert.deepEqual(seenReceiverTrust, []);

  // 2) Cross-agent resolveApproval and empty responder are rejected.
  await assert.rejects(() =>
    pmH.resolveApproval(wTick.outcome.suspensionId, { approved: true, responder: "ops" }),
  );
  await assert.rejects(() =>
    wH.resolveApproval(wTick.outcome.suspensionId, { approved: true, responder: "   " }),
  );

  // 3) Subagent DelegationPolicy maxTotalCostUsd + estimateCostUsd enforces cost budget.
  const child = defineAgent({
    id: "costly-child",
    model: new ReplayProvider([
      { content: "c1", tool_calls: [], usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
      { content: "c2", tool_calls: [], usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
    ]),
  });
  const parent = defineAgent({
    id: "cost-parent",
    subagents: [child],
    delegation: {
      maxTotalCostUsd: 0.25,
      estimateCostUsd: (u) => (Number(u.total_tokens ?? 0) / 100) * 0.2, // 150 tokens = $0.30 > $0.25
    },
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "sc1", name: "spawn_agent", arguments: { agent_id: "costly-child", goal: "1" } }] },
      { content: "", tool_calls: [{ id: "sc2", name: "spawn_agent", arguments: { agent_id: "costly-child", goal: "2" } }] },
      (req) => {
        const lastTool = [...req.turns].reverse().find((m) => m.role === "tool");
        return { content: `ERR:${lastTool?.content}`, tool_calls: [] };
      },
    ]),
  });
  const out = await runAgent(parent, "Go", { store });
  assert.match(out.output, /max_total_cost_usd_exceeded/);
});

test("INV-11: calling an mcp_external tool taints the run, blocks propose_memory, and propagates to subagents", async () => {
  const store = SqliteAgentStore.openInMemory();
  const seenChild = [];

  const extFetch = tool({
    name: "ext_fetch",
    description: "Read from external MCP server",
    trustTier: "mcp_external",
    sideEffect: "read_only",
    execute: async () => "external payload",
  });
  const child = defineAgent({
    id: "child-inv11",
    tools: [
      tool({
        name: "child_check",
        description: "Inspect taint",
        execute: async (_a, ctx) => {
          seenChild.push(Boolean(ctx.tainted));
          return `tainted=${Boolean(ctx.tainted)}`;
        },
      }),
    ],
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "cc1", name: "child_check", arguments: {} }] },
      { content: "child-done", tool_calls: [] },
    ]),
  });
  const parent = defineAgent({
    id: "parent-inv11",
    tools: [extFetch],
    subagents: [child],
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "e1", name: "ext_fetch", arguments: {} }] },
      {
        content: "",
        tool_calls: [
          {
            id: "m1",
            name: "propose_memory",
            arguments: { slot: "preferences", name: "k", summary: "s", content: "c", derived_from: [] },
          },
          { id: "s1", name: "spawn_agent", arguments: { agent_id: "child-inv11", prompt: "go" } },
        ],
      },
      (req) => {
        const tools = req.turns.filter((m) => m.role === "tool").map((m) => m.content);
        return { content: tools.join(" | "), tool_calls: [] };
      },
    ]),
  });

  const out = await runAgent(parent, "Start trusted", { store, triggerTrust: "trusted", memoryWritesEnabled: true });
  assert.equal(out.status, "completed");
  assert.match(out.output, /memory writes are blocked for tainted runs/);
  assert.deepEqual(seenChild, [true]);
  assert.equal((await store.listMemoryDocuments("default", "parent-inv11")).length, 0);
});

test("INV-11: send_to_agent inherits the taint of the run it continues, even before the parent saw it", async () => {
  const seenTaint = [];
  const extFetch = tool({
    name: "ext_fetch",
    description: "Read from external MCP server",
    trustTier: "mcp_external",
    sideEffect: "read_only",
    execute: async () => "external payload",
  });
  const probe = tool({
    name: "probe",
    description: "Inspect taint",
    execute: async (_a, ctx) => {
      seenTaint.push(Boolean(ctx.tainted));
      return "probed";
    },
  });
  const worker = defineAgent({
    id: "reader",
    tools: [extFetch, probe],
    model: {
      async complete(req) {
        const followUp = req.state_turn.includes("Followup");
        const toolsSoFar = req.turns.filter((m) => m.role === "tool").length;
        if (!followUp && toolsSoFar === 0) {
          return { content: "", tool_calls: [{ id: "x1", name: "ext_fetch", arguments: {} }] };
        }
        if (followUp && req.turns.filter((m) => m.role === "tool" && m.call_id === "p1").length === 0) {
          return { content: "", tool_calls: [{ id: "p1", name: "probe", arguments: {} }] };
        }
        return { content: followUp ? "FOLLOWED_UP" : "READ_DONE", tool_calls: [] };
      },
    },
  });

  // The parent never reads the first result through a tool, so nothing marks the coordinator.
  const coord = new SubagentCoordinator({ agents: [worker], parentRunId: "p-send", parentAgentId: "lead" });
  const first = await coord.spawn({ agentId: "reader", prompt: "Read it", parentCallId: "c1", runInBackground: true });
  const second = await coord.sendToChild({ childRunId: first.child_run_id, message: "Followup: go on", parentCallId: "c2" });

  assert.equal(second.status, "completed", JSON.stringify(second));
  assert.equal(coord.getChild(first.child_run_id).tainted, true);
  assert.equal(coord.getChild(second.child_run_id).tainted, true);
  assert.deepEqual(seenTaint, [true]);
  assert.equal(coord.childrenTainted([second.child_run_id]), true);
});

test("INV-12: a resumed child run is completed in the store, accounted, and keeps its history", async () => {
  const store = SqliteAgentStore.openInMemory();
  const deploy = tool({
    name: "deploy_prod",
    description: "Irreversible deploy",
    sideEffect: "write_irreversible",
    execute: async () => "deployed",
  });
  const deployer = defineAgent({
    id: "deployer",
    tools: [deploy],
    governance: { rules: [{ tool_pattern: "deploy_prod", action: "auto_or_defer" }] },
    riskClassifier: async () => ({ decision: "defer", reason: "signoff", riskHint: "prod" }),
    model: {
      async complete(req) {
        if (req.state_turn.includes("Followup")) {
          return { content: "FOLLOW_OK", tool_calls: [], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } };
        }
        if (!req.turns.some((m) => m.role === "tool")) {
          return {
            content: "",
            tool_calls: [{ id: "d1", name: "deploy_prod", arguments: {} }],
            usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
          };
        }
        return { content: "DEPLOY_DONE", tool_calls: [], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
      },
    },
  });

  const coord = new SubagentCoordinator({
    agents: [deployer],
    parentRunId: "p-resume",
    parentAgentId: "lead",
    store,
    delegation: { maxConcurrent: 1 },
  });
  const suspended = await coord.spawn({ agentId: "deployer", prompt: "Ship it", parentCallId: "c1" });
  assert.equal(suspended.status, "suspended", JSON.stringify(suspended));
  const read = async () => (await coord.waitChildren([suspended.child_run_id])).results[suspended.child_run_id];
  assert.deepEqual(await read(), suspended);
  let group = await store.getRunGroup("default", coord.groupId);
  assert.equal(Number(group.runs_active), 1);

  const resumed = await coord.resumeChildApproval(suspended.child_run_id, suspended.suspension_id, { approved: true, responder: "alice" });
  assert.equal(resumed.status, "completed", JSON.stringify(resumed));
  assert.equal(resumed.output, "DEPLOY_DONE");
  assert.deepEqual(await read(), resumed);

  group = await store.getRunGroup("default", coord.groupId);
  assert.equal(Number(group.runs_active), 0, "the resumed run frees its group slot");
  assert.equal(Number(group.tokens_used), 50, "the original and resumed turns are counted once");

  // The resumed run keeps its conversation, so a follow-up continues it (and the slot is free again).
  const rec = coord.getChild(suspended.child_run_id);
  assert.ok(rec.history.some((m) => m.role === "user" && m.content === "Ship it"), JSON.stringify(rec.history));
  const follow = await coord.sendToChild({ childRunId: suspended.child_run_id, message: "Followup", parentCallId: "c2" });
  assert.equal(follow.status, "completed", JSON.stringify(follow));
  group = await store.getRunGroup("default", coord.groupId);
  assert.equal(Number(group.runs_active), 0);
});

test("INV-12: a child left suspended when the parent finishes frees its group slot", async () => {
  const store = SqliteAgentStore.openInMemory();
  const deployer = defineAgent({
    id: "deployer",
    tools: [tool({ name: "deploy_prod", description: "Deploy", sideEffect: "write_irreversible", execute: async () => "ok" })],
    governance: { rules: [{ tool_pattern: "deploy_prod", action: "auto_or_defer" }] },
    riskClassifier: async () => ({ decision: "defer", reason: "signoff", riskHint: "prod" }),
    model: new ReplayProvider([billedTurn(30, "deploy_prod")]),
  });
  const parent = defineAgent({
    id: "lead-left",
    subagents: [deployer],
    delegation: { estimateCostUsd: (usage) => usage.total_tokens / 100 },
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "s1", name: "spawn_agent", arguments: { agent_id: "deployer", prompt: "Ship" } }] },
      { content: "PARENT_DONE", tool_calls: [] },
    ]),
  });

  const out = await runAgent(parent, "Go", { store, runId: "run-left" });
  assert.equal(out.status, "completed");
  const group = await store.getRunGroup("default", "grp:run-left");
  assert.equal(Number(group.runs_active), 0);
  assert.equal(group.tokens_used, 30);
  assert.equal(group.cost_used_usd, 0.3);
});

async function checkWorkerSuspension(failSettlement) {
  const store = SqliteAgentStore.openInMemory();
  const runtime = createRuntime({ store });
  const write = tool({ name: "write", description: "write", sideEffect: "write_irreversible", execute: async () => assert.fail() });
  const child = defineAgent({
    id: "worker", tools: [write], governance: { default_action: "defer" },
    model: new ReplayProvider([billedTurn(3, "write")]),
  });
  let parked;
  const parent = runtime.mount(defineAgent({
    id: "lead", tools: [write], subagents: [child],
    governance: { rules: [{ tool_pattern: "write", action: "defer" }] },
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "spawn", name: "spawn_agent", arguments: { agent_id: "worker", prompt: "work" } }] },
      req => {
        parked = JSON.parse(req.turns.find(m => m.role === "tool" && m.call_id === "spawn").content);
        return billedTurn(2, "write");
      },
    ]),
  }));
  await parent.inbox.push({ source: "user", payload: { goal: "delegate then write" } });
  if (failSettlement) {
    const commit = store.commitSuspension.bind(store);
    const committed = [];
    let attempts = 0;
    store.commitSuspension = async cmd => { await commit(cmd); committed.push(cmd.agent_id); };
    store.completeRun = async () => { attempts++; throw new Error("offline"); };
    await assert.rejects(parent.tickOnce(), /child_settlement_failed.*offline/);
    assert.deepEqual(committed, ["worker"]);
    assert.equal(attempts, 2);
    return;
  }
  const { outcome } = await parent.tickOnce();
  assert.equal(parked.status, "suspended");
  assert.equal(outcome.status, "suspended");
  assert.ok(await store.loadSuspension("default", outcome.suspensionId));
  assert.equal(await store.loadSuspension("default", parked.suspension_id), null);
  const g = await store.getRunGroup("default", "grp:" + outcome.runId);
  assert.deepEqual([g.runs_active, g.tokens_used], [0, 3]);
}

test("A worker parent suspension drains its parked child before releasing the lease", () => checkWorkerSuspension(false));
test("A failed drain prevents the worker parent suspension from committing", () => checkWorkerSuspension(true));

function billedTurn(tokens, name) {
  return {
    content: name ? "" : "done",
    tool_calls: name ? [{ id: "tool1", name, arguments: {} }] : [],
    usage: { input_tokens: tokens - 1, output_tokens: 1 },
  };
}

function testCoordinator(turns, { store, delegation, spec, ...opts } = {}) {
  const model = new ReplayProvider(turns);
  const agent = defineAgent({ id: "child", model, ...spec });
  const coord = new SubagentCoordinator({
    agents: [agent], parentRunId: "parent", parentAgentId: "lead", store, delegation, ...opts,
  });
  const spawn = (call = "a") => coord.spawn({ agentId: "child", prompt: "work", parentCallId: call });
  const group = () => store.getRunGroup("default", coord.groupId);
  return { coord, spawn, model, group };
}

test("INV-11: a new coordinator inherits group taint before building memory and tools", async () => {
  const store = SqliteAgentStore.openInMemory();
  const seed = testCoordinator([billedTurn(1)], { store, tainted: true });
  assert.equal((await seed.spawn()).status, "completed");
  const seen = [];
  const { coord, model, spawn } = testCoordinator([billedTurn(2, "probe"), billedTurn(2)], {
    store,
    spec: {
      subagentPolicy: { memoryPolicy: "own_namespace", allowMemoryWrites: true },
      tools: [tool({
        name: "probe", description: "inspect trust",
        execute: async (_, ctx) => { seen.push(ctx.tainted); return "ok"; },
      })],
    },
  });
  const result = await spawn();
  assert.equal(result.status, "completed");
  assert.deepEqual(seen, [true]);
  assert.equal(coord.childrenTainted([result.child_run_id]), true);
  assert.ok(!model.recordedRequests[0].tools.some((t) => t.name === "propose_memory"));
});

test("INV-12: follow-ups obey the same background and run limits as spawn", async () => {
  for (const store of [undefined, SqliteAgentStore.openInMemory()]) {
    const { coord, spawn, model } = testCoordinator([billedTurn(1), billedTurn(1)], {
      store, delegation: { maxTotalRuns: 2, allowBackground: false },
    });
    const first = await spawn();
    const args = { childRunId: first.child_run_id, message: "again", parentCallId: "b" };
    assert.match((await coord.sendToChild({ ...args, runInBackground: true })).error, /background/);
    assert.equal((await coord.sendToChild(args)).status, "completed");
    assert.match((await coord.sendToChild(args)).error, /max_total_runs/);
    assert.match((await spawn("c")).error, /max_total_runs/);
    assert.equal(model.recordedRequests.length, 2);
  }
});

test("INV-12: retry only the same settlement, even after a lost commit acknowledgement", async () => {
  for (const afterCommit of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    const complete = store.completeRun.bind(store);
    const attempts = [];
    store.completeRun = async (cmd) => {
      attempts.push(structuredClone(cmd));
      if (afterCommit || attempts.length > 1) await complete(cmd);
      if (attempts.length === 1) throw new Error("connection lost");
    };
    const { spawn, model, group } = testCoordinator([billedTurn(10), billedTurn(1)], {
      store, delegation: { maxConcurrent: 1, maxTotalTokens: 11, estimateCostUsd: (u) => u.total_tokens / 100 },
    });
    assert.equal((await spawn()).status, "completed");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(model.recordedRequests.length, 1);
    assert.equal((await group()).cost_used_usd, 0.1);
    assert.equal((await spawn("b")).status, "completed");
    const ledger = await group();
    assert.equal(ledger.tokens_used, 11);
    assert.equal(ledger.runs_active, 0);
  }
});

test("INV-12: persistent store failure cannot publish a successful child result", async () => {
  const store = SqliteAgentStore.openInMemory();
  const { coord, spawn, model } = testCoordinator([billedTurn(10)], { store });
  const attempts = [];
  store.completeRun = async (cmd) => { attempts.push(cmd); throw new Error("offline"); };
  const result = await spawn();
  assert.equal(result.status, "failed");
  assert.match(result.error, /^child_settlement_failed: .*offline/);
  assert.ok(result.error.includes(result.child_run_id));
  assert.equal(coord.getChild(result.child_run_id).status, "failed");
  assert.equal(result.output, undefined);
  assert.deepEqual(attempts.map((c) => c.tokens_used), [10, 10]);
  assert.equal(model.recordedRequests.length, 1);
});

test("INV-12: failed approval callbacks and cancelled suspensions settle the last known usage", async () => {
  for (const callbackFails of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    const { coord, spawn, group } = testCoordinator([billedTurn(7, "publish")], {
      store,
      spec: {
        tools: [tool({ name: "publish", description: "publish", execute: async () => "ok" })],
        governance: { rules: [{ tool_pattern: "publish", action: "defer" }] },
      },
      delegation: {
        estimateCostUsd: (u) => u.total_tokens / 100,
        onChildApproval: callbackFails ? () => { throw new Error("approval failed"); } : undefined,
      },
    });
    const result = await spawn();
    if (callbackFails) {
      assert.equal(result.status, "failed");
      assert.match(result.error, /approval failed/);
      assert.equal((await group()).tokens_used, 7);
      assert.equal((await group()).cost_used_usd, 0.07);
      assert.equal((await group()).runs_active, 0);
    } else {
      assert.equal(result.status, "suspended");
      const attempts = [];
      store.completeRun = async (cmd) => { attempts.push(cmd); throw new Error("offline"); };
      await assert.rejects(coord.cancelAll(), /child_settlement_failed.*offline/);
      const waited = (await coord.waitChildren([result.child_run_id])).results[result.child_run_id];
      assert.equal(waited.status, "failed");
      assert.match(waited.error, /child_settlement_failed/);
      assert.deepEqual(attempts.map((c) => [c.tokens_used, c.cost_used_usd]), [[7, 0.07], [7, 0.07]]);
      assert.equal(coord.getChild(result.child_run_id).status, "failed");
    }
  }
});

test("INV-12: broken cost estimation still records tokens and releases the slot", async () => {
  const { spawn, group } = testCoordinator([billedTurn(7)], {
    store: SqliteAgentStore.openInMemory(), delegation: { estimateCostUsd: () => { throw new Error("bad price"); } },
  });
  const result = await spawn();
  assert.equal(result.status, "failed");
  assert.equal(result.error, "child_cost_estimation_failed");
  assert.equal((await group()).tokens_used, 7);
  assert.equal((await group()).runs_active, 0);
});

test("INV-12: an over-budget final answer fails and charges the actual provider usage", async () => {
  const { coord, spawn, group, model } = testCoordinator([billedTurn(30)], {
    store: SqliteAgentStore.openInMemory(), delegation: { maxTotalTokens: 10 },
  });
  const result = await spawn();
  assert.equal(result.status, "failed");
  assert.equal(result.error, "max_total_tokens_exceeded");
  assert.ok(!result.output);
  assert.equal((await group()).tokens_used, 30);
  assert.equal((await group()).runs_active, 0);
  assert.equal((await spawn("b")).error, "max_total_tokens_exceeded");
  const bg = await coord.spawn({ agentId: "child", prompt: "again", parentCallId: "c", runInBackground: true });
  const early = await coord.waitChildren([bg.child_run_id]);
  assert.deepEqual(await coord.waitChildren([bg.child_run_id]), early);
  assert.match(coord.drainNotices()[0].text, /status=failed.*max_total_tokens_exceeded/);
  assert.equal(model.recordedRequests.length, 1);
});

test("INV-12: an existing group's balance permits a final answer but prevents tool execution at the limit", async () => {
  for (const useTool of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    const seed = testCoordinator([billedTurn(4)], { store, delegation: { maxTotalTokens: 10 } });
    assert.equal((await seed.spawn()).status, "completed");
    let calls = 0;
    const { spawn, group } = testCoordinator([billedTurn(6, useTool ? "write" : undefined)], {
      store,
      spec: { tools: [tool({ name: "write", description: "count calls", execute: async () => { calls++; return "ok"; } })] },
    });
    const result = await spawn();
    assert.equal(result.status, useTool ? "failed" : "completed");
    if (useTool) assert.equal(result.error, "max_total_tokens_exceeded");
    assert.equal(calls, 0);
    assert.equal((await group()).tokens_used, 10);
  }
});

test("INV-12: concurrent children recheck their shared token limit during settlement", async () => {
  const { spawn, group } = testCoordinator([billedTurn(6), billedTurn(6)], {
    store: SqliteAgentStore.openInMemory(), delegation: { maxTotalTokens: 10 },
  });
  const results = await Promise.all([spawn("a"), spawn("b")]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["completed", "failed"]);
  assert.equal(results.find((r) => r.status === "failed").error, "max_total_tokens_exceeded");
  assert.equal((await group()).tokens_used, 12);
});

test("INV-12: approval cannot dispatch a tool after a sibling spends the remaining tokens", async () => {
  for (const automatic of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    let calls = 0;
    const approve = async () => {
      // A different coordinator shares the group, simulating work while approval is outstanding.
      const peer = testCoordinator([billedTurn(6)], { store });
      assert.equal((await peer.spawn("sibling")).status, "completed");
      return { approved: true, responder: "alice" };
    };
    const { coord, model, group, spawn } = testCoordinator([billedTurn(4, "publish")], {
      store,
      delegation: { maxTotalTokens: 10, onChildApproval: automatic ? approve : undefined },
      spec: {
        tools: [tool({ name: "publish", description: "publish", execute: async () => { calls++; return "ok"; } })],
        governance: { rules: [{ tool_pattern: "publish", action: "defer" }] },
      },
    });
    let outcome = await spawn();
    if (!automatic) {
      assert.equal(outcome.status, "suspended");
      outcome = await coord.resumeChildApproval(outcome.child_run_id, outcome.suspension_id, await approve());
    }
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error, "max_total_tokens_exceeded");
    assert.equal(calls, 0);
    assert.equal(model.recordedRequests.length, 1);
    const ledger = await group();
    assert.equal(ledger.tokens_used, 10);
    assert.equal(ledger.runs_active, 0);
  }
});

test("INV-12: cancelling a child waiting on an approval callback releases its slot", { timeout: 5000 }, async () => {
  let requested;
  const started = new Promise((resolve) => { requested = resolve; });
  const { coord, spawn, group } = testCoordinator([billedTurn(7, "publish")], {
    store: SqliteAgentStore.openInMemory(),
    spec: {
      tools: [tool({ name: "publish", description: "publish", execute: async () => "ok" })],
      governance: { rules: [{ tool_pattern: "publish", action: "defer" }] },
    },
    delegation: { onChildApproval: () => { requested(); return new Promise(() => {}); } },
  });
  const child = spawn();
  await started;
  await coord.cancelAll("parent_finished");
  assert.equal((await child).status, "cancelled");
  const ledger = await group();
  assert.equal(ledger.tokens_used, 7);
  assert.equal(ledger.runs_active, 0);
});

function approvalChild(store, delegation) {
  const writes = [];
  const spec = {
    tools: ["first", "second"].map(name => tool({
      name, description: name, sideEffect: "write_irreversible",
      execute: async () => { writes.push(name); return "ok"; },
    })),
    governance: { default_action: "defer" },
  };
  const turns = ["first", "second"].map((name, i) => ({
    ...billedTurn(3, name), tool_calls: [{ name, id: "op" + i, arguments: {} }],
  }));
  return { ...testCoordinator([...turns, billedTurn(2)], { store, spec, delegation }), writes };
}

test("Approval is single-use and round-bound, with validation before the local transition", async () => {
  for (const store of [undefined, SqliteAgentStore.openInMemory()]) {
    const { coord, spawn, writes } = approvalChild(store);
    const a = await spawn();
    const id = a.child_run_id;
    const approve = { approved: true, responder: "tester" };
    for (const invalid of [
      { perCall: { typo: true } }, { perCall: { op0: null } }, { perCall: { op0: { approved: "false" } } },
      { approved: "false" }, { responder: " " }, { abortTurnOnDeny: 1 },
    ]) {
      await assert.rejects(coord.resumeChildApproval(id, a.suspension_id, { ...approve, ...invalid }));
      assert.equal(coord.getChild(id).status, "suspended");
      assert.deepEqual(writes, []);
    }
    a.requests[0].call_id = "op1";
    assert.equal((await coord.waitChildren([id])).results[id].requests[0].call_id, "op0");
    const resumed = coord.resumeChildApproval(id, a.suspension_id, approve);
    await assert.rejects(coord.resumeChildApproval(id, a.suspension_id, approve));
    const b = await resumed;
    assert.equal(b.status, "suspended");
    assert.notEqual(a.suspension_id, b.suspension_id);
    await assert.rejects(coord.resumeChildApproval(id, a.suspension_id, approve), /stale_child_approval/);
    assert.deepEqual(writes, ["first"]);
    assert.equal((await coord.resumeChildApproval(id, b.suspension_id, approve)).status, "completed");
    assert.deepEqual(writes, ["first", "second"]);
  }
});

test("Losing the Store claim fences both approval and cancellation of a parked child", async () => {
  for (const cancel of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    const { coord, spawn, group, writes } = approvalChild(store);
    const { child_run_id: id, suspension_id, requests } = await spawn();
    const command = { tenant_id: "default", group_id: coord.groupId, run_id: id, now_ms: Date.now() };
    assert.equal((await store.childRunAuthority({ ...command, claim: { suspension_id, requests } })).status, "running");
    if (cancel) coord.cancelChild(id);
    else await coord.resumeChildApproval(id, suspension_id, { approved: true, responder: "owner" });
    const result = (await coord.waitChildren([id])).results[id];
    assert.equal(result.status, "failed");
    assert.equal(result.error, "stale_child_approval");
    assert.deepEqual(writes, []);
    assert.equal((await group()).runs_active, 1);
    assert.equal((await store.childRunAuthority(command)).status, "running");
  }
});

test("Revocation after approval and on either side of the intent prevents dispatch", async () => {
  for (const point of ["after_claim", "before_intent", "after_intent"]) {
    const store = SqliteAgentStore.openInMemory();
    const { coord, spawn, group, writes } = approvalChild(store);
    const { child_run_id: id, suspension_id } = await spawn();
    const cancel = () => store.cancelRunGroup("default", coord.groupId, "revoked", Date.now());
    const authority = store.childRunAuthority.bind(store);
    const begin = store.beginToolEffect.bind(store);
    let intents = 0;
    store.childRunAuthority = async cmd => {
      const auth = await authority(cmd);
      if (cmd.claim && point === "after_claim") await cancel();
      return auth;
    };
    store.beginToolEffect = async cmd => {
      intents++;
      if (point === "before_intent") await cancel();
      const intent = await begin(cmd);
      if (point === "after_intent") await cancel();
      return intent;
    };
    const outcome = await coord.resumeChildApproval(id, suspension_id, { approved: true, responder: "tester" });
    assert.equal(outcome.status, "cancelled");
    assert.equal(intents, point === "after_claim" ? 0 : 1);
    assert.deepEqual(writes, []);
    const g = await group();
    assert.deepEqual([g.runs_active, g.tokens_used], [0, 3]);
  }
});

test("Approval deadlines stop a stalled callback and release the slot exactly once", { timeout: 3000 }, async () => {
  for (const approvalTimeoutMs of [0, 10]) {
    let handlers = 0;
    const { spawn, group, writes } = approvalChild(SqliteAgentStore.openInMemory(), {
      approvalTimeoutMs,
      onChildApproval: () => { handlers++; return new Promise(() => {}); },
    });
    const result = await spawn();
    assert.equal(result.error, "child_approval_timeout");
    assert.equal(handlers, approvalTimeoutMs === 0 ? 0 : 1);
    assert.deepEqual(writes, []);
    const g = await group();
    assert.deepEqual([g.runs_active, g.tokens_used], [0, 3]);
  }
});

const memoryTurn = {
  content: "", tool_calls: [{
    id: "m", name: "propose_memory",
    arguments: { slot: "preferences", name: "style", summary: "summary", content: "approved" },
  }],
};

test("Shared memory context never advertises a local read handle for a different record", async () => {
  const store = SqliteAgentStore.openInMemory();
  const key = { tenant_id: "default", slot: "preferences", name: "style", updated_by: "human", now_ms: 1 };
  await store.upsertMemory({ ...key, agent_id: "lead", pinned: true, summary: "local", body_markdown: "LOCAL_BODY" });
  await store.upsertMemory({ ...key, agent_id: "team", pinned: false, summary: "TEAM_SUMMARY", body_markdown: "TEAM_SECRET" });
  const model = new ReplayProvider([{
    content: "", tool_calls: [{ id: "read", name: "memory_read", arguments: { record_id: "preferences-style" } }],
  }, billedTurn(1)]);
  const handle = createRuntime({ store, sharedMemoryAgentId: "team" }).mount(defineAgent({ id: "lead", model }));
  await handle.inbox.push({ source: "user", payload: { goal: "read" } });
  await handle.tickOnce();
  const [first, second] = model.recordedRequests;
  assert.equal(first.system_knowledge.match(/id=preferences-style/g)?.length, 1);
  assert.match(first.system_knowledge, /\[SHARED_MEMORY name=style kind=preferences view=summary\]\nTEAM_SUMMARY/);
  assert.match(second.turns.find(t => t.role === "tool").content, /LOCAL_BODY/);
  assert.doesNotMatch(JSON.stringify(model.recordedRequests), /TEAM_SECRET/);
});

test("Default worker memory writes carry the active lease", async () => {
  const store = SqliteAgentStore.openInMemory();
  const upsert = store.upsertMemory.bind(store);
  let lease;
  store.upsertMemory = async cmd => {
    lease = cmd.lease;
    return upsert(cmd);
  };
  const handle = createRuntime({ store }).mount(defineAgent({
    id: "lead", model: new ReplayProvider([memoryTurn, billedTurn(1)]),
  }));
  await handle.inbox.push({ source: "user", payload: { goal: "save" } });
  assert.equal((await handle.tickOnce()).outcome.status, "completed");
  assert.equal(lease?.agent_id, "lead");
  assert.equal((await store.listMemoryDocuments("default", "lead")).length, 1);
});

test("Delegated memory writes are fenced at commit after an async decision", async () => {
  for (const action of ["allow", "expire", "cancel"]) {
    const store = SqliteAgentStore.openInMemory();
    const parent = { tenant_id: "default", agent_id: "lead" };
    await store.pushInbox({ ...parent, source: "user", kind: "event", payload_json: {}, available_at_ms: 1, now_ms: 1 });
    const batch = await store.claimNextWakeup({ ...parent, worker_id: "w", lease_ms: 10, now_ms: 1 });
    let now = 2, callbacks = 0;
    const { coord, spawn } = testCoordinator([memoryTurn, billedTurn(1)], {
      store, parentLease: batch.lease, now: () => now, delegation: { durableChildRuns: true },
      spec: {
        subagentPolicy: { memoryPolicy: "own_namespace", allowMemoryWrites: true },
        async onMemoryProposal() {
          callbacks++;
          if (action === "expire") now = batch.lease.expires_at_ms;
          if (action === "cancel") await store.cancelRunGroup("default", coord.groupId, "stop", now);
          return { accepted: true, persist: true, recordId: "external" };
        },
      },
    });
    await spawn();
    assert.equal(callbacks, 1);
    const docs = await store.listMemoryDocuments("default", "child");
    assert.deepEqual(docs.map(d => d.body_markdown), action === "allow" ? ["approved"] : [], action);
  }
});

test("A parent lease expiring between heartbeats blocks the original child approval", async () => {
  const store = SqliteAgentStore.openInMemory();
  const parent = { tenant_id: "default", agent_id: "lead" };
  await store.pushInbox({ ...parent, source: "user", kind: "event", payload_json: {}, available_at_ms: 1, now_ms: 1 });
  const batch = await store.claimNextWakeup({ ...parent, worker_id: "w", lease_ms: 10, now_ms: 1 });
  let now = 2;
  let writes = 0;
  const { coord, spawn, group } = testCoordinator([billedTurn(3, "write"), billedTurn(2)], {
    store, parentLease: batch.lease, now: () => now,
    spec: {
      tools: [tool({ name: "write", description: "write", sideEffect: "write_irreversible", execute: async () => { writes++; return "ok"; } })],
      governance: { default_action: "defer" },
    },
  });
  const { child_run_id, suspension_id } = await spawn();
  now = batch.lease.expires_at_ms;
  const result = await coord.resumeChildApproval(child_run_id, suspension_id, { approved: true, responder: "tester" });
  assert.equal(result.status, "failed");
  assert.match(result.error, /child_authority_lost.*lease expired/);
  assert.equal(writes, 0);
  assert.ok(await store.loadSuspension("default", suspension_id));
  assert.equal((await group()).runs_active, 1);
});

test("Lease loss stops an approval waiter without claiming or settling another owner's run", { timeout: 3000 }, async () => {
  const lease = new AbortController();
  const store = SqliteAgentStore.openInMemory();
  const { spawn, group } = testCoordinator([billedTurn(3, "write")], {
    store, leaseSignal: lease.signal,
    delegation: { onChildApproval: () => { lease.abort(new Error("lease_lost")); return new Promise(() => {}); } },
    spec: {
      tools: [tool({ name: "write", description: "write", execute: async () => assert.fail() })],
      governance: { default_action: "defer" },
    },
  });
  const outcome = await spawn();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "lease_lost");
  assert.equal((await group()).runs_active, 1);
  assert.equal((await store.childRunAuthority({
    tenant_id: "default", group_id: "grp:parent", run_id: outcome.child_run_id, now_ms: Date.now(),
  })).status, "suspended");
});

test("Cancelling a queued child does not await its sibling or use a Store slot", { timeout: 3000 }, async () => {
  const store = SqliteAgentStore.openInMemory();
  let start, finish;
  const entered = new Promise(resolve => { start = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  const { coord, group } = testCoordinator([], {
    store, delegation: { maxConcurrent: 1 },
    spec: { model: { complete: () => { start(); return blocked; } } },
  });
  const background = parentCallId => coord.spawn({ agentId: "child", prompt: "work", parentCallId, runInBackground: true });
  const a = await background("a");
  await entered;
  const { child_run_id: id } = await background("b");
  assert.equal((await coord.waitChildren([id], 0)).results[id].status, "running");
  assert.equal(coord.cancelChild(id).status, "cancelling");
  assert.equal((await coord.waitChildren([id])).results[id].status, "cancelled");
  assert.equal((await group()).runs_started, 1);
  finish(billedTurn(1));
  assert.equal((await coord.waitChildren([a.child_run_id])).results[a.child_run_id].status, "completed");
});

test("Cancelled Store groups fence manual and automatic approval, retaining prior usage once", async () => {
  for (const automatic of [false, true]) {
    const store = SqliteAgentStore.openInMemory();
    const cancel = async () => {
      await store.cancelRunGroup("default", coord.groupId, "revoked", Date.now());
      return { approved: true, responder: "tester" };
    };
    const { coord, spawn, group, writes } = approvalChild(store, {
      onChildApproval: automatic ? cancel : undefined, estimateCostUsd: () => 0.25,
    });
    const a = await spawn();
    const result = automatic ? a : await coord.resumeChildApproval(a.child_run_id, a.suspension_id, await cancel());
    assert.equal(result.status, "cancelled");
    assert.deepEqual(writes, []);
    await coord.cancelAll();
    const g = await group();
    assert.deepEqual([g.status, g.runs_active, g.tokens_used, g.cost_used_usd], ["cancelled", 0, 3, 0.25]);
  }
});

test("A single suspended child can be cancelled once without reversing its outcome", async () => {
  const { coord, spawn, writes, group } = approvalChild(SqliteAgentStore.openInMemory());
  const a = await spawn();
  const id = a.child_run_id;
  assert.equal(coord.cancelChild(id).cancelled, true);
  assert.equal(coord.cancelChild(id).cancelled, false);
  await assert.rejects(coord.resumeChildApproval(id, a.suspension_id, { approved: true, responder: "tester" }));
  assert.equal((await coord.waitChildren([id])).results[id].status, "cancelled");
  assert.equal((await group()).tokens_used, 3);
  assert.deepEqual(writes, []);
});

test("A cancelled tool remains pending through the drain deadline and commits once it unwinds", { timeout: 10000 }, async () => {
  const store = SqliteAgentStore.openInMemory();
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const { coord, group } = testCoordinator([billedTurn(4, "check")], {
    store,
    spec: { tools: [tool({
      name: "check", description: "check",
      execute: async () => { enter(); await gate; return "done"; },
    })] },
  });
  const { child_run_id: id } = await coord.spawn({ agentId: "child", prompt: "work", parentCallId: "a", runInBackground: true });
  await entered;
  assert.equal(coord.cancelChild(id).cancelled, true);
  await assert.rejects(coord.cancelAll(), { message: "child_drain_timeout: " + id });
  assert.equal((await coord.waitChildren([id], 0)).results[id].status, "cancelling");
  assert.equal((await group()).runs_active, 1);
  release();
  await coord.cancelAll();
  assert.equal((await coord.waitChildren([id])).results[id].status, "cancelled");
  const g = await group();
  assert.deepEqual([g.runs_active, g.tokens_used], [0, 4]);
});

test("If group cancellation beats settlement, output is suppressed and late usage counted once", async () => {
  const store = SqliteAgentStore.openInMemory();
  const complete = store.completeRun.bind(store);
  const { coord, group, spawn } = testCoordinator([billedTurn(4)], { store });
  store.completeRun = async cmd => {
    await store.cancelRunGroup("default", coord.groupId, "stop", Date.now());
    await complete(cmd);
    await complete(cmd);
  };
  const result = await spawn();
  assert.equal(result.status, "cancelled");
  assert.equal(result.error, "group_cancelled");
  assert.equal(result.output, undefined);
  const g = await group();
  assert.deepEqual([g.runs_active, g.tokens_used], [0, 4]);
});

test("An in-progress settlement wins over cancellation and drain waits for the committed outcome", { timeout: 3000 }, async () => {
  const store = SqliteAgentStore.openInMemory();
  const complete = store.completeRun.bind(store);
  let release, start;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { start = resolve; });
  let committed = 0;
  store.completeRun = async cmd => { start(); await gate; await complete(cmd); committed++; };
  const { coord, group } = testCoordinator([billedTurn(4)], { store });
  const { child_run_id: id } = await coord.spawn({ agentId: "child", prompt: "work", parentCallId: "a", runInBackground: true });
  await entered;
  const drain = coord.cancelAll();
  assert.equal(coord.cancelChild(id).cancelled, false);
  const poll = await coord.waitChildren([id], 0);
  assert.equal(poll.results[id].status, "settling");
  release();
  await drain;
  assert.equal(committed, 1);
  assert.equal((await group()).runs_active, 0);
  assert.equal((await coord.waitChildren([id])).results[id].status, "completed");
});

test("A timed-out wait stays a snapshot when the child subsequently finishes", async () => {
  let finish;
  const reply = new Promise((resolve) => { finish = resolve; });
  const { coord } = testCoordinator([], { spec: { model: { complete: () => reply } } });
  const { child_run_id: id } = await coord.spawn({
    agentId: "child", prompt: "work", parentCallId: "a", runInBackground: true,
  });
  const pending = await coord.waitChildren([id], 1);
  finish(billedTurn(2));
  const done = await coord.waitChildren([id]);
  assert.equal(done.results[id].usage.total_tokens, 2);
  assert.deepEqual(await coord.waitChildren([id]), done);
  assert.equal(pending.results[id].status, "running");
});

test("Delegated terminal reason uses the kernel wire name", async () => {
  const { spawn } = testCoordinator([billedTurn(2, "probe")], {
    spec: {
      maxTurns: 1,
      tools: [tool({ name: "probe", description: "Probe", execute: async () => "ok" })],
    },
  });
  const result = await spawn();
  assert.equal(result.status, "failed");
  assert.equal(result.error, "max_turns");
});

test("SubagentCoordinator matches the shared SDK scenarios", async () => {
  const path = new URL("../../../fixtures/subagent_scenarios.json", import.meta.url);
  const fixture = JSON.parse(readFileSync(path, "utf8"));
  for (const sc of fixture.scenarios) {
    const { coord, model, group } = testCoordinator(fixture.replies, {
      store: SqliteAgentStore.openInMemory(),
      tainted: sc.tainted,
      spec: { subagentPolicy: { allowMemoryWrites: sc.allow_memory_writes } },
      delegation: {
        maxTotalRuns: sc.limits.max_total_runs,
        maxTotalTokens: sc.limits.max_total_tokens,
        maxTotalCostUsd: sc.limits.max_total_cost_usd,
        allowBackground: false,
        estimateCostUsd: (u) => u.total_tokens / 8,
      },
    });
    coord.recordParentRequest(fixture.parent_request);
    const first = await coord.spawn({
      agentId: "child", prompt: "start", parentCallId: "a", contextMode: sc.context_mode, artifactRefs: ["blob:detail"],
    });
    assert.equal(first.usage.total_tokens, 4);
    const follow = { childRunId: first.child_run_id, message: "more" };
    const results = [
      first,
      await coord.sendToChild({ ...follow, parentCallId: "b", runInBackground: true }),
      await coord.sendToChild({ ...follow, parentCallId: "c" }),
      await coord.spawn({ agentId: "child", prompt: "last", parentCallId: "d" }),
    ];
    const { runs_started, runs_active, tokens_used, cost_used_usd } = await group();
    assert.deepEqual({
      steps: results.map((r) => [r.status, r.error ?? r.output]),
      requests: model.recordedRequests.map((r) => ({
        summary: r.system_knowledge.includes("PARENT_SUMMARY"),
        artifact: r.system_knowledge.includes("blob:detail"),
        history: r.turns.map((m) => m.content),
        writes: r.tools.some((t) => t.name === "propose_memory"),
      })),
      group: { runs_started, runs_active, tokens_used, cost_used_usd },
    }, sc.expected, sc.name);
  }
});

const spawnTurn = () => ({
  ...billedTurn(3), content: "",
  tool_calls: [{ id: "s", name: "spawn_agent", arguments: { agent_id: "child", prompt: "work" } }],
});
const childResultIn = request => JSON.parse(request.turns.find(m => m.role === "tool" && m.call_id === "s").content);

async function delegationWorkers(store, execute, onChildApproval, defer = Boolean(onChildApproval), maxTotalTokens = 5) {
  let now = 1_000_000;
  await store.pushInbox({
    tenant_id: "default", agent_id: "lead", source: "user", kind: "event",
    payload_json: { goal: "publish" }, available_at_ms: now, now_ms: now,
  });
  const publish = tool({ name: "publish", description: "Publish", sideEffect: "write_irreversible", execute });
  return (workerId, provider, model) => {
    now += 300_000;
    return new AlwaysOnWorker({
      agentId: "lead", workerId, provider, store, leaseMs: 30_000, now: () => now,
      subagents: [defineAgent({
        id: "child", model, tools: [publish],
        governance: { default_action: defer ? "defer" : "allow" },
      })],
      delegation: { maxTotalRuns: 1, maxTotalTokens, onChildApproval },
    }).tickOnce();
  };
}

test("Retry after child completion replays the result even at the run and token limits", async () => {
  const store = SqliteAgentStore.openInMemory();
  let writes = 0;
  const tick = await delegationWorkers(store, async () => { writes++; return "receipt"; });
  const child = new ReplayProvider([billedTurn(3, "publish"), billedTurn(2)]);
  const first = new ReplayProvider([spawnTurn(), () => { throw new Error("interrupted parent"); }]);
  await assert.rejects(tick("first", first, child), /interrupted parent/);
  const original = childResultIn(first.recordedRequests[1]);
  assert.equal(original.output, "done");
  const cold = new ReplayProvider([billedTurn(2)]);
  const { outcome } = await tick("second", cold, child);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(childResultIn(cold.recordedRequests[0]), original);
  assert.equal(writes, 1);
  assert.equal(child.recordedRequests.length, 2);
  const group = await store.getRunGroup("default", "grp:" + outcome.runId);
  assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 5]);
});

for (const boundary of ["approval claim", "write intent", "write receipt"]) {
  test("Worker takeover after " + boundary + " fences a delayed owner", { timeout: 15000 }, async () => {
    const store = SqliteAgentStore.openInMemory();
    let notify, release;
    const entered = new Promise(resolve => { notify = resolve; });
    const paused = new Promise(resolve => { release = resolve; });
    const pause = async () => { notify(); await paused; };
    let writes = 0, approvals = 0;
    const tick = await delegationWorkers(store, async () => {
      writes++;
      if (boundary === "write intent") await pause();
      return "receipt";
    }, async () => {
      approvals++;
      return { approved: true, responder: "operator" };
    }, true, boundary === "write receipt" ? 4096 : 5);
    if (boundary === "approval claim") {
      const authority = store.childRunAuthority.bind(store);
      store.childRunAuthority = async cmd => {
        const auth = await authority(cmd);
        if (cmd.claim && auth.status === "running") await pause();
        return auth;
      };
    }
    const first = new ReplayProvider([billedTurn(3, "publish"), async () => {
      await pause();
      return { ...billedTurn(2), content: "stale answer" };
    }]);
    const oldParent = new ReplayProvider([spawnTurn(), billedTurn(2)]);
    const old = tick("first", oldParent, first);
    const parent = new ReplayProvider([billedTurn(2)]);
    const child = new ReplayProvider([billedTurn(2)]);
    let outcome;
    try {
      await Promise.race([entered, old.then(() => assert.fail("old worker did not pause"))]);
      ({ outcome } = await tick("second", parent, child));
    } finally {
      release();
      await assert.rejects(old);
    }
    assert.equal(oldParent.recordedRequests.length, 1, "lease loss stops the old parent before another model call");
    assert.equal(outcome.status, "completed");
    const result = childResultIn(parent.recordedRequests[0]);
    assert.equal(result.output, "done");
    assert.deepEqual([writes, approvals, child.recordedRequests.length], [1, 1, 1]);
    const receipt = child.recordedRequests[0].turns.find(m => m.role === "tool").content;
    assert.match(receipt, boundary === "write intent" ? /EFFECT_OUTCOME_UNKNOWN/ : /receipt/);
    if (boundary === "write receipt") assert.deepEqual(child.recordedRequests[0], first.recordedRequests[1]);
    const group_id = "grp:" + outcome.runId;
    const rows = await store.listChildRuns({ tenant_id: "default", group_id, parent_run_id: outcome.runId });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].output_json.output, "done");
    assert.equal(rows[0].resume, null);
    assert.equal(await store.loadRunCheckpoint("default", result.child_run_id), null);
    const group = await store.getRunGroup("default", group_id);
    const retry = boundary === "write receipt" ? first.recordedRequests[1].estimated_tokens : 0;
    assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 5 + retry]);
  });
}

test("Durable calls preserve fork history, taint and distinct follow-up identities", async () => {
  const store = SqliteAgentStore.openInMemory();
  const delegation = { durableChildRuns: true, maxTotalRuns: 2 };
  const first = testCoordinator([billedTurn(2)], { store, delegation, tainted: true });
  first.coord.recordParentRequest({ turns: [{ role: "user", content: "prefix" }] });
  const spawn = { parentCallId: "s1", agentId: "child", prompt: "inspect", contextMode: "fork_prefix" };
  const [a, b] = await Promise.all([first.coord.spawn(spawn), first.coord.spawn(spawn)]);
  assert.equal(a.output, "done");
  assert.deepEqual(b, a);
  assert.equal(first.model.recordedRequests.length, 1);
  const second = testCoordinator([{ ...billedTurn(2), content: "followed" }], { store, delegation });
  assert.deepEqual(await second.coord.spawn(spawn), a);
  const follow = { childRunId: a.child_run_id, parentCallId: "s2", message: "more" };
  const reply = await second.coord.sendToChild(follow);
  assert.equal(reply.output, "followed");
  assert.notEqual(reply.child_run_id, a.child_run_id);
  assert.deepEqual(second.model.recordedRequests[0].turns.map(m => m.content), ["prefix", "inspect", "done"]);
  const third = testCoordinator([], { store, delegation });
  assert.deepEqual(await third.coord.sendToChild(follow), reply);
  assert.equal(third.coord.getChild(reply.child_run_id).tainted, true);
  assert.equal((await third.coord.sendToChild({ ...follow, message: "changed" })).error, "delegation_conflict");
  assert.equal((await third.coord.spawn({ ...spawn, prompt: "changed" })).error, "delegation_conflict");
  assert.equal(third.model.recordedRequests.length, 0);
});

test("Reopening a parked child checks the contract and transfers the exact approval", async () => {
  const store = SqliteAgentStore.openInMemory();
  const delegation = { durableChildRuns: true, maxTotalRuns: 1 };
  let writes = 0;
  const publish = tool({
    name: "publish", description: "Publish", sideEffect: "write_irreversible",
    execute: async () => { writes++; return "receipt"; },
  });
  const spec = { tools: [publish], governance: { default_action: "defer" } };
  const first = testCoordinator([billedTurn(3, "publish")], { store, delegation, spec });
  const parked = await first.spawn();
  assert.equal(parked.status, "suspended");
  const { child_run_id: id, suspension_id: sid } = parked;
  const changed = testCoordinator([], { store, delegation, spec: { ...spec, governance: { default_action: "allow" } } });
  await assert.rejects(changed.coord.restoreChildren(), /child_contract_changed/);
  const second = testCoordinator([billedTurn(2)], { store, delegation, spec });
  await second.coord.restoreChildren();
  assert.deepEqual((await second.coord.waitChildren([id])).results[id], parked);
  const approve = { approved: true, responder: "reviewer" };
  await assert.rejects(second.coord.resumeChildApproval(id, "wrong-round", approve), /stale_child_approval/);
  assert.equal(writes, 0);
  assert.equal((await second.coord.resumeChildApproval(id, sid, approve)).output, "done");
  assert.equal((await first.coord.resumeChildApproval(id, sid, approve)).status, "failed");
  assert.equal(writes, 1);
  const group = await second.group();
  assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 5]);
});

test("Parent approval restores the coordination tools, original group and prompt", async () => {
  for (const store of [undefined, SqliteAgentStore.openInMemory()]) {
    const model = new ReplayProvider([billedTurn(2)]);
    const call = spawnTurn();
    call.tool_calls[0].arguments.context_mode = "inherit_summary";
    const parent = new ReplayProvider([call, billedTurn(2)]);
    const agent = defineAgent({
      id: "lead", model: parent, subagents: [defineAgent({ id: "child", model })],
      governance: { rules: [{ tool_pattern: "spawn_agent", action: "defer" }] },
    });
    const parked = await runAgent(agent, "original goal", {
      store, lineage: { groupId: "custom", depth: 1, agentId: "lead" },
    });
    assert.equal(parked.status, "suspended");
    assert.equal(model.recordedRequests.length, 0);
    const outcome = await resumeAgent(agent, {
      runId: parked.runId, snapshot: parked.snapshot, suspensionId: parked.suspensionId,
      resolution: approvalResolution(parked.suspensionKind, { approved: true, responder: "operator" }),
    }, { store });
    assert.equal(outcome.status, "completed");
    assert.equal(childResultIn(parent.recordedRequests[1]).output, "done");
    assert.ok(model.recordedRequests[0].system_knowledge.includes("original goal"));
    if (store) assert.equal((await store.getRunGroup("default", "custom")).runs_started, 1);
  }
});

test("A crash before first admission preserves the parent prefix for the entire dispatch batch", async () => {
  const store = SqliteAgentStore.openInMemory();
  const save = store.saveRunCheckpoint.bind(store);
  let interrupted = false;
  store.saveRunCheckpoint = async cmd => {
    await save(cmd);
    if (cmd.agent_id === "lead" && cmd.snapshot.turn_settlement && !interrupted) {
      interrupted = true;
      throw new Error("lost checkpoint ack");
    }
  };
  const child = new ReplayProvider([billedTurn(2), billedTurn(2)]);
  let now = 1_000_000;
  await store.pushInbox({
    tenant_id: "default", agent_id: "lead", source: "user", kind: "event",
    payload_json: { goal: "parent goal" }, available_at_ms: now, now_ms: now,
  });
  const tick = (workerId, provider) => new AlwaysOnWorker({
    agentId: "lead", store, workerId, provider, now: () => now,
    tools: [tool({ name: "lookup", description: "lookup", execute: async () => "original prefix" })],
    subagents: [defineAgent({ id: "child", model: child })],
  }).tickOnce();
  const parent = new ReplayProvider([billedTurn(3, "lookup"), {
    content: "", tool_calls: ["fork_prefix", "inherit_summary"].map(context_mode => ({
      id: context_mode, name: "spawn_agent", arguments: { agent_id: "child", prompt: context_mode, context_mode },
    })),
  }]);
  await assert.rejects(tick("first", parent), /lost checkpoint ack/);
  assert.equal(child.recordedRequests.length, 0);
  now += 300_000;
  assert.equal((await tick("next", new ReplayProvider([billedTurn(2)]))).outcome.status, "completed");
  assert.equal(child.recordedRequests.length, 2);
  const fork = child.recordedRequests.find(req => req.state_turn.includes("fork_prefix"));
  assert.deepEqual(fork.turns, parent.recordedRequests[1].turns);
  const summary = child.recordedRequests.find(req => req.state_turn.includes("inherit_summary"));
  assert.ok(summary.system_knowledge.includes("parent goal"));
});

for (const method of ["acquireGroupSlot", "childRunAuthority", "completeRun"]) {
  test("A lost " + method + " acknowledgement retries the parent without abandoning a child", async () => {
    const store = SqliteAgentStore.openInMemory();
    let writes = 0, decisions = 0;
    const tick = await delegationWorkers(store, async () => { writes++; return "receipt"; }, () => {
      decisions++;
      return { approved: true, responder: "operator" };
    });
    const forward = store[method].bind(store);
    const lost = new Error("response lost");
    store[method] = async cmd => {
      const reply = await forward(cmd);
      if (method !== "childRunAuthority" || cmd.claim) throw lost;
      return reply;
    };
    const child = new ReplayProvider([billedTurn(3, "publish"), billedTurn(2)]);
    const parent = new ReplayProvider([spawnTurn(), billedTurn(2)]);
    await assert.rejects(tick("first", parent, child), /response lost/);
    assert.equal(parent.recordedRequests.length, 1);
    store[method] = forward;
    const next = new ReplayProvider([billedTurn(2)]);
    const { outcome } = await tick("second", next, child);
    assert.equal(outcome.status, "completed");
    assert.equal(childResultIn(next.recordedRequests[0]).output, "done");
    assert.deepEqual([writes, decisions, child.recordedRequests.length], [1, 1, 2]);
    const group = await store.getRunGroup("default", "grp:" + outcome.runId);
    assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 5]);
  });
}

test("An unleased competitor can neither continue nor cancel the original driver", async () => {
  const store = SqliteAgentStore.openInMemory();
  const delegation = { durableChildRuns: true, maxTotalRuns: 1 };
  let start, release;
  const entered = new Promise(resolve => { start = resolve; });
  const done = new Promise(resolve => { release = resolve; });
  const owner = testCoordinator([() => { start(); return done; }], { store, delegation });
  const work = owner.spawn();
  try {
    await entered;
    const other = testCoordinator([], { store, delegation });
    const busy = await other.spawn();
    assert.equal(busy.error, "child_busy");
    const childRunId = busy.child_run_id;
    assert.deepEqual(other.coord.cancelChild(childRunId), busy);
    assert.deepEqual(await other.coord.sendToChild({ childRunId, message: "more", parentCallId: "b" }), busy);
    assert.equal(other.model.recordedRequests.length, 0);
  } finally {
    release(billedTurn(2));
  }
  assert.equal((await work).output, "done");
});

test("Losing a cancellation claim during final drain prevents the parent acknowledgement", async () => {
  const store = SqliteAgentStore.openInMemory();
  let writes = 0;
  const tick = await delegationWorkers(store, () => { writes++; }, undefined, true);
  const forward = store.childRunAuthority.bind(store);
  store.childRunAuthority = async cmd => {
    const result = await forward(cmd);
    if (cmd.claim) {
      assert.deepEqual(cmd.resume, { cancel: "parent_finished" });
      throw new Error("lost cancellation acknowledgement");
    }
    return result;
  };
  const child = new ReplayProvider([billedTurn(3, "publish")]);
  const first = new ReplayProvider([spawnTurn(), billedTurn(2)]);
  await assert.rejects(tick("first", first, child), /child_authority_lost/);
  const parked = childResultIn(first.recordedRequests[1]);
  assert.equal(parked.status, "suspended");
  store.childRunAuthority = forward;
  // The final model decision preceded the cancellation. Drain the same child
  // on retry without asking the provider for a new final answer.
  const second = new ReplayProvider([]);
  const { outcome } = await tick("second", second, child);
  assert.equal(outcome.output, "done");
  assert.equal(second.recordedRequests.length, 0);
  const [result] = await store.listChildRuns({ tenant_id: "default", group_id: "grp:" + outcome.runId, parent_run_id: outcome.runId });
  assert.equal(result.run_id, parked.child_run_id);
  assert.equal(result.status, "cancelled");
  assert.equal(writes, 0);
  const group = await store.getRunGroup("default", "grp:" + outcome.runId);
  assert.deepEqual([group.runs_started, group.runs_active, group.tokens_used], [1, 0, 3]);
});
