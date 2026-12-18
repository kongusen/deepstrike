use std::ops::Deref;
use std::sync::{Arc, Mutex};

mod archive;
mod rpc;

use ds_kernel::{KernelSnapshot, MemoryIndexEntry, SkillMetadata, SuspensionKind};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use crate::schema::{MIGRATION_V1_SQL, SCHEMA_VERSION};
use crate::sqlite_ffi::{SqliteConn, SqliteStmt};
use ds_runtime::codec::{NoopCodec, StorageCodec};
use ds_runtime::cron::next_fire_after;
use ds_runtime::delivery;
use ds_runtime::host_plan::resolve_inbox_trigger_trust;
use ds_runtime::outbox::{OutboxDecision, OutboxDecisionInput, decide_outbox};
use ds_runtime::store::AgentStore;
use ds_runtime::subagent::{AuthorityInput, Capacity, MAX_SAFE_TOKENS, Reclaim, Reservation};
use ds_runtime::types::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, AuditEventRecord, BeginToolEffectCmd,
    BeginToolEffectOutcome, ChildRunAuthority, ChildRunAuthorityCmd, ClaimOutboxCmd,
    ClaimReadyWakeupCmd, ClaimWakeupCmd, CommitSuspensionCmd, CompleteRunCmd, CreateRunCmd,
    CreateRunGroupCmd, DEFAULT_MAX_COALESCED_BYTES, DEFAULT_MAX_COALESCED_EVENTS,
    DEFAULT_MAX_COALESCED_TOKENS, EnqueueOutboxCmd, ExpiredSuspension, FinishToolEffectCmd,
    FiredTimer, GroupSlotOutcome, InboxEventRecord, LeaseToken, ListChildRunsCmd,
    ListToolEffectsCmd, LoadedSuspension, MarkOutboxDeliveredCmd, MarkOutboxFailedCmd,
    MemoryDocument, MemorySlot, MissedPolicy, NackWakeupCmd, OutboxEnqueueResult,
    OutboxMessageRecord, OutboxPriority, PushInboxCmd, PushInboxResult, RenewLeaseCmd,
    RunCheckpoint, RunGroupRecord, RuntimeError, SaveRunCheckpointCmd, SkillDocument, StoredChild,
    TimerKind, TimerLimits, TimerRecord, ToolEffectRecord, ToolEffectStatus, UpsertMemoryCmd,
    UpsertSkillCmd, UpsertTimerCmd, WakeupBatch,
};

/// A normal store owns a connection. A synchronous RPC temporarily lends it
/// to the same command implementation under the outer transaction.
pub struct SqliteAgentStore<C = Box<SqliteConn>> {
    conn: Mutex<C>,
    codec: Arc<dyn StorageCodec>,
    timer_limits: TimerLimits,
}

impl SqliteAgentStore {
    pub fn open(path: impl AsRef<std::path::Path>) -> Result<Self, RuntimeError> {
        let p = path.as_ref();
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let path_str = p
            .to_str()
            .ok_or_else(|| RuntimeError::InvalidInput("non-UTF8 sqlite path".into()))?;
        Self::from_conn(SqliteConn::open(path_str)?)
    }

    pub fn open_in_memory() -> Result<Self, RuntimeError> {
        Self::from_conn(SqliteConn::open(":memory:")?)
    }

    pub fn with_codec(mut self, codec: Arc<dyn StorageCodec>) -> Self {
        self.codec = codec;
        self
    }

    pub fn with_timer_limits(mut self, limits: TimerLimits) -> Self {
        self.timer_limits = limits;
        self
    }

    fn from_conn(conn: SqliteConn) -> Result<Self, RuntimeError> {
        conn.execute_batch(MIGRATION_V1_SQL)?;
        {
            let tx = conn.begin_immediate()?;
            for column in ["trigger_trust", "batch_id"] {
                let mut info = conn
                    .prepare("SELECT 1 FROM pragma_table_info('inbox_events') WHERE name = ?1")?;
                info.bind_text(1, column)?;
                if !info.step_row()? {
                    conn.execute_batch(&format!(
                        "ALTER TABLE inbox_events ADD COLUMN {column} TEXT"
                    ))?;
                }
            }
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_inbox_batch
                 ON inbox_events(tenant_id, agent_id, batch_id) WHERE status = 'pending' AND batch_id IS NOT NULL",
            )?;
            let mut info = conn.prepare(
                "SELECT 1 FROM pragma_table_info('tool_effect_journal') WHERE name = 'claim_id'",
            )?;
            if !info.step_row()? {
                conn.execute_batch("ALTER TABLE tool_effect_journal ADD COLUMN claim_id TEXT")?;
            }
            drop(info);
            let mut info = conn.prepare(
                "SELECT 1 FROM pragma_table_info('tool_effect_journal') WHERE name = 'args_version'",
            )?;
            if !info.step_row()? {
                conn.execute_batch("ALTER TABLE tool_effect_journal ADD COLUMN args_version INTEGER NOT NULL DEFAULT 0")?;
            }
            drop(info);
            let mut info = conn.prepare(
                "SELECT 1 FROM pragma_table_info('run_groups') WHERE name = 'max_unfinished'",
            )?;
            if !info.step_row()? {
                conn.execute_batch(
                    "ALTER TABLE run_groups ADD COLUMN max_unfinished INTEGER CHECK(max_unfinished >= 0)",
                )?;
            }
            drop(info);
            // Older databases may already contain settled and cancelled runs. Never
            // reopen those for accounting. Only a new group cancellation sets the flag.
            for (column, definition) in [
                ("suspension_timed_out", "INTEGER NOT NULL DEFAULT 0"),
                ("cancel_usage_pending", "INTEGER NOT NULL DEFAULT 0"),
                ("parent_lease_json", "TEXT"),
                ("child_owner_id", "TEXT"),
                ("delegation_blob", "BLOB"),
                ("delegation_resume_blob", "BLOB"),
                ("child_history_blob", "BLOB"),
                ("token_grant", "INTEGER CHECK(token_grant > 0)"),
                ("execution_yielded", "INTEGER NOT NULL DEFAULT 0"),
                ("group_admitted", "INTEGER NOT NULL DEFAULT 0"),
            ] {
                let mut info = conn.prepare(
                    "SELECT 1 FROM pragma_table_info('runs_and_suspensions') WHERE name = ?1",
                )?;
                info.bind_text(1, column)?;
                if !info.step_row()? {
                    conn.execute_batch(&format!(
                        "ALTER TABLE runs_and_suspensions ADD COLUMN {column} {definition}"
                    ))?;
                    if column == "group_admitted" {
                        // Old create_run records could carry a group label without
                        // admission. Prefer explicit step/child evidence, retaining
                        // anonymous legacy slots up to the original unfinished count.
                        conn.execute_batch(
                            "WITH ranked AS (
                               SELECT r.tenant_id, r.run_id, g.runs_active,
                                      ROW_NUMBER() OVER (PARTITION BY r.tenant_id, r.group_id
                                        ORDER BY CASE
                                          WHEN r.delegation_blob IS NOT NULL OR r.token_grant IS NOT NULL
                                            OR r.step_memo_key IS NOT NULL OR r.parent_lease_json IS NOT NULL THEN 0
                                          WHEN r.run_id LIKE 'run:inbox:%' THEN 3
                                          WHEN r.parent_run_id IS NOT NULL OR r.spawn_depth > 0 THEN 1
                                          ELSE 2 END, r.created_at, r.run_id) AS pos
                               FROM runs_and_suspensions r JOIN run_groups g
                                 ON r.tenant_id = g.tenant_id AND r.group_id = g.group_id
                               WHERE r.status IN ('running', 'suspended') AND g.runs_active > 0
                             )
                             UPDATE runs_and_suspensions SET group_admitted = 1
                             WHERE (tenant_id, run_id) IN (SELECT tenant_id, run_id FROM ranked WHERE pos <= runs_active)",
                        )?;
                    }
                    if column == "suspension_timed_out" {
                        // Before v2 polling cleared the deadline and recorded only
                        // the deduplicated timeout event. Preserve those decisions.
                        conn.execute_batch(
                            "UPDATE runs_and_suspensions AS r SET suspension_timed_out = 1
                             WHERE r.status = 'suspended' AND r.suspension_expires_at IS NULL
                               AND EXISTS (SELECT 1 FROM inbox_events e
                                 WHERE e.tenant_id = r.tenant_id AND e.agent_id = r.agent_id
                                   AND e.dedupe_key = 'suspension_timeout:' || r.suspension_id)",
                        )?;
                    }
                }
            }
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_delegated_children
                 ON runs_and_suspensions(tenant_id, group_id, parent_run_id, created_at, run_id)
                 WHERE delegation_blob IS NOT NULL",
            )?;
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_active_token_grants
                 ON runs_and_suspensions(tenant_id, group_id, token_grant)
                 WHERE token_grant IS NOT NULL AND status IN ('running', 'suspended')",
            )?;
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_executing_runs
                 ON runs_and_suspensions(tenant_id, group_id)
                 WHERE group_admitted = 1 AND execution_yielded = 0
                   AND (status = 'running' OR (status = 'suspended' AND parent_run_id IS NULL))",
            )?;
            let mut stmt = conn.prepare(
                "INSERT INTO schema_migrations(version, applied_at) VALUES(?1, ?2) ON CONFLICT(version) DO NOTHING",
            )?;
            stmt.bind_i64(1, SCHEMA_VERSION)?;
            stmt.bind_i64(2, 0)?;
            stmt.step_done()?;
            tx.commit()?;
        }
        Ok(Self {
            conn: Mutex::new(Box::new(conn)),
            codec: Arc::new(NoopCodec),
            timer_limits: TimerLimits::default(),
        })
    }
}

impl<C: Deref<Target = SqliteConn> + Send> SqliteAgentStore<C> {
    fn bind_encoded_json(
        &self,
        q: &mut SqliteStmt<'_>,
        index: usize,
        value: Option<&serde_json::Value>,
    ) -> Result<(), RuntimeError> {
        if let Some(value) = value {
            let plain = serde_json::to_vec(value)
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            q.bind_blob(index, &self.codec.encode(&plain)?)
        } else {
            q.bind_null(index)
        }
    }

    fn decode_json<T: serde::de::DeserializeOwned>(
        &self,
        q: &SqliteStmt<'_>,
        column: usize,
    ) -> Result<T, RuntimeError> {
        let blob = q
            .col_opt_blob(column)
            .ok_or_else(|| RuntimeError::Serialization("missing encoded JSON payload".into()))?;
        serde_json::from_slice(&self.codec.decode(&blob)?)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))
    }

    /// The read model never includes a worker's execution credential. Acquire
    /// reuses this projection inside its transaction, after checking ownership.
    fn stored_children(
        &self,
        conn: &SqliteConn,
        tenant: &str,
        group: &str,
        parent: &str,
        run: Option<&str>,
    ) -> Result<Vec<StoredChild>, RuntimeError> {
        let filter = if run.is_some() {
            "AND r.run_id = ?4"
        } else {
            ""
        };
        let mut q = conn.prepare(&format!(
            "SELECT r.run_id, r.agent_id, r.input_digest, r.status, r.tainted OR g.tainted,
                    r.delegation_blob, r.output_json, r.delegation_resume_blob, r.child_history_blob,
                    r.suspension_id, r.suspension_meta_json, r.suspension_expires_at,
                    CASE WHEN r.status = 'suspended' OR r.delegation_resume_blob IS NOT NULL THEN r.snapshot_blob END,
                    r.token_grant, r.execution_yielded
             FROM runs_and_suspensions r JOIN run_groups g
               ON r.tenant_id = g.tenant_id AND r.group_id = g.group_id
             WHERE r.tenant_id = ?1 AND r.group_id = ?2 AND r.parent_run_id = ?3
               AND r.delegation_blob IS NOT NULL {filter}
             ORDER BY r.created_at, r.run_id"
        ))?;
        q.bind_text(1, tenant)?;
        q.bind_text(2, group)?;
        q.bind_text(3, parent)?;
        if let Some(run) = run {
            q.bind_text(4, run)?;
        }
        let mut children = Vec::new();
        while q.step_row()? {
            let status = q.col_text(3);
            let tainted = q.col_i64(4) != 0;
            let mut output_json: Option<serde_json::Value> = q
                .col_opt_text(6)
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            if !q.col_is_null(8) {
                let output = output_json
                    .as_mut()
                    .and_then(|v| v.as_object_mut())
                    .ok_or_else(|| RuntimeError::Serialization("missing child result".into()))?;
                output.insert("history".into(), self.decode_json(&q, 8)?);
            }
            let resume = (status == "running" && !q.col_is_null(7))
                .then(|| self.decode_json(&q, 7))
                .transpose()?;
            let suspension = if status == "suspended" || resume.is_some() {
                Some(LoadedSuspension {
                    tenant_id: tenant.into(),
                    run_id: q.col_text(0),
                    agent_id: q.col_text(1),
                    suspension_id: q.col_text(9),
                    kind: serde_json::from_str(&q.col_text(10))
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?,
                    expires_at_ms: q.col_opt_i64(11).map(|n| n as u64),
                    snapshot: self.decode_json(&q, 12)?,
                    tainted,
                })
            } else {
                None
            };
            children.push(StoredChild {
                execution_yielded: q.col_i64(14) != 0,
                run_id: q.col_text(0),
                agent_id: q.col_text(1),
                input_digest: q.col_text(2),
                token_grant: q.col_opt_i64(13).map(|n| n as u64),
                status,
                tainted,
                request: self.decode_json(&q, 5)?,
                output_json,
                suspension,
                resume,
            });
        }
        Ok(children)
    }

    fn cancel_timer_inner(
        &self,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
        model: bool,
    ) -> Result<bool, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if model
            && !timer_owner_tx(&conn, tenant_id, agent_id, name)?
                .is_some_and(|t| t.model_can_edit())
        {
            tx.commit()?;
            return Ok(false);
        }
        let mut upd = conn.prepare(
            "UPDATE timers SET enabled = 0, updated_at = ?1
             WHERE tenant_id = ?2 AND agent_id = ?3 AND name = ?4 AND enabled = 1",
        )?;
        upd.bind_i64(1, now_ms as i64)?;
        upd.bind_text(2, tenant_id)?;
        upd.bind_text(3, agent_id)?;
        upd.bind_text(4, name)?;
        upd.step_done()?;
        let changed = conn.changes() > 0;
        tx.commit()?;
        Ok(changed)
    }

    fn poll_due_timers_inner(
        &self,
        tenant_id: Option<&str>,
        now_ms: u64,
    ) -> Result<Vec<FiredTimer>, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        let mut due = Vec::new();
        {
            let mut sel = if let Some(tid) = tenant_id {
                let mut s = conn.prepare(
                    "SELECT id, tenant_id, agent_id, kind, name, cron_expr, timezone, next_fire_at,
                            payload_json, missed_policy, enabled, created_by, created_at, updated_at
                     FROM timers WHERE enabled = 1 AND next_fire_at <= ?1 AND tenant_id = ?2
                     ORDER BY next_fire_at ASC, created_at ASC, name ASC",
                )?;
                s.bind_i64(1, now_ms as i64)?;
                s.bind_text(2, tid)?;
                s
            } else {
                let mut s = conn.prepare(
                    "SELECT id, tenant_id, agent_id, kind, name, cron_expr, timezone, next_fire_at,
                            payload_json, missed_policy, enabled, created_by, created_at, updated_at
                     FROM timers WHERE enabled = 1 AND next_fire_at <= ?1
                     ORDER BY next_fire_at ASC, created_at ASC, name ASC",
                )?;
                s.bind_i64(1, now_ms as i64)?;
                s
            };
            while sel.step_row()? {
                due.push(read_timer_row(&sel)?);
            }
        }

        let mut fired = Vec::with_capacity(due.len());
        for t in due {
            let dedupe_key = format!("timer:{}:{}", t.id, t.next_fire_at_ms);
            let evt_id = uuid::Uuid::new_v4().to_string();
            let envelope = serde_json::json!({
                "timer_id": t.id,
                "timer_name": t.name,
                "timer_kind": t.kind.as_str(),
                "scheduled_fire_at_ms": t.next_fire_at_ms,
                "fired_at_ms": now_ms,
                "payload": t.payload_json,
            });
            let env_str = serde_json::to_string(&envelope)
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

            let mut inserted_id = None;
            {
                let mut ins = conn.prepare(
                    "INSERT INTO inbox_events(
                        id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key, coalesce_key,
                        priority, payload_json, status, max_attempts, available_at, created_at
                     ) VALUES(?1, ?2, ?3, 'timer', 'timer_fired', 'trusted', ?4, ?5, 60, ?6, 'pending', 5, ?7, ?7)
                     ON CONFLICT(tenant_id, agent_id, dedupe_key) DO NOTHING",
                )?;
                ins.bind_text(1, &evt_id)?;
                ins.bind_text(2, &t.tenant_id)?;
                ins.bind_text(3, &t.agent_id)?;
                ins.bind_text(4, &dedupe_key)?;
                let coalesce = format!("timer:{}", t.name);
                ins.bind_text(5, &coalesce)?;
                ins.bind_text(6, &env_str)?;
                ins.bind_i64(7, now_ms as i64)?;
                ins.step_done()?;
                if conn.changes() > 0 {
                    inserted_id = Some(evt_id);
                }
            }

            let next_ts = match t.kind {
                TimerKind::Followup => {
                    let mut upd = conn
                        .prepare("UPDATE timers SET enabled = 0, updated_at = ?1 WHERE id = ?2")?;
                    upd.bind_i64(1, now_ms as i64)?;
                    upd.bind_text(2, &t.id)?;
                    upd.step_done()?;
                    None
                }
                TimerKind::Cron => {
                    let expr = t.cron_expr.as_deref().ok_or_else(|| {
                        RuntimeError::InvalidInput("cron timer missing cron_expr".into())
                    })?;
                    let anchor = match t.missed_policy {
                        MissedPolicy::Coalesce | MissedPolicy::Skip => now_ms,
                    };
                    let next = next_fire_after(expr, &t.timezone, anchor)?;
                    let mut upd = conn.prepare(
                        "UPDATE timers SET next_fire_at = ?1, updated_at = ?2 WHERE id = ?3",
                    )?;
                    upd.bind_i64(1, next as i64)?;
                    upd.bind_i64(2, now_ms as i64)?;
                    upd.bind_text(3, &t.id)?;
                    upd.step_done()?;
                    Some(next)
                }
            };

            fired.push(FiredTimer {
                timer_id: t.id,
                agent_id: t.agent_id,
                name: t.name,
                kind: t.kind,
                inbox_event_id: inserted_id,
                next_fire_at_ms: next_ts,
            });
        }

        tx.commit()?;
        Ok(fired)
    }

    fn poll_expired_suspensions_inner(
        &self,
        tenant_id: Option<&str>,
        now_ms: u64,
    ) -> Result<Vec<ExpiredSuspension>, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        let mut rows = Vec::new();
        {
            let mut q = if let Some(tid) = tenant_id {
                let mut s = conn.prepare(
                    "SELECT tenant_id, run_id, agent_id, suspension_id
                     FROM runs_and_suspensions
                     WHERE status = 'suspended' AND suspension_expires_at IS NOT NULL
                       AND suspension_expires_at <= ?1 AND tenant_id = ?2
                     ORDER BY suspension_expires_at ASC, created_at ASC, run_id ASC",
                )?;
                s.bind_i64(1, now_ms as i64)?;
                s.bind_text(2, tid)?;
                s
            } else {
                let mut s = conn.prepare(
                    "SELECT tenant_id, run_id, agent_id, suspension_id
                     FROM runs_and_suspensions
                     WHERE status = 'suspended' AND suspension_expires_at IS NOT NULL
                       AND suspension_expires_at <= ?1
                     ORDER BY suspension_expires_at ASC, created_at ASC, run_id ASC",
                )?;
                s.bind_i64(1, now_ms as i64)?;
                s
            };
            while q.step_row()? {
                rows.push((q.col_text(0), q.col_text(1), q.col_text(2), q.col_text(3)));
            }
        }

        let mut out = Vec::new();
        for (tenant_id, run_id, agent_id, suspension_id) in rows {
            let evt_id = uuid::Uuid::new_v4().to_string();
            let dedupe_key = format!("suspension_timeout:{suspension_id}");
            let payload_str = serde_json::json!({
                "suspension_id": suspension_id,
                "run_id": run_id,
                "timed_out": true,
                "expired_at_ms": now_ms,
            })
            .to_string();

            let mut ins = conn.prepare(
                "INSERT INTO inbox_events(
                    id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key,
                    priority, payload_json, status, max_attempts, available_at, created_at
                 ) VALUES(?1, ?2, ?3, 'timer', 'suspension_resolved', 'trusted', ?4, 80, ?5, 'pending', 5, ?6, ?6)
                 ON CONFLICT(tenant_id, agent_id, dedupe_key) DO NOTHING",
            )?;
            ins.bind_text(1, &evt_id)?;
            ins.bind_text(2, &tenant_id)?;
            ins.bind_text(3, &agent_id)?;
            ins.bind_text(4, &dedupe_key)?;
            ins.bind_text(5, &payload_str)?;
            ins.bind_i64(6, now_ms as i64)?;
            ins.step_done()?;

            let mut upd = conn.prepare(
                "UPDATE runs_and_suspensions SET suspension_expires_at = NULL, suspension_timed_out = 1, updated_at = ?1
                 WHERE tenant_id = ?2 AND suspension_id = ?3",
            )?;
            upd.bind_i64(1, now_ms as i64)?;
            upd.bind_text(2, &tenant_id)?;
            upd.bind_text(3, &suspension_id)?;
            upd.step_done()?;

            if conn.changes() > 0 {
                out.push(ExpiredSuspension {
                    tenant_id,
                    run_id,
                    agent_id,
                    suspension_id,
                    inbox_event_id: evt_id,
                });
            }
        }

        tx.commit()?;
        Ok(out)
    }

    fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, C>, RuntimeError> {
        self.conn
            .lock()
            .map_err(|_| RuntimeError::Sqlite("sqlite connection mutex poisoned".into()))
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn verify_lease_tx(conn: &SqliteConn, lease: &LeaseToken, now_ms: u64) -> Result<(), RuntimeError> {
    let mut stmt = conn.prepare(
        "SELECT worker_id, generation, lease_expires_at FROM agent_leases WHERE tenant_id = ?1 AND agent_id = ?2",
    )?;
    stmt.bind_text(1, &lease.tenant_id)?;
    stmt.bind_text(2, &lease.agent_id)?;
    if !stmt.step_row()? {
        return Err(RuntimeError::FencingRejected(
            "no active lease found for agent".into(),
        ));
    }
    let worker_id = stmt.col_text(0);
    let generation = stmt.col_i64(1) as u64;
    let expires_at = stmt.col_i64(2) as u64;
    if expires_at == 0 {
        return Err(RuntimeError::FencingRejected(
            "no active lease found for agent".into(),
        ));
    }
    if worker_id != lease.worker_id || generation != lease.generation {
        return Err(RuntimeError::FencingRejected(format!(
            "expected worker='{}' gen={}, found worker='{}' gen={}",
            lease.worker_id, lease.generation, worker_id, generation
        )));
    }
    if expires_at <= now_ms {
        return Err(RuntimeError::FencingRejected(format!(
            "lease expired at {expires_at} <= {now_ms}"
        )));
    }
    Ok(())
}

/// Marks a held lease released (`lease_expires_at = 0`) while preserving `generation` so the
/// next claim always advances `generation + 1` and never reuses a fencing token.
fn release_lease_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    agent_id: &str,
    generation: u64,
    now_ms: u64,
) -> Result<(), RuntimeError> {
    let mut upd = conn.prepare(
        "UPDATE agent_leases SET lease_expires_at = 0, updated_at = ?1
         WHERE tenant_id = ?2 AND agent_id = ?3 AND generation = ?4",
    )?;
    upd.bind_i64(1, now_ms as i64)?;
    upd.bind_text(2, tenant_id)?;
    upd.bind_text(3, agent_id)?;
    upd.bind_i64(4, generation as i64)?;
    upd.step_done()
}

