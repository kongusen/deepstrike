use std::sync::{Arc, Mutex};

use ds_kernel::{KernelSnapshot, MemoryIndexEntry, SkillMetadata, SuspensionKind};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use crate::schema::{MIGRATION_V1_SQL, SCHEMA_VERSION};
use crate::sqlite_ffi::{SqliteConn, SqliteStmt};
use ds_runtime::codec::{NoopCodec, StorageCodec};
use ds_runtime::cron::next_fire_after;
use ds_runtime::host_plan::resolve_inbox_trigger_trust;
use ds_runtime::outbox::{OutboxDecision, OutboxDecisionInput, decide_outbox};
use ds_runtime::store::AgentStore;
use ds_runtime::types::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, AuditEventRecord, BeginToolEffectCmd,
    BeginToolEffectOutcome, ClaimOutboxCmd, ClaimReadyWakeupCmd, ClaimWakeupCmd,
    CommitSuspensionCmd, CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd,
    DEFAULT_MAX_COALESCED_BYTES, DEFAULT_MAX_COALESCED_EVENTS, DEFAULT_MAX_COALESCED_TOKENS,
    EnqueueOutboxCmd, ExpiredSuspension, FinishToolEffectCmd, FiredTimer, GroupSlotOutcome,
    InboxEventRecord, LeaseToken, ListToolEffectsCmd, LoadedSuspension, MarkOutboxDeliveredCmd,
    MarkOutboxFailedCmd, MemoryDocument, MemorySlot, MissedPolicy, NackWakeupCmd,
    OutboxEnqueueResult, OutboxMessageRecord, OutboxPriority, PushInboxCmd, PushInboxResult,
    RenewLeaseCmd, RunCheckpoint, RunGroupRecord, RuntimeError, SaveRunCheckpointCmd,
    SkillDocument, TimerKind, TimerLimits, TimerRecord, ToolEffectRecord, ToolEffectStatus,
    UpsertMemoryCmd, UpsertSkillCmd, UpsertTimerCmd, WakeupBatch,
};

