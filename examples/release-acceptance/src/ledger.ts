import type { BlobStore } from "@deepstrike/sdk";
import type { DatabaseSync } from "node:sqlite";
import { openLog, transaction, timeline, policy } from "../../goal-core/dist/index.js";
import { attemptId, readEvidence as read, recordCheck, verifyCheck,
  type GoalReplay, type CheckResult as Result } from "@deepstrike/sdk/goals";
export { attemptId, transaction };
import { isDeepStrictEqual } from "node:util";
import { initial, spec, updates } from "./fixtures.js";
import { planFor, type Plan, type Execution } from "./plan.js";
import { check, criteria, type Criterion, type Decision, type GoalSpec, type Limits, type Observation } from "./rules.js";

export type CheckResult = Result<Criterion>;
export type Stop = "cancelled" | "expired" | "budget_exhausted" | "attempts_exhausted";
export type Status = Stop | "waiting" | "awaiting_approval" | "accepted";
type GoalEvent = { type: "created"; spec: GoalSpec } | CheckResult
  | { type: "revised"; spec: GoalSpec; at: number; actor: string }
  | { type: "started"; id: string; at: number; charge: number; plan?: Plan }
  | { type: "stopped"; version: number; at: number; reason: Stop; actor: string }
  | { type: "approved"; version: number; at: number; actor: string }
  | { type: "stale"; version: number; id: string; at: number }
  | { type: "late"; result: CheckResult; at: number; reason: Status | "superseded" };

export function validateLimits(limits: Limits = {}) {
  for (const [name, n] of Object.entries(limits)) {
    if ((name === "requireApproval" || name === "allowReviewer") && typeof n === "boolean") continue;
    if (!["budget", "maxAttempts", "deadline", "websiteTtlMs"].includes(name) ||
        !Number.isSafeInteger(n) || n < (name === "budget" ? 0 : 1) ||
        (name === "deadline" && n > 8.64e15)) throw new Error("Invalid limit " + name);
  }
}

export function terminal(status: Status) {
  return status !== "waiting" && status !== "awaiting_approval";
}

export function websiteExpiry({ checks, spec }: Pick<GoalState, "checks" | "spec">): number {
  const ttl = spec.limits?.websiteTtlMs;
  return ttl && checks.website?.verdict === "pass" ? Date.parse(checks.website.observedAt) + ttl : Infinity;
}

export type Command = "start" | "status" | keyof typeof updates;

export async function record(blobs: BlobStore, goal: GoalSpec, observation: Observation,
                             attempt: number, observedAt: string, execution?: Execution): Promise<CheckResult> {
  return recordCheck(blobs, goal.checkerVersion === "release-v1" ? "release" : "release-fixtures",
    goal, observation, check(goal, observation), attempt, observedAt, execution);
}

export function append(db: DatabaseSync, event: GoalEvent) {
  const id = event.type === "checked" ? event.attemptId :
    event.type === "created" ? "created" :
    event.type === "started" ? "charge:" + event.charge :
    event.type === "late" ? "late:" + event.result.attemptId + ":" + event.result.evidence.sha256 :
    event.type === "stale" ? "stale:" + event.id :
    event.type + ":" + (event.type === "revised" ? event.spec.version : event.version);
  db.prepare("INSERT INTO events (id, body) VALUES (?, ?)").run(id, JSON.stringify(event));
}

export const readEvidence = read<Observation>;

export type Pending = { criterion: Criterion; id: string; attempt: number; due: number; sent: number };
export const runtimeFixture = { ...spec, checkerVersion: "runtime-fixture" };

async function verify(blobs: BlobStore, goal: GoalSpec, event: CheckResult, attempt: number) {
  return verifyCheck(blobs, goal, event, attempt, (input: Observation) => check(goal, input));
}

function validateSpec(goal: GoalSpec, first: GoalSpec, version: number) {
  validateLimits(goal.limits);
  const { limits, ...base } = goal;
  const fixture = first.checkerVersion === "runtime-fixture" ? runtimeFixture : spec;
  if (goal.version !== version || goal.goalId !== first.goalId || goal.owner !== first.owner ||
      goal.checkerVersion !== first.checkerVersion || !isDeepStrictEqual(goal.criteria, criteria) ||
      !goal.packages?.length || (goal.checkerVersion !== "release-v1" &&
      !isDeepStrictEqual(base, { ...fixture, version }))) throw new Error("Unsupported release contract");
}

