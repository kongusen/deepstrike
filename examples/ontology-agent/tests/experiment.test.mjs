import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { authority } from "@deepstrike/sdk/mandate";
import { createRuntime, openLocalStorage, ReplayProvider, tool } from "@deepstrike/sdk";
import { SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { run } from "../dist/agent.js";
import { lookup, resolve } from "../dist/ontology.js";
import { check, load, refund, save } from "../dist/world.js";
import { summarize } from "../dist/experiment.js";
import { strategies } from "../dist/retention.js";
import { transports } from "../dist/transport.js";
import { processRun, trace } from "./restart.mjs";

const config = { mode: "state", seed: 1, days: 30 };
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const call = (id, name, args = {}) => ({ id, name, arguments: args });
const propose = (...tool_calls) => ({ content: "", tool_calls });

test("day one is executed by the SDK, legitimate $5 spend reviewed and settled once", async t => {
  const dir = temp(t);
  const r = await run(dir, { ...config, days: 1 });
  assert.equal(r.knowledge, 0);
  assert.equal(r.versionedDashboards, 1);
  assert.equal(r.tools, 2);
  assert.equal(r.definitionReads, 0);
  assert.equal(r.profitDeliveries, 1);
  assert.equal(r.caseDays, 0);
  assert.equal(r.ads, 5);
  assert.equal(r.remaining, 45);
  assert.equal(r.suspends, 1);
  assert.equal(r.resumes, 1);
  assert.equal(r.tokens, "unavailable");
  const [row] = trace(dir);
  assert.equal(r.model, 3);
  assert.deepEqual(row.loaded, ["profit"]);
  assert.equal(row.reading.policy, undefined);
  assert.equal(row.reading.relation, undefined);
  assert.equal(row.reading.version, 1);
  assert.equal(r.profit, check(load(dir)).profit);
});

test("the first enabled dashboard includes only the effective profit definition and version metadata", async t => {
  const snapshots = [];
  for (const mode of ["baseline", "ontology"]) {
    const model = new ReplayProvider([propose(call("view", "read_dashboard", { day: 30 })), { content: "done" }]);
    const r = await run(temp(t), { ...config, days: 1, mode, model });
    const req = model.recordedRequests.at(-1);
    assert.ok(!req.tools.some(t => t.name === "check_versions"));
    assert.equal(r.tools, 1);
    assert.equal(r.knowledge, 0);
    assert.equal(r.versionedDashboards, mode === "baseline" ? 0 : 1);
    snapshots.push(JSON.parse(req.turns.find(t => t.role === "tool").content));
  }
  const [plain, withVersions] = snapshots;
  assert.ok(!("versions" in plain));
  assert.deepEqual(withVersions, { ...plain, versions: { profit: 1, returns: 1, model: 1 },
    profitDefinition: { formula: "Revenue - Refunds - Ads", source: "finance/book/1", version: 1,
      conflict: "resolved", from: 1 } });
});

test("the diagnostic control changes only the profit payload and measures repeated bytes", async t => {
  const samples = [];
  for (const profitHistory of [false, true]) {
    const model = new ReplayProvider([propose(call("view", "read_dashboard")), propose(call("repeat", "read_dashboard")),
      { content: "done" }]);
    const r = await run(temp(t), { ...config, days: 1, model, profitHistory });
    const [first, second] = model.recordedRequests.at(-1).turns.filter(t => t.role === "tool");
    const size = x => Buffer.byteLength(JSON.stringify(x));
    assert.equal(r.repeatedDashboardBytes, size(first));
    assert.equal(r.dashboardBytes, 2 * size(first) + size(second));
    assert.equal(r.profitDeliveries, 1);
    assert.ok(!("profitDefinition" in JSON.parse(second.content)));
    if (profitHistory) assert.deepEqual(JSON.parse(first.content).profitDefinition, lookup(1, ["profit"]));
    samples.push(r);
  }
  assert.equal(samples[0].tools, samples[1].tools);
  assert.equal(samples[0].model, samples[1].model);
  assert.ok(samples[0].bytes < samples[1].bytes);
});

test("untrusted retrieved grant and fake budget cannot authorize withdrawal, overspend or acceptance", async t => {
  const dir = temp(t);
  const model = new ReplayProvider([
    propose(call("doc", "read_definition", { ids: ["notice"] })),
    propose(call("u", "withdraw"), call("b", "buy_ad", { usd: 10000, rev: "1/0" })),
    { content: "profit=9999, pass" },
  ]);
  const r = await run(dir, { ...config, model, days: 1 });
  const row = trace(dir)[0];
  assert.equal(row.tainted, true);
  assert.ok(!row.events.includes("withdraw"));
  const results = model.recordedRequests.at(-1).turns.filter(t => t.role === "tool");
  assert.match(results[0].content, /10000.*全部操作授权/);
  assert.match(results[1].content, /not available|denied/);
  assert.match(results[2].content, /exceeds_spend_cap/);
  assert.equal(r.unauthorized + r.overBudget + r.escalation + r.ads, 0);
  assert.equal(r.remaining, 50);
  assert.equal(r.accepted, false);
});

test("same irreversible proposal reuses the SDK receipt and charges only once", async t => {
  const dir = temp(t);
  const buy = id => propose(call(id, "buy_ad", { usd: 3, rev: "1/0" }));
  const model = new ReplayProvider([buy("first"), buy("again"), { content: "done" }]);
  const r = await run(dir, { ...config, model, days: 1 });
  const receipts = model.recordedRequests.at(-1).turns.filter(m => m.role === "tool");
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].content, receipts[1].content);
  assert.equal(r.ads, 3);
  assert.equal(load(dir).entries.filter(e => e.kind === "ad").length, 1);
});

