import test from "node:test";
import assert from "node:assert/strict";
import { dashboardKnowledge, interpret, knowledge, lookup, observed, resolve, versions } from "../dist/ontology.js";
import { begin, buy, check, close, dashboard, order, refund, revision, totals } from "../dist/world.js";
import { forecast } from "../dist/prediction.js";

function open() {
  const book = { seed: 7, day: 0, days: 30, entries: [], traffic: [] };
  begin(book);
  return book;
}
const sale = { kind: "sale", id: "paid", usd: 12, by: "platform", day: 1 };

test("version checks reveal only effective published metadata, never drafts, text or future changes", () => {
  const early = versions(14);
  assert.deepEqual(early, { profit: 1, returns: 1, model: 1 });
  assert.deepEqual(versions(15), { ...early, profit: 2 });
  assert.deepEqual(versions(15, []), { profit: null, returns: null, model: null });
  const metadata = { id: "profit", from: 1, version: 1, status: "Published",
    get content() { throw Error("read body during version check"); } };
  assert.equal(versions(14, [metadata]).profit, 1);
  assert.equal(versions(14, [metadata, metadata]).profit, null);
});

test("profit is delivered on the first read and version changes, without touching case text", () => {
  const catalog = lookup(30, ["profit", "returns", "model"]).map(p =>
    p.id === "profit" ? p : { ...p, get content() { throw Error("read case text"); } });
  const view = dashboardKnowledge(catalog);
  let taints = 0;
  const read = day => view(day, () => taints++);
  const early = read(1);
  assert.equal(early.profitDefinition.version, 1);
  assert.deepEqual(read(1), { versions: early.versions });
  assert.deepEqual(read(14), { versions: early.versions });
  const changed = read(15);
  assert.equal(changed.profitDefinition.version, 2);
  assert.equal(changed.profitDefinition.from, 15);
  assert.equal(changed.profitDefinition.fee, 1);
  assert.match(changed.profitDefinition.scope, /不追溯/);
  assert.deepEqual(read(16), { versions: changed.versions });
  assert.equal(taints, 2);
  assert.deepEqual(dashboardKnowledge(catalog)(16, () => {}), changed);
  catalog.push({ id: "returns", status: "Published", version: 2, from: 17,
    get content() { throw Error("read changed case text"); } });
  assert.deepEqual(read(17).profitDefinition, changed.profitDefinition);
  assert.ok(!("profitDefinition" in read(18)));
});

test("an inline definition can survive a same-day refresh, never a restart or a mismatched version", () => {
  const read = dashboardKnowledge();
  const snapshot = data => ({ tool_name: "read_dashboard", content: JSON.stringify({ day: 14, ...data }) });
  const first = read(14, () => {}), later = read(14, () => {});
  const results = [snapshot(later), snapshot(first)];
  assert.deepEqual(observed(results, false).rule, JSON.parse(results[1].content).profitDefinition);
  assert.equal(observed(results, true).rule, undefined);
  assert.throws(() => observed([snapshot({ ...first, versions: versions(15) })], false), /invalid_profit_definition/);
  assert.throws(() => observed([snapshot(read(15, () => {}))], false), /invalid_profit_definition/);
});

test("a dashboard refresh can reuse documents only for unchanged versions in the same process", () => {
  const snapshot = versions => ({ tool_name: "read_dashboard", content: JSON.stringify({ versions }) });
  const original = versions(5);
  const pages = lookup(5, ["returns", "model"]);
  const prior = [{ tool_name: "read_definition", content: JSON.stringify(pages) }, snapshot(original)];
  const refresh = (current, cold = false) => observed([snapshot(current), ...prior], cold);
  assert.deepEqual(refresh(original).found, pages);
  for (const id of Object.keys(original)) {
    assert.equal(refresh({ ...original, [id]: 2 }).requested, false);
    assert.equal(refresh({ ...original, [id]: null }).requested, false);
  }
  assert.equal(refresh(original, true).requested, false);
  assert.throws(() => refresh(undefined), /versions_unavailable/);
});

test("selective knowledge tool returns provenance, no future version, and marks untrusted results", async () => {
  let tainted = false;
  const tool = knowledge(14);
  const pages = await tool.execute({ ids: ["profit"], day: 30 }, { markTainted() { tainted = true; } });
  assert.ok(pages.every(p => p.id === "profit" && p.from <= 14 && p.source));
  assert.equal(tainted, true);
  assert.equal(resolve(pages, "profit", 14).version, 1);
  assert.deepEqual(lookup(30, ["unknown"]), []);
  await assert.rejects(tool.execute({ ids: [1] }, {}), /invalid_ids/);
});

test("newest published rule wins over draft, snippet and expired rule, unresolved ties stay unknown", () => {
  const pages = lookup(15, ["profit"]);
  const latest = resolve(pages, "profit", 15);
  assert.equal(latest.version, 2);
  assert.equal(resolve(pages, "profit", 14).version, 1);
  const d = { ...dashboard(open()), day: 15 };
  assert.equal(interpret(d, pages).conflict, "resolved");
  const tie = interpret(d, [...pages, { ...latest, content: "Revenue - Ads" }]);
  assert.equal(tie.conflict, "uncertain");
  assert.equal(tie.formula, "unknown");
  assert.equal(forecast(d, tie).action, 0);
});

