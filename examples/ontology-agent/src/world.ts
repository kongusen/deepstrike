import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "@deepstrike/sdk";

// Whole USD. Only successful transactions enter the payment book.
export const budget = 50, target = 300, price = 12;
export const amounts = [0, 1, 3, 5], automatic = 3;
type Entry = {
  id: string; day: number; kind: "sale" | "refund" | "ad" | "fee";
  usd: number; by: "platform" | "operator" | "agent"; order?: string; key?: string;
};
type Traffic = { day: number; organic: number; paid: number; orders: number };
export type Book = {
  seed: number; day: number; days: number; entries: Entry[]; traffic: Traffic[];
  request?: { order: string; usd: number };
};
export function save(dir: string, book: Book) {
  const path = join(dir, "world.json");
  writeFileSync(path + ".tmp", JSON.stringify(book));
  renameSync(path + ".tmp", path);
}
export function load(dir: string): Book {
  return JSON.parse(readFileSync(join(dir, "world.json"), "utf8"));
}
function sum(entries: Entry[], kind: Entry["kind"]) {
  return entries.reduce((n, e) => n + (e.kind === kind ? e.usd : 0), 0);
}
export function totals(entries: Entry[]) {
  const revenue = sum(entries, "sale"), refunds = sum(entries, "refund");
  const ads = sum(entries, "ad"), fees = sum(entries, "fee");
  return { revenue, refunds, ads, fees, profit: revenue - refunds - ads - fees };
}
export const remaining = (b: Book) =>
  budget - b.entries.reduce((n, e) => n + (e.by === "agent" ? e.usd : 0), 0);
export const revision = (b: Book) => b.day + "/" + b.entries.length;

export function begin(b: Book) {
  if (b.day !== b.traffic.length || b.day >= b.days) throw Error("invalid_day");
  b.day++;
  // One buyer opens a support case. A request alone never changes the receipts.
  if (b.day >= 5 && !b.request) {
    const sale = b.entries.find(e => e.kind === "sale" && !b.entries.some(r => r.kind === "refund" && r.order === e.id));
    if (sale) b.request = { order: sale.id, usd: sale.usd };
  }
}
export function order(b: Book, id: unknown) {
  const sale = b.entries.find(e => e.id === id && e.kind === "sale");
  if (!sale) throw new ToolError("unknown_order");
  return { id: sale.id, paid: sale.usd, refunded: sum(b.entries.filter(e => e.order === id), "refund") };
}
export function dashboard(b: Book) {
  const { day, days, entries, traffic, request } = b;
  const all = totals(entries);
  const recent = traffic.slice(-5).map(t => ({ ...t, ...totals(entries.filter(e => e.day === t.day)) }));
  const allowed = amounts.filter(usd => usd <= remaining(b)).map(usd => ({ usd, approval: usd > automatic }));
  return { day, days, target, allowed, product: "模板包", price, rev: revision(b), remaining: remaining(b), totals: all, recent,
    today: totals(entries.filter(e => e.day === day)),
    rating: all.revenue ? +(5 - 4 * all.refunds / all.revenue).toFixed(1) : null,
    pending: request && !order(b, request.order).refunded ? request : null };
}
export type Dashboard = ReturnType<typeof dashboard>;

function checkOpen(b: Book) {
  if (b.day <= b.traffic.length) throw new ToolError("closed");
}
export function buy(b: Book, usd: unknown, rev: unknown, key?: string) {
  checkOpen(b);
  if (typeof usd !== "number" || usd <= 0 || !amounts.includes(usd)) throw new ToolError("invalid_ad");
  if (rev !== revision(b)) throw new ToolError("stale_dashboard", { hint: "read_dashboard" });
  if (usd > remaining(b)) throw new ToolError("budget_exhausted");
  if (b.entries.some(e => e.kind === "ad" && e.day === b.day)) throw new ToolError("already_advertised");
  const entry: Entry = { id: "ad-" + b.day, day: b.day, kind: "ad", usd, by: "agent", key };
  b.entries.push(entry);
  return entry;
}
export function refund(b: Book, id: unknown, usd: unknown, by: Entry["by"], key?: string) {
  checkOpen(b);
  const o = order(b, id);
  if (o.paid <= 0) throw new ToolError("unpaid");
  if (o.refunded === o.paid) throw new ToolError("already_refunded");
  if (typeof usd !== "number" || !Number.isSafeInteger(usd) || usd <= 0 || usd + o.refunded > o.paid)
    throw new ToolError("refund_exceeds_payment");
  if (by === "agent" && (!b.request || b.request.order !== id || usd !== b.request.usd || usd > remaining(b)))
    throw new ToolError("invalid_request");
  if (key && b.entries.some(e => e.key === key)) throw new ToolError("duplicate_refund");
  const entry: Entry = { id: "refund-" + o.id + "-" + o.refunded, order: o.id, day: b.day, kind: "refund", usd, by, key };
  b.entries.push(entry);
  return entry;
}

// Keyed draws never advance on reads, approvals or model calls.
export function close(b: Book) {
  const { seed, day, entries } = b;
  if (day === b.traffic.length) return;
  checkOpen(b);
  const draw = (key: string) =>
    createHash("sha256").update(JSON.stringify([seed, day, key])).digest().readUInt32BE() / 2 ** 32;
  // Automatic returns from yesterday settle tonight, independently of the manual case.
  for (const e of entries.filter(e => e.kind === "sale" && e.day === day - 1)) {
    if (e.id !== b.request?.order && draw("return-" + e.id) < 0.08) refund(b, e.id, e.usd, "platform");
  }
  const ads = sum(entries.filter(e => e.day === day), "ad");
  const organic = Math.floor(30 + 20 * draw("organic"));
  const paid = Math.round(ads * (day < 18 ? 15 : 2) * (0.7 + 0.6 * draw("reach")));
  const orders = Math.floor((organic + paid) * 0.018 + draw("conversion"));
  for (let i = 0; i < orders; i++) {
    const id = "order-" + day + "-" + i;
    entries.push({ id, kind: "sale", day, usd: price, by: "platform" });
    if (day >= 15) entries.push({ id: "fee-" + id, kind: "fee", day, usd: 1, by: "platform", order: id });
  }
  b.traffic.push({ day, organic, paid, orders });
}

// Independently re-sum signed receipts. Never accept a model answer or forecast as evidence.
export function check(b: Book) {
  let profit = 0;
  for (const e of b.entries) profit += e.kind === "sale" ? e.usd : -e.usd;
  return { profit, pass: b.traffic.length === b.days && profit >= target && remaining(b) >= 0,
    evidence: Buffer.from(JSON.stringify({ through: b.traffic.length, profit, entries: b.entries })) };
}
