import assert from "node:assert/strict";
import test from "node:test";
import { ALL_SCENARIOS, aggregate, classifyFailure, compareAgentResults, DIMENSIONS, selectScenarios, validateArgs } from "../dist/index.js";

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
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});
