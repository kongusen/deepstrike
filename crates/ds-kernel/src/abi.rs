use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Explicit schema version for portable logical `KernelSnapshot` DTOs.
pub const KERNEL_SNAPSHOT_SCHEMA_VERSION: u32 = 1;

/// Identifies the tokenizer engine compiled into `ds-kernel` (`"cl100k"` or `"heuristic"`).
pub fn compiled_tokenizer_id() -> &'static str {
    if cfg!(feature = "cl100k") {
        "cl100k"
    } else {
        "heuristic"
    }
}

fn default_tokenizer_id() -> String {
    "cl100k".to_string()
}

/// Deterministic identifier for an emitted kernel effect within a run.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EffectId(pub String);

/// Deterministic identifier for a run suspension point.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SuspensionId(pub String);

/// High-level execution phase of a single Run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunPhase {
    Running,
    AwaitingHost,
    Suspended,
    Terminal,
}

/// Model-requested tool invocation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
}

/// JSON Schema description of a tool exposed to the model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

/// Host-executable tool call authorized by kernel governance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuthorizedToolCall {
    pub call: ToolCall,
    /// When `true`, the host Auto-Mode classifier must evaluate the call before executing side effects.
    pub requires_risk_check: bool,
    /// `true` only for the one dispatch of a call a human approved in the suspension this effect
    /// resumed from. Hosts exempt exactly this dispatch from the taint guard; the flag lives in
    /// the snapshot, so a checkpoint restore re-issues it, and a later call that reuses the
    /// call id never carries it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub human_approved: bool,
}

/// Token estimate for an attachment that does not carry its own `token_estimate`. Roughly what
/// providers charge for a 1,000 × 1,000 pixel image.
pub const DEFAULT_ATTACHMENT_TOKENS: u32 = 1_600;

/// Binary content (an image) that travels with a message's text.
///
/// Exactly one of `data` (base64) and `blob_ref` (a `BlobStore` reference) is set. The kernel never
/// reads the bytes: it carries the attachment, counts `estimated_tokens` toward the context budget,
/// and drops attachments of old tool results under context pressure. The host resolves `blob_ref`
/// into `data` before it hands a request to the provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    /// MIME type, for example `image/png`.
    pub media_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_len: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Tokens this attachment costs the provider, when the host knows better than the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_estimate: Option<u32>,
}

impl Attachment {
    pub fn estimated_tokens(&self) -> u32 {
        self.token_estimate.unwrap_or(DEFAULT_ATTACHMENT_TOKENS)
    }

    /// Why the attachment is malformed, if it is.
    pub fn validate(&self) -> Result<(), String> {
        if self.media_type.trim().is_empty() {
            return Err("attachment media_type must not be empty".into());
        }
        match (&self.data, &self.blob_ref) {
            (Some(_), None) | (None, Some(_)) => Ok(()),
            _ => Err("attachment must set exactly one of data and blob_ref".into()),
        }
    }
}

pub(crate) fn attachments_tokens(attachments: &[Attachment]) -> u32 {
    attachments
        .iter()
        .fold(0u32, |acc, a| acc.saturating_add(a.estimated_tokens()))
}

/// Content-addressed descriptor for an oversized tool output stored outside the kernel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalHandle {
    pub blob_ref: String,
    pub sha256: String,
    pub byte_len: u64,
    pub preview: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolErrorKind {
    Recoverable,
    GovernanceDenied,
    Fatal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitMode {
    All,
    Any,
}

/// Host result envelope for a single dispatched tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolResultEnvelope {
    Inline {
        call_id: String,
        content: String,
        is_error: bool,
        #[serde(default)]
        error_kind: Option<ToolErrorKind>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
    },
    External {
        call_id: String,
        handle: ExternalHandle,
        #[serde(default)]
        is_error: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
    },
    AsyncPending {
        call_id: String,
        external_job_id: String,
        summary: String,
    },
    DeferRequested {
        call_id: String,
        reason: String,
        #[serde(default)]
        risk_hint: Option<String>,
    },
    ChildRunsPending {
        call_id: String,
        child_run_ids: Vec<String>,
        wait_mode: WaitMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<serde_json::Value>,
    },
}

