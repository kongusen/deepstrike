//! Pure decisions for delegated runs. The SDK owns the tasks and reads the store.
//! Plan the batch once. Validate grants under the store admission lock or a shared
//! local ledger. Retry only the store write, never the accounting decision.

use std::collections::{BTreeMap, BTreeSet};

use ds_kernel::{
    ApprovalDecision, ApprovalRequestItem, InitialKnowledgeItem, MemoryIndexEntry,
    SuspensionResolution,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::host_plan::{PromptMemory, append_memory};
use crate::{ChildApprovalClaim, ChildRunAuthority, LeaseToken};

/// Largest integer representable exactly in every SDK.
pub const MAX_SAFE_TOKENS: u64 = 9_007_199_254_740_991;
const TOKEN_LIMIT: &str = "max_total_tokens_exceeded";
pub const DEFAULT_APPROVAL_TIMEOUT_MS: u64 = 300_000;

/// The kernel enforces call-id uniqueness across a run (including restored
/// turns). A parent checkpoint pins those ids before any delegation is admitted.
/// Content belongs in the conflict check, never in the identity of the call.
#[derive(Debug, Deserialize)]
pub struct Delegation {
    pub parent_turn: Option<u32>,
    pub batch: Option<u64>,
    pub index: Option<u32>,
    pub batch_tokens: Option<u64>,
    pub tenant_id: String,
    pub parent_run_id: String,
    pub parent_call_id: String,
    pub agent_id: String,
    pub goal: String,
    pub background: bool,
    pub context_mode: String,
    #[serde(default)]
    pub artifact_refs: Vec<String>,
    pub previous_run_id: Option<String>,
    #[serde(default)]
    pub history: Vec<ds_kernel::TurnMessage>,
    pub summary: Option<String>,
    #[serde(default)]
    pub contract: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DelegationPlan {
    pub run_id: String,
    pub input_digest: String,
    pub request: Value,
}

fn sorted_digest(mut value: Value) -> String {
    value.sort_all_objects();
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}

// JS serializes 1.0 as 1. The same checkpoint can reach the journal through
// either representation. Restrict normalization to exactly representable integers.
fn normalize_numbers(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(normalize_numbers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_numbers),
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n
                .as_f64()
                .filter(|f| f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0)
            {
                *value = json!(f as i64);
            }
        }
        _ => {}
    }
}

pub(crate) fn digest(mut value: Value) -> String {
    normalize_numbers(&mut value);
    sorted_digest(value)
}

/// Journal keys for durable children may be checked by another language.
pub fn tool_digest(arguments: &Value) -> String {
    digest(arguments.clone())
}

/// Preserve the existing Rust journal for runs without a delegation binding.
pub fn legacy_tool_digest(arguments: &Value) -> String {
    sorted_digest(arguments.clone())
}