// Called inside the transaction that verified this lease. A dispatch lane can
// differ from the suspended run's agent, so the lease identifies the inbox.
fn ack_inbox_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    lease: Option<&LeaseToken>,
    ids: &[String],
    now_ms: u64,
) -> Result<(), RuntimeError> {
    let Some(lease) = lease else {
        return if ids.is_empty() {
            Ok(())
        } else {
            Err(RuntimeError::FencingRejected(
                "inbox ack requires a lease".into(),
            ))
        };
    };
    if lease.tenant_id != tenant_id {
        return Err(RuntimeError::FencingRejected(
            "inbox lease tenant mismatch".into(),
        ));
    }
    for id in ids {
        // Replaying an ACK under the same live lease keeps the first timestamp.
        let mut upd = conn.prepare(
            "UPDATE inbox_events SET status = 'done', processed_at = COALESCE(processed_at, ?1)
             WHERE id = ?2 AND tenant_id = ?3 AND agent_id = ?4 AND claim_generation = ?5
               AND status IN ('claimed', 'done')",
        )?;
        upd.bind_i64(1, now_ms as i64)?;
        upd.bind_text(2, id)?;
        upd.bind_text(3, tenant_id)?;
        upd.bind_text(4, &lease.agent_id)?;
        upd.bind_i64(5, lease.generation as i64)?;
        upd.step_done()?;
        if conn.changes() != 1 {
            return Err(RuntimeError::FencingRejected("inbox claim mismatch".into()));
        }
    }
    Ok(())
}

fn read_inbox_row(stmt: &SqliteStmt<'_>) -> Result<InboxEventRecord, RuntimeError> {
    let payload_str = stmt.col_text(7);
    let payload_json: serde_json::Value = serde_json::from_str(&payload_str)
        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
    Ok(InboxEventRecord {
        id: stmt.col_text(0),
        tenant_id: stmt.col_text(1),
        agent_id: stmt.col_text(2),
        source: stmt.col_text(3),
        kind: stmt.col_text(4),
        dedupe_key: stmt.col_opt_text(5),
        coalesce_key: stmt.col_opt_text(6),
        payload_json,
        priority: stmt.col_i64(8) as i32,
        status: stmt.col_text(9),
        attempts: stmt.col_i64(10) as u32,
        max_attempts: stmt.col_i64(11) as u32,
        available_at_ms: stmt.col_i64(12) as u64,
        created_at_ms: stmt.col_i64(13) as u64,
        trigger_trust: stmt.col_opt_text(14),
    })
}

fn insert_inbox_event_tx(
    conn: &SqliteConn,
    cmd: &PushInboxCmd,
) -> Result<PushInboxResult, RuntimeError> {
    let resolved_trust = resolve_inbox_trigger_trust(&cmd.source, cmd.trigger_trust.as_deref())?;
    let event_id = uuid::Uuid::new_v4().to_string();
    let payload_str = serde_json::to_string(&cmd.payload_json)
        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

    let mut ins = conn.prepare(
        "INSERT INTO inbox_events(
            id, tenant_id, agent_id, source, kind, trigger_trust, dedupe_key, coalesce_key,
            priority, payload_json, status, max_attempts, available_at, created_at
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11, ?12, ?13)
         ON CONFLICT(tenant_id, agent_id, dedupe_key) DO NOTHING",
    )?;
    ins.bind_text(1, &event_id)?;
    ins.bind_text(2, &cmd.tenant_id)?;
    ins.bind_text(3, &cmd.agent_id)?;
    ins.bind_text(4, &cmd.source)?;
    ins.bind_text(5, &cmd.kind)?;
    ins.bind_text(6, resolved_trust)?;
    ins.bind_opt_text(7, cmd.dedupe_key.as_deref())?;
    ins.bind_opt_text(8, cmd.coalesce_key.as_deref())?;
    ins.bind_i64(9, cmd.priority as i64)?;
    ins.bind_text(10, &payload_str)?;
    ins.bind_i64(11, cmd.max_attempts as i64)?;
    ins.bind_i64(12, cmd.available_at_ms as i64)?;
    ins.bind_i64(13, cmd.now_ms as i64)?;
    ins.step_done()?;

    if conn.changes() == 0 {
        if let Some(ref dk) = cmd.dedupe_key {
            let mut q = conn.prepare(
                "SELECT id FROM inbox_events WHERE tenant_id = ?1 AND agent_id = ?2 AND dedupe_key = ?3",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_text(3, dk)?;
            if q.step_row()? {
                let existing_id = q.col_text(0);
                return Ok(PushInboxResult {
                    event_id: existing_id,
                    deduplicated: true,
                });
            }
        }
    }

    Ok(PushInboxResult {
        event_id,
        deduplicated: false,
    })
}

// Compute execution slots and token grants from the same snapshot as the
// group. A parked child releases execution. A workflow step with no parent
// resumes outside child_run_authority and must retain its permit.
fn read_run_group(
    conn: &SqliteConn,
    tenant_id: &str,
    group_id: &str,
) -> Result<Option<RunGroupRecord>, RuntimeError> {
    let mut q = conn.prepare(
        "SELECT tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
                max_spawn_depth, max_total_tokens, max_total_cost_usd, runs_started,
                runs_active, tokens_used, cost_used_usd, tainted, cancel_reason,
                (SELECT COALESCE(SUM(token_grant), 0) FROM runs_and_suspensions
                 WHERE tenant_id = ?1 AND group_id = ?2 AND token_grant IS NOT NULL
                   AND status IN ('running', 'suspended')),
                max_unfinished,
                (SELECT COUNT(*) FROM runs_and_suspensions
                 WHERE tenant_id = ?1 AND group_id = ?2 AND group_admitted = 1 AND execution_yielded = 0
                   AND (status = 'running' OR (status = 'suspended' AND parent_run_id IS NULL)))
         FROM run_groups WHERE tenant_id = ?1 AND group_id = ?2",
    )?;
    q.bind_text(1, tenant_id)?;
    q.bind_text(2, group_id)?;
    if !q.step_row()? {
        return Ok(None);
    }
    Ok(Some(RunGroupRecord {
        tenant_id: q.col_text(0),
        group_id: q.col_text(1),
        root_agent_id: q.col_text(2),
        status: q.col_text(3),
        max_total_runs: q.col_opt_i64(4).map(|v| v as u32),
        max_concurrent: q.col_i64(5) as u32,
        max_spawn_depth: q.col_i64(6) as u32,
        max_total_tokens: q.col_opt_i64(7).map(|v| v as u64),
        max_total_cost_usd: if q.col_is_null(8) {
            None
        } else {
            Some(q.col_f64(8))
        },
        runs_started: q.col_i64(9) as u32,
        runs_active: q.col_i64(10) as u32,
        tokens_used: q.col_i64(11) as u64,
        cost_used_usd: q.col_f64(12),
        tainted: q.col_i64(13) != 0,
        cancel_reason: q.col_opt_text(14),
        tokens_reserved: q.col_i64(15) as u64,
        max_unfinished: q.col_opt_i64(16).map(|v| v as u32),
        runs_executing: q.col_i64(17) as u32,
    }))
}

fn timer_owner_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    agent_id: &str,
    name: &str,
) -> Result<Option<delivery::TimerOwner>, RuntimeError> {
    let mut q = conn.prepare(
        "SELECT kind, created_by FROM timers
         WHERE tenant_id = ?1 AND agent_id = ?2 AND name = ?3",
    )?;
    q.bind_text(1, tenant_id)?;
    q.bind_text(2, agent_id)?;
    q.bind_text(3, name)?;
    if !q.step_row()? {
        return Ok(None);
    }
    Ok(Some(delivery::TimerOwner {
        kind: TimerKind::from_str(&q.col_text(0))?,
        created_by: q.col_text(1),
    }))
}

fn read_timer_row(stmt: &SqliteStmt<'_>) -> Result<TimerRecord, RuntimeError> {
    let payload_str = stmt.col_text(8);
    let payload_json: serde_json::Value = serde_json::from_str(&payload_str)
        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
    Ok(TimerRecord {
        id: stmt.col_text(0),
        tenant_id: stmt.col_text(1),
        agent_id: stmt.col_text(2),
        kind: TimerKind::from_str(&stmt.col_text(3))?,
        name: stmt.col_text(4),
        cron_expr: stmt.col_opt_text(5),
        timezone: stmt.col_text(6),
        next_fire_at_ms: stmt.col_i64(7) as u64,
        payload_json,
        missed_policy: MissedPolicy::from_str(&stmt.col_text(9))?,
        enabled: stmt.col_i64(10) != 0,
        created_by: stmt.col_text(11),
        created_at_ms: stmt.col_i64(12) as u64,
        updated_at_ms: stmt.col_i64(13) as u64,
    })
}

struct SentSummary {
    agent_id: String,
    channel: String,
    subject: String,
    dedupe_key: Option<String>,
    run_id: Option<String>,
}

fn check_receipt_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    message_id: &str,
    claim: Option<&delivery::Claim>,
    failed: bool,
    now_ms: u64,
) -> Result<Option<SentSummary>, RuntimeError> {
    let mut q = conn.prepare(
        "SELECT agent_id, channel, subject, dedupe_key, run_id, status, attempts, not_before
         FROM outbox_messages WHERE tenant_id = ?1 AND id = ?2",
    )?;
    q.bind_text(1, tenant_id)?;
    q.bind_text(2, message_id)?;
    if !q.step_row()? {
        if failed && claim.is_none() {
            return Ok(None);
        }
        return Err(RuntimeError::NotFound(format!(
            "outbox message '{message_id}' not found"
        )));
    }
    let message = delivery::Message {
        claim: delivery::Claim {
            id: message_id.into(),
            tenant_id: tenant_id.into(),
            agent_id: q.col_text(0),
            attempts: q.col_i64(6) as u32,
            not_before_ms: q.col_i64(7) as u64,
        },
        status: q.col_text(5),
    };
    if !message.settle(claim, failed, now_ms)? {
        return Ok(None);
    }
    Ok(Some(SentSummary {
        agent_id: message.claim.agent_id,
        channel: q.col_text(1),
        subject: q.col_text(2),
        dedupe_key: q.col_opt_text(3),
        run_id: q.col_opt_text(4),
    }))
}

fn read_tool_effect_row(sel: &SqliteStmt<'_>) -> Result<ToolEffectRecord, RuntimeError> {
    let result_envelope_json = match sel.col_opt_text(7) {
        Some(raw) => Some(
            serde_json::from_str(&raw).map_err(|e| RuntimeError::Serialization(e.to_string()))?,
        ),
        None => None,
    };
    Ok(ToolEffectRecord {
        business_key_hash: sel.col_opt_text(10),
        tenant_id: sel.col_text(0),
        run_id: sel.col_text(1),
        call_id: sel.col_text(2),
        tool_name: sel.col_text(3),
        args_sha256: sel.col_text(4),
        side_effect: sel.col_text(5),
        status: ToolEffectStatus::from_str(&sel.col_text(6))?,
        result_envelope_json,
        created_at_ms: sel.col_i64(8) as u64,
        updated_at_ms: sel.col_i64(9) as u64,
    })
}

