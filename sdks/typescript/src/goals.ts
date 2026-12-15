/** Optional application-level goal contracts, verified evidence and gap planning. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BlobStore } from "./native.js";
export * as GoalRuntime from "./goal_runtime.js";
export { replayGoal } from "./native.js";

/** Integer deltas from a completed attempt. Cost uses one application-defined currency per goal. */
export type GoalUsage = { tokens: number; toolCalls: number; durationMs: number; costMicros: number };
export type GoalCycle = { revision: number; round: number; observation: number };
export type GoalPolicy = { requireApproval: boolean; budget?: number; deadline?: number };
export type GoalAction<C extends string = string> =
  | { type: "started" | "abandoned"; criterion: C; charge: number }
  | { type: "checked"; criterion: C; charge: number; verdict: Decision["verdict"]; sha256: string; usage?: GoalUsage }
  | { type: "invalidated"; criterion: C; sha256: string }
  | { type: "approved"; actor: string }
  | { type: "observed"; actor: string; newRound: boolean }
  | { type: "revised"; actor: string; policy: GoalPolicy }
  | { type: "cancelled" | "blocked" | "tick" };
export interface GoalEvent<C extends string = string> {
  id: string;
  goalId: string;
  version: number;
  at: number;
  action: GoalAction<C>;
}

export interface GoalReplay<C extends string = string> {
  schema: 1;
  goalId: string;
  owner: string;
  criteria: readonly C[];
  policy: GoalPolicy;
  events: readonly GoalEvent<C>[];
}

export interface GoalProjection<C extends string = string> {
  goalId: string;
  version: number;
  status: "waiting" | "blocked" | "awaiting_approval" | "accepted" | "cancelled" | "expired" | "budget_exhausted";
  used: number;
  usage?: GoalUsage;
  cycle?: GoalCycle;
  remaining: C[];
  passed: Partial<Record<C, string>>;
  inFlight: Partial<Record<C, number>>;
  duplicates: number;
  late: number;
}

export interface Limits {
  budget?: number;
  maxAttempts?: number;
  deadline?: number;
}

export interface GoalContract<T, C extends string, L extends Limits = Limits> {
  goalId: string;
  version: number;
  owner: string;
  target: T;
  criteria: readonly C[];
  checkerVersion: string;
  limits?: L;
}
type Goal<C extends string = string> = GoalContract<unknown, C>;
export type Decision = { verdict: "pass" | "fail" | "unknown"; reason: string };
export type Evidence = Awaited<ReturnType<BlobStore["put"]>>;
export type Execution = { graphId: string; status: "completed" | "failed"; failedNode?: string; usage?: GoalUsage };
export type CheckResult<C extends string> = Decision & {
  type: "checked";
  goalId: string;
  goalVersion: number;
  criterionId: C;
  attemptId: string;
  checkerVersion: string;
  observedAt: string;
  execution?: Execution;
  evidence: Evidence;
};
export type Checks<C extends string> = Partial<Record<C, CheckResult<C>>>;

