import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type {
  AgentStore,
  ClaimOutboxCmd,
  InboxEventRecord,
  LeaseToken,
  MemoryIndexEntry,
  MemorySlot,
  OutboxMessageRecord,
  RunCheckpoint,
  SaveRunCheckpointCmd,
  SkillMetadata,
  SuspensionKind,
  WakeupBatch,
} from "../../../sdks/typescript/dist/index.js";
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

export class StaleLeaseError extends Error {
  readonly status = 409;
  readonly code = "stale_lease";
  constructor(message: string) {
    super(message);
    this.name = "StaleLeaseError";
  }
}

export class StoreNotFoundError extends Error {
  readonly status = 404;
  readonly code = "not_found";
  constructor(message: string) {
    super(message);
    this.name = "StoreNotFoundError";
  }
}

function parseJsonCol<T>(val: unknown): T {
  if (typeof val === "string") return JSON.parse(val) as T;
  return val as T;
}

function mapInboxRow(r: Record<string, unknown>): InboxEventRecord {
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    source: String(r.source),
    kind: String(r.kind),
    dedupe_key: r.dedupe_key != null ? String(r.dedupe_key) : undefined,
    coalesce_key: r.coalesce_key != null ? String(r.coalesce_key) : undefined,
    priority: Number(r.priority),
    payload_json: parseJsonCol<Record<string, unknown>>(r.payload_json),
    status: String(r.status),
    attempts: Number(r.attempts),
    max_attempts: Number(r.max_attempts),
    available_at_ms: Number(r.available_at),
    created_at_ms: Number(r.created_at),
  };
}

function mapOutboxRow(r: Record<string, unknown>): OutboxMessageRecord {
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    agent_id: String(r.agent_id),
    run_id: r.run_id != null ? String(r.run_id) : undefined,
    channel: String(r.channel),
    priority: String(r.priority) as OutboxMessageRecord["priority"],
    dedupe_key: r.dedupe_key != null ? String(r.dedupe_key) : undefined,
    batch_key: r.batch_key != null ? String(r.batch_key) : undefined,
    subject: String(r.subject),
    body: String(r.body),
    metadata_json: r.metadata_json != null ? parseJsonCol<Record<string, unknown>>(r.metadata_json) : undefined,
    status: String(r.status),
    not_before_ms: Number(r.not_before),
    attempts: Number(r.attempts),
  };
}

export class PostgresAgentStore implements AgentStore {
  private readonly codec: StorageCodec;
  private readonly notifyOnPush: boolean;

  constructor(
    private readonly pool: PgPoolLike,
    opts: { codec?: StorageCodec; notifyOnPush?: boolean } = {},
  ) {
    this.codec = opts.codec ?? new PassthroughCodec();
    this.notifyOnPush = opts.notifyOnPush ?? true;
  }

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

  private async verifyFencing(client: PgClientLike, lease: LeaseToken): Promise<void> {
    const res = await client.query<{ generation: number }>(
      "SELECT generation FROM agent_leases WHERE tenant_id = $1 AND agent_id = $2 FOR UPDATE",
      [lease.tenant_id, lease.agent_id],
    );
    const row = res.rows[0];
    if (!row || Number(row.generation) !== Number(lease.generation)) {
      throw new StaleLeaseError(
        `Fencing token rejected for (${lease.tenant_id}, ${lease.agent_id}): got ${lease.generation}, current ${row?.generation ?? "none"}`,
      );
    }
  }

