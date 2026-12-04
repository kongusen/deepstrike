import assert from "node:assert/strict";
import test from "node:test";
import {
  createOtelEventSink,
  createRuntime,
  defineAgent,
  durableFlow,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../dist/index.js";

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
              { id: "w1", name: "wait_agents", arguments: { run_ids: [bgRunId] } },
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
    while (Date.now() < deadline && pmOutcomes.length === 0) {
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