// Replay uses persisted decisions only. Wall-clock transitions are recorded by the worker.
export async function replay(db: DatabaseSync, blobs: BlobStore, capture?: (log: GoalReplay<Criterion>) => void) {
  const [created, ...results]: GoalEvent[] = db.prepare("SELECT body FROM events ORDER BY seq").all()
    .map(row => JSON.parse(String(row.body)));
  if (created?.type !== "created") throw new Error("Missing release contract");
  let goal = created.spec;
  validateSpec(goal, goal, 1);
  const mode = goal.checkerVersion === "release-v1" ? "live" :
    goal.checkerVersion === "runtime-fixture" ? "runtime-fixture" : "offline-fixture";
  let checks: Partial<Record<Criterion, CheckResult>> = {};
  let counts = { artifacts: 0, website: 0, smoke: 0 };
  let artifacts: Extract<Observation, { criterionId: "artifacts" }> | undefined;
  const trace = timeline(goal, !!goal.limits?.requireApproval);
  const charges = new Map<string, number>();
  const versions = [goal];
  const audit: Exclude<GoalEvent, CheckResult | { type: "started" }>[] = [];
  const started = new Set<string>();
  const plans: (Plan & { outcome?: Execution; verdict?: Decision["verdict"] })[] = [];
  const admitted = new Map<string, typeof plans[number]>();
  function linkResult(result: CheckResult, late = false) {
    const execution = result.execution;
    const plan = late && execution ? plans.find(p => p.graphId === execution.graphId) : admitted.get(result.attemptId);
    if (!plan && !execution) return; // Pre-WorkGraph ledger or fixed offline fixture.
    if (!plan || !execution || plan.graphId !== execution.graphId || plan.criterion !== result.criterionId ||
        plan.version !== result.goalVersion || execution.status !== (result.verdict === "pass" ? "completed" : "failed"))
      throw new Error("Result does not match admitted plan");
    if (!late) {
      plan.outcome = execution;
      plan.verdict = result.verdict;
    }
  }
  let used = 0;
  let status: Status = "waiting";
  for (const event of results) {
    if (event.type === "late") {
      const result = event.result;
      const original = versions[result.goalVersion - 1];
      if (!original || !started.has(result.attemptId) ||
          (original.version === goal.version && !terminal(status))) throw new Error("Invalid late result");
      await verify(blobs, original, result, Number(result.attemptId.split(":").at(-1)));
      linkResult(result, true);
      trace.checked(result, charges.get(result.execution?.graphId ?? result.attemptId)!, event.at);
      audit.push(event);
      continue;
    }
    if (terminal(status)) throw new Error("Event after terminal decision");
    if (event.type === "revised") {
      validateSpec(event.spec, created.spec, goal.version + 1);
      if (event.actor !== goal.owner || event.at >= (goal.limits?.deadline ?? Infinity))
        throw new Error("Invalid revision");
      trace.add(goal.version, event.at, { type: "revised", actor: event.actor,
        policy: policy(event.spec.limits, event.spec.limits?.requireApproval) });
      goal = event.spec;
      versions.push(goal);
      checks = {};
      counts = { artifacts: 0, website: 0, smoke: 0 };
      artifacts = undefined;
      status = "waiting";
      audit.push(event);
      continue;
    }
    if (event.type === "stopped" || event.type === "approved" || event.type === "stale") {
      if (event.version !== goal.version) throw new Error("Wrong governance version");
      if (event.type === "approved") {
        if (status !== "awaiting_approval" || event.actor !== goal.owner ||
            event.at >= Math.min(goal.limits?.deadline ?? Infinity, websiteExpiry({ checks, spec: goal })))
          throw new Error("Invalid approval");
        trace.add(goal.version, event.at, { type: "approved", actor: event.actor });
        status = "accepted";
      } else if (event.type === "stale") {
        if (checks.website?.attemptId !== event.id || event.at < websiteExpiry({ checks, spec: goal }))
          throw new Error("Invalid evidence expiry");
        trace.add(goal.version, event.at, { type: "invalidated", criterion: "website", sha256: checks.website.evidence.sha256 });
        delete checks.website;
        status = "waiting";
      } else {
        if (!["cancelled", "expired", "budget_exhausted", "attempts_exhausted"].includes(event.reason))
          throw new Error("Invalid stop reason");
        const type = event.reason === "cancelled" ? "cancelled" : event.reason === "expired" ? "tick" : "blocked";
        trace.add(goal.version, event.at, { type });
        status = event.reason;
      }
      audit.push(event);
      continue;
    }
    if (event.type === "started") {
      const id = criteria.find(key => event.id === attemptId(goal, key, counts[key] + 1));
      if (!id || event.charge !== ++used || used > (goal.limits?.budget ?? Infinity) ||
          event.at >= (goal.limits?.deadline ?? Infinity) ||
          checks[id]?.verdict === "pass" || counts[id] >= (goal.limits?.maxAttempts ?? Infinity))
        throw new Error("Invalid execution charge");
      if (event.plan) {
        const expected = planFor(goal, checks, id, counts[id] + 1, used);
        if (!isDeepStrictEqual(event.plan, expected)) throw new Error("Unauthorized or inconsistent WorkGraph plan");
        plans.push(expected);
        admitted.set(event.id, expected);
      }
      trace.add(goal.version, event.at, { type: "started", criterion: id, charge: used });
      charges.set(event.plan?.graphId ?? event.id, used);
      started.add(event.id);
      continue;
    }
    if (event.type !== "checked" || !goal.criteria.includes(event.criterionId)) throw new Error("Invalid check event");
    const { criterionId } = event;
    if (checks[criterionId]?.verdict === "pass") throw new Error("Already accepted criterion");
    const observation = await verify(blobs, goal, event, ++counts[criterionId]);
    linkResult(event);
    // Earlier ledgers did not persist a start. Count their committed checks once.
    if (!started.has(event.attemptId)) {
      if (goal.limits) throw new Error("Check without budget reservation");
      used++;
      trace.add(goal.version, Date.parse(event.observedAt), { type: "started", criterion: criterionId, charge: used });
      charges.set(event.attemptId, used);
    }
    trace.checked(event, charges.get(event.execution?.graphId ?? event.attemptId)!, Date.parse(event.observedAt));
    if (observation.criterionId === "artifacts" && event.verdict === "pass") artifacts = observation;
    if (mode === "live" && observation.criterionId === "smoke" && event.verdict === "pass") {
      for (const name of ["sdk", "core-" + goal.platform, "wasm"]) {
        const item = artifacts?.packages["npm:@deepstrike/" + name];
        if (!item || typeof item === "string" || item.digest !== observation.digests?.[name])
          throw new Error("Smoke test does not match accepted package digests");
      }
    }
    checks[criterionId] = event;
    if (criteria.every(id => checks[id]?.verdict === "pass"))
      status = goal.limits?.requireApproval ? "awaiting_approval" : "accepted";
  }
  const { remaining, usage } = trace.project(goal.version, used, checks, status === "accepted",
    audit.filter(e => e.type === "late").length);
  const pending = mode === "offline-fixture" ? [] :
    db.prepare("SELECT * FROM pending ORDER BY due, rowid").all() as Pending[];
  if (mode !== "offline-fixture") {
    const ready = terminal(status) ? [] : remaining.filter(id => id !== "smoke" || checks.artifacts?.verdict === "pass");
    if (pending.length !== ready.length || pending.some(job =>
      !ready.includes(job.criterion) || job.attempt !== counts[job.criterion] + 1 ||
      job.id !== attemptId(goal, job.criterion, job.attempt))) throw new Error("Invalid pending attempt");
  }
  capture?.(trace.input);
  return { mode, spec: goal, checks, remaining, pending, status, used, usage, counts, audit, plans };
}
export type GoalState = Awaited<ReturnType<typeof replay>>;

