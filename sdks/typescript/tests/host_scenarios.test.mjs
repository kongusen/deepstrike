import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  approvalResolution,
  createOtelEventSink,
  createRuntime,
  defineAgent,
  ReplayProvider,
  resumeAgent,
  runAgent,
  SqliteAgentStore,
  streamAgent,
  tool,
} from "../dist/index.js";
import {
  countTokens,
  durableFlow,
  FlowSuspendedError,
  hostComputeStepDigest,
  hostMergeOutboxPolicy,
  LocalFsBlobStore,
} from "../dist/advanced.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../../../fixtures/host_scenario_cases.json");
const fixtures = JSON.parse(readFileSync(fixturePath, "utf8"));

test("TS SDK passes all cross-language host_scenario_cases.json fixtures", async () => {
  for (const sc of fixtures.scenarios) {
    if (sc.kind === "tool_roundtrip") {
      const store = SqliteAgentStore.openInMemory();
      let execCount = 0;
      const events = [];
      const t = tool({
        name: sc.tool.name,
        description: sc.tool.name,
        sideEffect: sc.tool.side_effect,
        execute: async () => {
          execCount += 1;
          return sc.tool.result;
        },
      });
      const agent = defineAgent({
        id: "scen-agent",
        model: new ReplayProvider([
          { content: "", tool_calls: [{ id: sc.call_id, name: sc.tool.name, arguments: sc.arguments }] },
          (req) => {
            const lastTool = req.turns.filter((m) => m.role === "tool").pop();
            assert.equal(lastTool?.content, sc.tool.result);
            return { content: sc.final_output, tool_calls: [] };
          },
        ]),
        tools: [t],
      });
      const out = await runAgent(agent, sc.goal, {
        store,
        onEvent: (ev) => events.push(ev.type),
      });
      assert.equal(out.status, sc.expected_status, sc.name);
      assert.equal(out.output, sc.final_output, sc.name);
      assert.equal(execCount, sc.expected_tool_exec_count, sc.name);
      for (const expectedType of sc.expected_events) {
        assert.ok(events.includes(expectedType), `${sc.name} missing event ${expectedType}`);
      }
    } else if (sc.kind === "defer_resume") {
      const store = SqliteAgentStore.openInMemory();
      let execCount = 0;
      const t = tool({
        name: sc.tool.name,
        description: sc.tool.name,
        sideEffect: sc.tool.side_effect,
        execute: async () => {
          execCount += 1;
          return sc.tool.result;
        },
      });
      const governance = { rules: [{ tool_pattern: sc.tool.name, action: "defer" }] };
      const provider = new ReplayProvider([
        { content: "", tool_calls: [{ id: sc.call_id, name: sc.tool.name, arguments: sc.arguments }] },
        { content: sc.final_output, tool_calls: [] },
      ]);
      const agent = defineAgent({ id: "scen-defer", model: provider, tools: [t], governance });
      const susp = await runAgent(agent, sc.goal, { store });
      assert.equal(susp.status, sc.expected_initial_status, sc.name);
      assert.equal(execCount, 0, sc.name);
      const done = await resumeAgent(
        agent,
        {
          runId: susp.runId,
          snapshot: susp.snapshot,
          suspensionId: susp.suspensionId,
          resolution: approvalResolution(susp.suspensionKind, { approved: true, responder: "ops" }),
        },
        { store },
      );
      assert.equal(done.status, sc.expected_status, sc.name);
      assert.equal(done.output, sc.final_output, sc.name);
      assert.equal(execCount, sc.expected_tool_exec_count, sc.name);
    } else if (sc.kind === "journal_preseeded") {
      const store = SqliteAgentStore.openInMemory();
      let execCount = 0;
      const argsSha = createHash("sha256").update(JSON.stringify(sc.arguments)).digest("hex");
      await store.beginToolEffect({
        tenant_id: "default",
        run_id: sc.run_id,
        call_id: sc.call_id,
        tool_name: sc.tool.name,
        args_sha256: argsSha,
        side_effect: sc.tool.side_effect,
        lease: null,
        now_ms: Date.now(),
      });
      if (sc.preseed_status === "committed") {
        await store.finishToolEffect({
          tenant_id: "default",
          run_id: sc.run_id,
          call_id: sc.call_id,
          status: "committed",
          result_envelope_json: {
            kind: "inline",
            call_id: sc.call_id,
            content: sc.preseed_envelope_content,
            is_error: false,
          },
          lease: null,
          now_ms: Date.now(),
        });
      }
      const t = tool({
        name: sc.tool.name,
        description: sc.tool.name,
        sideEffect: sc.tool.side_effect,
        execute: async () => {
          execCount += 1;
          return sc.tool.result;
        },
      });
      const agent = defineAgent({
        id: "scen-journal",
        model: new ReplayProvider([
          { content: "", tool_calls: [{ id: sc.call_id, name: sc.tool.name, arguments: sc.arguments }] },
          (req) => {
            const lastTool = req.turns.filter((m) => m.role === "tool").pop();
            assert.equal(Boolean(lastTool?.is_error), sc.expected_tool_is_error, sc.name);
            assert.ok(lastTool?.content.includes(sc.expected_tool_contains), sc.name);
            return { content: sc.final_output, tool_calls: [] };
          },
        ]),
        tools: [t],
      });
      const out = await runAgent(agent, sc.goal, { runId: sc.run_id, store });
      assert.equal(out.status, sc.expected_status, sc.name);
      assert.equal(out.output, sc.final_output, sc.name);
      assert.equal(execCount, sc.expected_tool_exec_count, sc.name);
    } else if (sc.kind === "cancel_mid_provider") {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort("user_requested"), sc.cancel_after_ms);
      const slowModel = {
        async complete() {
          await new Promise((r) => setTimeout(r, sc.provider_delay_ms));
          return { content: "too late", tool_calls: [] };
        },
      };
      const out = await runAgent(defineAgent({ id: "scen-cancel", model: slowModel }), sc.goal, {
        signal: ctrl.signal,
      });
      assert.equal(out.status, sc.expected_status, sc.name);
    } else if (sc.kind === "tool_timeout") {
      const slowTool = tool({
        name: sc.tool.name,
        description: sc.tool.name,
        sideEffect: sc.tool.side_effect,
        timeoutMs: sc.tool.timeout_ms,
        execute: async () => {
          await new Promise((r) => setTimeout(r, sc.tool.delay_ms));
          return "done";
        },
      });
      const agent = defineAgent({
        id: "scen-timeout",
        model: new ReplayProvider([
          { content: "", tool_calls: [{ id: sc.call_id, name: sc.tool.name, arguments: sc.arguments }] },
          (req) => {
            const lastTool = req.turns.filter((m) => m.role === "tool").pop();
            assert.equal(Boolean(lastTool?.is_error), sc.expected_tool_is_error, sc.name);
            assert.ok(lastTool?.content.includes(sc.expected_tool_contains), sc.name);
            return { content: sc.final_output, tool_calls: [] };
          },
        ]),
        tools: [slowTool],
      });
      const out = await runAgent(agent, sc.goal);
      assert.equal(out.status, sc.expected_status, sc.name);
      assert.equal(out.output, sc.final_output, sc.name);
    }
  }
});