export function attemptId(goal: Goal, id: string, attempt: number) {
  if (!goal.criteria.includes(id) || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new Error("Invalid criterion or attempt");
  return [goal.goalId, goal.version, id, attempt].join(":");
}

function identity<C extends string>(goal: Goal, id: C, attempt: number, observedAt: string, execution?: Execution) {
  return {
    goalId: goal.goalId, goalVersion: goal.version, criterionId: id,
    attemptId: attemptId(goal, id, attempt), checkerVersion: goal.checkerVersion, observedAt,
    ...(execution ? { execution } : {}),
  };
}

export async function recordCheck<C extends string, O extends { criterionId: C }>(
  blobs: BlobStore, tenant: string, goal: Goal<C>, observation: O,
  decision: Decision, attempt: number, observedAt: string, execution?: Execution,
): Promise<CheckResult<C>> {
  const meta = identity(goal, observation.criterionId, attempt, observedAt, execution);
  const bytes = Buffer.from(JSON.stringify({ ...meta, target: goal.target, observation }));
  const evidence = await blobs.put(tenant, bytes);
  return { type: "checked", ...meta, ...decision, evidence };
}

export async function readBytes(blobs: BlobStore, evidence: Evidence) {
  const { content, total_bytes } = await blobs.readRange(evidence.blob_ref, 0, evidence.byte_len);
  if (total_bytes !== evidence.byte_len || createHash("sha256").update(content).digest("hex") !== evidence.sha256)
    throw new Error("Evidence integrity mismatch");
  return content;
}

export async function readEvidence<O>(blobs: BlobStore, evidence: Evidence) {
  return JSON.parse((await readBytes(blobs, evidence)).toString("utf8")) as { observation: O };
}

export async function verifyCheck<C extends string, O extends { criterionId: C }>(
  blobs: BlobStore, goal: Goal, event: CheckResult<C>, attempt: number, check: (input: O) => Decision,
) {
  const { criterionId, evidence, observedAt } = event;
  const meta = identity(goal, criterionId, attempt, observedAt, event.execution);
  const { observation, ...source } = await readEvidence<O>(blobs, evidence);
  if (observation.criterionId !== criterionId || !isDeepStrictEqual(source, { ...meta, target: goal.target }))
    throw new Error("Evidence does not match the attempt");
  const expected = { type: "checked", ...meta, ...check(observation), evidence };
  if (!isDeepStrictEqual(event, expected)) throw new Error("Check does not match evidence or contract");
  return observation;
}

function current<C extends string>(goal: Goal<C>, checks: Checks<C>, id: C) {
  const result = Object.hasOwn(checks, id) ? checks[id] : undefined;
  if (result && (result.goalVersion !== goal.version || result.goalId !== goal.goalId ||
      result.criterionId !== id || result.checkerVersion !== goal.checkerVersion))
    throw new Error("Cannot reuse evidence across contracts");
  return result;
}

/** Call with results that have already passed verifyCheck. */
export function remaining<C extends string>(goal: Goal<C>, checks: Checks<C>) {
  return goal.criteria.filter(id => current(goal, checks, id)?.verdict !== "pass");
}

export function exhausted(limits: Limits = {}, used: number, nextAttempts: number[]) {
  if (nextAttempts.some(n => n > (limits.maxAttempts ?? Infinity))) return "attempts_exhausted";
  if (used >= (limits.budget ?? Infinity)) return "budget_exhausted";
}

export function gap<C extends string>(goal: Goal<C>, checks: Checks<C>, id: C, attempt: number) {
  if (!goal.criteria.includes(id) || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new Error("Invalid criterion or attempt");
  const previous = current(goal, checks, id);
  if (previous?.verdict === "pass") throw new Error("Criterion already accepted");
  if (attempt > (goal.limits?.maxAttempts ?? Infinity)) throw new Error("Attempt limit reached");
  const retained = goal.criteria.flatMap(criterion => {
    const result = current(goal, checks, criterion);
    if (!result || result.verdict !== "pass") return [];
    return [{ criterion, attemptId: result.attemptId, sha256: result.evidence.sha256 }];
  });
  return {
    version: goal.version, criterion: id, attempt, reason: previous?.verdict ?? (attempt > 1 ? "expired" : "initial"),
    previous: previous?.attemptId ?? null, previousFailure: previous?.execution?.failedNode ?? null,
    estimatedCost: 1, retained,
  };
}

// A crash retry gets a fresh snapshot even when the logical attempt ID is unchanged.
export function admit<P extends { version: number; criterion: string; attempt: number }>(goal: Goal, proposal: P, charge: number) {
  if (proposal.version !== goal.version || proposal.attempt > (goal.limits?.maxAttempts ?? Infinity))
    throw new Error("Plan outside contract");
  if (!Number.isSafeInteger(charge) || charge < 1 || charge > (goal.limits?.budget ?? Infinity))
    throw new Error("Insufficient check budget");
  return { ...proposal, graphId: attemptId(goal, proposal.criterion, proposal.attempt) + ":" + charge, charge };
}
