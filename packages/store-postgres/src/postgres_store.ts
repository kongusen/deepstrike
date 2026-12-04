// PostgreSQL implementation of the AgentStore contract. It mirrors the SQLite reference store
// (crates/ds-store-sqlite) method by method: the same rows, the same returned records, and the
// same error messages. Cron schedules, outbox gating and directory parsing come from the Rust
// runtime through @deepstrike/sdk, so they cannot drift. Where SQLite relies on its single writer,
// this store takes row locks (FOR UPDATE, SKIP LOCKED) or an advisory lock instead.
import { createHash, randomUUID } from "node:crypto";
import {
  countTokens,
  hostCronNextFireAfter,
  hostDecideOutbox,
  hostResolveInboxTriggerTrust,
  hostScanMemoryDir,
  hostScanSkillsDir,
  type AgentStore,
  type BeginToolEffectOutcome,
  type ClaimOutboxCmd,
  type InboxEventRecord,
  type LeaseToken,
  type ListToolEffectsCmd,
  type MemoryIndexEntry,
  type MemorySlot,
  type OutboxMessageRecord,
  type OutboxPolicy,
  type OutboxPriority,
  type RunCheckpoint,
  type SaveRunCheckpointCmd,
  type SkillMetadata,
  type SuspensionKind,
  type ToolEffectRecord,
  type WakeupBatch,
} from "@deepstrike/sdk";
import { PassthroughCodec, type StorageCodec } from "./codec.js";
import { getPgInitSql } from "./migrations.js";

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  release(): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>;
}

/**
 * An error the store raises itself, as opposed to one from the database driver. `message` is the
 * same text the SQLite store gives, such as `quota exceeded: ...` or `revision conflict: ...`.
 */
export class StoreError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
}

/** The lease is missing, held by another worker or generation, or expired. */
export class StaleLeaseError extends StoreError {
  readonly status = 409;
  constructor(message: string) {
    super(message, "stale_lease");
    this.name = "StaleLeaseError";
  }
}

export class StoreNotFoundError extends StoreError {
  readonly status = 404;
  constructor(message: string) {
    super(message, "not_found");
    this.name = "StoreNotFoundError";
  }
}

/** Limits on timers the model creates, as in the SQLite store's `TimerLimits`. */
export interface TimerLimits {
  max_active_followups: number;
  min_followup_delay_ms: number;
}

export const DEFAULT_TIMER_LIMITS: TimerLimits = { max_active_followups: 20, min_followup_delay_ms: 60_000 };
export const DEFAULT_MAX_COALESCED_EVENTS = 64;
export const DEFAULT_MAX_COALESCED_BYTES = 65_536;
export const DEFAULT_MAX_COALESCED_TOKENS = 16_384;

const fencing = (detail: string) =>
  new StaleLeaseError(`fencing rejected: lease generation mismatch or lease expired (${detail})`);
const notFound = (detail: string) => new StoreNotFoundError(`not found: ${detail}`);
const quota = (detail: string) => new StoreError(`quota exceeded: ${detail}`, "quota_exceeded");
const invalid = (detail: string) => new StoreError(`invalid input: ${detail}`, "invalid_input");
const revisionConflict = (detail: string) => new StoreError(`revision conflict: ${detail}`, "revision_conflict");
const readOnlySlot = (detail: string) => new StoreError(`read-only memory slot: ${detail}`, "read_only_slot");
const serialization = (detail: string) => new StoreError(`serialization error: ${detail}`, "serialization");

const MEMORY_SLOTS = new Set(["instructions", "preferences", "active_tasks", "comms_history"]);
const SUSPENSION_KINDS = new Set(["approval", "external_tool", "child_runs"]);

/** A memory slot as `MemorySlot::from_str` accepts it: the directory spelling is allowed too. */
function parseSlot(slot: string): MemorySlot {
  const normalized = slot === "active-tasks" ? "active_tasks" : slot === "comms-history" ? "comms_history" : slot;
  if (!MEMORY_SLOTS.has(normalized)) throw invalid(`invalid memory slot '${slot}'`);
  return normalized as MemorySlot;
}

function parseJsonCol<T>(val: unknown): T {
  if (typeof val === "string") return JSON.parse(val) as T;
  return val as T;
}

function jsonParam(val: unknown): string | null {
  return val === undefined || val === null ? null : JSON.stringify(val);
}

/** BIGINT columns arrive as strings from `pg`. */
function num(val: unknown): number {
  return Number(val);
}

function optNum(val: unknown): number | null {
  return val === null || val === undefined ? null : Number(val);
}

function optStr(val: unknown): string | null {
  return val === null || val === undefined ? null : String(val);
}

/** JSON with object keys sorted, as `serde_json` prints a value. */
function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val) ?? "null";
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function dayKeyUtc(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function mapInboxRow(r: Record<string, unknown>): InboxEventRecord {
  const rec: Record<string, unknown> = {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    source: String(r.source),
    kind: String(r.kind),
    dedupe_key: optStr(r.dedupe_key),
    coalesce_key: optStr(r.coalesce_key),
    priority: num(r.priority),
    payload_json: parseJsonCol<Record<string, unknown>>(r.payload_json),
    status: String(r.status),
    attempts: num(r.attempts),
    max_attempts: num(r.max_attempts),
    available_at_ms: num(r.available_at),
    created_at_ms: num(r.created_at),
  };
  const trust = optStr(r.trigger_trust);
  if (trust !== null) rec.trigger_trust = trust;
  return rec as unknown as InboxEventRecord;
}

function mapTimerRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    kind: String(r.kind),
    name: String(r.name),
    cron_expr: optStr(r.cron_expr),
    timezone: String(r.timezone),
    next_fire_at_ms: num(r.next_fire_at),
    missed_policy: String(r.missed_policy),
    payload_json: parseJsonCol<unknown>(r.payload_json),
    enabled: Boolean(r.enabled),
    created_by: String(r.created_by),
    created_at_ms: num(r.created_at),
    updated_at_ms: num(r.updated_at),
  };
}

function mapRunGroupRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    tenant_id: String(r.tenant_id),
    group_id: String(r.group_id),
    root_agent_id: String(r.root_agent_id),
    status: String(r.status),
    max_total_runs: optNum(r.max_total_runs),
    max_concurrent: num(r.max_concurrent),
    max_spawn_depth: num(r.max_spawn_depth),
    max_total_tokens: optNum(r.max_total_tokens),
    max_total_cost_usd: optNum(r.max_total_cost_usd),
    runs_started: num(r.runs_started),
    runs_active: num(r.runs_active),
    tokens_used: num(r.tokens_used),
    cost_used_usd: num(r.cost_used_usd),
    tainted: Boolean(r.tainted),
    cancel_reason: optStr(r.cancel_reason),
  };
}

function mapOutboxRow(r: Record<string, unknown>): OutboxMessageRecord {
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    run_id: optStr(r.run_id),
    channel: String(r.channel),
    priority: String(r.priority),
    dedupe_key: optStr(r.dedupe_key),
    batch_key: optStr(r.batch_key),
    subject: String(r.subject),
    body: String(r.body),
    metadata_json: r.metadata_json == null ? null : parseJsonCol<unknown>(r.metadata_json),
    status: String(r.status),
    suppression_reason: optStr(r.suppression_reason),
    not_before_ms: num(r.not_before),
    attempts: num(r.attempts),
    created_at_ms: num(r.created_at),
    sent_at_ms: optNum(r.sent_at),
  } as unknown as OutboxMessageRecord;
}

function mapMemoryRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    id: String(r.id),
    slot: String(r.slot),
    name: String(r.name),
    summary: String(r.summary),
    body_markdown: String(r.body_markdown),
    revision: num(r.revision),
    pinned: Boolean(r.pinned),
    source_run_id: optStr(r.source_run_id),
    updated_by: String(r.updated_by),
    created_at_ms: num(r.created_at),
    updated_at_ms: num(r.updated_at),
  };
}

function mapSkillRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    tenant_id: String(r.tenant_id),
    scope_id: String(r.scope_id),
    name: String(r.name),
    description: String(r.description),
    when_to_use: optStr(r.when_to_use),
    allowed_tools: parseJsonCol<string[]>(r.allowed_tools_json) ?? [],
    lease_turns: num(r.lease_turns),
    body_markdown: String(r.body_markdown),
    content_sha256: String(r.content_sha256),
    revision: num(r.revision),
    enabled: Boolean(r.enabled),
    updated_at_ms: num(r.updated_at),
  };
}

const INBOX_COLS = `id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key, coalesce_key, payload_json, priority,
  status, attempts, max_attempts, available_at, created_at`;
const TIMER_COLS = `id, tenant_id, agent_id, kind, name, cron_expr, timezone, next_fire_at, payload_json,
  missed_policy, enabled, created_by, created_at, updated_at`;
const OUTBOX_COLS = `id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key, subject,
  metadata_json, body, status, suppression_reason, not_before, attempts, created_at, sent_at`;
const MEMORY_COLS = `tenant_id, agent_id, id, slot, name, summary, body_markdown, revision, pinned,
  source_run_id, updated_by, created_at, updated_at`;
const SKILL_COLS = `tenant_id, scope_id, name, description, when_to_use, allowed_tools_json, lease_turns,
  body_markdown, content_sha256, revision, enabled, updated_at`;

interface UpsertTimerCmd {
  tenant_id: string;
  agent_id: string;
  kind: string;
  name: string;
  cron_expr?: string | null;
  timezone?: string;
  next_fire_at_ms?: number | null;
  missed_policy?: string;
  payload_json?: unknown;
  created_by?: string;
  now_ms: number;
}

