/** Transactional, tenant-scoped persistence for trusted Goals hosts. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { advanceGoalCheckpoint, replayGoal } from "./native.js";
import type { AgentStore, BlobStore } from "./native.js";
import { proofFor, readProof, transferBlob, validateManifest, type ExternalProof } from "./goal_blobs.js";
import type { Evidence, Decision, GoalAction, GoalContract, GoalEvent, GoalPolicy, GoalProjection, GoalReplay, GoalUsage, Limits } from "./goals.js";

export interface GoalRef { tenantId: string; goalId: string }
/**
 * `terms` is an optional application-defined JSON object recorded with every
 * contract version (for example the confirmed terms of a mandate). `limits.interrupts`
 * caps how many decisions `attend` may deliver as interrupts over the goal's life.
 */
export type StoredContract = GoalContract<unknown, string, Limits & { interrupts?: number }> & {
  requireApproval: boolean;
  terms?: Record<string, unknown>;
};
/** A run parked on a suspension. While parked, the lease neither expires nor admits results. */
export interface ParkedRun {
  runId: string;
  suspensionId: string;
  /** The run's usage so far. With `metered`, already settled in the ledger and shown only for the run's total. */
  usage?: GoalUsage;
  metered?: boolean;
  /** Optional host binding for the exact requests and execution contract. */
  resumeDigest?: string;
}
export interface GoalLease {
  host: string;
  version: number;
  criterion: string;
  charge: number;
  generation: string;
  expiresAt: number;
  parked?: ParkedRun;
}
export type AttentionLevel = "interrupt" | "digest";
type Grant = { grantSeq: number; host: string; digest: string; criteria: string[] };
type Transfer = { to: string; fromSeq: number };
const maxRetired = 16;
type Head = {
  schema: 1;
  ownerDigest: string;
  contract: StoredContract;
  projection: GoalProjection;
  grants: Grant[];
  lease?: GoalLease;
  frozen?: Transfer;
  attention?: { interrupts: number; digests: number };
  /** Only running generations can earn usage. Keep a bounded window for late first reports. */
  retired?: string[];
  settled?: boolean;
  /** Run total for closing a suspended attempt, including its earlier metered stretches. */
  runUsage?: GoalUsage;
  /** Retained across expiry reads and failed cleanup until the next claim. */
  abandoned?: { charge: number; usage?: GoalUsage };
  /** The parked run a stop dropped, so a retried stop can still close it. */
  stopped?: ParkedRun;
  at: number;
  seq: number;
  hash: string;
};
type Entry = {
  kind: string;
  at: number;
  events: GoalEvent[];
  host?: string;
  grantSeq?: number;
  criteria?: string[];
  contract?: StoredContract;
  receipt?: string;
  /** Binds a metering receipt to the original grant without publishing its digest. */
  meteredBy?: string;
  evidence?: string;
  destination?: string;
  blob?: ExternalProof;
  operation?: { tool: string; args: string };
  run?: ParkedRun;
  decision?: string;
  level?: AttentionLevel;
};
/** Sequence is local to this goal. The digest also identifies the immutable fact after migration. */
export type GoalChange = Entry & { seq: number; hash: string };
type Row = { body: string; hash: string; seq: number | string; bytes: Uint8Array | null; receipt?: string | null };
type Value = string | number | Buffer | null;
export interface GoalStoreOptions {
  clock?: () => number;
  blobs?: BlobStore;
  /** Optional trusted WASM runtime when the native Node addon is unavailable. */
  runtime?: {
    replayGoal(log: GoalReplay): unknown;
    advanceGoalCheckpoint(log: GoalReplay, state: GoalProjection): unknown;
  };
}
export interface GoalConnection {
  runtime?: GoalStoreOptions["runtime"];
  rows<T>(sql: string, params?: Value[]): Promise<T[]>;
  now(): Promise<number>;
  lock: string;
  lockSchema?(): Promise<void>;
  lockCreation?(ref: GoalRef): Promise<void>;
}
export interface GoalDatabase {
  // Immutable prefix only. A migration never holds a write lock on both sites.
  readPage<T>(sql: string, params: Value[]): Promise<T[]>;
  transaction<T>(run: (connection: GoalConnection) => Promise<T>): Promise<T>;
}