/// State read under the journal row lock before accepting a result.
#[derive(Debug, Deserialize)]
pub struct EffectReceipt {
    pub claim_id: Option<String>,
    pub claim_generation: Option<u64>,
    pub call_id: String,
    pub result_envelope_json: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectError {
    Fenced(&'static str),
    Invalid(&'static str),
}

impl From<EffectError> for crate::RuntimeError {
    fn from(value: EffectError) -> Self {
        match value {
            EffectError::Fenced(reason) => Self::FencingRejected(reason.into()),
            EffectError::Invalid(reason) => Self::InvalidInput(reason.into()),
        }
    }
}

/// Bind an irreversible dispatch to its worker and/or delegated attempt.
/// Generation is only unique within an agent. A renewal changes expiry
/// without changing the identity. Never expose a child owner in the journal.
pub fn effect_claim(
    tenant_id: &str,
    lease: Option<&LeaseToken>,
    owner_id: Option<&str>,
    receipt: Option<&EffectReceipt>,
) -> Result<Option<String>, EffectError> {
    if lease.is_some_and(|l| l.tenant_id != tenant_id) {
        return Err(EffectError::Fenced("tool effect tenant mismatch"));
    }
    let claim_id = (lease.is_some() || owner_id.is_some()).then(|| {
        digest(json!([
            tenant_id,
            lease.map(|l| (&l.agent_id, &l.worker_id)),
            owner_id
        ]))
    });
    if let Some(row) = receipt {
        // Only explicit, uncredentialed operator reconciliation may settle
        // another attempt's intent (including pre-migration unknowns).
        if claim_id.is_some()
            && (row.claim_id != claim_id || row.claim_generation != lease.map(|l| l.generation))
        {
            return Err(EffectError::Fenced("stale tool effect claim"));
        }
        // The journal also supports opaque host results (e.g. goal effects).
        // A kernel envelope must be replayable for this exact tool call.
        if let Some(env) = &row.result_envelope_json
            && matches!(
                env.get("kind").and_then(Value::as_str),
                Some(
                    "inline"
                        | "external"
                        | "async_pending"
                        | "defer_requested"
                        | "child_runs_pending"
                )
            )
            && env.get("call_id").and_then(Value::as_str) != Some(row.call_id.as_str())
        {
            return Err(EffectError::Invalid("tool effect result call_id mismatch"));
        }
    }
    Ok(claim_id)
}

/// During tool settlement the provider's prefix remains in the kernel context.
/// Reuse it even when a crash preceded the first group-slot transaction.
fn prefix(turns: &[ds_kernel::context::TurnUnit]) -> Vec<ds_kernel::TurnMessage> {
    turns.iter().flat_map(|unit| unit.to_messages()).collect()
}

pub fn parent_context(
    snapshot: &ds_kernel::KernelSnapshot,
) -> Option<(Vec<ds_kernel::TurnMessage>, String)> {
    let state = snapshot.settlement_state_turn.as_ref()?;
    Some((prefix(&snapshot.context.turns), state.clone()))
}

/// Completed results and manually parked approvals require no execution permit.
pub fn needs_driver(status: &str, approval: bool, has_handler: bool) -> bool {
    status == "running" || (status == "suspended" && approval && has_handler)
}

/// What a stored child row says about where its run stopped.
#[derive(Debug, Clone, Deserialize)]
pub struct StoredEntry {
    pub status: String,
    #[serde(default)]
    pub execution_yielded: bool,
    /// The row holds a suspension snapshot.
    #[serde(default)]
    pub suspended: bool,
    /// A consumed decision for that suspension.
    #[serde(default)]
    pub command: Option<EntryCommand>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryCommand {
    Resolution,
    Cancel,
}

/// Where a child's drive starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntrySource {
    /// A fresh run from its request.
    Start,
    /// Load the run checkpoint. Without one the process stopped between
    /// admission and the first checkpoint: start again with a fresh budget plan.
    Stored,
    /// Continue a suspension with a decision already made.
    Resume,
    /// An approval waits for a decision. It needs no execution authority yet.
    Parked,
    /// A consumed cancellation: settle without driving.
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Entry {
    /// Take a local execution permit before anything else.
    pub permit_first: bool,
    /// Plan the budget and claim a group slot: the run does not exist yet.
    pub admit: bool,
    pub source: EntrySource,
}

/// Decide how a child enters its drive, the same way in every SDK.
/// `resume` is a decision for a suspension of this process's own run.
pub fn child_entry(resume: bool, recovered: Option<&StoredEntry>) -> Entry {
    let Some(row) = recovered else {
        return Entry {
            // A live resume reacquires execution when it drives.
            permit_first: !resume,
            admit: !resume,
            source: if resume {
                EntrySource::Resume
            } else {
                EntrySource::Start
            },
        };
    };
    // A running row that never yielded still owns a Store permit. Reserve its
    // local counterpart before a queued sibling can attempt admission. Yielded
    // and parked rows start free, so their descendants can launch first.
    let permit_first = !resume && row.status == "running" && !row.execution_yielded;
    let source = match (resume, row.suspended, row.command) {
        (true, _, _) | (false, true, Some(EntryCommand::Resolution)) => EntrySource::Resume,
        (false, true, Some(EntryCommand::Cancel)) => EntrySource::Cancel,
        (false, true, None) => EntrySource::Parked,
        (false, false, _) => EntrySource::Stored,
    };
    Entry {
        permit_first,
        admit: false,
        source,
    }
}

/// Compare executable privileges across SDKs, normalizing omitted defaults
/// and tool registration order. A changed contract requires a fresh decision.
pub fn contract_digest(contract: &Value) -> String {
    let mut tools = contract["tools"].as_array().cloned().unwrap_or_default();
    tools.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let governance = match &contract["governance"] {
        Value::Null => json!(ds_kernel::GovernancePolicy::default()),
        raw => serde_json::from_value::<ds_kernel::GovernancePolicy>(raw.clone())
            .map(|g| json!(g))
            .unwrap_or_else(|_| raw.clone()),
    };
    digest(json!({
        "governance": governance, "tools": tools,
        "taint_guard":contract["taint_guard"].as_str().unwrap_or("defer"),
        "system_prompt":contract["system_prompt"].as_str().unwrap_or_default(),
        "memory_policy":contract["memory_policy"].as_str().unwrap_or("inherit_pinned_readonly"),
        "allow_memory_writes":contract["allow_memory_writes"].as_bool().unwrap_or(false),
        "can_spawn_subagents":contract["can_spawn_subagents"].as_bool().unwrap_or(true),
    }))
}

pub(crate) fn delegation_id(tenant: &str, parent: &str, call: &str) -> String {
    let key = digest(json!(["delegation-v1", tenant, parent, call]));
    format!("sub:{key}")
}

impl Delegation {
    pub fn plan(self) -> DelegationPlan {
        let run_id = delegation_id(&self.tenant_id, &self.parent_run_id, &self.parent_call_id);
        let mut request = json!({
            "parent_call_id": self.parent_call_id, "agent_id": self.agent_id, "goal": self.goal,
            "background": self.background, "context_mode": self.context_mode,
            "artifact_refs": self.artifact_refs, "previous_run_id": self.previous_run_id,
            "contract_digest": contract_digest(&self.contract),
        });
        // A restored caller might no longer have the previous prepared request.
        // Use the saved inputs, not whatever the parent is seeing on retry.
        let input_digest = digest(request.clone());
        for (key, value) in [
            ("parent_turn", self.parent_turn.map(u64::from)),
            ("batch", self.batch),
            ("index", self.index.map(u64::from)),
            ("batch_tokens", self.batch_tokens),
        ] {
            if let Some(value) = value {
                request[key] = json!(value);
            }
        }
        request["history"] = json!(self.history);
        request["summary"] = json!(self.summary);
        DelegationPlan {
            run_id,
            input_digest,
            request,
        }
    }
}

/// Called by both Stores while holding the admission lock. An incoming
/// lease must already have passed the live worker/generation/expiry check.
#[derive(Debug, Deserialize)]
pub struct Reclaim {
    pub status: String,
    pub group_active: bool,
    pub same_owner: bool,
    pub previous_lease: Option<LeaseToken>,
    /// Store observed the old generation has closed, independent of host clocks.
    #[serde(default)]
    pub previous_released: bool,
    pub parent_lease: Option<LeaseToken>,
}

#[derive(Debug, Serialize)]
pub struct ReclaimPlan {
    pub action: &'static str,
}

impl Reclaim {
    pub fn plan(self) -> ReclaimPlan {
        let newer = match (&self.previous_lease, &self.parent_lease) {
            (Some(old), Some(new)) => {
                old.tenant_id == new.tenant_id
                    && if old.agent_id == new.agent_id {
                        old.generation < new.generation
                    } else {
                        self.previous_released
                            && (crate::child_wait::lane(&old.tenant_id, &old.agent_id)
                                == new.agent_id
                                || crate::child_wait::lane(&new.tenant_id, &new.agent_id)
                                    == old.agent_id)
                    }
            }
            // An unleased running process cannot be proved dead. An explicit
            // restore of a parked approval can safely transfer its single claim.
            (None, None) => self.status == "suspended",
            _ => false,
        };
        let action = match self.status.as_str() {
            "completed" | "failed" | "cancelled" => "replay",
            "running" | "suspended" if self.group_active && !self.same_owner && newer => "takeover",
            _ => "busy",
        };
        ReclaimPlan { action }
    }
}

/// A host decision is valid only for the exact pending calls. Rust callbacks
/// can supply a list directly, so validate it as strictly as the wire input.
pub fn validate_approval(
    requests: &[ApprovalRequestItem],
    decisions: &[ApprovalDecision],
) -> Result<(), String> {
    validate_decisions(requests, decisions, true)
}

// Legacy host_plan_approval(call_id=...) intentionally leaves other calls
// undecided. The kernel denies omitted calls. Child claims require all calls.
pub(crate) fn validate_decisions(
    requests: &[ApprovalRequestItem],
    decisions: &[ApprovalDecision],
    require_all: bool,
) -> Result<(), String> {
    let mut pending: BTreeSet<_> = requests.iter().map(|r| r.call_id.as_str()).collect();
    if pending.is_empty() || pending.len() != requests.len() {
        return Err("expected distinct pending approval calls".into());
    }
    for decision in decisions {
        if decision.responder.trim().is_empty() {
            return Err("responder must be a non-empty string".into());
        }
        if !pending.remove(decision.call_id.as_str()) {
            return Err(format!(
                "call not pending in this suspension: {}",
                decision.call_id
            ));
        }
    }
    if decisions.is_empty() || (require_all && !pending.is_empty()) {
        return Err("missing approval decision for a pending call".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum CallOverride {
    Flag(bool),
    Detailed {
        approved: bool,
        reason: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalInput {
    pub approved: bool,
    pub responder: String,
    pub reason: Option<String>,
    pub per_call: Option<BTreeMap<String, CallOverride>>,
    #[serde(default)]
    pub abort_turn_on_deny: bool,
}

impl ApprovalInput {
    pub fn resolve(self, requests: &[ApprovalRequestItem]) -> Result<SuspensionResolution, String> {
        let abort_turn_on_deny = self.abort_turn_on_deny;
        Ok(SuspensionResolution::Approval {
            decisions: self.decisions(requests)?,
            abort_turn_on_deny,
        })
    }

    pub fn decisions(
        self,
        requests: &[ApprovalRequestItem],
    ) -> Result<Vec<ApprovalDecision>, String> {
        let mut overrides = self.per_call.unwrap_or_default();
        let decisions: Vec<_> = requests
            .iter()
            .map(|request| {
                let (approved, reason) = match overrides.remove(&request.call_id) {
                    Some(CallOverride::Detailed { approved, reason }) => (approved, reason),
                    Some(CallOverride::Flag(approved)) => (approved, None),
                    None => (self.approved, None),
                };
                ApprovalDecision {
                    call_id: request.call_id.clone(),
                    approved,
                    responder: self.responder.clone(),
                    reason: reason.or_else(|| self.reason.clone()),
                }
            })
            .collect();
        if let Some(id) = overrides.keys().next() {
            return Err(format!(
                "per_call names a call not pending in this suspension: {id}"
            ));
        }
        validate_approval(requests, &decisions)?;
        Ok(decisions)
    }
}

/// Local execution state. Only a settled outcome may publish a terminal phase.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Running,
    Suspended,
    Cancelling,
    Settling,
    Completed,
    Failed,
    Cancelled,
}

impl Phase {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Suspended => "suspended",
            Self::Cancelling => "cancelling",
            Self::Settling => "settling",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    Cancel,
    Resume,
    Suspend,
    Settle,
}

#[derive(Debug, Deserialize)]
pub struct Transition {
    pub phase: Phase,
    pub event: Event,
    /// Present only when the current suspension is an approval.
    pub suspension_id: Option<String>,
    /// The round the caller actually approved, never inferred from the latest run.
    pub expected_suspension_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct TransitionPlan {
    pub phase: Phase,
    pub error: Option<String>,
    /// The owner of this transition must settle a cancellation, even if a
    /// provider finished or the kernel suspended concurrently with the request.
    pub cancelled: bool,
}

impl Transition {
    pub fn plan(self) -> TransitionPlan {
        use Phase::*;
        let mut plan = TransitionPlan {
            phase: self.phase,
            error: None,
            cancelled: false,
        };
        match (self.phase, self.event) {
            (Running, Event::Cancel) => plan.phase = Cancelling,
            (Suspended, Event::Cancel) | (Cancelling, Event::Settle | Event::Suspend) => {
                plan.phase = Settling;
                plan.cancelled = true;
            }
            // Repeated requests are harmless. Once settlement starts the winner is fixed.
            (_, Event::Cancel) => {}
            (Suspended, Event::Resume) => {
                if self.suspension_id.as_deref().is_some_and(|s| !s.is_empty())
                    && self.suspension_id == self.expected_suspension_id
                {
                    plan.phase = Running;
                } else {
                    plan.error = Some("stale_child_approval".into());
                }
            }
            (_, Event::Resume) => plan.error = Some("child_not_suspended".into()),
            (Running, Event::Suspend) => plan.phase = Suspended,
            (Running, Event::Settle) => plan.phase = Settling,
            _ => plan.error = Some("invalid_child_transition".into()),
        }
        plan
    }
}

/// Check both limits only on fresh admission. A resumed child is already
/// counted in runs_active and needs only execution capacity.
#[derive(Debug, Deserialize, Clone, Copy)]
pub struct Capacity {
    pub runs_active: u32,
    pub max_unfinished: Option<u32>,
    pub runs_executing: u32,
    pub max_concurrent: u32,
}

#[derive(Debug, Serialize)]
pub struct CapacityPlan {
    pub error: Option<String>,
}

fn unfinished_error(active: u32, limit: Option<u32>) -> Option<String> {
    limit
        .filter(|&n| active >= n)
        .map(|_| "max_unfinished_exceeded".into())
}

impl Capacity {
    fn full(self) -> bool {
        self.runs_executing >= self.max_concurrent
    }

    pub fn plan(self) -> CapacityPlan {
        let error = unfinished_error(self.runs_active, self.max_unfinished)
            .or_else(|| self.full().then(|| "max_concurrent_exceeded".into()));
        CapacityPlan { error }
    }
}

/// A nested coordinator only lends its parent's permit while the parent
/// depends on a child. A follow-up can wait for the preceding run even when
/// the follow-up itself will run in the background.
pub fn waits_for_child(name: &str, arguments: &Value) -> bool {
    match name {
        "spawn_agent" => arguments["run_in_background"] != true,
        "send_to_agent" => true,
        "wait_agents" => arguments["timeout_ms"].as_f64() != Some(0.0),
        _ => false,
    }
}

#[derive(Debug, Deserialize)]
struct ExecutionCall {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionAction {
    Yield,
    Acquire,
}

#[derive(Debug, Serialize)]
pub struct AuthorityTransition {
    pub authority: ChildRunAuthority,
    /// Store mutation. None leaves both the execution bit and the claim intact.
    pub yielded: Option<bool>,
}

/// Observed under the Store's transaction lock. The decision and consumption
/// of a suspension must occur in the same transaction.
#[derive(Debug, Deserialize)]
pub struct AuthorityInput {
    pub execution: Option<ExecutionAction>,
    #[serde(default)]
    pub yielded: bool,
    pub capacity: Option<Capacity>,
    pub status: String,
    pub group_active: bool,
    pub tainted: bool,
    pub suspension_id: Option<String>,
    pub kind: Option<ds_kernel::SuspensionKind>,
    pub expires_at_ms: Option<u64>,
    pub now_ms: u64,
    pub claim: Option<ChildApprovalClaim>,
    #[serde(default)]
    pub durable: bool,
    pub resume: Option<Value>,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum ClaimedResume {
    Resolve { resolution: SuspensionResolution },
    Cancel { cancel: String },
}

fn valid_resume(value: Option<Value>, requests: &[ApprovalRequestItem]) -> bool {
    match value.and_then(|v| serde_json::from_value::<ClaimedResume>(v).ok()) {
        Some(ClaimedResume::Resolve {
            resolution: SuspensionResolution::Approval { decisions, .. },
        }) => validate_approval(requests, &decisions).is_ok(),
        Some(ClaimedResume::Cancel { cancel }) => !cancel.trim().is_empty(),
        _ => false,
    }
}

impl AuthorityInput {
    pub fn plan(self) -> ChildRunAuthority {
        self.transition().authority
    }

    pub fn transition(self) -> AuthorityTransition {
        let mut yielded = None;
        let status = match (self.status.as_str(), self.claim) {
            ("cancelled", _) => "cancelled",
            (s @ ("completed" | "failed"), None) => s,
            ("completed" | "failed", Some(_)) => "stale",
            ("running" | "suspended", _) if !self.group_active => "cancelled",
            (_, Some(_)) if self.execution.is_some() => "stale",
            ("running", None) => match self.execution {
                Some(ExecutionAction::Yield) => {
                    yielded = Some(true);
                    "waiting"
                }
                Some(ExecutionAction::Acquire) if self.yielded => {
                    if self.capacity.is_none_or(Capacity::full) {
                        "busy"
                    } else {
                        yielded = Some(false);
                        "running"
                    }
                }
                None if self.yielded => "waiting",
                _ => "running",
            },
            ("suspended", None) => "suspended",
            ("suspended", Some(claim)) => {
                let exact = !claim.suspension_id.is_empty()
                    && self.suspension_id.as_ref() == Some(&claim.suspension_id)
                    && !claim.requests.is_empty()
                    && matches!(self.kind, Some(ds_kernel::SuspensionKind::Approval { requests })
                        if requests == claim.requests);
                let cancelling = self
                    .resume
                    .as_ref()
                    .is_some_and(|r| r.get("cancel").is_some());
                if !exact
                    || ((self.durable || cancelling) && !valid_resume(self.resume, &claim.requests))
                {
                    "stale"
                } else if self
                    .expires_at_ms
                    .is_some_and(|expiry| expiry <= self.now_ms)
                {
                    "expired"
                } else if !cancelling && self.capacity.is_some_and(Capacity::full) {
                    "busy"
                } else {
                    // A cancellation consumes the exact round only for settlement.
                    // Subsequent dispatch reads must still see a yielded run.
                    yielded = Some(cancelling);
                    "running"
                }
            }
            _ => "stale",
        };
        AuthorityTransition {
            authority: ChildRunAuthority {
                status: status.into(),
                tainted: self.tainted,
            },
            yielded,
        }
    }
}

fn default_depth() -> u32 {
    3
}
fn enabled() -> bool {
    true
}

/// Local checks for both spawn and follow-up. Resuming retains the old admission.
#[derive(Debug, Deserialize)]
pub struct Admission {
    pub depth: u32,
    #[serde(default = "default_depth")]
    pub max_depth: u32,
    pub started: u32,
    pub max_total_runs: Option<u32>,
    pub background: bool,
    #[serde(default = "enabled")]
    pub allow_background: bool,
}

#[derive(Debug, Serialize)]
pub struct AdmissionPlan {
    pub started: u32,
    pub error: Option<String>,
}

impl Admission {
    pub fn plan(self) -> AdmissionPlan {
        let error = if self.depth >= self.max_depth {
            Some(format!("max_spawn_depth ({}) exceeded", self.max_depth))
        } else if let Some(limit) = self.max_total_runs.filter(|&limit| self.started >= limit) {
            Some(format!("max_total_runs ({limit}) exceeded"))
        } else if self.background && !self.allow_background {
            Some("background subagents are disabled by host policy".into())
        } else {
            None
        };
        AdmissionPlan {
            started: self.started.saturating_add(u32::from(error.is_none())),
            error,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize)]
pub struct Budget {
    pub max_tokens: Option<u64>,
    pub tokens_used: u64,
    pub cost_used_usd: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct TokenBalance {
    pub max_tokens: Option<u64>,
    pub tokens_used: u64,
}

#[derive(Debug, Deserialize)]
pub struct BudgetInput {
    pub budget: Budget,
    #[serde(default)]
    pub tokens_reserved: u64,
    pub token_grant: Option<u64>,
    pub group: Option<TokenBalance>,
    pub resume: Option<TokenBalance>,
    pub max_total_cost_usd: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct BudgetPlan {
    pub budget: Budget,
    /// Kernel cap for this run, inclusive of any turns already in the snapshot.
    pub max_tokens: Option<u64>,
    pub error: Option<String>,
}

fn tighter(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        _ => a.or(b),
    }
}

#[derive(Debug, Deserialize)]
pub struct BatchCall {
    pub id: String,
    pub name: String,
}

/// An ordered execute_tools effect. Only delegation calls share the balance.
#[derive(Debug, Deserialize)]
pub struct Batch {
    pub calls: Vec<BatchCall>,
    pub max_tokens: Option<u64>,
    pub tokens_used: u64,
    pub tokens_reserved: u64,
    pub max_tokens_per_child: Option<u64>,
    /// A partial replay reuses the original divisor and balance. The live
    /// admission transaction still checks the remaining group headroom.
    pub batch_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchEntry {
    pub call_id: String,
    pub index: u32,
    pub token_grant: Option<u64>,
    pub batch_tokens: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct BatchPlan {
    pub entries: Vec<BatchEntry>,
}

impl Batch {
    pub fn plan(self) -> BatchPlan {
        let calls: Vec<_> = self
            .calls
            .into_iter()
            .filter(|call| matches!(call.name.as_str(), "spawn_agent" | "send_to_agent"))
            .collect();
        let count = calls.len() as u64;
        let batch_tokens = self.batch_tokens.or_else(|| {
            self.max_tokens.map(|limit| {
                limit
                    .saturating_sub(self.tokens_used)
                    .saturating_sub(self.tokens_reserved)
            })
        });
        let entries = calls
            .into_iter()
            .enumerate()
            .map(|(i, call)| {
                // A single uncapped delegation may itself delegate. Leave the
                // balance available to its descendants and recheck it on resume.
                let token_grant = if count == 1 && self.max_tokens_per_child.is_none() {
                    None
                } else {
                    let share = batch_tokens.map(|n| n / count + u64::from((i as u64) < n % count));
                    tighter(share, self.max_tokens_per_child)
                };
                BatchEntry {
                    call_id: call.id,
                    index: i as u32,
                    token_grant,
                    batch_tokens,
                }
            })
            .collect();
        BatchPlan { entries }
    }
}

#[derive(Debug, Deserialize)]
pub struct Reservation {
    pub max_tokens: Option<u64>,
    pub tokens_used: u64,
    pub tokens_reserved: u64,
    pub token_grant: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct ReservationPlan {
    pub token_grant: Option<u64>,
    pub error: Option<String>,
}

impl Reservation {
    /// Storeless coordinators already hold the tree's execution semaphore.
    /// Check both remaining limits under the same local ledger lock.
    pub fn plan_local(self, runs_active: u32, max_unfinished: Option<u32>) -> ReservationPlan {
        if let Some(error) = unfinished_error(runs_active, max_unfinished) {
            return ReservationPlan {
                token_grant: None,
                error: Some(error),
            };
        }
        self.plan()
    }

    /// Check a fixed grant without silently shrinking it for a late caller.
    pub fn plan(self) -> ReservationPlan {
        let requested = self.token_grant.unwrap_or(1);
        if !(1..=MAX_SAFE_TOKENS).contains(&requested)
            || self
                .tokens_reserved
                .saturating_add(self.token_grant.unwrap_or_default())
                > MAX_SAFE_TOKENS
            || self.max_tokens.is_some_and(|limit| {
                requested
                    > limit
                        .saturating_sub(self.tokens_used)
                        .saturating_sub(self.tokens_reserved)
            })
        {
            return ReservationPlan {
                token_grant: None,
                error: Some(TOKEN_LIMIT.into()),
            };
        }
        ReservationPlan {
            token_grant: self.token_grant,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct NoticeSlot {
    pub batch: u64,
    pub ready: bool,
}

#[derive(Debug, Serialize)]
pub struct RestoreEntry<T> {
    pub row: T,
    pub replay: bool,
}

#[derive(Debug, Serialize)]
pub struct RestoreOrder<T> {
    pub last_batch: u64,
    pub entries: Vec<RestoreEntry<T>>,
}

/// Store timestamps can tie, and run IDs are hashes. Reconstruct queue order
/// from the original positions. Legacy rows keep their relative order and
/// legacy parents without a cursor do not republish old notifications.
pub fn restore_order<T>(
    cursor: Option<u64>,
    mut rows: Vec<T>,
    position: impl Fn(&T) -> (Option<u64>, Option<u64>),
) -> RestoreOrder<T> {
    rows.sort_by_key(&position);
    let mut last_batch = cursor.unwrap_or_default();
    let entries = rows
        .into_iter()
        .map(|row| {
            let batch = position(&row).0.unwrap_or_default();
            last_batch = last_batch.max(batch);
            RestoreEntry {
                row,
                replay: cursor.is_some_and(|seen| batch > seen),
            }
        })
        .collect();
    RestoreOrder {
        last_batch,
        entries,
    }
}

/// Slots are in submission order. Never emit a partial batch or allow a
/// later, faster batch to pass a pending one.
pub fn ready_prefix(pending: &[NoticeSlot]) -> usize {
    ready_prefix_through(pending, None)
}

pub fn ready_prefix_through(pending: &[NoticeSlot], through_batch: Option<u64>) -> usize {
    let mut count = 0;
    for batch in pending.chunk_by(|a, b| a.batch == b.batch) {
        if through_batch.is_some_and(|limit| batch[0].batch > limit)
            || !batch.iter().all(|entry| entry.ready)
        {
            break;
        }
        count += batch.len();
    }
    count
}

/// Serialize directly in the requested order, including numeric-looking keys
/// that JavaScript objects would reorder. Preserve the public results map.
pub fn ordered_results(run_ids: &[String], results: &Value) -> String {
    let mut seen = BTreeSet::new();
    let mut output = String::from("{\"results\":{");
    for id in run_ids {
        if let Some(result) = results.get(id)
            && seen.insert(id)
        {
            if seen.len() > 1 {
                output.push(',');
            }
            output.push_str(&json!(id).to_string());
            output.push(':');
            let mut result = result.clone();
            result.sort_all_objects();
            output.push_str(&result.to_string());
        }
    }
    output.push_str("}}");
    output
}

impl BudgetInput {
    pub fn plan(self) -> BudgetPlan {
        let mut budget = self.budget;
        if let Some(group) = self.group {
            // Group and local observations overlap. Adding them would charge a child twice.
            budget.tokens_used = budget.tokens_used.max(group.tokens_used);
            budget.max_tokens = tighter(budget.max_tokens, group.max_tokens);
        }
        // An existing grant is inclusive of the child's own usage. Sibling
        // overruns must not decide which already admitted result can be shown.
        let remaining = match self.token_grant {
            Some(grant) => tighter(Some(grant), budget.max_tokens),
            None => budget.max_tokens.map(|cap| {
                cap.saturating_sub(budget.tokens_used)
                    .saturating_sub(self.tokens_reserved)
            }),
        };
        let max_tokens = tighter(
            remaining,
            self.resume.and_then(|snapshot| snapshot.max_tokens),
        );
        let used = self.resume.map_or(0, |snapshot| snapshot.tokens_used);
        let error = if max_tokens.is_some_and(|cap| used >= cap) {
            Some(TOKEN_LIMIT.into())
        } else if self.resume.is_none()
            && self
                .max_total_cost_usd
                .is_some_and(|cap| budget.cost_used_usd >= cap)
        {
            Some("max_total_cost_usd_exceeded".into())
        } else {
            None
        };
        BudgetPlan {
            budget,
            max_tokens,
            error,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Completed,
    Failed,
    Cancelled,
    Suspended,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Suspended => "suspended",
        }
    }
}

/// Reconcile after an idempotent completion. Group cancellation can win even
/// after the coordinator has elected a settler. Never publish speculative output.
#[derive(Debug, Deserialize)]
pub struct Publish {
    pub status: Status,
    pub stored_status: String,
}

#[derive(Debug, Serialize)]
pub struct PublishPlan {
    pub status: Status,
    /// Present only when the Store supersedes the local result.
    pub reason: Option<String>,
    pub error: Option<String>,
}

impl Publish {
    pub fn plan(self) -> PublishPlan {
        let mut plan = PublishPlan {
            status: self.status,
            reason: None,
            error: None,
        };
        match self.stored_status.as_str() {
            s if s == self.status.as_str() && self.status != Status::Suspended => {}
            "cancelled" => {
                plan.status = Status::Cancelled;
                plan.reason = Some("group_cancelled".into());
            }
            other => {
                plan.status = Status::Failed;
                plan.error = Some(format!("unexpected stored status {other}"));
            }
        }
        plan
    }
}

#[derive(Debug, Deserialize)]
pub struct Settlement {
    pub budget: Budget,
    pub token_grant: Option<u64>,
    pub tokens_used: u64,
    /// None means estimation failed. A host without an estimator supplies zero.
    pub estimate: Option<f64>,
    pub status: Status,
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SettlementPlan {
    pub budget: Budget,
    pub cost_used_usd: f64,
    pub status: Status,
    pub reason: Option<String>,
    pub suppress_output: bool,
}

impl Settlement {
    pub fn plan(self) -> SettlementPlan {
        let mut budget = self.budget;
        let mut status = self.status;
        let mut reason = self.reason;
        let mut cost_used_usd = 0.0;
        let mut suppress_output = false;
        // Snapshots include the full run's usage. Only a terminal transition charges it.
        if status != Status::Suspended {
            let estimate = self.estimate.filter(|n| n.is_finite());
            cost_used_usd = estimate.unwrap_or_default().max(0.0);
            budget.tokens_used = budget.tokens_used.saturating_add(self.tokens_used);
            // Keep even an overflowing total above every finite limit and JSON-serializable.
            budget.cost_used_usd = (budget.cost_used_usd + cost_used_usd).min(f64::MAX);
            let over = match self.token_grant {
                Some(grant) => self.tokens_used > grant,
                None => budget
                    .max_tokens
                    .is_some_and(|cap| budget.tokens_used > cap),
            };
            let failure = match status {
                Status::Failed if matches!(reason.as_deref(), Some("max_tokens" | "MaxTokens")) => {
                    Some(TOKEN_LIMIT)
                }
                Status::Completed if over => Some(TOKEN_LIMIT),
                Status::Completed if estimate.is_none() => Some("child_cost_estimation_failed"),
                _ => None,
            };
            if let Some(code) = failure {
                status = Status::Failed;
                reason = Some(code.into());
                suppress_output = true;
            }
        }
        SettlementPlan {
            budget,
            cost_used_usd,
            status,
            reason,
            suppress_output,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentContextMode {
    InheritSummary = 1,
    ForkPrefix = 2,
    #[default]
    #[serde(other)]
    Isolated = 0,
}

impl SubagentContextMode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "inherit_summary" => Self::InheritSummary,
            "fork_prefix" => Self::ForkPrefix,
            _ => Self::Isolated,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentMemoryPolicy {
    #[default]
    InheritPinnedReadonly,
    OwnNamespace = 2,
    #[serde(other)]
    Isolated = 1,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct SubagentPolicy {
    pub context_mode: SubagentContextMode,
    pub memory_policy: SubagentMemoryPolicy,
    pub allow_memory_writes: bool,
    pub can_spawn_subagents: bool,
}

impl Default for SubagentPolicy {
    fn default() -> Self {
        Self {
            context_mode: SubagentContextMode::default(),
            memory_policy: SubagentMemoryPolicy::default(),
            allow_memory_writes: false,
            can_spawn_subagents: true,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct Context {
    #[serde(default)]
    pub policy: SubagentPolicy,
    pub parent_agent_id: String,
    pub shared_memory_agent_id: Option<String>,
    pub has_store: bool,
    pub parent_tainted: bool,
    pub history_tainted: bool,
    pub group_tainted: bool,
    pub depth: u32,
    #[serde(default = "default_depth")]
    pub max_depth: u32,
}

#[derive(Debug, Serialize)]
pub struct ContextPlan {
    pub tainted: bool,
    pub can_spawn: bool,
    pub fork_prefix: bool,
    pub inherit_summary: bool,
    pub read_own: bool,
    pub shared_id: Option<String>,
    pub memory_writes_enabled: bool,
}

impl Context {
    pub fn plan(self) -> ContextPlan {
        let tainted = self.parent_tainted || self.history_tainted || self.group_tainted;
        let policy = self.policy;
        let memory = self.has_store && policy.memory_policy != SubagentMemoryPolicy::Isolated;
        let read_own = memory && policy.memory_policy == SubagentMemoryPolicy::OwnNamespace;
        let shared_id = match (memory, read_own) {
            (false, _) => None,
            (true, true) => self.shared_memory_agent_id,
            (true, false) => Some(self.shared_memory_agent_id.unwrap_or(self.parent_agent_id)),
        };
        ContextPlan {
            tainted,
            can_spawn: policy.can_spawn_subagents && self.depth.saturating_add(1) < self.max_depth,
            fork_prefix: policy.context_mode == SubagentContextMode::ForkPrefix,
            inherit_summary: policy.context_mode == SubagentContextMode::InheritSummary,
            read_own,
            shared_id,
            memory_writes_enabled: memory && policy.allow_memory_writes && !tainted,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Knowledge {
    pub parent_summary: Option<String>,
    pub artifact_refs: Vec<String>,
    pub own: Vec<PromptMemory>,
    pub shared: Vec<PromptMemory>,
    pub index_memory: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct KnowledgePlan {
    pub initial_knowledge: Vec<InitialKnowledgeItem>,
    pub memory_index: Vec<MemoryIndexEntry>,
}

impl Knowledge {
    pub fn plan(self) -> KnowledgePlan {
        let mut plan = KnowledgePlan::default();
        if let Some(content) = self.parent_summary.filter(|s| !s.is_empty()) {
            plan.initial_knowledge.push(InitialKnowledgeItem {
                key: "parent_task_summary".into(),
                content,
                pinned: false,
            });
        }
        if !self.artifact_refs.is_empty() {
            let mut content = String::from("Referenced parent artifacts / handles:");
            for reference in self.artifact_refs {
                content.push_str("\n- ");
                content.push_str(&reference);
            }
            plan.initial_knowledge.push(InitialKnowledgeItem {
                key: "handoff_artifacts".into(),
                content,
                pinned: false,
            });
        }
        append_memory(
            self.own,
            self.shared.into_iter().filter(|doc| doc.pinned),
            self.index_memory,
            &mut plan.initial_knowledge,
            &mut plan.memory_index,
        );
        plan
    }
}

/// A child was refused before its run existed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Rejection {
    /// The code returned to the parent, worded as the coordinator's own checks word it.
    pub error: String,
    /// Give back the run the coordinator counted locally: no run exists.
    pub refund_started: bool,
    /// Tell a background parent. A conflicting delegation never notifies.
    pub notify: bool,
}

/// Classify an admission failure from the budget planner or any store, by its
/// message. `None` means the error is no refusal and the caller fails the run as usual.
pub fn admission_rejection(message: &str) -> Option<Rejection> {
    let reject = |error: String, refund_started: bool| {
        Some(Rejection {
            notify: error != "delegation_conflict",
            error,
            refund_started,
        })
    };
    let between = |start: &str, end: &str| {
        let rest = &message[message.find(start)? + start.len()..];
        Some(&rest[..rest.find(end)?])
    };
    if message.contains("delegation_conflict") {
        return reject("delegation_conflict".into(), false);
    }
    // Budget refusals keep the started count: the run counted against the budget.
    for code in ["max_total_tokens_exceeded", "max_total_cost_usd_exceeded"] {
        if message.contains(code) {
            return reject(code.into(), false);
        }
    }
    for code in ["max_concurrent_exceeded", "max_unfinished_exceeded"] {
        if message.contains(code) {
            return reject(code.into(), true);
        }
    }
    if let Some(status) = message
        .find("run_group '")
        .and_then(|_| between("' is '", "'"))
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
    {
        return reject(format!("group_{status}"), true);
    }
    if between("spawn_depth ", " exceeds max_spawn_depth ").is_some() {
        return reject("max_spawn_depth_exceeded".into(), true);
    }
    if let Some(limit) = message
        .find(" reached max_total_runs ")
        .map(|i| &message[i + " reached max_total_runs ".len()..])
        .map(|rest| {
            rest.split(|c: char| !c.is_ascii_digit())
                .next()
                .unwrap_or("")
        })
        .filter(|n| !n.is_empty())
    {
        return reject(format!("max_total_runs ({limit}) exceeded"), true);
    }
    None
}

/// Format the same model-visible notice in every SDK. Count Unicode scalar values,
/// so truncation cannot leave a lone UTF-16 surrogate in a host control command.
pub fn notice(run_id: &str, agent_id: &str, status: Status, detail: &str) -> String {
    let header = format!(
        "[SUBAGENT_EVENT run_id={run_id} agent_id={agent_id} status={}",
        status.as_str()
    );
    match status {
        Status::Suspended => format!("{header} suspension_id={detail}] awaiting approval"),
        Status::Completed => format!("{header}] {detail:.600}"),
        Status::Cancelled | Status::Failed => format!("{header}] {detail}"),
    }
}

/// The native boundary is a single tagged request. Rust SDK callers use the same
/// typed decisions directly without a JSON round trip.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    EffectLegacy(crate::reconciliation::LegacyMatch),
    RunOpen {
        mode: crate::run_save::OpenMode,
        stored: bool,
        leased: bool,
        durable_child: bool,
        host_metadata: Option<Value>,
    },
    RunCheckpoint {
        #[serde(flatten)]
        checkpoint: Box<crate::run_save::Checkpoint>,
        host_metadata: Option<Value>,
    },
    RunHandsOff {
        kind: ds_kernel::SuspensionKind,
        stored: bool,
        leased: bool,
    },
    RunSuspend {
        #[serde(flatten)]
        suspension: Box<crate::run_save::Suspension>,
        host_metadata: Option<Value>,
    },
    ModelPrepare {
        scope: crate::model::Scope,
        request: Box<ds_kernel::PreparedRequest>,
        model_id: String,
        previous_digest: Option<String>,
        mode: crate::model::RecoveryMode,
        saved: Option<Box<crate::model::Attempt>>,
    },
    ModelDispatch {
        attempt: Box<crate::model::Attempt>,
        max_tokens: Option<u64>,
        #[serde(default)]
        total_tokens: u64,
        recovery: Option<crate::model::Recovery>,
    },
    ModelRecord {
        attempt: Option<Box<crate::model::Attempt>>,
        scope: crate::model::Scope,
        previous_digest: Option<String>,
        request: Box<ds_kernel::PreparedRequest>,
        response: ds_kernel::ProviderTurnResult,
        model_id: String,
        recorded_at_ms: u64,
    },
    ModelReplay {
        scope: crate::model::Scope,
        previous_digest: Option<String>,
        request: Box<ds_kernel::PreparedRequest>,
        receipt: Box<crate::model::Receipt>,
    },
    EffectLookup {
        intent: Box<crate::ToolEffectRecord>,
    },
    BusinessKey {
        tenant_id: String,
        business_key: String,
    },
    BusinessCheck(Box<crate::business::Check>),
    Rpc(crate::rpc::Input),
    RpcReceipt(crate::rpc::ReceiptCheck),
    EffectKey {
        tenant_id: String,
        run_id: String,
        call_id: String,
    },
    Reconcile {
        intent: Box<crate::ToolEffectRecord>,
        receipt: crate::reconciliation::ExternalReceipt,
        now_ms: u64,
    },
    ReconcileCommit {
        stored: Box<crate::ToolEffectRecord>,
        cmd: Box<crate::FinishToolEffectCmd>,
    },
    ApprovalCheckpoint {
        pending: crate::resolution::PendingApproval,
        claim: String,
        now_ms: u64,
    },
    ValidateResume {
        loaded: Box<crate::LoadedSuspension>,
        governance: ds_kernel::GovernancePolicy,
        resolution: SuspensionResolution,
        now_ms: u64,
    },
    PeerReply {
        tenant_id: String,
        peer_reply: Value,
        output: String,
        is_error: bool,
        tainted: bool,
        now_ms: u64,
    },
    RunAttempt {
        host_metadata: Option<Value>,
    },
    RunFollowUp {
        tenant_id: String,
        agent_id: String,
        run_id: String,
        host_metadata: Option<Value>,
        follow_up: crate::host_plan::RunFollowUp,
        tainted: bool,
        now_ms: u64,
    },
    WaitQueued {
        tenant_id: String,
        parent_run_id: String,
        item: DelegationPlan,
        existing_digest: Option<String>,
        contract: Option<Value>,
    },
    WaitLane {
        tenant_id: String,
        agent_id: String,
    },
    WaitBatch {
        tenant_id: String,
        agent_id: String,
        dispatch_lane: Option<String>,
        batch: Box<crate::WakeupBatch>,
    },
    WaitPending {
        tenant_id: String,
        run_id: String,
        call_id: String,
        name: String,
        args: Value,
        contracts: Value,
    },
    WaitCheckpoint {
        batch: Box<crate::WakeupBatch>,
        checkpoint: Box<crate::RunCheckpoint>,
    },
    WaitRoute {
        batch: Box<crate::WakeupBatch>,
        loaded: Option<Box<crate::LoadedSuspension>>,
        contracts: Value,
        now_ms: u64,
    },
    WaitFinish {
        batch: Box<crate::WakeupBatch>,
        loaded: Box<crate::LoadedSuspension>,
        outputs: BTreeMap<String, String>,
        delegations: crate::run_save::Delegations,
        tainted: bool,
        now_ms: u64,
    },
    Delegation(Delegation),
    Batch(Batch),
    Reservation(Reservation),
    LocalReservation {
        runs_active: u32,
        max_unfinished: Option<u32>,
        #[serde(flatten)]
        reservation: Reservation,
    },
    RestoreOrder {
        cursor: Option<u64>,
        slots: Vec<(Option<u64>, Option<u64>)>,
    },
    ReadyPrefix {
        pending: Vec<NoticeSlot>,
        through_batch: Option<u64>,
    },
    OrderedResults {
        run_ids: Vec<String>,
        results: Value,
    },
    ToolDigest {
        arguments: Value,
    },
    EffectClaim {
        tenant_id: String,
        lease: Option<LeaseToken>,
        owner_id: Option<String>,
        receipt: Option<EffectReceipt>,
    },
    ParentContext {
        turns: Vec<ds_kernel::context::TurnUnit>,
        state_turn: Option<String>,
    },
    Checkpoint {
        #[serde(flatten)]
        dispatch: crate::run_save::Dispatch,
        calls: Vec<(String, bool)>,
    },
    Recovery {
        status: String,
        approval: bool,
        has_handler: bool,
    },
    ChildEntry {
        #[serde(default)]
        resume: bool,
        #[serde(default)]
        recovered: Option<StoredEntry>,
    },
    Contract {
        contract: Value,
    },
    Reclaim(Reclaim),
    Approval {
        requests: Vec<ApprovalRequestItem>,
        decision: ApprovalInput,
    },
    ApprovalTimeout {
        timeout_ms: Option<u64>,
    },
    Transition(Transition),
    Capacity(Capacity),
    ExecutionBatch {
        calls: Vec<ExecutionCall>,
    },
    AuthorityTransition(AuthorityInput),
    Authority(AuthorityInput),
    Admission(Admission),
    Budget(BudgetInput),
    Settlement(Settlement),
    Publish(Publish),
    Context(Context),
    Knowledge(Knowledge),
    ArchiveCheck {
        metadata: Option<Value>,
        enabled: bool,
    },
    DecisionKey {
        event: crate::model_archive::DecisionEvent,
    },
    DecisionAppend(Box<crate::model_archive::Append>),
    DecisionRead(crate::model_archive::Read),
    ArchiveRead {
        tenant_id: String,
        agent_id: String,
        run_id: String,
        trace: crate::model_archive::DecisionTrace,
    },
    Notice {
        run_id: String,
        agent_id: String,
        status: Status,
        detail: String,
    },
    AdmissionRejection {
        message: String,
    },
}

pub fn plan_json(input: &str) -> serde_json::Result<String> {
    match serde_json::from_str(input)? {
        Request::RunOpen {
            mode,
            stored,
            leased,
            durable_child,
            host_metadata,
        } => serde_json::to_string(
            &crate::run_save::open(mode, stored, leased, durable_child, host_metadata)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::RunCheckpoint {
            checkpoint,
            host_metadata,
        } => {
            let (cmd, host_metadata) = checkpoint
                .plan(host_metadata)
                .map_err(serde::de::Error::custom)?;
            serde_json::to_string(&json!({"cmd": cmd, "host_metadata": host_metadata}))
        }
        Request::RunHandsOff {
            kind,
            stored,
            leased,
        } => serde_json::to_string(
            &crate::run_save::hands_off(&kind, stored, leased).map_err(serde::de::Error::custom)?,
        ),
        Request::RunSuspend {
            suspension,
            host_metadata,
        } => {
            let (cmd, host_metadata) = suspension
                .plan(host_metadata)
                .map_err(serde::de::Error::custom)?;
            serde_json::to_string(&json!({"cmd": cmd, "host_metadata": host_metadata}))
        }
        Request::ModelPrepare {
            scope,
            request,
            model_id,
            previous_digest,
            mode,
            saved,
        } => serde_json::to_string(
            &crate::model::Attempt::prepare(
                scope,
                &request,
                model_id,
                previous_digest,
                mode,
                saved.as_deref(),
            )
            .map_err(serde::de::Error::custom)?,
        ),
        Request::ModelDispatch {
            attempt,
            max_tokens,
            total_tokens,
            recovery,
        } => serde_json::to_string(
            &attempt
                .dispatch(max_tokens, total_tokens, recovery)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::ModelRecord {
            attempt,
            scope,
            previous_digest,
            request,
            response,
            model_id,
            recorded_at_ms,
        } => serde_json::to_string(
            &crate::model::Receipt::record_attempt(
                scope,
                &request,
                response,
                model_id,
                recorded_at_ms,
                previous_digest,
                attempt.as_deref(),
            )
            .map_err(serde::de::Error::custom)?,
        ),
        Request::ModelReplay {
            scope,
            previous_digest,
            request,
            receipt,
        } => serde_json::to_string(
            &receipt
                .replay(&scope, &request, previous_digest.as_deref())
                .map_err(serde::de::Error::custom)?,
        ),
        Request::EffectLegacy(check) => serde_json::to_string(&check.allowed()),
        Request::BusinessKey {
            tenant_id,
            business_key,
        } => serde_json::to_string(
            &crate::business::key(&tenant_id, &business_key).map_err(serde::de::Error::custom)?,
        ),
        Request::BusinessCheck(check) => {
            serde_json::to_string(&check.plan().map_err(serde::de::Error::custom)?)
        }
        Request::EffectLookup { intent } => serde_json::to_string(
            &crate::reconciliation::lookup(&intent).map_err(serde::de::Error::custom)?,
        ),
        Request::Rpc(input) => serde_json::to_string(&input.plan()),
        Request::RpcReceipt(input) => serde_json::to_string(&input.action()),
        Request::EffectKey {
            tenant_id,
            run_id,
            call_id,
        } => serde_json::to_string(&crate::reconciliation::effect_key(
            &tenant_id, &run_id, &call_id,
        )),
        Request::Reconcile {
            intent,
            receipt,
            now_ms,
        } => serde_json::to_string(
            &crate::reconciliation::plan(&intent, receipt, now_ms)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::ReconcileCommit { stored, cmd } => serde_json::to_string(
            &crate::reconciliation::can_commit(&stored, &cmd).map_err(serde::de::Error::custom)?,
        ),
        Request::WaitQueued {
            tenant_id,
            parent_run_id,
            item,
            existing_digest,
            contract,
        } => serde_json::to_string(
            &crate::child_wait::queued(
                &tenant_id,
                &parent_run_id,
                &item,
                existing_digest.as_deref(),
                contract.as_ref(),
            )
            .map_err(serde::de::Error::custom)?,
        ),
        Request::ApprovalCheckpoint {
            pending,
            claim,
            now_ms,
        } => serde_json::to_string(&pending.can_commit(&claim, now_ms)),
        Request::ValidateResume {
            loaded,
            governance,
            resolution,
            now_ms,
        } => {
            // Restore uses the saved policy. Never resume under a different
            // host policy, even for a lease parked before contract digests.
            if loaded.snapshot.config.governance != governance {
                return Err(serde::de::Error::custom("resume_contract_changed"));
            }
            crate::resolution::validate_snapshot(&loaded)
                .and_then(|_| {
                    crate::resolution::validate_result(&loaded, &resolution, now_ms, true)
                })
                .map_err(serde::de::Error::custom)?;
            serde_json::to_string(&resolution)
        }
        Request::PeerReply {
            tenant_id,
            peer_reply,
            output,
            is_error,
            tainted,
            now_ms,
        } => serde_json::to_string(&crate::host_plan::build_peer_reply_follow_up_event(
            &tenant_id,
            Some(&json!({"peer_reply":peer_reply})),
            &Value::Null,
            &output,
            is_error,
            tainted,
            now_ms,
        )),
        Request::RunAttempt { host_metadata } => {
            serde_json::to_string(&crate::host_plan::run_attempt(host_metadata.as_ref()))
        }
        Request::RunFollowUp {
            tenant_id,
            agent_id,
            run_id,
            host_metadata,
            follow_up,
            tainted,
            now_ms,
        } => serde_json::to_string(
            &crate::host_plan::build_run_follow_up_event(
                &tenant_id,
                &agent_id,
                &run_id,
                host_metadata.as_ref(),
                follow_up,
                tainted,
                now_ms,
            )
            .map_err(serde::de::Error::custom)?,
        ),
        Request::WaitLane {
            tenant_id,
            agent_id,
        } => serde_json::to_string(&crate::child_wait::lane(&tenant_id, &agent_id)),
        Request::WaitBatch {
            tenant_id,
            agent_id,
            dispatch_lane,
            batch,
        } => serde_json::to_string(&crate::inbox::valid_batch(
            &batch,
            &tenant_id,
            &agent_id,
            dispatch_lane.as_deref(),
        )),
        Request::WaitPending {
            tenant_id,
            run_id,
            call_id,
            name,
            args,
            contracts,
        } => serde_json::to_string(&crate::child_wait::pending(
            &tenant_id, &run_id, &call_id, &name, &args, &contracts,
        )),
        Request::WaitCheckpoint { batch, checkpoint } => {
            serde_json::to_string(&crate::child_wait::checkpoint_ready(&batch, &checkpoint))
        }
        Request::WaitRoute {
            batch,
            loaded,
            contracts,
            now_ms,
        } => serde_json::to_string(
            &crate::child_wait::route(&batch, loaded.as_deref(), &contracts, now_ms)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::WaitFinish {
            batch,
            loaded,
            outputs,
            delegations,
            tainted,
            now_ms,
        } => serde_json::to_string(
            &crate::child_wait::finish(*loaded, &batch, outputs, &delegations, tainted, now_ms)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::Delegation(request) => serde_json::to_string(&request.plan()),
        Request::Batch(input) => serde_json::to_string(&input.plan()),
        Request::Reservation(input) => serde_json::to_string(&input.plan()),
        Request::LocalReservation {
            runs_active,
            max_unfinished,
            reservation,
        } => serde_json::to_string(&reservation.plan_local(runs_active, max_unfinished)),
        Request::RestoreOrder { cursor, slots } => serde_json::to_string(&restore_order(
            cursor,
            (0..slots.len()).collect(),
            |&index| slots[index],
        )),
        Request::ReadyPrefix {
            pending,
            through_batch,
        } => serde_json::to_string(&json!({"count":ready_prefix_through(&pending, through_batch)})),
        Request::OrderedResults { run_ids, results } => {
            serde_json::to_string(&json!({"json":ordered_results(&run_ids,&results)}))
        }
        Request::ToolDigest { arguments } => {
            serde_json::to_string(&json!({"digest":tool_digest(&arguments)}))
        }
        Request::EffectClaim {
            tenant_id,
            lease,
            owner_id,
            receipt,
        } => serde_json::to_string(&effect_claim(
            &tenant_id,
            lease.as_ref(),
            owner_id.as_deref(),
            receipt.as_ref(),
        )),
        Request::ParentContext { turns, state_turn } => serde_json::to_string(
            &json!({"turns": prefix(&turns), "state_turn": state_turn.unwrap_or_default()}),
        ),
        Request::Checkpoint { dispatch, calls } => {
            let save = dispatch.saves_first(
                calls
                    .iter()
                    .map(|(name, irreversible)| (name.as_str(), *irreversible)),
            );
            serde_json::to_string(&json!({"save":save}))
        }
        Request::Recovery {
            status,
            approval,
            has_handler,
        } => serde_json::to_string(
            &json!({"needs_driver": needs_driver(&status, approval, has_handler)}),
        ),
        Request::ChildEntry { resume, recovered } => {
            serde_json::to_string(&child_entry(resume, recovered.as_ref()))
        }
        Request::Contract { contract } => {
            serde_json::to_string(&json!({"digest":contract_digest(&contract)}))
        }
        Request::Reclaim(request) => serde_json::to_string(&request.plan()),
        Request::Approval { requests, decision } => {
            let (resolution, error) = match decision.resolve(&requests) {
                Ok(resolution) => (Some(resolution), None),
                Err(error) => (None, Some(error)),
            };
            serde_json::to_string(&serde_json::json!({"resolution":resolution, "error":error}))
        }
        Request::ApprovalTimeout { timeout_ms } => serde_json::to_string(
            &serde_json::json!({"timeout_ms":timeout_ms.unwrap_or(DEFAULT_APPROVAL_TIMEOUT_MS)}),
        ),
        Request::Transition(request) => serde_json::to_string(&request.plan()),
        Request::Capacity(input) => serde_json::to_string(&input.plan()),
        Request::ExecutionBatch { calls } => {
            let yield_for: Vec<bool> = calls
                .iter()
                .map(|call| waits_for_child(&call.name, &call.arguments))
                .collect();
            serde_json::to_string(&json!({"yield_for": yield_for}))
        }
        Request::AuthorityTransition(request) => serde_json::to_string(&request.transition()),
        Request::Authority(request) => serde_json::to_string(&request.plan()),
        Request::Admission(request) => serde_json::to_string(&request.plan()),
        Request::Budget(request) => serde_json::to_string(&request.plan()),
        Request::Settlement(request) => serde_json::to_string(&request.plan()),
        Request::Publish(request) => serde_json::to_string(&request.plan()),
        Request::Context(request) => serde_json::to_string(&request.plan()),
        Request::Knowledge(request) => serde_json::to_string(&request.plan()),
        Request::ArchiveCheck { metadata, enabled } => {
            crate::model_archive::check_archive(metadata.as_ref(), enabled)
                .map_err(serde::de::Error::custom)?;
            serde_json::to_string(&())
        }
        Request::DecisionKey { event } => {
            serde_json::to_string(&event.key().map_err(serde::de::Error::custom)?)
        }
        Request::DecisionAppend(input) => {
            serde_json::to_string(&input.plan().map_err(serde::de::Error::custom)?)
        }
        Request::DecisionRead(input) => {
            serde_json::to_string(&input.verify().map_err(serde::de::Error::custom)?)
        }
        Request::ArchiveRead {
            tenant_id,
            agent_id,
            run_id,
            trace,
        } => serde_json::to_string(
            &trace
                .archive(&tenant_id, &agent_id, &run_id)
                .map_err(serde::de::Error::custom)?,
        ),
        Request::Notice {
            run_id,
            agent_id,
            status,
            detail,
        } => serde_json::to_string(
            &serde_json::json!({"text":notice(&run_id,&agent_id,status,&detail)}),
        ),
        Request::AdmissionRejection { message } => {
            serde_json::to_string(&serde_json::json!({"rejection": admission_rejection(&message)}))
        }
    }
}
