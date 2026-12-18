use ds_kernel::{KernelSnapshot, MemoryIndexEntry, SkillMetadata, SuspensionKind, ToolSchema};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const DEFAULT_TENANT_ID: &str = "default";

/// Default per-wakeup cap on coalesced inbox events (including the primary event).
pub const DEFAULT_MAX_COALESCED_EVENTS: usize = 64;
/// Default per-wakeup cap on combined UTF-8 payload JSON bytes across primary + coalesced events.
pub const DEFAULT_MAX_COALESCED_BYTES: usize = 65_536;
/// Default per-wakeup cap on combined payload tokens across primary + coalesced events.
pub const DEFAULT_MAX_COALESCED_TOKENS: usize = 16_384;

#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("sqlite error: {0}")]
    Sqlite(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serialization(String),
    #[error("fencing rejected: lease generation mismatch or lease expired ({0})")]
    FencingRejected(String),
    #[error("quota exceeded: {0}")]
    QuotaExceeded(String),
    #[error("revision conflict: {0}")]
    RevisionConflict(String),
    #[error("read-only memory slot: {0}")]
    ReadOnlySlot(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("codec error: {0}")]
    Codec(String),
}

// ── Lease & Event Inbox ─────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseToken {
    pub tenant_id: String,
    pub agent_id: String,
    pub worker_id: String,
    pub generation: u64,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushInboxCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub source: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_trust: Option<String>,
    #[serde(default)]
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub coalesce_key: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: i32,
    pub payload_json: serde_json::Value,
    #[serde(default = "default_max_attempts")]
    pub max_attempts: u32,
    pub available_at_ms: u64,
    pub now_ms: u64,
}