fn read_outbox_row(stmt: &SqliteStmt<'_>) -> Result<OutboxMessageRecord, RuntimeError> {
    let meta = match stmt.col_opt_text(9) {
        Some(s) => {
            Some(serde_json::from_str(&s).map_err(|e| RuntimeError::Serialization(e.to_string()))?)
        }
        None => None,
    };
    Ok(OutboxMessageRecord {
        id: stmt.col_text(0),
        tenant_id: stmt.col_text(1),
        agent_id: stmt.col_text(2),
        run_id: stmt.col_opt_text(3),
        channel: stmt.col_text(4),
        priority: OutboxPriority::from_str(&stmt.col_text(5))?,
        dedupe_key: stmt.col_opt_text(6),
        batch_key: stmt.col_opt_text(7),
        subject: stmt.col_text(8),
        metadata_json: meta,
        body: stmt.col_text(10),
        status: stmt.col_text(11),
        suppression_reason: stmt.col_opt_text(12),
        not_before_ms: stmt.col_i64(13) as u64,
        attempts: stmt.col_i64(14) as u32,
        created_at_ms: stmt.col_i64(15) as u64,
        sent_at_ms: stmt.col_opt_i64(16).map(|v| v as u64),
    })
}

fn read_memory_row(stmt: &SqliteStmt<'_>) -> Result<MemoryDocument, RuntimeError> {
    Ok(MemoryDocument {
        tenant_id: stmt.col_text(0),
        agent_id: stmt.col_text(1),
        id: stmt.col_text(2),
        slot: MemorySlot::from_str(&stmt.col_text(3))?,
        name: stmt.col_text(4),
        summary: stmt.col_text(5),
        body_markdown: stmt.col_text(6),
        revision: stmt.col_i64(7) as u64,
        pinned: stmt.col_i64(8) != 0,
        source_run_id: stmt.col_opt_text(9),
        updated_by: stmt.col_text(10),
        created_at_ms: stmt.col_i64(11) as u64,
        updated_at_ms: stmt.col_i64(12) as u64,
    })
}

fn read_skill_row(stmt: &SqliteStmt<'_>) -> Result<SkillDocument, RuntimeError> {
    let tools_str = stmt.col_text(5);
    let allowed_tools: Vec<String> =
        serde_json::from_str(&tools_str).map_err(|e| RuntimeError::Serialization(e.to_string()))?;
    Ok(SkillDocument {
        tenant_id: stmt.col_text(0),
        scope_id: stmt.col_text(1),
        name: stmt.col_text(2),
        description: stmt.col_text(3),
        when_to_use: stmt.col_opt_text(4),
        allowed_tools,
        lease_turns: stmt.col_i64(6) as u32,
        body_markdown: stmt.col_text(7),
        content_sha256: stmt.col_text(8),
        revision: stmt.col_i64(9) as u64,
        enabled: stmt.col_i64(10) != 0,
        updated_at_ms: stmt.col_i64(11) as u64,
    })
}

fn suspension_kind_label(kind: &SuspensionKind) -> &'static str {
    match kind {
        SuspensionKind::Approval { .. } => "approval",
        SuspensionKind::ExternalTool { .. } => "external_tool",
        SuspensionKind::ChildRuns { .. } => "child_runs",
    }
}

fn day_key_utc(ts_ms: u64) -> String {
    let dt = OffsetDateTime::from_unix_timestamp_nanos((ts_ms as i128) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    format!("{:04}-{:02}-{:02}", dt.year(), dt.month() as u8, dt.day())
}

fn delete_run_checkpoint_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    run_id: &str,
) -> Result<(), RuntimeError> {
    let mut del =
        conn.prepare("DELETE FROM run_checkpoints WHERE tenant_id = ?1 AND run_id = ?2")?;
    del.bind_text(1, tenant_id)?;
    del.bind_text(2, run_id)?;
    del.step_done()
}

/// Rebinding the parent's lease alone would also revive the old child driver.
/// Compare the caller's owner under the same transaction as the protected write.
fn verify_child_owner(stored: Option<String>, owner: Option<&str>) -> Result<(), RuntimeError> {
    if stored.as_deref() != owner {
        return Err(RuntimeError::FencingRejected("stale_child_owner".into()));
    }
    Ok(())
}

/// A parent's lease fences child work. The child never owns its wakeup.
fn verify_parent_lease_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    parent_lease_json: Option<String>,
    now_ms: u64,
    ack_or_release: bool,
) -> Result<(), RuntimeError> {
    if let Some(raw) = parent_lease_json {
        let lease: LeaseToken =
            serde_json::from_str(&raw).map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        if lease.tenant_id != tenant_id {
            return Err(RuntimeError::InvalidInput(
                "parent_lease tenant_id mismatch".into(),
            ));
        }
        if ack_or_release {
            return Err(RuntimeError::InvalidInput(
                "child cannot ack or release a parent wakeup".into(),
            ));
        }
        verify_lease_tx(conn, &lease, now_ms)?;
    }
    Ok(())
}

/// Peer messages can carry a group label without holding a run-group slot.
/// Only an admitted child must claim an approval before advancing.
fn verify_run_write_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    run_id: &str,
    suspension_id: Option<&str>,
    now_ms: u64,
    ack_or_release: bool,
    owner_id: Option<&str>,
) -> Result<(), RuntimeError> {
    let mut q = conn.prepare(
        "SELECT status, suspension_id, parent_run_id IS NOT NULL AND group_admitted = 1,
                parent_lease_json, child_owner_id
         FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
    )?;
    q.bind_text(1, tenant_id)?;
    q.bind_text(2, run_id)?;
    if q.step_row()? {
        verify_child_owner(q.col_opt_text(4), owner_id)?;
        verify_parent_lease_tx(conn, tenant_id, q.col_opt_text(3), now_ms, ack_or_release)?;
        let status = q.col_text(0);
        if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
            return Err(RuntimeError::RevisionConflict(format!(
                "run '{run_id}' is already in terminal state '{status}'"
            )));
        }
        if q.col_i64(2) != 0 {
            if let Some(id) = suspension_id.filter(|id| q.col_opt_text(1).as_deref() == Some(id)) {
                return Err(RuntimeError::RevisionConflict(format!(
                    "child suspension '{id}' already recorded"
                )));
            }
            if status == "suspended" {
                return Err(RuntimeError::RevisionConflict(format!(
                    "child run '{run_id}' is suspended"
                )));
            }
        }
    } else {
        verify_child_owner(None, owner_id)?;
    }
    Ok(())
}

/// Only a new dispatch needs authority. Previously recorded results remain readable
/// for reconciliation, even when the child is now terminal.
fn verify_child_dispatch_tx(
    conn: &SqliteConn,
    cmd: &BeginToolEffectCmd,
) -> Result<(), RuntimeError> {
    check_dispatch_tx(
        conn,
        &cmd.tenant_id,
        &cmd.run_id,
        cmd.owner_id.as_deref(),
        cmd.now_ms,
        None,
    )
}

fn check_dispatch_tx(
    conn: &SqliteConn,
    tenant_id: &str,
    run_id: &str,
    owner_id: Option<&str>,
    now_ms: u64,
    memory_agent: Option<&str>,
) -> Result<(), RuntimeError> {
    let mut q = conn.prepare(
        "SELECT r.status, g.status, r.parent_lease_json, r.child_owner_id, r.execution_yielded,
                r.group_admitted, r.agent_id, r.tainted OR g.tainted, r.parent_run_id IS NULL
         FROM runs_and_suspensions r JOIN run_groups g
           ON r.tenant_id = g.tenant_id AND r.group_id = g.group_id
         WHERE r.tenant_id = ?1 AND r.run_id = ?2 AND r.group_id IS NOT NULL
           AND (r.parent_run_id IS NOT NULL OR (r.group_admitted = 1 AND r.step_memo_key IS NOT NULL))",
    )?;
    q.bind_text(1, tenant_id)?;
    q.bind_text(2, run_id)?;
    if q.step_row()? {
        verify_child_owner(q.col_opt_text(3), owner_id)?;
        verify_parent_lease_tx(conn, tenant_id, q.col_opt_text(2), now_ms, false)?;
        if let Some(agent) = memory_agent {
            if q.col_text(6) != agent {
                return Err(RuntimeError::FencingRejected(
                    "child memory agent mismatch".into(),
                ));
            }
            if q.col_i64(7) != 0 {
                return Err(RuntimeError::ReadOnlySlot(
                    "tainted child cannot write memory".into(),
                ));
            }
        }
        // An approved workflow step retains its slot and suspension until
        // the next commit. Its group can still revoke further dispatch.
        let workflow_resume = q.col_i64(8) != 0 && q.col_text(0) == "suspended";
        if (q.col_text(0) != "running" && !workflow_resume)
            || q.col_text(1) != "active"
            || q.col_i64(4) != 0
            || q.col_i64(5) == 0
        {
            return Err(RuntimeError::RevisionConflict(format!(
                "child run '{run_id}' is not authorized to dispatch"
            )));
        }
    } else {
        verify_child_owner(None, owner_id)?;
    }
    Ok(())
}

fn insert_audit_tx(conn: &SqliteConn, ev: &AuditEventInput) -> Result<i64, RuntimeError> {
    let payload_str = serde_json::to_string(&ev.payload_json)
        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
    let mut stmt = conn.prepare(
        "INSERT INTO audit_events(tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING seq",
    )?;
    stmt.bind_text(1, &ev.tenant_id)?;
    stmt.bind_text(2, &ev.agent_id)?;
    stmt.bind_opt_text(3, ev.run_id.as_deref())?;
    stmt.bind_opt_text(4, ev.group_id.as_deref())?;
    stmt.bind_i64(5, ev.ts_ms as i64)?;
    stmt.bind_text(6, &ev.category)?;
    stmt.bind_text(7, &ev.kind)?;
    stmt.bind_text(8, &payload_str)?;
    stmt.step_row()?;
    Ok(stmt.col_i64(0))
}

/// Called under BEGIN IMMEDIATE. A new binding and the first intent either
/// both commit or both roll back. Never insert a duplicate effect for an alias.
fn bind_business_call(
    conn: &SqliteConn,
    cmd: &BeginToolEffectCmd,
    business_key_hash: Option<String>,
) -> Result<Option<BeginToolEffectOutcome>, RuntimeError> {
    let bound_hash = {
        let mut q = conn.prepare(
            "SELECT business_key_hash FROM tool_business_calls
             WHERE tenant_id = ?1 AND run_id = ?2 AND call_id = ?3",
        )?;
        q.bind_text(1, &cmd.tenant_id)?;
        q.bind_text(2, &cmd.run_id)?;
        q.bind_text(3, &cmd.call_id)?;
        q.step_row()?.then(|| q.col_text(0))
    };
    let Some(hash) = business_key_hash else {
        if bound_hash.is_some() {
            return Err(RuntimeError::InvalidInput("business_key_conflict".into()));
        }
        return Ok(None);
    };
    let has_call = {
        let mut q = conn.prepare(
            "SELECT 1 FROM tool_effect_journal
             WHERE tenant_id = ?1 AND run_id = ?2 AND call_id = ?3",
        )?;
        q.bind_text(1, &cmd.tenant_id)?;
        q.bind_text(2, &cmd.run_id)?;
        q.bind_text(3, &cmd.call_id)?;
        q.step_row()?
    };
    let origin = {
        let mut q = conn.prepare(
            "SELECT j.tenant_id, j.run_id, j.call_id, j.tool_name, j.args_sha256, j.side_effect,
                    j.status, j.result_envelope_json, j.created_at, j.updated_at, b.business_key_hash
             FROM tool_business_calls b JOIN tool_effect_journal j USING(tenant_id, run_id, call_id)
             WHERE b.tenant_id = ?1 AND b.business_key_hash = ?2 AND b.is_origin = 1",
        )?;
        q.bind_text(1, &cmd.tenant_id)?;
        q.bind_text(2, &hash)?;
        q.step_row()?
            .then(|| read_tool_effect_row(&q))
            .transpose()?
    };
    let plan = ds_runtime::business::Check {
        cmd: cmd.clone(),
        business_key_hash: hash.clone(),
        bound_hash,
        has_call,
        origin,
    }
    .plan()?;
    if let Some(is_origin) = plan.insert_origin {
        if !is_origin {
            verify_child_dispatch_tx(conn, cmd)?;
        }
        let mut ins = conn.prepare(
            "INSERT INTO tool_business_calls(tenant_id,run_id,call_id,business_key_hash,is_origin)
             VALUES(?1,?2,?3,?4,?5)",
        )?;
        ins.bind_text(1, &cmd.tenant_id)?;
        ins.bind_text(2, &cmd.run_id)?;
        ins.bind_text(3, &cmd.call_id)?;
        ins.bind_text(4, &hash)?;
        ins.bind_i64(5, i64::from(is_origin))?;
        ins.step_done()?;
    }
    Ok(plan.replay)
}

impl<C: Deref<Target = SqliteConn> + Send> SqliteAgentStore<C> {
    fn begin_bound_effect(
        &self,
        cmd: BeginToolEffectCmd,
        legacy_args_sha256: Option<String>,
        business_key_hash: Option<String>,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }
        if let Some(replay) = bind_business_call(&conn, &cmd, business_key_hash)? {
            tx.commit()?;
            return Ok(replay);
        }
        let claim_gen = cmd.lease.as_ref().map(|l| l.generation as i64);
        let claim_id = ds_runtime::subagent::effect_claim(
            &cmd.tenant_id,
            cmd.lease.as_ref(),
            cmd.owner_id.as_deref(),
            None,
        )?;
        {
            let mut ins = conn.prepare(
                "INSERT INTO tool_effect_journal(
                    tenant_id, run_id, call_id, tool_name, args_sha256, side_effect,
                    status, result_envelope_json, claim_generation, created_at, updated_at, claim_id, args_version
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 'intent', NULL, ?7, ?8, ?8, ?9, 1)
                 ON CONFLICT(tenant_id, run_id, call_id) DO NOTHING",
            )?;
            ins.bind_text(1, &cmd.tenant_id)?;
            ins.bind_text(2, &cmd.run_id)?;
            ins.bind_text(3, &cmd.call_id)?;
            ins.bind_text(4, &cmd.tool_name)?;
            ins.bind_text(5, &cmd.args_sha256)?;
            ins.bind_text(6, &cmd.side_effect)?;
            ins.bind_opt_i64(7, claim_gen)?;
            ins.bind_i64(8, cmd.now_ms as i64)?;
            ins.bind_opt_text(9, claim_id.as_deref())?;
            ins.step_done()?;
        }
        if conn.changes() > 0 {
            verify_child_dispatch_tx(&conn, &cmd)?;
            tx.commit()?;
            return Ok(BeginToolEffectOutcome::Proceed);
        }

        let (
            status,
            raw_env,
            tool_name,
            existing_args_sha256,
            started_at_ms,
            args_version,
            side_effect,
        ) = {
            let mut q = conn.prepare(
                "SELECT status, result_envelope_json, tool_name, args_sha256, created_at, args_version, side_effect
                 FROM tool_effect_journal
                 WHERE tenant_id = ?1 AND run_id = ?2 AND call_id = ?3",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            q.bind_text(3, &cmd.call_id)?;
            if !q.step_row()? {
                return Err(RuntimeError::NotFound(
                    "tool_effect_journal row vanished".into(),
                ));
            }
            (
                ToolEffectStatus::from_str(&q.col_text(0))?,
                q.col_opt_text(1),
                q.col_text(2),
                q.col_text(3),
                q.col_i64(4) as u64,
                q.col_i64(5),
                q.col_text(6),
            )
        };

        if tool_name != cmd.tool_name
            || side_effect != cmd.side_effect
            || (existing_args_sha256 != cmd.args_sha256
                && !(ds_runtime::reconciliation::LegacyMatch {
                    args_version,
                    stored_digest: existing_args_sha256.clone(),
                    legacy_args_sha256,
                    owner_id: cmd.owner_id.clone(),
                    status,
                    has_result: raw_env.is_some(),
                })
                .allowed())
        {
            return Err(RuntimeError::InvalidInput(format!(
                "tool effect identity mismatch for call_id '{}': expected tool '{}' ({}), got '{}' ({})",
                cmd.call_id, tool_name, existing_args_sha256, cmd.tool_name, cmd.args_sha256
            )));
        }

        match status {
            ToolEffectStatus::Committed => {
                let result_envelope_json: serde_json::Value = match raw_env {
                    Some(s) => serde_json::from_str(&s)
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?,
                    None => serde_json::Value::Null,
                };
                tx.commit()?;
                Ok(BeginToolEffectOutcome::AlreadyCommitted {
                    result_envelope_json,
                })
            }
            ToolEffectStatus::Intent => {
                tx.commit()?;
                Ok(BeginToolEffectOutcome::InFlightUnknown {
                    tool_name,
                    started_at_ms,
                })
            }
            // A failure recorded with its error is replayed: the irreversible tool may have
            // acted before it failed, so it must not run again under the same call id.
            ToolEffectStatus::Failed if raw_env.is_some() => {
                let result_envelope_json: serde_json::Value =
                    serde_json::from_str(raw_env.as_deref().unwrap_or("null"))
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                tx.commit()?;
                Ok(BeginToolEffectOutcome::AlreadyCommitted {
                    result_envelope_json,
                })
            }
            ToolEffectStatus::Failed => {
                verify_child_dispatch_tx(&conn, &cmd)?;
                let mut upd = conn.prepare(
                    "UPDATE tool_effect_journal
                     SET status = 'intent', result_envelope_json = NULL, claim_generation = ?1, updated_at = ?2, claim_id = ?6, args_version = 1
                     WHERE tenant_id = ?3 AND run_id = ?4 AND call_id = ?5",
                )?;
                upd.bind_opt_i64(1, claim_gen)?;
                upd.bind_i64(2, cmd.now_ms as i64)?;
                upd.bind_text(3, &cmd.tenant_id)?;
                upd.bind_text(4, &cmd.run_id)?;
                upd.bind_text(5, &cmd.call_id)?;
                upd.bind_opt_text(6, claim_id.as_deref())?;
                upd.step_done()?;
                tx.commit()?;
                Ok(BeginToolEffectOutcome::Proceed)
            }
        }
    }
}