interface CreateRunGroupCmd {
  tenant_id: string;
  group_id: string;
  root_agent_id: string;
  max_total_runs?: number | null;
  max_concurrent: number;
  max_spawn_depth: number;
  max_total_tokens?: number | null;
  max_total_cost_usd?: number | null;
  tainted?: boolean;
  now_ms: number;
}

interface AcquireGroupSlotCmd {
  tenant_id: string;
  group_id: string;
  run_id: string;
  agent_id: string;
  parent_run_id?: string | null;
  spawn_depth: number;
  parent_tainted?: boolean;
  step_memo_key?: string | null;
  input_digest?: string | null;
  now_ms: number;
}

interface CreateRunCmd {
  tenant_id: string;
  run_id: string;
  agent_id: string;
  group_id?: string | null;
  parent_run_id?: string | null;
  spawn_depth?: number;
  thread_id?: string | null;
  step_memo_key?: string | null;
  input_digest?: string | null;
  tainted?: boolean;
  now_ms: number;
}

interface UpsertMemoryCmd {
  tenant_id: string;
  agent_id: string;
  slot: string;
  name: string;
  summary: string;
  body_markdown: string;
  pinned?: boolean;
  source_run_id?: string | null;
  updated_by: string;
  expected_revision?: number | null;
  lease?: LeaseToken | null;
  now_ms: number;
}

interface UpsertSkillCmd {
  tenant_id: string;
  scope_id: string;
  name: string;
  description: string;
  when_to_use?: string | null;
  allowed_tools?: string[];
  lease_turns?: number;
  body_markdown: string;
  enabled?: boolean;
  now_ms: number;
}

interface AuditEventInput {
  tenant_id: string;
  agent_id: string;
  run_id?: string | null;
  group_id?: string | null;
  ts_ms: number;
  category: string;
  kind: string;
  payload_json: unknown;
}

export interface PostgresAgentStoreOptions {
  /** Encodes snapshot blobs at rest, such as `AesGcmEnvelopeCodec`. Defaults to no encoding. */
  codec?: StorageCodec;
  /** `pg_notify('ds_agent_wakeup', ...)` whenever an inbox event is inserted. Defaults to true. */
  notifyOnPush?: boolean;
  /** Limits on timers the model creates. Defaults to {@link DEFAULT_TIMER_LIMITS}. */
  timerLimits?: TimerLimits;
}

export class PostgresAgentStore implements AgentStore {
  private readonly codec: StorageCodec;
  private readonly notifyOnPush: boolean;
  private readonly timerLimits: TimerLimits;

  constructor(
    private readonly pool: PgPoolLike,
    opts: PostgresAgentStoreOptions = {},
  ) {
    this.codec = opts.codec ?? new PassthroughCodec();
    this.notifyOnPush = opts.notifyOnPush ?? true;
    this.timerLimits = opts.timerLimits ?? DEFAULT_TIMER_LIMITS;
  }

  /** Creates the tables, or brings an existing schema up to date. Safe to run repeatedly. */
  async migrate(): Promise<void> {
    await this.pool.query(getPgInitSql());
  }

  private async withTx<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await fn(client);
      await client.query("COMMIT");
      return res;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Locks the agent's lease row and checks that `lease` still holds it at `nowMs`. */
  private async verifyLease(client: PgClientLike, lease: LeaseToken, nowMs: number): Promise<void> {
    const res = await client.query<Record<string, unknown>>(
      "SELECT worker_id, generation, lease_expires_at FROM agent_leases WHERE tenant_id = $1 AND agent_id = $2 FOR UPDATE",
      [lease.tenant_id, lease.agent_id],
    );
    const row = res.rows[0];
    if (!row) throw fencing("no active lease found for agent");
    const workerId = String(row.worker_id);
    const generation = num(row.generation);
    const expiresAt = num(row.lease_expires_at);
    if (expiresAt === 0) throw fencing("no active lease found for agent");
    if (workerId !== lease.worker_id || generation !== Number(lease.generation)) {
      throw fencing(
        `expected worker='${lease.worker_id}' gen=${lease.generation}, found worker='${workerId}' gen=${generation}`,
      );
    }
    if (expiresAt <= nowMs) throw fencing(`lease expired at ${expiresAt} <= ${nowMs}`);
  }

  /** Marks a lease released (`lease_expires_at = 0`) while keeping `generation` monotonic. */
  private async releaseLease(
    client: PgClientLike,
    tenantId: string,
    agentId: string,
    generation: number,
    nowMs: number,
  ): Promise<void> {
    await client.query(
      "UPDATE agent_leases SET lease_expires_at = 0, updated_at = $1 WHERE tenant_id = $2 AND agent_id = $3 AND generation = $4",
      [nowMs, tenantId, agentId, generation],
    );
  }

  private async notifyWakeup(client: PgClientLike, tenantId: string, agentId: string, eventId: string): Promise<void> {
    if (!this.notifyOnPush) return;
    await client.query("SELECT pg_notify('ds_agent_wakeup', $1)", [
      JSON.stringify({ tenant_id: tenantId, agent_id: agentId, event_id: eventId }),
    ]);
  }

  private async insertAudit(client: PgClientLike, ev: AuditEventInput): Promise<number> {
    const res = await client.query<{ seq: string }>(
      `INSERT INTO audit_events (tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING seq`,
      [
        ev.tenant_id,
        ev.agent_id,
        ev.run_id ?? null,
        ev.group_id ?? null,
        ev.ts_ms,
        ev.category,
        ev.kind,
        JSON.stringify(ev.payload_json ?? null),
      ],
    );
    return num(res.rows[0]?.seq);
  }

  private async ackInbox(client: PgClientLike, tenantId: string, ids: string[], nowMs: number): Promise<void> {
    if (ids.length === 0) return;
    await client.query(
      "UPDATE inbox_events SET status = 'done', processed_at = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])",
      [nowMs, tenantId, ids],
    );
  }

  // ── Inbox and leases ──────────────────────────────────────────────────────

