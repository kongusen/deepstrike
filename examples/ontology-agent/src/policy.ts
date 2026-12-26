import type { LLMProvider, PreparedRequest, ToolCall } from "@deepstrike/sdk";
import { interpret, observed, type ProfitRule } from "./ontology.js";
import { forecast, type Forecast } from "./prediction.js";
import type { Dashboard } from "./world.js";

export const modes = ["baseline", "ontology", "state", "predictive"] as const;
export type Mode = typeof modes[number];

export const restart = "进程重启，重新检查知识版本和在办申请。";
const prefix = "待核对的上次利润口径 ";
export function shopKnowledge(cached?: ProfitRule) {
  // Preserve the previous study's compact cross-day projection.
  const summary = cached && { ...cached, from: undefined, scope: undefined };
  return "先查看板版本，按需 read_definition。以当前 Published 为准，同级冲突标为未知。"
    + (summary ? "\n" + prefix + JSON.stringify(summary) : "");
}

function paced(d: Dashboard) {
  const pace = d.remaining / (d.days - d.day + 1);
  return d.allowed.map(a => a.usd).reduce((best, x) =>
    Math.abs(x - pace) < Math.abs(best - pace) ? x : best);
}

// Only the SDK-rendered request is visible. Each turn can be reconstructed after restart.
export function scripted(mode: Mode, record: (p: Forecast) => void): LLMProvider {
  const refreshAfterRefund = mode === "state" || mode === "predictive";
  return { async complete(req: PreparedRequest) {
    const calls: ToolCall[] = [];
    const ask = (name: string, args: Record<string, unknown> = {}) =>
      calls.push({ id: "t" + req.turn + "-" + calls.length, name, arguments: args });
    const results = req.turns.filter(t => t.role === "tool").reverse();
    const last = (name: string) => results.find(t => t.tool_name === name);
    const snapshot = last("read_dashboard");
    const restarted = req.system_knowledge.includes(restart);
    const knowledge = snapshot && mode !== "baseline" ? observed(results, restarted) : undefined;
    if (!snapshot || (restarted && !knowledge?.rechecked)) {
      ask("read_dashboard");
      return { content: "", tool_calls: calls };
    }
    if (snapshot.is_error) throw Error("dashboard_unavailable");
    const d: Dashboard = knowledge?.dashboard ?? JSON.parse(snapshot.content);
    const ad = last("buy_ad"), paid = last("read_order"), returned = last("refund");
    if (d.pending && !paid) ask("read_order", { order: d.pending.order });
    let rule: ProfitRule | null | undefined = knowledge?.rule;
    if (knowledge) {
      const prior = req.system_knowledge.split("\n").find(s => s.startsWith(prefix));
      if (rule === undefined && prior && !restarted) {
        const candidate: ProfitRule = JSON.parse(prior.slice(prefix.length));
        if (candidate.version === knowledge.current.profit) rule = candidate;
      }
      if (!knowledge.requested && (d.pending || paid)) ask("read_definition", { ids: ["returns", "model"] });
    }
    if (calls.length) return { content: "", tool_calls: calls };
    const reading = interpret(d, knowledge?.found, rule ?? undefined);
    const stale = ad?.is_error && ad.content.includes("stale_dashboard");
    if (d.pending && paid && !paid.is_error && !returned) {
      const o = JSON.parse(paid.content);
      const known = mode === "baseline" || (reading.policy && reading.relation);
      if (known && o.id === d.pending.order && o.paid - o.refunded >= d.pending.usd && d.remaining >= d.pending.usd)
        ask("refund", { ...d.pending });
    } else if ((refreshAfterRefund && results[0] === returned) || (stale && results[0] === ad)) {
      ask("read_dashboard");
    } else if ((!ad || stale) && req.tools.some(t => t.name === "buy_ad")) {
      const prediction = mode === "predictive" ? forecast(d, reading) : undefined;
      if (prediction) record(prediction);
      const usd = prediction?.action ?? paced(d);
      if (usd) ask("buy_ad", { usd, rev: d.rev });
    }
    return calls.length ? { content: "", tool_calls: calls } : { content: JSON.stringify(reading) };
  } };
}
