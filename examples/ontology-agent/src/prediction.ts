import type { Dashboard } from "./world.js";
import type { Reading } from "./ontology.js";

const round = (x: number) => Math.round(x * 100) / 100;

// No book, environment schedule or seed. Use only already settled days and today's visible charges.
export function forecast(d: Dashboard, rule: Reading) {
  const days = d.recent.filter(t => t.day < d.day).slice(-5);
  const sampleCount = days.length;
  const sum = (k: "organic" | "paid" | "ads" | "orders" | "refunds" | "revenue") =>
    days.reduce((n, t) => n + t[k], 0);
  const visits = sum("organic") + sum("paid");
  const paidDays = days.filter(t => t.ads > 0).length;
  const observedState = {
    rev: d.rev, price: d.price, remaining: d.remaining, daysLeft: d.days - d.day + 1, gap: d.target - d.totals.profit,
    organic: sampleCount ? sum("organic") / sampleCount : null,
    perDollar: sum("ads") ? sum("paid") / sum("ads") : null,
    conversion: visits ? sum("orders") / visits : null,
    refundRate: sum("revenue") ? Math.min(1, sum("refunds") / sum("revenue")) : null,
    booked: d.today.profit, fee: rule.fee ?? 0, version: rule.version, paidDays,
  };
  const s = observedState;
  const uncertainty = !visits || !rule.version ? "unknown" : paidDays < 2 || sampleCount < 3 ? "high" : "rolling";
  // A conservative return prior when no sales have settled. Unknown reach is never a numeric forecast.
  const unit = (s.conversion ?? 0) * (s.price * (1 - (s.refundRate ?? 0.2)) - s.fee);
  const candidates = d.allowed.filter(a => a.usd <= d.remaining).map(({ usd, approval }) => {
    const known = uncertainty !== "unknown" && (!usd || s.perDollar !== null);
    const lift = usd * (s.perDollar ?? 0) * unit;
    const net = s.booked + (s.organic ?? 0) * unit + lift - usd;
    // Discount uncertain incremental sales. The ad price has already been charged once.
    const risk = Math.max(0, lift) * (uncertainty === "high" ? 0.4 : 0.15);
    return { usd, approval, expectedOutcome: known ? round(net) : null, score: known ? round(net - risk) : null };
  });
  const noop = candidates.find(a => !a.usd)!;
  // Pace the limited bankroll. Leave room for information from later days.
  const pace = s.remaining / s.daysLeft;
  const limit = s.daysLeft === 1 ? s.remaining : Math.min(s.remaining - 1, Math.max(1, 2 * pace));
  let choice = noop;
  if (s.gap > 0 && uncertainty !== "unknown") {
    for (const a of candidates) {
      if (a.usd <= limit && a.score !== null && a.score > choice.score!) choice = a;
    }
    if (!paidDays && limit >= 1) choice = candidates.find(a => a.usd === 1) ?? noop;
  }
  return { decisionId: "ad-" + d.rev, day: d.day, observedState, candidates, action: choice.usd,
    expectedOutcome: choice.expectedOutcome, predictionHorizon: "today-close", sampleCount, uncertainty };
}
export type Forecast = ReturnType<typeof forecast>;