pub struct SqliteAgentStore {
    conn: Mutex<SqliteConn>,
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
            let mut has_trigger_trust = false;
            let mut info = conn.prepare("PRAGMA table_info(inbox_events)")?;
            while info.step_row()? {
                if info.col_text(1) == "trigger_trust" {
                    has_trigger_trust = true;
                    break;
                }
            }
            if !has_trigger_trust {
                conn.execute_batch("ALTER TABLE inbox_events ADD COLUMN trigger_trust TEXT")?;
            }
        }
        {
            let tx = conn.begin_immediate()?;
            let mut stmt = conn.prepare(
                "INSERT INTO schema_migrations(version, applied_at) VALUES(?1, ?2) ON CONFLICT(version) DO NOTHING",
            )?;
            stmt.bind_i64(1, SCHEMA_VERSION)?;
            stmt.bind_i64(2, 0)?;
            stmt.step_done()?;
            tx.commit()?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
            codec: Arc::new(NoopCodec),
            timer_limits: TimerLimits::default(),
        })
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
                "UPDATE runs_and_suspensions SET suspension_expires_at = NULL, updated_at = ?1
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

    fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, SqliteConn>, RuntimeError> {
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

impl AgentStore for SqliteAgentStore {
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
            if max_events > 1 {
                let primary_json = serde_json::to_string(&primary.payload_json)
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                let mut used_bytes = primary_json.len();
                let mut used_tokens = ds_kernel::count_tokens(&primary_json) as usize;

                let mut csel = conn.prepare(
                    "SELECT id, tenant_id, agent_id, source, kind, dedupe_key, coalesce_key,
                            payload_json, priority, status, attempts, max_attempts, available_at,
                            created_at, trigger_trust
                     FROM inbox_events
                     WHERE tenant_id = ?1 AND agent_id = ?2 AND status = 'pending'
                       AND coalesce_key = ?3 AND available_at <= ?4 AND id != ?5
                     ORDER BY created_at ASC, rowid ASC
                     LIMIT ?6",
                )?;
                csel.bind_text(1, &cmd.tenant_id)?;
                csel.bind_text(2, &cmd.agent_id)?;
                csel.bind_text(3, ck)?;
                csel.bind_i64(4, cmd.now_ms as i64)?;
                csel.bind_text(5, &primary.id)?;
                csel.bind_i64(6, (max_events - 1) as i64)?;
                while csel.step_row()? {
                    let item = read_inbox_row(&csel)?;
                    let item_json = serde_json::to_string(&item.payload_json)
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                    let item_bytes = item_json.len();
                    let item_tokens = ds_kernel::count_tokens(&item_json) as usize;
                    if used_bytes.saturating_add(item_bytes) > max_bytes
                        || used_tokens.saturating_add(item_tokens) > max_tokens
                    {
                        break;
                    }
                    used_bytes = used_bytes.saturating_add(item_bytes);
                    used_tokens = used_tokens.saturating_add(item_tokens);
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
                 SET status = 'claimed', claim_generation = ?1, attempts = attempts + 1
                 WHERE id = ?2 AND tenant_id = ?3",
            )?;
            upd.bind_i64(1, new_gen as i64)?;
            upd.bind_text(2, id)?;
            upd.bind_text(3, &cmd.tenant_id)?;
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

        for id in &cmd.event_ids {
            let mut upd = conn.prepare(
                "UPDATE inbox_events
                 SET status = 'done', processed_at = ?1
                 WHERE id = ?2 AND tenant_id = ?3 AND agent_id = ?4 AND claim_generation = ?5",
            )?;
            upd.bind_i64(1, cmd.now_ms as i64)?;
            upd.bind_text(2, id)?;
            upd.bind_text(3, &cmd.lease.tenant_id)?;
            upd.bind_text(4, &cmd.lease.agent_id)?;
            upd.bind_i64(5, cmd.lease.generation as i64)?;
            upd.step_done()?;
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

    fn nack_wakeup(&self, cmd: NackWakeupCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        verify_lease_tx(&conn, &cmd.lease, cmd.now_ms)?;

        let next_avail = cmd.now_ms.saturating_add(cmd.retry_after_ms);
        for id in &cmd.event_ids {
            let mut q = conn.prepare(
                "SELECT attempts, max_attempts FROM inbox_events WHERE id = ?1 AND tenant_id = ?2",
            )?;
            q.bind_text(1, id)?;
            q.bind_text(2, &cmd.lease.tenant_id)?;
            if q.step_row()? {
                let attempts = q.col_i64(0) as u32;
                let max_attempts = q.col_i64(1) as u32;
                if attempts >= max_attempts {
                    let mut dead = conn.prepare(
                        "UPDATE inbox_events
                         SET status = 'dead', processed_at = ?1, last_error = ?2
                         WHERE id = ?3 AND tenant_id = ?4 AND claim_generation = ?5",
                    )?;
                    dead.bind_i64(1, cmd.now_ms as i64)?;
                    dead.bind_text(2, &cmd.error)?;
                    dead.bind_text(3, id)?;
                    dead.bind_text(4, &cmd.lease.tenant_id)?;
                    dead.bind_i64(5, cmd.lease.generation as i64)?;
                    dead.step_done()?;
                } else {
                    let mut ret = conn.prepare(
                        "UPDATE inbox_events
                         SET status = 'pending', claim_generation = NULL, available_at = ?1, last_error = ?2
                         WHERE id = ?3 AND tenant_id = ?4 AND claim_generation = ?5",
                    )?;
                    ret.bind_i64(1, next_avail as i64)?;
                    ret.bind_text(2, &cmd.error)?;
                    ret.bind_text(3, id)?;
                    ret.bind_text(4, &cmd.lease.tenant_id)?;
                    ret.bind_i64(5, cmd.lease.generation as i64)?;
                    ret.step_done()?;
                }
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

        let next_fire_at_ms = match cmd.kind {
            TimerKind::Followup => {
                let target = cmd.next_fire_at_ms.ok_or_else(|| {
                    RuntimeError::InvalidInput("followup timer requires next_fire_at_ms".into())
                })?;
                if cmd.created_by == "model" {
                    let delay = target.saturating_sub(cmd.now_ms);
                    if delay < self.timer_limits.min_followup_delay_ms {
                        return Err(RuntimeError::QuotaExceeded(format!(
                            "followup delay {delay}ms < minimum {}ms",
                            self.timer_limits.min_followup_delay_ms
                        )));
                    }
                    let mut cnt = conn.prepare(
                        "SELECT COUNT(*) FROM timers
                         WHERE tenant_id = ?1 AND agent_id = ?2 AND kind = 'followup'
                           AND enabled = 1 AND name != ?3",
                    )?;
                    cnt.bind_text(1, &cmd.tenant_id)?;
                    cnt.bind_text(2, &cmd.agent_id)?;
                    cnt.bind_text(3, &cmd.name)?;
                    cnt.step_row()?;
                    let active = cnt.col_i64(0) as u32;
                    if active >= self.timer_limits.max_active_followups {
                        return Err(RuntimeError::QuotaExceeded(format!(
                            "active followups ({active}) reached limit {}",
                            self.timer_limits.max_active_followups
                        )));
                    }
                }
                target
            }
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
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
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
        {
            let conn = self.lock_conn()?;
            let tx = conn.begin_immediate()?;
            let mut ins = conn.prepare(
                "INSERT INTO run_groups(
                    tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
                    max_spawn_depth, max_total_tokens, max_total_cost_usd, tainted, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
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
        let mut q = conn.prepare(
            "SELECT tenant_id, group_id, root_agent_id, status, max_total_runs, max_concurrent,
                    max_spawn_depth, max_total_tokens, max_total_cost_usd, runs_started,
                    runs_active, tokens_used, cost_used_usd, tainted, cancel_reason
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
        }))
    }

    fn acquire_group_slot(
        &self,
        cmd: AcquireGroupSlotCmd,
    ) -> Result<GroupSlotOutcome, RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        // Check Step Memoization FIRST (0-cost hit if already completed)
        if let (Some(mk), Some(dig)) = (cmd.step_memo_key.as_deref(), cmd.input_digest.as_deref()) {
            let mut m = conn.prepare(
                "SELECT output_json FROM runs_and_suspensions
                 WHERE tenant_id = ?1 AND group_id = ?2 AND step_memo_key = ?3
                   AND input_digest = ?4 AND status = 'completed'
                 LIMIT 1",
            )?;
            m.bind_text(1, &cmd.tenant_id)?;
            m.bind_text(2, &cmd.group_id)?;
            m.bind_text(3, mk)?;
            m.bind_text(4, dig)?;
            if m.step_row()? {
                let raw = m.col_opt_text(0).unwrap_or_else(|| "null".into());
                let output_json: serde_json::Value = serde_json::from_str(&raw)
                    .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
                tx.commit()?;
                return Ok(GroupSlotOutcome::MemoHit { output_json });
            }
        }

        // Load and enforce RunGroup quotas
        let (
            status,
            max_total_runs,
            max_concurrent,
            max_spawn_depth,
            max_total_tokens,
            max_total_cost_usd,
            runs_started,
            runs_active,
            tokens_used,
            cost_used_usd,
            group_tainted,
        ) = {
            let mut g = conn.prepare(
                "SELECT status, max_total_runs, max_concurrent, max_spawn_depth, max_total_tokens,
                        max_total_cost_usd, runs_started, runs_active, tokens_used, cost_used_usd, tainted
                 FROM run_groups WHERE tenant_id = ?1 AND group_id = ?2",
            )?;
            g.bind_text(1, &cmd.tenant_id)?;
            g.bind_text(2, &cmd.group_id)?;
            if !g.step_row()? {
                return Err(RuntimeError::NotFound(format!(
                    "run_group '{}' not found",
                    cmd.group_id
                )));
            }
            (
                g.col_text(0),
                g.col_opt_i64(1).map(|v| v as u32),
                g.col_i64(2) as u32,
                g.col_i64(3) as u32,
                g.col_opt_i64(4).map(|v| v as u64),
                if g.col_is_null(5) {
                    None
                } else {
                    Some(g.col_f64(5))
                },
                g.col_i64(6) as u32,
                g.col_i64(7) as u32,
                g.col_i64(8) as u64,
                g.col_f64(9),
                g.col_i64(10) != 0,
            )
        };

        if status != "active" {
            return Err(RuntimeError::QuotaExceeded(format!(
                "run_group '{}' is '{status}'",
                cmd.group_id
            )));
        }
        if cmd.spawn_depth > max_spawn_depth {
            return Err(RuntimeError::QuotaExceeded(format!(
                "spawn_depth {} exceeds max_spawn_depth {max_spawn_depth}",
                cmd.spawn_depth
            )));
        }
        if runs_active >= max_concurrent {
            return Err(RuntimeError::QuotaExceeded(format!(
                "active runs {runs_active} reached max_concurrent {max_concurrent}"
            )));
        }
        if let Some(cap) = max_total_runs {
            if runs_started >= cap {
                return Err(RuntimeError::QuotaExceeded(format!(
                    "total runs {runs_started} reached max_total_runs {cap}"
                )));
            }
        }
        if let Some(tok_cap) = max_total_tokens {
            if tokens_used >= tok_cap {
                return Err(RuntimeError::QuotaExceeded(format!(
                    "tokens_used {tokens_used} reached max_total_tokens {tok_cap}"
                )));
            }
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
                    step_memo_key, input_digest, status, tainted, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'running', ?9, ?10, ?10)",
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
            ir.step_done()?;
        }

        tx.commit()?;
        Ok(GroupSlotOutcome::Admitted {
            tainted: effective_tainted,
        })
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
                 SET status = 'cancelled', updated_at = ?1
                 WHERE tenant_id = ?2 AND group_id = ?3 AND status IN ('running', 'suspended')",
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
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }
        let claim_gen = cmd.lease.as_ref().map(|l| l.generation as i64);
        {
            let mut ins = conn.prepare(
                "INSERT INTO tool_effect_journal(
                    tenant_id, run_id, call_id, tool_name, args_sha256, side_effect,
                    status, result_envelope_json, claim_generation, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 'intent', NULL, ?7, ?8, ?8)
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
            ins.step_done()?;
        }
        if conn.changes() > 0 {
            tx.commit()?;
            return Ok(BeginToolEffectOutcome::Proceed);
        }

        let (status, raw_env, tool_name, existing_args_sha256, started_at_ms) = {
            let mut q = conn.prepare(
                "SELECT status, result_envelope_json, tool_name, args_sha256, created_at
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
            )
        };

        if tool_name != cmd.tool_name || existing_args_sha256 != cmd.args_sha256 {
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
                let mut upd = conn.prepare(
                    "UPDATE tool_effect_journal
                     SET status = 'intent', result_envelope_json = NULL, claim_generation = ?1, updated_at = ?2
                     WHERE tenant_id = ?3 AND run_id = ?4 AND call_id = ?5",
                )?;
                upd.bind_opt_i64(1, claim_gen)?;
                upd.bind_i64(2, cmd.now_ms as i64)?;
                upd.bind_text(3, &cmd.tenant_id)?;
                upd.bind_text(4, &cmd.run_id)?;
                upd.bind_text(5, &cmd.call_id)?;
                upd.step_done()?;
                tx.commit()?;
                Ok(BeginToolEffectOutcome::Proceed)
            }
        }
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
        {
            let mut cur = conn.prepare(
                "SELECT status, result_envelope_json FROM tool_effect_journal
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
            let cur_status = ToolEffectStatus::from_str(&cur.col_text(0))?;
            let has_env = cur.col_opt_text(1).is_some();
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
        }
        let env_str = match cmd.result_envelope_json {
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
                    result_envelope_json, created_at, updated_at
             FROM tool_effect_journal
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
            let result_envelope_json = match sel.col_opt_text(7) {
                Some(raw) => Some(
                    serde_json::from_str(&raw)
                        .map_err(|e| RuntimeError::Serialization(e.to_string()))?,
                ),
                None => None,
            };
            out.push(ToolEffectRecord {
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
            });
        }
        Ok(out)
    }

    fn commit_suspension(&self, cmd: CommitSuspensionCmd) -> Result<(), RuntimeError> {
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }

        {
            let mut st = conn.prepare(
                "SELECT status FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            st.bind_text(1, &cmd.tenant_id)?;
            st.bind_text(2, &cmd.run_id)?;
            if st.step_row()? {
                let existing_status = st.col_text(0);
                if matches!(
                    existing_status.as_str(),
                    "completed" | "failed" | "cancelled"
                ) {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "run '{}' is already in terminal state '{existing_status}'",
                        cmd.run_id
                    )));
                }
            }
        }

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

        for id in &cmd.acked_inbox_ids {
            let mut ack = conn.prepare(
                "UPDATE inbox_events SET status = 'done', processed_at = ?1
                 WHERE id = ?2 AND tenant_id = ?3",
            )?;
            ack.bind_i64(1, cmd.now_ms as i64)?;
            ack.bind_text(2, id)?;
            ack.bind_text(3, &cmd.tenant_id)?;
            ack.step_done()?;
        }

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
                    suspension_expires_at, snapshot_blob, tainted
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
        if !cmd.cost_used_usd.is_finite() || cmd.cost_used_usd < 0.0 {
            return Err(RuntimeError::InvalidInput(
                "cost_used_usd must be finite and >= 0".into(),
            ));
        }
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }

        let (group_id, prev_status): (Option<String>, Option<String>) = {
            let mut q = conn.prepare(
                "SELECT group_id, status FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.run_id)?;
            if q.step_row()? {
                (q.col_opt_text(0), Some(q.col_text(1)))
            } else {
                (None, None)
            }
        };

        let out_str = serde_json::to_string(&cmd.output_json)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;

        if let Some(ref prev) = prev_status {
            if prev == "running" || prev == "suspended" {
                let mut ur = conn.prepare(
                    "UPDATE runs_and_suspensions
                     SET status = ?1, output_json = ?2, suspension_expires_at = NULL, updated_at = ?3
                     WHERE tenant_id = ?4 AND run_id = ?5",
                )?;
                ur.bind_text(1, &cmd.status)?;
                ur.bind_text(2, &out_str)?;
                ur.bind_i64(3, cmd.now_ms as i64)?;
                ur.bind_text(4, &cmd.tenant_id)?;
                ur.bind_text(5, &cmd.run_id)?;
                ur.step_done()?;
            }
        }
        delete_run_checkpoint_tx(&conn, &cmd.tenant_id, &cmd.run_id)?;

        if let (Some(gid), Some(prev)) = (group_id, prev_status) {
            if prev == "running" || prev == "suspended" {
                let mut ug = conn.prepare(
                    "UPDATE run_groups
                     SET runs_active = MAX(0, runs_active - 1),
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
                ug.step_done()?;
            }
        }

        for id in &cmd.acked_inbox_ids {
            let mut ack = conn.prepare(
                "UPDATE inbox_events SET status = 'done', processed_at = ?1
                 WHERE id = ?2 AND tenant_id = ?3",
            )?;
            ack.bind_i64(1, cmd.now_ms as i64)?;
            ack.bind_text(2, id)?;
            ack.bind_text(3, &cmd.tenant_id)?;
            ack.step_done()?;
        }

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
        {
            let mut st = conn.prepare(
                "SELECT status FROM runs_and_suspensions WHERE tenant_id = ?1 AND run_id = ?2",
            )?;
            st.bind_text(1, &cmd.tenant_id)?;
            st.bind_text(2, &cmd.run_id)?;
            if st.step_row()? {
                let existing_status = st.col_text(0);
                if matches!(
                    existing_status.as_str(),
                    "completed" | "failed" | "cancelled"
                ) {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "run '{}' is already in terminal state '{existing_status}'",
                        cmd.run_id
                    )));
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
        if cmd.claim_ttl_ms == 0 {
            return Err(RuntimeError::InvalidInput(
                "claim_ttl_ms must be > 0".into(),
            ));
        }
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

        let claim_until = cmd.now_ms.saturating_add(cmd.claim_ttl_ms);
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
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;

        let (agent_id, channel, subject, dedupe_key, run_id, cur_status) = {
            let mut q = conn.prepare(
                "SELECT agent_id, channel, subject, dedupe_key, run_id, status
                 FROM outbox_messages WHERE tenant_id = ?1 AND id = ?2",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.message_id)?;
            if !q.step_row()? {
                return Err(RuntimeError::NotFound(format!(
                    "outbox message '{}' not found",
                    cmd.message_id
                )));
            }
            (
                q.col_text(0),
                q.col_text(1),
                q.col_text(2),
                q.col_opt_text(3),
                q.col_opt_text(4),
                q.col_text(5),
            )
        };
        if cur_status == "sent" {
            tx.commit()?;
            return Ok(());
        }
        if cur_status != "queued" && cur_status != "sending" {
            return Err(RuntimeError::InvalidInput(format!(
                "outbox message '{}' cannot be marked delivered from status '{}'",
                cmd.message_id, cur_status
            )));
        }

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
        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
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
        if cmd.updated_by == "model"
            && matches!(
                cmd.slot,
                MemorySlot::Instructions | MemorySlot::CommsHistory
            )
        {
            return Err(RuntimeError::ReadOnlySlot(format!(
                "slot '{}' is read-only to the model",
                cmd.slot.as_str()
            )));
        }
        if cmd.updated_by == "model" && cmd.pinned {
            return Err(RuntimeError::ReadOnlySlot(
                "model cannot set pinned=true on memory documents".into(),
            ));
        }

        let conn = self.lock_conn()?;
        let tx = conn.begin_immediate()?;
        if let Some(ref lease) = cmd.lease {
            verify_lease_tx(&conn, lease, cmd.now_ms)?;
        }

        let existing: Option<(String, u64)> = {
            let mut q = conn.prepare(
                "SELECT id, revision FROM memory_documents
                 WHERE tenant_id = ?1 AND agent_id = ?2 AND slot = ?3 AND name = ?4 AND deleted_at IS NULL",
            )?;
            q.bind_text(1, &cmd.tenant_id)?;
            q.bind_text(2, &cmd.agent_id)?;
            q.bind_text(3, cmd.slot.as_str())?;
            q.bind_text(4, &cmd.name)?;
            if q.step_row()? {
                Some((q.col_text(0), q.col_i64(1) as u64))
            } else {
                None
            }
        };

        if let Some(exp_rev) = cmd.expected_revision {
            match existing {
                Some((_, cur)) if cur == exp_rev => {}
                Some((_, cur)) => {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "expected revision {exp_rev}, found {cur}"
                    )));
                }
                None if exp_rev != 0 => {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "expected revision {exp_rev}, document does not exist"
                    )));
                }
                None => {}
            }
        }

        let doc_id = existing
            .map(|(id, _)| id)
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
