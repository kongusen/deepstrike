import { policy, timeline } from "../../goal-core/dist/index.js";
import type { BlobStore } from "@deepstrike/sdk";
import { createPublicKey, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  admit, exhausted, gap, remaining, verifyCheck, type CheckResult, type GoalContract, type GoalUsage, type Limits,
} from "@deepstrike/sdk/goals";
import { restore, type Document, type Snapshot, type Target } from "./bundle.js";
import { criteria, decide, inspect, type Criterion, type Observation } from "./rules.js";

export type Executor = "primary" | "backup";
export type Spec = GoalContract<Target, Criterion> & {
  ownerKey: string;
  allowBackup: boolean;
  limits: Limits;
};
type Checks = Partial<Record<Criterion, CheckResult<Criterion>>>;
type Approval = { type: "approved"; version: number; at: number; actor: string; bundleSha256: string; signature: string };
export interface State {
  spec: Spec;
  executor: Executor;
  used: number;
  usage?: GoalUsage;
  checks: Checks;
  flight?: Plan;
  approval?: Approval;
  cancelled?: boolean;
  plans: Plan[];
  audit: Event[];
}

export function status(state: State, now: number) {
  const { spec, checks, used } = state;
  if (state.cancelled) return "cancelled";
  if (state.approval) return "accepted";
  if (now >= (spec.limits.deadline ?? Infinity)) return "expired";
  if (state.flight) return "running";
  if (criteria.some(id => checks[id]?.verdict === "fail")) return "changes_requested";
  const gaps = remaining(spec, checks);
  if (!gaps.length) return "awaiting_approval";
  return exhausted(spec.limits, used, [1]) ?? "waiting";
}

// A deterministic content error needs an edited document. A lost worker can
// repeat the same logical attempt under a fresh physical charge and graph ID.
export function next(state: State, at: number) {
  if (status(state, at) !== "waiting") return null;
  const { spec, executor, checks, used } = state;
  const [id] = remaining(spec, checks);
  const last = state.plans.at(-1);
  const replaces = last?.version === spec.version && last.criterion === id ? last.graphId : null;
  return makePlan(spec, checks, id, executor, replaces, used + 1);
}
function makePlan(spec: Spec, checks: Checks, id: Criterion, executor: Executor, replaces: string | null, charge: number) {
  return admit(spec, {
    ...gap(spec, checks, id, 1), executor, permission: "snapshot:read",
    route: executor === "primary" ? "direct" : "indexed", replaces,
  }, charge);
}
export type Plan = ReturnType<typeof makePlan>;
type Event =
  | { type: "created"; spec: Spec; snapshot: Snapshot }
  | { type: "revised"; version: number; at: number; target: Target; snapshot: Snapshot }
  | { type: "handoff"; version: number; at: number; from: Executor; to: Executor }
  | { type: "abandoned"; version: number; at: number; graphId: string }
  | { type: "cancelled"; version: number; at: number }
  | { type: "started"; version: number; at: number; plan: Plan }
  | { type: "finished" | "late"; version: number; at: number; result: CheckResult<Criterion> }
  | Approval;

export function append(db: DatabaseSync, event: Event) {
  const id = event.type === "created" ? "created" :
    event.type === "started" ? "start:" + event.plan.graphId :
    event.type === "finished" || event.type === "late" ? "result:" + event.result.execution!.graphId :
    event.type === "handoff" ? "handoff:" + db.prepare("SELECT count(*) AS n FROM events").get()!.n :
    event.type === "abandoned" ? "abandoned:" + event.graphId : event.type + ":" + event.version;
  db.prepare("INSERT INTO events (id, body) VALUES (?, ?)").run(id, JSON.stringify(event));
}

export function signingBytes({ spec, checks }: State, at: number) {
  const { goalId, version, target, owner, ownerKey, checkerVersion } = spec;
  return Buffer.from(JSON.stringify(["aiprd:approve:v1", goalId, version, target.componentId,
    target.documentSha256, target.bundleSha256, owner, ownerKey, checkerVersion,
    ...criteria.map(id => checks[id]!.evidence.sha256), at]));
}

function validate(spec: Spec, doc: Document) {
  if (!spec.goalId || !spec.owner.trim() || spec.version !== 1 || spec.checkerVersion !== "aiprd-v1" ||
      !isDeepStrictEqual(spec.criteria, criteria) || !isDeepStrictEqual(spec.target, doc.target) ||
      typeof spec.allowBackup !== "boolean" || createPublicKey(spec.ownerKey).asymmetricKeyType !== "ed25519")
    throw new Error("Invalid review contract");
  for (const [key, n] of Object.entries(spec.limits))
    if (!["budget", "deadline"].includes(key) || !Number.isSafeInteger(n) || n < 0)
      throw new Error("Invalid limit " + key);
}

