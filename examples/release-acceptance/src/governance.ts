import { exhausted } from "@deepstrike/sdk/goals";
import { SqliteAgentStore, type AgentStore, type BlobStore } from "@deepstrike/sdk";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { append, attemptId, openLedger, replay, terminal, transaction, validateLimits, websiteExpiry,
  type GoalState, type Stop } from "./ledger.js";
import { releaseSpec } from "./release.js";
import type { Criterion, GoalSpec, Limits } from "./rules.js";

export const scope = { tenant_id: "release", agent_id: "release-checker" };
export type Clock = () => number;

export function enqueue(db: DatabaseSync, goal: GoalSpec, id: Criterion, attempt = 1, due = 0) {
  db.prepare("INSERT INTO pending (criterion,id,attempt,due) VALUES (?,?,?,?)")
    .run(id, attemptId(goal, id, attempt), attempt, due);
}

export function beginVersion(db: DatabaseSync, spec: GoalSpec) {
  validateLimits(spec.limits);
  db.exec("DELETE FROM pending");
  enqueue(db, spec, "artifacts");
  enqueue(db, spec, "website");
}

export function stop(db: DatabaseSync, spec: GoalSpec, reason: Stop, at: number) {
  append(db, { type: "stopped", version: spec.version, reason, at,
    actor: reason === "cancelled" ? spec.owner : "runtime" });
  db.exec("DELETE FROM pending");
}

// All callers hold BEGIN IMMEDIATE. Only a settled attempt can exhaust its own last unit.
// A second worker polling while that unit is in flight must leave its result admissible.
export async function refresh(db: DatabaseSync, blobs: BlobStore, clock: Clock, settled = false) {
  let state = await replay(db, blobs);
  if (terminal(state.status)) return state;
  const { spec, counts } = state;
  const limits = spec.limits ?? {};
  const at = clock();
  if (at >= (limits.deadline ?? Infinity)) {
    stop(db, spec, "expired", at);
    return replay(db, blobs);
  }
  if (at >= websiteExpiry(state)) {
    append(db, { type: "stale", version: spec.version, id: state.checks.website!.attemptId, at });
    enqueue(db, spec, "website", counts.website + 1);
    state = await replay(db, blobs);
    settled = true;
  }
  if (!state.remaining.length) return state;
  const reason = exhausted(limits, state.used, state.pending.map(job => job.attempt));
  if (!reason || (reason === "budget_exhausted" && !settled && limits.budget !== 0)) return state;
  stop(db, spec, reason, at);
  return replay(db, blobs);
}

// Timer cleanup is repeatable across the two databases. Always reconcile before polling.
export async function pruneTimers(store: AgentStore, state: GoalState, at: number) {
  const current = new Set(state.pending.filter(job => job.due).map(job => job.id));
  const timers = await store.listTimers(scope.tenant_id, scope.agent_id);
  for (const timer of timers) {
    const name = String(timer.name);
    if (!current.has(name)) await store.cancelTimer(scope.tenant_id, scope.agent_id, name, at);
  }
}

export type Control =
  | { action: "cancel"; version: number }
  | { action: "approve"; version: number }
  | { action: "revise"; version: number; tag?: string; limits: Limits };

// The local operator owns the contract. No Inbox payload can call this control path.
export async function govern(directory: string, command: Control, clock: Clock = Date.now) {
  const { db, blobs } = openLedger(directory);
  try {
    const result = await transaction(db, async () => {
      const state = await refresh(db, blobs, clock);
      const { spec, status } = state;
      const version = spec.version;
      if (command.version !== version) return "Stale contract version";
      if (state.mode === "offline-fixture") return "Fixed offline demo cannot be governed";
      if (command.action === "cancel" && status === "cancelled") return;
      if (terminal(status)) return "Goal already " + status;
      const target = command.action === "revise" && command.tag && state.mode === "live"
        ? releaseSpec(command.tag, spec.platform) : spec;
      const at = clock();
      if (at >= (spec.limits?.deadline ?? Infinity)) {
        stop(db, spec, "expired", at);
        return "Goal already expired";
      }
      if (command.action === "cancel") {
        stop(db, spec, "cancelled", at);
      } else if (command.action === "approve") {
        if (status !== "awaiting_approval" || at >= websiteExpiry(state))
          return "Approval requires all current checks to pass";
        append(db, { type: "approved", version, actor: spec.owner, at });
      } else {
        if (command.tag && state.mode !== "live") return "Fixture target is fixed";
        const limits = { ...spec.limits, ...command.limits };
        const revised = { ...target, goalId: spec.goalId, version: version + 1, limits };
        append(db, { type: "revised", spec: revised, at, actor: spec.owner });
        beginVersion(db, revised);
        await refresh(db, blobs, clock, true);
      }
    });
    // Commit revocation before touching the runtime. A crash here is repaired by the next tick.
    const store = SqliteAgentStore.open(join(directory, "runtime.sqlite"));
    const state = await transaction(db, async () => {
      const current = await refresh(db, blobs, clock);
      await pruneTimers(store, current, clock());
      return current;
    });
    if (result) throw new Error(result);
    return state;
  } finally { db.close(); }
}