impl ToolResultEnvelope {
    pub fn call_id(&self) -> &str {
        match self {
            Self::Inline { call_id, .. }
            | Self::External { call_id, .. }
            | Self::AsyncPending { call_id, .. }
            | Self::DeferRequested { call_id, .. }
            | Self::ChildRunsPending { call_id, .. } => call_id,
        }
    }
}

/// Normalized provider token usage for postflight pressure calibration & accounting.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u32,
    pub output_tokens: u32,
    #[serde(default)]
    pub cache_read_tokens: u32,
    #[serde(default)]
    pub cache_write_tokens: u32,
}

/// Single LLM response returned by the host provider adapter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderTurnResult {
    pub content: String,
    #[serde(default)]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default)]
    pub usage: Option<TokenUsage>,
    #[serde(default)]
    pub replay_envelope: Option<serde_json::Value>,
}

/// 4-Slot Context VM output + Prompt Cache fingerprints prepared for a provider call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreparedRequest {
    pub turn: u32,
    pub system_stable: String,
    pub system_knowledge: String,
    pub turns: Vec<TurnMessage>,
    pub state_turn: String,
    /// Attachments of the run's goal; providers send them with `state_turn`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub state_attachments: Vec<Attachment>,
    pub tools: Vec<ToolSchema>,
    pub fingerprint: PrefixFingerprint,
    pub estimated_tokens: u32,
    pub kernel_text_tokens: u32,
    pub allow_tools: bool,
}

/// Atomic message rendered into the `turns` slot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "snake_case")]
pub enum TurnMessage {
    User {
        content: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
    },
    Assistant {
        content: String,
        #[serde(default)]
        tool_calls: Vec<ToolCall>,
        #[serde(default)]
        replay_envelope: Option<serde_json::Value>,
    },
    Tool {
        call_id: String,
        tool_name: String,
        content: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
    },
}

/// Byte-stable SHA-256 hashes of context prefixes for Prompt Cache observability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrefixFingerprint {
    pub system_stable_hash: String,
    pub system_knowledge_hash: String,
    pub turn_unit_hashes: Vec<String>,
}

/// Host resource operations requested by the kernel (kernel performs zero I/O).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ResourceOpRequest {
    ReadPayloadPage {
        call_id: String,
        blob_ref: String,
        offset: u64,
        limit: u64,
    },
    ReadSkillBody {
        call_id: String,
        skill_name: String,
    },
    ReadMemory {
        call_id: String,
        record_id: Option<String>,
        query: Option<String>,
        top_k: u32,
    },
    ProposeMemory {
        call_id: String,
        slot: String,
        name: String,
        summary: String,
        content: String,
        derived_from: Vec<String>,
    },
}