export function openLedger(directory: string, create = false, readOnly = false) {
  const { db, blobs } = openLog(directory, create, readOnly);
  if (create) db.exec(`
    CREATE TABLE IF NOT EXISTS pending (
      criterion TEXT PRIMARY KEY, id TEXT UNIQUE, attempt INTEGER, due INTEGER, sent INTEGER DEFAULT 0
    );`);
  return { db, blobs };
}

export async function run(directory: string, command: Command): Promise<GoalState> {
  const { db, blobs } = openLedger(directory, command === "start", command === "status");
  try {
    return await transaction(db, async () => {
      if (command === "start") {
        if (db.prepare("SELECT 1 FROM events").get()) throw new Error("Goal already exists");
        append(db, { type: "created", spec });
        for (const observation of initial)
          append(db, await record(blobs, spec, observation, 1, "2026-01-01T00:00:00Z"));
      } else if (command !== "status") {
        const update = updates[command];
        const state = await replay(db, blobs);
        if (state.mode !== "offline-fixture") throw new Error("Synthetic results cannot enter a live goal");
        if (state.remaining.includes(update.criterionId))
          append(db, await record(blobs, spec, update, 2, "2026-01-02T00:00:00Z"));
      }
      const state = await replay(db, blobs);
      // A status query is read-only. The next tick persists the deadline event and prunes timers.
      const now = Date.now();
      if (!terminal(state.status) && now >= (state.spec.limits?.deadline ?? Infinity)) {
        state.status = "expired";
        state.pending = [];
      } else if (!terminal(state.status) && now >= websiteExpiry(state)) {
        delete state.checks.website;
        state.remaining.push("website");
        // Project the same gap that refresh() materializes on the next tick.
        const attempt = state.counts.website + 1;
        const limits = state.spec.limits;
        if (attempt > (limits?.maxAttempts ?? Infinity)) state.status = "attempts_exhausted";
        else if (state.used >= (limits?.budget ?? Infinity)) state.status = "budget_exhausted";
        else state.status = "waiting";
        if (terminal(state.status)) state.pending = [];
        else {
          state.pending.push({ criterion: "website", attempt, due: 0, sent: 0,
            id: attemptId(state.spec, "website", attempt) });
          state.pending.sort((a, b) => a.due - b.due);
        }
      }
      return state;
    }, command === "status");
  } finally { db.close(); }
}