fn default_priority() -> i32 {
    50
}
fn default_max_attempts() -> u32 {
    5
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushInboxResult {
    pub event_id: String,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaimWakeupCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub worker_id: String,
    pub lease_ms: u64,
    pub now_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_events: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_tokens: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InboxEventRecord {
    pub id: String,
    pub tenant_id: String,
    pub agent_id: String,
    pub source: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_trust: Option<String>,
    pub dedupe_key: Option<String>,
    pub coalesce_key: Option<String>,
    pub priority: i32,
    pub payload_json: serde_json::Value,
    pub status: String,
    pub attempts: u32,
    pub max_attempts: u32,
    pub available_at_ms: u64,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WakeupBatch {
    pub lease: LeaseToken,
    pub primary: InboxEventRecord,
    pub coalesced_items: Vec<InboxEventRecord>,
    pub coalesced_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenewLeaseCmd {
    pub lease: LeaseToken,
    pub extend_ms: u64,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AckWakeupCmd {
    pub lease: LeaseToken,
    pub event_ids: Vec<String>,
    pub release_lease: bool,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NackWakeupCmd {
    pub lease: LeaseToken,
    pub event_ids: Vec<String>,
    pub error: String,
    pub retry_after_ms: u64,
    pub release_lease: bool,
    pub now_ms: u64,
}

// ── Timers ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimerKind {
    Cron,
    Followup,
}

impl TimerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cron => "cron",
            Self::Followup => "followup",
        }
    }
    pub fn from_str(s: &str) -> Result<Self, RuntimeError> {
        match s {
            "cron" => Ok(Self::Cron),
            "followup" => Ok(Self::Followup),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid timer kind '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissedPolicy {
    Coalesce,
    Skip,
}

impl MissedPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Coalesce => "coalesce",
            Self::Skip => "skip",
        }
    }
    pub fn from_str(s: &str) -> Result<Self, RuntimeError> {
        match s {
            "coalesce" => Ok(Self::Coalesce),
            "skip" => Ok(Self::Skip),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid missed policy '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimerLimits {
    pub max_active_followups: u32,
    pub min_followup_delay_ms: u64,
}

impl Default for TimerLimits {
    fn default() -> Self {
        Self {
            max_active_followups: 20,
            min_followup_delay_ms: 60_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpsertTimerCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub kind: TimerKind,
    pub name: String,
    pub cron_expr: Option<String>,
    pub timezone: String,
    /// Absolute fire timestamp for `Followup`, or optional initial fire timestamp for `Cron`.
    pub next_fire_at_ms: Option<u64>,
    pub missed_policy: MissedPolicy,
    pub payload_json: serde_json::Value,
    pub created_by: String, // "host" | "model"
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TimerRecord {
    pub id: String,
    pub tenant_id: String,
    pub agent_id: String,
    pub kind: TimerKind,
    pub name: String,
    pub cron_expr: Option<String>,
    pub timezone: String,
    pub next_fire_at_ms: u64,
    pub missed_policy: MissedPolicy,
    pub payload_json: serde_json::Value,
    pub enabled: bool,
    pub created_by: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FiredTimer {
    pub timer_id: String,
    pub agent_id: String,
    pub name: String,
    pub kind: TimerKind,
    pub inbox_event_id: Option<String>,
    pub next_fire_at_ms: Option<u64>,
}

// ── RunGroup, Step Memoization & Suspensions ────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateRunGroupCmd {
    pub tenant_id: String,
    pub group_id: String,
    pub root_agent_id: String,
    pub max_total_runs: Option<u32>,
    pub max_concurrent: u32,
    /// Optional bound on running and suspended delegations together.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_unfinished: Option<u32>,
    pub max_spawn_depth: u32,
    pub max_total_tokens: Option<u64>,
    pub max_total_cost_usd: Option<f64>,
    pub tainted: bool,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunGroupRecord {
    pub tenant_id: String,
    pub group_id: String,
    pub root_agent_id: String,
    pub status: String,
    pub max_total_runs: Option<u32>,
    pub max_concurrent: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_unfinished: Option<u32>,
    pub max_spawn_depth: u32,
    pub max_total_tokens: Option<u64>,
    pub max_total_cost_usd: Option<f64>,
    pub runs_started: u32,
    /// All nonterminal runs, including approvals and parents waiting on children.
    pub runs_active: u32,
    /// Runs currently holding an execution permit.
    #[serde(default)]
    pub runs_executing: u32,
    pub tokens_used: u64,
    /// Sum of active and parked child grants. Terminal usage is in tokens_used.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub tokens_reserved: u64,
    pub cost_used_usd: f64,
    pub tainted: bool,
    pub cancel_reason: Option<String>,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationBinding {
    /// An execution token private to this coordinator instance.
    pub owner_id: String,
    pub request: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListChildRunsCmd {
    pub tenant_id: String,
    pub group_id: String,
    pub parent_run_id: String,
}

/// A recovery record never discloses the current owner's token.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredChild {
    #[serde(default)]
    pub execution_yielded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_grant: Option<u64>,
    pub run_id: String,
    pub agent_id: String,
    pub input_digest: String,
    pub request: serde_json::Value,
    pub status: String,
    pub tainted: bool,
    pub output_json: Option<serde_json::Value>,
    pub suspension: Option<LoadedSuspension>,
    pub resume: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcquireGroupSlotCmd {
    /// Reserve this fixed, cumulative child allowance on first admission only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_grant: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<DelegationBinding>,
    pub tenant_id: String,
    pub group_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub parent_run_id: Option<String>,
    /// A delegated run must still be owned by this worker generation. The
    /// store checks the lease without granting the child any release rights.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_lease: Option<LeaseToken>,
    pub spawn_depth: u32,
    pub parent_tainted: bool,
    pub step_memo_key: Option<String>,
    pub input_digest: Option<String>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum GroupSlotOutcome {
    Recovered {
        child: Box<StoredChild>,
    },
    Busy {},
    MemoHit {
        output_json: serde_json::Value,
    },
    Admitted {
        tainted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token_grant: Option<u64>,
    },
}

/// The caller must present the original round and the exact pending operations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChildApprovalClaim {
    pub suspension_id: String,
    pub requests: Vec<ds_kernel::ApprovalRequestItem>,
}

/// A read, a permit transition, or an atomic compare-and-resume of a single approval.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChildRunAuthorityCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<crate::subagent::ExecutionAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub group_id: String,
    pub run_id: String,
    pub now_ms: u64,
    pub claim: Option<ChildApprovalClaim>,
    /// Persist a consumed decision until superseded by the next checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildRunAuthority {
    /// Only `running` authorizes dispatch. A lost claim is `stale`, even if another
    /// host has since moved the run back into the running state.
    pub status: String,
    pub tainted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateRunCmd {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub group_id: Option<String>,
    pub parent_run_id: Option<String>,
    pub spawn_depth: u32,
    pub thread_id: Option<String>,
    pub step_memo_key: Option<String>,
    pub input_digest: Option<String>,
    pub tainted: bool,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommitSuspensionCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub lease: Option<LeaseToken>,
    pub suspension_id: String,
    pub kind: SuspensionKind,
    pub expires_at_ms: Option<u64>,
    pub snapshot: KernelSnapshot,
    pub acked_inbox_ids: Vec<String>,
    /// Optional outbox channel for automatic approval notifications (defaults to "approval_ui").
    pub approval_channel: Option<String>,
    /// Inbox events inserted atomically in the same store transaction as the suspension.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub follow_up_inbox_events: Vec<PushInboxCmd>,
    /// Monotonic run taint flag persisted on suspension (`false -> true` latch, INV-11).
    #[serde(default)]
    pub tainted: bool,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoadedSuspension {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub suspension_id: String,
    pub kind: SuspensionKind,
    pub expires_at_ms: Option<u64>,
    pub snapshot: KernelSnapshot,
    pub tainted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExpiredSuspension {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub suspension_id: String,
    pub inbox_event_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompleteRunCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub status: String, // "completed" | "failed" | "cancelled"
    pub output_json: serde_json::Value,
    pub tokens_used: u64,
    pub cost_used_usd: f64,
    pub lease: Option<LeaseToken>,
    pub acked_inbox_ids: Vec<String>,
    /// Inbox events inserted atomically in the same store transaction as run completion.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub follow_up_inbox_events: Vec<PushInboxCmd>,
    pub now_ms: u64,
}

/// Saves the kernel snapshot of a running run before it dispatches irreversible effects.
///
/// If the run is interrupted (crash, lost lease), the retry of the same wakeup resumes from
/// this checkpoint instead of starting over: the outstanding effects are re-issued with the
/// same call ids, so the tool-effect journal recognises calls that already started.
/// `complete_run` and `commit_suspension` delete the checkpoint.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SaveRunCheckpointCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    /// Whether the run handles untrusted input; a resumed run must stay tainted.
    pub tainted: bool,
    pub snapshot: KernelSnapshot,
    #[serde(default)]
    pub lease: Option<LeaseToken>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunCheckpoint {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub tainted: bool,
    pub snapshot: KernelSnapshot,
    pub saved_at_ms: u64,
}

// ── Outbox (Start Quiet) ────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxPriority {
    Low,
    Normal,
    High,
    Critical,
}

impl OutboxPriority {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Normal => "normal",
            Self::High => "high",
            Self::Critical => "critical",
        }
    }
    pub fn from_str(s: &str) -> Result<Self, RuntimeError> {
        match s {
            "low" => Ok(Self::Low),
            "normal" => Ok(Self::Normal),
            "high" => Ok(Self::High),
            "critical" => Ok(Self::Critical),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid outbox priority '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuietHoursConfig {
    pub start_hour: u8,
    pub start_minute: u8,
    pub end_hour: u8,
    pub end_minute: u8,
    pub utc_offset_minutes: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxPolicy {
    pub quiet_hours: Option<QuietHoursConfig>,
    pub max_per_day: Option<u32>,
    pub max_per_hour: Option<u32>,
    pub dedupe_window_ms: u64,
    pub default_batch_key: String,
}

impl Default for OutboxPolicy {
    fn default() -> Self {
        Self {
            quiet_hours: None,
            max_per_day: Some(2), // Start Quiet default
            max_per_hour: Some(1),
            dedupe_window_ms: 24 * 3600 * 1000,
            default_batch_key: "daily-digest".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnqueueOutboxCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: Option<String>,
    pub channel: String,
    pub priority: OutboxPriority,
    pub dedupe_key: Option<String>,
    pub batch_key: Option<String>,
    pub subject: String,
    pub body: String,
    pub metadata_json: Option<serde_json::Value>,
    pub policy: OutboxPolicy,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxEnqueueResult {
    pub message_id: String,
    pub status: String, // "queued" | "batched" | "suppressed"
    pub suppression_reason: Option<String>,
    pub not_before_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutboxMessageRecord {
    pub id: String,
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: Option<String>,
    pub channel: String,
    pub priority: OutboxPriority,
    pub dedupe_key: Option<String>,
    pub batch_key: Option<String>,
    pub subject: String,
    pub body: String,
    pub metadata_json: Option<serde_json::Value>,
    pub status: String,
    pub suppression_reason: Option<String>,
    pub not_before_ms: u64,
    pub attempts: u32,
    pub created_at_ms: u64,
    pub sent_at_ms: Option<u64>,
}

/// Claims due outbox messages of one agent for delivery.
///
/// Claimed messages move to `sending` until `now_ms + claim_ttl_ms`; nobody else can claim them
/// before then. Mark each one delivered or failed; a claim left unmarked (the worker crashed)
/// expires and the message becomes claimable again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaimOutboxCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub now_ms: u64,
    pub limit: usize,
    #[serde(default = "default_outbox_claim_ttl_ms")]
    pub claim_ttl_ms: u64,
}

pub const DEFAULT_OUTBOX_CLAIM_TTL_MS: u64 = 60_000;

fn default_outbox_claim_ttl_ms() -> u64 {
    DEFAULT_OUTBOX_CLAIM_TTL_MS
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkOutboxDeliveredCmd {
    pub tenant_id: String,
    pub message_id: String,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkOutboxFailedCmd {
    pub tenant_id: String,
    pub message_id: String,
    pub retry_after_ms: u64,
    pub now_ms: u64,
}

// ── Logical Memory & Skill Documents ────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemorySlot {
    Instructions,
    Preferences,
    ActiveTasks,
    CommsHistory,
}

impl MemorySlot {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Instructions => "instructions",
            Self::Preferences => "preferences",
            Self::ActiveTasks => "active_tasks",
            Self::CommsHistory => "comms_history",
        }
    }

    pub fn from_str(s: &str) -> Result<Self, RuntimeError> {
        match s {
            "instructions" => Ok(Self::Instructions),
            "preferences" => Ok(Self::Preferences),
            "active_tasks" | "active-tasks" => Ok(Self::ActiveTasks),
            "comms_history" | "comms-history" => Ok(Self::CommsHistory),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid memory slot '{other}'"
            ))),
        }
    }

    pub fn dir_name(self) -> &'static str {
        match self {
            Self::Instructions => "instructions",
            Self::Preferences => "preferences",
            Self::ActiveTasks => "active-tasks",
            Self::CommsHistory => "comms-history",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertMemoryCmd {
    pub tenant_id: String,
    pub agent_id: String,
    pub slot: MemorySlot,
    pub name: String,
    pub summary: String,
    pub body_markdown: String,
    pub pinned: bool,
    pub source_run_id: Option<String>,
    pub updated_by: String, // "human" | "model" | "outbox" | "system"
    pub expected_revision: Option<u64>,
    /// Optional active lease token for fencing model-originated memory writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease: Option<LeaseToken>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryDocument {
    pub tenant_id: String,
    pub agent_id: String,
    pub id: String,
    pub slot: MemorySlot,
    pub name: String,
    pub summary: String,
    pub body_markdown: String,
    pub revision: u64,
    pub pinned: bool,
    pub source_run_id: Option<String>,
    pub updated_by: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

impl MemoryDocument {
    pub fn to_index_entry(&self) -> MemoryIndexEntry {
        MemoryIndexEntry {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: self.slot.as_str().to_string(),
            summary: self.summary.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSkillCmd {
    pub tenant_id: String,
    pub scope_id: String, // "*" or agent_id
    pub name: String,
    pub description: String,
    pub when_to_use: Option<String>,
    pub allowed_tools: Vec<String>,
    pub lease_turns: u32,
    pub body_markdown: String,
    pub enabled: bool,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillDocument {
    pub tenant_id: String,
    pub scope_id: String,
    pub name: String,
    pub description: String,
    pub when_to_use: Option<String>,
    pub allowed_tools: Vec<String>,
    pub lease_turns: u32,
    pub body_markdown: String,
    pub content_sha256: String,
    pub revision: u64,
    pub enabled: bool,
    pub updated_at_ms: u64,
}

impl SkillDocument {
    pub fn to_metadata(&self) -> SkillMetadata {
        SkillMetadata {
            name: self.name.clone(),
            description: self.description.clone(),
            when_to_use: self.when_to_use.clone(),
            allowed_tools: self.allowed_tools.clone(),
            lease_turns: Some(self.lease_turns),
        }
    }
}

// ── Audit ───────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEventInput {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: Option<String>,
    pub group_id: Option<String>,
    pub ts_ms: u64,
    pub category: String,
    pub kind: String,
    pub payload_json: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEventRecord {
    pub seq: i64,
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: Option<String>,
    pub group_id: Option<String>,
    pub ts_ms: u64,
    pub category: String,
    pub kind: String,
    pub payload_json: serde_json::Value,
}

// ── Helper re-export for RunConfig ──────────────────────────────────────────

pub type KernelToolSchema = ToolSchema;

// ── Multi-Agent Scheduler Claim & Irreversible Tool Effect Journal ───────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaimReadyWakeupCmd {
    pub tenant_id: String,
    pub agent_ids: Vec<String>,
    pub worker_id: String,
    pub lease_ms: u64,
    pub now_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_events: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_coalesced_tokens: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolEffectStatus {
    Intent,
    Committed,
    Failed,
}

impl ToolEffectStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Intent => "intent",
            Self::Committed => "committed",
            Self::Failed => "failed",
        }
    }

    pub fn from_str(s: &str) -> Result<Self, RuntimeError> {
        match s {
            "intent" => Ok(Self::Intent),
            "committed" => Ok(Self::Committed),
            "failed" => Ok(Self::Failed),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid tool effect status '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BeginToolEffectCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub call_id: String,
    pub tool_name: String,
    pub args_sha256: String,
    pub side_effect: String,
    #[serde(default)]
    pub lease: Option<LeaseToken>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BeginToolEffectOutcome {
    Proceed,
    AlreadyCommitted {
        result_envelope_json: serde_json::Value,
    },
    InFlightUnknown {
        tool_name: String,
        started_at_ms: u64,
    },
}

/// Lists entries of the irreversible tool-effect journal, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListToolEffectsCmd {
    pub tenant_id: String,
    #[serde(default)]
    pub run_id: Option<String>,
    /// Only entries with this status. `intent` lists the calls whose outcome no attempt recorded:
    /// a worker died or the tool timed out while it ran.
    #[serde(default)]
    pub status: Option<ToolEffectStatus>,
    #[serde(default = "default_tool_effect_list_limit")]
    pub limit: usize,
}

fn default_tool_effect_list_limit() -> usize {
    100
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolEffectRecord {
    /// Stable across runs for host-keyed operations. The raw business key is never persisted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub business_key_hash: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub call_id: String,
    pub tool_name: String,
    pub args_sha256: String,
    pub side_effect: String,
    pub status: ToolEffectStatus,
    /// The recorded tool result: set for `committed`, and for `failed` since 0.3.1.
    pub result_envelope_json: Option<serde_json::Value>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FinishToolEffectCmd {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub tenant_id: String,
    pub run_id: String,
    pub call_id: String,
    pub status: ToolEffectStatus,
    #[serde(default)]
    pub result_envelope_json: Option<serde_json::Value>,
    #[serde(default)]
    pub lease: Option<LeaseToken>,
    pub now_ms: u64,
}
