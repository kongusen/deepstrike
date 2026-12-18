// Runs fixtures/subagent_scenarios.json. Python and Rust run the same file with the same
// projections, so a scenario added there is checked in all three SDKs.
//
// Scenario fields:
//   stores         ["sqlite"] (default), ["none"], or both: run once per store.
//   tainted        start the coordinator tainted.
//   parent_request record the fixture's parent_request before the first step.
//   delegation     snake_case DelegationPolicy limits. allow_background defaults to true.
//   cost           {"per_token": x} prices total tokens. "invalid" makes the estimator fail
//                  (TypeScript and Python throw, Rust returns NaN). "infinite" returns Infinity.
//   agents         id, replies, optional policy, max_turns, defer (default_action defer) and tools
//                  (name, trust, side_effect, result). A reply is {"text", "tokens"} or
//                  {"call", "id", "tokens"}: input = tokens - 1 and output = 1. subagents lists
//                  the ids of agents defined earlier, which the agent may delegate to.
// Steps, each recorded as [kind, value]:
//   spawn / send   the child result: [status, error ?? output], or ["suspended", tool names].
//                  An error beside nonempty output appends the output: [status, error, output].
//   wait           ["wait", [result, ...]] in request order.
//   approve        the latest suspension of a child, or "round": "first". A rejection is
//                  ["throws", first snake_case code in the message].
//   cancel         [status, cancelled] or [status, error].
//   group          the four counters, or the fields a step lists: {"group": ["status"]}.
//   cancel_group   cancel the run group in the store with the given reason.
//   notices ("status:detail"), tool_log, reopen (new coordinator, same store).
//   until / release  a tool with "gate": name blocks after it starts. "until" waits for it to
//                  start and "release" lets it return, so a background child stays running.
// expect.requests compares only the keys each entry lists. History shows user and assistant
// text, "call:<tools>" for an assistant tool call and "tool:<result>" for a tool result.
// "spawn" says whether the request offered spawn_agent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { defineAgent, ReplayProvider, SqliteAgentStore, tool } from "../dist/index.js";
import { SubagentCoordinator } from "../dist/advanced.js";

const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/subagent_scenarios.json", import.meta.url), "utf8"));
const GROUP_FIELDS = ["runs_started", "runs_active", "tokens_used", "cost_used_usd"];

const reply = (r) => ({
  content: r.text ?? "",
  tool_calls: r.call ? [{ id: r.id ?? "tool1", name: r.call, arguments: {} }] : [],
  usage: { input_tokens: r.tokens - 1, output_tokens: 1 },
});

const camel = (o) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k.replace(/_(\w)/g, (_, c) => c.toUpperCase()), v]));

function delegation(limits, cost) {
  const d = { allowBackground: true, ...camel(limits) };
  if (cost === "invalid") d.estimateCostUsd = () => { throw new Error("pricing unavailable"); };
  else if (cost === "infinite") d.estimateCostUsd = () => Infinity;
  else if (cost) d.estimateCostUsd = (u) => u.total_tokens * cost.per_token;
  return d;
}

/** A latch per gate: one waits for the tool to start, the other lets it return. */
function gate() {
  const g = {};
  g.entered = new Promise((resolve) => { g.enter = resolve; });
  g.released = new Promise((resolve) => { g.release = resolve; });
  return g;
}

function buildAgents(sc, toolLog, gates) {
  const models = {};
  const byId = {};
  const agents = sc.agents.map((a) => {
    models[a.id] = new ReplayProvider(a.replies.map(reply));
    return byId[a.id] = defineAgent({
      id: a.id,
      model: models[a.id],
      ...(a.subagents && { subagents: a.subagents.map((id) => byId[id]) }),
      ...(a.max_turns && { maxTurns: a.max_turns }),
      ...(a.policy && { subagentPolicy: camel(a.policy) }),
      ...(a.defer && { governance: { default_action: "defer" } }),
      tools: (a.tools ?? []).map((t) => tool({
        name: t.name, description: t.name,
        trustTier: t.trust ?? "host_trusted", sideEffect: t.side_effect ?? "read_only",
        execute: async (_args, ctx) => {
          toolLog.push([t.name, Boolean(ctx.tainted)]);
          if (t.gate) {
            gates[t.gate].enter();
            await gates[t.gate].released;
          }
          return t.result;
        },
      })),
    });
  });
  return { agents, models };
}

function projectResult(r) {
  if (r.status === "suspended") return ["suspended", r.requests.map((q) => q.tool_name)];
  // A failure must not publish an answer, so any output beside an error is shown.
  if (r.error && r.output) return [r.status, r.error, r.output];
  return [r.status, r.error ?? r.output ?? null];
}

function projectHistory(m) {
  if (m.role === "tool") return "tool:" + m.content;
  if (m.role === "assistant" && !m.content && m.tool_calls?.length) return "call:" + m.tool_calls.map((c) => c.name).join(",");
  return m.content;
}

const projectRequest = (r) => ({
  summary: r.system_knowledge.includes("PARENT_SUMMARY"),
  artifact: r.system_knowledge.includes("blob:detail"),
  history: r.turns.map(projectHistory),
  writes: r.tools.some((t) => t.name === "propose_memory"),
  spawn: r.tools.some((t) => t.name === "spawn_agent"),
});