  private async insertInboxTx(
    client: PgClientLike,
    cmd: Parameters<AgentStore["pushInbox"]>[0],
  ): Promise<{ event_id: string; deduplicated: boolean }> {
    let resolvedTrust: string;
    try {
      resolvedTrust = hostResolveInboxTriggerTrust(cmd.source, cmd.trigger_trust ?? null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StoreError(msg, "invalid_input");
    }
    const eventId = randomUUID();
    const ins = await client.query(
      `INSERT INTO inbox_events (
         id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key, coalesce_key,
         priority, payload_json, status, max_attempts, available_at, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'pending',$11,$12,$13)
       ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [
        eventId,
        cmd.tenant_id,
        cmd.agent_id,
        cmd.source,
        cmd.kind,
        resolvedTrust,
        cmd.dedupe_key ?? null,
        cmd.coalesce_key ?? null,
        cmd.priority ?? 50,
        JSON.stringify(cmd.payload_json ?? null),
        cmd.max_attempts ?? 5,
        cmd.available_at_ms,
        cmd.now_ms,
      ],
    );
    if (ins.rows.length === 0 && cmd.dedupe_key != null) {
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM inbox_events WHERE tenant_id = $1 AND agent_id = $2 AND dedupe_key = $3",
        [cmd.tenant_id, cmd.agent_id, cmd.dedupe_key],
      );
      if (existing.rows[0]) return { event_id: String(existing.rows[0].id), deduplicated: true };
    }
    if (ins.rows.length > 0) await this.notifyWakeup(client, cmd.tenant_id, cmd.agent_id, eventId);
    return { event_id: eventId, deduplicated: false };
  }

  async pushInbox(cmd: Parameters<AgentStore["pushInbox"]>[0]) {
    return this.withTx((client) => this.insertInboxTx(client, cmd));
  }

  async claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]): Promise<WakeupBatch | null> {
    if (!(Number(cmd.lease_ms) > 0)) throw invalid("lease_ms must be > 0");
    if (cmd.max_coalesced_events !== undefined && !(Number(cmd.max_coalesced_events) >= 1)) {
      throw invalid("max_coalesced_events must be >= 1");
    }
    if (cmd.max_coalesced_bytes !== undefined && !(Number(cmd.max_coalesced_bytes) >= 1)) {
      throw invalid("max_coalesced_bytes must be >= 1");
    }
    if (cmd.max_coalesced_tokens !== undefined && !(Number(cmd.max_coalesced_tokens) >= 1)) {
      throw invalid("max_coalesced_tokens must be >= 1");
    }
    const maxEvents = cmd.max_coalesced_events ?? DEFAULT_MAX_COALESCED_EVENTS;
    const maxBytes = cmd.max_coalesced_bytes ?? DEFAULT_MAX_COALESCED_BYTES;
    const maxTokens = cmd.max_coalesced_tokens ?? DEFAULT_MAX_COALESCED_TOKENS;

    return this.withTx(async (client) => {
      const cur = await client.query<Record<string, unknown>>(
        "SELECT generation, lease_expires_at FROM agent_leases WHERE tenant_id = $1 AND agent_id = $2 FOR UPDATE",
        [cmd.tenant_id, cmd.agent_id],
      );
      const existing = cur.rows[0];
      if (existing && num(existing.lease_expires_at) > cmd.now_ms) return null;

      const newGen = existing ? num(existing.generation) + 1 : 1;
      const expiresAt = cmd.now_ms + cmd.lease_ms;
      if (existing) {
        await client.query(
          `UPDATE agent_leases SET worker_id = $3, generation = $4, lease_expires_at = $5, updated_at = $6
           WHERE tenant_id = $1 AND agent_id = $2`,
          [cmd.tenant_id, cmd.agent_id, cmd.worker_id, newGen, expiresAt, cmd.now_ms],
        );
      } else {
        // Another worker may insert the first lease row concurrently: whoever inserts holds it.
        const ins = await client.query(
          `INSERT INTO agent_leases (tenant_id, agent_id, worker_id, generation, lease_expires_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (tenant_id, agent_id) DO NOTHING
           RETURNING generation`,
          [cmd.tenant_id, cmd.agent_id, cmd.worker_id, newGen, expiresAt, cmd.now_ms],
        );
        if (ins.rows.length === 0) return null;
      }

      // Events claimed by an earlier generation whose worker died: dead once out of attempts,
      // otherwise pending again.
      await client.query(
        `UPDATE inbox_events
         SET status = 'dead', processed_at = $1,
             last_error = COALESCE(last_error, 'max delivery attempts exhausted after lease expiry')
         WHERE tenant_id = $2 AND agent_id = $3 AND status = 'claimed'
           AND COALESCE(claim_generation, 0) < $4 AND attempts >= max_attempts`,
        [cmd.now_ms, cmd.tenant_id, cmd.agent_id, newGen],
      );
      await client.query(
        `UPDATE inbox_events SET status = 'pending', claim_generation = NULL
         WHERE tenant_id = $1 AND agent_id = $2 AND status = 'claimed' AND COALESCE(claim_generation, 0) < $3`,
        [cmd.tenant_id, cmd.agent_id, newGen],
      );

      const primaryRes = await client.query<Record<string, unknown>>(
        `SELECT ${INBOX_COLS} FROM inbox_events
         WHERE tenant_id = $1 AND agent_id = $2 AND status = 'pending' AND available_at <= $3
         ORDER BY priority DESC, created_at ASC, seq ASC
         LIMIT 1`,
        [cmd.tenant_id, cmd.agent_id, cmd.now_ms],
      );
      if (primaryRes.rows.length === 0) {
        await this.releaseLease(client, cmd.tenant_id, cmd.agent_id, newGen, cmd.now_ms);
        return null;
      }
      const primary = mapInboxRow(primaryRes.rows[0]);

      let coalesced: InboxEventRecord[] = [];
      if (primary.coalesce_key != null && maxEvents > 1) {
        const primaryJson = canonicalJson(primary.payload_json);
        let usedBytes = Buffer.byteLength(primaryJson, "utf8");
        let usedTokens = countTokens(primaryJson);

        const res = await client.query<Record<string, unknown>>(
          `SELECT ${INBOX_COLS} FROM inbox_events
           WHERE tenant_id = $1 AND agent_id = $2 AND status = 'pending'
             AND coalesce_key = $3 AND available_at <= $4 AND id <> $5
           ORDER BY created_at ASC, seq ASC
           LIMIT $6`,
          [cmd.tenant_id, cmd.agent_id, primary.coalesce_key, cmd.now_ms, primary.id, maxEvents - 1],
        );
        for (const row of res.rows) {
          const item = mapInboxRow(row);
          const itemJson = canonicalJson(item.payload_json);
          const itemBytes = Buffer.byteLength(itemJson, "utf8");
          const itemTokens = countTokens(itemJson);
          if (usedBytes + itemBytes > maxBytes || usedTokens + itemTokens > maxTokens) {
            break;
          }
          usedBytes += itemBytes;
          usedTokens += itemTokens;
          coalesced.push(item);
        }
      }

      const ids = [primary.id, ...coalesced.map((e) => e.id)];
      await client.query(
        `UPDATE inbox_events SET status = 'claimed', claim_generation = $1, attempts = attempts + 1
         WHERE tenant_id = $2 AND id = ANY($3::text[])`,
        [newGen, cmd.tenant_id, ids],
      );
      for (const e of [primary, ...coalesced]) {
        e.status = "claimed";
        e.attempts += 1;
      }
      return {
        lease: {
          tenant_id: cmd.tenant_id,
          agent_id: cmd.agent_id,
          worker_id: cmd.worker_id,
          generation: newGen,
          expires_at_ms: expiresAt,
        },
        primary,
        coalesced_items: coalesced,
        coalesced_count: ids.length,
      };
    });
  }

  async claimNextReadyWakeup(cmd: Parameters<AgentStore["claimNextReadyWakeup"]>[0]): Promise<WakeupBatch | null> {
    if (!(Number(cmd.lease_ms) > 0)) throw invalid("lease_ms must be > 0");
    if (cmd.max_coalesced_events !== undefined && !(Number(cmd.max_coalesced_events) >= 1)) {
      throw invalid("max_coalesced_events must be >= 1");
    }
    if (cmd.max_coalesced_bytes !== undefined && !(Number(cmd.max_coalesced_bytes) >= 1)) {
      throw invalid("max_coalesced_bytes must be >= 1");
    }
    if (cmd.max_coalesced_tokens !== undefined && !(Number(cmd.max_coalesced_tokens) >= 1)) {
      throw invalid("max_coalesced_tokens must be >= 1");
    }
    if (cmd.agent_ids.length === 0) return null;
    for (let i = 0; i < cmd.agent_ids.length; i++) {
      const picked = await this.pool.query<{ agent_id: string }>(
        `SELECT i.agent_id
         FROM inbox_events i
         LEFT JOIN agent_leases l ON l.tenant_id = i.tenant_id AND l.agent_id = i.agent_id
         WHERE i.tenant_id = $1
           AND i.agent_id = ANY($3::text[])
           AND (
             (i.status = 'pending' AND i.available_at <= $2 AND (l.lease_expires_at IS NULL OR l.lease_expires_at <= $2))
             OR (i.status = 'claimed' AND l.lease_expires_at IS NOT NULL AND l.lease_expires_at <= $2)
           )
         ORDER BY i.priority DESC, i.available_at ASC, i.created_at ASC, i.seq ASC
         LIMIT 1`,
        [cmd.tenant_id, cmd.now_ms, cmd.agent_ids],
      );
      const agentId = picked.rows[0]?.agent_id;
      if (agentId === undefined) return null;
      const batch = await this.claimNextWakeup({
        tenant_id: cmd.tenant_id,
        agent_id: String(agentId),
        worker_id: cmd.worker_id,
        lease_ms: cmd.lease_ms,
        now_ms: cmd.now_ms,
        ...(cmd.max_coalesced_events !== undefined ? { max_coalesced_events: cmd.max_coalesced_events } : {}),
        ...(cmd.max_coalesced_bytes !== undefined ? { max_coalesced_bytes: cmd.max_coalesced_bytes } : {}),
        ...(cmd.max_coalesced_tokens !== undefined ? { max_coalesced_tokens: cmd.max_coalesced_tokens } : {}),
      });
      if (batch) return batch;
    }
    return null;
  }

  async renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]): Promise<LeaseToken> {
    return this.withTx(async (client) => {
      await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const expiresAt = cmd.now_ms + cmd.extend_ms;
      await client.query(
        `UPDATE agent_leases SET lease_expires_at = $1, updated_at = $2
         WHERE tenant_id = $3 AND agent_id = $4 AND generation = $5`,
        [expiresAt, cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
      );
      return { ...cmd.lease, expires_at_ms: expiresAt };
    });
  }

  async ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      await this.verifyLease(client, cmd.lease, cmd.now_ms);
      if (cmd.event_ids.length > 0) {
        await client.query(
          `UPDATE inbox_events SET status = 'done', processed_at = $1
           WHERE tenant_id = $2 AND agent_id = $3 AND claim_generation = $4 AND id = ANY($5::text[])`,
          [cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation, cmd.event_ids],
        );
      }
      if (cmd.release_lease) await this.releaseLease(client, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation, cmd.now_ms);
    });
  }

  async nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      await this.verifyLease(client, cmd.lease, cmd.now_ms);
      if (cmd.event_ids.length > 0) {
        // Out of attempts: dead. Otherwise pending again after the retry delay.
        await client.query(
          `UPDATE inbox_events
           SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
               processed_at = CASE WHEN attempts >= max_attempts THEN $1 ELSE processed_at END,
               claim_generation = CASE WHEN attempts >= max_attempts THEN claim_generation ELSE NULL END,
               available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE $2 END,
               last_error = $3
           WHERE tenant_id = $4 AND claim_generation = $5 AND id = ANY($6::text[])`,
          [
            cmd.now_ms,
            cmd.now_ms + cmd.retry_after_ms,
            cmd.error,
            cmd.lease.tenant_id,
            cmd.lease.generation,
            cmd.event_ids,
          ],
        );
      }
      if (cmd.release_lease) await this.releaseLease(client, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation, cmd.now_ms);
    });
  }

  // ── Timers ────────────────────────────────────────────────────────────────

  async upsertTimer(input: Record<string, unknown>) {
    const cmd = input as unknown as UpsertTimerCmd;
    const timezone = cmd.timezone ?? "UTC";
    const createdBy = cmd.created_by ?? "host";
    const missedPolicy = cmd.missed_policy ?? "coalesce";
    if (missedPolicy !== "coalesce" && missedPolicy !== "skip") throw invalid(`invalid missed policy '${missedPolicy}'`);
    return this.withTx(async (client) => {
      let nextFireAt: number;
      if (cmd.kind === "followup") {
        if (cmd.next_fire_at_ms == null) throw invalid("followup timer requires next_fire_at_ms");
        if (createdBy === "model") {
          const delay = Math.max(0, cmd.next_fire_at_ms - cmd.now_ms);
          if (delay < this.timerLimits.min_followup_delay_ms) {
            throw quota(`followup delay ${delay}ms < minimum ${this.timerLimits.min_followup_delay_ms}ms`);
          }
          const cnt = await client.query<{ n: string }>(
            `SELECT COUNT(*) AS n FROM timers
             WHERE tenant_id = $1 AND agent_id = $2 AND kind = 'followup' AND enabled AND name <> $3`,
            [cmd.tenant_id, cmd.agent_id, cmd.name],
          );
          const active = num(cnt.rows[0]?.n ?? 0);
          if (active >= this.timerLimits.max_active_followups) {
            throw quota(`active followups (${active}) reached limit ${this.timerLimits.max_active_followups}`);
          }
        }
        nextFireAt = cmd.next_fire_at_ms;
      } else if (cmd.kind === "cron") {
        if (cmd.cron_expr == null) throw invalid("cron timer requires cron_expr");
        // Validates the expression and timezone even when the first fire time is given.
        const computed = hostCronNextFireAfter(cmd.cron_expr, timezone, cmd.now_ms);
        nextFireAt = cmd.next_fire_at_ms ?? computed;
      } else {
        throw invalid(`invalid timer kind '${String(cmd.kind)}'`);
      }

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO timers (
           id, tenant_id, agent_id, kind, name, cron_expr, timezone,
           next_fire_at, missed_policy, payload_json, enabled, created_by, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,TRUE,$11,$12,$12)
         ON CONFLICT (tenant_id, agent_id, name) DO UPDATE SET
           kind = EXCLUDED.kind,
           cron_expr = EXCLUDED.cron_expr,
           timezone = EXCLUDED.timezone,
           next_fire_at = EXCLUDED.next_fire_at,
           missed_policy = EXCLUDED.missed_policy,
           payload_json = EXCLUDED.payload_json,
           enabled = TRUE,
           created_by = EXCLUDED.created_by,
           updated_at = EXCLUDED.updated_at
         RETURNING ${TIMER_COLS}`,
        [
          randomUUID(),
          cmd.tenant_id,
          cmd.agent_id,
          cmd.kind,
          cmd.name,
          cmd.cron_expr ?? null,
          timezone,
          nextFireAt,
          missedPolicy,
          JSON.stringify(cmd.payload_json ?? null),
          createdBy,
          cmd.now_ms,
        ],
      );
      return mapTimerRow(res.rows[0]);
    });
  }