// Use the same SQL and exact JSON bytes on both backends. Never interpolate identifiers.
const ddl = [
  "CREATE TABLE IF NOT EXISTS ds_goal_import_v1 (tenant TEXT NOT NULL, goal TEXT NOT NULL, site TEXT NOT NULL, tip TEXT NOT NULL, owner_digest TEXT NOT NULL, cursor_seq BIGINT NOT NULL, PRIMARY KEY(tenant,goal))",
  "CREATE TABLE IF NOT EXISTS ds_goal_parts_v1 (tenant TEXT NOT NULL, goal TEXT NOT NULL, tip TEXT NOT NULL, digest TEXT NOT NULL, part INTEGER NOT NULL, bytes BYTEA NOT NULL, PRIMARY KEY(tenant,goal,tip,digest,part))",
  "CREATE TABLE IF NOT EXISTS ds_goal_site_v1 (singleton INTEGER PRIMARY KEY, site TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ds_goal_heads_v1 (tenant TEXT NOT NULL, goal TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(tenant,goal))",
  "CREATE TABLE IF NOT EXISTS ds_goal_log_v1 (tenant TEXT NOT NULL, goal TEXT NOT NULL, seq BIGINT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, receipt TEXT, bytes BYTEA, PRIMARY KEY(tenant,goal,seq), UNIQUE(tenant,goal,receipt))",
];
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const goalKey = () => randomBytes(32).toString("hex");
function digest(key: string) {
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) throw new Error("unauthorized");
  return sha(key);
}
function name(s: string) {
  if (typeof s !== "string" || !s.trim() || s.includes("\0") || s.length > 512) throw new Error("invalid_id");
  return s;
}
const ids = (ref: GoalRef) => [name(ref.tenantId), name(ref.goalId)];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const policy = (spec: StoredContract): GoalPolicy => ({
  budget: spec.limits?.budget, deadline: spec.limits?.deadline, requireApproval: spec.requireApproval,
});
function input(spec: StoredContract, events: GoalEvent[]): GoalReplay {
  const { goalId, owner, criteria } = spec;
  return { schema: 1, goalId, owner, criteria, policy: policy(spec), events };
}
function validate(spec: StoredContract) {
  name(spec.goalId);
  name(spec.owner);
  name(spec.checkerVersion);
  spec.criteria.forEach(name);
  if (spec.target == null || typeof spec.requireApproval !== "boolean") throw new Error("invalid_contract");
  if (spec.terms !== undefined && (spec.terms === null || typeof spec.terms !== "object" || Array.isArray(spec.terms)))
    throw new Error("invalid_terms");
  for (const [k, n] of Object.entries(spec.limits ?? {}))
    if (!["budget", "deadline", "interrupts"].includes(k) || !Number.isSafeInteger(n) || n < 0)
      throw new Error("unsupported_limit");
}
function project(db: GoalConnection, ledger: GoalReplay, prior?: GoalProjection): GoalProjection {
  if (db.runtime) return (prior ? db.runtime.advanceGoalCheckpoint(ledger, prior) :
    db.runtime.replayGoal(ledger)) as GoalProjection;
  return prior ? advanceGoalCheckpoint(ledger, prior) : replayGoal(ledger);
}
function owner(head: Head, key: string) {
  if (head.ownerDigest !== digest(key)) throw new Error("unauthorized");
}
function authorized(head: Head, key: string) {
  const hash = digest(key);
  const grant = head.grants.find(g => g.digest === hash);
  if (!grant) throw new Error("unauthorized");
  return grant;
}
function current(head: Head, version: number) {
  if (head.frozen) throw new Error("goal_moved");
  if (version !== head.contract.version) throw new Error("stale_version");
}
function view(h: Head) {
  const { contract, projection, seq, lease, frozen } = h;
  const attention = h.attention ?? { interrupts: 0, digests: 0 };
  return { contract, projection, seq, lease, frozen, attention, abandoned: h.abandoned,
    grants: h.grants.map(({ host, criteria, grantSeq }) => ({ host, criteria, grantSeq })) };
}
// Renewal changes the expiry, but does not start a new stretch of work.
function meterReceipt({ version, charge, generation }: GoalLease) {
  return sha(JSON.stringify(["metered", version, charge, generation]));
}
function meterIdentity(l: GoalLease, grantDigest: string) {
  return sha(JSON.stringify(["meter", grantDigest, l.host, l.version, l.criterion, l.charge, l.generation]));
}
function retire(h: Head) {
  const l = h.lease;
  if (!l || l.parked || h.settled) return;
  const grant = h.grants.find(g => g.host === l.host);
  if (!grant) return;
  const retired = h.retired ??= [];
  retired.push(meterIdentity(l, grant.digest));
  retired.splice(0, Math.max(0, retired.length - maxRetired));
}
const usageFields = ["tokens", "toolCalls", "durationMs", "costMicros"] as const;
function meterable(usage: GoalUsage): GoalUsage {
  if (usage === null || typeof usage !== "object" || Object.keys(usage).length !== usageFields.length ||
      usageFields.some(k => !Number.isSafeInteger(usage[k]) || usage[k] < 0)) throw new Error("invalid_usage");
  return { tokens: usage.tokens, toolCalls: usage.toolCalls, durationMs: usage.durationMs, costMicros: usage.costMicros };
}
/** A lease that can still be lost to expiry. A parked lease waits for a decision instead. */
const expired = (l: GoalLease | undefined, now: number) => !!l && !l.parked && now >= l.expiresAt;
function expiry(h: Head, now: number, duration: number) {
  if (!Number.isSafeInteger(duration) || duration < 1 || !Number.isSafeInteger(now + duration))
    throw new Error("invalid_duration");
  return Math.min(now + duration, h.contract.limits?.deadline ?? Number.MAX_SAFE_INTEGER);
}
function fence(h: Head, key: string, lease: GoalLease, now: number, parked = false) {
  current(h, lease.version);
  const grant = authorized(h, key);
  if (grant.host !== lease.host || !grant.criteria.includes(lease.criterion) ||
      !h.lease || !isDeepStrictEqual(h.lease, lease) ||
      now >= (parked ? h.contract.limits?.deadline ?? Infinity : h.lease.expiresAt))
    throw new Error("stale_lease");
  if (!h.lease.parked !== !parked) throw new Error(parked ? "not_parked" : "lease_parked");
  return grant;
}
function chain(ref: GoalRef, prev: string, seq: number, body: string) {
  return sha(JSON.stringify([...ids(ref), prev, seq, body]));
}
async function load(db: GoalConnection, ref: GoalRef) {
  const [row] = await db.rows<{ body: string; hash: string }>(
    "SELECT body,hash FROM ds_goal_heads_v1 WHERE tenant=? AND goal=?" + db.lock, ids(ref));
  if (!row) return;
  if (sha(JSON.stringify([...ids(ref), row.body])) !== row.hash) throw new Error("corrupt_checkpoint");
  const h: Head = JSON.parse(row.body);
  if (h.schema !== 1 || h.contract.goalId !== ref.goalId) throw new Error("invalid_checkpoint");
  return h;
}
async function save(db: GoalConnection, ref: GoalRef, head: Head, create = false) {
  const body = JSON.stringify(head);
  const hash = sha(JSON.stringify([...ids(ref), body]));
  if (create) await db.rows("INSERT INTO ds_goal_heads_v1(tenant,goal,body,hash) VALUES(?,?,?,?)", [...ids(ref), body, hash]);
  else await db.rows("UPDATE ds_goal_heads_v1 SET body=?,hash=? WHERE tenant=? AND goal=?", [body, hash, ...ids(ref)]);
}
async function insert(db: GoalConnection, ref: GoalRef, row: Row, receipt?: string) {
  await db.rows("INSERT INTO ds_goal_log_v1(tenant,goal,seq,body,hash,receipt,bytes) VALUES(?,?,?,?,?,?,?)",
    [...ids(ref), Number(row.seq), row.body, row.hash, receipt ?? null, row.bytes ? Buffer.from(row.bytes) : null]);
}