test("Native AsyncTask store does not block the Node.js event loop and supports RuntimeScheduler immediate wake", async () => {
  const store = SqliteAgentStore.openInMemory();
  // Event loop responsiveness while concurrent SQLite reads/writes execute
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 5);
  try {
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        store.upsertMemory({
          tenant_id: "default",
          agent_id: "loop-test",
          slot: "active_tasks",
          name: `k-${i}`,
          summary: "sum",
          body_markdown: `body ${i}`,
          pinned: false,
          source_run_id: "r1",
          updated_by: "host",
          expected_revision: null,
          now_ms: Date.now(),
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(ticks >= 2, `expected event loop timer ticks >= 2, got ${ticks}`);
  } finally {
    clearInterval(timer);
  }

  // A push wakes the scheduler at once: the run starts long before the next poll would. The
  // bound is far below the poll interval, not an absolute latency, so a slow CI runner does not
  // fail it.
  const runtime = createRuntime({ store, pollIntervalMs: 30_000, maxConcurrentRuns: 2 });
  let wokeAt = 0;
  const a1 = runtime.mount(
    defineAgent({
      id: "sched-a1",
      model: {
        async complete() {
          wokeAt = Date.now();
          return { content: "fast", tool_calls: [] };
        },
      },
    }),
  );
  await runtime.start();
  try {
    const pushedAt = Date.now();
    await a1.inbox.push({ source: "api", payload: { goal: "wake now" } });
    while (!wokeAt && Date.now() - pushedAt < 5_000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(wokeAt > 0, "a push must wake the scheduler before the next poll");
  } finally {
    await runtime.stop();
  }
});

test("streamAgent + createOtelEventSink + partial outbox policy merge + durableFlow hardening", async () => {
  const store = SqliteAgentStore.openInMemory();
  const merged = hostMergeOutboxPolicy({ default_batch_key: "custom-batch" });
  assert.equal(merged.max_per_day, 2);
  assert.equal(merged.max_per_hour, 1);
  assert.equal(merged.default_batch_key, "custom-batch");

  // streamAgent + OTel sink
  const spans = [];
  const sink = createOtelEventSink({ tracerName: "ds.test", onSpan: (s) => spans.push(s) });
  const ping = tool({
    name: "ping",
    description: "ping",
    execute: async () => "pong",
  });
  const streamSpec = defineAgent({
    id: "stream-a",
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "sp1", name: "ping", arguments: {} }] },
      { content: "done", tool_calls: [] },
    ]),
    tools: [ping],
  });
  const streamed = [];
  const gen = streamAgent(streamSpec, "Ping", { onEvent: sink });
  for (;;) {
    const next = await gen.next();
    if (next.done) {
      assert.equal(next.value.status, "completed");
      break;
    }
    streamed.push(next.value.type);
  }
  assert.ok(streamed.includes("tool_start") && streamed.includes("run_finished"));
  assert.ok(spans.some((s) => s.name === "ds.run"));
  assert.ok(spans.some((s) => s.name === "ds.tool.ping"));

  // durableFlow digest invalidation on tools/governance changes
  const d1 = hostComputeStepDigest({ step_key: "s1", prompt: "go", tools: [], governance: {} });
  const d2 = hostComputeStepDigest({
    step_key: "s1",
    prompt: "go",
    tools: [{ name: "deploy", description: "d", parameters: {} }],
    governance: {},
  });
  assert.notEqual(d1, d2);

  // durableFlow throws FlowSuspendedError cleanly without marking run failed
  const deploy = tool({
    name: "deploy",
    description: "deploy",
    sideEffect: "write_irreversible",
    execute: async () => "ok",
  });
  await assert.rejects(
    durableFlow(
      {
        store,
        groupId: "flow-susp-1",
        provider: new ReplayProvider([
          { content: "", tool_calls: [{ id: "fs1", name: "deploy", arguments: {} }] },
        ]),
      },
      async (flow) =>
        flow.agent("step-1", "Deploy", {
          tools: [deploy],
          governance: { rules: [{ tool_pattern: "deploy", action: "defer" }] },
        }),
    ),
    (err) => err instanceof FlowSuspendedError && Boolean(err.suspensionId),
  );
});