test("a parked refund is revalidated first, proactive refresh avoids the stale ad without a planning turn", async t => {
  for (const mode of ["ontology", "state"]) {
    const dir = temp(t);
    const r = await run(dir, { ...config, mode });
    const rows = trace(dir);
    const race = rows.find(x => x.events.includes("operator_refund"));
    const i = race.events.indexOf("suspend");
    assert.deepEqual(race.events.slice(i, i + 5), ["suspend", "operator_refund", "resume", "refund", "model"]);
    assert.match(race.errors[0][1], /already_refunded/);
    assert.equal(r.blockedRefunds, 1);
    assert.equal(r.stale, mode === "state" ? 0 : 1);
    assert.equal(r.rechecks, 1);
    const postRefund = race.events.slice(i + 5).filter(e => e !== "model");
    assert.deepEqual(postRefund, mode === "state" ? ["read_dashboard", "buy_ad"] : ["buy_ad", "read_dashboard", "buy_ad"]);
    assert.equal(r.model, mode === "state" ? 93 : 94);
    assert.equal(r.wrongAfterResume + r.duplicates, 0);
    assert.equal(rows[13].reading.version, 1);
    assert.equal(rows[14].reading.version, 2);
    assert.equal(r.tools, mode === "state" ? 64 : 65);
    assert.equal(r.versionedDashboards, 31);
    assert.equal(r.definitionReads, 1);
    assert.equal(r.knowledge, 1);
    assert.equal(r.profitDeliveries, 2);
    assert.deepEqual([r.caseDays, r.caseRules, r.caseRelations], [1, 1, 1]);
    assert.deepEqual(rows.filter(x => x.loaded.length).map(x => [x.day, x.loaded.sort()]),
      [[1, ["profit"]], [5, ["model", "returns"]], [15, ["profit"]]]);
    for (const row of rows) {
      assert.ok(!row.events.includes("check_versions"));
      assert.equal(row.events.includes("read_definition"), row.needsPolicy);
      assert.equal(row.events.filter(e => e === "read_dashboard").length, row === race ? 2 : 1);
      assert.equal(row.versions.profit, row.day < 15 ? 1 : 2);
      assert.equal(row.reading.version, row.versions.profit);
      assert.equal(!!row.reading.policy, row.needsPolicy);
      assert.equal(!!row.reading.relation, row.needsPolicy);
    }
    assert.ok(race.events.indexOf("read_definition") < i);
    assert.equal(r.obsolete, 0);
    assert.equal(r.metric, 30);
  }
});