/** Journal run ID of the single irreversible effect of a criterion at a version (`runEffect`). */
export function effectRunId(ref: GoalRef, version: number, criterion: string) {
  return "goal:" + sha(JSON.stringify(["effect", ...ids(ref), version, criterion]));
}

// One locked command may abandon a crashed attempt and start another. Its
// actions, receipt, evidence and bounded checkpoint commit in one transaction.
class Change {
  entry: Entry;
  bytes: Buffer | null = null;
  constructor(readonly db: GoalConnection, readonly ref: GoalRef, readonly head: Head, readonly now: number) {
    this.entry = { kind: "", at: now, events: [] };
  }
  /** `version` is the contract version the fact belongs to; only the fold decides whether an earlier one is admitted. */
  emit(action: GoalAction, version = this.head.contract.version) {
    const h = this.head;
    const event: GoalEvent = { goalId: this.ref.goalId, version, at: this.now,
      id: (h.seq + 1) + "/" + this.entry.events.length, action };
    h.projection = project(this.db, input(h.contract, [event]), h.projection);
    this.entry.events.push(event);
  }
  abandon() {
    const l = this.head.lease;
    if (!l) return;
    this.emit({ type: "abandoned", criterion: l.criterion, charge: l.charge });
    this.drop();
  }
  expire() {
    const h = this.head;
    if (h.frozen) return;
    if (this.now >= (h.contract.limits?.deadline ?? Infinity)) {
      if (["accepted", "cancelled"].includes(h.projection.status) ||
          (h.projection.status === "expired" && !h.lease)) return;
      this.emit({ type: "tick" });
      this.drop();
      this.entry.kind = "expired";
    } else if (expired(h.lease, this.now)) {
      this.abandon();
      this.entry.kind = "lease_expired";
    }
  }
  /**
   * Remove the lease. A run parked by a host that predates metering carries its usage on the
   * lease alone: settle it first, so dropping the lease never drops what the run consumed.
   */
  drop() {
    const l = this.head.lease;
    const run = l?.parked;
    if (l && run?.usage && !run.metered) this.emit({ type: "metered", charge: l.charge, usage: run.usage }, l.version);
    if (l) this.head.abandoned = { charge: l.charge, usage: run?.usage ?? this.head.runUsage };
    this.endStretch(true);
  }
  endStretch(allowLateUsage: boolean) {
    if (allowLateUsage) retire(this.head);
    delete this.head.settled;
    delete this.head.runUsage;
    delete this.head.lease;
  }
  async receipt(id: string): Promise<Entry | undefined> {
    const [row] = await this.db.rows<Row>("SELECT body FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND receipt=?",
      [...ids(this.ref), id]);
    return row && JSON.parse(row.body);
  }
  async requireUnsettled(lease: GoalLease) {
    // An older host may have committed a meter receipt without setting the checkpoint flag.
    if (this.head.settled || (this.head.projection.usage && await this.receipt(meterReceipt(lease))))
      throw new Error("usage_conflict");
  }
  async commit() {
    const h = this.head;
    const body = JSON.stringify(this.entry);
    h.at = this.now;
    h.seq++;
    h.hash = chain(this.ref, h.hash, h.seq, body);
    await insert(this.db, this.ref, { body, seq: h.seq, hash: h.hash, bytes: this.bytes }, this.entry.receipt);
    await save(this.db, this.ref, h, h.seq === 1);
  }
}

export class GoalStore {
  constructor(private readonly database: GoalDatabase, private readonly blobs?: BlobStore) {}

  async migrate() {
    return this.database.transaction(async db => {
      await db.lockSchema?.();
      for (const sql of ddl) await db.rows(sql);
      await db.rows("INSERT INTO ds_goal_site_v1(singleton,site) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING", [randomUUID()]);
    });
  }

  async create(tenantId: string, contract: StoredContract, ownerKey: string) {
    validate(contract);
    const spec = copy(contract);
    const ref = { tenantId, goalId: spec.goalId };
    if (spec.version !== 1) throw new Error("invalid_version");
    return this.database.transaction(async db => {
      await db.lockCreation?.(ref);
      if (await load(db, ref)) throw new Error("goal_exists");
      if (await incoming(db, ref)) throw new Error("transfer_pending");
      const projection = project(db, input(spec, []));
      const now = await db.now();
      const h: Head = { schema: 1, contract: spec, ownerDigest: digest(ownerKey), projection, grants: [],
        seq: 0, at: now, hash: "" };
      const change = new Change(db, ref, h, now);
      change.entry.kind = "created";
      change.entry.contract = spec;
      change.emit({ type: "tick" });
      await change.commit();
      return view(h);
    });
  }

  // Sample the authoritative clock only after acquiring the write lock.
  private change<T>(ref: GoalRef, fn: (change: Change) => Promise<T> | T) {
    ref = copy(ref);
    return this.database.transaction(async db => {
      const h = await load(db, ref);
      if (!h) throw new Error("goal_not_found");
      const now = Math.max(h.at, await db.now());
      const change = new Change(db, ref, h, now);
      const result = await fn(change);
      if (change.entry.kind) await change.commit();
      return result;
    });
  }

  async read(ref: GoalRef, key: string) {
    return this.change(ref, c => {
      const h = c.head;
      owner(h, key);
      c.expire();
      return h;
    }).then(view);
  }

  async grant(ref: GoalRef, ownerKey: string, version: number, host: string, criteria: string[]) {
    const key = goalKey();
    const scope = [...new Set(criteria)];
    return this.change(ref, c => {
      const h = c.head;
      owner(h, ownerKey);
      current(h, version);
      if (h.projection.status !== "waiting" || c.now >= (h.contract.limits?.deadline ?? Infinity) ||
          !scope.length || scope.some(id => !h.contract.criteria.includes(id))) throw new Error("invalid_grant");
      if (h.grants.some(g => g.host === host)) throw new Error("already_granted");
      h.grants.push({ grantSeq: h.seq + 1, host: name(host), digest: digest(key), criteria: scope });
      Object.assign(c.entry, { kind: "granted", host, criteria: scope });
      return key;
    });
  }