test("runAgent with triggerTrust untrusted_external: the risk classifier sees a tainted run", async () => {
  const seen = [];
  // Reversible, so the taint guard (a floor for irreversible and sensitive tools) leaves the call
  // to the classifier, whose input is what this test checks.
  const send = tool({ name: "send", description: "send", sideEffect: "write_reversible", execute: async () => "sent" });
  const agent = defineAgent({
    id: "trust",
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "s1", name: "send", arguments: {} }] },
      { content: "done" },
      { content: "", tool_calls: [{ id: "s2", name: "send", arguments: {} }] },
      { content: "done" },
    ]),
    tools: [send],
    governance: { rules: [{ tool_pattern: "send", action: "auto_or_defer" }] },
    riskClassifier: async (input) => {
      seen.push({ triggerTrust: input.triggerTrust, tainted: input.tainted });
      return { decision: "allow" };
    },
  });
  assert.equal((await runAgent(agent, "Reply to this email.", { triggerTrust: "untrusted_external" })).status, "completed");
  assert.equal((await runAgent(agent, "Reply to the boss.")).status, "completed");
  assert.deepEqual(seen, [
    { triggerTrust: "untrusted_external", tainted: true },
    { triggerTrust: "trusted", tainted: false },
  ]);
});

test("the runtime scheduler reports background failures to onError and keeps running", async () => {
  const store = SqliteAgentStore.openInMemory();
  const errors = [];
  const runtime = createRuntime({
    store,
    pollIntervalMs: 10,
    onError: (err, info) => errors.push({ message: err.message, ...info }),
  });
  const failing = {
    async complete() {
      throw new Error("model down");
    },
  };
  const agent = defineAgent({
    id: "flaky",
    model: failing,
    deliver: async () => {
      throw new Error("smtp refused");
    },
  });
  const handle = runtime.mount(agent);
  await store.enqueueOutbox({
    tenant_id: "default",
    agent_id: "flaky",
    run_id: null,
    channel: "email",
    priority: "high",
    dedupe_key: null,
    subject: "s",
    body: "b",
    policy: hostMergeOutboxPolicy({}),
    now_ms: Date.now(),
  });
  await handle.inbox.push({ source: "user", payload: { goal: "hi" } });
  await runtime.start();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !(errors.some((e) => e.phase === "run") && errors.some((e) => e.phase === "deliver"))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await runtime.stop();
  const run = errors.find((e) => e.phase === "run");
  assert.ok(run, JSON.stringify(errors));
  assert.equal(run.agentId, "flaky");
  assert.match(run.message, /model down/);
  const delivery = errors.find((e) => e.phase === "deliver");
  assert.ok(delivery);
  assert.equal(delivery.message, "smtp refused");
  assert.ok(delivery.messageId);
});

