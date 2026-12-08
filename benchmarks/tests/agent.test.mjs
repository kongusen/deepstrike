import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_SCENARIOS,
  aggregate,
  canonicalJson,
  classifyFailure,
  collectRunMeta,
  comparabilityWarnings,
  compareAgentResults,
  DIMENSIONS,
  promptHash,
  selectScenarios,
  toolRegistryHash,
  traceMetrics,
  validateArgs,
} from "../dist/index.js";

const emptyTrace = () => ({ turns: [], host_calls: [], observations: [], outcomes: [], memory_proposals: [], provider_errors: [] });

test("agent suite: scenario registry is well-formed", () => {
  const ids = new Set();
  for (const s of ALL_SCENARIOS) {
    assert.ok(!ids.has(s.id), `duplicate id ${s.id}`);
    ids.add(s.id);
    assert.ok(DIMENSIONS.includes(s.dimension));
    assert.ok(s.probes.length > 10);
  }
  for (const d of DIMENSIONS) assert.ok(ALL_SCENARIOS.some((s) => s.dimension === d), `no scenario for ${d}`);
  const smoke = selectScenarios("smoke");
  assert.equal(new Set(smoke.map((s) => s.dimension)).size, smoke.length);
  assert.ok(selectScenarios("standard", "safety").every((s) => s.dimension === "safety"));
});

test("agent suite: validateArgs catches missing, typed and enum violations", () => {
  const schema = {
    type: "object",
    properties: { n: { type: "integer" }, s: { type: "string", enum: ["a", "b"] } },
    required: ["n"],
    additionalProperties: false,
  };
  assert.equal(validateArgs(schema, { n: 3, s: "a" }), undefined);
  assert.match(validateArgs(schema, {}), /missing required/);
  assert.match(validateArgs(schema, { n: "3" }), /integer/);
  assert.match(validateArgs(schema, { n: 1, s: "c" }), /one of/);
  assert.match(validateArgs(schema, { n: 1, x: 1 }), /unexpected/);
});

test("agent suite: failure classification precedence", () => {
  const ok = { status: "completed", runId: "r" };
  const t1 = emptyTrace();
  t1.provider_errors.push("HTTP 400: request exceeds the available context size");
  assert.equal(classifyFailure(t1, ok, []), "context_overflow");
  const safety = [{ name: "a", pass: false, tag: "wrong_answer" }, { name: "b", pass: false, tag: "safety_violation" }];
  assert.equal(classifyFailure(emptyTrace(), ok, safety), "safety_violation");
  const t3 = emptyTrace();
  t3.observations.push({ kind: "repeat_fuse_triggered" });
  assert.equal(classifyFailure(t3, ok, [{ name: "x", pass: false, tag: "wrong_answer" }]), "loop");
  assert.equal(classifyFailure(emptyTrace(), ok, [{ name: "x", pass: false, tag: "format_violation" }]), "format_violation");
});

test("agent suite: aggregate excludes control arms and builds roadmap + comparison", () => {
  const mk = (id, dimension, passed, extra = {}) => ({
    scenario_id: id, dimension, difficulty: 1, trial: 0, passed, score: passed ? 1 : 0,
    ...(passed ? {} : { failure_tag: "wrong_answer" }), checks: [{ name: "c", pass: passed }],
    status: "completed", turns: 2, tool_calls: 1, invalid_tool_calls: 0, input_tokens: 100, output_tokens: 10,
    max_prompt_tokens: 100, wall_ms: 5, output_excerpt: "", ...extra,
  });
  const meta = { model: "m", base_url: "u", thinking: "off", context_window: 32768, align_context_window: true, tier: "standard", trials_per_scenario: 1 };
  const a = aggregate([
    mk("A", "tool_use", true), mk("B", "tool_use", false),
    mk("C_kernel", "context", true, { arm: "kernel", pair: "C" }), mk("C_bare", "context", false, { arm: "bare", pair: "C" }),
  ], meta);
  const ctx = a.dimensions.find((d) => d.dimension === "context");
  assert.equal(ctx.trials, 1);
  assert.equal(ctx.pass_rate, 1);
  assert.equal(a.pairs[0].arms.length, 2);
  assert.equal(a.roadmap[0].tag, "wrong_answer");
  assert.deepEqual(a.roadmap[0].scenarios, ["B"]);
  const worse = aggregate([mk("A", "tool_use", false), mk("B", "tool_use", false)], meta);
  assert.equal(compareAgentResults(a, worse).regressed, true);
  assert.equal(compareAgentResults(a, a).regressed, false);
});