async function validateResult(blobs: BlobStore, spec: Spec, doc: Document, plan: Plan, result: CheckResult<Criterion>) {
  const { criterion, executor, graphId } = plan;
  const observations = { criterionId: criterion, executor, findings: inspect(doc, criterion) };
  const expected = observations.findings.length ? { graphId, status: "failed", failedNode: "verify" } :
    { graphId, status: "completed" };
  const { usage, ...outcome } = result.execution ?? {};
  if (!isDeepStrictEqual(outcome, expected)) throw new Error("Invalid machine outcome");
  await verifyCheck(blobs, spec, result, plan.attempt, (input: Observation) => {
    if (!isDeepStrictEqual(input, observations)) throw new Error("Findings do not match snapshot");
    return decide(input);
  });
}

// Every mutation is replayed under BEGIN IMMEDIATE before commit. No CLI or
// worker can grant itself a pass, replace the owner key or reset the budget.
export async function replay(db: DatabaseSync, blobs: BlobStore) {
  const [first, ...events]: Event[] = db.prepare("SELECT body FROM events ORDER BY seq").all()
    .map(row => JSON.parse(String(row.body)));
  if (first?.type !== "created") throw new Error("Missing review contract");
  let doc = await restore(blobs, first.snapshot);
  validate(first.spec, doc);
  const state: State = { spec: first.spec, checks: {}, used: 0, executor: "primary", plans: [], audit: [] };
  const trace = timeline(first.spec, true);
  const versions = [{ spec: first.spec, doc }];
  const outstanding = new Map<string, Plan>();
  for (const event of events) {
    const { spec, flight } = state;
    if (event.type === "created" || !Number.isSafeInteger(event.at)) throw new Error("Invalid event");
    const current = status(state, event.at);
    if (event.type === "finished" || event.type === "late") {
      const result = event.result;
      const plan = outstanding.get(result.execution?.graphId ?? "");
      if (!plan || plan.version !== event.version) throw new Error("Unadmitted result");
      const late = current !== "running" || flight?.graphId !== plan.graphId;
      if (late !== (event.type === "late")) throw new Error("Stale execution");
      const original = versions[plan.version - 1];
      await validateResult(blobs, original.spec, original.doc, plan, result);
      trace.checked(result, plan.charge, event.at);
      outstanding.delete(plan.graphId);
      if (late) state.audit.push(event);
      else {
        if (result.verdict === "fail") trace.add(event.version, event.at, { type: "blocked" });
        state.checks[plan.criterion] = result;
        delete state.flight;
      }
      continue;
    }
    if (event.version !== spec.version) throw new Error("Stale contract version");
    if (state.cancelled || event.at >= (spec.limits.deadline ?? Infinity) ||
        (state.approval && event.type !== "revised")) throw new Error("Review closed");
    switch (event.type) {
      case "revised": {
        doc = await restore(blobs, event.snapshot);
        if (event.target.componentId !== spec.target.componentId || !isDeepStrictEqual(doc.target, event.target))
          throw new Error("Revision must match the same document component");
        trace.add(event.version, event.at, { type: "revised", actor: spec.owner, policy: policy(spec.limits, true) });
        state.spec = { ...spec, target: event.target, version: spec.version + 1 };
        versions.push({ spec: state.spec, doc });
        state.checks = {};
        delete state.flight;
        delete state.approval;
        break;
      }
      case "handoff":
        if (!["waiting", "running", "awaiting_approval"].includes(current) ||
            !spec.allowBackup || event.from !== state.executor ||
            event.to !== (event.from === "primary" ? "backup" : "primary")) throw new Error("Unauthorized handoff");
        if (flight) trace.add(event.version, event.at, { type: "abandoned", criterion: flight.criterion, charge: flight.charge });
        state.executor = event.to;
        delete state.flight;
        break;
      case "abandoned":
        if (current !== "running" || !flight || event.graphId !== flight.graphId) throw new Error("Stale recovery");
        trace.add(event.version, event.at, { type: "abandoned", criterion: flight.criterion, charge: flight.charge });
        delete state.flight;
        break;
      case "started": {
        const plan = next(state, event.at);
        if (!plan || !isDeepStrictEqual(event.plan, plan)) throw new Error("Unauthorized review plan");
        trace.add(event.version, event.at, { type: "started", criterion: plan.criterion, charge: plan.charge });
        state.flight = plan;
        state.used++;
        state.plans.push(plan);
        outstanding.set(plan.graphId, plan);
        continue;
      }
      case "approved":
        if (current !== "awaiting_approval" || event.actor !== spec.owner ||
            event.bundleSha256 !== spec.target.bundleSha256 ||
            !verify(null, signingBytes(state, event.at), spec.ownerKey, Buffer.from(event.signature, "base64")))
          throw new Error("Invalid owner signature or missing machine evidence");
        trace.add(event.version, event.at, { type: "approved", actor: event.actor });
        state.approval = event;
        break;
      case "cancelled":
        trace.add(event.version, event.at, { type: "cancelled" });
        state.cancelled = true;
        delete state.flight;
        break;
      default: throw new Error("Invalid review event");
    }
    state.audit.push(event);
  }
  state.usage = trace.project(state.spec.version, state.used, state.checks, !!state.approval,
    state.audit.filter(e => e.type === "late").length).usage;
  return { state, doc, ledger: trace.input };
}