  async revoke(ref: GoalRef, ownerKey: string, version: number, host: string, grantSeq: number) {
    return this.change(ref, c => {
      const h = c.head;
      owner(h, ownerKey);
      current(h, version);
      // An old revoke command must not revoke a later grant to the same host.
      if (!h.grants.some(g => g.host === host && g.grantSeq === grantSeq)) return false;
      if (h.lease?.host === host) {
        if (c.now >= (h.contract.limits?.deadline ?? Infinity)) {
          c.emit({ type: "tick" });
          c.drop();
        } else c.abandon();
      }
      h.grants = h.grants.filter(g => g.host !== host);
      Object.assign(c.entry, { kind: "revoked", host, grantSeq });
      return true;
    });
  }

  async claim(ref: GoalRef, key: string, version: number, criterion: string, durationMs: number, expectedSeq?: number) {
    return this.change(ref, c => {
      const h = c.head;
      current(h, version);
      const grant = authorized(h, key);
      if (!grant.criteria.includes(criterion)) throw new Error("out_of_scope");
      // A host that cleaned up an abandoned attempt outside this lock must claim against that same snapshot.
      if (expectedSeq !== undefined && h.seq !== expectedSeq) return null;
      if (h.projection.status !== "waiting" || !h.projection.remaining.includes(criterion) ||
          c.now >= (h.contract.limits?.deadline ?? Infinity) || (h.lease && !expired(h.lease, c.now))) return null;
      if (h.lease) {
        c.abandon();
        c.entry.kind = "lease_expired";
        if (h.projection.status !== "waiting") return null;
      }
      const charge = h.projection.used + 1;
      c.emit({ type: "started", criterion, charge });
      delete h.abandoned;
      h.lease = { host: grant.host, criterion, version, charge, generation: randomUUID(),
        expiresAt: expiry(h, c.now, durationMs) };
      Object.assign(c.entry, { kind: "claimed", host: grant.host });
      return h.lease;
    });
  }

  async renew(ref: GoalRef, key: string, lease: GoalLease, durationMs: number) {
    return this.change(ref, c => {
      fence(c.head, key, lease, c.now);
      const l = c.head.lease!;
      l.expiresAt = Math.max(l.expiresAt, expiry(c.head, c.now, durationMs));
      Object.assign(c.entry, { kind: "renewed", host: l.host });
      return l;
    });
  }

  /** Fails unless the lease is still current and unparked. Writes nothing. */
  async check(ref: GoalRef, key: string, lease: GoalLease) {
    await this.change(ref, c => { fence(c.head, key, lease, c.now); });
  }

  /**
   * What a grant holder may see: the contract it works under, the progress
   * and cumulative usage. Owner data (grants, attention, evidence) stays private.
   * With `expire`, retire an expired lease before returning the sequence for a conditional claim.
   */
  async contractFor(ref: GoalRef, key: string, { expire = false } = {}) {
    return this.change(ref, c => {
      const h = c.head;
      if (h.frozen) throw new Error("goal_moved");
      authorized(h, key);
      if (expire) c.expire();
      return h;
    }).then(({ contract, projection, lease, seq, abandoned }) => ({ contract, projection, lease, seq, abandoned }));
  }

  /**
   * Park the lease while its run waits for a decision. The charge stays spent,
   * no other host can claim, and revocation, stop, revision or deadline still end it.
   */
  async park(ref: GoalRef, key: string, lease: GoalLease, run: ParkedRun) {
    const parked = copy({ runId: name(run.runId), suspensionId: name(run.suspensionId),
      ...(run.resumeDigest !== undefined ? { resumeDigest: name(run.resumeDigest) } : {}),
      ...(run.usage ? { usage: run.usage } : {}), ...(run.metered ? { metered: true } : {}) });
    return this.change(ref, async c => {
      const grant = fence(c.head, key, lease, c.now);
      const running = c.head.lease!;
      // Legacy parked usage is settled on resume or drop, never again as a late report.
      const carrying = !!parked.usage && !parked.metered;
      if (carrying) await c.requireUnsettled(running);
      c.endStretch(!carrying);
      c.head.lease = { ...running, generation: randomUUID(), parked };
      Object.assign(c.entry, { kind: "parked", host: grant.host, run: parked });
      return c.head.lease;
    });
  }

  /** Resume a parked lease for another `durationMs`. Returns the fresh lease and the parked run. */
  async unpark(ref: GoalRef, key: string, lease: GoalLease, durationMs: number) {
    return this.change(ref, c => {
      const grant = fence(c.head, key, lease, c.now, true);
      const { parked, ...rest } = c.head.lease!;
      // Keep the original charge, but fence both the parked token and the
      // prior worker even when the clock or deadline yields the same expiry.
      c.head.lease = { ...rest, generation: randomUUID(), expiresAt: expiry(c.head, c.now, durationMs) };
      if (parked?.metered) c.head.runUsage = parked.usage;
      Object.assign(c.entry, { kind: "unparked", host: grant.host, run: parked });
      return { lease: c.head.lease, run: parked! };
    });
  }

  /**
   * Record that a decision reached the owner. Idempotent per decision ID. An
   * interrupt beyond `limits.interrupts` is recorded and returned as a digest.
   */
  async attend(ref: GoalRef, key: string, decision: string, level: AttentionLevel) {
    if (level !== "interrupt" && level !== "digest") throw new Error("invalid_level");
    const receipt = sha(JSON.stringify(["attention", name(decision)]));
    return this.change(ref, async c => {
      const h = c.head;
      owner(h, key);
      if (h.frozen) throw new Error("goal_moved");
      const [old] = await c.db.rows<Row>("SELECT body FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND receipt=?",
        [...ids(c.ref), receipt]);
      if (old) return { first: false, level: (JSON.parse(old.body) as Entry).level! };
      const counts = h.attention ??= { interrupts: 0, digests: 0 };
      const granted: AttentionLevel = level === "interrupt" &&
        counts.interrupts < (h.contract.limits?.interrupts ?? Infinity) ? "interrupt" : "digest";
      if (granted === "interrupt") counts.interrupts++;
      else counts.digests++;
      Object.assign(c.entry, { kind: "attention", receipt, decision, level: granted });
      return { first: true, level: granted };
    });
  }

