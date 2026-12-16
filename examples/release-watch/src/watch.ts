import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { approvalResolution, SqliteAgentStore, type AgentStore } from "@deepstrike/sdk";
import { GoalRuntime } from "@deepstrike/sdk/goals";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";
import { pageAgent } from "./agent.js";
import { history, inspect, prepare, type Language } from "./view.js";
import { confirmed, contractOf, mandateTerms, type Contract, type Proposal } from "./proposal.js";

export { propose } from "./proposal.js";
export interface Snapshot {
  seq: number;
  tag: string;
  en: string | null;
  zh: string | null;
}
/** The owner's side: the goal key and the confirmed terms. Never in the deletable view. */
type Owner = { key: string; terms: Mandate.MandateTerms; digest: string; stopped?: boolean };
type Watch = { db: DatabaseSync; ownerKey: string; terms: Contract; stopped: boolean; agents: AgentStore; dir: string };
const ref = { tenantId: "demo", goalId: "deepstrike-install" };
const version = /^\d+\.\d+\.\d+$/;
const settleMs = 60_000;

function validate(s: Snapshot) {
  if (!Number.isSafeInteger(s.seq) || s.seq < 1 || typeof s.tag !== "string" ||
      !s.tag.startsWith("v") || !version.test(s.tag.slice(1))) throw new Error("invalid_snapshot");
  for (const value of [s.en, s.zh])
    if (value !== null && (typeof value !== "string" || !version.test(value))) throw new Error("invalid_version");
  return { seq: s.seq, tag: s.tag, en: s.en, zh: s.zh };
}

const ownerPath = (dir: string) => join(dir, "owner.json");
function readOwner(dir: string): Owner {
  return JSON.parse(readFileSync(ownerPath(dir), "utf8"));
}
function writeOwner(dir: string, owner: Owner) {
  writeFileSync(ownerPath(dir), JSON.stringify(owner), { mode: 0o600 });
  chmodSync(ownerPath(dir), 0o600);
}

// The owner file holds the key and the confirmed terms until the first snapshot issues the
// mandate; from then on the ledger holds the terms. watch.sqlite is a disposable read model.
export function delegate(dir: string, draft: Proposal, fingerprint: string) {
  const contract = confirmed(draft, fingerprint);
  const { terms, digest } = Mandate.draft(mandateTerms(contract));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(ownerPath(dir))) throw new Error("already_delegated");
  // Create the ledger once. Reopening a missing ledger must never reset the budget.
  new DatabaseSync(join(dir, "goals.sqlite")).close();
  writeOwner(dir, { key: goalKey(), terms, digest });
  return openWatch(dir);
}

type Report = Awaited<ReturnType<typeof inspect>>;
type Store = SqliteGoalStore;

function verifier(input: Snapshot, checker: string) {
  // The host's checker decides. The agent's text never does (M-08).
  return (_: unknown, lang: string) => {
    const observed = input[lang as Language];
    const evidence = { seq: input.seq, tag: input.tag, lang, observed, checker };
    const verdict = observed === null ? "unknown" : observed === input.tag.slice(1) ? "pass" : "fail";
    return { verdict, evidence: Buffer.from(JSON.stringify(evidence)) } as const;
  };
}

async function check(store: Store, watch: Watch, input: Snapshot, workerKey: string, missing: Language[]) {
  for (const lang of missing) {
    const result = await Mandate.dispatch({
      store, ref, workerKey, agentStore: watch.agents, criterion: lang, leaseMs: 30_000,
      agent: pageAgent(input, lang, join(watch.dir, "issues.jsonl")),
      goal: "核对 " + lang + " 安装页是否声明 " + input.tag,
      verify: verifier(input, watch.terms.checkerVersion),
    });
    // Nothing to claim, or the run waits for the owner to approve an issue.
    if (!result || result.status === "parked" || result.verdict !== "pass") return;
  }
}