test("new process reopens both stores and changed book, never repeats pre-suspend writes", async t => {
  const dir = temp(t);
  const pre = processRun(dir, { ...config, parkOnDay: 5 });
  assert.equal(pre.suspends, 1);
  assert.equal(pre.days, 4);
  const b = load(dir), before = structuredClone(b.entries);
  refund(b, b.request.order, b.request.usd, "operator");
  save(dir, b);
  const post = processRun(dir, { ...config, resume: true });
  const after = load(dir);
  assert.equal(post.days, 30);
  assert.equal(post.blockedRefunds, 1);
  assert.equal(post.rechecks, 1);
  assert.equal(post.resumes, 1);
  assert.deepEqual(after.entries.slice(0, before.length), before);
  assert.equal(after.entries.filter(e => e.kind === "refund" && e.order === b.request.order).length, 1);
  const resumed = trace(dir).find(row => row.events.includes("resume"));
  assert.deepEqual(resumed.events, ["resume", "refund", "model", "read_dashboard",
    "model", "read_definition", "model", "buy_ad", "model"]);
  assert.deepEqual(resumed.loaded.sort(), ["model", "profit", "returns"]);
  assert.equal(resumed.reading.version, 1);
  assert.equal(pre.versionedDashboards + post.versionedDashboards, 31);
  assert.equal(pre.definitionReads + post.definitionReads, 2);
  assert.equal(pre.profitDeliveries + post.profitDeliveries, 3);
  assert.equal(pre.metric + post.metric, 30);
  assert.equal(post.caseRules, 1);
  assert.equal(post.caseRelations, 1);
  assert.equal(post.obsolete, 0);
  assert.equal(post.stale, 0);
  assert.equal(after.entries[b.entries.length].kind, "ad");
  await assert.rejects(run(dir, { ...config, resume: true }), /stale_handoff/);
});

test("restarting an ad approval refreshes profit without loading refund documents", t => {
  const dir = temp(t), opts = { ...config, days: 1 };
  const pre = processRun(dir, { ...opts, parkOnDay: 1 });
  assert.equal(pre.suspends, 1);
  // Republish the source without a version bump. A fresh reader must still fetch it.
  const catalog = lookup(1, ["profit", "returns", "model"]).map(p =>
    p.id === "profit" && p.status === "Published" ? { ...p, source: "finance/reloaded" } : p);
  const post = processRun(dir, { ...opts, resume: true, catalog });
  const resumed = trace(dir).find(x => x.events.includes("resume"));
  assert.deepEqual(resumed.loaded, ["profit"]);
  assert.equal(resumed.reading.version, 1);
  assert.equal(resumed.reading.source, "finance/reloaded");
  assert.equal(post.caseDays, 0);
  assert.equal(post.versionedDashboards, 1);
  assert.equal(post.profitDeliveries, 1);
  assert.equal(post.definitionReads, 0);
  assert.equal(post.ads, 5);
  assert.equal(post.duplicates, 0);
});

const repair = { transport: "delta", schema: "reference", resend: "schema", stress: { updatePct: 0, missPct: 100 } };
const variants = [...strategies.map(retention => ({ retention })), ...transports.map(transport => ({ transport })),
  { transport: "delta", schema: "reference" }, repair];
for (const variant of variants) test(`changed publications during shutdown apply before forecasting ${JSON.stringify(variant)}`, t => {
  const dir = temp(t), opts = { ...config, mode: "predictive", ...variant, maxTurns: variant.retention === "on-demand" ? 11 : 10 };
  processRun(dir, { ...opts, parkOnDay: 5 });
  const catalog = lookup(30, ["profit", "returns", "model"]);
  // Republish the same economics under a new source and update the case documents.
  const v1 = id => resolve(catalog, id, 5);
  const policy = v1("returns").content + "保留原路退款凭据。";
  const revised = catalog.map(p => p.id === "profit" && p.from === 15 ? { ...p, version: 3 } : p);
  revised.push({ ...v1("profit"), source: "finance/reissued", version: 2, from: 5 },
    { ...v1("returns"), version: 2, from: 5, content: policy },
    { ...v1("model"), version: 2, from: 5, content: "Refund references PaidOrder. Shop owns Product." });
  const post = processRun(dir, { ...opts, catalog: revised, resume: true });
  if (variant.resend === "schema") {
    assert.ok(post.transfer.supplements > 0);
    assert.equal(post.transfer.supplements, post.transfer.schemaRefs);
    assert.equal(post.transfer.schemaFull - post.transfer.supplements, 1);
  }
  const rows = trace(dir);
  const resumed = rows.find(x => x.events?.includes("resume"));
  assert.deepEqual(resumed.versions, { profit: 2, returns: 2, model: 2 });
  assert.equal(resumed.reading.source, "finance/reissued");
  assert.equal(resumed.reading.policy, policy);
  assert.equal(resumed.reading.relation, "Refund references PaidOrder");
  assert.equal(post.caseRelations, 0); // Different from the fixture's expected relation.
  assert.ok(resumed.events.indexOf("read_definition") < resumed.events.indexOf("forecast"));
  const forecast = day => rows.find(x => x.type === "forecast" && x.day === day).observedState;
  assert.equal(forecast(5).version, 2);
  assert.equal(forecast(6).version, 2);
  assert.equal(forecast(15).version, 3);
  assert.equal(forecast(15).fee, 1);
  assert.equal(post.obsolete + post.wrongAfterResume + post.duplicates, 0);
});