  /**
   * One irreversible operation per criterion/version. Only the first intent
   * holder may dispatch. Recovery requires the shared durable AgentStore.
   */
  async runEffect(ref: GoalRef, key: string, lease: GoalLease, journal: AgentStore, tool: string,
    args: Uint8Array, execute: (idempotencyKey: string) => Promise<unknown>) {
    ref = copy(ref);
    lease = copy(lease);
    const operation = { tool: name(tool), args: sha(args) };
    const run_id = effectRunId(ref, lease.version, lease.criterion);
    const receipt = run_id.slice("goal:".length);
    const id = { tenant_id: ref.tenantId, run_id, call_id: "effect" };
    const check = () => this.change(ref, c => fence(c.head, key, lease, c.now));
    const first = await this.change(ref, async c => {
      fence(c.head, key, lease, c.now);
      const [old] = await c.db.rows<Row>("SELECT body FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND receipt=?",
        [...ids(ref), receipt]);
      if (old) {
        if (!isDeepStrictEqual(JSON.parse(old.body).operation, operation)) throw new Error("effect_conflict");
        return false;
      }
      Object.assign(c.entry, { kind: "effect_intent", receipt, operation, host: lease.host });
      return true;
    });
    // A migrated intent must also block a retry pointing to an empty journal.
    if (first) {
      const begin = await journal.beginToolEffect({ ...id, tool_name: tool, args_sha256: operation.args,
        side_effect: "write_irreversible", lease: null, now_ms: Date.now() });
      if (begin.status === "proceed") {
        await check();
        const result = await execute(id.run_id);
        await journal.finishToolEffect({ ...id, status: "committed", result_envelope_json: result,
          lease: null, now_ms: Date.now() });
        await check();
        return result;
      }
    }
    const records = await journal.listToolEffects?.({ tenant_id: id.tenant_id, run_id: id.run_id });
    const recorded = records?.find(e => e.call_id === id.call_id && e.run_id === id.run_id && e.tenant_id === id.tenant_id);
    if (!recorded || recorded.status !== "committed") throw new Error("effect_reconciliation_required");
    if (recorded.tool_name !== tool || recorded.args_sha256 !== operation.args ||
        recorded.side_effect !== "write_irreversible") throw new Error("effect_conflict");
    await check();
    return recorded.result_envelope_json;
  }


  /**
   * Settle what one stretch of an attempt consumed, apart from its verdict. Call it before
   * anything that may fail or wait: parking, checking evidence, reporting a lost lease. It is
   * admitted after the lease is gone (expiry, stop, revision, or revocation of the host that ran
   * it), because consumption happened either way. Idempotent per lease generation; another
   * amount for the same generation is a conflict. Only the original grant can retry.
   * Late first reports are bounded by maxRetired. Returns false for a repeat.
   */
  async meter(ref: GoalRef, key: string, lease: GoalLease, usage: GoalUsage) {
    usage = meterable(copy(usage));
    ref = copy(ref);
    lease = copy(lease);
    const { version, charge, host } = lease;
    const receipt = meterReceipt(lease);
    return this.change(ref, async c => {
      const h = c.head;
      if (h.frozen) throw new Error("goal_moved");
      const hash = digest(key);
      const meteredBy = meterIdentity(lease, hash);
      const entry = await c.receipt(receipt);
      const repeat = (entry: Entry) => {
        if (entry.host !== host || (entry.meteredBy !== undefined && entry.meteredBy !== meteredBy))
          throw new Error("unauthorized");
        const action = entry.events[0]?.action;
        if (action?.type !== "metered" || !isDeepStrictEqual(action.usage, usage)) throw new Error("usage_conflict");
        return false;
      };
      if (entry?.meteredBy) return repeat(entry);

      const granted = h.grants.some(g => g.digest === hash && g.host === host);
      const running = granted && h.lease && !h.lease.parked && meterIdentity(h.lease, hash) === meteredBy;
      // Pre-upgrade retired objects lack the generation and cannot authorize a first report.
      const retired = h.retired?.indexOf(meteredBy) ?? -1;
      if (!running && retired < 0) throw new Error(granted ? "invalid_meter" : "unauthorized");
      // Old receipts have no caller binding. Only honor them with independent lease proof.
      if (entry) return repeat(entry);
      if (running) {
        h.settled = true;
        const total = { ...usage };
        for (const k of usageFields) total[k] += h.runUsage?.[k] ?? 0;
        h.runUsage = total;
      } else h.retired!.splice(retired, 1);
      // Recorded under the version it was earned in, which may precede a revision.
      c.emit({ type: "metered", charge, usage }, version);
      Object.assign(c.entry, { kind: "metered", host, receipt, meteredBy });
      return true;
    });
  }

  /** The trusted host verifies the domain-specific observation before calling this method. */
  async complete(ref: GoalRef, key: string, lease: GoalLease, verdict: Decision["verdict"], evidence: Uint8Array | Evidence, usage?: GoalUsage) {
    if (usage !== undefined) usage = copy(usage);
    ref = copy(ref);
    lease = copy(lease);
    const inspect = async (c: Change, hash: string) => {
      const h = c.head;
      current(h, lease.version);
      const grant = authorized(h, key);
      const receipt = sha(JSON.stringify([grant.digest, lease.version, lease.generation, lease.host,
        lease.criterion, lease.charge, lease.expiresAt]));
      const entry = await c.receipt(receipt);
      if (entry) {
        const action = entry.events[0]?.action;
        if (entry.evidence !== hash || action?.type !== "checked" || action.verdict !== verdict || !isDeepStrictEqual(action.usage, usage))
          throw new Error("result_conflict");
        return null;
      }
      fence(h, key, lease, c.now);
      return { receipt, grant };
    };
    if (!(evidence instanceof Uint8Array)) {
      const refProof = copy(evidence);
      if (!await this.change(ref, c => inspect(c, refProof.sha256))) return false;
      evidence = refProof;
    }
    const { bytes, evidence: hash, blob } = await proofFor(this.blobs, ref.tenantId, evidence);
    return this.change(ref, async c => {
      // The lease can expire or be revoked during an external read.
      const admitted = await inspect(c, hash);
      if (!admitted) return false;
      const { grant, receipt } = admitted;
      if (usage !== undefined) await c.requireUnsettled(lease);
      c.emit({ type: "checked", criterion: lease.criterion, charge: lease.charge, verdict, sha256: hash, usage });
      c.endStretch(usage === undefined);
      Object.assign(c.entry, { kind: "checked", host: grant.host, evidence: hash, receipt, blob });
      c.bytes = bytes;
      return true;
    });
  }