async function advance(store: Store, watch: Watch, before: Report, input: Snapshot) {
  const { ownerKey, terms } = watch;
  const previous = before.rounds.at(-1);
  if (input.seq <= before.seq) {
    if (!isDeepStrictEqual(history(watch.db, input.seq - 1, 1)[0]?.snapshot, input)) throw new Error("event_conflict");
    if (input.seq < before.seq || previous?.issue || before.current !== "waiting" || before.waiting) return;
    // Identical redelivery after an interrupted round continues only missing checks.
  } else {
    if (input.seq !== before.seq + 1) throw new Error("sequence_gap");
    if (before.status !== "watching") throw new Error(before.status);
    if (before.current === "waiting" && !previous?.issue && !before.waiting) throw new Error("resume_previous_snapshot");
    if (previous) {
      // A newer snapshot supersedes a run still waiting on an issue approval.
      const head = await store.read(ref, ownerKey);
      await store.observe(ref, ownerKey, before.seq, input, previous.snapshot.tag === input.tag ? "observation" : "round");
      if (head.lease?.parked) await watch.agents.completeRun({ tenant_id: ref.tenantId, run_id: head.lease.parked.runId,
        status: "cancelled", output_json: { reason: "superseded" }, tokens_used: 0, cost_used_usd: 0, lease: null,
        acked_inbox_ids: [], now_ms: Date.now() });
    } else {
      const owner = readOwner(watch.dir);
      await Mandate.issue(store, { tenantId: ref.tenantId, mandateId: ref.goalId, target: input,
        terms: owner.terms, digest: owner.digest, ownerKey });
    }
  }

  const { grants, projection } = await store.read(ref, ownerKey);
  if (projection.status !== "waiting") return;
  // A previous process may have died between a grant, a claim and its receipt.
  for (const grant of grants) await store.revoke(ref, ownerKey, input.seq, grant.host, grant.grantSeq);
  const current = await store.read(ref, ownerKey);
  if (current.projection.status !== "waiting") return;
  const order: Language[] = terms.ordering === "history" && before.lastFailure === "zh" ? ["zh", "en"] : ["en", "zh"];
  const missing = order.filter(lang => current.projection.remaining.includes(lang));
  const workerKey = await store.grant(ref, ownerKey, input.seq, "reader", missing);
  await check(store, watch, input, workerKey, missing);
  // The worker credential lives only for this command; a parked run is resumed under a new grant.
  writeFileSync(join(watch.dir, "worker.key"), workerKey, { mode: 0o600 });
}

export function openWatch(dir: string) {
  const path = join(dir, "watch.sqlite");
  async function command(fn?: (store: Store, watch: Watch, before: Report) => Promise<void>) {
    if (!existsSync(ownerPath(dir))) throw new Error("no_delegation");
    const ledger = join(dir, "goals.sqlite");
    if (!existsSync(ledger)) throw new Error("missing_goal_ledger");
    const owner = readOwner(dir);
    const db = new DatabaseSync(path);
    let store: Store | undefined;
    try {
      db.exec("BEGIN IMMEDIATE");
      prepare(db);
      store = new SqliteGoalStore(ledger);
      await store.migrate();
      const agents = SqliteAgentStore.open(join(dir, "agents.sqlite"));
      // Once issued, the ledger is the only source of the terms; the owner file must agree.
      const head = await store.read(ref, owner.key).catch(e => {
        if (e.message === "goal_not_found") return null;
        throw e;
      });
      const terms = head ? Mandate.termsOf(head.contract) : owner.terms;
      if (Mandate.draft(terms).digest !== owner.digest) throw new Error("terms_mismatch");
      const watch: Watch = { db, terms: contractOf(terms), ownerKey: owner.key, stopped: !!owner.stopped, agents, dir };
      const prior = await inspect(db, store, ref, watch);
      if (fn && prior.status === "cancelled") throw new Error("cancelled");
      await fn?.(store, watch, prior);
      if (fn && watch.stopped && !owner.stopped) writeOwner(dir, { ...owner, stopped: true });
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
    /** The owner's answer to the agent's proposed issue. Denial files nothing. */
    decide(approved: boolean, actor: string) {
      return command(async (store, watch) => {
        if (actor !== watch.terms.owner) throw new Error("wrong_owner");
        const head = await store.read(ref, watch.ownerKey);
        const parked = head.lease?.parked;
        if (!parked) throw new Error("no_pending_issue");
        const suspension = await watch.agents.loadSuspension(ref.tenantId, parked.suspensionId);
        if (!suspension) throw new Error("no_pending_issue");
        const snapshot = head.contract.target as Snapshot;
        const lang = head.lease!.criterion as Language;
        const workerKey = readFileSync(join(dir, "worker.key"), "utf8");
        const result = await Mandate.resume({
          store, ref, workerKey, agentStore: watch.agents, leaseMs: 30_000,
          agent: pageAgent(snapshot, lang, join(dir, "issues.jsonl")),
          resolution: approvalResolution(suspension.kind, { approved, responder: actor }),
          verify: verifier(snapshot, watch.terms.checkerVersion),
        });
        // A lagging page still fails its criterion after the issue is filed; checks resume on the next snapshot.
        if (result.status === "settled" && result.verdict === "pass") {
          const rest = head.projection.remaining.filter(l => l !== lang) as Language[];
          await check(store, watch, snapshot, workerKey, rest);
        }
      });
    },
    /** The four questions, from the ledger and the run store. No model is called. */
    async mandate() {
      const owner = readOwner(dir);
      const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
      try {
        return await Mandate.status(store, { ref, ownerKey: owner.key, settleMs,
          agentStore: SqliteAgentStore.open(join(dir, "agents.sqlite")) });
      } finally { store.close(); }
    },
    /** Stop the mandate. The ledger records the stop; a run waiting on an approval is closed. */
    cancel: () => command(async (store, watch, { current }) => {
      if (current) await Mandate.terminate(store, { ref, ownerKey: watch.ownerKey, reason: "cancelled", agentStore: watch.agents });
      watch.stopped = true;
    }),
  };
}
