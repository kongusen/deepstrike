/**
 * Optional goal ledger types and the deterministic replay shared by every SDK. Persistence,
 * grants and leases are in `@deepstrike/sdk/goals/store`; delegation in `@deepstrike/sdk/mandate`.
 */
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
  | { type: "metered"; charge: number; usage: GoalUsage }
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
export type Decision = { verdict: "pass" | "fail" | "unknown"; reason: string };
export type Evidence = Awaited<ReturnType<BlobStore["put"]>>;
