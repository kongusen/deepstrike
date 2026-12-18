use ds_kernel::{MemoryIndexEntry, SkillMetadata};

use crate::types::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, AuditEventRecord, BeginToolEffectCmd,
    BeginToolEffectOutcome, ClaimOutboxCmd, ClaimReadyWakeupCmd, ClaimWakeupCmd,
    CommitSuspensionCmd, CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd, EnqueueOutboxCmd,
    ExpiredSuspension, FinishToolEffectCmd, FiredTimer, GroupSlotOutcome, LeaseToken,
    ListToolEffectsCmd, LoadedSuspension, MarkOutboxDeliveredCmd, MarkOutboxFailedCmd,
    MemoryDocument, MemorySlot, NackWakeupCmd, OutboxEnqueueResult, OutboxMessageRecord,
    PushInboxCmd, PushInboxResult, RenewLeaseCmd, RunCheckpoint, RunGroupRecord, RuntimeError,
    SaveRunCheckpointCmd, SkillDocument, TimerRecord, ToolEffectRecord, UpsertMemoryCmd,
    UpsertSkillCmd, UpsertTimerCmd, WakeupBatch,
};

/// Coarse-grained, atomic business-command contract for durable storage.
/// Never leaks raw DB transaction handles so Local SQLite, Cloud Postgres,
/// and Remote Database-Service RPC implementations share the exact same trait.
pub trait AgentStore: Send + Sync {
    // ── Event Inbox & Single-Flight Lease ───────────────────────────────────
    fn push_inbox(&self, cmd: PushInboxCmd) -> Result<PushInboxResult, RuntimeError>;
    fn claim_next_wakeup(&self, cmd: ClaimWakeupCmd) -> Result<Option<WakeupBatch>, RuntimeError>;
    /// Claims the earliest highest-priority ready wakeup across multiple agents in one runtime.
    fn claim_next_ready_wakeup(
        &self,
        cmd: ClaimReadyWakeupCmd,
    ) -> Result<Option<WakeupBatch>, RuntimeError> {
        for agent_id in &cmd.agent_ids {
            if let Some(batch) = self.claim_next_wakeup(ClaimWakeupCmd {
                tenant_id: cmd.tenant_id.clone(),
                agent_id: agent_id.clone(),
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
    fn renew_lease(&self, cmd: RenewLeaseCmd) -> Result<LeaseToken, RuntimeError>;
    fn ack_wakeup(&self, cmd: AckWakeupCmd) -> Result<(), RuntimeError>;
    fn nack_wakeup(&self, cmd: NackWakeupCmd) -> Result<(), RuntimeError>;

    // ── Timers (Cron & Model Follow-ups) ────────────────────────────────────
    fn upsert_timer(&self, cmd: UpsertTimerCmd) -> Result<TimerRecord, RuntimeError>;
    fn cancel_timer(
        &self,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
    ) -> Result<bool, RuntimeError>;
    /// Model cancellation must check ownership in the same transaction.
    fn cancel_followup(
        &self,
        _tenant_id: &str,
        _agent_id: &str,
        _name: &str,
        _now_ms: u64,
    ) -> Result<bool, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "store does not support model follow-up cancellation".into(),
        ))
    }
    fn list_timers(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<TimerRecord>, RuntimeError>;
    fn poll_due_timers(&self, now_ms: u64) -> Result<Vec<FiredTimer>, RuntimeError>;
    /// Tenant-scoped due-timer poll so a tenant worker never triggers other tenants' timers.
    fn poll_due_timers_for_tenant(
        &self,
        tenant_id: &str,
        now_ms: u64,
    ) -> Result<Vec<FiredTimer>, RuntimeError>;

    // ── RunGroup, Step Memoization, Suspensions & Effect Journal ────────────
    fn create_run_group(&self, cmd: CreateRunGroupCmd) -> Result<RunGroupRecord, RuntimeError>;
    fn get_run_group(
        &self,
        tenant_id: &str,
        group_id: &str,
    ) -> Result<Option<RunGroupRecord>, RuntimeError>;
    fn acquire_group_slot(
        &self,
        cmd: AcquireGroupSlotCmd,
    ) -> Result<GroupSlotOutcome, RuntimeError>;
    /// Load the durable children of this exact parent in stable admission order.
    fn list_child_runs(
        &self,
        _cmd: crate::ListChildRunsCmd,
    ) -> Result<Vec<crate::StoredChild>, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "this store does not support delegated run recovery".into(),
        ))
    }
    /// Check a delegated run, consuming only an exact, live approval round when requested.
    /// Custom stores must support atomic claims before executing delegated work.
    fn child_run_authority(
        &self,
        _cmd: crate::ChildRunAuthorityCmd,
    ) -> Result<crate::ChildRunAuthority, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "this store does not support child run authority".into(),
        ))
    }
    fn cancel_run_group(
        &self,
        tenant_id: &str,
        group_id: &str,
        reason: &str,
        now_ms: u64,
    ) -> Result<usize, RuntimeError>;
    fn create_run(&self, cmd: CreateRunCmd) -> Result<(), RuntimeError>;
    fn begin_tool_effect(
        &self,
        cmd: BeginToolEffectCmd,
    ) -> Result<BeginToolEffectOutcome, RuntimeError>;
    /// Never silently degrade cross-run protection to a per-call insert.
    fn begin_business_effect(
        &self,
        _cmd: BeginToolEffectCmd,
        _business_key_hash: String,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "business_effect_store_required".into(),
        ))
    }
    /// Existing stores accept the current digest. A store that can identify
    /// older rows may additionally replay them through reconciliation::LegacyMatch.
    fn begin_tool_effect_with_legacy(
        &self,
        cmd: BeginToolEffectCmd,
        _legacy_args_sha256: Option<String>,
    ) -> Result<BeginToolEffectOutcome, RuntimeError> {
        self.begin_tool_effect(cmd)
    }
    /// Records a call's outcome. A `failed` call recorded with its error envelope is replayed by
    /// `begin_tool_effect` as that error; one recorded without an envelope runs again.
    fn finish_tool_effect(&self, cmd: FinishToolEffectCmd) -> Result<(), RuntimeError>;
    /// Entries of the tool-effect journal, oldest first. Stores that cannot list them return an
    /// `InvalidInput` error.
    fn list_tool_effects(
        &self,
        cmd: ListToolEffectsCmd,
    ) -> Result<Vec<ToolEffectRecord>, RuntimeError> {
        let _ = cmd;
        Err(RuntimeError::InvalidInput(
            "this store does not list tool effects".into(),
        ))
    }
    fn commit_suspension(&self, cmd: CommitSuspensionCmd) -> Result<(), RuntimeError>;
    fn load_suspension(
        &self,
        tenant_id: &str,
        suspension_id: &str,
    ) -> Result<Option<LoadedSuspension>, RuntimeError>;
    fn poll_expired_suspensions(&self, now_ms: u64)
    -> Result<Vec<ExpiredSuspension>, RuntimeError>;
    /// Tenant-scoped expired-suspension poll so a tenant worker never touches other tenants.
    fn poll_expired_suspensions_for_tenant(
        &self,
        tenant_id: &str,
        now_ms: u64,
    ) -> Result<Vec<ExpiredSuspension>, RuntimeError>;
    fn complete_run(&self, cmd: CompleteRunCmd) -> Result<(), RuntimeError>;
    /// Saves (replaces) the run's checkpoint; fenced by `cmd.lease` when one is given.
    fn save_run_checkpoint(&self, cmd: SaveRunCheckpointCmd) -> Result<(), RuntimeError>;
    /// The run's checkpoint, if it has one. `complete_run` and `commit_suspension` delete it,
    /// so a checkpoint that exists is always newer than the run's last suspension.
    fn load_run_checkpoint(
        &self,
        tenant_id: &str,
        run_id: &str,
    ) -> Result<Option<RunCheckpoint>, RuntimeError>;

    /// Opt-in archival of sensitive model I/O, retained after the run closes.
    fn append_decision(
        &self,
        _event: crate::model_archive::DecisionEvent,
    ) -> Result<(), RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "store does not support decision archives".into(),
        ))
    }
    /// A page of archived run IDs in ascending binary order, including unfinished runs.
    /// The cursor is exclusive. Implementations need not load any trace payloads.
    fn list_archives(
        &self,
        _tenant_id: &str,
        _agent_id: &str,
        _after_run_id: Option<&str>,
        _limit: u32,
    ) -> Result<Vec<String>, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "store does not support listing archives".into(),
        ))
    }

    fn load_decision_trace(
        &self,
        _tenant_id: &str,
        _agent_id: &str,
        _run_id: &str,
    ) -> Result<Option<crate::model_archive::DecisionTrace>, RuntimeError> {
        Err(RuntimeError::InvalidInput(
            "store does not support decision archives".into(),
        ))
    }

    // ── Outbox (Start Quiet) ────────────────────────────────────────────────
    fn enqueue_outbox(&self, cmd: EnqueueOutboxCmd) -> Result<OutboxEnqueueResult, RuntimeError>;
    /// Claims this agent's due messages (status `sending` until the claim expires).
    fn claim_due_outbox(
        &self,
        cmd: ClaimOutboxCmd,
    ) -> Result<Vec<OutboxMessageRecord>, RuntimeError>;
    fn mark_outbox_delivered(&self, cmd: MarkOutboxDeliveredCmd) -> Result<(), RuntimeError>;
    fn mark_outbox_failed(&self, cmd: MarkOutboxFailedCmd) -> Result<(), RuntimeError>;
    fn mark_outbox_delivered_fenced(
        &self,
        receipt: crate::delivery::Receipt<MarkOutboxDeliveredCmd>,
    ) -> Result<(), RuntimeError> {
        if receipt.claim.is_some() {
            return Err(RuntimeError::FencingRejected(
                "store does not support outbox claims on receipts".into(),
            ));
        }
        self.mark_outbox_delivered(receipt.cmd)
    }
    fn mark_outbox_failed_fenced(
        &self,
        receipt: crate::delivery::Receipt<MarkOutboxFailedCmd>,
    ) -> Result<(), RuntimeError> {
        if receipt.claim.is_some() {
            return Err(RuntimeError::FencingRejected(
                "store does not support outbox claims on receipts".into(),
            ));
        }
        self.mark_outbox_failed(receipt.cmd)
    }
    fn list_outbox(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<OutboxMessageRecord>, RuntimeError>;

    // ── Logical Markdown Memory & Skills ────────────────────────────────────
    fn upsert_memory(&self, cmd: UpsertMemoryCmd) -> Result<MemoryDocument, RuntimeError>;
    /// Verify a delegated writer and its parent lease in the mutation transaction.
    /// An older store may continue handling unowned commands, but must not
    /// silently discard a durable child's ownership token.
    fn upsert_memory_fenced(
        &self,
        write: crate::memory::Write,
    ) -> Result<MemoryDocument, RuntimeError> {
        if write.owner_id.is_some() {
            return Err(RuntimeError::FencingRejected(
                "store does not support delegated memory writes".into(),
            ));
        }
        self.upsert_memory(write.cmd)
    }
    fn get_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        record_id: &str,
    ) -> Result<Option<MemoryDocument>, RuntimeError>;
    fn list_memory_index(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<MemoryIndexEntry>, RuntimeError>;
    fn search_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<MemoryDocument>, RuntimeError>;
    fn list_memory_documents(
        &self,
        tenant_id: &str,
        agent_id: &str,
        slot: Option<MemorySlot>,
    ) -> Result<Vec<MemoryDocument>, RuntimeError>;

    fn upsert_skill(&self, cmd: UpsertSkillCmd) -> Result<SkillDocument, RuntimeError>;
    fn list_skill_catalog(
        &self,
        tenant_id: &str,
        agent_id: &str,
    ) -> Result<Vec<SkillMetadata>, RuntimeError>;
    fn get_skill_body(
        &self,
        tenant_id: &str,
        agent_id: &str,
        skill_name: &str,
    ) -> Result<Option<SkillDocument>, RuntimeError>;

    // ── Audit ───────────────────────────────────────────────────────────────
    fn append_audit(&self, event: AuditEventInput) -> Result<i64, RuntimeError>;
    fn list_audit(
        &self,
        tenant_id: &str,
        agent_id: &str,
        since_seq: i64,
        limit: usize,
    ) -> Result<Vec<AuditEventRecord>, RuntimeError>;
}