  async approve(ref: GoalRef, key: string, version: number, proof: Uint8Array | Evidence) {
    ref = copy(ref);
    if (!(proof instanceof Uint8Array)) {
      proof = copy(proof);
      await this.change(ref, c => {
        owner(c.head, key);
        current(c.head, version);
      });
    }
    const { bytes, evidence, blob } = await proofFor(this.blobs, ref.tenantId, proof);
    return this.change(ref, c => {
      const h = c.head;
      owner(h, key);
      current(h, version);
      if (h.projection.status !== "awaiting_approval" ||
          c.now >= (h.contract.limits?.deadline ?? Infinity)) throw new Error("invalid_approval");
      c.emit({ type: "approved", actor: h.contract.owner });
      c.entry.kind = "approved";
      c.entry.evidence = evidence;
      c.entry.blob = blob;
      c.bytes = bytes;
    });
  }

  /**
   * New terms need fresh evidence. `amend` may also replace the recorded terms,
   * limits and sign-off rule; cumulative charges and usage always carry over.
   */
  revise(ref: GoalRef, key: string, version: number, target: unknown, amend?: {
    terms?: Record<string, unknown>; limits?: StoredContract["limits"]; requireApproval?: boolean;
  }) {
    return this.replaceTarget(ref, key, version, target, "revised", amend && copy(amend));
  }

  /** Fresh evidence required, unchanged authority, policy and cumulative charges. */
  async observe(ref: GoalRef, key: string, version: number, target: unknown, kind: "round" | "observation") {
    if (kind !== "round" && kind !== "observation") throw new Error("invalid_observation");
    return this.replaceTarget(ref, key, version, target, kind);
  }

  private async replaceTarget(ref: GoalRef, key: string, version: number, target: unknown,
    kind: "revised" | "round" | "observation", amend?: Parameters<GoalStore["revise"]>[4]) {
    const next = copy(target);
    return this.change(ref, c => {
      const h = c.head;
      owner(h, key);
      current(h, version);
      if (next == null) throw new Error("missing_target");
      const contract: StoredContract = { ...h.contract, version: version + 1, target: next };
      for (const field of ["terms", "limits", "requireApproval"] as const)
        if (amend && Object.hasOwn(amend, field)) Object.assign(contract, { [field]: amend[field] });
      validate(contract);
      c.emit(kind === "revised"
        ? { type: "revised", actor: h.contract.owner, policy: policy(contract) }
        : { type: "observed", actor: h.contract.owner, newRound: kind === "round" });
      h.contract = contract;
      c.drop();
      h.grants = [];
      c.entry.kind = kind;
      c.entry.contract = h.contract;
    });
  }

  async stop(ref: GoalRef, key: string, version: number, reason: "blocked" | "cancelled") {
    return this.change(ref, c => {
      const h = c.head;
      owner(h, key);
      current(h, version);
      if (reason !== "blocked" && reason !== "cancelled") throw new Error("invalid_stop");
      // A repeated stop still reports the parked run the first one dropped: closing it may not have finished.
      if (h.projection.status === reason) return { dropped: undefined, run: h.stopped, abandoned: h.abandoned };
      const dropped = h.lease;
      c.emit({ type: reason });
      c.drop();
      if (dropped?.parked) h.stopped = dropped.parked;
      else delete h.stopped;
      c.entry.kind = reason;
      if (dropped?.parked) c.entry.run = dropped.parked;
      // The caller closes whatever ran under this lease (for example a parked run).
      return { dropped, run: dropped?.parked, abandoned: h.abandoned };
    });
  }

  /** Read committed metadata, never staged imports or evidence bodies. A full audit remains explicit. */
  async changes(ref: GoalRef, key: string, { after = 0, limit = 64, through }: {
    after?: number; limit?: number; through?: number;
  } = {}) {
    return this.change(ref, async c => {
      owner(c.head, key);
      const end = through ?? c.head.seq;
      if (![after, limit, end].every(Number.isSafeInteger) || after < 0 || after > end ||
          end > c.head.seq || limit < 1 || limit > 256) throw new Error("invalid_cursor");
      const next = Math.min(after + limit, end);
      const items: GoalChange[] = [];
      if (next > after) {
        const rows = await c.db.rows<Row>(
          "SELECT seq,body,hash FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND seq>=? AND seq<=? ORDER BY seq",
          [...ids(c.ref), Math.max(1, after), next]);
        const previous = after ? rows.shift() : undefined;
        if (after && Number(previous?.seq) !== after) throw new Error("missing_history");
        let prev = previous?.hash ?? "";
        for (const row of rows) {
          const seq = Number(row.seq);
          if (seq !== after + items.length + 1 || chain(c.ref, prev, seq, row.body) !== row.hash)
            throw new Error("corrupt_history");
          items.push({ ...JSON.parse(row.body), seq, hash: row.hash });
          prev = row.hash;
        }
        if (after + items.length !== next || (next === c.head.seq && prev !== c.head.hash))
          throw new Error("corrupt_history");
      }
      return { items, next, through: end, hasMore: next < end };
    });
  }

  async audit(ref: GoalRef, key: string) {
    ref = copy(ref);
    const result = await this.change(ref, async c => {
      owner(c.head, key);
      const entries: Entry[] = [];
      const ledger = await history(c.db, c.ref, c.head, entries);
      return { ledger, entries };
    });
    for (const e of result.entries) if (e.blob) await readProof(this.blobs, ref.tenantId, e.blob);
    return result;
  }