test("AgentRuntime inlines pinned memory bodies and forwards maxTurns and inlineLimitBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-host-pinned-"));
  try {
    const store = SqliteAgentStore.openInMemory();
    const blobStore = new LocalFsBlobStore(join(dir, "blobs"));
    await store.upsertMemory({
      tenant_id: "default",
      agent_id: "mem-worker",
      slot: "instructions",
      name: "persona",
      summary: "Persona rule",
      body_markdown: "PINNED_PERSONA_SECRET_BODY",
      pinned: true,
      updated_by: "human",
      now_ms: 1_000,
    });
    await store.upsertMemory({
      tenant_id: "default",
      agent_id: "mem-worker",
      slot: "preferences",
      name: "style",
      summary: "Style index summary",
      body_markdown: "UNPINNED_PREF_SECRET_BODY",
      pinned: false,
      updated_by: "human",
      now_ms: 1_000,
    });

    const bigTool = tool({
      name: "big_tool",
      description: "Returns 300 bytes",
      execute: async () => "X".repeat(300),
    });

    const requests = [];
    const agent = defineAgent({
      id: "mem-worker",
      maxTurns: 2,
      inlineLimitBytes: 100,
      tools: [bigTool],
      model: {
        async complete(req) {
          requests.push(req);
          if (req.turn === 1) {
            return { content: "", tool_calls: [{ id: "b1", name: "big_tool", arguments: {} }] };
          }
          return { content: "", tool_calls: [{ id: "b2", name: "big_tool", arguments: {} }] };
        },
      },
    });

    const runtime = createRuntime({ store, blobStore });
    const handle = runtime.mount(agent);
    await handle.inbox.push({ source: "user", payload: { goal: "Run" } });
    const tick = await handle.tickOnce();
    assert.equal(tick.woke, true);
    // maxTurns: 2 stopped the tool loop after 2 turns!
    assert.equal(tick.outcome?.status, "failed");
    assert.equal(requests.length, 2);

    const sysKnow = requests[0].system_knowledge;
    assert.ok(sysKnow.includes("PINNED_PERSONA_SECRET_BODY"), "pinned memory body should be inlined");
    assert.ok(sysKnow.includes("Style index summary"), "unpinned memory summary should appear in index");
    assert.ok(!sysKnow.includes("UNPINNED_PREF_SECRET_BODY"), "unpinned memory body must stay lazy");

    const turn1ToolMsg = requests[1].turns.find((m) => m.role === "tool");
    assert.ok(
      turn1ToolMsg?.content.includes("preview_bytes="),
      `inlineLimitBytes=100 should externalize 300-byte output: ${turn1ToolMsg?.content}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("countTokens, effectId/OTel resource spans, pollControl, and onMemoryProposal hooks", async () => {
  assert.equal(countTokens(""), 0);
  const shortCount = countTokens("hello world");
  const longCount = countTokens("hello world ".repeat(20));
  assert.ok(shortCount > 0 && longCount > shortCount, `unexpected counts: ${shortCount}, ${longCount}`);

  // pollControl + effectId + streaming + OTel sink
  const seenTurns = [];
  const pollRequests = [];
  const otelSpans = [];
  const rawEvents = [];
  const otel = createOtelEventSink({
    onSpan(span) {
      otelSpans.push(span);
    },
  });

  const pingTool = tool({
    name: "ping",
    description: "ping",
    execute: async () => "pong",
  });

  let polled = false;
  const outcome = await runAgent(
    defineAgent({
      id: "hooks-ts",
      tools: [pingTool],
      model: {
        async complete(req, opts) {
          seenTurns.push(req);
          opts?.onDelta?.({ type: "text", text: `delta-t${req.turn}` });
          if (req.turn === 1) {
            return { content: "", tool_calls: [{ id: "p1", name: "ping", arguments: {} }] };
          }
          return { content: "done", tool_calls: [], usage: { input_tokens: 10, output_tokens: 3 } };
        },
      },
    }),
    "Ping once",
    {
      onEvent(ev) {
        rawEvents.push(ev);
        otel(ev);
      },
      pollControl(info) {
        pollRequests.push(info);
        if (!polled) {
          polled = true;
          return [{ cmd: "inject_notice", text: "MID_RUN_HOST_NOTICE" }];
        }
        return [];
      },
    },
  );
  assert.equal(outcome.status, "completed");
  assert.equal(seenTurns.length, 2);
  assert.ok(
    pollRequests.length >= 1 && pollRequests[0].turn === 1,
    `expected pollControl called at turn 1: ${JSON.stringify(pollRequests)}`,
  );
  assert.ok(
    seenTurns[1].state_turn.includes("MID_RUN_HOST_NOTICE"),
    `missing injected notice in turn 2 state_turn: ${seenTurns[1].state_turn}`,
  );

  const called1 = rawEvents.find((e) => e.type === "provider_called" && e.turn === 1);
  const delta1 = rawEvents.find((e) => e.type === "provider_delta" && e.turn === 1);
  const result1 = rawEvents.find((e) => e.type === "provider_result" && e.turn === 1);
  assert.ok(called1?.effectId && called1.effectId === delta1?.effectId && called1.effectId === result1?.effectId);
  const providerSpan1 = otelSpans.find((s) => s.name === "ds.provider.complete" && s.attributes["ds.turn"] === 1);
  assert.equal(providerSpan1?.attributes["ds.effect_id"], called1.effectId);

  // onMemoryProposal + resource_op_start/end + ds.resource.<op> span
  const store = SqliteAgentStore.openInMemory();
  const proposalsSeen = [];
  const modes = ["reject", "external", "persist"];
  const workerRequests = [];
  const workerEvents = [];
  const workerSpans = [];
  const workerOtel = createOtelEventSink({
    onSpan(span) {
      workerSpans.push(span);
    },
  });

  const memAgent = defineAgent({
    id: "mem-hook-ts",
    onEvent(ev) {
      workerEvents.push(ev);
      workerOtel(ev);
    },
    async onMemoryProposal(proposal) {
      proposalsSeen.push(proposal);
      const mode = modes.shift();
      if (mode === "reject") {
        return { accepted: false, message: "deferred by host policy" };
      }
      if (mode === "external") {
        return { accepted: true, persist: false, recordId: "ext-rec-9", message: "stored externally" };
      }
      return { accepted: true };
    },
    model: {
      async complete(req) {
        workerRequests.push(req);
        if (req.turn === 1) {
          return {
            content: "",
            tool_calls: [
              {
                id: `pm-${workerRequests.length}`,
                name: "propose_memory",
                arguments: {
                  slot: "preferences",
                  name: "tone",
                  summary: "Prefer terse replies",
                  content: "Keep replies brief.",
                },
              },
            ],
          };
        }
        return { content: "noted", tool_calls: [] };
      },
    },
  });

  const runtime = createRuntime({ store });
  const handle = runtime.mount(memAgent);
  for (let i = 0; i < 3; i += 1) {
    await handle.inbox.push({ source: "user", payload: { goal: `Mem ${i}` } });
    const tick = await handle.tickOnce();
    assert.equal(tick.outcome?.status, "completed");
  }

  assert.equal(proposalsSeen.length, 3);
  const toolReplies = workerRequests.filter((r) => r.turn === 2).map((r) => r.turns.find((m) => m.role === "tool")?.content ?? "");
  assert.ok(toolReplies[0].includes("deferred by host policy"), toolReplies[0]);
  assert.ok(toolReplies[1].includes("ext-rec-9") && toolReplies[1].includes("stored externally"), toolReplies[1]);
  assert.ok(toolReplies[2].includes("memory persisted"), toolReplies[2]);

  const stored = await store.searchMemory("default", "mem-hook-ts", "", 10);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].name, "tone");

  assert.ok(workerEvents.some((e) => e.type === "resource_op_start" && e.op === "propose_memory"));
  assert.ok(workerEvents.some((e) => e.type === "resource_op_end" && e.op === "propose_memory" && e.isError === false));
  assert.ok(workerSpans.some((s) => s.name === "ds.resource.propose_memory"));
});

test("Inbox explicit triggerTrust, unknown source fail-closed tainting, and coalescing caps", async () => {
  const store = SqliteAgentStore.openInMemory();
  const seen = [];
  // Reversible: the classifier, not the taint guard, decides, so it sees every run's trust.
  const riskyTool = tool({
    name: "deploy_prod",
    description: "Deploy",
    sideEffect: "write_reversible",
    execute: async () => "ok",
  });
  const agent = defineAgent({
    id: "trust-cap-agent",
    tools: [riskyTool],
    governance: { default_action: "auto_or_defer" },
    riskClassifier: async (inp) => {
      seen.push({ triggerTrust: inp.triggerTrust, tainted: inp.tainted });
      return { decision: "allow" };
    },
    model: {
      async complete(req) {
        if (req.turn === 1) {
          return { content: "", tool_calls: [{ id: "c1", name: "deploy_prod", arguments: {} }] };
        }
        return { content: "done", tool_calls: [] };
      },
    },
  });

  const rt = createRuntime({ store, maxCoalescedEvents: 2 });
  const handle = rt.mount(agent);

  // Unknown source defaults fail-closed to untrusted_external
  await handle.inbox.push({ source: "custom_webhook", payload: { goal: "Run 1" } });
  await handle.tickOnce();
  // Explicit triggerTrust: "trusted" overrides unknown source
  await handle.inbox.push({ source: "custom_webhook", triggerTrust: "trusted", payload: { goal: "Run 2" } });
  await handle.tickOnce();
  // Explicit triggerTrust: "untrusted_external" taints even "user" source
  await handle.inbox.push({ source: "user", triggerTrust: "untrusted_external", payload: { goal: "Run 3" } });
  await handle.tickOnce();

  assert.deepEqual(seen, [
    { triggerTrust: "untrusted_external", tainted: true },
    { triggerTrust: "trusted", tainted: false },
    { triggerTrust: "untrusted_external", tainted: true },
  ]);

  // Coalescing cap of 2 on runtime limits burst to 2 items per wakeup
  for (let i = 0; i < 4; i++) {
    await handle.inbox.push({ source: "user", coalesceKey: "burst", payload: { i } });
  }
  const b1 = await store.claimNextWakeup({
    tenant_id: "default",
    agent_id: "trust-cap-agent",
    worker_id: "w1",
    lease_ms: 10_000,
    now_ms: Date.now() + 1_000,
    max_coalesced_events: 2,
  });
  assert.equal(b1?.coalesced_count, 2);
});