const pick = (actual, expected) => Object.fromEntries(Object.keys(expected).map((k) => [k, actual[k]]));

async function runScenario(sc, storeKind) {
  const store = storeKind === "sqlite" ? SqliteAgentStore.openInMemory() : undefined;
  const toolLog = [];
  const gates = Object.fromEntries(sc.agents.flatMap((a) => a.tools ?? []).filter((t) => t.gate).map((t) => [t.gate, gate()]));
  const { agents, models } = buildAgents(sc, toolLog, gates);
  const open = (over = {}) => new SubagentCoordinator({
    agents, parentRunId: "parent", parentAgentId: "lead", store,
    tainted: over.tainted ?? Boolean(sc.tainted),
    delegation: delegation(over.delegation ?? sc.delegation, sc.cost),
  });
  let coord = open();
  if (sc.parent_request) coord.recordParentRequest(fixture.parent_request);
  const ids = {};
  const rounds = {};
  const remember = (alias, r) => {
    if (alias && r.child_run_id) ids[alias] = r.child_run_id;
    if (r.status === "suspended") (rounds[r.child_run_id] ??= []).push(r.suspension_id);
    return projectResult(r);
  };
  const group = async (fields = GROUP_FIELDS) => {
    const g = await store.getRunGroup("default", coord.groupId);
    return Object.fromEntries(fields.map((k) => [k, typeof g[k] === "string" ? g[k] : Number(g[k])]));
  };

  const steps = [];
  for (const step of sc.steps) {
    try {
      if (step.spawn) {
        steps.push(remember(step.as, await coord.spawn({
          agentId: step.spawn, prompt: step.prompt, parentCallId: step.call,
          runInBackground: step.background, contextMode: step.context_mode, artifactRefs: step.artifacts,
        })));
      } else if (step.send) {
        steps.push(remember(step.as, await coord.sendToChild({
          childRunId: ids[step.send], message: step.message, parentCallId: step.call, runInBackground: step.background,
        })));
      } else if (step.wait) {
        const runIds = step.wait.map((a) => ids[a]);
        const { results } = await coord.waitChildren(runIds, step.timeout_ms);
        steps.push(["wait", runIds.map((id) => remember(undefined, results[id]))]);
      } else if (step.approve) {
        const id = ids[step.approve];
        const seen = rounds[id];
        const suspensionId = step.round === "first" ? seen[0] : seen.at(-1);
        steps.push(remember(undefined, await coord.resumeChildApproval(id, suspensionId, {
          approved: step.approved, responder: step.responder,
        })));
      } else if (step.cancel) {
        const r = coord.cancelChild(ids[step.cancel]);
        steps.push(r.error ? [r.status, r.error] : [r.status, Boolean(r.cancelled)]);
      } else if (step.group) {
        steps.push(["group", await group(Array.isArray(step.group) ? step.group : undefined)]);
      } else if (step.cancel_group) {
        await store.cancelRunGroup("default", coord.groupId, step.cancel_group, Date.now());
        steps.push(["group_cancelled", step.cancel_group]);
      } else if (step.notices) {
        steps.push(["notices", coord.drainNotices().map((n) => {
          const [, status, detail] = /status=(\w+)[^\]]*\] ?(.*)$/s.exec(n.text);
          return `${status}:${detail}`;
        })]);
      } else if (step.tool_log) {
        steps.push(["tool_log", structuredClone(toolLog)]);
      } else if (step.until) {
        await gates[step.until].entered;
        steps.push(["entered", step.until]);
      } else if (step.release) {
        gates[step.release].release();
        steps.push(["released", step.release]);
      } else if (step.reopen) {
        coord = open(step.reopen);
        steps.push(["reopened", null]);
      } else {
        throw new Error("unknown step " + JSON.stringify(step));
      }
    } catch (err) {
      if (!step.approve) throw err;
      const message = String(err?.message ?? err);
      steps.push(["throws", /[a-z]+(?:_[a-z0-9]+)+/.exec(message)?.[0] ?? message]);
    }
  }

  const { expect } = sc;
  const actual = { steps };
  if (expect.requests) {
    actual.requests = Object.fromEntries(Object.entries(expect.requests).map(([agentId, want]) => {
      const got = models[agentId].recordedRequests.map(projectRequest);
      return [agentId, got.length === want.length ? got.map((g, i) => pick(g, want[i])) : got];
    }));
  }
  if (expect.tool_log) actual.tool_log = toolLog;
  if (expect.tainted) {
    actual.tainted = Object.fromEntries(Object.keys(expect.tainted).map((a) => [a, coord.childrenTainted([ids[a]])]));
  }
  if (expect.group) actual.group = await group(Object.keys(expect.group));
  assert.deepEqual(actual, expect, `${sc.name} (store=${storeKind})`);
}

for (const sc of fixture.scenarios) {
  for (const storeKind of sc.stores ?? ["sqlite"]) {
    test(`${sc.name} (store=${storeKind})`, () => runScenario(sc, storeKind));
  }
}