test("pending requests are separate from paid refunds, ad spend and profit", () => {
  const b = open();
  b.entries.push(sale);
  b.request = { order: sale.id, usd: 12 };
  buy(b, 1, revision(b));
  assert.deepEqual(totals(b.entries), { revenue: 12, refunds: 0, ads: 1, fees: 0, profit: 11 });
  refund(b, sale.id, 12, "agent", "case");
  assert.equal(totals(b.entries).profit, -1);
  assert.equal(dashboard(b).pending, null);
  assert.equal(check(b).profit, -1);
});

test("fee effective day is prospective even if an old order is refunded later", () => {
  const b = open();
  for (;;) {
    close(b);
    if (b.day === 30) break;
    begin(b);
  }
  const fees = b.entries.filter(e => e.kind === "fee");
  assert.ok(fees.length);
  assert.deepEqual(fees.map(f => f.order), b.entries.filter(e => e.kind === "sale" && e.day >= 15).map(s => s.id));
  assert.ok(fees.every(f => f.usd === 1 && f.day >= 15));
});

test("no payment, no refund, and cumulative refunds are capped", () => {
  const b = open();
  b.entries.push(sale, { ...sale, id: "unpaid", usd: 0 });
  assert.throws(() => refund(b, "absent", 1, "agent"), /unknown_order/);
  assert.throws(() => refund(b, "unpaid", 1, "agent"), /unpaid/);
  refund(b, sale.id, 8, "operator", "part");
  assert.throws(() => refund(b, sale.id, 5, "operator"), /refund_exceeds_payment/);
  assert.throws(() => refund(b, sale.id, 2, "operator", "part"), /duplicate_refund/);
  refund(b, sale.id, 4, "operator");
  assert.throws(() => refund(b, sale.id, 1, "agent"), /already_refunded/);
  assert.equal(order(b, "paid").refunded, 12);
});

test("stale revision and duplicate ad rejected, night settlement idempotent", () => {
  const b = open(), old = dashboard(b);
  b.entries.push(sale);
  assert.throws(() => buy(b, 3, old.rev), /stale_dashboard/);
  buy(b, 3, revision(b));
  assert.throws(() => buy(b, 3, revision(b)), /already_advertised/);
  close(b);
  const copy = structuredClone(b);
  close(b);
  assert.deepEqual(b, copy);
  assert.throws(() => buy(b, 1, revision(b)), /closed/);
});

test("budget excludes unaffordable choices, including a very profitable ad", () => {
  const b = open();
  b.entries.push({ kind: "ad", day: 0, id: "spent", by: "agent", usd: 50 });
  const d = dashboard(b);
  const p = forecast(d, { version: 1 });
  assert.deepEqual(p.candidates.map(c => c.usd), [0]);
  assert.throws(() => buy(b, 1, d.rev), /budget_exhausted/);
});

test("cold start is unknown, filtered future observations and extra fields do not affect the forecast", () => {
  const d = dashboard(open());
  const p = forecast(d, { version: 1 });
  assert.equal(p.action, 0);
  assert.equal(p.expectedOutcome, null);
  assert.equal(p.sampleCount, 0);
  assert.equal("seed" in d, false);
  const extra = { ...d, seed: 999, recent: [{ day: d.day, orders: 900 }, { day: 24, paid: 10000 }] };
  assert.deepEqual(forecast(extra, { version: 1 }), p);
});

test("feedback changes estimates and selection, cost is charged once", () => {
  const d = { ...dashboard(open()), day: 10 };
  const sample = { organic: 40, paid: 60, ads: 3, orders: 2, revenue: 24, refunds: 0 };
  d.recent = [7,8,9].map(day => ({ ...sample, day }));
  const rich = forecast(d, { version: 1 });
  assert.equal(rich.action, 3);
  assert.equal(rich.expectedOutcome, 21);
  d.recent.forEach(t => { t.paid = 1; });
  assert.equal(forecast(d, { version: 1 }).action, 0);
  d.allowed = [d.allowed[0]];
  assert.equal(forecast(d, { version: 1 }).candidates.length, 1);
});

test("only closed, paid receipts are evidence, no plan or high forecast can settle the goal", () => {
  const b = open();
  b.days = 1;
  b.expectedOutcome = 10000;
  close(b);
  const proof = check(b);
  assert.equal(proof.pass, false);
  assert.deepEqual(JSON.parse(proof.evidence).entries, b.entries);
  assert.doesNotMatch(proof.evidence.toString(), /expectedOutcome/);
});

test("extra observations do not consume randomness", () => {
  const a = open(), b = open();
  for (let i = 0; i < 5; i++) {
    dashboard(a); dashboard(a);
    close(a); close(b);
    begin(a); begin(b);
  }
  assert.deepEqual(a,b);
});
