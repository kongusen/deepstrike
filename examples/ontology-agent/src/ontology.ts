import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { tool, ToolError, type TurnMessage } from "@deepstrike/sdk";
import type { Dashboard } from "./world.js";

export interface Page {
  id: string; title: string; content: string; status: "Published" | "Draft" | "Snippet";
  source: string; version: number; from: number; fee?: number; scope?: string;
}
const pages: Page[] = JSON.parse(readFileSync(new URL("../fixtures/ontology.json", import.meta.url), "utf8"));
export function lookup(day: number, ids: string[], catalog = pages) {
  return catalog.filter(p => p.from <= day && ids.includes(p.id));
}

function latest(found: Page[], id: string, day: number) {
  const published = found.filter(p => p.id === id && p.status === "Published" && p.from <= day);
  const version = Math.max(...published.map(p => p.version));
  return published.filter(p => p.version === version);
}

// Only publication metadata crosses this boundary. A tie forces a fresh resolution.
export function versions(day: number, catalog = pages) {
  const version = (id: string) => {
    const current = latest(catalog, id, day);
    return current.length === 1 ? current[0].version : null;
  };
  return { profit: version("profit"), returns: version("returns"), model: version("model") };
}

// One reader per shop and process. The scoring host's own dashboard() calls
// must never advance this cursor. History is a diagnostic control only.
export function dashboardKnowledge(catalog = pages, history = false) {
  let previous: ReturnType<typeof versions> | undefined;
  return (day: number, markTainted: () => void) => {
    const current = versions(day, catalog);
    if (isDeepStrictEqual(previous, current)) return { versions: current };
    const candidates = lookup(day, ["profit"], catalog);
    if (candidates.some(p => p.status !== "Published")) markTainted();
    previous = current;
    if (current.profit === null) return { versions: current, profitDefinition: null };
    return { versions: current, profitDefinition: history ? candidates : profitRule(day, candidates) };
  };
}

export function knowledge(day: number, catalog = pages) {
  return tool({ name: "read_definition", description: "查当日生效及历史资料。可查 profit、payments、returns、model、notice。",
    parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
    sideEffect: "read_only", execute({ ids }, ctx) {
      if (!Array.isArray(ids) || !ids.every(x => typeof x === "string")) throw new ToolError("invalid_ids");
      const found = lookup(day, ids, catalog);
      if (found.some(p => p.status !== "Published")) ctx.markTainted?.();
      return found;
    } });
}

// Newest first. An ordinary business refresh can reuse this day's documents if
// their publication versions still match. A new process must fetch them again.
export function observed(results: Extract<TurnMessage, { role: "tool" }>[], restarted: boolean) {
  const snapshots = results.filter(t => t.tool_name === "read_dashboard");
  const latest = snapshots[0];
  if (!latest || latest.is_error) throw Error("dashboard_unavailable");
  type View = Dashboard & { versions: ReturnType<typeof versions>; profitDefinition?: ProfitDefinition | Page[] | null };
  const dashboard: View = JSON.parse(latest.content);
  const current = dashboard.versions;
  if (!current) throw Error("versions_unavailable");
  // A second dashboard in the same dispatch may carry only the unchanged versions.
  let inline = dashboard.profitDefinition;
  for (let i = 1; inline === undefined && i < snapshots.length && !restarted; i++) {
    const earlier: View = JSON.parse(snapshots[i].content);
    if (!isDeepStrictEqual(earlier.versions, current)) break;
    inline = earlier.profitDefinition;
  }
  const rule = Array.isArray(inline) ? profitRule(dashboard.day, inline) : inline;
  if (rule && (rule.version !== current.profit || rule.from > dashboard.day)) throw Error("invalid_profit_definition");
  let detail = results.find(t => t.tool_name === "read_definition");
  if (detail && results.indexOf(detail) > results.indexOf(latest)) {
    const prior = results.slice(results.indexOf(detail)).find(t => t.tool_name === "read_dashboard");
    const before = prior && JSON.parse(prior.content).versions;
    if (restarted || !isDeepStrictEqual(before, current)) detail = undefined;
  }
  if (detail?.is_error) throw Error("definition_unavailable");
  const found: Page[] = detail ? JSON.parse(detail.content) : [];
  return { dashboard, current, rule, found, requested: !!detail, rechecked: snapshots.length > 1 };
}

// Scripted source selection, not natural language inference. Version numbers are local to a page.
export function resolve(found: Page[], id: string, day: number) {
  const current = latest(found, id, day);
  if (!current.length || current.some(p => p.content !== current[0].content || p.fee !== current[0].fee)) return;
  return current[0];
}

export function profitRule(day: number, found: Page[]) {
  const rule = resolve(found, "profit", day);
  if (!rule) return;
  return { formula: rule.content, source: rule.source, version: rule.version, fee: rule.fee,
    conflict: found.some(p => p.id === "profit" && p.content !== rule.content) ? "resolved" : "absent",
    from: rule.from, scope: rule.scope };
}
export type ProfitDefinition = NonNullable<ReturnType<typeof profitRule>>;
export type ProfitRule = Omit<ProfitDefinition, "from" | "scope">;

// An empty lookup must stay unknown. Only the baseline (no knowledge tool) may infer.
export function interpret(d: Dashboard, found?: Page[], cached?: ProfitRule) {
  const published = (id: string) => found && resolve(found, id, d.day);
  const rule = cached ?? (found && profitRule(d.day, found));
  const { revenue, ads, fees, refunds, profit } = d.totals;
  const costs = Object.entries({ Refunds: refunds, Ads: ads, PlatformFees: fees }).filter(([, x]) => x > 0);
  const balances = revenue - costs.reduce((sum, [, x]) => sum + x, 0) === profit;
  const inferred = !found && balances && costs.length
    ? ["Revenue", ...costs.map(([name]) => name)].join(" - ") : undefined;
  return { formula: rule?.formula ?? inferred ?? "unknown", source: rule?.source ?? (inferred ? "dashboard" : "unknown"),
    version: rule?.version, fee: rule?.fee, policy: published("returns")?.content,
    relation: published("model")?.content.split(". ").find(x => x.startsWith("Refund ")),
    conflict: rule?.conflict ?? (found ? "uncertain" : "absent") };
}
export type Reading = ReturnType<typeof interpret>;
