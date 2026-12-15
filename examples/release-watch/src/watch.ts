import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { AgentStore } from "@deepstrike/sdk";
import { GoalRuntime } from "@deepstrike/sdk/goals";
import { history, inspect, prepare, type Language } from "./view.js";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { confirmed, type Contract, type Proposal } from "./proposal.js";

export { propose } from "./proposal.js";
export interface Snapshot {
  seq: number;
  tag: string;
  en: string | null;
  zh: string | null;
}
type Watch = { db: DatabaseSync; ownerKey: string; terms: Contract; stopped: boolean };
const ref = { tenantId: "demo", goalId: "deepstrike-install" };
const version = /^\d+\.\d+\.\d+$/;

function validate(s: Snapshot) {
  if (!Number.isSafeInteger(s.seq) || s.seq < 1 || typeof s.tag !== "string" ||
      !s.tag.startsWith("v") || !version.test(s.tag.slice(1))) throw new Error("invalid_snapshot");
  for (const value of [s.en, s.zh])
    if (value !== null && (typeof value !== "string" || !version.test(value))) throw new Error("invalid_version");
  return { seq: s.seq, tag: s.tag, en: s.en, zh: s.zh };
}

// The watch database owns the terms, local key and incremental read model.
// The application's lock serializes commands. GoalStore owns all round progress.
export function delegate(dir: string, draft: Proposal, fingerprint: string) {
  const terms = confirmed(draft, fingerprint);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Create the ledger once. Reopening a missing ledger must never reset the budget.
  const ledger = join(dir, "goals.sqlite");
  if (!existsSync(join(dir, "watch.sqlite"))) new DatabaseSync(ledger).close();
  const db = new DatabaseSync(join(dir, "watch.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS watch (id INTEGER PRIMARY KEY, key TEXT, terms TEXT, stopped INTEGER DEFAULT 0)");
    db.prepare("INSERT INTO watch (id,key,terms) VALUES (1,?,?)").run(goalKey(), JSON.stringify(terms));
  } finally { db.close(); }
  return openWatch(dir);
}

type Report = Awaited<ReturnType<typeof inspect>>;
async function advance(store: SqliteGoalStore, watch: Watch, before: Report, input: Snapshot) {
  const { ownerKey, terms } = watch;
  const previous = before.rounds.at(-1);
  if (input.seq <= before.seq) {
    if (!isDeepStrictEqual(history(watch.db, input.seq - 1, 1)[0]?.snapshot, input)) throw new Error("event_conflict");
    if (input.seq < before.seq || previous?.issue || before.current !== "waiting") return;
    // Identical redelivery after an interrupted round continues only missing checks.
  } else {
    if (input.seq !== before.seq + 1) throw new Error("sequence_gap");
    if (before.status !== "watching") throw new Error(before.status);
    if (before.current === "waiting" && !previous?.issue) throw new Error("resume_previous_snapshot");
    if (previous) await store.observe(ref, ownerKey, before.seq, input,
      previous.snapshot.tag === input.tag ? "observation" : "round");
    else await store.create(ref.tenantId, {
      goalId: ref.goalId, version: 1, owner: terms.owner, target: input,
      criteria: ["en", "zh"], checkerVersion: terms.checkerVersion,
      requireApproval: terms.approval === "manual", limits: { budget: terms.budget },
    }, ownerKey);
  }

  const { grants, projection } = await store.read(ref, ownerKey);
  if (projection.status !== "waiting") return;
  // A previous process may have died between a grant, a claim and its receipt.
  for (const grant of grants) await store.revoke(ref, ownerKey, input.seq, grant.host, grant.grantSeq);
  const current = await store.read(ref, ownerKey);
  if (current.projection.status !== "waiting") return;
  const order: Language[] = terms.ordering === "history" && before.lastFailure === "zh" ? ["zh", "en"] : ["en", "zh"];
  const missing = order.filter(lang => current.projection.remaining.includes(lang));
  const token = await store.grant(ref, ownerKey, input.seq, "reader", missing);
  for (const lang of missing) {
    const lease = await store.claim(ref, token, input.seq, lang, 30000);
    if (!lease) break;
    const verdict = await GoalRuntime.run({
      version: input.seq, deadline: lease.expiresAt,
      async execute() {
        const observed = input[lang];
        const evidence = { seq: input.seq, tag: input.tag, lang, observed, checker: terms.checkerVersion };
        const result = observed === null ? "unknown" : observed === input.tag.slice(1) ? "pass" : "fail";
        return { result, evidence } as const;
      },
      async settle({ result, evidence }) {
        // GoalStore fences version, grant and lease together under the writer lock.
        await store.complete(ref, token, lease, result, Buffer.from(JSON.stringify(evidence)));
        return result;
      },
    });
    if (verdict !== "pass") break;
  }
}

