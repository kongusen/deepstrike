import { admit, gap } from "@deepstrike/sdk/goals";
import type { CheckResult, GoalState } from "./ledger.js";
import type { Criterion, GoalSpec } from "./rules.js";

const permissions = {
  artifacts: "registries:read",
  website: "website:read",
  smoke: "sandbox:smoke",
} as const;

type Checks = Partial<Record<Criterion, CheckResult>>;
export type Executor = "primary" | "reviewer";
export type Route = "batch" | "serial" | "sandbox";
export type { Execution } from "@deepstrike/sdk/goals";

// A candidate covers one independently leased gap. Only the owner can grant a
// reviewer. The plan contains neither executable code nor mutable budget limits.
export function propose(goal: GoalSpec, checks: Checks, id: Criterion, attempt: number) {
  const previous = checks[id];
  if (previous?.verdict === "pass") throw new Error("Criterion already accepted");
  if (id === "smoke" && checks.artifacts?.verdict !== "pass") throw new Error("Missing accepted package evidence");
  const proposal = gap(goal, checks, id, attempt);
  const route: Route = id === "smoke" ? "sandbox" : previous ? "serial" : "batch";
  const executor: Executor = route === "serial" && goal.limits?.allowReviewer === true ? "reviewer" : "primary";
  return { ...proposal, route, executor, permission: permissions[id] };
}

export function planFor(goal: GoalSpec, checks: Checks, id: Criterion, attempt: number, charge: number) {
  return admit(goal, propose(goal, checks, id, attempt), charge);
}

export type Plan = ReturnType<typeof planFor>;

// Preview follows the same reservation order as the dispatcher. Reading it never
// spends a unit or creates an Inbox entry. Admission is recomputed under the lock.
export function preview(state: GoalState) {
  if (state.status !== "waiting") return [];
  const { spec, checks, pending, used } = state;
  const available = (spec.limits?.budget ?? Infinity) - used;
  let free = available - pending.filter(item => item.sent).length;
  return pending.map(job => {
    let blocked: string | undefined;
    if (job.due >= (spec.limits?.deadline ?? Infinity)) blocked = "已超出截止时间，不派发";
    else if (available <= 0 || (!job.sent && free <= 0)) blocked = "无可用预算";
    else if (!job.sent) free--;
    return { ...propose(spec, checks, job.criterion, job.attempt), attemptId: job.id, due: job.due, blocked };
  });
}