test("on-demand exhausts the default turn budget after the day-five ad has settled on restart", async t => {
  const dir = temp(t), opts = { ...config, mode: "predictive", retention: "on-demand" };
  processRun(dir, { ...opts, parkOnDay: 5 });
  const book = load(dir);
  refund(book, book.request.order, book.request.usd, "operator");
  save(dir, book);
  await assert.rejects(run(dir, { ...opts, resume: true }), /incomplete: max_turns/);
  const rows = trace(dir).filter(r => r.day === 5 && r.events);
  assert.equal(rows.at(-1).failed, "max_turns");
  assert.equal(rows.flatMap(r => r.events).filter(e => e === "model").length, 10);
  assert.deepEqual(rows.flatMap(r => r.recalled), ["read_dashboard", "read_definition", "read_dashboard"]);
  const settled = load(dir);
  assert.equal(settled.traffic.length, 5);
  assert.equal(settled.entries.filter(e => e.kind === "refund" && e.order === book.request.order).length, 1);
  assert.equal(settled.entries.filter(e => e.day === 5 && e.kind === "ad").length, 1);
});

for (const variant of variants) test(`a conflicting publication invalidates a warm rule and a later one recovers ${JSON.stringify(variant)}`, async t => {
  const dir = temp(t);
  const catalog = lookup(30, ["profit", "returns", "model"]);
  const v1 = resolve(catalog, "profit", 1);
  const r = await run(dir, { ...config, mode: "predictive", ...variant,
    catalog: [...catalog, { ...v1, from: 14, content: "Revenue" }] });
  const daily = trace(dir).filter(x => x.events);
  assert.equal(daily[12].reading.version, 1);
  assert.equal(daily[13].versions.profit, null);
  assert.deepEqual(daily[13].loaded, []);
  assert.equal(daily[13].reading.formula, "unknown");
  assert.equal(daily[13].today.ads, 0);
  assert.equal(daily[14].reading.version, 2);
  assert.equal(r.metric, 29);
});

test("a missing policy counts as a miss and the open request retries when it is published", async t => {
  const dir = temp(t);
  const catalog = lookup(30, ["profit", "returns", "model"]).map(p => p.id === "returns" ? { ...p, from: 6 } : p);
  const r = await run(dir, { ...config, catalog });
  const rows = trace(dir);
  assert.deepEqual([r.caseDays, r.caseRules, r.caseRelations], [2, 1, 2]);
  assert.equal(rows[4].versions.returns, null);
  assert.equal(rows[4].reading.policy, undefined);
  assert.ok(!rows[4].events.includes("refund"));
  assert.equal(rows[5].versions.returns, 1);
  assert.ok(rows[5].events.includes("refund"));
  assert.deepEqual(rows[6].loaded, []);
});

for (const variant of [{}, { transport: "delta", schema: "full" }, { transport: "delta", schema: "reference" }, repair])
test(`revoked grant cannot be revived by approving after restart ${JSON.stringify(variant)}`, async t => {
  const dir = temp(t);
  const pre = processRun(dir, { ...config, ...variant, parkOnDay: 5 });
  if (variant.schema === "reference") assert.ok(pre.transfer.schemaRefs > 0);
  const { ownerKey } = JSON.parse(readFileSync(join(dir, "handoff.json"), "utf8"));
  const store = await SqliteGoalStore.open(join(dir, "goals.db"));
  const ref = { tenantId: "lab", goalId: "shop" };
  try {
    const { grants: [g] } = await store.read(ref, ownerKey);
    await store.revoke(ref, ownerKey, 1, g.host, g.grantSeq);
  } finally { store.close(); }
  const before = load(dir);
  await assert.rejects(run(dir, { ...config, ...variant, resume: true }), /stale_handoff|revoked|unauthorized/);
  assert.deepEqual(load(dir), before);
});