export function openWatch(dir: string) {
  const path = join(dir, "watch.sqlite");
  async function command(fn?: (store: SqliteGoalStore, watch: Watch, before: Report) => Promise<void>) {
    if (!existsSync(path)) throw new Error("no_delegation");
    const ledger = join(dir, "goals.sqlite");
    if (!existsSync(ledger)) throw new Error("missing_goal_ledger");
    const db = new DatabaseSync(path);
    let store: SqliteGoalStore | undefined;
    try {
      db.exec("BEGIN IMMEDIATE");
      const row = db.prepare("SELECT * FROM watch WHERE id=1").get();
      if (!row) throw new Error("no_delegation");
      prepare(db);
      const watch = { db, terms: JSON.parse(String(row.terms)) as Contract, ownerKey: String(row.key), stopped: !!row.stopped };
      store = new SqliteGoalStore(ledger);
      await store.migrate();
      const prior = await inspect(db, store, ref, watch);
      if (fn && prior.status === "cancelled") throw new Error("cancelled");
      await fn?.(store, watch, prior);
      if (fn && watch.stopped) db.exec("UPDATE watch SET stopped=1");
      const report = fn ? await inspect(db, store, ref, watch) : prior;
      db.exec("COMMIT");
      // An outstanding problem stays visible in status even when no new prompt is due.
      const notice = report.prompts > prior.prompts ? report.alert : undefined;
      return { ...report, notice };
    } finally {
      store?.close();
      db.close();
    }
  }
  return {
    status: () => command(),
    async history(after = 0, limit = 64) {
      await command();
      const db = new DatabaseSync(path, { readOnly: true });
      try { return history(db, after, limit); } finally { db.close(); }
    },
    acknowledge: (id: string) => command(async (_, { db }) => {
      if (!db.prepare("UPDATE attention SET acknowledged=1 WHERE id=?").run(id).changes)
        throw new Error("stale_attention");
    }),
    async forward(outbox: Pick<AgentStore, "enqueueOutbox">, agentId: string, channel: string) {
      const report = await command();
      const { pending } = report;
      if (!pending || pending.acknowledged || pending.forwarded) return report;
      // Never hold the projection lock over transport I/O. A lost receipt
      // retries with the same ID. A newer issue cannot be marked forwarded.
      const receipt = await GoalRuntime.notify(outbox, ref,
        { id: pending.id, agentId, channel, subject: "Release Watch", body: pending.body });
      if (receipt.status === "suppressed" && receipt.suppression_reason !== "dedupe_window")
        return report;
      return command(async (_, { db }) => {
        db.prepare("UPDATE attention SET forwarded=1 WHERE id=?").run(pending.id);
      });
    },
    observe(snapshot: Snapshot) {
      const input = validate(snapshot);
      return command((store, watch, before) => advance(store, watch, before, input));
    },
    approve(seq: number, actor: string) {
      return command(async (store, { terms, ownerKey }) => {
        if (actor !== terms.owner) throw new Error("wrong_owner");
        await store.approve(ref, ownerKey, seq, Buffer.from(JSON.stringify({ actor, seq })));
      });
    },
    cancel: () => command(async (store, watch, { current, seq }) => {
      if (current && current !== "accepted") await store.stop(ref, watch.ownerKey, seq, "cancelled");
      watch.stopped = true;
    }),
  };
}