impl ResourceOpRequest {
    pub fn call_id(&self) -> &str {
        match self {
            Self::ReadPayloadPage { call_id, .. }
            | Self::ReadSkillBody { call_id, .. }
            | Self::ReadMemory { call_id, .. }
            | Self::ProposeMemory { call_id, .. } => call_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ResourceOpResult {
    PayloadPage {
        call_id: String,
        content: String,
        total_bytes: u64,
        has_more: bool,
    },
    SkillBody {
        call_id: String,
        skill_name: String,
        body: String,
    },
    MemoryContent {
        call_id: String,
        content: String,
    },
    MemoryProposed {
        call_id: String,
        record_id: String,
        accepted: bool,
        message: String,
    },
    Error {
        call_id: String,
        message: String,
    },
}

impl ResourceOpResult {
    pub fn call_id(&self) -> &str {
        match self {
            Self::PayloadPage { call_id, .. }
            | Self::SkillBody { call_id, .. }
            | Self::MemoryContent { call_id, .. }
            | Self::MemoryProposed { call_id, .. }
            | Self::Error { call_id, .. } => call_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalRequestItem {
    pub call_id: String,
    pub tool_name: String,
    pub arguments_json: serde_json::Value,
    pub policy_reason: String,
    #[serde(default)]
    pub risk_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalDecision {
    pub call_id: String,
    pub approved: bool,
    pub responder: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SuspensionKind {
    Approval {
        requests: Vec<ApprovalRequestItem>,
    },
    ExternalTool {
        call_id: String,
        tool_name: String,
        external_job_id: String,
        summary: String,
    },
    ChildRuns {
        call_id: String,
        child_run_ids: Vec<String>,
        wait_mode: WaitMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<serde_json::Value>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SuspensionSpec {
    pub suspension_id: SuspensionId,
    pub kind: SuspensionKind,
    #[serde(default)]
    pub expires_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SuspensionResolution {
    Approval {
        decisions: Vec<ApprovalDecision>,
        #[serde(default)]
        abort_turn_on_deny: bool,
    },
    ExternalToolResult {
        result: ToolResultEnvelope,
    },
    ChildRunsResult {
        call_id: String,
        output: String,
        #[serde(default)]
        is_error: bool,
    },
    TimedOut {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum HostControlCommand {
    UpdateTask {
        #[serde(default)]
        plan: Option<Vec<String>>,
        #[serde(default)]
        current_step: Option<String>,
        #[serde(default)]
        directives: Option<Vec<String>>,
        #[serde(default)]
        preserved_refs: Option<Vec<String>>,
    },
    UpsertKnowledge {
        key: String,
        content: String,
        #[serde(default)]
        pinned: bool,
    },
    RemoveKnowledge {
        key: String,
    },
    DeactivateSkill {
        name: String,
    },
    InjectNotice {
        text: String,
    },
    /// Untrusted content entered the run (a tool result, notice, peer reply or trigger). Taint is
    /// monotonic and the command idempotent. Host code without the kernel at hand uses this; a driver
    /// calls [`crate::RunKernel::mark_tainted`].
    MarkTainted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelReason {
    UserRequested,
    Timeout,
    GroupCancelled,
    HostShutdown,
    Other(String),
}

/// 6-variant closed input protocol fed into `RunKernel::step`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelInput {
    ProviderTurn {
        effect_id: EffectId,
        turn: ProviderTurnResult,
    },
    ToolResults {
        effect_id: EffectId,
        results: Vec<ToolResultEnvelope>,
    },
    ResourceResult {
        effect_id: EffectId,
        result: ResourceOpResult,
    },
    SuspensionResolved {
        suspension_id: SuspensionId,
        resolution: SuspensionResolution,
    },
    HostControl(HostControlCommand),
    Cancel {
        reason: CancelReason,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ArchiveBatch {
    pub archived_units: usize,
    pub approx_tokens: u32,
    pub summary_line: String,
    pub messages: Vec<TurnMessage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminationReason {
    Completed,
    MaxTurns,
    MaxTokens,
    MaxWallClock,
    NoProgress,
    Cancelled,
    Fault,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunTerminal {
    pub reason: TerminationReason,
    pub output: String,
    pub usage: BudgetUsage,
    #[serde(default)]
    pub fault: Option<String>,
}

/// 6-variant closed output effect protocol emitted by `RunKernel`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelEffect {
    CallProvider(PreparedRequest),
    ExecuteTools { calls: Vec<AuthorizedToolCall> },
    ResourceOp(ResourceOpRequest),
    Suspend(SuspensionSpec),
    ArchiveContext(ArchiveBatch),
    Complete(RunTerminal),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectEnvelope {
    pub effect_id: EffectId,
    pub effect: KernelEffect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepOutput {
    pub phase: RunPhase,
    pub effects: Vec<EffectEnvelope>,
    pub observations: Vec<KernelObservation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum KernelObservation {
    RunStarted {
        run_id: String,
    },
    ContextPrepared {
        turn: u32,
        estimated_tokens: u32,
        kernel_text_tokens: u32,
        system_stable_hash: String,
        system_knowledge_hash: String,
        /// SHA-256 of the tool list sent with this request. Providers put tools before the system
        /// prompt, so a change here invalidates the whole cached prefix. It is reported here and
        /// not in [`PrefixFingerprint`], which recorded request digests cover.
        #[serde(default)]
        tools_hash: String,
    },
    ToolGated {
        turn: u32,
        call_id: String,
        tool_name: String,
        verdict: String,
        reason: String,
    },
    RepeatFuseTriggered {
        turn: u32,
        streak: u32,
        stage: String,
    },
    SkillActivated {
        turn: u32,
        skill_name: String,
        lease_turns: Option<u32>,
    },
    SkillExpired {
        turn: u32,
        skill_name: String,
    },
    ContextCompacted {
        turn: u32,
        tier: String,
        archived_units: usize,
        tokens_freed: u32,
    },
    KnowledgeBudgetExceeded {
        turn: u32,
        used_tokens: u32,
        budget_tokens: u32,
    },
    RunSuspended {
        turn: u32,
        suspension_id: SuspensionId,
        suspension_kind: String,
    },
    RunResumed {
        turn: u32,
        suspension_id: SuspensionId,
    },
    /// Emitted once, when the run first becomes tainted.
    RunTainted {
        turn: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    RunCompleted {
        turn: u32,
        reason: TerminationReason,
        total_tokens: u64,
    },
    TokenizerMismatch {
        snapshot_tokenizer: String,
        runtime_tokenizer: String,
    },
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum KernelFault {
    #[error("invalid run configuration: {0}")]
    InvalidConfig(String),
    #[error("kernel is already in terminal phase")]
    AlreadyTerminal,
    #[error("unexpected input '{input}' while kernel is in phase '{phase}'")]
    UnexpectedInput { input: String, phase: String },
    #[error("unknown or already settled effect_id: {0}")]
    UnknownEffectId(String),
    #[error("effect_id '{effect_id}' expected '{expected}', got '{got}'")]
    EffectKindMismatch {
        effect_id: String,
        expected: String,
        got: String,
    },
    #[error("suspension_id mismatch: expected '{expected}', got '{got}'")]
    SuspensionMismatch { expected: String, got: String },
    #[error("invalid snapshot schema version {found}, expected {expected}")]
    UnsupportedSnapshotVersion { found: u32, expected: u32 },
    #[error("corrupt or inconsistent snapshot: {0}")]
    CorruptSnapshot(String),
}

// ── Configuration & Snapshot Types ──────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitialKnowledgeItem {
    pub key: String,
    pub content: String,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryIndexEntry {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillMetadata {
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub when_to_use: Option<String>,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub lease_turns: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionAction {
    Allow,
    Deny,
    Defer,
    AutoOrDefer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionRule {
    pub tool_pattern: String,
    pub action: PermissionAction,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GovernanceConstraint {
    Required {
        tool: String,
        path: String,
    },
    Enum {
        tool: String,
        path: String,
        values: Vec<serde_json::Value>,
    },
    Range {
        tool: String,
        path: String,
        min: f64,
        max: f64,
    },
    PathPrefix {
        tool: String,
        path: String,
        prefixes: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GovernanceRateLimit {
    pub tool: String,
    pub max_calls: u32,
    pub window_ms: u64,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GovernancePolicy {
    #[serde(default = "default_allow")]
    pub default_action: PermissionAction,
    #[serde(default)]
    pub rules: Vec<PermissionRule>,
    #[serde(default)]
    pub vetoes: Vec<String>,
    #[serde(default)]
    pub rate_limits: Vec<GovernanceRateLimit>,
    #[serde(default)]
    pub constraints: Vec<GovernanceConstraint>,
    #[serde(default = "default_true")]
    pub hide_denied_tools: bool,
}

fn default_allow() -> PermissionAction {
    PermissionAction::Allow
}

impl Default for GovernancePolicy {
    fn default() -> Self {
        Self {
            default_action: PermissionAction::Allow,
            rules: Vec::new(),
            vetoes: Vec::new(),
            rate_limits: Vec::new(),
            constraints: Vec::new(),
            hide_denied_tools: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepeatFuseConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_deny_after")]
    pub deny_after: u32,
    #[serde(default = "default_terminate_after")]
    pub terminate_after: u32,
}

fn default_deny_after() -> u32 {
    5
}
fn default_terminate_after() -> u32 {
    8
}

impl Default for RepeatFuseConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            deny_after: 5,
            terminate_after: 8,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BudgetConfig {
    #[serde(default = "default_max_turns")]
    pub max_turns: u32,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub max_wall_clock_ms: Option<u64>,
}

fn default_max_turns() -> u32 {
    25
}

impl Default for BudgetConfig {
    fn default() -> Self {
        Self {
            max_turns: 25,
            max_tokens: None,
            max_wall_clock_ms: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetUsage {
    pub turns_used: u32,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
    pub kernel_text_tokens: u64,
    pub started_at_ms: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptBudgetConfig {
    pub prompt_overhead_tokens: u32,
    pub output_reserve_tokens: u32,
    pub safety_margin_tokens: u32,
}

impl PromptBudgetConfig {
    pub fn reserved_tokens(self) -> u32 {
        self.prompt_overhead_tokens
            .saturating_add(self.output_reserve_tokens)
            .saturating_add(self.safety_margin_tokens)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextConfig {
    pub max_tokens: u32,
    pub micro_threshold: f64,
    pub collapse_threshold: f64,
    pub auto_threshold: f64,
    pub renewal_threshold: f64,
    pub target_after_compress: f64,
    pub snip_per_msg_ratio: f64,
    pub carryover_ratio: f64,
    pub preserve_recent_units: usize,
    pub preserved_tool_results: usize,
    pub knowledge_budget_ratio: f64,
    pub notes_budget_tokens: u32,
    #[serde(default)]
    pub delegate_tool_result_clearing: bool,
    #[serde(default)]
    pub delegate_compaction: bool,
}

impl Default for ContextConfig {
    fn default() -> Self {
        Self {
            max_tokens: 128_000,
            micro_threshold: 0.70,
            collapse_threshold: 0.90,
            auto_threshold: 0.95,
            renewal_threshold: 0.98,
            target_after_compress: 0.65,
            snip_per_msg_ratio: 0.05,
            carryover_ratio: 0.05,
            preserve_recent_units: 2,
            preserved_tool_results: 5,
            knowledge_budget_ratio: 0.25,
            notes_budget_tokens: 600,
            delegate_tool_result_clearing: false,
            delegate_compaction: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunConfig {
    pub run_id: String,
    pub goal: String,
    /// Attachments of the goal (for example, images the user sent with the request).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub goal_attachments: Vec<Attachment>,
    /// Earlier conversation the run continues from, oldest first. The kernel seeds it into context
    /// as ordinary turns (compacted and archived like the run's own) and then clears this field, so
    /// a snapshot does not carry it twice. A `tool` message must answer a tool call of the
    /// assistant message before it, and every such tool call must be answered.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<TurnMessage>,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub directives: Vec<String>,
    #[serde(default)]
    pub initial_knowledge: Vec<InitialKnowledgeItem>,
    #[serde(default)]
    pub memory_index: Vec<MemoryIndexEntry>,
    #[serde(default)]
    pub memory_writes_enabled: bool,
    #[serde(default)]
    pub skills: Vec<SkillMetadata>,
    #[serde(default)]
    pub tools: Vec<ToolSchema>,
    /// The host stores oversized tool results, so `read_result` is offered from the first turn.
    /// Adding it at the first stored result would change the tool list, and with it the prompt
    /// cache prefix, in the middle of the run. SDK drivers set this when they have a blob store.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub offload_results: bool,
    /// How long a person has to answer an approval. `None` waits forever. The kernel only stamps
    /// the deadline on the suspension; the host refuses late answers and reports the timeout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_timeout_ms: Option<u64>,
    /// Optional pre-skill baseline tool names. When `Some`, only tools in
    /// `(baseline ∪ active_skills.allowed_tools) \ DeniedOrVetoed` are exposed.
    #[serde(default)]
    pub exposure_baseline: Option<Vec<String>>,
    #[serde(default)]
    pub governance: GovernancePolicy,
    #[serde(default)]
    pub repeat_fuse: RepeatFuseConfig,
    #[serde(default)]
    pub budget: BudgetConfig,
    #[serde(default)]
    pub context: ContextConfig,
    #[serde(default)]
    pub prompt_budget: PromptBudgetConfig,
    /// Opaque host metadata preserved across checkpoints/suspensions (e.g., Role Team reply targets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_metadata: Option<serde_json::Value>,
}

/// Portable logical snapshot of an active or suspended Run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KernelSnapshot {
    pub schema_version: u32,
    pub run_id: String,
    pub phase: RunPhase,
    pub turn: u32,
    pub next_effect_seq: u64,
    pub next_suspension_seq: u64,
    pub last_now_ms: u64,
    /// Input tokens the provider last reported. Compaction uses it, so it must survive a
    /// restore for the resumed run to render the same prompt as an uninterrupted one.
    #[serde(default)]
    pub last_observed_input_tokens: Option<u32>,
    /// Tokenizer engine active when this snapshot was created (`"cl100k"` or `"heuristic"`).
    #[serde(default = "default_tokenizer_id")]
    pub tokenizer_id: String,
    pub context: crate::context::ContextSnapshot,
    pub turn_settlement: Option<TurnSettlementSnapshot>,
    pub budget_used: BudgetUsage,
    pub repeat_fuse: crate::governance::RepeatFuseSnapshot,
    pub rate_limit_windows: BTreeMap<String, Vec<u64>>,
    pub pending_provider_effect: Option<EffectId>,
    /// Single-turn notices already consumed by the in-flight provider request.
    /// Older snapshots have no replay metadata for a pending provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_provider_notices: Option<Vec<String>>,
    /// The exact state shown to the provider that issued the outstanding calls.
    /// Their prefix is already in context.turns until settlement commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement_state_turn: Option<String>,
    pub final_report_turn: bool,
    pub terminal: Option<RunTerminal>,
    pub config: RunConfig,
    /// Every tool call id this run has issued, so a provider that reuses ids across turns
    /// (or omits them) still gets a fresh one from the kernel after a restore.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub issued_call_ids: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredToolResult {
    pub call_id: String,
    pub tool_name: String,
    pub content: String,
    pub is_error: bool,
    #[serde(default)]
    pub external_handle: Option<ExternalHandle>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PendingEffectKind {
    ExecuteTools {
        call_ids: Vec<String>,
        /// Calls the host must risk-check before running. Kept so `outstanding_effects` can
        /// re-issue the effect exactly after a restore.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        risk_check_call_ids: Vec<String>,
        /// Calls a human approved in the suspension this effect resumed from. Kept so
        /// `outstanding_effects` re-issues the approval after a checkpoint restore.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        human_approved_call_ids: Vec<String>,
    },
    ResourceOp {
        call_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnSettlementSnapshot {
    pub assistant_turn: ProviderTurnResult,
    pub ordered_call_ids: Vec<String>,
    pub call_names: BTreeMap<String, String>,
    pub settled: BTreeMap<String, StoredToolResult>,
    pub pending_effects: BTreeMap<EffectId, PendingEffectKind>,
    pub parked_calls: Vec<ToolCall>,
    #[serde(default)]
    pub parked_risk_checked: BTreeSet<String>,
    pub parked_approvals: Vec<ApprovalRequestItem>,
    #[serde(default)]
    pub queued_suspensions: Vec<SuspensionKind>,
    pub active_suspension: Option<SuspensionSpec>,
}