  async pushInbox(cmd: Parameters<AgentStore["pushInbox"]>[0]) {
    const eventId = randomUUID();
    return this.withTx(async (client) => {
      if (cmd.dedupe_key) {
        const dup = await client.query<{ id: string }>(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, dedupe_key, coalesce_key,
             priority, payload_json, status, available_at, created_at, max_attempts
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'pending',$10,$11,$12)
           ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
           RETURNING id`,
          [
            eventId,
            cmd.tenant_id,
            cmd.agent_id,
            cmd.source,
            cmd.kind,
            cmd.dedupe_key,
            cmd.coalesce_key ?? null,
            cmd.priority ?? 50,
            JSON.stringify(cmd.payload_json),
            cmd.available_at_ms,
            cmd.now_ms,
            cmd.max_attempts ?? 5,
          ],
        );
        if (dup.rows.length === 0) {
          const existing = await client.query<{ id: string }>(
            "SELECT id FROM inbox_events WHERE tenant_id = $1 AND agent_id = $2 AND dedupe_key = $3",
            [cmd.tenant_id, cmd.agent_id, cmd.dedupe_key],
          );
          return { event_id: String(existing.rows[0]?.id ?? eventId), deduplicated: true };
        }
      } else {
        await client.query(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, dedupe_key, coalesce_key,
             priority, payload_json, status, available_at, created_at, max_attempts
           ) VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb,'pending',$9,$10,$11)`,
          [
            eventId,
            cmd.tenant_id,
            cmd.agent_id,
            cmd.source,
            cmd.kind,
            cmd.coalesce_key ?? null,
            cmd.priority ?? 50,
            JSON.stringify(cmd.payload_json),
            cmd.available_at_ms,
            cmd.now_ms,
            cmd.max_attempts ?? 5,
          ],
        );
      }
      if (this.notifyOnPush) {
        await client.query("SELECT pg_notify('ds_agent_wakeup', $1)", [
          JSON.stringify({ tenant_id: cmd.tenant_id, agent_id: cmd.agent_id, event_id: eventId }),
        ]);
      }
      return { event_id: eventId, deduplicated: false };
    });
  }

  async claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]): Promise<WakeupBatch | null> {
    return this.withTx(async (client) => {
      // 1. Acquire / renew single-flight lease atomically
      const expiresAt = cmd.now_ms + cmd.lease_ms;
      const leaseRes = await client.query<{ generation: number; worker_id: string; lease_expires_at: number }>(
        `INSERT INTO agent_leases (tenant_id, agent_id, worker_id, generation, lease_expires_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, $5)
         ON CONFLICT (tenant_id, agent_id) DO UPDATE SET
           worker_id = EXCLUDED.worker_id,
           generation = agent_leases.generation + 1,
           lease_expires_at = EXCLUDED.lease_expires_at,
           updated_at = EXCLUDED.updated_at
         WHERE agent_leases.lease_expires_at <= $5 OR agent_leases.worker_id = $3
         RETURNING generation, worker_id, lease_expires_at`,
        [cmd.tenant_id, cmd.agent_id, cmd.worker_id, expiresAt, cmd.now_ms],
      );
      if (leaseRes.rows.length === 0) {
        return null;
      }
      const generation = Number(leaseRes.rows[0].generation);

      // 2. Reclaim any orphaned claimed rows from earlier generations
      await client.query(
        `UPDATE inbox_events
         SET status = 'pending', claim_generation = NULL
         WHERE tenant_id = $1 AND agent_id = $2 AND status = 'claimed' AND COALESCE(claim_generation, 0) < $3`,
        [cmd.tenant_id, cmd.agent_id, generation],
      );

      // 3. Pick highest-priority ready event with FOR UPDATE SKIP LOCKED
      const primaryRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM inbox_events
         WHERE tenant_id = $1 AND agent_id = $2 AND status = 'pending' AND available_at <= $3
         ORDER BY priority DESC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [cmd.tenant_id, cmd.agent_id, cmd.now_ms],
      );
      if (primaryRes.rows.length === 0) {
        // Release lease immediately so agent stays dormant at 0 work
        await client.query(
          "UPDATE agent_leases SET lease_expires_at = $3 WHERE tenant_id = $1 AND agent_id = $2 AND generation = $4",
          [cmd.tenant_id, cmd.agent_id, cmd.now_ms, generation],
        );
        return null;
      }

      const primary = mapInboxRow(primaryRes.rows[0]);
      let coalesced: InboxEventRecord[] = [];
      if (primary.coalesce_key) {
        const extraRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM inbox_events
           WHERE tenant_id = $1 AND agent_id = $2 AND status = 'pending'
             AND available_at <= $3 AND coalesce_key = $4 AND id <> $5
           ORDER BY created_at ASC
           FOR UPDATE SKIP LOCKED`,
          [cmd.tenant_id, cmd.agent_id, cmd.now_ms, primary.coalesce_key, primary.id],
        );
        coalesced = extraRes.rows.map(mapInboxRow);
      }

      const allIds = [primary.id, ...coalesced.map((c) => c.id)];
      await client.query(
        `UPDATE inbox_events
         SET status = 'claimed', claim_generation = $1, attempts = attempts + 1
         WHERE id = ANY($2::text[])`,
        [generation, allIds],
      );

      return {
        lease: {
          tenant_id: cmd.tenant_id,
          agent_id: cmd.agent_id,
          worker_id: cmd.worker_id,
          generation,
          expires_at_ms: expiresAt,
        },
        primary,
        coalesced_items: coalesced,
        coalesced_count: allIds.length,
      };
    });
  }

  async claimNextReadyWakeup(cmd: Parameters<AgentStore["claimNextReadyWakeup"]>[0]): Promise<WakeupBatch | null> {
    if (!cmd.agent_ids || cmd.agent_ids.length === 0) return null;
    for (let i = 0; i < cmd.agent_ids.length; i++) {
      const sel = await this.pool.query<{ agent_id: string }>(
        `SELECT i.agent_id
         FROM inbox_events i
         LEFT JOIN agent_leases l
           ON l.tenant_id = i.tenant_id AND l.agent_id = i.agent_id
         WHERE i.tenant_id = $1
           AND i.agent_id = ANY($3::text[])
           AND (
             (i.status = 'pending' AND i.available_at <= $2 AND (l.lease_expires_at IS NULL OR l.lease_expires_at <= $2))
             OR (i.status = 'claimed' AND l.lease_expires_at IS NOT NULL AND l.lease_expires_at <= $2)
           )
         ORDER BY i.priority DESC, i.available_at ASC, i.created_at ASC
         LIMIT 1`,
        [cmd.tenant_id, cmd.now_ms, cmd.agent_ids],
      );
      const picked = sel.rows[0]?.agent_id;
      if (!picked) return null;
      const batch = await this.claimNextWakeup({
        tenant_id: cmd.tenant_id,
        agent_id: picked,
        worker_id: cmd.worker_id,
        lease_ms: cmd.lease_ms,
        now_ms: cmd.now_ms,
      });
      if (batch) return batch;
    }
    return null;
  }

  async renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]): Promise<LeaseToken> {
    return this.withTx(async (client) => {
      await this.verifyFencing(client, cmd.lease);
      const nextExp = cmd.now_ms + cmd.extend_ms;
      await client.query(
        "UPDATE agent_leases SET lease_expires_at = $1, updated_at = $2 WHERE tenant_id = $3 AND agent_id = $4 AND generation = $5",
        [nextExp, cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
      );
      return { ...cmd.lease, expires_at_ms: nextExp };
    });
  }

  async ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      await this.verifyFencing(client, cmd.lease);
      if (cmd.event_ids.length > 0) {
        await client.query(
          "UPDATE inbox_events SET status = 'done', processed_at = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])",
          [cmd.now_ms, cmd.lease.tenant_id, cmd.event_ids],
        );
      }
      if (cmd.release_lease) {
        await client.query(
          "UPDATE agent_leases SET lease_expires_at = $1, updated_at = $1 WHERE tenant_id = $2 AND agent_id = $3 AND generation = $4",
          [cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
        );
      }
    });
  }

  async nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      await this.verifyFencing(client, cmd.lease);
      if (cmd.event_ids.length > 0) {
        await client.query(
          `UPDATE inbox_events
           SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
               available_at = $1,
               last_error = $2,
               claim_generation = NULL
           WHERE tenant_id = $3 AND id = ANY($4::text[])`,
          [cmd.now_ms + cmd.retry_after_ms, cmd.error, cmd.lease.tenant_id, cmd.event_ids],
        );
      }
      if (cmd.release_lease) {
        await client.query(
          "UPDATE agent_leases SET lease_expires_at = $1, updated_at = $1 WHERE tenant_id = $2 AND agent_id = $3 AND generation = $4",
          [cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
        );
      }
    });
  }

  async upsertTimer(cmd: Record<string, unknown>) {
    const id = randomUUID();
    const tenantId = String(cmd.tenant_id ?? "default");
    const agentId = String(cmd.agent_id);
    const nextFire = Number(cmd.next_fire_at_ms ?? Number(cmd.now_ms ?? Date.now()) + 60_000);
    const nowMs = Number(cmd.now_ms ?? Date.now());
    const res = await this.pool.query<Record<string, unknown>>(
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
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        id,
        tenantId,
        agentId,
        String(cmd.kind ?? "followup"),
        String(cmd.name),
        cmd.cron_expr ?? null,
        String(cmd.timezone ?? "UTC"),
        nextFire,
        String(cmd.missed_policy ?? "coalesce"),
        JSON.stringify(cmd.payload_json ?? {}),
        String(cmd.created_by ?? "host"),
        nowMs,
      ],
    );
    return res.rows[0];
  }

  async cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean> {
    const res = await this.pool.query(
      "UPDATE timers SET enabled = FALSE, updated_at = $4 WHERE tenant_id = $1 AND agent_id = $2 AND name = $3 AND enabled = TRUE",
      [tenantId, agentId, name, nowMs],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listTimers(tenantId: string, agentId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM timers WHERE tenant_id = $1 AND agent_id = $2 AND enabled = TRUE ORDER BY next_fire_at ASC",
      [tenantId, agentId],
    );
    return res.rows;
  }

  async pollDueTimers(nowMs: number) {
    return this.withTx(async (client) => {
      const due = await client.query<Record<string, unknown>>(
        "SELECT * FROM timers WHERE enabled = TRUE AND next_fire_at <= $1 ORDER BY next_fire_at ASC FOR UPDATE SKIP LOCKED",
        [nowMs],
      );
      const fired: Array<Record<string, unknown>> = [];
      for (const t of due.rows) {
        const dedupeKey = `timer:${t.id}:${t.next_fire_at}`;
        await client.query(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, dedupe_key, priority, payload_json, status, available_at, created_at
           ) VALUES ($1,$2,$3,'timer',$4,$5,60,$6::jsonb,'pending',$7,$7)
           ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING`,
          [randomUUID(), t.tenant_id, t.agent_id, t.kind, dedupeKey, JSON.stringify(parseJsonCol(t.payload_json)), nowMs],
        );
        if (t.kind === "followup") {
          await client.query("UPDATE timers SET enabled = FALSE, updated_at = $2 WHERE id = $1", [t.id, nowMs]);
        } else {
          await client.query("UPDATE timers SET next_fire_at = $2, updated_at = $3 WHERE id = $1", [
            t.id,
            nowMs + 60_000,
            nowMs,
          ]);
        }
        fired.push(t);
      }
      return fired;
    });
  }

  async createRunGroup(cmd: Record<string, unknown>) {
    const nowMs = Number(cmd.now_ms ?? Date.now());
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO run_groups (
         tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
         max_spawn_depth, max_total_tokens, max_total_cost_usd, tainted, created_at, updated_at
       ) VALUES ($1,$2,$3,'active',$4,$5,$6,$7,$8,$9,$10,$10)
       RETURNING *`,
      [
        String(cmd.tenant_id ?? "default"),
        String(cmd.group_id),
        String(cmd.root_agent_id),
        cmd.max_total_runs ?? null,
        Number(cmd.max_concurrent ?? 8),
        Number(cmd.max_spawn_depth ?? 3),
        cmd.max_total_tokens ?? null,
        cmd.max_total_cost_usd ?? null,
        Boolean(cmd.tainted),
        nowMs,
      ],
    );
    return res.rows[0];
  }

  async getRunGroup(tenantId: string, groupId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM run_groups WHERE tenant_id = $1 AND group_id = $2",
      [tenantId, groupId],
    );
    return res.rows[0] ?? null;
  }

  async acquireGroupSlot(cmd: Record<string, unknown>) {
    const tenantId = String(cmd.tenant_id ?? "default");
    const groupId = String(cmd.group_id);
    const runId = String(cmd.run_id);
    const memoKey = cmd.step_memo_key != null ? String(cmd.step_memo_key) : null;
    const digest = cmd.input_digest != null ? String(cmd.input_digest) : null;
    const nowMs = Number(cmd.now_ms ?? Date.now());

    return this.withTx(async (client) => {
      if (memoKey && digest) {
        const memo = await client.query<{ output_json: unknown }>(
          `SELECT output_json FROM runs_and_suspensions
           WHERE tenant_id = $1 AND group_id = $2 AND step_memo_key = $3 AND input_digest = $4 AND status = 'completed'
           LIMIT 1`,
          [tenantId, groupId, memoKey, digest],
        );
        if (memo.rows.length > 0) {
          return { MemoHit: { output_json: parseJsonCol(memo.rows[0].output_json) } };
        }
      }

      const grp = await client.query<Record<string, unknown>>(
        "SELECT * FROM run_groups WHERE tenant_id = $1 AND group_id = $2 FOR UPDATE",
        [tenantId, groupId],
      );
      if (grp.rows.length === 0) throw new StoreNotFoundError(`RunGroup '${groupId}' not found`);
      const g = grp.rows[0];
      if (g.status !== "active") throw new Error(`RunGroup '${groupId}' is '${g.status}'`);
      if (g.max_total_runs != null && Number(g.runs_started) >= Number(g.max_total_runs)) {
        throw new Error(`RunGroup '${groupId}' max_total_runs exceeded`);
      }
      if (Number(g.runs_active) >= Number(g.max_concurrent)) {
        throw new Error(`RunGroup '${groupId}' max_concurrent exceeded`);
      }

      const tainted = Boolean(g.tainted) || Boolean(cmd.parent_tainted);
      await client.query(
        "UPDATE run_groups SET runs_started = runs_started + 1, runs_active = runs_active + 1, updated_at = $3 WHERE tenant_id = $1 AND group_id = $2",
        [tenantId, groupId, nowMs],
      );
      await client.query(
        `INSERT INTO runs_and_suspensions (
           tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
           step_memo_key, input_digest, status, tainted, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'running',$9,$10,$10)`,
        [
          tenantId,
          runId,
          String(cmd.agent_id),
          groupId,
          cmd.parent_run_id ?? null,
          Number(cmd.spawn_depth ?? 1),
          memoKey,
          digest,
          tainted,
          nowMs,
        ],
      );
      return { Admitted: { tainted } };
    });
  }

  async cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number> {
    return this.withTx(async (client) => {
      await client.query(
        "UPDATE run_groups SET status = 'cancelled', cancel_reason = $3, updated_at = $4 WHERE tenant_id = $1 AND group_id = $2",
        [tenantId, groupId, reason, nowMs],
      );
      const upd = await client.query(
        `UPDATE runs_and_suspensions
         SET status = 'cancelled', updated_at = $3
         WHERE tenant_id = $1 AND group_id = $2 AND status IN ('running', 'suspended')`,
        [tenantId, groupId, nowMs],
      );
      return upd.rowCount ?? 0;
    });
  }

  async createRun(cmd: Record<string, unknown>): Promise<void> {
    const nowMs = Number(cmd.now_ms ?? Date.now());
    await this.pool.query(
      `INSERT INTO runs_and_suspensions (
         tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
         thread_id, step_memo_key, input_digest, status, tainted, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'running',$10,$11,$11)
       ON CONFLICT (tenant_id, run_id) DO NOTHING`,
      [
        String(cmd.tenant_id ?? "default"),
        String(cmd.run_id),
        String(cmd.agent_id),
        cmd.group_id ?? null,
        cmd.parent_run_id ?? null,
        Number(cmd.spawn_depth ?? 0),
        cmd.thread_id ?? null,
        cmd.step_memo_key ?? null,
        cmd.input_digest ?? null,
        Boolean(cmd.tainted),
        nowMs,
      ],
    );
  }

  async commitSuspension(cmd: Parameters<AgentStore["commitSuspension"]>[0]): Promise<void> {
    const encodedSnapshot = this.codec.encode(Buffer.from(JSON.stringify(cmd.snapshot), "utf8"));
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyFencing(client, cmd.lease);
      // Upsert, as the SQLite store does: `runAgent` never calls `createRun`, so its run has no
      // row until it first suspends.
      await client.query(
        `INSERT INTO runs_and_suspensions (
           tenant_id, run_id, agent_id, status, suspension_id, suspension_kind, suspension_meta_json,
           suspension_expires_at, snapshot_schema_ver, snapshot_blob, created_at, updated_at
         ) VALUES ($1,$2,$3,'suspended',$4,$5,$6::jsonb,$7,1,$8,$9,$9)
         ON CONFLICT (tenant_id, run_id) DO UPDATE SET
           status = 'suspended',
           suspension_id = EXCLUDED.suspension_id,
           suspension_kind = EXCLUDED.suspension_kind,
           suspension_meta_json = EXCLUDED.suspension_meta_json,
           suspension_expires_at = EXCLUDED.suspension_expires_at,
           snapshot_schema_ver = EXCLUDED.snapshot_schema_ver,
           snapshot_blob = EXCLUDED.snapshot_blob,
           updated_at = EXCLUDED.updated_at`,
        [
          cmd.tenant_id,
          cmd.run_id,
          cmd.agent_id,
          cmd.suspension_id,
          cmd.kind.kind,
          JSON.stringify(cmd.kind),
          cmd.expires_at_ms ?? null,
          encodedSnapshot,
          cmd.now_ms,
        ],
      );
      // A run resumed from this suspension must not fall back to an older checkpoint.
      await client.query("DELETE FROM run_checkpoints WHERE tenant_id = $1 AND run_id = $2", [
        cmd.tenant_id,
        cmd.run_id,
      ]);
      if (cmd.kind.kind === "approval") {
        await client.query(
          `INSERT INTO outbox_messages (
             id, tenant_id, agent_id, run_id, channel, priority, subject, body, status, not_before, created_at
           ) VALUES ($1,$2,$3,$4,$5,'high',$6,$7,'queued',$8,$8)`,
          [
            randomUUID(),
            cmd.tenant_id,
            cmd.agent_id,
            cmd.run_id,
            cmd.approval_channel ?? "approval_ui",
            `Approval required (${cmd.suspension_id})`,
            `Suspension ${cmd.suspension_id} requires approval.`,
            cmd.now_ms,
          ],
        );
      }
      if (cmd.acked_inbox_ids.length > 0) {
        await client.query(
          "UPDATE inbox_events SET status = 'done', processed_at = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])",
          [cmd.now_ms, cmd.tenant_id, cmd.acked_inbox_ids],
        );
      }
      if (cmd.lease) {
        await client.query(
          "UPDATE agent_leases SET lease_expires_at = $1, updated_at = $1 WHERE tenant_id = $2 AND agent_id = $3 AND generation = $4",
          [cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
        );
      }
    });
  }

  async loadSuspension(tenantId: string, suspensionId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT tenant_id, run_id, agent_id, suspension_id, suspension_meta_json, suspension_expires_at, snapshot_blob, tainted
       FROM runs_and_suspensions
       WHERE tenant_id = $1 AND suspension_id = $2 AND status = 'suspended'`,
      [tenantId, suspensionId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const rawBlob = row.snapshot_blob as Buffer;
    const decoded = JSON.parse(this.codec.decode(rawBlob).toString("utf8"));
    return {
      tenant_id: String(row.tenant_id),
      run_id: String(row.run_id),
      agent_id: String(row.agent_id),
      suspension_id: String(row.suspension_id),
      kind: parseJsonCol<SuspensionKind>(row.suspension_meta_json),
      expires_at_ms: row.suspension_expires_at != null ? Number(row.suspension_expires_at) : undefined,
      snapshot: decoded,
      tainted: Boolean(row.tainted),
    };
  }

  async pollExpiredSuspensions(nowMs: number) {
    return this.withTx(async (client) => {
      const due = await client.query<Record<string, unknown>>(
        `SELECT tenant_id, run_id, agent_id, suspension_id
         FROM runs_and_suspensions
         WHERE status = 'suspended' AND suspension_expires_at IS NOT NULL AND suspension_expires_at <= $1
         FOR UPDATE SKIP LOCKED`,
        [nowMs],
      );
      for (const s of due.rows) {
        await client.query(
          `INSERT INTO inbox_events (
             id, tenant_id, agent_id, source, kind, dedupe_key, priority, payload_json, status, available_at, created_at
           ) VALUES ($1,$2,$3,'timer','suspension_resolved',$4,90,$5::jsonb,'pending',$6,$6)
           ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING`,
          [
            randomUUID(),
            s.tenant_id,
            s.agent_id,
            `timeout:${s.suspension_id}`,
            JSON.stringify({ suspension_id: s.suspension_id, run_id: s.run_id, timed_out: true }),
            nowMs,
          ],
        );
      }
      return due.rows;
    });
  }

  async completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyFencing(client, cmd.lease);
      const upd = await client.query<{ group_id: string | null }>(
        `UPDATE runs_and_suspensions
         SET status = $3, output_json = $4::jsonb, updated_at = $5
         WHERE tenant_id = $1 AND run_id = $2
         RETURNING group_id`,
        [cmd.tenant_id, cmd.run_id, cmd.status, JSON.stringify(cmd.output_json), cmd.now_ms],
      );
      await client.query("DELETE FROM run_checkpoints WHERE tenant_id = $1 AND run_id = $2", [
        cmd.tenant_id,
        cmd.run_id,
      ]);
      const groupId = upd.rows[0]?.group_id;
      if (groupId) {
        await client.query(
          `UPDATE run_groups
           SET runs_active = GREATEST(0, runs_active - 1),
               tokens_used = tokens_used + $3,
               cost_used_usd = cost_used_usd + $4,
               updated_at = $5
           WHERE tenant_id = $1 AND group_id = $2`,
          [cmd.tenant_id, groupId, cmd.tokens_used, cmd.cost_used_usd, cmd.now_ms],
        );
      }
      if (cmd.acked_inbox_ids.length > 0) {
        await client.query(
          "UPDATE inbox_events SET status = 'done', processed_at = $1 WHERE tenant_id = $2 AND id = ANY($3::text[])",
          [cmd.now_ms, cmd.tenant_id, cmd.acked_inbox_ids],
        );
      }
      if (cmd.lease) {
        await client.query(
          "UPDATE agent_leases SET lease_expires_at = $1, updated_at = $1 WHERE tenant_id = $2 AND agent_id = $3 AND generation = $4",
          [cmd.now_ms, cmd.lease.tenant_id, cmd.lease.agent_id, cmd.lease.generation],
        );
      }
    });
  }

  async saveRunCheckpoint(cmd: SaveRunCheckpointCmd): Promise<void> {
    const encodedSnapshot = this.codec.encode(Buffer.from(JSON.stringify(cmd.snapshot), "utf8"));
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyFencing(client, cmd.lease);
      await client.query(
        `INSERT INTO run_checkpoints (
           tenant_id, run_id, agent_id, tainted, snapshot_schema_ver, snapshot_blob, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,1,$5,$6,$6)
         ON CONFLICT (tenant_id, run_id) DO UPDATE SET
           tainted = EXCLUDED.tainted,
           snapshot_schema_ver = EXCLUDED.snapshot_schema_ver,
           snapshot_blob = EXCLUDED.snapshot_blob,
           updated_at = EXCLUDED.updated_at`,
        [cmd.tenant_id, cmd.run_id, cmd.agent_id, cmd.tainted, encodedSnapshot, cmd.now_ms],
      );
    });
  }

  async loadRunCheckpoint(tenantId: string, runId: string): Promise<RunCheckpoint | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT agent_id, tainted, snapshot_blob, updated_at
       FROM run_checkpoints
       WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      tenant_id: tenantId,
      run_id: runId,
      agent_id: String(row.agent_id),
      tainted: Boolean(row.tainted),
      snapshot: JSON.parse(this.codec.decode(row.snapshot_blob as Buffer).toString("utf8")),
      saved_at_ms: Number(row.updated_at),
    };
  }

  async beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]) {
    return this.withTx(async (client) => {
      if (cmd.lease) await this.verifyFencing(client, cmd.lease);
      const claimGen = cmd.lease?.generation ?? null;
      const ins = await client.query<{ call_id: string }>(
        `INSERT INTO tool_effect_journal (
           tenant_id, run_id, call_id, tool_name, args_sha256, side_effect,
           status, result_envelope_json, claim_generation, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'intent',NULL,$7,$8,$8)
         ON CONFLICT (tenant_id, run_id, call_id) DO NOTHING
         RETURNING call_id`,
        [
          cmd.tenant_id,
          cmd.run_id,
          cmd.call_id,
          cmd.tool_name,
          cmd.args_sha256,
          cmd.side_effect,
          claimGen,
          cmd.now_ms,
        ],
      );
      if ((ins.rowCount ?? ins.rows.length) > 0) {
        return { status: "proceed" as const };
      }
      const cur = await client.query<Record<string, unknown>>(
        `SELECT status, result_envelope_json, tool_name, created_at
         FROM tool_effect_journal
         WHERE tenant_id = $1 AND run_id = $2 AND call_id = $3
         FOR UPDATE`,
        [cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
      const row = cur.rows[0];
      if (!row) {
        throw new StoreNotFoundError(`tool_effect_journal row '${cmd.run_id}:${cmd.call_id}' not found`);
      }
      const status = String(row.status);
      if (status === "committed") {
        return {
          status: "already_committed" as const,
          result_envelope_json: row.result_envelope_json != null ? parseJsonCol(row.result_envelope_json) : null,
        };
      }
      if (status === "intent") {
        return {
          status: "in_flight_unknown" as const,
          tool_name: String(row.tool_name),
          started_at_ms: Number(row.created_at),
        };
      }
      await client.query(
        `UPDATE tool_effect_journal
         SET status = 'intent', result_envelope_json = NULL, claim_generation = $1, updated_at = $2
         WHERE tenant_id = $3 AND run_id = $4 AND call_id = $5`,
        [claimGen, cmd.now_ms, cmd.tenant_id, cmd.run_id, cmd.call_id],
      );
      return { status: "proceed" as const };
    });
  }

  async finishToolEffect(cmd: Parameters<AgentStore["finishToolEffect"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      if (cmd.lease) await this.verifyFencing(client, cmd.lease);
      const upd = await client.query(
        `UPDATE tool_effect_journal
         SET status = $1, result_envelope_json = $2::jsonb, updated_at = $3
         WHERE tenant_id = $4 AND run_id = $5 AND call_id = $6`,
        [
          cmd.status,
          cmd.result_envelope_json !== undefined ? JSON.stringify(cmd.result_envelope_json) : null,
          cmd.now_ms,
          cmd.tenant_id,
          cmd.run_id,
          cmd.call_id,
        ],
      );
      if ((upd.rowCount ?? 0) === 0) {
        throw new StoreNotFoundError(`tool_effect_journal row '${cmd.run_id}:${cmd.call_id}' not found`);
      }
    });
  }

  async enqueueOutbox(cmd: Parameters<AgentStore["enqueueOutbox"]>[0]) {
    const id = randomUUID();
    return this.withTx(async (client) => {
      if (cmd.dedupe_key) {
        const since = Math.max(0, cmd.now_ms - cmd.policy.dedupe_window_ms);
        const dup = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM outbox_messages
           WHERE tenant_id = $1 AND agent_id = $2 AND dedupe_key = $3
             AND status IN ('queued', 'sending', 'batched', 'sent') AND created_at >= $4`,
          [cmd.tenant_id, cmd.agent_id, cmd.dedupe_key, since],
        );
        if (Number(dup.rows[0]?.cnt ?? 0) > 0) {
          await client.query(
            `INSERT INTO outbox_messages (
               id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
               subject, body, metadata_json, status, suppression_reason, not_before, created_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'suppressed','dedupe_window',$12,$12)`,
            [
              id,
              cmd.tenant_id,
              cmd.agent_id,
              cmd.run_id ?? null,
              cmd.channel,
              cmd.priority,
              cmd.dedupe_key,
              cmd.batch_key ?? null,
              cmd.subject,
              cmd.body,
              cmd.metadata_json ? JSON.stringify(cmd.metadata_json) : null,
              cmd.now_ms,
            ],
          );
          return { message_id: id, status: "suppressed", suppression_reason: "dedupe_window", not_before_ms: cmd.now_ms };
        }
      }

      const status = "queued";
      await client.query(
        `INSERT INTO outbox_messages (
           id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
           subject, body, metadata_json, status, not_before, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$13)`,
        [
          id,
          cmd.tenant_id,
          cmd.agent_id,
          cmd.run_id ?? null,
          cmd.channel,
          cmd.priority,
          cmd.dedupe_key ?? null,
          cmd.batch_key ?? null,
          cmd.subject,
          cmd.body,
          cmd.metadata_json ? JSON.stringify(cmd.metadata_json) : null,
          status,
          cmd.now_ms,
        ],
      );
      return { message_id: id, status, not_before_ms: cmd.now_ms };
    });
  }

  async claimDueOutbox(cmd: ClaimOutboxCmd): Promise<OutboxMessageRecord[]> {
    const claimUntil = cmd.now_ms + (cmd.claim_ttl_ms ?? 60_000);
    // A `sending` row keeps its claim expiry in `not_before`, so an abandoned claim is
    // picked up again; SKIP LOCKED keeps two concurrent claimers off the same rows.
    const res = await this.pool.query<Record<string, unknown>>(
      `UPDATE outbox_messages SET status = 'sending', not_before = $4
       WHERE id IN (
         SELECT id FROM outbox_messages
         WHERE tenant_id = $1 AND agent_id = $2
           AND status IN ('queued', 'sending') AND not_before <= $3
         ORDER BY created_at ASC
         LIMIT $5
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [cmd.tenant_id, cmd.agent_id, cmd.now_ms, claimUntil, cmd.limit],
    );
    return [...res.rows]
      .sort((a, b) => Number(a.created_at) - Number(b.created_at))
      .map(mapOutboxRow);
  }

  async markOutboxDelivered(cmd: Parameters<AgentStore["markOutboxDelivered"]>[0]): Promise<void> {
    await this.withTx(async (client) => {
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE outbox_messages
         SET status = 'sent', sent_at = $3, attempts = attempts + 1
         WHERE tenant_id = $1 AND id = $2
         RETURNING agent_id, channel, subject, run_id`,
        [cmd.tenant_id, cmd.message_id, cmd.now_ms],
      );
      const msg = upd.rows[0];
      if (!msg) throw new StoreNotFoundError(`Outbox message '${cmd.message_id}' not found`);
      await client.query(
        `INSERT INTO memory_documents (
           tenant_id, agent_id, id, slot, name, summary, body_markdown,
           revision, pinned, source_run_id, updated_by, created_at, updated_at
         ) VALUES ($1,$2,$3,'comms_history',$4,$5,$6,1,FALSE,$7,'outbox',$8,$8)
         ON CONFLICT (tenant_id, agent_id, slot, name) DO UPDATE SET
           summary = EXCLUDED.summary,
           body_markdown = EXCLUDED.body_markdown,
           revision = memory_documents.revision + 1,
           updated_at = EXCLUDED.updated_at`,
        [
          cmd.tenant_id,
          msg.agent_id,
          randomUUID(),
          `outbox-${cmd.message_id}`,
          `Sent ${msg.channel}: ${msg.subject}`,
          `Delivered on ${msg.channel}: ${msg.subject}`,
          msg.run_id ?? null,
          cmd.now_ms,
        ],
      );
    });
  }

  async markOutboxFailed(cmd: Parameters<AgentStore["markOutboxFailed"]>[0]): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_messages SET status = 'queued', attempts = attempts + 1, not_before = $3
       WHERE tenant_id = $1 AND id = $2 AND status IN ('queued', 'sending')`,
      [cmd.tenant_id, cmd.message_id, cmd.now_ms + cmd.retry_after_ms],
    );
  }

  async listOutbox(tenantId: string, agentId: string): Promise<OutboxMessageRecord[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM outbox_messages WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at ASC",
      [tenantId, agentId],
    );
    return res.rows.map(mapOutboxRow);
  }

  async upsertMemory(cmd: Record<string, unknown>) {
    const nowMs = Number(cmd.now_ms ?? Date.now());
    const id = String(cmd.id ?? randomUUID());
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO memory_documents (
         tenant_id, agent_id, id, slot, name, summary, body_markdown,
         revision, pinned, source_run_id, updated_by, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,$11,$11)
       ON CONFLICT (tenant_id, agent_id, slot, name) DO UPDATE SET
         summary = EXCLUDED.summary,
         body_markdown = EXCLUDED.body_markdown,
         pinned = EXCLUDED.pinned,
         source_run_id = EXCLUDED.source_run_id,
         updated_by = EXCLUDED.updated_by,
         revision = memory_documents.revision + 1,
         updated_at = EXCLUDED.updated_at,
         deleted_at = NULL
       RETURNING *`,
      [
        String(cmd.tenant_id ?? "default"),
        String(cmd.agent_id),
        id,
        String(cmd.slot),
        String(cmd.name),
        String(cmd.summary ?? ""),
        String(cmd.body_markdown ?? ""),
        Boolean(cmd.pinned),
        cmd.source_run_id ?? null,
        String(cmd.updated_by ?? "system"),
        nowMs,
      ],
    );
    return res.rows[0];
  }

  async getMemory(tenantId: string, agentId: string, recordId: string) {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM memory_documents WHERE tenant_id = $1 AND agent_id = $2 AND (id = $3 OR name = $3) AND deleted_at IS NULL",
      [tenantId, agentId, recordId],
    );
    return res.rows[0] ?? null;
  }

  async listMemoryIndex(tenantId: string, agentId: string): Promise<MemoryIndexEntry[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT id, name, slot, summary FROM memory_documents WHERE tenant_id = $1 AND agent_id = $2 AND deleted_at IS NULL ORDER BY updated_at DESC",
      [tenantId, agentId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.slot),
      summary: String(r.summary),
    }));
  }

  async searchMemory(tenantId: string, agentId: string, query: string, topK: number) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM memory_documents
       WHERE tenant_id = $1 AND agent_id = $2 AND deleted_at IS NULL
         AND (name ILIKE $3 OR summary ILIKE $3 OR body_markdown ILIKE $3)
       ORDER BY updated_at DESC
       LIMIT $4`,
      [tenantId, agentId, `%${query}%`, topK],
    );
    return res.rows;
  }

  async listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot) {
    if (slot) {
      const res = await this.pool.query<Record<string, unknown>>(
        "SELECT * FROM memory_documents WHERE tenant_id = $1 AND agent_id = $2 AND slot = $3 AND deleted_at IS NULL ORDER BY updated_at DESC",
        [tenantId, agentId, slot],
      );
      return res.rows;
    }
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM memory_documents WHERE tenant_id = $1 AND agent_id = $2 AND deleted_at IS NULL ORDER BY updated_at DESC",
      [tenantId, agentId],
    );
    return res.rows;
  }

  async upsertSkill(cmd: Record<string, unknown>) {
    const body = String(cmd.body_markdown ?? "");
    const sha = createHash("sha256").update(body).digest("hex");
    const nowMs = Number(cmd.now_ms ?? Date.now());
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO skill_documents (
         tenant_id, scope_id, name, description, when_to_use,
         allowed_tools_json, lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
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
       RETURNING *`,
      [
        String(cmd.tenant_id ?? "default"),
        String(cmd.scope_id ?? "*"),
        String(cmd.name),
        String(cmd.description ?? ""),
        cmd.when_to_use ?? null,
        JSON.stringify(cmd.allowed_tools ?? []),
        Number(cmd.lease_turns ?? 8),
        body,
        sha,
        cmd.enabled !== false,
        nowMs,
      ],
    );
    return res.rows[0];
  }

  async listSkillCatalog(tenantId: string, agentId: string): Promise<SkillMetadata[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT name, description, when_to_use, allowed_tools_json, lease_turns
       FROM skill_documents
       WHERE tenant_id = $1 AND scope_id IN ('*', $2) AND enabled = TRUE
       ORDER BY name ASC`,
      [tenantId, agentId],
    );
    return res.rows.map((r) => ({
      name: String(r.name),
      description: String(r.description),
      when_to_use: r.when_to_use != null ? String(r.when_to_use) : undefined,
      allowed_tools: parseJsonCol<string[]>(r.allowed_tools_json),
      lease_turns: Number(r.lease_turns),
    }));
  }

  async getSkillBody(tenantId: string, agentId: string, skillName: string) {
    const res = await this.pool.query<{ body_markdown: string }>(
      `SELECT body_markdown FROM skill_documents
       WHERE tenant_id = $1 AND scope_id IN ($2, '*') AND name = $3 AND enabled = TRUE
       ORDER BY CASE WHEN scope_id = $2 THEN 0 ELSE 1 END
       LIMIT 1`,
      [tenantId, agentId, skillName],
    );
    return res.rows[0] ?? null;
  }

  async appendAudit(event: Record<string, unknown>): Promise<number> {
    const res = await this.pool.query<{ seq: number }>(
      `INSERT INTO audit_events (tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       RETURNING seq`,
      [
        String(event.tenant_id ?? "default"),
        String(event.agent_id),
        event.run_id ?? null,
        event.group_id ?? null,
        Number(event.ts_ms ?? Date.now()),
        String(event.category ?? "runtime"),
        String(event.kind ?? "event"),
        JSON.stringify(event.payload_json ?? {}),
      ],
    );
    return Number(res.rows[0]?.seq ?? 0);
  }

  async listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number) {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT seq, tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json
       FROM audit_events
       WHERE tenant_id = $1 AND agent_id = $2 AND seq >= $3
       ORDER BY seq ASC
       LIMIT $4`,
      [tenantId, agentId, sinceSeq, limit],
    );
    return res.rows.map((r) => ({ ...r, payload_json: parseJsonCol(r.payload_json) }));
  }

  async syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): Promise<number> {
    let count = 0;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry.endsWith(".md")) files.push(full);
      }
    };
    const files: string[] = [];
    walk(dirPath);
    for (const file of files) {
      const rel = relative(dirPath, file).replace(/\.md$/, "");
      const body = readFileSync(file, "utf8");
      await this.upsertMemory({
        tenant_id: tenantId,
        agent_id: agentId,
        slot: "instructions",
        name: rel,
        summary: body.split("\n")[0]?.slice(0, 120) ?? rel,
        body_markdown: body,
        pinned: false,
        updated_by: "human",
        now_ms: nowMs,
      });
      count += 1;
    }
    return count;
  }

  async loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): Promise<number> {
    let count = 0;
    for (const entry of readdirSync(dirPath)) {
      const full = join(dirPath, entry);
      if (entry.endsWith(".md") && statSync(full).isFile()) {
        const name = entry.replace(/\.md$/, "");
        const body = readFileSync(full, "utf8");
        await this.upsertSkill({
          tenant_id: tenantId,
          scope_id: scopeId,
          name,
          description: body.split("\n")[0]?.slice(0, 120) ?? name,
          body_markdown: body,
          enabled: true,
          now_ms: nowMs,
        });
        count += 1;
      }
    }
    return count;
  }
}