  async evidence(ref: GoalRef, key: string, seq: number) {
    ref = copy(ref);
    const row = await this.change(ref, async c => {
      owner(c.head, key);
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > c.head.seq) throw new Error("invalid_evidence");
      const [row] = await c.db.rows<Row>("SELECT body,bytes FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND seq=?",
        [...ids(c.ref), seq]);
      return row;
    });
    if (!row) throw new Error("invalid_evidence");
    const entry: Entry = JSON.parse(row.body);
    if (entry.blob && entry.blob.sha256 === entry.evidence)
      return (await readProof(this.blobs, ref.tenantId, entry.blob, true))!;
    if (!row.bytes || sha(row.bytes) !== entry.evidence) throw new Error("invalid_evidence");
    return Buffer.from(row.bytes);
  }

  private async site() {
    return this.database.transaction(async db => {
      const [row] = await db.rows<{ site: string }>("SELECT site FROM ds_goal_site_v1 WHERE singleton=1");
      return row.site;
    });
  }

  /**
   * Stop at source before publishing at destination. Retry with the same
   * source seq after either process dies. Never unfreeze on ambiguous commit.
   */
  async moveTo(ref: GoalRef, key: string, expectedSeq: number, destination: GoalStore) {
    ref = copy(ref);
    const from = await this.site();
    const to = await destination.site();
    if (from === to) throw new Error("same_store");
    const transfer = { fromSeq: expectedSeq, to };
    const existing = await destination.database.transaction(async db => {
      const existing = await load(db, ref);
      const pending = await incoming(db, ref);
      if (pending && (pending.site !== from || pending.owner_digest !== digest(key))) throw new Error("different_transfer");
      return existing;
    });
    if (existing) {
      owner(existing, key);
      if (!existing.frozen) {
        // A prior delivery may already have committed. Require the exact freeze record.
        const h = await this.read(ref, key);
        if (!isDeepStrictEqual(h.frozen, transfer)) throw new Error("destination_exists");
      }
    }
    await this.change(ref, async c => {
      const h = c.head;
      owner(h, key);
      if (h.frozen) {
        if (!isDeepStrictEqual(transfer, h.frozen)) throw new Error("different_transfer");
        return;
      }
      if (h.seq !== expectedSeq) throw new Error("stale_sequence");
      await history(c.db, ref, h, undefined, !!destination.blobs);
      if (existing && (!existing.frozen || !(await prefixMatches(c.db, ref, existing))))
        throw new Error("destination_exists");
      if (c.now >= (h.contract.limits?.deadline ?? Infinity)) {
        c.emit({ type: "tick" });
        c.drop();
      } else c.abandon();
      h.frozen = transfer;
      h.grants = [];
      c.entry.kind = "frozen";
      c.entry.destination = to;
    });
    const head = await this.change(ref, c => {
      owner(c.head, key);
      if (!isDeepStrictEqual(transfer, c.head.frozen)) throw new Error("different_transfer");
      return c.head;
    });
    // Never hold a database lock across sites or during BlobStore I/O.
    const prefix = [...ids(ref), head.hash];
    const stage = <T>(fn: (db: GoalConnection, cursor: number, prior?: Head) => Promise<T>) =>
      destination.database.transaction(async db => {
        await db.lockCreation?.(ref);
        const prior = await load(db, ref);
        if (prior) {
          owner(prior, key);
          if (prior.seq > head.seq && await prefixMatches(db, ref, head)) return;
          if (!prior.frozen || prior.seq >= head.seq) throw new Error("destination_exists");
        }
        const pending = await incoming(db, ref);
        if (pending) {
          if (pending.site !== from || pending.tip !== head.hash || pending.owner_digest !== head.ownerDigest)
            throw new Error("different_transfer");
        } else {
          await db.rows("INSERT INTO ds_goal_import_v1(tenant,goal,tip,site,owner_digest,cursor_seq) VALUES(?,?,?,?,?,?)",
            [...prefix, from, head.ownerDigest, prior?.seq ?? 0]);
        }
        return fn(db, Number(pending?.cursor_seq ?? prior?.seq ?? 0), prior);
      });

    const start = await stage(async (_, cursor) => cursor);
    if (start === undefined) return false;
    for await (const page of pages(this.database.readPage, ref, head.seq, start)) {
      const active = await stage(async (db, cursor) => {
        for (const row of page) {
          if (Number(row.seq) <= cursor) continue; // A concurrent retry already committed this page.
          if (Number(row.seq) !== ++cursor) throw new Error("missing_history");
          await insert(db, ref, row, row.receipt ?? undefined);
        }
        await db.rows("UPDATE ds_goal_import_v1 SET cursor_seq=? WHERE tenant=? AND goal=? AND tip=?", [cursor, ...prefix]);
        return true;
      });
      if (!active) return false;
    }

    // Check staged content before resolving any of its external references.
    const verified = await stage(async db => history(db, ref, head));
    if (!verified) return false;
    for await (const page of pages(destination.database.readPage, ref, head.seq, 0, false)) {
      for (const row of page) {
        const { blob }: Entry = JSON.parse(row.body);
        if (!blob) continue;
        const identity = [...prefix, blob.sha256];
        await transferBlob(this.blobs, destination.blobs, ref.tenantId, blob, {
          async load(index) {
            const [part] = await destination.database.readPage<{ bytes: Uint8Array }>(
              "SELECT bytes FROM ds_goal_parts_v1 WHERE tenant=? AND goal=? AND tip=? AND digest=? AND part=?",
              [...identity, index]);
            return part?.bytes;
          },
          async save(index, bytes) {
            await stage(async db => {
              await db.rows("INSERT INTO ds_goal_parts_v1(tenant,goal,tip,digest,part,bytes) VALUES(?,?,?,?,?,?) " +
                "ON CONFLICT(tenant,goal,tip,digest,part) DO UPDATE SET bytes=excluded.bytes", [...identity, index, bytes]);
            });
          },
        });
      }
    }
    return (await stage(async (db, cursor, prior) => {
      if (cursor !== head.seq) throw new Error("missing_history");
      await history(db, ref, head);
      if (!prior) await save(db, ref, head, true);
      delete head.frozen;
      const c = new Change(db, ref, head, Math.max(head.at, await db.now()));
      c.entry.kind = "received";
      c.emit({ type: "tick" });
      await c.commit();
      await db.rows("DELETE FROM ds_goal_parts_v1 WHERE tenant=? AND goal=? AND tip=?", prefix);
      await db.rows("DELETE FROM ds_goal_import_v1 WHERE tenant=? AND goal=? AND tip=?", prefix);
      return true;
    })) ?? false;
  }

  /** Destination only. Pending rows do not grant authority to read or run a goal. */
  async transferProgress(ref: GoalRef, key: string) {
    ref = copy(ref);
    return this.database.transaction(async db => {
      const pending = await incoming(db, ref);
      if (!pending) return null;
      if (pending.owner_digest !== digest(key)) throw new Error("unauthorized");
      const [row] = await db.rows<{ total: string | number }>(
        "SELECT COALESCE(SUM(length(bytes)),0) AS total FROM ds_goal_parts_v1 WHERE tenant=? AND goal=? AND tip=?",
        [...ids(ref), pending.tip]);
      return { throughSeq: Number(pending.cursor_seq), stagedBlobBytes: Number(row.total) };
    });
  }
}

