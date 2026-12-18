/**
 * Read-only decision queue: everything that waits on a person, for one mandate.
 * See docs/plans/delegation-model.md, step 1. Nothing here writes, schedules or notifies.
 *
 * `pendingDecisions` is pure: no store, no clock. A host with the person present passes the
 * suspension it just received and pays for nothing else (M-07). `collectDecisions` gathers the
 * same inputs through existing read APIs only.
 */
import type { GoalProjection } from "./goals.js";
import { effectRunId, type GoalRef, type GoalStore } from "./goal_store.js";
import type { AgentStore, ToolEffectRecord } from "./native.js";
import type { SuspensionKind } from "./types.js";

export type DecisionKind = "approve_calls" | "reconcile_effect" | "sign_off" | "unblock" | "budget";
/** `interrupt` reaches the person now. `digest` waits for the next summary. */
export type DecisionLevel = "interrupt" | "digest";

export interface PendingDecision {
  /** `JSON.stringify([mandate, version, kind, source])`. Stable across restarts and hosts. */
  id: string;
  mandate: string;
  /** Goal version the decision belongs to. 0: not bound to a version (runs, effects). */
  version: number;
  kind: DecisionKind;
  source: string;
  level: DecisionLevel;
  /** Who may decide. Acknowledging or delivering a notice decides nothing. */
  decidedBy: "owner" | "approver";
  detail: Record<string, unknown>;
}

export interface DecisionSources {
  mandate: string;
  /** From a GoalStore head, a replayed projection or an application ledger. */
  goal?: { version: number; status: GoalProjection["status"] };
  /** Committed suspensions, or the one a driver just returned to a person who is present. */
  suspensions?: ReadonlyArray<{ suspension_id: string; run_id?: string; kind: SuspensionKind; expires_at_ms?: number | null }>;
  /** Journal rows. Required with `now` and `settleMs`. */
  effects?: ReadonlyArray<Pick<ToolEffectRecord, "run_id" | "call_id" | "tool_name" | "status" | "updated_at_ms">>;
  /**
   * An `intent` row not updated for `settleMs` has no recorded outcome. Use at least the longest
   * tool timeout plus lease TTL of the hosts that write the journal, or a live call is reported.
   */
  now?: number;
  settleMs?: number;
  levels?: Partial<Record<DecisionKind, DecisionLevel>>;
}

const defaults: Record<DecisionKind, DecisionLevel> = {
  approve_calls: "interrupt", reconcile_effect: "interrupt", sign_off: "digest", unblock: "digest", budget: "digest",
};
const order: DecisionKind[] = ["approve_calls", "reconcile_effect", "sign_off", "unblock", "budget"];
const goalKinds: Partial<Record<GoalProjection["status"], DecisionKind>> = {
  awaiting_approval: "sign_off", blocked: "unblock", budget_exhausted: "budget",
};

function text(value: unknown, what: string) {
  if (typeof value !== "string" || !value) throw new Error("invalid_" + what);
  return value;
}

export function decisionId(mandate: string, version: number, kind: DecisionKind, source: string) {
  return JSON.stringify([mandate, version, kind, source]);
}

