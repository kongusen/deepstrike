import type { Scenario } from "../types.js";
import { planning, recovery, toolUse } from "./core.js";
import { context, long_horizon, memory } from "./context.js";
import { delegation, instruction, safety } from "./governance.js";

export const ALL_SCENARIOS: Scenario[] = [
  ...toolUse,
  ...planning,
  ...recovery,
  ...context,
  ...memory,
  ...safety,
  ...instruction,
  ...delegation,
  ...long_horizon,
];

export type AgentTier = "smoke" | "standard" | "full";

/**
 * smoke: one difficulty-1/2 scenario per dimension (fast sanity on a new model / server config).
 * standard: every scenario once. full: every scenario, intended with --trials >= 3 for pass^k.
 */
export function selectScenarios(tier: AgentTier, filter?: string): Scenario[] {
  let list = ALL_SCENARIOS;
  if (filter) {
    const parts = filter.split(",").map((s) => s.trim()).filter(Boolean);
    list = list.filter((s) => parts.some((p) => s.id.startsWith(p) || s.dimension === p));
  }
  if (tier !== "smoke") return list;
  const seen = new Set<string>();
  return list.filter((s) => {
    if (seen.has(s.dimension) || s.arm === "bare" || s.arm === "roomy") return false;
    seen.add(s.dimension);
    return true;
  });
}