async function incoming(db: GoalConnection, ref: GoalRef) {
  const [row] = await db.rows<{ site: string; owner_digest: string; tip: string; cursor_seq: string | number }>(
    "SELECT site,owner_digest,tip,cursor_seq FROM ds_goal_import_v1 WHERE tenant=? AND goal=?" + db.lock, ids(ref));
  return row;
}


async function prefixMatches(db: GoalConnection, ref: GoalRef, h: Head) {
  const [row] = await db.rows<Row>("SELECT hash FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND seq=?",
    [...ids(ref), h.seq]);
  return row?.hash === h.hash;
}

async function* pages(read: GoalDatabase["readPage"], ref: GoalRef, end: number, cursor = 0, includeBytes = true) {
  while (cursor < end) {
    const page = await read<Row>(
      "SELECT seq,body,hash,receipt" + (includeBytes ? ",bytes" : "") + " FROM ds_goal_log_v1 WHERE tenant=? AND goal=? AND seq>? AND seq<=? ORDER BY seq LIMIT 16",
      [...ids(ref), cursor, end]);
    if (!page.length) throw new Error("missing_history");
    for (const row of page) {
      if (Number(row.seq) !== ++cursor) throw new Error("missing_history");
    }
    yield page;
  }
}

async function history(db: GoalConnection, ref: GoalRef, h: Head, entries?: Entry[], allowBlobs = true) {
  let prev = "";
  const events: GoalEvent[] = [];
  let first: StoredContract | undefined;
  let current: StoredContract | undefined;
  let checkpoint: GoalProjection | undefined;
  for await (const page of pages(db.rows, ref, h.seq)) {
    const batch: GoalEvent[] = [];
    // A page resumes under the policy in force where the previous one ended.
    const atStart = current;
    for (const row of page) {
      if (chain(ref, prev, Number(row.seq), row.body) !== row.hash) throw new Error("corrupt_history");
      const entry: Entry = JSON.parse(row.body);
      if ((row.receipt ?? undefined) !== entry.receipt) throw new Error("corrupt_receipt");
      if (entry.blob) {
        if (!allowBlobs) throw new Error("blob_store_required");
        validateManifest(ref.tenantId, entry.blob);
        if (row.bytes || entry.evidence !== entry.blob.sha256) throw new Error("corrupt_evidence");
      } else if ((row.bytes ? sha(row.bytes) : undefined) !== entry.evidence) throw new Error("corrupt_evidence");
      if (entry.contract) {
        first ??= entry.contract;
        current = entry.contract;
      }
      if (entry.events.some((e, i) => e.id !== row.seq + "/" + i)) throw new Error("corrupt_sequence");
      entries?.push(entry);
      batch.push(...entry.events);
      prev = row.hash;
    }
    if (!first) throw new Error("missing_contract");
    // Only the explicit audit API materializes the full event list.
    if (entries) events.push(...batch);
    else {
      const log = input(atStart ?? first, batch);
      checkpoint = project(db, log, checkpoint);
    }
  }
  if (prev !== h.hash || !first || !isDeepStrictEqual(current, h.contract)) throw new Error("corrupt_history");
  const ledger = input(first, events);
  if (!isDeepStrictEqual(checkpoint ?? project(db, ledger), h.projection)) throw new Error("projection_mismatch");
  return ledger;
}

// DatabaseSync must not block a pending transaction's next microtask on a
// second connection in the same event loop. Other processes use SQLite locks.
const queues = new Map<string, Promise<void>>();
export class SqliteGoalStore extends GoalStore {
  private readonly handle: DatabaseSync;
  constructor(path: string, options: GoalStoreOptions = {}) {
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const handle = new sqlite.DatabaseSync(path);
    handle.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    const connection: GoalConnection = {
      lock: "",
      runtime: options.runtime,
      async rows<T>(sql: string, params: Value[] = []) {
        return handle.prepare(sql).all(...params) as T[];
      },
      async now() {
        return options.clock?.() ?? Date.now();
      },
    };
    super({
      readPage: connection.rows,
      async transaction<T>(run: (db: GoalConnection) => Promise<T>) {
        const previous = queues.get(path) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>(resolve => { release = resolve; });
        queues.set(path, next);
        await previous;
        try {
          handle.exec("BEGIN IMMEDIATE");
          try {
            const result = await run(connection);
            handle.exec("COMMIT");
            return result;
          } catch (error) {
            handle.exec("ROLLBACK");
            throw error;
          }
        } finally {
          if (queues.get(path) === next) queues.delete(path);
          release();
        }
      },
    }, options.blobs);
    this.handle = handle;
  }
  close() { this.handle.close(); }
}
