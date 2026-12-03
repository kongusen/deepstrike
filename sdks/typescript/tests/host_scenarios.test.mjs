import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  approvalResolution,
  createOtelEventSink,
  createRuntime,
  defineAgent,
  durableFlow,
  FlowSuspendedError,
  hostComputeStepDigest,
  hostMergeOutboxPolicy,
  ReplayProvider,
  resumeAgent,
  runAgent,
  SqliteAgentStore,
  streamAgent,
  tool,
} from "../dist/index.js";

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