impl<C: Deref<Target = SqliteConn> + Send> AgentStore for SqliteAgentStore<C> {
    fn push_inbox(&self, cmd: PushInboxCmd) -> Result<PushInboxResult, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let res = insert_inbox_event_tx(&conn, &cmd)?;
        tx.commit()?;
        Ok(res)
    }

    fn claim_next_wakeup(&self, cmd: ClaimWakeupCmd) -> Result<Option<WakeupBatch>, RuntimeError> {
        if cmd.lease_ms == 0 {
            return Err(RuntimeError::InvalidInput("lease_ms must be > 0".into()));
        }
        if cmd.max_coalesced_events == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_events must be >= 1".into(),
            ));
        }
        if cmd.max_coalesced_bytes == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_bytes must be >= 1".into(),
            ));
        }
        if cmd.max_coalesced_tokens == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_tokens must be >= 1".into(),
            ));
        }
        let max_events = cmd
            .max_coalesced_events
            .unwrap_or(DEFAULT_MAX_COALESCED_EVENTS);
        let max_bytes = cmd
            .max_coalesced_bytes
            .unwrap_or(DEFAULT_MAX_COALESCED_BYTES);
        let max_tokens = cmd
            .max_coalesced_tokens
            .unwrap_or(DEFAULT_MAX_COALESCED_TOKENS);

        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        // Check existing single-flight lease
        let existing_gen: Option<(u64, u64)> = {
            let mut q = conn.prepare(
                "SELECT generation, lease_expires_at FROM agent_leases WHERE tenant_id = ?1 AND agent_id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            if q.step_row()? {
                Some((q.col_i64(0) as u64, q.col_i64(1) as u64))
            } else {
                None
            }
        };

        if let Some((_, expires_at)) = existing_gen {
            if expires_at > cmd.now_ms {
                tx.commit()?;
                return Ok(None);
            }
        }

        let new_gen = existing_gen.map(|(g, _)| g + 1).unwrap_or(1);
        let expires_at = cmd.now_ms.saturating_add(cmd.lease_ms);
        {
            let mut up = conn.prepare(
                "INSERT INTO agent_leases(tenant_id, agent_id, worker_id, generation, lease_expires_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(tenant_id, agent_id) DO UPDATE SET
                    worker_id = excluded.worker_id,
                    generation = excluded.generation,
                    lease_expires_at = excluded.lease_expires_at,
                    updated_at = excluded.updated_at",
            )?;
            up.bind_text(1, &cmd.tenant_id)?;
            up.bind_text(2, &cmd.agent_id)?;
            up.bind_text(3, &cmd.worker_id)?;
            up.bind_i64(4, new_gen as i64)?;
            up.bind_i64(5, expires_at as i64)?;
            up.bind_i64(6, cmd.now_ms as i64)?;
            up.step_done()?;
        }

        // Reclaim stale `claimed` events from prior crashed generations
        {
            let mut dead_stmt = conn.prepare(
                "UPDATE inbox_events
                 SET status = 'dead',
                     processed_at = ?1,
                     last_error = COALESCE(last_error, 'max delivery attempts exhausted after lease expiry')
                 WHERE tenant_id = ?2 AND agent_id = ?3 AND status = 'claimed'
                   AND COALESCE(claim_generation, 0) < ?4 AND attempts >= max_attempts",
            )?;
            dead_stmt.bind_i64(1, cmd.now_ms as i64)?;
            dead_stmt.bind_text(2, &cmd.tenant_id)?;
            dead_stmt.bind_text(3, &cmd.agent_id)?;
            dead_stmt.bind_i64(4, new_gen as i64)?;
            dead_stmt.step_done()?;

            let mut rel_stmt = conn.prepare(
                "UPDATE inbox_events
                 SET status = 'pending', claim_generation = NULL
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND status = 'claimed'
                   AND COALESCE(claim_generation, 0) < ?3",
            )?;
            rel_stmt.bind_text(1, &cmd.tenant_id)?;
            rel_stmt.bind_text(2, &cmd.agent_id)?;
            rel_stmt.bind_i64(3, new_gen as i64)?;
            rel_stmt.step_done()?;
        }

        // Select highest-priority ready event
        let primary_opt: Option<InboxEventRecord> = {
            let mut sel = conn.prepare(
                "SELECT id, tenant_id, agent_id, source, kind, dedupe_key, coalesce_key,
                        payload_json, priority, status, attempts, max_attempts, available_at,
                        created_at, trigger_trust
                 FROM inbox_events
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND status = 'pending' AND available_at <= ?3
                 ORDER BY priority DESC, created_at ASC, rowid ASC
                 LIMIT 1",
            )?;
            sel.bind_text(1, &cmd.tenant_id)?;
            sel.bind_text(2, &cmd.agent_id)?;
            sel.bind_i64(3, cmd.now_ms as i64)?;
            if sel.step_row()? {
                Some(read_inbox_row(&sel)?)
            } else {
                None
            }
        };

        let Some(mut primary) = primary_opt else {
            // No pending work: release lease immediately without losing the generation counter.
            release_lease_tx(&conn, &cmd.tenant_id, &cmd.agent_id, new_gen, cmd.now_ms)?;
            tx.commit()?;
            return Ok(None);
        };

        let mut coalesced_items = Vec::new();
        if let Some(ref ck) = primary.coalesce_key {
            // The checkpoint belongs to this primary. Replaying a recorded
            // batch must neither absorb new items nor split under new caps.
            let retry = primary.attempts > 0;
            let mut budget = if retry || max_events == 1 {
                None
            } else {
                ds_runtime::inbox::CoalescingBudget::new(&primary, max_bytes, max_tokens)?
            };
            if retry || budget.is_some() {
                let mut csel = conn.prepare(
                    "SELECT id, tenant_id, agent_id, source, kind, dedupe_key, coalesce_key,
                            payload_json, priority, status, attempts, max_attempts, available_at,
                            created_at, trigger_trust
                     FROM inbox_events
                     WHERE tenant_id = ?1 AND agent_id = ?2 AND status = 'pending'
                       AND coalesce_key = ?3 AND available_at <= ?4 AND id != ?5
                       AND ((?6 = 0 AND attempts = 0) OR (?6 = 1 AND batch_id = ?5))
                     ORDER BY created_at ASC, rowid ASC
                     LIMIT ?7",
                )?;
                csel.bind_text(1, &cmd.tenant_id)?;
                csel.bind_text(2, &cmd.agent_id)?;
                csel.bind_text(3, ck)?;
                csel.bind_i64(4, cmd.now_ms as i64)?;
                csel.bind_text(5, &primary.id)?;
                csel.bind_i64(6, i64::from(retry))?;
                csel.bind_i64(7, if retry { -1 } else { (max_events - 1) as i64 })?;
                while csel.step_row()? {
                    let item = read_inbox_row(&csel)?;
                    if let Some(ref mut budget) = budget {
                        if !budget.admit(&item)? {
                            break;
                        }
                    }
                    coalesced_items.push(item);
                }
            }
        }

        // Claim primary + coalesced items
        let mut all_ids = Vec::with_capacity(1 + coalesced_items.len());
        all_ids.push(primary.id.clone());
        for item in &coalesced_items {
            all_ids.push(item.id.clone());
        }

        for id in &all_ids {
            let mut upd = conn.prepare(
                "UPDATE inbox_events
                 SET status = 'claimed', claim_generation = ?1, attempts = attempts + 1, batch_id = ?4
                 WHERE id = ?2 AND tenant_id = ?3 AND agent_id = ?5 AND status = 'pending'",
            )?;
            upd.bind_i64(1, new_gen as i64)?;
            upd.bind_text(2, id)?;
            upd.bind_text(3, &cmd.tenant_id)?;
            upd.bind_text(4, &primary.id)?;
            upd.bind_text(5, &cmd.agent_id)?;
            upd.step_done()?;
        }

        primary.status = "claimed".into();
        primary.attempts += 1;
        for item in &mut coalesced_items {
            item.status = "claimed".into();
            item.attempts += 1;
        }

        let coalesced_count = all_ids.len();
        tx.commit()?;
        Ok(Some(WakeupBatch {
            lease: LeaseToken {
                tenant_id: cmd.tenant_id,
                agent_id: cmd.agent_id,
                worker_id: cmd.worker_id,
                generation: new_gen,
                expires_at_ms: expires_at,
            },
            primary,
            coalesced_items,
            coalesced_count,
        }))
    }

    fn claim_next_ready_wakeup(
        &self,
        cmd: ClaimReadyWakeupCmd,
    ) -> Result<Option<WakeupBatch>, RuntimeError> {
        if cmd.lease_ms == 0 {
            return Err(RuntimeError::InvalidInput("lease_ms must be > 0".into()));
        }
        if cmd.max_coalesced_events == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_events must be >= 1".into(),
            ));
        }
        if cmd.max_coalesced_bytes == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_bytes must be >= 1".into(),
            ));
        }
        if cmd.max_coalesced_tokens == Some(0) {
            return Err(RuntimeError::InvalidInput(
                "max_coalesced_tokens must be >= 1".into(),
            ));
        }
        if cmd.agent_ids.is_empty() {
            return Ok(None);
        }
        for _ in 0..cmd.agent_ids.len() {
            let picked: Option<String> = {
                let conn = self.lock_conn()?;
                let placeholders = (0..cmd.agent_ids.len())
                    .map(|idx| format!("?{}", idx + 3))
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "SELECT i.agent_id
                     FROM inbox_events i
                     LEFT JOIN agent_leases l
                       ON l.tenant_id = i.tenant_id AND l.agent_id = i.agent_id
                     WHERE i.tenant_id = ?1
                       AND i.agent_id IN ({placeholders})
                       AND (
                         (i.status = 'pending' AND i.available_at <= ?2 AND (l.lease_expires_at IS NULL OR l.lease_expires_at <= ?2))
                         OR (i.status = 'claimed' AND l.lease_expires_at IS NOT NULL AND l.lease_expires_at <= ?2)
                       )
                     ORDER BY i.priority DESC, i.available_at ASC, i.created_at ASC, i.rowid ASC
                     LIMIT 1"
                );
                let mut sel = conn.prepare(&sql)?;
                sel.bind_text(1, &cmd.tenant_id)?;
                sel.bind_i64(2, cmd.now_ms as i64)?;
                for (idx, aid) in cmd.agent_ids.iter().enumerate() {
                    sel.bind_text(idx + 3, aid)?;
                }
                if sel.step_row()? {
                    Some(sel.col_text(0))
                } else {
                    None
                }
            };
            let Some(agent_id) = picked else {
                return Ok(None);
            };
            if let Some(batch) = self.claim_next_wakeup(ClaimWakeupCmd {
                tenant_id: cmd.tenant_id.clone(),
                agent_id,
                worker_id: cmd.worker_id.clone(),
                lease_ms: cmd.lease_ms,
                now_ms: cmd.now_ms,
                max_coalesced_events: cmd.max_coalesced_events,
                max_coalesced_bytes: cmd.max_coalesced_bytes,
                max_coalesced_tokens: cmd.max_coalesced_tokens,
            })? {
                return Ok(Some(batch));
            }
        }
        Ok(None)
    }

    fn renew_lease(&self, cmd: RenewLeaseCmd) -> Result<LeaseToken, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        verify_lease_tx(&conn, &cmd.lease, cmd.now_ms)?;
        let new_exp = cmd.now_ms.saturating_add(cmd.extend_ms);
        let mut upd = conn.prepare(
            "UPDATE agent_leases SET lease_expires_at = ?1, updated_at = ?2
             WHERE tenant_id = ?3 AND agent_id = ?4 AND generation = ?5",
        )?;
        upd.bind_i64(1, new_exp as i64)?;
        upd.bind_i64(2, cmd.now_ms as i64)?;
        upd.bind_text(3, &cmd.lease.tenant_id)?;
        upd.bind_text(4, &cmd.lease.agent_id)?;
        upd.bind_i64(5, cmd.lease.generation as i64)?;
        upd.step_done()?;
        tx.commit()?;
        Ok(LeaseToken {
            expires_at_ms: new_exp,
            ..cmd.lease
        })
    }

    fn ack_wakeup(&self, cmd: AckWakeupCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        verify_lease_tx(&conn, &cmd.lease, cmd.now_ms)?;

        ack_inbox_tx(
            &conn,
            &cmd.lease.tenant_id,
            Some(&cmd.lease),
            &cmd.event_ids,
            cmd.now_ms,
        )?;

        if cmd.release_lease {
            release_lease_tx(
                &conn,
                &cmd.lease.tenant_id,
                &cmd.lease.agent_id,
                cmd.lease.generation,
                cmd.now_ms,
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    fn nack_wakeup(&self, cmd: NackWakeupCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        verify_lease_tx(&conn, &cmd.lease, cmd.now_ms)?;

        let next_avail = cmd.now_ms.saturating_add(cmd.retry_after_ms);
        let mut seen = std::collections::HashSet::new();
        for id in &cmd.event_ids {
            if !seen.insert(id) {
                continue;
            }
            let mut upd = conn.prepare(
                "UPDATE inbox_events
                 SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
                     processed_at = CASE WHEN attempts >= max_attempts THEN ?1 ELSE processed_at END,
                     claim_generation = CASE WHEN attempts >= max_attempts THEN claim_generation ELSE NULL END,
                     available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE ?2 END,
                     last_error = ?3
                 WHERE id = ?4 AND tenant_id = ?5 AND agent_id = ?6 AND claim_generation = ?7
                   AND status = 'claimed'",
            )?;
            upd.bind_i64(1, cmd.now_ms as i64)?;
            upd.bind_i64(2, next_avail as i64)?;
            upd.bind_text(3, &cmd.error)?;
            upd.bind_text(4, id)?;
            upd.bind_text(5, &cmd.lease.tenant_id)?;
            upd.bind_text(6, &cmd.lease.agent_id)?;
            upd.bind_i64(7, cmd.lease.generation as i64)?;
            upd.step_done()?;
            if conn.changes() != 1 {
                return Err(RuntimeError::FencingRejected("inbox claim mismatch".into()));
            }
        }

        if cmd.release_lease {
            release_lease_tx(
                &conn,
                &cmd.lease.tenant_id,
                &cmd.lease.agent_id,
                cmd.lease.generation,
                cmd.now_ms,
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    fn upsert_timer(&self, cmd: UpsertTimerCmd) -> Result<TimerRecord, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        if cmd.created_by == "model" {
            let mut cnt = conn.prepare(
                "SELECT COUNT(*) FROM timers
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND kind = 'followup'
                   AND enabled = 1 AND name != ?3",
            )?;
            cnt.bind_text(1, &cmd.tenant_id)?;
            cnt.bind_text(2, &cmd.agent_id)?;
            cnt.bind_text(3, &cmd.name)?;
            cnt.step_row()?;
            delivery::Followup {
                current: timer_owner_tx(&conn, &cmd.tenant_id, &cmd.agent_id, &cmd.name)?,
                kind: cmd.kind,
                next_fire_at_ms: cmd.next_fire_at_ms,
                now_ms: cmd.now_ms,
                active: cnt.col_i64(0) as u32,
                limits: self.timer_limits,
            }
            .validate()?;
        }

        let next_fire_at_ms = match cmd.kind {
            TimerKind::Followup => cmd.next_fire_at_ms.ok_or_else(|| {
                RuntimeError::InvalidInput("followup timer requires next_fire_at_ms".into())
            })?,
            TimerKind::Cron => {
                let expr = cmd.cron_expr.as_deref().ok_or_else(|| {
                    RuntimeError::InvalidInput("cron timer requires cron_expr".into())
                })?;
                match cmd.next_fire_at_ms {
                    Some(ts) => {
                        let _ = next_fire_after(expr, &cmd.timezone, cmd.now_ms)?;
                        ts
                    }
                    None => next_fire_after(expr, &cmd.timezone, cmd.now_ms)?,
                }
            }
        };

        let timer_id = uuid::Uuid::new_v4().to_string();
        let payload_str = serde_json::to_string(&cmd.payload_json)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

        let mut up = conn.prepare(
            "INSERT INTO timers(
                id, tenant_id, agent_id, kind, name, cron_expr, timezone,
                next_fire_at, missed_policy, payload_json, enabled, created_by, created_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?12, ?12)
             ON CONFLICT(tenant_id, agent_id, name) DO UPDATE SET
                kind = excluded.kind,
                cron_expr = excluded.cron_expr,
                timezone = excluded.timezone,
                next_fire_at = excluded.next_fire_at,
                missed_policy = excluded.missed_policy,
                payload_json = excluded.payload_json,
                enabled = 1,
                created_by = excluded.created_by,
                updated_at = excluded.updated_at",
        )?;
        up.bind_text(1, &timer_id)?;
        up.bind_text(2, &cmd.tenant_id)?;
        up.bind_text(3, &cmd.agent_id)?;
        up.bind_text(4, cmd.kind.as_str())?;
        up.bind_text(5, &cmd.name)?;
        up.bind_opt_text(6, cmd.cron_expr.as_deref())?;
        up.bind_text(7, &cmd.timezone)?;
        up.bind_i64(8, next_fire_at_ms as i64)?;
        up.bind_text(9, cmd.missed_policy.as_str())?;
        up.bind_text(10, &payload_str)?;
        up.bind_text(11, &cmd.created_by)?;
        up.bind_i64(12, cmd.now_ms as i64)?;
        up.step_done()?;

        let mut sel = conn.prepare(
            "SELECT id, tenant_id, agent_id, kind, name, cron_expr, timezone, next_fire_at,
                    payload_json, missed_policy, enabled, created_by, created_at, updated_at
             FROM timers WHERE tenant_id = ?1 AND agent_id = ?2 AND name = ?3",
        )?;
        sel.bind_text(1, &cmd.tenant_id)?;
        sel.bind_text(2, &cmd.agent_id)?;
        sel.bind_text(3, &cmd.name)?;
        sel.step_row()?;
        let rec = read_timer_row(&sel)?;
        tx.commit()?;
        Ok(rec)
    }

    fn cancel_timer(
        &self,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
    ) -> Result<bool, RuntimeError> {
        self.cancel_timer_inner(tenant_id, agent_id, name, now_ms, false)
    }

    fn cancel_followup(
        &self,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
    ) -> Result<bool, RuntimeError> {
        self.cancel_timer_inner(tenant_id, agent_id, name, now_ms, true)
    }

    fn list_timers(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<TimerRecord>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT id, tenant_id, agent_id, kind, name, cron_expr, timezone, next_fire_at,
                    payload_json, missed_policy, enabled, created_by, created_at, updated_at
             FROM timers WHERE tenant_id = ?1 AND agent_id = ?2 AND enabled = 1
             ORDER BY next_fire_at ASC, created_at ASC, name ASC",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        let mut out = Vec::new();
        while sel.step_row()? {
            out.push(read_timer_row(&sel)?);
        }
        Ok(out)
    }

    fn poll_due_timers(&self, now_ms: u64) -> Result<Vec<FiredTimer>, RuntimeError> {
        self.poll_due_timers_inner(None, now_ms)
    }

    fn poll_due_timers_for_tenant(
        &self,
        tenant_id: &str,
        now_ms: u64,
    ) -> Result<Vec<FiredTimer>, RuntimeError> {
        self.poll_due_timers_inner(Some(tenant_id), now_ms)
    }

    fn create_run_group(&self, cmd: CreateRunGroupCmd) -> Result<RunGroupRecord, RuntimeError> {
        if cmd
            .max_total_tokens
            .is_some_and(|limit| limit > MAX_SAFE_TOKENS)
        {
            return Err(RuntimeError::InvalidInput(
                "max_total_tokens must be a non-negative safe integer".into(),
            ));
        }
        {
            let conn = self.lock_conn()?;
            let tx = conn.begin_immediate()?;
            let mut ins = conn.prepare(
                "INSERT INTO run_groups(
                    tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
                    max_spawn_depth, max_total_tokens, max_total_cost_usd, tainted, created_at, updated_at,
                    max_unfinished
                 ) VALUES(?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11)",
            )?;
            ins.bind_text(1, &cmd.tenant_id)?;
            ins.bind_text(2, &cmd.group_id)?;
            ins.bind_text(3, &cmd.root_agent_id)?;
            ins.bind_opt_i64(4, cmd.max_total_runs.map(i64::from))?;
            ins.bind_i64(5, i64::from(cmd.max_concurrent))?;
            ins.bind_i64(6, i64::from(cmd.max_spawn_depth))?;
            ins.bind_opt_i64(7, cmd.max_total_tokens.map(|v| v as i64))?;
            if let Some(c) = cmd.max_total_cost_usd {
                ins.bind_f64(8, c)?;
            } else {
                ins.bind_null(8)?;
            }
            ins.bind_i64(9, i64::from(cmd.tainted))?;
            ins.bind_i64(10, cmd.now_ms as i64)?;
            ins.bind_opt_i64(11, cmd.max_unfinished.map(i64::from))?;
            ins.step_done()?;
            tx.commit()?;
        }

        self.get_run_group(&cmd.tenant_id, &cmd.group_id)?
            .ok_or_else(|| RuntimeError::NotFound("created run_group missing".into()))
    }

    fn get_run_group(
        &self,
        tenant_id: &str,
        group_id: &str,
    ) -> Result<Option<RunGroupRecord>, RuntimeError> {
        let conn = self.lock_conn()?;
        read_run_group(&conn, tenant_id, group_id)
    }

    fn list_child_runs(&self, cmd: ListChildRunsCmd) -> Result<Vec<StoredChild>, RuntimeError> {
        let conn = self.lock_conn()?;
        self.stored_children(
            &conn,
            &cmd.tenant_id,
            &cmd.group_id,
            &cmd.parent_run_id,
            None,
        )
    }

    fn acquire_group_slot(
        &self,
        cmd: AcquireGroupSlotCmd,
    ) -> Result<GroupSlotOutcome, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let parent_lease_json = if let Some(lease) = &cmd.parent_lease {
            if lease.tenant_id != cmd.tenant_id {
                return Err(RuntimeError::InvalidInput(
                    "parent_lease tenant_id mismatch".into(),
                ));
            }
            if cmd.parent_run_id.is_none() {
                return Err(RuntimeError::InvalidInput(
                    "parent_lease requires parent_run_id".into(),
                ));
            }
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
            Some(
                serde_json::to_string(lease)
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?,
            )
        } else {
            None
        };

        if cmd.delegation.as_ref().is_some_and(|binding| {
            binding.owner_id.trim().is_empty()
                || cmd.parent_run_id.as_deref().is_none_or(str::is_empty)
                || cmd.input_digest.as_deref().is_none_or(str::is_empty)
                || cmd.step_memo_key.is_some()
                || !binding.request.is_object()
        }) {
            return Err(RuntimeError::InvalidInput(
                "invalid delegation binding".into(),
            ));
        }

        let RunGroupRecord {
            status,
            max_total_runs,
            max_concurrent,
            max_unfinished,
            max_spawn_depth,
            max_total_tokens,
            max_total_cost_usd,
            runs_started,
            runs_active,
            runs_executing,
            tokens_used,
            tokens_reserved,
            cost_used_usd,
            tainted: group_tainted,
            ..
        } = read_run_group(&conn, &cmd.tenant_id, &cmd.group_id)?.ok_or_else(|| {
            RuntimeError::NotFound(format!("run_group '{}' not found", cmd.group_id))
        })?;

        // An existing delegation already owns a slot or has completed. The
        // acquire and potential ownership transfer are one write transaction.
        if let Some(binding) = &cmd.delegation {
            let mut q = conn.prepare(
                "SELECT group_id, parent_run_id, agent_id, input_digest, status,
                        child_owner_id, parent_lease_json
                 FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            if q.step_row()? {
                if q.col_opt_text(0).as_ref() != Some(&cmd.group_id)
                    || q.col_opt_text(1) != cmd.parent_run_id
                    || q.col_text(2) != cmd.agent_id
                    || q.col_opt_text(3) != cmd.input_digest
                    || q.col_is_null(5)
                {
                    return Err(RuntimeError::RevisionConflict("delegation_conflict".into()));
                }
                let previous_lease: Option<LeaseToken> = q
                    .col_opt_text(6)
                    .map(|raw| serde_json::from_str(&raw))
                    .transpose()
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                let mut previous_released = false;
                if let (Some(old), Some(new)) = (&previous_lease, &cmd.parent_lease) {
                    if old.agent_id != new.agent_id {
                        let mut check = conn.prepare(
                            "SELECT generation,lease_expires_at FROM agent_leases
                             WHERE tenant_id=?1 AND agent_id=?2",
                        )?;
                        check.bind_text(1, &cmd.tenant_id)?;
                        check.bind_text(2, &old.agent_id)?;
                        previous_released = check.step_row()?
                            && (check.col_i64(0) as u64 > old.generation
                                || (check.col_i64(0) as u64 == old.generation
                                    && check.col_i64(1) == 0));
                    }
                }
                let plan = Reclaim {
                    status: q.col_text(4),
                    group_active: status == "active",
                    same_owner: q.col_text(5) == binding.owner_id,
                    previous_lease,
                    previous_released,
                    parent_lease: cmd.parent_lease.clone(),
                }
                .plan();
                drop(q);
                match plan.action {
                    "replay" => {}
                    "takeover" => {
                        let mut transfer = conn.prepare(
                            "UPDATE runs_and_suspensions
                             SET child_owner_id = ?1, parent_lease_json = ?2, updated_at = ?3,
                                 tainted = tainted OR ?4
                             WHERE tenant_id = ?5 AND run_id = ?6",
                        )?;
                        transfer.bind_text(1, &binding.owner_id)?;
                        transfer.bind_opt_text(2, parent_lease_json.as_deref())?;
                        transfer.bind_i64(3, cmd.now_ms as i64)?;
                        transfer.bind_i64(4, i64::from(group_tainted || cmd.parent_tainted))?;
                        transfer.bind_text(5, &cmd.tenant_id)?;
                        transfer.bind_text(6, &cmd.run_id)?;
                        transfer.step_done()?;
                        if cmd.parent_tainted && !group_tainted {
                            let mut group = conn.prepare(
                                "UPDATE run_groups SET tainted = 1, updated_at = ?1 WHERE tenant_id = ?2 AND group_id = ?3"
                            )?;
                            group.bind_i64(1, cmd.now_ms as i64)?;
                            group.bind_text(2, &cmd.tenant_id)?;
                            group.bind_text(3, &cmd.group_id)?;
                            group.step_done()?;
                        }
                    }
                    _ => return Ok(GroupSlotOutcome::Busy {}),
                }
                let child = self
                    .stored_children(
                        &conn,
                        &cmd.tenant_id,
                        &cmd.group_id,
                        cmd.parent_run_id.as_deref().expect("validated parent"),
                        Some(&cmd.run_id),
                    )?
                    .pop()
                    .ok_or_else(|| RuntimeError::RevisionConflict("delegation_conflict".into()))?;
                tx.commit()?;
                return Ok(GroupSlotOutcome::Recovered {
                    child: Box::new(child),
                });
            }
        }
        if status != "active" {
            return Err(RuntimeError::QuotaExceeded(format!(
                "run_group '{}' is '{status}'",
                cmd.group_id
            )));
        }
        // The write transaction serializes the in-flight claim with completion.
        if let (Some(mk), Some(dig)) = (cmd.step_memo_key.as_deref(), cmd.input_digest.as_deref()) {
            let mut m = conn.prepare(
                "SELECT output_json, status FROM runs_and_suspensions
                 WHERE tenant_id = ?1 AND group_id = ?2 AND step_memo_key = ?3
                   AND input_digest = ?4 AND status IN ('completed','running','suspended')
                 LIMIT 1",
            )?;
            m.bind_text(1, &cmd.tenant_id)?;
            m.bind_text(2, &cmd.group_id)?;
            m.bind_text(3, mk)?;
            m.bind_text(4, dig)?;
            if m.step_row()? {
                if m.col_text(1) != "completed" {
                    return Err(RuntimeError::RevisionConflict("step_in_progress".into()));
                }
                let raw = m.col_opt_text(0).unwrap_or_else(|| "null".into());
                let output_json: serde_json::Value = serde_json::from_str(&raw)
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                tx.commit()?;
                return Ok(GroupSlotOutcome::MemoHit { output_json });
            }
        }

        if cmd.spawn_depth > max_spawn_depth {
            return Err(RuntimeError::QuotaExceeded(format!(
                "spawn_depth {} exceeds max_spawn_depth {max_spawn_depth}",
                cmd.spawn_depth
            )));
        }
        let capacity = Capacity {
            runs_active,
            max_unfinished,
            runs_executing,
            max_concurrent,
        }
        .plan();
        if let Some(error) = capacity.error {
            return Err(RuntimeError::QuotaExceeded(error));
        }
        if let Some(cap) = max_total_runs {
            if runs_started >= cap {
                return Err(RuntimeError::QuotaExceeded(format!(
                    "total runs {runs_started} reached max_total_runs {cap}"
                )));
            }
        }
        let reservation = Reservation {
            max_tokens: max_total_tokens,
            tokens_used,
            tokens_reserved,
            token_grant: cmd.token_grant,
        }
        .plan();
        if let Some(error) = reservation.error {
            return Err(RuntimeError::QuotaExceeded(error));
        }
        if let Some(cost_cap) = max_total_cost_usd {
            if cost_used_usd >= cost_cap {
                return Err(RuntimeError::QuotaExceeded(format!(
                    "cost_used_usd {cost_used_usd} reached max_total_cost_usd {cost_cap}"
                )));
            }
        }

        let effective_tainted = group_tainted || cmd.parent_tainted;

        {
            let mut ug = conn.prepare(
                "UPDATE run_groups
                 SET runs_started = runs_started + 1,
                     runs_active = runs_active + 1,
                     tainted = CASE WHEN ?1 != 0 THEN 1 ELSE tainted END,
                     updated_at = ?2
                 WHERE tenant_id = ?3 AND group_id = ?4",
            )?;
            ug.bind_i64(1, i64::from(effective_tainted))?;
            ug.bind_i64(2, cmd.now_ms as i64)?;
            ug.bind_text(3, &cmd.tenant_id)?;
            ug.bind_text(4, &cmd.group_id)?;
            ug.step_done()?;
        }

        {
            let mut ir = conn.prepare(
                "INSERT INTO runs_and_suspensions(
                    tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
                    step_memo_key, input_digest, status, tainted, created_at, updated_at, parent_lease_json,
                    child_owner_id, delegation_blob, token_grant, group_admitted
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'running', ?9, ?10, ?10, ?11, ?12, ?13, ?14, 1)",
            )?;
            ir.bind_text(1, &cmd.tenant_id)?;
            ir.bind_text(2, &cmd.run_id)?;
            ir.bind_text(3, &cmd.agent_id)?;
            ir.bind_text(4, &cmd.group_id)?;
            ir.bind_opt_text(5, cmd.parent_run_id.as_deref())?;
            ir.bind_i64(6, i64::from(cmd.spawn_depth))?;
            ir.bind_opt_text(7, cmd.step_memo_key.as_deref())?;
            ir.bind_opt_text(8, cmd.input_digest.as_deref())?;
            ir.bind_i64(9, i64::from(effective_tainted))?;
            ir.bind_i64(10, cmd.now_ms as i64)?;
            ir.bind_opt_text(11, parent_lease_json.as_deref())?;
            ir.bind_opt_text(12, cmd.delegation.as_ref().map(|b| b.owner_id.as_str()))?;
            self.bind_encoded_json(&mut ir, 13, cmd.delegation.as_ref().map(|b| &b.request))?;
            ir.bind_opt_i64(14, reservation.token_grant.map(|n| n as i64))?;
            ir.step_done()?;
        }

        tx.commit()?;
        Ok(GroupSlotOutcome::Admitted {
            tainted: effective_tainted,
            token_grant: reservation.token_grant,
        })
    }

    fn child_run_authority(
        &self,
        cmd: ChildRunAuthorityCmd,
    ) -> Result<ChildRunAuthority, RuntimeError> {
        let conn = self.lock_conn()?;
        // A claim or a permit change must serialize with every other admission.
        // Ordinary dispatch checks only need one consistent read.
        let mutating = cmd.claim.is_some() || cmd.execution.is_some();
        let tx = mutating.then(|| conn.begin_immediate()).transpose()?;
        let input = {
            let mut q = conn.prepare(
                "SELECT r.status, g.status, r.tainted OR g.tainted, r.suspension_id,
                        r.suspension_meta_json, CASE WHEN r.suspension_timed_out THEN 0 ELSE r.suspension_expires_at END,
                        r.parent_lease_json, r.child_owner_id, r.execution_yielded,
                        g.runs_active, g.max_unfinished, g.max_concurrent,
                        CASE WHEN ?4 THEN (SELECT COUNT(*) FROM runs_and_suspensions
                            WHERE tenant_id = ?1 AND group_id = ?2 AND group_admitted = 1 AND execution_yielded = 0
                              AND (status = 'running' OR (status = 'suspended' AND parent_run_id IS NULL)))
                        END
                 FROM runs_and_suspensions r JOIN run_groups g
                   ON r.tenant_id = g.tenant_id AND r.group_id = g.group_id
                 WHERE r.tenant_id = ?1 AND r.group_id = ?2 AND r.run_id = ?3 AND r.parent_run_id IS NOT NULL AND r.group_admitted = 1",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.group_id)?;
            q.bind_text(3, &cmd.run_id)?;
            q.bind_i64(4, i64::from(mutating))?;
            if !q.step_row()? {
                return Ok(ChildRunAuthority {
                    status: "stale".into(),
                    tainted: false,
                });
            }
            let status = q.col_text(0);
            if matches!(status.as_str(), "running" | "suspended") {
                verify_child_owner(q.col_opt_text(7), cmd.owner_id.as_deref())?;
                // q remains positioned on this row so a read-only check uses the
                // same SQLite snapshot for the run, its group and the parent lease.
                verify_parent_lease_tx(
                    &conn,
                    &cmd.tenant_id,
                    q.col_opt_text(6),
                    cmd.now_ms,
                    false,
                )?;
            }
            let kind = if cmd.claim.is_some() {
                q.col_opt_text(4)
                    .map(|meta| serde_json::from_str(&meta))
                    .transpose()
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?
            } else {
                None
            };
            AuthorityInput {
                status,
                group_active: q.col_text(1) == "active",
                tainted: q.col_i64(2) != 0,
                suspension_id: q.col_opt_text(3),
                kind,
                expires_at_ms: q.col_opt_i64(5).map(|v| v as u64),
                now_ms: cmd.now_ms,
                execution: cmd.execution,
                yielded: q.col_i64(8) != 0,
                capacity: mutating.then(|| Capacity {
                    runs_active: q.col_i64(9) as u32,
                    max_unfinished: q.col_opt_i64(10).map(|v| v as u32),
                    max_concurrent: q.col_i64(11) as u32,
                    runs_executing: q.col_i64(12) as u32,
                }),
                claim: cmd.claim,
                durable: cmd.owner_id.is_some(),
                resume: cmd.resume.clone(),
            }
        };
        let claiming = input.claim.is_some();
        let plan = input.transition();
        if let Some(tx) = tx {
            if let Some(yielded) = plan.yielded {
                // Execution-only changes must preserve a previously claimed decision.
                let mut upd = conn.prepare(if claiming {
                    "UPDATE runs_and_suspensions
                     SET execution_yielded = ?1, updated_at = ?2, status = 'running',
                         tainted = ?5, suspension_expires_at = NULL, delegation_resume_blob = ?6
                     WHERE tenant_id = ?3 AND run_id = ?4"
                } else {
                    "UPDATE runs_and_suspensions SET execution_yielded = ?1, updated_at = ?2
                     WHERE tenant_id = ?3 AND run_id = ?4"
                })?;
                upd.bind_i64(1, i64::from(yielded))?;
                upd.bind_i64(2, cmd.now_ms as i64)?;
                upd.bind_text(3, &cmd.tenant_id)?;
                upd.bind_text(4, &cmd.run_id)?;
                if claiming {
                    upd.bind_i64(5, i64::from(plan.authority.tainted))?;
                    let resume = cmd.owner_id.as_ref().and(cmd.resume.as_ref());
                    self.bind_encoded_json(&mut upd, 6, resume)?;
                }
                upd.step_done()?;
            }
            tx.commit()?;
        }
        Ok(plan.authority)
    }

    fn cancel_run_group(
        &self,
        tenant_id: &str,
        group_id: &str,
        reason: &str,
        now_ms: u64,
    ) -> Result<usize, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        {
            let mut ug = conn.prepare(
                "UPDATE run_groups
                 SET status = 'cancelled', cancel_reason = ?1, runs_active = 0, updated_at = ?2
                 WHERE tenant_id = ?3 AND group_id = ?4",
            )?;
            ug.bind_text(1, reason)?;
            ug.bind_i64(2, now_ms as i64)?;
            ug.bind_text(3, tenant_id)?;
            ug.bind_text(4, group_id)?;
            ug.step_done()?;
        }
        let cancelled = {
            let mut ur = conn.prepare(
                "UPDATE runs_and_suspensions
                 SET status = 'cancelled', cancel_usage_pending = (parent_run_id IS NOT NULL OR step_memo_key IS NOT NULL), updated_at = ?1,
                     delegation_resume_blob = NULL
                 WHERE tenant_id = ?2 AND group_id = ?3 AND group_admitted = 1 AND status IN ('running', 'suspended')",
            )?;
            ur.bind_i64(1, now_ms as i64)?;
            ur.bind_text(2, tenant_id)?;
            ur.bind_text(3, group_id)?;
            ur.step_done()?;
            conn.changes()
        };
        tx.commit()?;
        Ok(cancelled)
    }

    fn create_run(&self, cmd: CreateRunCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let mut ir = conn.prepare(
            "INSERT INTO runs_and_suspensions(
                tenant_id, run_id, agent_id, group_id, parent_run_id, spawn_depth,
                thread_id, step_memo_key, input_digest, status, tainted, created_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'running', ?10, ?11, ?11)
             ON CONFLICT(tenant_id, run_id) DO NOTHING",
        )?;
        ir.bind_text(1, &cmd.tenant_id)?;
        ir.bind_text(2, &cmd.run_id)?;
        ir.bind_text(3, &cmd.agent_id)?;
        ir.bind_opt_text(4, cmd.group_id.as_deref())?;
        ir.bind_opt_text(5, cmd.parent_run_id.as_deref())?;
        ir.bind_i64(6, i64::from(cmd.spawn_depth))?;
        ir.bind_opt_text(7, cmd.thread_id.as_deref())?;
        ir.bind_opt_text(8, cmd.step_memo_key.as_deref())?;
        ir.bind_opt_text(9, cmd.input_digest.as_deref())?;
        ir.bind_i64(10, i64::from(cmd.tainted))?;
        ir.bind_i64(11, cmd.now_ms as i64)?;
        ir.step_done()?;
        tx.commit()?;
        Ok(())
    }

    fn begin_tool_effect(
        &self,
        cmd: BeginToolEffectCmd,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        self.begin_tool_effect_with_legacy(cmd, None)
    }

    fn begin_tool_effect_with_legacy(
        &self,
        cmd: BeginToolEffectCmd,
        legacy_args_sha256: Option<String>,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        self.begin_bound_effect(cmd, legacy_args_sha256, None)
    }

    fn begin_business_effect(
        &self,
        cmd: BeginToolEffectCmd,
        business_key_hash: String,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        self.begin_bound_effect(cmd, None, Some(business_key_hash))
    }

    fn finish_tool_effect(&self, cmd: FinishToolEffectCmd) -> Result<(), RuntimeError> {
        if cmd.status == ToolEffectStatus::Intent {
            return Err(RuntimeError::InvalidInput(
                "cannot transition tool effect back to intent".into(),
            ));
        }
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }
        // Explicit operator reconciliation may record an outcome after lease
        // loss. A worker returning from dispatch must still own its attempt.
        if cmd.owner_id.is_some() {
            let mut q = conn.prepare(
                "SELECT child_owner_id, parent_lease_json FROM runs_and_suspensions
                 WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            if !q.step_row()? {
                return Err(RuntimeError::FencingRejected("stale_child_owner".into()));
            }
            verify_child_owner(q.col_opt_text(0), cmd.owner_id.as_deref())?;
            verify_parent_lease_tx(&conn, &cmd.tenant_id, q.col_opt_text(1), cmd.now_ms, false)?;
        }
        let receipt = {
            let mut cur = conn.prepare(
                "SELECT tenant_id, run_id, call_id, tool_name, args_sha256, side_effect, status,
                        result_envelope_json, created_at, updated_at,
                        (SELECT business_key_hash FROM tool_business_calls
                         WHERE tenant_id = ?1 AND run_id = ?2 AND call_id = ?3 AND is_origin = 1),
                        claim_id, claim_generation
                 FROM tool_effect_journal
                 WHERE tenant_id = ?1 AND run_id = ?2 AND call_id = ?3",
            )?;
            cur.bind_text(1, &cmd.tenant_id)?;
            cur.bind_text(2, &cmd.run_id)?;
            cur.bind_text(3, &cmd.call_id)?;
            if !cur.step_row()? {
                return Err(RuntimeError::NotFound(format!(
                    "tool effect '{}:{}' not found",
                    cmd.run_id, cmd.call_id
                )));
            }
            if cmd
                .result_envelope_json
                .as_ref()
                .is_some_and(|v| v.get("ds_reconciliation").is_some())
                && !ds_runtime::reconciliation::can_commit(&read_tool_effect_row(&cur)?, &cmd)?
            {
                drop(cur);
                tx.commit()?;
                return Ok(());
            }
            let cur_status = ToolEffectStatus::from_str(&cur.col_text(6))?;
            let has_env = cur.col_opt_text(7).is_some();
            if cur_status == ToolEffectStatus::Committed
                || (cur_status == ToolEffectStatus::Failed && has_env)
            {
                return Err(RuntimeError::RevisionConflict(format!(
                    "tool effect '{}:{}' is already in terminal state '{}'",
                    cmd.run_id,
                    cmd.call_id,
                    cur_status.as_str()
                )));
            }
            ds_runtime::subagent::EffectReceipt {
                claim_id: cur.col_opt_text(11),
                claim_generation: cur.col_opt_i64(12).map(|n| n as u64),
                call_id: cmd.call_id.clone(),
                result_envelope_json: cmd.result_envelope_json,
            }
        };
        ds_runtime::subagent::effect_claim(
            &cmd.tenant_id,
            cmd.lease.as_ref(),
            cmd.owner_id.as_deref(),
            Some(&receipt),
        )?;
        let env_str = match receipt.result_envelope_json {
            Some(ref v) => Some(
                serde_json::to_string(v).map_err(|e| RuntimeError::Serialization(e.to_string()))?,
            ),
            None => None,
        };
        let mut upd = conn.prepare(
            "UPDATE tool_effect_journal
             SET status = ?1, result_envelope_json = ?2, updated_at = ?3
             WHERE tenant_id = ?4 AND run_id = ?5 AND call_id = ?6",
        )?;
        upd.bind_text(1, cmd.status.as_str())?;
        upd.bind_opt_text(2, env_str.as_deref())?;
        upd.bind_i64(3, cmd.now_ms as i64)?;
        upd.bind_text(4, &cmd.tenant_id)?;
        upd.bind_text(5, &cmd.run_id)?;
        upd.bind_text(6, &cmd.call_id)?;
        upd.step_done()?;
        tx.commit()?;
        Ok(())
    }

    fn list_tool_effects(
        &self,
        cmd: ListToolEffectsCmd,
    ) -> Result<Vec<ToolEffectRecord>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT tenant_id, run_id, call_id, tool_name, args_sha256, side_effect, status,
                    result_envelope_json, created_at, updated_at,
                    (SELECT b.business_key_hash FROM tool_business_calls b
                     WHERE b.tenant_id=j.tenant_id AND b.run_id=j.run_id AND b.call_id=j.call_id AND b.is_origin=1)
             FROM tool_effect_journal j
             WHERE tenant_id = ?1 AND (?2 IS NULL OR run_id = ?2) AND (?3 IS NULL OR status = ?3)
             ORDER BY created_at ASC, run_id ASC, call_id ASC
             LIMIT ?4",
        )?;
        sel.bind_text(1, &cmd.tenant_id)?;
        sel.bind_opt_text(2, cmd.run_id.as_deref())?;
        sel.bind_opt_text(3, cmd.status.map(ToolEffectStatus::as_str))?;
        sel.bind_i64(4, cmd.limit as i64)?;
        let mut out = Vec::new();
        while sel.step_row()? {
            out.push(read_tool_effect_row(&sel)?);
        }
        Ok(out)
    }

    fn commit_suspension(&self, cmd: CommitSuspensionCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }

        verify_run_write_tx(
            &conn,
            &cmd.tenant_id,
            &cmd.run_id,
            Some(&cmd.suspension_id),
            cmd.now_ms,
            cmd.lease.is_some() || !cmd.acked_inbox_ids.is_empty(),
            cmd.owner_id.as_deref(),
        )?;
        let snap_plain = serde_json::to_vec(&cmd.snapshot)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        let snap_blob = self.codec.encode(&snap_plain)?;
        let meta_json = serde_json::to_string(&cmd.kind)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        let kind_str = suspension_kind_label(&cmd.kind);

        {
            let mut up = conn.prepare(
                "INSERT INTO runs_and_suspensions(
                    tenant_id, run_id, agent_id, status, suspension_id, suspension_kind,
                    suspension_meta_json, suspension_expires_at, snapshot_schema_ver,
                    snapshot_blob, tainted, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, 'suspended', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
                 ON CONFLICT(tenant_id, run_id) DO UPDATE SET
                    status = 'suspended',
                    suspension_id = excluded.suspension_id,
                    suspension_kind = excluded.suspension_kind,
                    suspension_meta_json = excluded.suspension_meta_json,
                    suspension_expires_at = excluded.suspension_expires_at,
                    suspension_timed_out = 0,
                    delegation_resume_blob = NULL,
                    snapshot_schema_ver = excluded.snapshot_schema_ver,
                    snapshot_blob = excluded.snapshot_blob,
                    tainted = CASE WHEN runs_and_suspensions.tainted != 0 OR excluded.tainted != 0 THEN 1 ELSE 0 END,
                    updated_at = excluded.updated_at",
            )?;
            up.bind_text(1, &cmd.tenant_id)?;
            up.bind_text(2, &cmd.run_id)?;
            up.bind_text(3, &cmd.agent_id)?;
            up.bind_text(4, &cmd.suspension_id)?;
            up.bind_text(5, kind_str)?;
            up.bind_text(6, &meta_json)?;
            up.bind_opt_i64(7, cmd.expires_at_ms.map(|v| v as i64))?;
            up.bind_i64(8, i64::from(cmd.snapshot.schema_version))?;
            up.bind_blob(9, &snap_blob)?;
            up.bind_i64(10, i64::from(cmd.tainted))?;
            up.bind_i64(11, cmd.now_ms as i64)?;
            up.step_done()?;
        }

        if let SuspensionKind::Approval { ref requests } = cmd.kind {
            let msg_id = uuid::Uuid::new_v4().to_string();
            let dedupe_key = format!("approval:{}", cmd.suspension_id);
            let channel = cmd.approval_channel.as_deref().unwrap_or("approval_ui");
            let subject = format!(
                "Approval required for {} tool call(s) [{}]",
                requests.len(),
                cmd.suspension_id
            );
            let body = requests
                .iter()
                .map(|r| {
                    format!(
                        "- {}({}): {}",
                        r.tool_name, r.arguments_json, r.policy_reason
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            let meta = serde_json::json!({
                "suspension_id": cmd.suspension_id,
                "run_id": cmd.run_id,
                "requests": requests,
            });
            let meta_str = serde_json::to_string(&meta)
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

            let mut om = conn.prepare(
                "INSERT INTO outbox_messages(
                    id, tenant_id, agent_id, run_id, channel, priority, dedupe_key,
                    subject, body, metadata_json, status, not_before, created_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, 'critical', ?6, ?7, ?8, ?9, 'queued', ?10, ?10)",
            )?;
            om.bind_text(1, &msg_id)?;
            om.bind_text(2, &cmd.tenant_id)?;
            om.bind_text(3, &cmd.agent_id)?;
            om.bind_text(4, &cmd.run_id)?;
            om.bind_text(5, channel)?;
            om.bind_text(6, &dedupe_key)?;
            om.bind_text(7, &subject)?;
            om.bind_text(8, &body)?;
            om.bind_text(9, &meta_str)?;
            om.bind_i64(10, cmd.now_ms as i64)?;
            om.step_done()?;
        }

        ack_inbox_tx(
            &conn,
            &cmd.tenant_id,
            cmd.lease.as_ref(),
            &cmd.acked_inbox_ids,
            cmd.now_ms,
        )?;

        delete_run_checkpoint_tx(&conn, &cmd.tenant_id, &cmd.run_id)?;

        for ev in &cmd.follow_up_inbox_events {
            if ev.tenant_id != cmd.tenant_id {
                return Err(RuntimeError::InvalidInput(
                    "follow_up_inbox_events tenant_id mismatch".into(),
                ));
            }
            insert_inbox_event_tx(&conn, ev)?;
        }

        insert_audit_tx(
            &conn,
            &AuditEventInput {
                tenant_id: cmd.tenant_id.clone(),
                agent_id: cmd.agent_id.clone(),
                run_id: Some(cmd.run_id.clone()),
                group_id: None,
                ts_ms: cmd.now_ms,
                category: "suspension".into(),
                kind: "run_suspended".into(),
                payload_json: serde_json::json!({
                    "suspension_id": cmd.suspension_id,
                    "suspension_kind": kind_str,
                }),
            },
        )?;

        if let Some(ref lease) = cmd.lease {
            release_lease_tx(
                &conn,
                &lease.tenant_id,
                &lease.agent_id,
                lease.generation,
                cmd.now_ms,
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    fn load_suspension(
        &self,
        tenant_id: &str,
        suspension_id: &str,
    ) -> Result<Option<LoadedSuspension>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut q = conn.prepare(
            "SELECT tenant_id, run_id, agent_id, suspension_id, suspension_meta_json,
                    CASE WHEN suspension_timed_out THEN 0 ELSE suspension_expires_at END,
                    snapshot_blob, tainted
             FROM runs_and_suspensions
             WHERE tenant_id = ?1 AND suspension_id = ?2 AND status = 'suspended'",
        )?;
        q.bind_text(1, tenant_id)?;
        q.bind_text(2, suspension_id)?;
        if !q.step_row()? {
            return Ok(None);
        }

        let meta_str = q.col_text(4);
        let kind: SuspensionKind = serde_json::from_str(&meta_str)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        let blob = q
            .col_opt_blob(6)
            .ok_or_else(|| RuntimeError::NotFound("suspension missing snapshot_blob".into()))?;
        let plain = self.codec.decode(&blob)?;
        let snapshot: KernelSnapshot = serde_json::from_slice(&plain)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

        Ok(Some(LoadedSuspension {
            tenant_id: q.col_text(0),
            run_id: q.col_text(1),
            agent_id: q.col_text(2),
            suspension_id: q.col_text(3),
            kind,
            expires_at_ms: q.col_opt_i64(5).map(|v| v as u64),
            snapshot,
            tainted: q.col_i64(7) != 0,
        }))
    }

    fn poll_expired_suspensions(
        &self,
        now_ms: u64,
    ) -> Result<Vec<ExpiredSuspension>, RuntimeError> {
        self.poll_expired_suspensions_inner(None, now_ms)
    }

    fn poll_expired_suspensions_for_tenant(
        &self,
        tenant_id: &str,
        now_ms: u64,
    ) -> Result<Vec<ExpiredSuspension>, RuntimeError> {
        self.poll_expired_suspensions_inner(Some(tenant_id), now_ms)
    }

    fn complete_run(&self, cmd: CompleteRunCmd) -> Result<(), RuntimeError> {
        if !matches!(cmd.status.as_str(), "completed" | "failed" | "cancelled") {
            return Err(RuntimeError::InvalidInput(
                "complete_run requires a terminal status".into(),
            ));
        }
        if !cmd.cost_used_usd.is_finite() || cmd.cost_used_usd < 0.0 {
            return Err(RuntimeError::InvalidInput(
                "cost_used_usd must be finite and >= 0".into(),
            ));
        }
        if cmd.tokens_used > MAX_SAFE_TOKENS {
            return Err(RuntimeError::InvalidInput(
                "tokens_used must be a non-negative safe integer".into(),
            ));
        }
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }

        let (group_id, prev_status, cancel_usage_pending, admitted) = {
            let mut q = conn.prepare(
                "SELECT group_id, status, cancel_usage_pending, parent_lease_json, child_owner_id, group_admitted, step_memo_key
                 FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            if q.step_row()? {
                // A driver error may be a lost acknowledgement of a committed
                // suspension. Cleanup must not consume the approval or its slot.
                if !q.col_is_null(6)
                    && q.col_text(1) != "running"
                    && q.col_i64(2) == 0
                    && cmd.status == "failed"
                    && cmd.output_json["host_error"] == true
                {
                    return Err(RuntimeError::RevisionConflict(
                        "step_already_advanced".into(),
                    ));
                }
                verify_child_owner(q.col_opt_text(4), cmd.owner_id.as_deref())?;
                verify_parent_lease_tx(
                    &conn,
                    &cmd.tenant_id,
                    q.col_opt_text(3),
                    cmd.now_ms,
                    cmd.lease.is_some() || !cmd.acked_inbox_ids.is_empty(),
                )?;
                (
                    q.col_opt_text(0),
                    Some(q.col_text(1)),
                    q.col_i64(2) != 0,
                    q.col_i64(5) != 0,
                )
            } else {
                verify_child_owner(None, cmd.owner_id.as_deref())?;
                (None, None, false, false)
            }
        };

        if let Some(ref prev) = prev_status {
            if prev == "running" || prev == "suspended" {
                let mut output = cmd.output_json;
                let history = if cmd.owner_id.is_some() {
                    output.as_object_mut().and_then(|obj| obj.remove("history"))
                } else {
                    None
                };
                let out_str = serde_json::to_string(&output)
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                let mut ur = conn.prepare(
                    "UPDATE runs_and_suspensions
                     SET status = ?1, output_json = ?2, suspension_expires_at = NULL, updated_at = ?3,
                         delegation_resume_blob = NULL, child_history_blob = ?6
                     WHERE tenant_id = ?4 AND run_id = ?5",
                )?;
                ur.bind_text(1, &cmd.status)?;
                ur.bind_text(2, &out_str)?;
                ur.bind_i64(3, cmd.now_ms as i64)?;
                ur.bind_text(4, &cmd.tenant_id)?;
                ur.bind_text(5, &cmd.run_id)?;
                self.bind_encoded_json(&mut ur, 6, history.as_ref())?;
                ur.step_done()?;
            } else if cancel_usage_pending {
                // Group cancellation already released the slot. Consume the right
                // to settle its final usage once, without changing status or output.
                let mut accounted = conn.prepare(
                    "UPDATE runs_and_suspensions SET cancel_usage_pending = 0
                     WHERE tenant_id = ?1 AND run_id = ?2",
                )?;
                accounted.bind_text(1, &cmd.tenant_id)?;
                accounted.bind_text(2, &cmd.run_id)?;
                accounted.step_done()?;
            }
        }
        delete_run_checkpoint_tx(&conn, &cmd.tenant_id, &cmd.run_id)?;

        if let (Some(gid), Some(prev)) = (group_id, prev_status) {
            if prev == "running" || prev == "suspended" || cancel_usage_pending {
                let mut ug = conn.prepare(
                    "UPDATE run_groups
                     SET runs_active = MAX(0, runs_active - ?6),
                         tokens_used = tokens_used + ?1,
                         cost_used_usd = cost_used_usd + ?2,
                         updated_at = ?3
                     WHERE tenant_id = ?4 AND group_id = ?5",
                )?;
                ug.bind_i64(1, cmd.tokens_used as i64)?;
                ug.bind_f64(2, cmd.cost_used_usd)?;
                ug.bind_i64(3, cmd.now_ms as i64)?;
                ug.bind_text(4, &cmd.tenant_id)?;
                ug.bind_text(5, &gid)?;
                ug.bind_i64(6, i64::from(admitted && !cancel_usage_pending))?;
                ug.step_done()?;
            }
        }

        ack_inbox_tx(
            &conn,
            &cmd.tenant_id,
            cmd.lease.as_ref(),
            &cmd.acked_inbox_ids,
            cmd.now_ms,
        )?;

        for ev in &cmd.follow_up_inbox_events {
            if ev.tenant_id != cmd.tenant_id {
                return Err(RuntimeError::InvalidInput(
                    "follow_up_inbox_events tenant_id mismatch".into(),
                ));
            }
            insert_inbox_event_tx(&conn, ev)?;
        }

        if let Some(ref lease) = cmd.lease {
            release_lease_tx(
                &conn,
                &lease.tenant_id,
                &lease.agent_id,
                lease.generation,
                cmd.now_ms,
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    fn save_run_checkpoint(&self, cmd: SaveRunCheckpointCmd) -> Result<(), RuntimeError> {
        let snap_plain = serde_json::to_vec(&cmd.snapshot)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        let snap_blob = self.codec.encode(&snap_plain)?;

        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }
        verify_run_write_tx(
            &conn,
            &cmd.tenant_id,
            &cmd.run_id,
            None,
            cmd.now_ms,
            false,
            cmd.owner_id.as_deref(),
        )?;
        if let Some(claim) = cmd
            .snapshot
            .config
            .host_metadata
            .as_ref()
            .and_then(|m| m.get("approval_claim"))
            .and_then(|v| v.as_str())
        {
            let mut q = conn.prepare(
                "SELECT agent_id, suspension_id, suspension_meta_json,
                        CASE WHEN suspension_timed_out THEN 0 ELSE suspension_expires_at END
                 FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2 AND status = 'suspended'",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            if q.step_row()? {
                let pending = ds_runtime::resolution::PendingApproval {
                    tenant_id: cmd.tenant_id.clone(),
                    run_id: cmd.run_id.clone(),
                    agent_id: q.col_text(0),
                    suspension_id: q.col_text(1),
                    kind: serde_json::from_str(&q.col_text(2))
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?,
                    expires_at_ms: q.col_opt_i64(3).map(|v| v as u64),
                };
                if !pending.can_commit(claim, cmd.now_ms) {
                    return Err(RuntimeError::RevisionConflict(
                        "stale approval checkpoint".into(),
                    ));
                }
            }
        }
        let mut up = conn.prepare(
            "INSERT INTO run_checkpoints(
                tenant_id, run_id, agent_id, tainted, snapshot_schema_ver, snapshot_blob,
                created_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(tenant_id, run_id) DO UPDATE SET
                tainted = CASE WHEN run_checkpoints.tainted != 0 OR excluded.tainted != 0 THEN 1 ELSE 0 END,
                snapshot_schema_ver = excluded.snapshot_schema_ver,
                snapshot_blob = excluded.snapshot_blob,
                updated_at = excluded.updated_at",
        )?;
        up.bind_text(1, &cmd.tenant_id)?;
        up.bind_text(2, &cmd.run_id)?;
        up.bind_text(3, &cmd.agent_id)?;
        up.bind_i64(4, i64::from(cmd.tainted))?;
        up.bind_i64(5, i64::from(cmd.snapshot.schema_version))?;
        up.bind_blob(6, &snap_blob)?;
        up.bind_i64(7, cmd.now_ms as i64)?;
        up.step_done()?;

        // A resumed run advancing to a new checkpoint consumes its prior suspension so it can
        // never be expired or re-consumed by poll_expired_suspensions, and preserves monotonic taint.
        let mut rs = conn.prepare(
            "UPDATE runs_and_suspensions
             SET status = CASE WHEN status = 'suspended' THEN 'running' ELSE status END,
                 suspension_expires_at = NULL,
                 delegation_resume_blob = NULL,
                 tainted = CASE WHEN tainted != 0 OR ?4 != 0 THEN 1 ELSE 0 END,
                 updated_at = ?1
             WHERE tenant_id = ?2 AND run_id = ?3",
        )?;
        rs.bind_i64(1, cmd.now_ms as i64)?;
        rs.bind_text(2, &cmd.tenant_id)?;
        rs.bind_text(3, &cmd.run_id)?;
        rs.bind_i64(4, i64::from(cmd.tainted))?;
        rs.step_done()?;

        tx.commit()?;
        Ok(())
    }

    fn load_run_checkpoint(
        &self,
        tenant_id: &str,
        run_id: &str,
    ) -> Result<Option<RunCheckpoint>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut q = conn.prepare(
            "SELECT agent_id, tainted, snapshot_blob, updated_at
             FROM run_checkpoints WHERE tenant_id = ?1 AND run_id = ?2",
        )?;
        q.bind_text(1, tenant_id)?;
        q.bind_text(2, run_id)?;
        if !q.step_row()? {
            return Ok(None);
        }
        let blob = q
            .col_opt_blob(2)
            .ok_or_else(|| RuntimeError::NotFound("run checkpoint missing snapshot_blob".into()))?;
        let plain = self.codec.decode(&blob)?;
        let snapshot: KernelSnapshot = serde_json::from_slice(&plain)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        Ok(Some(RunCheckpoint {
            tenant_id: tenant_id.to_string(),
            run_id: run_id.to_string(),
            agent_id: q.col_text(0),
            tainted: q.col_i64(1) != 0,
            snapshot,
            saved_at_ms: q.col_i64(3) as u64,
        }))
    }

    fn append_decision(
        &self,
        event: ds_runtime::model_archive::DecisionEvent,
    ) -> Result<(), RuntimeError> {
        self.append_archive_event(event)
    }

    fn list_archives(
        &self,
        tenant_id: &str,
        agent_id: &str,
        after_run_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<String>, RuntimeError> {
        if !(1..=1000).contains(&limit) {
            return Err(RuntimeError::InvalidInput(
                "invalid_archive_limit: expected 1 to 1000".into(),
            ));
        }
        let conn = self.lock_conn()?;
        let mut q = conn.prepare(
            "SELECT run_id FROM decision_heads WHERE tenant_id = ?1 AND agent_id = ?2
             AND run_id > ?3 ORDER BY run_id LIMIT ?4",
        )?;
        q.bind_text(1, tenant_id)?;
        q.bind_text(2, agent_id)?;
        q.bind_text(3, after_run_id.unwrap_or(""))?;
        q.bind_i64(4, i64::from(limit))?;
        let mut ids = Vec::new();
        while q.step_row()? {
            ids.push(q.col_text(0));
        }
        Ok(ids)
    }

    fn load_decision_trace(
        &self,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Option<ds_runtime::model_archive::DecisionTrace>, RuntimeError> {
        self.read_archive(tenant_id, agent_id, run_id)
    }

    fn enqueue_outbox(&self, cmd: EnqueueOutboxCmd) -> Result<OutboxEnqueueResult, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        let is_dup = if let Some(ref dk) = cmd.dedupe_key {
            let since = cmd.now_ms.saturating_sub(cmd.policy.dedupe_window_ms);
            let mut q = conn.prepare(
                "SELECT COUNT(*) FROM outbox_messages
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND dedupe_key = ?3
                   AND status IN ('queued', 'sending', 'batched', 'sent') AND created_at >= ?4",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_text(3, dk)?;
            q.bind_i64(4, since as i64)?;
            q.step_row()?;
            q.col_i64(0) > 0
        } else {
            false
        };

        let hour_since = cmd.now_ms.saturating_sub(3_600 * 1000);
        let day_since = cmd.now_ms.saturating_sub(24 * 3_600 * 1000);

        let sent_hour = {
            let mut q = conn.prepare(
                "SELECT COUNT(*) FROM outbox_messages
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND priority != 'critical'
                   AND status IN ('queued', 'sending', 'sent') AND created_at >= ?3",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_i64(3, hour_since as i64)?;
            q.step_row()?;
            q.col_i64(0) as u32
        };

        let sent_day = {
            let mut q = conn.prepare(
                "SELECT COUNT(*) FROM outbox_messages
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND priority != 'critical'
                   AND status IN ('queued', 'sending', 'sent') AND created_at >= ?3",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_i64(3, day_since as i64)?;
            q.step_row()?;
            q.col_i64(0) as u32
        };

        let OutboxDecision {
            status,
            suppression_reason,
            batch_key,
            not_before_ms,
        } = decide_outbox(&OutboxDecisionInput {
            priority: cmd.priority,
            now_ms: cmd.now_ms,
            policy: cmd.policy.clone(),
            is_duplicate_in_window: is_dup,
            sent_or_queued_last_hour: sent_hour,
            sent_or_queued_last_day: sent_day,
            batch_key: cmd.batch_key.clone(),
        });

        let msg_id = uuid::Uuid::new_v4().to_string();
        let meta_str = match cmd.metadata_json {
            Some(ref m) => Some(
                serde_json::to_string(m).map_err(|e| RuntimeError::Serialization(e.to_string()))?,
            ),
            None => None,
        };

        let mut ins = conn.prepare(
            "INSERT INTO outbox_messages(
                id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
                subject, body, metadata_json, status, suppression_reason, not_before, created_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        )?;
        ins.bind_text(1, &msg_id)?;
        ins.bind_text(2, &cmd.tenant_id)?;
        ins.bind_text(3, &cmd.agent_id)?;
        ins.bind_opt_text(4, cmd.run_id.as_deref())?;
        ins.bind_text(5, &cmd.channel)?;
        ins.bind_text(6, cmd.priority.as_str())?;
        ins.bind_opt_text(7, cmd.dedupe_key.as_deref())?;
        ins.bind_opt_text(8, batch_key.as_deref())?;
        ins.bind_text(9, &cmd.subject)?;
        ins.bind_text(10, &cmd.body)?;
        ins.bind_opt_text(11, meta_str.as_deref())?;
        ins.bind_text(12, &status)?;
        ins.bind_opt_text(13, suppression_reason.as_deref())?;
        ins.bind_i64(14, not_before_ms as i64)?;
        ins.bind_i64(15, cmd.now_ms as i64)?;
        ins.step_done()?;

        insert_audit_tx(
            &conn,
            &AuditEventInput {
                tenant_id: cmd.tenant_id,
                agent_id: cmd.agent_id,
                run_id: cmd.run_id,
                group_id: None,
                ts_ms: cmd.now_ms,
                category: "outbox".into(),
                kind: format!("outbox_{status}"),
                payload_json: serde_json::json!({
                    "message_id": msg_id,
                    "channel": cmd.channel,
                    "suppression_reason": suppression_reason,
                    "not_before_ms": not_before_ms,
                }),
            },
        )?;

        tx.commit()?;
        Ok(OutboxEnqueueResult {
            message_id: msg_id,
            status,
            suppression_reason,
            not_before_ms,
        })
    }

    fn claim_due_outbox(
        &self,
        cmd: ClaimOutboxCmd,
    ) -> Result<Vec<OutboxMessageRecord>, RuntimeError> {
        let claim_until = delivery::claim_deadline(cmd.now_ms, cmd.claim_ttl_ms)?;
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        // A `queued` row is due at `not_before`; a `sending` row keeps its claim expiry in
        // `not_before`, so a claim whose deliverer died becomes claimable again here.
        let mut claimed = Vec::new();
        {
            let mut sel = conn.prepare(
                "SELECT id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
                        subject, metadata_json, body, status, suppression_reason, not_before,
                        attempts, created_at, sent_at
                 FROM outbox_messages
                 WHERE tenant_id = ?1 AND agent_id = ?2
                   AND status IN ('queued', 'sending') AND not_before <= ?3
                 ORDER BY created_at ASC, rowid ASC
                 LIMIT ?4",
            )?;
            sel.bind_text(1, &cmd.tenant_id)?;
            sel.bind_text(2, &cmd.agent_id)?;
            sel.bind_i64(3, cmd.now_ms as i64)?;
            sel.bind_i64(4, cmd.limit as i64)?;
            while sel.step_row()? {
                claimed.push(read_outbox_row(&sel)?);
            }
        }

        for msg in &mut claimed {
            let mut upd = conn.prepare(
                "UPDATE outbox_messages SET status = 'sending', not_before = ?1
                 WHERE tenant_id = ?2 AND id = ?3",
            )?;
            upd.bind_i64(1, claim_until as i64)?;
            upd.bind_text(2, &cmd.tenant_id)?;
            upd.bind_text(3, &msg.id)?;
            upd.step_done()?;
            msg.status = "sending".into();
            msg.not_before_ms = claim_until;
        }
        tx.commit()?;
        Ok(claimed)
    }

    fn mark_outbox_delivered(&self, cmd: MarkOutboxDeliveredCmd) -> Result<(), RuntimeError> {
        self.mark_outbox_delivered_fenced(delivery::Receipt { cmd, claim: None })
    }

    fn mark_outbox_delivered_fenced(
        &self,
        receipt: delivery::Receipt<MarkOutboxDeliveredCmd>,
    ) -> Result<(), RuntimeError> {
        let delivery::Receipt { cmd, claim } = receipt;
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let Some(SentSummary {
            agent_id,
            channel,
            subject,
            dedupe_key,
            run_id,
        }) = check_receipt_tx(
            &conn,
            &cmd.tenant_id,
            &cmd.message_id,
            claim.as_ref(),
            false,
            cmd.now_ms,
        )?
        else {
            tx.commit()?;
            return Ok(());
        };

        {
            let mut upd = conn.prepare(
                "UPDATE outbox_messages
                 SET status = 'sent', sent_at = ?1, attempts = attempts + 1
                 WHERE tenant_id = ?2 AND id = ?3",
            )?;
            upd.bind_i64(1, cmd.now_ms as i64)?;
            upd.bind_text(2, &cmd.tenant_id)?;
            upd.bind_text(3, &cmd.message_id)?;
            upd.step_done()?;
        }

        // Automatically record sent communication summary into `comms_history` memory slot
        let day = day_key_utc(cmd.now_ms);
        let mem_name = format!("comms-{day}");
        let mem_id = format!("comms-{day}");
        let line = format!(
            "- [{}][{}] {}",
            channel,
            dedupe_key.as_deref().unwrap_or("-"),
            subject
        );

        let existing_body: Option<String> = {
            let mut mq = conn.prepare(
                "SELECT body_markdown FROM memory_documents
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND slot = 'comms_history' AND name = ?3 AND deleted_at IS NULL",
            )?;
            mq.bind_text(1, &cmd.tenant_id)?;
            mq.bind_text(2, &agent_id)?;
            mq.bind_text(3, &mem_name)?;
            if mq.step_row()? {
                Some(mq.col_text(0))
            } else {
                None
            }
        };

        let new_body = match existing_body {
            Some(prev) if !prev.is_empty() => format!("{prev}\n{line}"),
            _ => line,
        };
        let summary = format!("Outbound notifications sent on {day}");

        {
            let mut mu = conn.prepare(
                "INSERT INTO memory_documents(
                    tenant_id, agent_id, id, slot, name, summary, body_markdown,
                    revision, pinned, source_run_id, updated_by, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, 'comms_history', ?4, ?5, ?6, 1, 0, ?7, 'outbox', ?8, ?8)
                 ON CONFLICT(tenant_id, agent_id, slot, name) DO UPDATE SET
                    summary = excluded.summary,
                    body_markdown = excluded.body_markdown,
                    revision = memory_documents.revision + 1,
                    updated_by = 'outbox',
                    updated_at = excluded.updated_at,
                    deleted_at = NULL",
            )?;
            mu.bind_text(1, &cmd.tenant_id)?;
            mu.bind_text(2, &agent_id)?;
            mu.bind_text(3, &mem_id)?;
            mu.bind_text(4, &mem_name)?;
            mu.bind_text(5, &summary)?;
            mu.bind_text(6, &new_body)?;
            mu.bind_opt_text(7, run_id.as_deref())?;
            mu.bind_i64(8, cmd.now_ms as i64)?;
            mu.step_done()?;
        }

        insert_audit_tx(
            &conn,
            &AuditEventInput {
                tenant_id: cmd.tenant_id,
                agent_id,
                run_id,
                group_id: None,
                ts_ms: cmd.now_ms,
                category: "outbox".into(),
                kind: "outbox_sent".into(),
                payload_json: serde_json::json!({ "message_id": cmd.message_id }),
            },
        )?;

        tx.commit()?;
        Ok(())
    }

    fn mark_outbox_failed(&self, cmd: MarkOutboxFailedCmd) -> Result<(), RuntimeError> {
        self.mark_outbox_failed_fenced(delivery::Receipt { cmd, claim: None })
    }

    fn mark_outbox_failed_fenced(
        &self,
        receipt: delivery::Receipt<MarkOutboxFailedCmd>,
    ) -> Result<(), RuntimeError> {
        let delivery::Receipt { cmd, claim } = receipt;
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if check_receipt_tx(
            &conn,
            &cmd.tenant_id,
            &cmd.message_id,
            claim.as_ref(),
            true,
            cmd.now_ms,
        )?
        .is_none()
        {
            tx.commit()?;
            return Ok(());
        }
        let next_at = cmd.now_ms.saturating_add(cmd.retry_after_ms);
        let mut upd = conn.prepare(
            "UPDATE outbox_messages
             SET status = 'queued', attempts = attempts + 1, not_before = ?1
             WHERE tenant_id = ?2 AND id = ?3 AND status IN ('queued', 'sending')",
        )?;
        upd.bind_i64(1, next_at as i64)?;
        upd.bind_text(2, &cmd.tenant_id)?;
        upd.bind_text(3, &cmd.message_id)?;
        upd.step_done()?;
        tx.commit()?;
        Ok(())
    }

    fn list_outbox(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<OutboxMessageRecord>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT id, tenant_id, agent_id, run_id, channel, priority, dedupe_key, batch_key,
                    subject, metadata_json, body, status, suppression_reason, not_before,
                    attempts, created_at, sent_at
             FROM outbox_messages WHERE tenant_id = ?1 AND agent_id = ?2
             ORDER BY created_at ASC, rowid ASC",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        let mut out = Vec::new();
        while sel.step_row()? {
            out.push(read_outbox_row(&sel)?);
        }
        Ok(out)
    }

    fn upsert_memory(&self, cmd: UpsertMemoryCmd) -> Result<MemoryDocument, RuntimeError> {
        self.upsert_memory_fenced(ds_runtime::memory::Write {
            cmd,
            owner_id: None,
        })
    }

    fn upsert_memory_fenced(
        &self,
        write: ds_runtime::memory::Write,
    ) -> Result<MemoryDocument, RuntimeError> {
        let ds_runtime::memory::Write { cmd, owner_id } = write;
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            if lease.tenant_id != cmd.tenant_id || lease.agent_id != cmd.agent_id {
                return Err(RuntimeError::FencingRejected(
                    "memory lease scope mismatch".into(),
                ));
            }
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }
        if cmd.updated_by == "model" || owner_id.is_some() {
            if let Some(run_id) = cmd.source_run_id.as_deref() {
                check_dispatch_tx(
                    &conn,
                    &cmd.tenant_id,
                    run_id,
                    owner_id.as_deref(),
                    cmd.now_ms,
                    Some(&cmd.agent_id),
                )?;
            } else {
                verify_child_owner(None, owner_id.as_deref())?;
            }
        }

        let existing = {
            let mut q = conn.prepare(
                "SELECT id, revision, pinned, updated_by FROM memory_documents
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND slot = ?3 AND name = ?4 AND deleted_at IS NULL",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_text(3, cmd.slot.as_str())?;
            q.bind_text(4, &cmd.name)?;
            if q.step_row()? {
                Some((
                    q.col_text(0),
                    q.col_i64(1) as u64,
                    q.col_i64(2) != 0,
                    q.col_text(3),
                ))
            } else {
                None
            }
        };

        ds_runtime::memory::WriteCheck {
            model: cmd.updated_by == "model",
            slot: cmd.slot,
            pinned: cmd.pinned,
            current_pinned: existing.as_ref().is_some_and(|row| row.2),
            current_updated_by: existing.as_ref().map(|row| row.3.clone()),
            current_revision: existing.as_ref().map(|row| row.1),
            expected_revision: cmd.expected_revision,
        }
        .validate()?;

        let doc_id = existing
            .map(|(id, ..)| id)
            .unwrap_or_else(|| format!("{}-{}", cmd.slot.as_str(), cmd.name));

        let mut up = conn.prepare(
            "INSERT INTO memory_documents(
                tenant_id, agent_id, id, slot, name, summary, body_markdown,
                revision, pinned, source_run_id, updated_by, created_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10, ?11, ?11)
             ON CONFLICT(tenant_id, agent_id, slot, name) DO UPDATE SET
                summary = excluded.summary,
                body_markdown = excluded.body_markdown,
                revision = memory_documents.revision + 1,
                pinned = excluded.pinned,
                source_run_id = excluded.source_run_id,
                updated_by = excluded.updated_by,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
        )?;
        up.bind_text(1, &cmd.tenant_id)?;
        up.bind_text(2, &cmd.agent_id)?;
        up.bind_text(3, &doc_id)?;
        up.bind_text(4, cmd.slot.as_str())?;
        up.bind_text(5, &cmd.name)?;
        up.bind_text(6, &cmd.summary)?;
        up.bind_text(7, &cmd.body_markdown)?;
        up.bind_i64(8, i64::from(cmd.pinned))?;
        up.bind_opt_text(9, cmd.source_run_id.as_deref())?;
        up.bind_text(10, &cmd.updated_by)?;
        up.bind_i64(11, cmd.now_ms as i64)?;
        up.step_done()?;

        let mut sel = conn.prepare(
            "SELECT tenant_id, agent_id, id, slot, name, summary, body_markdown,
                    revision, pinned, source_run_id, updated_by, created_at, updated_at
             FROM memory_documents
             WHERE tenant_id = ?1 AND agent_id = ?2 AND slot = ?3 AND name = ?4",
        )?;
        sel.bind_text(1, &cmd.tenant_id)?;
        sel.bind_text(2, &cmd.agent_id)?;
        sel.bind_text(3, cmd.slot.as_str())?;
        sel.bind_text(4, &cmd.name)?;
        sel.step_row()?;
        let doc = read_memory_row(&sel)?;
        tx.commit()?;
        Ok(doc)
    }

    fn get_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        record_id: &str,
    ) -> Result<Option<MemoryDocument>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT tenant_id, agent_id, id, slot, name, summary, body_markdown,
                    revision, pinned, source_run_id, updated_by, created_at, updated_at
             FROM memory_documents
             WHERE tenant_id = ?1 AND agent_id = ?2 AND id = ?3 AND deleted_at IS NULL",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        sel.bind_text(3, record_id)?;
        if sel.step_row()? {
            Ok(Some(read_memory_row(&sel)?))
        } else {
            Ok(None)
        }
    }

    fn list_memory_index(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<MemoryIndexEntry>, RuntimeError> {
        let docs = self.list_memory_documents(tenant_id, agent_id, None)?;
        Ok(docs.into_iter().map(|d| d.to_index_entry()).collect())
    }

    fn search_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<MemoryDocument>, RuntimeError> {
        let conn = self.lock_conn()?;
        let pattern = format!("%{}%", query.to_lowercase());
        let mut sel = conn.prepare(
            "SELECT tenant_id, agent_id, id, slot, name, summary, body_markdown,
                    revision, pinned, source_run_id, updated_by, created_at, updated_at
             FROM memory_documents
             WHERE tenant_id = ?1 AND agent_id = ?2 AND deleted_at IS NULL
               AND (LOWER(name) LIKE ?3 OR LOWER(summary) LIKE ?3 OR LOWER(body_markdown) LIKE ?3)
             ORDER BY pinned DESC, updated_at DESC, name ASC
             LIMIT ?4",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        sel.bind_text(3, &pattern)?;
        sel.bind_i64(4, top_k as i64)?;
        let mut out = Vec::new();
        while sel.step_row()? {
            out.push(read_memory_row(&sel)?);
        }
        Ok(out)
    }

    fn list_memory_documents(
        &self,
        tenant_id: &str,
        agent_id: &str,
        slot: Option<MemorySlot>,
    ) -> Result<Vec<MemoryDocument>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        if let Some(s) = slot {
            let mut sel = conn.prepare(
                "SELECT tenant_id, agent_id, id, slot, name, summary, body_markdown,
                        revision, pinned, source_run_id, updated_by, created_at, updated_at
                 FROM memory_documents
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND slot = ?3 AND deleted_at IS NULL
                 ORDER BY pinned DESC, updated_at DESC, name ASC",
            )?;
            sel.bind_text(1, tenant_id)?;
            sel.bind_text(2, agent_id)?;
            sel.bind_text(3, s.as_str())?;
            while sel.step_row()? {
                out.push(read_memory_row(&sel)?);
            }
        } else {
            let mut sel = conn.prepare(
                "SELECT tenant_id, agent_id, id, slot, name, summary, body_markdown,
                        revision, pinned, source_run_id, updated_by, created_at, updated_at
                 FROM memory_documents
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND deleted_at IS NULL
                 ORDER BY slot ASC, pinned DESC, updated_at DESC, name ASC",
            )?;
            sel.bind_text(1, tenant_id)?;
            sel.bind_text(2, agent_id)?;
            while sel.step_row()? {
                out.push(read_memory_row(&sel)?);
            }
        }
        Ok(out)
    }

    fn upsert_skill(&self, cmd: UpsertSkillCmd) -> Result<SkillDocument, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let tools_json = serde_json::to_string(&cmd.allowed_tools)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        let sha = sha256_hex(cmd.body_markdown.as_bytes());

        let mut up = conn.prepare(
            "INSERT INTO skill_documents(
                tenant_id, scope_id, name, description, when_to_use, allowed_tools_json,
                lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11)
             ON CONFLICT(tenant_id, scope_id, name) DO UPDATE SET
                description = excluded.description,
                when_to_use = excluded.when_to_use,
                allowed_tools_json = excluded.allowed_tools_json,
                lease_turns = excluded.lease_turns,
                body_markdown = excluded.body_markdown,
                content_sha256 = excluded.content_sha256,
                revision = skill_documents.revision + 1,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at",
        )?;
        up.bind_text(1, &cmd.tenant_id)?;
        up.bind_text(2, &cmd.scope_id)?;
        up.bind_text(3, &cmd.name)?;
        up.bind_text(4, &cmd.description)?;
        up.bind_opt_text(5, cmd.when_to_use.as_deref())?;
        up.bind_text(6, &tools_json)?;
        up.bind_i64(7, i64::from(cmd.lease_turns))?;
        up.bind_text(8, &cmd.body_markdown)?;
        up.bind_text(9, &sha)?;
        up.bind_i64(10, i64::from(cmd.enabled))?;
        up.bind_i64(11, cmd.now_ms as i64)?;
        up.step_done()?;

        let mut sel = conn.prepare(
            "SELECT tenant_id, scope_id, name, description, when_to_use, allowed_tools_json,
                    lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
             FROM skill_documents WHERE tenant_id = ?1 AND scope_id = ?2 AND name = ?3",
        )?;
        sel.bind_text(1, &cmd.tenant_id)?;
        sel.bind_text(2, &cmd.scope_id)?;
        sel.bind_text(3, &cmd.name)?;
        sel.step_row()?;
        let doc = read_skill_row(&sel)?;
        tx.commit()?;
        Ok(doc)
    }

    fn list_skill_catalog(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<SkillMetadata>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT tenant_id, scope_id, name, description, when_to_use, allowed_tools_json,
                    lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
             FROM skill_documents
             WHERE tenant_id = ?1 AND scope_id IN ('*', ?2) AND enabled = 1
             ORDER BY CASE WHEN scope_id = '*' THEN 0 ELSE 1 END ASC, name ASC",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        let mut by_name = std::collections::BTreeMap::new();
        while sel.step_row()? {
            let doc = read_skill_row(&sel)?;
            by_name.insert(doc.name.clone(), doc.to_metadata());
        }
        Ok(by_name.into_values().collect())
    }

    fn get_skill_body(
        &self,
        tenant_id: &str,
        agent_id: &str,
        skill_name: &str,
    ) -> Result<Option<SkillDocument>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT tenant_id, scope_id, name, description, when_to_use, allowed_tools_json,
                    lease_turns, body_markdown, content_sha256, revision, enabled, updated_at
             FROM skill_documents
             WHERE tenant_id = ?1 AND scope_id IN (?2, '*') AND name = ?3 AND enabled = 1
             ORDER BY CASE WHEN scope_id = ?2 THEN 0 ELSE 1 END ASC
             LIMIT 1",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        sel.bind_text(3, skill_name)?;
        if sel.step_row()? {
            Ok(Some(read_skill_row(&sel)?))
        } else {
            Ok(None)
        }
    }

    fn append_audit(&self, event: AuditEventInput) -> Result<i64, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        let seq = insert_audit_tx(&conn, &event)?;
        tx.commit()?;
        Ok(seq)
    }

    fn list_audit(
        &self,
        tenant_id: &str,
        agent_id: &str,
        since_seq: i64,
        limit: usize,
    ) -> Result<Vec<AuditEventRecord>, RuntimeError> {
        let conn = self.lock_conn()?;
        let mut sel = conn.prepare(
            "SELECT seq, tenant_id, agent_id, run_id, group_id, ts, category, kind, payload_json
             FROM audit_events
             WHERE tenant_id = ?1 AND agent_id = ?2 AND seq > ?3
             ORDER BY seq ASC
             LIMIT ?4",
        )?;
        sel.bind_text(1, tenant_id)?;
        sel.bind_text(2, agent_id)?;
        sel.bind_i64(3, since_seq)?;
        sel.bind_i64(4, limit as i64)?;
        let mut out = Vec::new();
        while sel.step_row()? {
            let payload_str = sel.col_text(8);
            let payload_json: serde_json::Value = serde_json::from_str(&payload_str)
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            out.push(AuditEventRecord {
                seq: sel.col_i64(0),
                tenant_id: sel.col_text(1),
                agent_id: sel.col_text(2),
                run_id: sel.col_opt_text(3),
                group_id: sel.col_opt_text(4),
                ts_ms: sel.col_i64(5) as u64,
                category: sel.col_text(6),
                kind: sel.col_text(7),
                payload_json,
            });
        }
        Ok(out)
    }
}
