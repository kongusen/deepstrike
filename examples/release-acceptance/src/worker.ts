import { GoalRuntime } from "@deepstrike/sdk/goals";
import { SqliteAgentStore } from "@deepstrike/sdk";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { beginVersion, enqueue, pruneTimers, refresh, scope, stop } from "./governance.js";
import { append, openLedger, record, runtimeFixture, terminal, transaction,
  type GoalState, type Pending } from "./ledger.js";
import { executePlan, type Probe } from "./graph.js";
import { planFor, preview } from "./plan.js";
import { releaseSpec } from "./release.js";
import type { Limits } from "./rules.js";

export { scope };
export const leaseMs = 30_000;
export const retryMs = 300_000;

// Test runners use a separate contract. They cannot supply live evidence or a live clock.
interface Harness {
  now: () => number;
  observe: Probe;
  checkpoint: (point: string, job?: Pending) => void;
}

export async function cycle(directory: string, tag?: string, test?: Harness, limits: Limits = {}): Promise<GoalState> {
  const now = test?.now ?? Date.now;
  const create = tag ? (test ? runtimeFixture : releaseSpec(tag)) : undefined;
  const { db, blobs } = openLedger(directory, !!create);
  const current = () => refresh(db, blobs, now);

  try {
    if (create) {
      await transaction(db, async () => {
        if (db.prepare("SELECT 1 FROM events").get()) throw new Error("Goal already exists");
        const spec = { ...create, limits };
        append(db, { type: "created", spec });
        beginVersion(db, spec);
        await refresh(db, blobs, now, true);
      });
      test?.checkpoint("registered");
    }
    const initial = await transaction(db, current);
    const { goalId, version } = initial.spec;
    if (initial.mode !== (test ? "runtime-fixture" : "live")) throw new Error("Wrong worker for contract");
    if (!terminal(initial.status)) {
      const expected = test ? runtimeFixture : create ?? releaseSpec(initial.spec.target.tag, initial.spec.platform);
      const { limits: _, ...contract } = initial.spec;
      if (!isDeepStrictEqual(contract, { ...expected, goalId, version }))
        throw new Error("Worker or local release differs from contract");
    }

    const store = SqliteAgentStore.open(join(directory, "runtime.sqlite"));
    const worker_id = randomUUID();
    // Serialize publication and claim with version changes, revocations and budget admission.
    async function claim() {
      const state = await current();
      if (state.spec.version !== version) return;
      await pruneTimers(store, state, now());
      const deadline = state.spec.limits?.deadline ?? Infinity;
      const available = (state.spec.limits?.budget ?? Infinity) - state.used;
      if (state.status === "waiting") {
        const eligible = preview(state).filter(item => !item.blocked).map(item => item.attemptId);
        for (const job of state.pending) {
          if (job.sent || !eligible.includes(job.id)) continue;
          const at = now();
          if (at >= deadline) break;
          const common = { ...scope, now_ms: at, payload_json: { attemptId: job.id } };
          if (job.due) {
            await store.upsertTimer({ ...common, kind: "followup", name: job.id, timezone: "UTC",
              next_fire_at_ms: job.due, missed_policy: "coalesce", created_by: "host" });
          } else {
            await store.pushInbox({ ...common, source: "release", kind: "check", trigger_trust: "trusted",
              dedupe_key: job.id, available_at_ms: at });
          }
          test?.checkpoint("delivered", job);
          db.prepare("UPDATE pending SET sent = 1 WHERE id = ?").run(job.id);
          job.sent = 1;
        }
        const at = now();
        if (at < deadline && available > 0) await store.pollDueTimers(at, scope.tenant_id);
      }
      const batch = await store.claimNextWakeup({ ...scope, worker_id, lease_ms: leaseMs,
        now_ms: now(), max_coalesced_events: 1 });
      if (!batch) return;
      const { primary } = batch;
      const payload = primary.kind === "timer_fired" ? primary.payload_json.payload : primary.payload_json;
      const key = (payload as { attemptId?: unknown } | null)?.attemptId;
      const at = now();
      const job = state.pending.find(item => item.id === key && item.sent && item.due <= at);
      if (!job || primary.trigger_trust !== "trusted" ||
          (job.due ? primary.source !== "timer" || primary.kind !== "timer_fired"
                   : primary.source !== "release" || primary.kind !== "check"))
        return { batch, state };
      if (at >= deadline || available <= 0) {
        stop(db, state.spec, at >= deadline ? "expired" : "budget_exhausted", at);
        return { batch, state };
      }
      const plan = planFor(state.spec, state.checks, job.criterion, job.attempt, state.used + 1);
      append(db, { type: "started", id: job.id, at, charge: plan.charge, plan });
      return { batch, state, job, plan };
    }

    while (true) {
      const claimed = await transaction(db, claim);
      if (!claimed) break;
      const { batch, state, job, plan } = claimed;
      let lease = batch.lease;
      const renew = async () => {
        lease = await store.renewLease({ lease, extend_ms: leaseMs, now_ms: now() });
      };
      let auditOnly = false;
      if (job && plan) {
        test?.checkpoint("planned", job);
        await GoalRuntime.run({
          version, now, deadline: state.spec.limits?.deadline,
          heartbeat: { everyMs: leaseMs / 3, renew },
          async execute(live) {
            const active = () => live() && lease.expires_at_ms > now() &&
              !!db.prepare("SELECT 1 FROM pending WHERE id = ?").get(job.id);
            const { observation, execution } = await executePlan(store, blobs, state, job, plan, active, now, test?.observe);
            const result = await record(blobs, state.spec, observation, job.attempt, new Date(now()).toISOString(), execution);
            test?.checkpoint("observed", job);
            return result;
          },
          settle: (event, live) => transaction(db, async () => {
            const latest = await current();
            if (latest.spec.version !== version || terminal(latest.status)) {
              auditOnly = true;
              append(db, { type: "late", result: event, at: now(),
                reason: latest.spec.version !== version ? "superseded" : latest.status });
              return;
            }
            await renew();
            const at = now();
            if (!live(latest.spec.version, at)) {
              auditOnly = true;
              stop(db, latest.spec, "expired", at);
              append(db, { type: "late", result: event, at, reason: "expired" });
              return;
            }
            if (!db.prepare("DELETE FROM pending WHERE criterion = ? AND id = ?").run(job.criterion, job.id).changes)
              return;
            append(db, event);
            test?.checkpoint("uncommitted", job);
            if (event.verdict !== "pass") enqueue(db, state.spec, job.criterion, job.attempt + 1, at + retryMs);
            else if (job.criterion === "artifacts") enqueue(db, state.spec, "smoke");
            await refresh(db, blobs, now, true);
          }),
        });
        test?.checkpoint("committed", job);
      }
      try {
        await store.ackWakeup({ lease, event_ids: [batch.primary.id], release_lease: true, now_ms: now() });
      } catch (error) {
        // The replacement worker owns acknowledgement after a takeover.
        if (auditOnly && error instanceof Error && error.message.startsWith("fencing rejected:")) break;
        throw error;
      }
    }
    return await transaction(db, async () => {
      const state = await current();
      await pruneTimers(store, state, now());
      return state;
    });
  } finally { db.close(); }
}
