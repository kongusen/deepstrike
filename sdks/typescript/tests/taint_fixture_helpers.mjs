// Shared by the TypeScript and WASM runners of fixtures/taint_cases.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const taintFixture = JSON.parse(readFileSync(resolve(here, "../../../fixtures/taint_cases.json"), "utf8"));

/** Steps a kernel case; `kernel` exposes `step(input, now)` and `snapshot()`. */
export function runKernelCase(c, start) {
  let now = 1_000;
  let { kernel, initialStep: out } = start(c.config, now);
  const observations = [...out.observations];
  // A host_control step yields no effects, so remember the pending provider call.
  const effect = (type) => out.effects.find((e) => e.effect.type === type);
  let pendingCall = effect("call_provider");
  let lastRequest = pendingCall?.effect;
  const step = (input) => {
    out = kernel.step(input, ++now);
    observations.push(...out.observations);
    const call = effect("call_provider");
    if (call) {
      pendingCall = call;
      lastRequest = call.effect;
    }
  };
  for (const s of c.steps) {
    if ("mark_tainted" in s) {
      step({ type: "host_control", cmd: "mark_tainted", ...(typeof s.mark_tainted === "string" ? { source: s.mark_tainted } : {}) });
      continue;
    }
    step({ type: "provider_turn", effect_id: pendingCall.effect_id, turn: s.provider });
    if (s.tool_results) {
      step({
        type: "tool_results",
        effect_id: effect("execute_tools").effect_id,
        results: s.tool_results.map((r) => ({
          kind: "inline",
          call_id: r.call_id,
          content: r.content.repeat(r.repeat ?? 1),
          is_error: false,
        })),
      });
    }
  }
  return { snapshot: kernel.snapshot(), observations, stateTurn: lastRequest.state_turn };
}

export function section(stateTurn, name) {
  const lines = stateTurn.split("\n");
  const at = lines.findIndex((l) => l.startsWith(name));
  if (at < 0) return null;
  const out = [lines[at]];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith("  ")) break;
    out.push(l);
  }
  return out.join("\n");
}

export function checkKernelCase(c, { snapshot, observations, stateTurn }) {
  const e = c.expect;
  assert.equal(Boolean(snapshot.context.tainted), e.snapshot_tainted, c.name);
  for (const [kind, n] of Object.entries(e.observation_counts)) {
    assert.equal(observations.filter((o) => o.kind === kind).length, n, `${c.name}: ${kind}`);
  }
  for (const [name, rule] of Object.entries(e.sections)) {
    const body = section(stateTurn, name);
    if (rule.missing) {
      assert.equal(body, null, `${c.name}: ${name} should be missing\n${stateTurn}`);
      continue;
    }
    assert.ok(body, `${c.name}: ${name} missing\n${stateTurn}`);
    for (const s of rule.contains) assert.ok(body.includes(s), `${c.name}: ${name} lacks ${s}\n${stateTurn}`);
    for (const s of rule.absent) assert.ok(!body.includes(s), `${c.name}: ${name} has ${s}\n${stateTurn}`);
  }
  for (const s of e.state_turn_contains) assert.ok(stateTurn.includes(s), `${c.name}: lacks ${s}\n${stateTurn}`);
}