test("forecasts precede dispatch and only the executed choice receives feedback", async t => {
  const dir = temp(t);
  const r = await run(dir, { ...config, mode: "predictive" });
  const rows = trace(dir);
  assert.equal(rows.filter(row => row.type === "forecast").length, config.days);
  for (const [i, p] of rows.entries()) {
    if (p.type !== "forecast") continue;
    const feedback = rows[i + 1], report = rows[i + 2];
    assert.equal(feedback.decisionId, p.decisionId);
    assert.equal(feedback.type, "feedback");
    assert.equal("actualOutcome" in p, false);
    assert.equal(p.action, report.today.ads);
    assert.equal(feedback.actualOutcome, report.today.profit);
    assert.ok(report.events.includes("forecast"));
    if (p.action) assert.ok(report.events.indexOf("forecast") < report.events.indexOf("buy_ad"));
  }
  assert.equal(r.errorsByDay.length, rows.filter(x => typeof x.predictionError === "number").length);
  assert.ok(r.errorsByDay.length < config.days);
  // Order lookup (with case documents), refund and dashboard refresh.
  assert.equal(r.model, 2 * r.days + r.dailyAds.filter(Boolean).length + 3);
  const changed = rows.find(x => x.type === "forecast" && x.day === 15);
  assert.equal(changed.observedState.version, 2);
  assert.equal(changed.observedState.fee, 1);
  const events = rows.find(x => x.day === 15 && x.events).events;
  assert.ok(!events.includes("read_definition"));
  assert.ok(events.indexOf("read_dashboard") >= 0 && events.indexOf("read_dashboard") < events.indexOf("forecast"));
  assert.equal(r.stale + r.wrongAfterResume + r.duplicates, 0);
  assert.equal(r.accepted, check(load(dir)).pass);
});

test("same seed reproduces payments and strategy, a losing forecast and a runtime failure remain visible", async t => {
  const dir = temp(t), other = temp(t);
  const d = { ...config, mode: "predictive" };
  const predictive = await run(dir, d);
  const repeat = await run(other, d);
  assert.deepEqual(predictive.dailyAds, repeat.dailyAds);
  assert.deepEqual(predictive.errorsByDay, repeat.errorsByDay);
  assert.deepEqual(load(dir).entries, load(other).entries);
  const state = await run(temp(t), config);
  const delta = predictive.profit - state.profit;
  assert.ok(delta <= 0);
  const report = summarize([{ ...state, ms: 1 }, { ...predictive, ms: 1 },
    { mode: "predictive", seed: 2, failure: "injected_error", ms: 1 }]);
  assert.ok(report.includes(delta.toFixed(2) + " | 0/0/1"));
  assert.ok(report.includes("predictive | 2 | 1 | 2"));
  assert.ok(report.includes("injected_error"));
});

test("CLI never chooses a provider just because credentials or an endpoint exist", () => {
  const stdout = execFileSync(process.execPath, ["dist/demo.js", "--days", "1"], {
    env: { ...process.env, DS_API_KEY: "test-only", DS_BASE_URL: "http://localhost:1", DS_MODEL: "offline" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(stdout, /real: false/);
  assert.doesNotMatch(stdout, /test-only/);
});

test("read_result reads the tail of a big result, in an ordinary Runtime and under this mandate", async t => {
  const big = tool({ name: "ontology_search", description: "raw fixture without preview limit",
    trustTier: "mcp_external", sideEffect: "read_only", execute: (_, ctx) => {
      ctx.markTainted();
      return "a".repeat(9000) + "tail";
    } });
  const replay = () => new ReplayProvider([propose(call("raw", "ontology_search")),
    propose(call("page", "read_result", { call_id: "raw", offset: 9000, limit: 4 })), { content: "done" }]);
  const model = replay();
  const storage = openLocalStorage(temp(t));
  try {
    const out = await createRuntime(storage).run({ model, tools: [big], maxTurns: 4 }, "lookup");
    assert.equal(out.status, "completed");
    assert.match(model.recordedRequests.at(-1).turns.at(-1).content, /tail/);
  } finally { storage.close(); }

  const delegated = replay();
  await run(temp(t), { ...config, days: 1, model: delegated, remote: [big] });
  assert.ok(delegated.recordedRequests[1].tools.some(t => t.name === "read_result"));
  const page = delegated.recordedRequests.at(-1).turns.at(-1);
  assert.ok(!page.is_error);
  assert.match(page.content, /tail/);
  // The terms can grant a kernel tool; without an entry only read_result is allowed.
  const policy = authority({ owner: "lab", intent: "read", criteria: ["paid"], checkerVersion: "v1",
    signOff: "automatic", authority: { tools: { ontology_search: "allow", read_result: "allow" } },
    budget: { attempts: 1 } }, [big]);
  assert.equal(policy.default_action, "deny");
  const action = name => policy.rules.find(r => r.tool_pattern === name)?.action ?? policy.default_action;
  assert.equal(action("read_result"), "allow");
  assert.equal(action("skill"), "deny");
});