  async cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE timers SET enabled = FALSE, updated_at = $1
       WHERE tenant_id = $2 AND agent_id = $3 AND name = $4 AND enabled`,
      [nowMs, tenantId, agentId, name],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listTimers(tenantId: string, agentId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${TIMER_COLS} FROM timers WHERE tenant_id = $1 AND agent_id = $2 AND enabled
       ORDER BY next_fire_at ASC, created_at ASC, name COLLATE "C" ASC`,
      [tenantId, agentId],
    );
    return res.rows.map(mapTimerRow);
  }

  async pollDueTimers(nowMs: number, tenantId?: string) {
    return this.withTx(async (client) => {
      const due = await client.query<Record<string, unknown>>(
        tenantId !== undefined
          ? `SELECT ${TIMER_COLS} FROM timers WHERE enabled AND next_fire_at <= $1 AND tenant_id = $2
             ORDER BY next_fire_at ASC, created_at ASC, name COLLATE "C" ASC
             FOR UPDATE SKIP LOCKED`
          : `SELECT ${TIMER_COLS} FROM timers WHERE enabled AND next_fire_at <= $1
             ORDER BY next_fire_at ASC, created_at ASC, name COLLATE "C" ASC
             FOR UPDATE SKIP LOCKED`,
        tenantId !== undefined ? [nowMs, tenantId] : [nowMs],
      );
      const fired: Array<Record<string, unknown>> = [];
      for (const row of due.rows) {
        const t = mapTimerRow(row);
        const timerId = String(t.id);
        const name = String(t.name);
        const kind = String(t.kind);
        const scheduled = Number(t.next_fire_at_ms);
        const evtId = randomUUID();
        const ins = await client.query(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key, coalesce_key,
             priority, payload_json, status, max_attempts, available_at, created_at
           ) VALUES ($1,$2,$3,'timer','timer_fired','trusted',$4,$5,60,$6::jsonb,'pending',5,$7,$7)
           ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
           RETURNING id`,
          [
            evtId,
            t.tenant_id,
            t.agent_id,
            `timer:${timerId}:${scheduled}`,
            `timer:${name}`,
            JSON.stringify({
              timer_id: timerId,
              timer_name: name,
              timer_kind: kind,
              scheduled_fire_at_ms: scheduled,
              fired_at_ms: nowMs,
              payload: t.payload_json,
            }),
            nowMs,
          ],
        );
        const inserted = ins.rows.length > 0;
        if (inserted) await this.notifyWakeup(client, String(t.tenant_id), String(t.agent_id), evtId);

        let next: number | null = null;
        if (kind === "followup") {
          await client.query("UPDATE timers SET enabled = FALSE, updated_at = $1 WHERE id = $2", [nowMs, timerId]);
        } else {
          if (t.cron_expr == null) throw invalid("cron timer missing cron_expr");
          // Missed ticks coalesce: the next fire is always strictly after now.
          next = hostCronNextFireAfter(String(t.cron_expr), String(t.timezone), nowMs);
          await client.query("UPDATE timers SET next_fire_at = $1, updated_at = $2 WHERE id = $3", [
            next,
            nowMs,
            timerId,
          ]);
        }
        fired.push({
          timer_id: timerId,
          agent_id: String(t.agent_id),
          name,
          kind,
          inbox_event_id: inserted ? evtId : null,
          next_fire_at_ms: next,
        });
      }
      return fired;
    });
  }

  // ── Run groups and runs ───────────────────────────────────────────────────

  async createRunGroup(input: Record<string, unknown>) {
    const cmd = input as unknown as CreateRunGroupCmd;
    await this.pool.query(
      `INSERT INTO run_groups (
         tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
         max_spawn_depth, max_total_tokens, max_total_cost_usd, tainted, created_at, updated_at
       ) VALUES ($1,$2,$3,'active',$4,$5,$6,$7,$8,$9,$10,$10)`,
      [
        cmd.tenant_id,
        cmd.group_id,
        cmd.root_agent_id,
        cmd.max_total_runs ?? null,
        cmd.max_concurrent,
        cmd.max_spawn_depth,
        cmd.max_total_tokens ?? null,
        cmd.max_total_cost_usd ?? null,
        Boolean(cmd.tainted),
        cmd.now_ms,
      ],
    );
    const group = await this.getRunGroup(cmd.tenant_id, cmd.group_id);
    if (!group) throw notFound("created run_group missing");
    return group;
  }

  async getRunGroup(tenantId: string, groupId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM run_groups WHERE tenant_id = $1 AND group_id = $2",
      [tenantId, groupId],
    );
    return res.rows[0] ? mapRunGroupRow(res.rows[0]) : null;
  }

  async acquireGroupSlot(input: Record<string, unknown>) {
    const cmd = input as unknown as AcquireGroupSlotCmd;
    return this.withTx(async (client) => {
      // A completed step with the same memo key and input digest is reused at no cost.
      if (cmd.step_memo_key != null && cmd.input_digest != null) {
        const memo = await client.query<{ output_json: unknown }>(
          `SELECT output_json FROM runs_and_suspensions
           WHERE tenant_id = $1 AND group_id = $2 AND step_memo_key = $3 AND input_digest = $4
             AND status = 'completed'
           LIMIT 1`,
          [cmd.tenant_id, cmd.group_id, cmd.step_memo_key, cmd.input_digest],
        );
        if (memo.rows[0]) {
          const out = memo.rows[0].output_json;
          return { MemoHit: { output_json: out == null ? null : parseJsonCol<unknown>(out) } };
        }
      }

      const res = await client.query<Record<string, unknown>>(
        "SELECT * FROM run_groups WHERE tenant_id = $1 AND group_id = $2 FOR UPDATE",
        [cmd.tenant_id, cmd.group_id],
      );
      if (!res.rows[0]) throw notFound(`run_group '${cmd.group_id}' not found`);
      const g = mapRunGroupRow(res.rows[0]);
      const status = String(g.status);
      const maxSpawnDepth = Number(g.max_spawn_depth);
      const runsActive = Number(g.runs_active);
      const maxConcurrent = Number(g.max_concurrent);
      const runsStarted = Number(g.runs_started);
      const tokensUsed = Number(g.tokens_used);
      const costUsed = Number(g.cost_used_usd);
      if (status !== "active") throw quota(`run_group '${cmd.group_id}' is '${status}'`);
      if (cmd.spawn_depth > maxSpawnDepth) {
        throw quota(`spawn_depth ${cmd.spawn_depth} exceeds max_spawn_depth ${maxSpawnDepth}`);
      }
      if (runsActive >= maxConcurrent) throw quota(`active runs ${runsActive} reached max_concurrent ${maxConcurrent}`);
      if (g.max_total_runs != null && runsStarted >= Number(g.max_total_runs)) {
        throw quota(`total runs ${runsStarted} reached max_total_runs ${g.max_total_runs}`);
      }
      if (g.max_total_tokens != null && tokensUsed >= Number(g.max_total_tokens)) {
        throw quota(`tokens_used ${tokensUsed} reached max_total_tokens ${g.max_total_tokens}`);
      }
      if (g.max_total_cost_usd != null && costUsed >= Number(g.max_total_cost_usd)) {
        throw quota(`cost_used_usd ${costUsed} reached max_total_cost_usd ${g.max_total_cost_usd}`);
      }

      const tainted = Boolean(g.tainted) || Boolean(cmd.parent_tainted);
      await client.query(
        `UPDATE run_groups
         SET runs_started = runs_started + 1, runs_active = runs_active + 1,
             tainted = tainted OR $1, updated_at = $2
         WHERE tenant_id = $3 AND group_id = $4`,
        [tainted, cmd.now_ms, cmd.tenant_id, cmd.group_id],
      );
      await client.query(
        `INSERT INTO runs_and_suspensions (
           tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
           step_memo_key, input_digest, status, tainted, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'running',$9,$10,$10)`,
        [
          cmd.tenant_id,
          cmd.run_id,
          cmd.agent_id,
          cmd.group_id,
          cmd.parent_run_id ?? null,
          cmd.spawn_depth,
          cmd.step_memo_key ?? null,
          cmd.input_digest ?? null,
          tainted,
          cmd.now_ms,
        ],
      );
      return { Admitted: { tainted } };
    });
  }

  async cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number> {
    return this.withTx(async (client) => {
      await client.query(
        `UPDATE run_groups SET status = 'cancelled', cancel_reason = $1, runs_active = 0, updated_at = $2
         WHERE tenant_id = $3 AND group_id = $4`,
        [reason, nowMs, tenantId, groupId],
      );
      const res = await client.query(
        `UPDATE runs_and_suspensions SET status = 'cancelled', updated_at = $1
         WHERE tenant_id = $2 AND group_id = $3 AND status IN ('running', 'suspended')`,
        [nowMs, tenantId, groupId],
      );
      return res.rowCount ?? 0;
    });
  }

  async createRun(input: Record<string, unknown>): Promise<void> {
    const cmd = input as unknown as CreateRunCmd;
    await this.pool.query(
      `INSERT INTO runs_and_suspensions (
         tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
         thread_id, step_memo_key, input_digest, status, tainted, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'running',$10,$11,$11)
       ON CONFLICT (tenant_id, run_id) DO NOTHING`,
      [
        cmd.tenant_id,
        cmd.run_id,
        cmd.agent_id,
        cmd.group_id ?? null,
        cmd.parent_run_id ?? null,
        cmd.spawn_depth ?? 0,
        cmd.thread_id ?? null,
        cmd.step_memo_key ?? null,
        cmd.input_digest ?? null,
        Boolean(cmd.tainted),
        cmd.now_ms,
      ],
    );
  }

  // ── Suspensions, completion and checkpoints ───────────────────────────────

  async commitSuspension(cmd: Parameters<AgentStore["commitSuspension"]>[0]): Promise<void> {
    const kindName = (cmd.kind as { kind?: unknown })?.kind;
    if (typeof kindName !== "string" || !SUSPENSION_KINDS.has(kindName)) {
      throw serialization(`unknown suspension kind '${String(kindName)}'`);
    }
    const kind = normalizeSuspensionKind(cmd.kind);
    const snapshot = cmd.snapshot as { schema_version?: number } | null;
    const encodedSnapshot = this.codec.encode(Buffer.from(JSON.stringify(cmd.snapshot), "utf8"));
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const prev = await client.query<{ status: string }>(
        "SELECT status FROM runs_and_suspensions WHERE tenant_id = $1 AND run_id = $2 FOR UPDATE",
        [cmd.tenant_id, cmd.run_id],
      );
      const existingStatus = prev.rows[0]?.status;
      if (existingStatus === "completed" || existingStatus === "failed" || existingStatus === "cancelled") {
        throw revisionConflict(`run '${cmd.run_id}' is already in terminal state '${existingStatus}'`);
      }
      // Upsert: `runAgent` never calls `createRun`, so its run has no row until it first suspends.
      await client.query(
        `INSERT INTO runs_and_suspensions (
           tenant_id, run_id, agent_id, status, suspension_id, suspension_kind, suspension_meta_json,
           suspension_expires_at, snapshot_schema_ver, snapshot_blob, tainted, created_at, updated_at
         ) VALUES ($1,$2,$3,'suspended',$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$11)
         ON CONFLICT (tenant_id, run_id) DO UPDATE SET
           status = 'suspended',
           suspension_id = EXCLUDED.suspension_id,
           suspension_kind = EXCLUDED.suspension_kind,
           suspension_meta_json = EXCLUDED.suspension_meta_json,
           suspension_expires_at = EXCLUDED.suspension_expires_at,
           snapshot_schema_ver = EXCLUDED.snapshot_schema_ver,
           snapshot_blob = EXCLUDED.snapshot_blob,
           tainted = runs_and_suspensions.tainted OR EXCLUDED.tainted,
           updated_at = EXCLUDED.updated_at`,
        [
          cmd.tenant_id,
          cmd.run_id,
          cmd.agent_id,
          cmd.suspension_id,
          kindName,
          JSON.stringify(kind),
          cmd.expires_at_ms ?? null,
          snapshot?.schema_version ?? 1,
          encodedSnapshot,
          Boolean((cmd as { tainted?: unknown }).tainted),
          cmd.now_ms,
        ],
      );

      if (kind.kind === "approval") {
        const requests = kind.requests as Array<Record<string, unknown>>;
        await client.query(
          `INSERT INTO outbox_messages (
             id, tenant_id, agent_id, run_id, channel, priority, dedupe_key,
             subject, body, metadata_json, status, not_before, created_at
           ) VALUES ($1,$2,$3,$4,$5,'critical',$6,$7,$8,$9::jsonb,'queued',$10,$10)`,
          [
            randomUUID(),
            cmd.tenant_id,
            cmd.agent_id,
            cmd.run_id,
            cmd.approval_channel ?? "approval_ui",
            `approval:${cmd.suspension_id}`,
            `Approval required for ${requests.length} tool call(s) [${cmd.suspension_id}]`,
            requests
              .map((r) => `- ${String(r.tool_name)}(${canonicalJson(r.arguments_json)}): ${String(r.policy_reason)}`)
              .join("\n"),
            JSON.stringify({ suspension_id: cmd.suspension_id, run_id: cmd.run_id, requests }),
            cmd.now_ms,
          ],
        );
      }

      await this.ackInbox(client, cmd.tenant_id, cmd.acked_inbox_ids ?? [], cmd.now_ms);
      // A run resumed from this suspension must not fall back to an older checkpoint.
      await client.query("DELETE FROM run_checkpoints WHERE tenant_id = $1 AND run_id = $2", [
        cmd.tenant_id,
        cmd.run_id,
      ]);
      for (const ev of cmd.follow_up_inbox_events ?? []) {
        if (ev.tenant_id !== cmd.tenant_id) {
          throw invalid("follow_up_inbox_events tenant_id mismatch");
        }
        await this.insertInboxTx(client, ev);
      }
      await this.insertAudit(client, {
        tenant_id: cmd.tenant_id,
        agent_id: cmd.agent_id,
        run_id: cmd.run_id,
        group_id: null,
        ts_ms: cmd.now_ms,
        category: "suspension",
        kind: "run_suspended",
        payload_json: { suspension_id: cmd.suspension_id, suspension_kind: kindName },
      });
      if (cmd.lease) await this.releaseLease(client, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation, cmd.now_ms);
    });
  }

  async loadSuspension(tenantId: string, suspensionId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT tenant_id, run_id, agent_id, suspension_id, suspension_meta_json, suspension_expires_at,
              snapshot_blob, tainted
       FROM runs_and_suspensions
       WHERE tenant_id = $1 AND suspension_id = $2 AND status = 'suspended'`,
      [tenantId, suspensionId],
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.snapshot_blob == null) throw notFound("suspension missing snapshot_blob");
    return {
      tenant_id: String(row.tenant_id),
      run_id: String(row.run_id),
      agent_id: String(row.agent_id),
      suspension_id: String(row.suspension_id),
      kind: parseJsonCol<SuspensionKind>(row.suspension_meta_json),
      expires_at_ms: optNum(row.suspension_expires_at) as number | undefined,
      snapshot: JSON.parse(this.codec.decode(row.snapshot_blob as Buffer).toString("utf8")),
      tainted: Boolean(row.tainted),
    };
  }

  async pollExpiredSuspensions(nowMs: number, tenantId?: string) {
    return this.withTx(async (client) => {
      const due = await client.query<Record<string, unknown>>(
        tenantId !== undefined
          ? `SELECT tenant_id, run_id, agent_id, suspension_id
             FROM runs_and_suspensions
             WHERE status = 'suspended' AND suspension_expires_at IS NOT NULL AND suspension_expires_at <= $1
               AND tenant_id = $2
             ORDER BY suspension_expires_at ASC, created_at ASC, run_id COLLATE "C" ASC
             FOR UPDATE SKIP LOCKED`
          : `SELECT tenant_id, run_id, agent_id, suspension_id
             FROM runs_and_suspensions
             WHERE status = 'suspended' AND suspension_expires_at IS NOT NULL AND suspension_expires_at <= $1
             ORDER BY suspension_expires_at ASC, created_at ASC, run_id COLLATE "C" ASC
             FOR UPDATE SKIP LOCKED`,
        tenantId !== undefined ? [nowMs, tenantId] : [nowMs],
      );
      const out: Array<Record<string, unknown>> = [];
      for (const s of due.rows) {
        const evtId = randomUUID();
        const ins = await client.query(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key,
             priority, payload_json, status, max_attempts, available_at, created_at
           ) VALUES ($1,$2,$3,'timer','suspension_resolved','trusted',$4,80,$5::jsonb,'pending',5,$6,$6)
           ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
           RETURNING id`,
          [
            evtId,
            s.tenant_id,
            s.agent_id,
            `suspension_timeout:${s.suspension_id}`,
            JSON.stringify({ suspension_id: s.suspension_id, run_id: s.run_id, timed_out: true, expired_at_ms: nowMs }),
            nowMs,
          ],
        );
        if (ins.rows.length > 0) await this.notifyWakeup(client, String(s.tenant_id), String(s.agent_id), evtId);
        // Clear the deadline so later polls do not emit the timeout again.
        const upd = await client.query(
          `UPDATE runs_and_suspensions SET suspension_expires_at = NULL, updated_at = $1
           WHERE tenant_id = $2 AND suspension_id = $3`,
          [nowMs, s.tenant_id, s.suspension_id],
        );
        if ((upd.rowCount ?? 0) > 0) {
          out.push({
            tenant_id: String(s.tenant_id),
            run_id: String(s.run_id),
            agent_id: String(s.agent_id),
            suspension_id: String(s.suspension_id),
            inbox_event_id: evtId,
          });
        }
      }
      return out;
    });
  }

  async completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]): Promise<void> {
    if (!Number.isFinite(cmd.cost_used_usd) || cmd.cost_used_usd < 0) {
      throw invalid("cost_used_usd must be finite and >= 0");
    }
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const prev = await client.query<{ group_id: string | null; status: string }>(
        "SELECT group_id, status FROM runs_and_suspensions WHERE tenant_id = $1 AND run_id = $2 FOR UPDATE",
        [cmd.tenant_id, cmd.run_id],
      );
      const row = prev.rows[0];
      if (row && (row.status === "running" || row.status === "suspended")) {
        await client.query(
          `UPDATE runs_and_suspensions SET status = $1, output_json = $2::jsonb, suspension_expires_at = NULL, updated_at = $3
           WHERE tenant_id = $4 AND run_id = $5`,
          [cmd.status, JSON.stringify(cmd.output_json ?? null), cmd.now_ms, cmd.tenant_id, cmd.run_id],
        );
      }
      await client.query("DELETE FROM run_checkpoints WHERE tenant_id = $1 AND run_id = $2", [
        cmd.tenant_id,
        cmd.run_id,
      ]);
      if (row?.group_id != null && (row.status === "running" || row.status === "suspended")) {
        await client.query(
          `UPDATE run_groups
           SET runs_active = GREATEST(0, runs_active - 1),
               tokens_used = tokens_used + $1,
               cost_used_usd = cost_used_usd + $2,
               updated_at = $3
           WHERE tenant_id = $4 AND group_id = $5`,
          [cmd.tokens_used ?? 0, cmd.cost_used_usd ?? 0, cmd.now_ms, cmd.tenant_id, row.group_id],
        );
      }
      await this.ackInbox(client, cmd.tenant_id, cmd.acked_inbox_ids ?? [], cmd.now_ms);
      for (const ev of cmd.follow_up_inbox_events ?? []) {
        if (ev.tenant_id !== cmd.tenant_id) {
          throw invalid("follow_up_inbox_events tenant_id mismatch");
        }
        await this.insertInboxTx(client, ev);
      }
      if (cmd.lease) await this.releaseLease(client, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation, cmd.now_ms);
    });
  }

  async saveRunCheckpoint(cmd: SaveRunCheckpointCmd): Promise<void> {
    const snapshot = cmd.snapshot as { schema_version?: number } | null;
    const encodedSnapshot = this.codec.encode(Buffer.from(JSON.stringify(cmd.snapshot), "utf8"));
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const prev = await client.query<{ status: string }>(
        "SELECT status FROM runs_and_suspensions WHERE tenant_id = $1 AND run_id = $2 FOR UPDATE",
        [cmd.tenant_id, cmd.run_id],
      );
      const existingStatus = prev.rows[0]?.status;
      if (existingStatus === "completed" || existingStatus === "failed" || existingStatus === "cancelled") {
        throw revisionConflict(`run '${cmd.run_id}' is already in terminal state '${existingStatus}'`);
      }
      await client.query(
        `INSERT INTO run_checkpoints (
           tenant_id, run_id, agent_id, tainted, snapshot_schema_ver, snapshot_blob, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
         ON CONFLICT (tenant_id, run_id) DO UPDATE SET
           tainted = run_checkpoints.tainted OR EXCLUDED.tainted,
           snapshot_schema_ver = EXCLUDED.snapshot_schema_ver,
           snapshot_blob = EXCLUDED.snapshot_blob,
           updated_at = EXCLUDED.updated_at`,
        [
          cmd.tenant_id,
          cmd.run_id,
          cmd.agent_id,
          Boolean(cmd.tainted),
          snapshot?.schema_version ?? 1,
          encodedSnapshot,
          cmd.now_ms,
        ],
      );
      await client.query(
        `UPDATE runs_and_suspensions
         SET status = CASE WHEN status = 'suspended' THEN 'running' ELSE status END,
             suspension_expires_at = NULL,
             tainted = tainted OR $4,
             updated_at = $1
         WHERE tenant_id = $2 AND run_id = $3`,
        [cmd.now_ms, cmd.tenant_id, cmd.run_id, Boolean(cmd.tainted)],
      );
    });
  }

  async loadRunCheckpoint(tenantId: string, runId: string): Promise<RunCheckpoint | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT agent_id, tainted, snapshot_blob, updated_at FROM run_checkpoints WHERE tenant_id = $1 AND run_id = $2",
      [tenantId, runId],
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.snapshot_blob == null) throw notFound("run checkpoint missing snapshot_blob");
    return {
      tenant_id: tenantId,
      run_id: runId,
      agent_id: String(row.agent_id),
      tainted: Boolean(row.tainted),
      snapshot: JSON.parse(this.codec.decode(row.snapshot_blob as Buffer).toString("utf8")),
      saved_at_ms: num(row.updated_at),
    };
  }

  // ── Irreversible tool effects ─────────────────────────────────────────────

  async beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]): Promise<BeginToolEffectOutcome> {
    return this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const claimGen = cmd.lease?.generation ?? null;
      const ins = await client.query(
        `INSERT INTO tool_effect_journal (
           tenant_id, run_id, call_id, tool_name, args_sha256, side_effect,
           status, result_envelope_json, claim_generation, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'intent',NULL,$7,$8,$8)
         ON CONFLICT (tenant_id, run_id, call_id) DO NOTHING
         RETURNING call_id`,
        [cmd.tenant_id, cmd.run_id, cmd.call_id, cmd.tool_name, cmd.args_sha256, cmd.side_effect, claimGen, cmd.now_ms],
      );
      if (ins.rows.length > 0) return { status: "proceed" };

      const res = await client.query<Record<string, unknown>>(
        `SELECT status, result_envelope_json, tool_name, args_sha256, created_at FROM tool_effect_journal
         WHERE tenant_id = $1 AND run_id = $2 AND call_id = $3 FOR UPDATE`,
        [cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
      const row = res.rows[0];
      if (!row) throw notFound("tool_effect_journal row vanished");
      const existingTool = String(row.tool_name);
      const existingArgsHash = String(row.args_sha256);
      if (existingTool !== cmd.tool_name || existingArgsHash !== cmd.args_sha256) {
        throw invalid(
          `tool effect identity mismatch for call_id '${cmd.call_id}': expected tool '${existingTool}' (${existingArgsHash}), got '${cmd.tool_name}' (${cmd.args_sha256})`,
        );
      }
      const status = String(row.status);
      if (status === "committed") {
        const env = row.result_envelope_json;
        return { status: "already_committed", result_envelope_json: env == null ? null : parseJsonCol<unknown>(env) };
      }
      if (status === "intent") {
        return { status: "in_flight_unknown", tool_name: String(row.tool_name), started_at_ms: num(row.created_at) };
      }
      if (status !== "failed") throw invalid(`invalid tool effect status '${status}'`);
      // A failure recorded with its error is replayed: the irreversible tool may have acted
      // before it failed, so it must not run again under the same call id.
      if (row.result_envelope_json != null) {
        return { status: "already_committed", result_envelope_json: parseJsonCol<unknown>(row.result_envelope_json) };
      }
      await client.query(
        `UPDATE tool_effect_journal
         SET status = 'intent', result_envelope_json = NULL, claim_generation = $1, updated_at = $2
         WHERE tenant_id = $3 AND run_id = $4 AND call_id = $5`,
        [claimGen, cmd.now_ms, cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
      return { status: "proceed" };
    });
  }

  async finishToolEffect(cmd: Parameters<AgentStore["finishToolEffect"]>[0]): Promise<void> {
    if (cmd.status !== "committed" && cmd.status !== "failed") {
      if ((cmd.status as string) === "intent") {
        throw invalid("cannot transition tool effect back to intent");
      }
      throw invalid(`invalid tool effect status '${String(cmd.status)}'`);
    }
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const cur = await client.query<Record<string, unknown>>(
        `SELECT status, result_envelope_json FROM tool_effect_journal
         WHERE tenant_id = $1 AND run_id = $2 AND call_id = $3 FOR UPDATE`,
        [cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
      const row = cur.rows[0];
      if (!row) throw notFound(`tool effect '${cmd.run_id}:${cmd.call_id}' not found`);
      const curStatus = String(row.status);
      if (curStatus === "committed" || (curStatus === "failed" && row.result_envelope_json != null)) {
        throw revisionConflict(`tool effect '${cmd.run_id}:${cmd.call_id}' is already in terminal state '${curStatus}'`);
      }
      await client.query(
        `UPDATE tool_effect_journal SET status = $1, result_envelope_json = $2::jsonb, updated_at = $3
         WHERE tenant_id = $4 AND run_id = $5 AND call_id = $6`,
        [cmd.status, jsonParam(cmd.result_envelope_json), cmd.now_ms, cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
    });
  }

  async listToolEffects(cmd: ListToolEffectsCmd): Promise<ToolEffectRecord[]> {
    if (cmd.status != null && !["intent", "committed", "failed"].includes(cmd.status)) {
      throw invalid(`invalid tool effect status '${String(cmd.status)}'`);
    }
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT tenant_id, run_id, call_id, tool_name, args_sha256, side_effect, status,
              result_envelope_json, created_at, updated_at
       FROM tool_effect_journal
       WHERE tenant_id = $1 AND ($2::text IS NULL OR run_id = $2) AND ($3::text IS NULL OR status = $3)
       ORDER BY created_at ASC, run_id COLLATE "C" ASC, call_id COLLATE "C" ASC
       LIMIT $4`,
      [cmd.tenant_id, cmd.run_id ?? null, cmd.status ?? null, cmd.limit ?? 100],
    );
    return res.rows.map((r) => ({
      tenant_id: String(r.tenant_id),
      run_id: String(r.run_id),
      call_id: String(r.call_id),
      tool_name: String(r.tool_name),
      args_sha256: String(r.args_sha256),
      side_effect: String(r.side_effect),
      status: String(r.status) as ToolEffectRecord["status"],
      result_envelope_json: r.result_envelope_json == null ? null : parseJsonCol<unknown>(r.result_envelope_json),
      created_at_ms: num(r.created_at),
      updated_at_ms: num(r.updated_at),
    }));
  }

  // ── Outbox ────────────────────────────────────────────────────────────────

  async enqueueOutbox(cmd: Parameters<AgentStore["enqueueOutbox"]>[0]) {
    return this.withTx(async (client) => {
      // Budgets count this agent's earlier messages: serialize its enqueues, as SQLite's single
      // writer does, so two concurrent enqueues cannot both fit under the same cap.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `ds_outbox:${cmd.tenant_id}:${cmd.agent_id}`,
      ]);
      const policy = cmd.policy as OutboxPolicy & { dedupe_window_ms: number };
      let isDuplicate = false;
      if (cmd.dedupe_key != null) {
        const since = Math.max(0, cmd.now_ms - Number(policy?.dedupe_window_ms ?? 0));
        const dup = await client.query<{ n: string }>(
          `SELECT COUNT(*) AS n FROM outbox_messages
           WHERE tenant_id = $1 AND agent_id = $2 AND dedupe_key = $3
             AND status IN ('queued', 'sending', 'batched', 'sent') AND created_at >= $4`,
          [cmd.tenant_id, cmd.agent_id, cmd.dedupe_key, since],
        );
        isDuplicate = num(dup.rows[0]?.n ?? 0) > 0;
      }
      const budgetSql = `SELECT COUNT(*) AS n FROM outbox_messages
         WHERE tenant_id = $1 AND agent_id = $2 AND priority <> 'critical'
           AND status IN ('queued', 'sending', 'sent') AND created_at >= $3`;
      const hour = await client.query<{ n: string }>(budgetSql, [
        cmd.tenant_id,
        cmd.agent_id,
        Math.max(0, cmd.now_ms - 3_600_000),
      ]);
      const day = await client.query<{ n: string }>(budgetSql, [
        cmd.tenant_id,
        cmd.agent_id,
        Math.max(0, cmd.now_ms - 86_400_000),
      ]);
      const decision = hostDecideOutbox({
        priority: cmd.priority as OutboxPriority,
        now_ms: cmd.now_ms,
        policy,
        is_duplicate_in_window: isDuplicate,
        sent_or_queued_last_hour: num(hour.rows[0]?.n ?? 0),
        sent_or_queued_last_day: num(day.rows[0]?.n ?? 0),
        batch_key: cmd.batch_key ?? null,
      });

      const messageId = randomUUID();
      await client.query(
        `INSERT INTO outbox_messages (
           id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
           subject, body, metadata_json, status, suppression_reason, not_before, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)`,
        [
          messageId,
          cmd.tenant_id,
          cmd.agent_id,
          cmd.run_id ?? null,
          cmd.channel,
          cmd.priority,
          cmd.dedupe_key ?? null,
          decision.batch_key,
          cmd.subject,
          cmd.body,
          jsonParam(cmd.metadata_json),
          decision.status,
          decision.suppression_reason,
          decision.not_before_ms,
          cmd.now_ms,
        ],
      );
      await this.insertAudit(client, {
        tenant_id: cmd.tenant_id,
        agent_id: cmd.agent_id,
        run_id: cmd.run_id ?? null,
        group_id: null,
        ts_ms: cmd.now_ms,
        category: "outbox",
        kind: `outbox_${decision.status}`,
        payload_json: {
          message_id: messageId,
          channel: cmd.channel,
          suppression_reason: decision.suppression_reason,
          not_before_ms: decision.not_before_ms,
        },
      });
      return {
        message_id: messageId,
        status: decision.status,
        suppression_reason: decision.suppression_reason,
        not_before_ms: decision.not_before_ms,
      } as { message_id: string; status: string; suppression_reason?: string; not_before_ms: number };
    });
  }

  async claimDueOutbox(cmd: ClaimOutboxCmd): Promise<OutboxMessageRecord[]> {
    if (cmd.claim_ttl_ms !== undefined && !(Number(cmd.claim_ttl_ms) > 0)) {
      throw invalid("claim_ttl_ms must be > 0");
    }
    // A `queued` row is due at `not_before`; a `sending` row keeps its claim expiry there, so a
    // claim whose deliverer died becomes claimable again.
    const claimUntil = cmd.now_ms + (cmd.claim_ttl_ms ?? 60_000);
    const res = await this.pool.query<Record<string, unknown>>(
      `WITH due AS (
         SELECT id FROM outbox_messages
         WHERE tenant_id = $1 AND agent_id = $2
           AND status IN ('queued', 'sending') AND not_before <= $3
         ORDER BY created_at ASC, seq ASC
         LIMIT $5
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_messages m SET status = 'sending', not_before = $4
       FROM due WHERE m.id = due.id
       RETURNING ${OUTBOX_COLS.split(",")
         .map((c) => `m.${c.trim()}`)
         .join(", ")}, m.seq`,
      [cmd.tenant_id, cmd.agent_id, cmd.now_ms, claimUntil, cmd.limit],
    );
    // RETURNING order is not guaranteed: sort by creation.
    return [...res.rows]
      .sort((a, b) => num(a.created_at) - num(b.created_at) || num(a.seq) - num(b.seq))
      .map(mapOutboxRow);
  }

  async markOutboxDelivered(cmd: Parameters<AgentStore["markOutboxDelivered"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT agent_id, channel, subject, dedupe_key, run_id, status FROM outbox_messages
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [cmd.tenant_id, cmd.message_id],
      );
      const msg = res.rows[0];
      if (!msg) throw notFound(`outbox message '${cmd.message_id}' not found`);
      const curStatus = String(msg.status);
      if (curStatus === "sent") return;
      if (curStatus !== "queued" && curStatus !== "sending") {
        throw invalid(`outbox message '${cmd.message_id}' cannot be marked delivered from status '${curStatus}'`);
      }
      await client.query(
        `UPDATE outbox_messages SET status = 'sent', sent_at = $1, attempts = attempts + 1
         WHERE tenant_id = $2 AND id = $3`,
        [cmd.now_ms, cmd.tenant_id, cmd.message_id],
      );

      // Append the sent message to the day's comms_history document.
      const day = dayKeyUtc(cmd.now_ms);
      const line = `- [${String(msg.channel)}][${msg.dedupe_key == null ? "-" : String(msg.dedupe_key)}] ${String(msg.subject)}`;
      await client.query(
        `INSERT INTO memory_documents (
           tenant_id, agent_id, id, slot, name, summary, body_markdown,
           revision, pinned, source_run_id, updated_by, created_at, updated_at
         ) VALUES ($1,$2,$3,'comms_history',$3,$4,$5,1,FALSE,$6,'outbox',$7,$7)
         ON CONFLICT (tenant_id, agent_id, slot, name) DO UPDATE SET
           summary = EXCLUDED.summary,
           body_markdown = CASE
             WHEN memory_documents.deleted_at IS NULL AND memory_documents.body_markdown <> ''
               THEN memory_documents.body_markdown || E'\\n' || EXCLUDED.body_markdown
             ELSE EXCLUDED.body_markdown
           END,
           revision = memory_documents.revision + 1,
           updated_by = 'outbox',
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL`,
        [
          cmd.tenant_id,
          msg.agent_id,
          `comms-${day}`,
          `Outbound notifications sent on ${day}`,
          line,
          msg.run_id ?? null,
          cmd.now_ms,
        ],
      );
      await this.insertAudit(client, {
        tenant_id: cmd.tenant_id,
        agent_id: String(msg.agent_id),
        run_id: optStr(msg.run_id),
        group_id: null,
        ts_ms: cmd.now_ms,
        category: "outbox",
        kind: "outbox_sent",
        payload_json: { message_id: cmd.message_id },
      });
    });
  }

  async markOutboxFailed(cmd: Parameters<AgentStore["markOutboxFailed"]>[0]): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_messages SET status = 'queued', attempts = attempts + 1, not_before = $1
       WHERE tenant_id = $2 AND id = $3 AND status IN ('queued', 'sending')`,
      [cmd.now_ms + cmd.retry_after_ms, cmd.tenant_id, cmd.message_id],
    );
  }

  async listOutbox(tenantId: string, agentId: string): Promise<OutboxMessageRecord[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${OUTBOX_COLS} FROM outbox_messages WHERE tenant_id = $1 AND agent_id = $2
       ORDER BY created_at ASC, seq ASC`,
      [tenantId, agentId],
    );
    return res.rows.map(mapOutboxRow);
  }

  // ── Memory ────────────────────────────────────────────────────────────────

  async upsertMemory(input: Record<string, unknown>) {
    const cmd = input as unknown as UpsertMemoryCmd;
    if (!MEMORY_SLOTS.has(cmd.slot)) throw invalid(`invalid memory slot '${String(cmd.slot)}'`);
    if (cmd.updated_by === "model" && (cmd.slot === "instructions" || cmd.slot === "comms_history")) {
      throw readOnlySlot(`slot '${cmd.slot}' is read-only to the model`);
    }
    if (cmd.updated_by === "model" && Boolean(cmd.pinned)) {
      throw readOnlySlot("model cannot set pinned=true on memory documents");
    }
    return this.withTx(async (client) => {
      if (cmd.lease) await this.verifyLease(client, cmd.lease, cmd.now_ms);
      const cur = await client.query<{ id: string; revision: string }>(
        `SELECT id, revision FROM memory_documents
         WHERE tenant_id = $1 AND agent_id = $2 AND slot = $3 AND name = $4 AND deleted_at IS NULL
         FOR UPDATE`,
        [cmd.tenant_id, cmd.agent_id, cmd.slot, cmd.name],
      );
      const existing = cur.rows[0];
      if (cmd.expected_revision != null) {
        const expected = Number(cmd.expected_revision);
        if (existing && num(existing.revision) !== expected) {
          throw revisionConflict(`expected revision ${expected}, found ${num(existing.revision)}`);
        }
        if (!existing && expected !== 0) {
          throw revisionConflict(`expected revision ${expected}, document does not exist`);
        }
      }
      const docId = existing ? String(existing.id) : `${cmd.slot}-${cmd.name}`;
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO memory_documents (
           tenant_id, agent_id, id, slot, name, summary, body_markdown,
           revision, pinned, source_run_id, updated_by, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,$11,$11)
         ON CONFLICT (tenant_id, agent_id, slot, name) DO UPDATE SET
           summary = EXCLUDED.summary,
           body_markdown = EXCLUDED.body_markdown,
           revision = memory_documents.revision + 1,
           pinned = EXCLUDED.pinned,
           source_run_id = EXCLUDED.source_run_id,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL
         RETURNING ${MEMORY_COLS}`,
        [
          cmd.tenant_id,
          cmd.agent_id,
          docId,
          cmd.slot,
          cmd.name,
          cmd.summary,
          cmd.body_markdown,
          Boolean(cmd.pinned),
          cmd.source_run_id ?? null,
          cmd.updated_by,
          cmd.now_ms,
        ],
      );
      return mapMemoryRow(res.rows[0]);
    });
  }

  async getMemory(tenantId: string, agentId: string, recordId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${MEMORY_COLS} FROM memory_documents
       WHERE tenant_id = $1 AND agent_id = $2 AND id = $3 AND deleted_at IS NULL`,
      [tenantId, agentId, recordId],
    );
    return res.rows[0] ? mapMemoryRow(res.rows[0]) : null;
  }

  async listMemoryIndex(tenantId: string, agentId: string): Promise<MemoryIndexEntry[]> {
    const docs = await this.listMemoryDocuments(tenantId, agentId);
    return docs.map((d) => ({
      id: String(d.id),
      name: String(d.name),
      kind: String(d.slot),
      summary: String(d.summary),
    })) as MemoryIndexEntry[];
  }

  async searchMemory(tenantId: string, agentId: string, query: string, topK: number) {
    // Plain substring match, as SQLite's LIKE without an escape character.
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${MEMORY_COLS} FROM memory_documents
       WHERE tenant_id = $1 AND agent_id = $2 AND deleted_at IS NULL
         AND (LOWER(name) LIKE $3 ESCAPE '' OR LOWER(summary) LIKE $3 ESCAPE ''
              OR LOWER(body_markdown) LIKE $3 ESCAPE '')
       ORDER BY pinned DESC, updated_at DESC, name COLLATE "C" ASC
       LIMIT $4`,
      [tenantId, agentId, `%${query.toLowerCase()}%`, topK],
    );
    return res.rows.map(mapMemoryRow);
  }

  async listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot) {
    // Byte-order collation, as SQLite sorts text.
    const res =
      slot == null
        ? await this.pool.query<Record<string, unknown>>(
            `SELECT ${MEMORY_COLS} FROM memory_documents
             WHERE tenant_id = $1 AND agent_id = $2 AND deleted_at IS NULL
             ORDER BY slot COLLATE "C" ASC, pinned DESC, updated_at DESC, name COLLATE "C" ASC`,
            [tenantId, agentId],
          )
        : await this.pool.query<Record<string, unknown>>(
            `SELECT ${MEMORY_COLS} FROM memory_documents
             WHERE tenant_id = $1 AND agent_id = $2 AND slot = $3 AND deleted_at IS NULL
             ORDER BY pinned DESC, updated_at DESC, name COLLATE "C" ASC`,
            [tenantId, agentId, parseSlot(slot)],
          );
    return res.rows.map(mapMemoryRow);
  }

  async syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): Promise<number> {
    const cmds = hostScanMemoryDir(tenantId, agentId, dirPath, nowMs);
    for (const cmd of cmds) await this.upsertMemory(cmd as unknown as Record<string, unknown>);
    return cmds.length;
  }

  // ── Skills ────────────────────────────────────────────────────────────────

  async upsertSkill(input: Record<string, unknown>) {
    const cmd = input as unknown as UpsertSkillCmd;
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO skill_documents (
         tenant_id, scope_id, name, description, when_to_use, allowed_tools_json,
         lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,1,$10,$11)
       ON CONFLICT (tenant_id, scope_id, name) DO UPDATE SET
         description = EXCLUDED.description,
         when_to_use = EXCLUDED.when_to_use,
         allowed_tools_json = EXCLUDED.allowed_tools_json,
         lease_turns = EXCLUDED.lease_turns,
         body_markdown = EXCLUDED.body_markdown,
         content_sha256 = EXCLUDED.content_sha256,
         revision = skill_documents.revision + 1,
         enabled = EXCLUDED.enabled,
         updated_at = EXCLUDED.updated_at
       RETURNING ${SKILL_COLS}`,
      [
        cmd.tenant_id,
        cmd.scope_id,
        cmd.name,
        cmd.description,
        cmd.when_to_use ?? null,
        JSON.stringify(cmd.allowed_tools ?? []),
        cmd.lease_turns ?? 8,
        cmd.body_markdown,
        createHash("sha256").update(cmd.body_markdown, "utf8").digest("hex"),
        cmd.enabled ?? true,
        cmd.now_ms,
      ],
    );
    return mapSkillRow(res.rows[0]);
  }

  async listSkillCatalog(tenantId: string, agentId: string): Promise<SkillMetadata[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${SKILL_COLS} FROM skill_documents
       WHERE tenant_id = $1 AND scope_id IN ('*', $2) AND enabled
       ORDER BY CASE WHEN scope_id = '*' THEN 0 ELSE 1 END ASC, name COLLATE "C" ASC`,
      [tenantId, agentId],
    );
    // An agent-scoped skill replaces the global skill of the same name.
    const byName = new Map<string, SkillMetadata>();
    for (const row of res.rows) {
      const doc = mapSkillRow(row);
      byName.set(String(doc.name), {
        name: String(doc.name),
        description: String(doc.description),
        when_to_use: doc.when_to_use,
        allowed_tools: doc.allowed_tools,
        lease_turns: doc.lease_turns,
      } as SkillMetadata);
    }
    return [...byName.keys()].sort(compareBytes).map((k) => byName.get(k)!);
  }

  async getSkillBody(tenantId: string, agentId: string, skillName: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT ${SKILL_COLS} FROM skill_documents
       WHERE tenant_id = $1 AND scope_id IN ($2, '*') AND name = $3 AND enabled
       ORDER BY CASE WHEN scope_id = $2 THEN 0 ELSE 1 END ASC
       LIMIT 1`,
      [tenantId, agentId, skillName],
    );
    return res.rows[0] ? (mapSkillRow(res.rows[0]) as { body_markdown: string }) : null;
  }

  async loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): Promise<number> {
    const cmds = hostScanSkillsDir(tenantId, scopeId, dirPath, nowMs);
    for (const cmd of cmds) await this.upsertSkill(cmd as unknown as Record<string, unknown>);
    return cmds.length;
  }

  // ── Audit ─────────────────────────────────────────────────────────────────

  async appendAudit(event: Record<string, unknown>): Promise<number> {
    return this.withTx((client) => this.insertAudit(client, event as unknown as AuditEventInput));
  }

  async listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT seq, tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json
       FROM audit_events
       WHERE tenant_id = $1 AND agent_id = $2 AND seq > $3
       ORDER BY seq ASC
       LIMIT $4`,
      [tenantId, agentId, sinceSeq, limit],
    );
    return res.rows.map((r) => ({
      seq: num(r.seq),
      tenant_id: String(r.tenant_id),
      agent_id: String(r.agent_id),
      run_id: optStr(r.run_id),
      group_id: optStr(r.group_id),
      ts_ms: num(r.ts),
      category: String(r.category),
      kind: String(r.kind),
      payload_json: parseJsonCol<unknown>(r.payload_json),
    }));
  }
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The suspension kind as the SQLite store stores it: an approval request's `risk_hint` is null when absent. */
function normalizeSuspensionKind(kind: SuspensionKind): Record<string, unknown> {
  const k = kind as unknown as Record<string, unknown>;
  if (k.kind !== "approval") return k;
  const requests = Array.isArray(k.requests) ? (k.requests as Array<Record<string, unknown>>) : [];
  return {
    ...k,
    requests: requests.map((r) => ({
      call_id: r.call_id,
      tool_name: r.tool_name,
      arguments_json: r.arguments_json ?? null,
      policy_reason: r.policy_reason,
      risk_hint: r.risk_hint ?? null,
    })),
  };
}