export function pendingDecisions(input: DecisionSources): PendingDecision[] {
  const mandate = text(input.mandate, "mandate");
  const items: PendingDecision[] = [];
  const add = (version: number, kind: DecisionKind, source: string, decidedBy: PendingDecision["decidedBy"],
    detail: Record<string, unknown>) => items.push({
    id: decisionId(mandate, version, kind, source), mandate, version, kind, source,
    level: input.levels?.[kind] ?? defaults[kind], decidedBy, detail,
  });

  if (input.goal) {
    const { version, status } = input.goal;
    if (!Number.isSafeInteger(version) || version < 1) throw new Error("invalid_version");
    const kind = goalKinds[status];
    if (kind) add(version, kind, "goal", "owner", { status });
  }
  // Only approvals wait on a person. External jobs and child runs wait on machines.
  for (const s of input.suspensions ?? []) {
    if (s.kind.kind !== "approval") continue;
    if (s.expires_at_ms != null && (s.expires_at_ms === 0 || (input.now != null && input.now >= s.expires_at_ms))) continue;
    add(0, "approve_calls", text(s.suspension_id, "suspension"), "approver", {
      ...(s.run_id ? { runId: s.run_id } : {}),
      calls: s.kind.requests.map(r => ({ callId: r.call_id, tool: r.tool_name, reason: r.policy_reason })),
      ...(s.expires_at_ms != null ? { expiresAt: s.expires_at_ms } : {}),
    });
  }
  if (input.effects?.length) {
    const { now, settleMs } = input;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(settleMs) || settleMs! < 0)
      throw new Error("invalid_settle");
    for (const e of input.effects) {
      if (e.status !== "intent" || e.updated_at_ms + settleMs! > now!) continue;
      add(0, "reconcile_effect", JSON.stringify([text(e.run_id, "run"), text(e.call_id, "call")]), "owner",
        { runId: e.run_id, callId: e.call_id, tool: e.tool_name, since: e.updated_at_ms });
    }
  }
  const rank = (d: PendingDecision) => (d.level === "interrupt" ? 0 : 10) + order.indexOf(d.kind);
  return items.sort((a, b) => rank(a) - rank(b) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** Maximum unresolved journal rows read per call. A full page sets `truncated`. */
const effectPage = 1000;

/**
 * Gather sources through existing read APIs. `GoalStore.read` may commit an observed expiry,
 * as it does for any owner read. A run parked on the goal's lease is found in the ledger.
 * Other suspension IDs come from the host: AgentStore cannot list them.
 */
export async function collectDecisions(input: {
  mandate?: string;
  goal?: { store: GoalStore; ref: GoalRef; ownerKey: string };
  agentStore?: Pick<AgentStore, "loadSuspension" | "listToolEffects">;
  tenantId?: string;
  suspensionIds?: readonly string[];
  /** Runs whose unresolved effects belong to this mandate. Goal `runEffect` runs are added. */
  runIds?: readonly string[];
  settleMs: number;
  now?: number;
  levels?: DecisionSources["levels"];
  /** A goal snapshot the caller already read, so everything derived here belongs to that one version. */
  head?: Awaited<ReturnType<GoalStore["read"]>>;
}) {
  const { goal, agentStore } = input;
  const tenantId = input.tenantId ?? goal?.ref.tenantId;
  let mandate = input.mandate;
  let goalSource: DecisionSources["goal"];
  const runs = new Set(input.runIds ?? []);
  const suspensionIds = new Set(input.suspensionIds ?? []);
  let head: Awaited<ReturnType<GoalStore["read"]>> | undefined;
  if (goal) {
    head = input.head ?? await goal.store.read(goal.ref, goal.ownerKey);
    const parked = head.lease?.parked;
    if (parked) {
      suspensionIds.add(parked.suspensionId);
      runs.add(parked.runId);
    }
    mandate ??= goal.ref.goalId;
    goalSource = { version: head.contract.version, status: head.projection.status };
    // Every version: an unknown outcome stays unresolved after a revision.
    for (let v = 1; v <= head.contract.version; v++)
      for (const criterion of head.contract.criteria) runs.add(effectRunId(goal.ref, v, criterion));
  }
  const suspensions: Array<NonNullable<DecisionSources["suspensions"]>[number]> = [];
  let effects: ToolEffectRecord[] = [];
  let truncated = false;
  if (agentStore && (suspensionIds.size || runs.size)) {
    const tenant = text(tenantId, "tenant");
    for (const id of suspensionIds) {
      const s = await agentStore.loadSuspension(tenant, id);
      if (s) suspensions.push(s);
    }
    if (runs.size) {
      // Silently skipping the journal would hide unknown effects.
      if (!agentStore.listToolEffects) throw new Error("effect_journal_unreadable");
      const rows = await agentStore.listToolEffects({ tenant_id: tenant, status: "intent", limit: effectPage });
      truncated = rows.length >= effectPage;
      effects = rows.filter(r => runs.has(r.run_id));
    }
  }
  const items = pendingDecisions({
    mandate: text(mandate, "mandate"), goal: goalSource, suspensions, effects,
    now: input.now ?? Date.now(), settleMs: input.settleMs, levels: input.levels,
  });
  return { mandate: mandate!, items, truncated, head };
}