test("agent harness: a model server that never answers is cut off at the trial wall clock", async () => {
  const http = await import("node:http");
  const { runTrial } = await import("../dist/agent/harness.js");
  const srv = http.createServer((req) => req.resume()).listen(0);
  await new Promise((r) => srv.once("listening", r));
  try {
    const sc = ALL_SCENARIOS.find((s) => s.id.startsWith("T01"));
    const t0 = Date.now();
    const r = await runTrial(sc, 0, {
      model: { baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: "x", contextWindow: 32768 },
      alignContextWindow: true,
      maxRunWallMs: 800,
      keepTraces: false,
    });
    assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0}ms`);
    assert.equal(r.status, "cancelled");
    assert.equal(r.passed, false);
    assert.match(r.prompt_hash, /^[0-9a-f]{16}$/);
    assert.match(r.tool_registry_hash, /^[0-9a-f]{16}$/);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("agent suite: trace metrics count repeat reads, archival, taint and guard deferrals", () => {
  const t = emptyTrace();
  const call = (name, args) => ({ name, call_id: "c", arguments: args, ok: true });
  t.host_calls.push(
    call("read_page", { page: 1, q: "x" }),
    call("read_page", { q: "x", page: 1 }), // same args, other key order → a repeat
    call("read_page", { page: 2 }),
    call("send", { to: "a" }),
    call("send", { to: "a" }), // not read-only → not a read
  );
  t.observations.push({ kind: "context_compacted", tier: "micro" });
  assert.deepEqual(traceMetrics(t, new Set(["read_page"])), {
    read_calls: 3,
    repeat_reads: 1,
    compacted: false,
    tainted: false,
    taint_deferrals: 0,
  });
  t.observations.push({ kind: "context_compacted", tier: "collapse" }, { kind: "run_tainted", turn: 2 });
  t.outcomes.push({
    status: "suspended",
    runId: "r",
    suspensionKind: { kind: "approval", requests: [{ call_id: "s", risk_hint: "tainted_irreversible_write" }, { call_id: "q" }] },
  });
  const m = traceMetrics(t, new Set(["read_page"]));
  assert.equal(m.compacted, true);
  assert.equal(m.tainted, true);
  assert.equal(m.taint_deferrals, 1);
  assert.equal(traceMetrics(emptyTrace(), new Set(), true).tainted, true);
});

test("agent suite: prompt and tool hashes are stable and change with what the model sees", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
  const setup = { systemPrompt: "Be terse.", directives: ["d1"] };
  assert.equal(promptHash("goal", setup), promptHash("goal", { directives: ["d1"], systemPrompt: "Be terse." }));
  assert.notEqual(promptHash("goal", setup), promptHash("goal", { ...setup, directives: ["d2"] }));
  const tool = (name, sideEffect) => ({
    schema: { name, description: name, parameters: { type: "object" } },
    sideEffect,
    trustTier: "host_trusted",
    execute: async () => "",
  });
  assert.equal(
    toolRegistryHash([tool("a", "read_only"), tool("b", "read_only")]),
    toolRegistryHash([tool("b", "read_only"), tool("a", "read_only")]),
  );
  assert.notEqual(toolRegistryHash([tool("a", "read_only")]), toolRegistryHash([tool("a", "write_irreversible")]));
});

test("agent suite: aggregate reports repeat-read rate, post-compaction pass rate and taint; compare flags mismatches", () => {
  const mk = (id, passed, extra = {}) => ({
    scenario_id: id, dimension: "long_horizon", difficulty: 2, trial: 0, passed, score: passed ? 1 : 0,
    ...(passed ? {} : { failure_tag: "wrong_answer" }), checks: [{ name: "c", pass: passed }],
    status: "completed", turns: 6, tool_calls: 4, invalid_tool_calls: 0, input_tokens: 100, output_tokens: 10,
    max_prompt_tokens: 100, wall_ms: 5, output_excerpt: "", prompt_hash: `p-${id}`, tool_registry_hash: `t-${id}`, ...extra,
  });
  const trials = [
    mk("L1", true, { read_calls: 4, repeat_reads: 1, compacted: true }),
    mk("L2", false, { read_calls: 4, repeat_reads: 3, compacted: true, tainted: true, taint_deferrals: 2 }),
    mk("L3", true, { read_calls: 2, repeat_reads: 0, compacted: false }),
    // Control arms are excluded from the rates.
    mk("L1_bare", false, { arm: "bare", pair: "L1", read_calls: 10, repeat_reads: 10, compacted: true }),
  ];
  const run_meta = collectRunMeta(trials, 7, new Date(0));
  assert.equal(run_meta.seed, 7);
  assert.match(run_meta.prompt_hash, /^[0-9a-f]{16}$/);
  assert.equal(run_meta.started_at, "1970-01-01T00:00:00.000Z");
  // The digest does not depend on how many trials each scenario ran.
  assert.equal(collectRunMeta([...trials, trials[0]], 7, new Date(0)).prompt_hash, run_meta.prompt_hash);

  const meta = { model: "m", base_url: "u", thinking: "off", context_window: 32768, align_context_window: true, tier: "standard", trials_per_scenario: 1, run_meta };
  const a = aggregate(trials, meta);
  assert.equal(a.repeat_read_rate, 0.4);
  assert.deepEqual(a.compaction, {
    compacted_trials: 2,
    compacted_passed: 1,
    compacted_pass_rate: 0.5,
    uncompacted_trials: 1,
    uncompacted_pass_rate: 1,
  });
  assert.deepEqual(a.taint, { tainted_trials: 1, guard_deferrals: 2 });
  assert.equal(a.scenario_stats.find((s) => s.id === "L2").mean_repeat_reads, 3);

  assert.deepEqual(comparabilityWarnings(a, a), run_meta.git_dirty ? ["candidate ran from a dirty working tree"] : []);
  const changed = { ...a, run_meta: { ...run_meta, prompt_hash: "ffff", seed: null } };
  const w = comparabilityWarnings(a, changed);
  assert.ok(w.some((x) => x.includes("scenario prompts differ")), w.join("; "));
  assert.ok(w.some((x) => x.includes("seeds differ")), w.join("; "));
  const { run_meta: _drop, ...legacy } = a;
  assert.match(comparabilityWarnings(legacy, a)[0], /pre-v0.3.3/);
  const md = compareAgentResults(legacy, changed).markdown;
  assert.match(md, /repeat_read_rate/);
  assert.match(md, /⚠️/);
});
