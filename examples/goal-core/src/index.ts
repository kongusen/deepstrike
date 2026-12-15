import { replayGoal, type CheckResult, type Execution, type GoalAction, type GoalContract,
  type GoalEvent, type GoalReplay, type Limits } from "@deepstrike/sdk/goals";
import { isDeepStrictEqual } from "node:util";
import { LocalFsBlobStore, ReplayProvider, type AgentStore, type BlobStore } from "@deepstrike/sdk";
import { WorkGraphExecutor, type WorkNodeSpec } from "@deepstrike/workgraph";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export async function executeGraph(store: AgentStore, tenantId: string, executor: string,
  graphId: string, nodes: WorkNodeSpec[], now: () => number = Date.now): Promise<Execution> {
  const graph = new WorkGraphExecutor({ store, provider: new ReplayProvider([]), now });
  const started = performance.now();
  const result = await graph.run({ graphId, tenantId, agentId: tenantId + "-" + executor, nodes, maxConcurrent: 1 });
  const failed = Object.values(result.snapshot.nodes).find(node => node.status === "failed");
  if (result.status !== "completed" && result.status !== "failed") throw new Error("Unexpected graph status");
  // Both example graphs run local reducers only. Measure elapsed execution,
  // not suspension or queue time. No model calls or provider charges.
  const usage = { tokens: 0, toolCalls: 0, costMicros: 0, durationMs: Math.round(performance.now() - started) };
  return { graphId, status: result.status, usage, ...(failed ? { failedNode: failed.id } : {}) };
}

export function openLog(directory: string, create = false, readOnly = false) {
  const path = join(directory, "goal.sqlite");
  if (create) mkdirSync(directory, { recursive: true });
  else if (!existsSync(path)) throw new Error("No goal found. Run goal start first.");
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout=5000");
  if (create) db.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, body TEXT NOT NULL)");
  return { db, blobs: new LocalFsBlobStore(join(directory, "blobs")) };
}

export async function transaction<T>(db: DatabaseSync, fn: () => Promise<T>, readOnly = false) {
  db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = await fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Adapt the existing, already verified SQLite rows in append order. A trace
// carries references only. It cannot replace the source evidence or signatures.
export function policy(limits: Limits = {}, requireApproval = false) {
  return { requireApproval, budget: limits.budget, deadline: limits.deadline };
}

export function timeline<C extends string>(first: GoalContract<unknown, C>, requireApproval: boolean) {
  const events: GoalEvent<C>[] = [];
  const { goalId, criteria, owner } = first;
  const input: GoalReplay<C> = { schema: 1, goalId, criteria, owner, policy: policy(first.limits, requireApproval), events };
  function add(version: number, at: number, action: GoalAction<C>) {
    events.push({ goalId, version, at, id: String(events.length + 1), action });
  }
  function checked(result: CheckResult<C>, charge: number, at: number) {
    add(result.goalVersion, at, { type: "checked", criterion: result.criterionId, charge,
      verdict: result.verdict, sha256: result.evidence.sha256, usage: result.execution?.usage });
  }
  function project(version: number, used: number, checks: Partial<Record<C, CheckResult<C>>>,
                   accepted: boolean, late: number) {
    const projection = replayGoal(input);
    const passed = Object.fromEntries(criteria.flatMap(id => {
      const check = checks[id];
      return check?.verdict === "pass" ? [[id, check.evidence.sha256]] : [];
    }));
    if (projection.version !== version || projection.used !== used || projection.late !== late ||
        !isDeepStrictEqual(projection.passed, passed) || (projection.status === "accepted") !== accepted)
      throw new Error("Goal projection disagrees with verified ledger");
    return projection;
  }
  return { add, checked, project, input };
}
