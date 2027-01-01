//! Deterministic, zero-I/O host planning logic shared across TypeScript, Python, Rust, and WASM.

use ds_kernel::{
    ApprovalDecision, Attachment, BudgetConfig, ContextConfig, GovernancePolicy,
    InitialKnowledgeItem, KernelInput, MemoryIndexEntry, PromptBudgetConfig, RepeatFuseConfig,
    RunConfig, SkillMetadata, SuspensionKind, SuspensionResolution, ToolResultEnvelope, ToolSchema,
    TurnMessage,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::types::{
    BeginToolEffectCmd, ClaimWakeupCmd, CreateRunCmd, LoadedSuspension, MemoryDocument,
    OutboxPolicy, PushInboxCmd, QuietHoursConfig, RunCheckpoint, RuntimeError, WakeupBatch,
};

/// Maximum total markdown bytes of `pinned` memory documents inlined into `initial_knowledge`
/// when planning a wakeup. Pinned memories beyond this budget fall back to index entries.
pub const PINNED_MEMORY_INLINE_BUDGET_BYTES: usize = 16_384;

/// Only prompt-visible fields are needed, including with a custom host store.
#[derive(Debug, Deserialize)]
pub struct PromptMemory {
    pub id: String,
    pub slot: String,
    pub name: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub body_markdown: String,
    #[serde(default)]
    pub pinned: bool,
}

impl From<MemoryDocument> for PromptMemory {
    fn from(doc: MemoryDocument) -> Self {
        Self {
            id: doc.id,
            slot: doc.slot.as_str().into(),
            name: doc.name,
            summary: doc.summary,
            body_markdown: doc.body_markdown,
            pinned: doc.pinned,
        }
    }
}

/// Preserve store order and share one UTF-8 byte allowance across both namespaces.
pub(crate) fn append_memory(
    own: impl IntoIterator<Item = PromptMemory>,
    shared: impl IntoIterator<Item = PromptMemory>,
    index_remaining: bool,
    knowledge: &mut Vec<InitialKnowledgeItem>,
    index: &mut Vec<MemoryIndexEntry>,
) {
    let mut remaining = PINNED_MEMORY_INLINE_BUDGET_BYTES;
    let mut inline = |doc: &PromptMemory| {
        let fits = doc.pinned && doc.body_markdown.len() <= remaining;
        if fits {
            remaining -= doc.body_markdown.len();
        }
        fits
    };
    for doc in own {
        if inline(&doc) {
            knowledge.push(InitialKnowledgeItem {
                key: format!("memory:{}:{}", doc.slot, doc.name),
                content: format!(
                    "[MEMORY id={} name={} kind={}]\n{}",
                    doc.id, doc.name, doc.slot, doc.body_markdown
                ),
                pinned: true,
            });
        } else if index_remaining {
            index.push(MemoryIndexEntry {
                id: doc.id,
                name: doc.name,
                kind: doc.slot,
                summary: doc.summary,
            });
        }
    }
    // Shared IDs often equal local IDs, so the index lists them under their own prefix. A run may
    // read in full exactly the shared documents listed here (`memory::read_scope`).
    for doc in shared {
        if inline(&doc) {
            knowledge.push(InitialKnowledgeItem {
                key: format!("shared_memory:{}:{}", doc.slot, doc.name),
                content: format!(
                    "[SHARED_MEMORY name={} kind={} view=body]\n{}",
                    doc.name, doc.slot, doc.body_markdown
                ),
                pinned: true,
            });
        } else if index_remaining {
            index.push(MemoryIndexEntry {
                id: format!("{}{}", crate::memory::SHARED_ID_PREFIX, doc.id),
                name: doc.name,
                kind: doc.slot,
                summary: doc.summary,
            });
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct PartialOutboxPolicy {
    #[serde(default)]
    pub quiet_hours: Option<QuietHoursConfig>,
    #[serde(default)]
    pub max_per_day: Option<u32>,
    #[serde(default)]
    pub max_per_hour: Option<u32>,
    #[serde(default)]
    pub dedupe_window_ms: Option<u64>,
    #[serde(default)]
    pub default_batch_key: Option<String>,
}

/// Merge user-supplied partial outbox settings onto `OutboxPolicy::default()`,
/// preserving Start-Quiet caps when only `quiet_hours` or `default_batch_key` is customized.
pub fn merge_outbox_policy(partial: Option<PartialOutboxPolicy>) -> OutboxPolicy {
    let base = OutboxPolicy::default();
    let Some(p) = partial else {
        return base;
    };
    OutboxPolicy {
        quiet_hours: p.quiet_hours.or(base.quiet_hours),
        max_per_day: p.max_per_day.or(base.max_per_day),
        max_per_hour: p.max_per_hour.or(base.max_per_hour),
        dedupe_window_ms: p.dedupe_window_ms.unwrap_or(base.dedupe_window_ms),
        default_batch_key: p.default_batch_key.unwrap_or(base.default_batch_key),
    }
}

/// Derive a deterministic `run_id` anchored to the primary inbox event ID, so a retry after
/// a crash or lease expiry finds the interrupted run's checkpoint (see `RunCheckpoint`).
pub fn derive_wakeup_run_id(batch: &WakeupBatch) -> String {
    if matches!(
        batch.primary.kind.as_str(),
        "suspension_resolved" | crate::child_wait::READY
    ) {
        if let Some(rid) = batch
            .primary
            .payload_json
            .get("run_id")
            .and_then(|v| v.as_str())
        {
            if !rid.trim().is_empty() {
                return rid.to_string();
            }
        }
    }
    format!("run:inbox:{}", batch.primary.id)
}

pub fn format_wakeup_goal(batch: &WakeupBatch) -> String {
    // Shortcuts apply only to singleton batches. Every acknowledged event
    // in a merged wakeup must be visible to the model.
    if batch.coalesced_items.is_empty() {
        let payload = &batch.primary.payload_json;
        if let Some(goal) = payload["goal"].as_str() {
            return goal.to_string();
        }
        if let Some(g) = payload["payload"]["goal"].as_str() {
            return format!("Scheduled wakeup ({}): {g}", batch.primary.kind);
        }
    }
    let items_json = serde_json::to_string(
        &batch
            .coalesced_items
            .iter()
            .map(|c| &c.payload_json)
            .collect::<Vec<_>>(),
    )
    .unwrap_or_else(|_| "[]".into());
    let primary_json = serde_json::to_string(&batch.primary.payload_json).unwrap_or_default();
    format!(
        "Process wakeup from '{}' (kind: {}, coalesced: {}).\nPrimary payload: {primary_json}\nCoalesced items: {items_json}",
        batch.primary.source, batch.primary.kind, batch.coalesced_count
    )
}

/// Attachments and earlier conversation that an inbox event carries next to its `goal`
/// (`{ "goal": ..., "attachments": [...], "history": [...] }`).
pub fn wakeup_conversation(
    batch: &WakeupBatch,
) -> Result<(Vec<Attachment>, Vec<TurnMessage>), RuntimeError> {
    let payload = &batch.primary.payload_json;
    if payload.get("goal").and_then(|v| v.as_str()).is_none() {
        return Ok((Vec::new(), Vec::new()));
    }
    let attachments = match payload.get("attachments") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map_err(|e| RuntimeError::InvalidInput(format!("inbox payload 'attachments': {e}")))?,
        _ => Vec::new(),
    };
    let history = match payload.get("history") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map_err(|e| RuntimeError::InvalidInput(format!("inbox payload 'history': {e}")))?,
        _ => Vec::new(),
    };
    Ok((attachments, history))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanWakeupInput {
    pub tenant_id: String,
    pub agent_id: String,
    pub batch: WakeupBatch,
    #[serde(default)]
    pub suspension: Option<LoadedSuspension>,
    /// The checkpoint of the run this wakeup would drive (`derive_wakeup_run_id`), if an
    /// earlier attempt left one. It takes precedence over both starting and resuming.
    #[serde(default)]
    pub checkpoint: Option<RunCheckpoint>,
    #[serde(default = "default_sys_prompt")]
    pub system_prompt: String,
    #[serde(default)]
    pub directives: Vec<String>,
    #[serde(default)]
    pub initial_knowledge: Vec<InitialKnowledgeItem>,
    #[serde(default)]
    pub memory_index: Vec<MemoryIndexEntry>,
    #[serde(default)]
    pub memory_documents: Vec<MemoryDocument>,
    #[serde(default)]
    pub shared_memory_documents: Vec<MemoryDocument>,
    /// Offer `propose_memory` to a run that starts tainted. Set it only when the host reviews every
    /// proposal: without a reviewer, [`crate::memory::proposal`] rejects tainted ones anyway.
    #[serde(default)]
    pub tainted_memory_proposals: bool,
    #[serde(default)]
    pub skills: Vec<SkillMetadata>,
    #[serde(default)]
    pub tools: Vec<ToolSchema>,
    #[serde(default)]
    pub governance: GovernancePolicy,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub now_ms: u64,
}

fn default_sys_prompt() -> String {
    "You are an always-on assistant.".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum WakeupPlan {
    Start {
        run_id: String,
        trigger_trust: String,
        tainted: bool,
        create_run_cmd: CreateRunCmd,
        config: RunConfig,
    },
    Resume {
        run_id: String,
        suspension_id: String,
        trigger_trust: String,
        tainted: bool,
        snapshot: ds_kernel::KernelSnapshot,
        input: KernelInput,
    },
    /// An earlier attempt was interrupted after its last checkpoint: restore the snapshot and
    /// re-issue its outstanding effects (`RunKernel::outstanding_effects`).
    Checkpoint {
        run_id: String,
        trigger_trust: String,
        tainted: bool,
        snapshot: ds_kernel::KernelSnapshot,
    },
}

/// Resolve the trust tier for one inbox event.
///
/// Explicit `trigger_trust` (`"trusted"` or `"untrusted_external"`) takes precedence; invalid
/// values are rejected. When omitted, only known internal/user sources (`user`, `timer`,
/// `approval`, `agent`, `system`, `host`) default to `"trusted"`; all other sources fail closed
/// to `"untrusted_external"`.
pub fn resolve_inbox_trigger_trust(
    source: &str,
    explicit: Option<&str>,
) -> Result<&'static str, RuntimeError> {
    if let Some(raw) = explicit {
        return match raw {
            "trusted" => Ok("trusted"),
            "untrusted_external" => Ok("untrusted_external"),
            other => Err(RuntimeError::InvalidInput(format!(
                "invalid trigger_trust '{other}' (expected 'trusted' or 'untrusted_external')"
            ))),
        };
    }
    if matches!(
        source,
        "user" | "timer" | "approval" | "agent" | "system" | "host"
    ) {
        Ok("trusted")
    } else {
        Ok("untrusted_external")
    }
}

/// Resolve the effective `trigger_trust` for a `WakeupBatch`: if the primary or ANY coalesced
/// event is `"untrusted_external"`, the whole batch becomes `"untrusted_external"`.
pub fn resolve_batch_trigger_trust(batch: &WakeupBatch) -> Result<&'static str, RuntimeError> {
    let mut untrusted = resolve_inbox_trigger_trust(
        &batch.primary.source,
        batch.primary.trigger_trust.as_deref(),
    )? == "untrusted_external";
    for item in &batch.coalesced_items {
        if resolve_inbox_trigger_trust(&item.source, item.trigger_trust.as_deref())?
            == "untrusted_external"
        {
            untrusted = true;
        }
    }
    if untrusted {
        Ok("untrusted_external")
    } else {
        Ok("trusted")
    }
}

/// Build atomic follow-up inbox events embedded in a suspension's metadata (e.g. `ask_peer`
/// `peer_dispatch`), so `commit_suspension` persists the suspension and peer wakeup together.
pub fn build_suspension_follow_up_inbox_events(
    tenant_id: &str,
    suspension_id: &str,
    kind: &SuspensionKind,
    tainted: bool,
    now_ms: u64,
) -> Vec<PushInboxCmd> {
    let SuspensionKind::ChildRuns {
        metadata: Some(meta),
        ..
    } = kind
    else {
        return Vec::new();
    };
    let Some(dispatch) = meta.get("peer_dispatch").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let Some(target_agent_id) = dispatch.get("target_agent_id").and_then(|v| v.as_str()) else {
        return Vec::new();
    };
    let Some(payload_obj) = dispatch.get("payload").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut payload = payload_obj.clone();
    payload.insert(
        "reply_to_suspension_id".into(),
        serde_json::Value::String(suspension_id.to_string()),
    );
    let payload_tainted = payload
        .get("tainted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let dispatch_untrusted =
        dispatch.get("trigger_trust").and_then(|v| v.as_str()) == Some("untrusted_external");
    let effective_tainted = tainted || payload_tainted || dispatch_untrusted;
    if effective_tainted {
        payload.insert("tainted".into(), serde_json::Value::Bool(true));
    }
    let trust = if effective_tainted {
        "untrusted_external".to_string()
    } else {
        dispatch
            .get("trigger_trust")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "trusted".to_string())
    };
    let dedupe_key = dispatch
        .get("dedupe_key")
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned);
    let priority = dispatch
        .get("priority")
        .and_then(|v| v.as_i64())
        .unwrap_or(70) as i32;

    vec![PushInboxCmd {
        tenant_id: tenant_id.to_string(),
        agent_id: target_agent_id.to_string(),
        source: "agent".into(),
        kind: "peer_request".into(),
        trigger_trust: Some(trust),
        dedupe_key,
        coalesce_key: None,
        priority,
        payload_json: serde_json::Value::Object(payload),
        max_attempts: 5,
        available_at_ms: now_ms,
        now_ms,
    }]
}

/// Build the atomic `child_runs_result` inbox event when a `peer_request` run reaches a
/// terminal outcome. Reads `host_metadata["peer_reply"]` first so replies survive intermediate
/// suspensions/restarts, falling back to legacy `reply_to_*` fields on `primary_payload`.
///
/// `tainted` is the peer run's taint when it finished. A tainted peer's output is untrusted
/// content, so the reply is delivered as `untrusted_external` with `payload.tainted`, and the
/// requester resumes tainted (INV-11).
pub fn build_peer_reply_follow_up_event(
    tenant_id: &str,
    host_metadata: Option<&serde_json::Value>,
    primary_payload: &serde_json::Value,
    output: &str,
    is_error: bool,
    tainted: bool,
    now_ms: u64,
) -> Option<PushInboxCmd> {
    let reply_obj = host_metadata
        .and_then(|m| m.get("peer_reply"))
        .and_then(|v| v.as_object());
    let (agent_id, suspension_id, call_id, run_id) = if let Some(r) = reply_obj {
        (
            r.get("agent_id").and_then(|v| v.as_str())?,
            r.get("suspension_id").and_then(|v| v.as_str())?,
            r.get("call_id").and_then(|v| v.as_str())?,
            r.get("run_id").and_then(|v| v.as_str()),
        )
    } else {
        (
            primary_payload
                .get("reply_to_agent_id")
                .and_then(|v| v.as_str())?,
            primary_payload
                .get("reply_to_suspension_id")
                .and_then(|v| v.as_str())?,
            primary_payload
                .get("reply_to_call_id")
                .and_then(|v| v.as_str())?,
            primary_payload
                .get("reply_to_run_id")
                .and_then(|v| v.as_str()),
        )
    };
    if agent_id.is_empty() || suspension_id.is_empty() || call_id.is_empty() {
        return None;
    }
    let mut payload = serde_json::json!({
        "suspension_id": suspension_id,
        "child_runs_result": {
            "call_id": call_id,
            "output": output,
            "is_error": is_error,
        }
    });
    if let (Some(rid), Some(obj)) = (run_id.filter(|s| !s.is_empty()), payload.as_object_mut()) {
        obj.insert("run_id".into(), serde_json::Value::String(rid.to_string()));
    }
    if tainted && let Some(obj) = payload.as_object_mut() {
        obj.insert("tainted".into(), serde_json::Value::Bool(true));
    }
    let trust = if tainted {
        "untrusted_external"
    } else {
        "trusted"
    };
    Some(PushInboxCmd {
        tenant_id: tenant_id.to_string(),
        agent_id: agent_id.to_string(),
        source: "agent".into(),
        kind: "suspension_resolved".into(),
        trigger_trust: Some(trust.into()),
        dedupe_key: Some(format!("child_res:{suspension_id}")),
        coalesce_key: None,
        priority: 90,
        payload_json: payload,
        max_attempts: 5,
        available_at_ms: now_ms,
        now_ms,
    })
}

/// Payload and `host_metadata` key that counts the attempts at one piece of work.
pub const RUN_RETRY_KEY: &str = "run_retry";

/// The event a host wants queued in place of a run that failed.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunFollowUp {
    pub payload: serde_json::Value,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub trigger_trust: Option<String>,
    #[serde(default)]
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub priority: Option<i32>,
    #[serde(default)]
    pub delay_ms: u64,
}

/// Which attempt a run is, starting at 1.
pub fn run_attempt(host_metadata: Option<&serde_json::Value>) -> u64 {
    host_metadata
        .and_then(|m| m[RUN_RETRY_KEY]["attempt"].as_u64())
        .unwrap_or(1)
        .max(1)
}

/// Build the follow-up of a failed run, for the transaction that completes the run. It starts a
/// new run: a finished one is never reopened. A tainted run can only queue untrusted work.
pub fn build_run_follow_up_event(
    tenant_id: &str,
    agent_id: &str,
    run_id: &str,
    host_metadata: Option<&serde_json::Value>,
    follow_up: RunFollowUp,
    tainted: bool,
    now_ms: u64,
) -> Result<PushInboxCmd, RuntimeError> {
    let kind = follow_up.kind.unwrap_or_else(|| "event".into());
    if matches!(kind.as_str(), "suspension_resolved" | "peer_request")
        || crate::child_wait::internal(&kind)
    {
        return Err(RuntimeError::InvalidInput(format!(
            "a run follow-up cannot have the reserved kind '{kind}'"
        )));
    }
    let mut payload = follow_up.payload;
    let Some(fields) = payload.as_object_mut() else {
        return Err(RuntimeError::InvalidInput(
            "a run follow-up payload must be an object".into(),
        ));
    };
    fields.insert(
        RUN_RETRY_KEY.into(),
        serde_json::json!({
            "attempt": run_attempt(host_metadata).saturating_add(1), "run_id": run_id,
        }),
    );
    let source = follow_up.source.unwrap_or_else(|| "host".into());
    let trust = if tainted {
        fields.insert("tainted".into(), true.into());
        "untrusted_external"
    } else {
        resolve_inbox_trigger_trust(&source, follow_up.trigger_trust.as_deref())?
    };
    Ok(PushInboxCmd {
        tenant_id: tenant_id.into(),
        agent_id: agent_id.into(),
        source,
        kind,
        trigger_trust: Some(trust.into()),
        dedupe_key: Some(
            follow_up
                .dedupe_key
                .unwrap_or_else(|| format!("run_follow_up:{run_id}")),
        ),
        coalesce_key: None,
        priority: follow_up.priority.unwrap_or(50),
        payload_json: payload,
        max_attempts: 5,
        available_at_ms: now_ms.saturating_add(follow_up.delay_ms),
        now_ms,
    })
}

/// Reply addresses are control data. A normal inbox payload cannot turn a
/// model response into a resolution sent to another agent.
fn peer_request_route(event: &crate::InboxEventRecord) -> Option<serde_json::Value> {
    if event.kind != "peer_request" || event.source != "agent" {
        return None;
    }
    let field = |key: &str| event.payload_json[key].as_str().filter(|id| !id.is_empty());
    let mut route = serde_json::json!({
        "agent_id": field("reply_to_agent_id")?,
        "suspension_id": field("reply_to_suspension_id")?,
        "call_id": field("reply_to_call_id")?,
    });
    if let Some(id) = field("reply_to_run_id") {
        route["run_id"] = id.into();
    }
    Some(route)
}

pub fn plan_wakeup(input: PlanWakeupInput) -> Result<WakeupPlan, RuntimeError> {
    let trigger_trust = resolve_batch_trigger_trust(&input.batch)?.to_string();
    let untrusted = trigger_trust == "untrusted_external";
    let event = &input.batch.primary;
    if !crate::inbox::valid_batch(&input.batch, &input.tenant_id, &input.agent_id, None) {
        return Err(RuntimeError::InvalidInput("wakeup scope mismatch".into()));
    }
    if event.kind == "suspension_resolved" {
        crate::resolution::validate_event(&input.batch, !untrusted)?;
    }
    let batch_payload_tainted = std::iter::once(&input.batch.primary)
        .chain(input.batch.coalesced_items.iter())
        .any(|ev| {
            ev.payload_json
                .get("tainted")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        });
    let batch_tainted = untrusted || batch_payload_tainted;

    if let Some(mut cp) = input.checkpoint {
        if (input.batch.primary.kind == crate::child_wait::READY
            || cp
                .snapshot
                .config
                .host_metadata
                .as_ref()
                .is_some_and(|m| m.get("delegation_ready_event").is_some()))
            && !crate::child_wait::checkpoint_ready(&input.batch, &cp)
        {
            return Err(RuntimeError::InvalidInput(
                "invalid_child_wait_checkpoint".into(),
            ));
        }
        let expected = derive_wakeup_run_id(&input.batch);
        if cp.run_id != expected {
            return Err(RuntimeError::InvalidInput(format!(
                "checkpoint belongs to run '{}', but this wakeup drives run '{expected}'",
                cp.run_id
            )));
        }
        crate::resolution::validate_checkpoint(&input.batch, &cp)?;
        crate::model::check_worker_contract(&cp.snapshot.config, &input.governance, &input.tools)?;
        // Legacy peer requests can lack a stored route. Reconstruct it only
        // from the original peer event, never from a later approval payload.
        if event.kind != "suspension_resolved" && event.kind != crate::child_wait::READY {
            if let Some(m) = cp
                .snapshot
                .config
                .host_metadata
                .as_mut()
                .and_then(serde_json::Value::as_object_mut)
            {
                m.remove("peer_reply");
            }
            if let Some(route) = peer_request_route(event) {
                cp.snapshot
                    .config
                    .host_metadata
                    .get_or_insert_with(|| serde_json::json!({}))["peer_reply"] = route;
            }
        }
        // A suspension_resolved wakeup with a checkpoint already applied its resolution
        // before the interruption: resuming from the checkpoint must not apply it again.
        return Ok(WakeupPlan::Checkpoint {
            run_id: cp.run_id,
            trigger_trust,
            tainted: cp.tainted || batch_tainted,
            snapshot: cp.snapshot,
        });
    }

    if matches!(
        input.batch.primary.kind.as_str(),
        "suspension_resolved" | crate::child_wait::READY
    ) {
        let susp_id = input
            .batch
            .primary
            .payload_json
            .get("suspension_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                RuntimeError::InvalidInput("suspension_resolved missing suspension_id".into())
            })?
            .to_string();
        let mut loaded = input.suspension.ok_or_else(|| {
            RuntimeError::NotFound(format!(
                "suspended run not found for suspension_id='{susp_id}'"
            ))
        })?;
        if loaded.agent_id != input.agent_id {
            return Err(RuntimeError::InvalidInput(format!(
                "suspension '{}' belongs to agent '{}', not '{}'",
                susp_id, loaded.agent_id, input.agent_id
            )));
        }
        if loaded.tenant_id != input.tenant_id
            || loaded.suspension_id != susp_id
            || event
                .payload_json
                .get("run_id")
                .is_some_and(|rid| *rid != loaded.run_id)
        {
            return Err(RuntimeError::InvalidInput(
                "suspension identity mismatch".into(),
            ));
        }
        crate::resolution::validate_snapshot(&loaded)?;
        if let Some(m) = loaded
            .snapshot
            .config
            .host_metadata
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            m.remove("delegation_ready_event");
            m.remove("wakeup_event");
            m.remove("approval_claim");
        }
        let p = &input.batch.primary.payload_json;
        let resolution = if crate::child_wait::managed(&loaded.kind)
            || input.batch.primary.kind == crate::child_wait::READY
        {
            crate::child_wait::resolve(&input.batch, &mut loaded)?
        } else if loaded.expires_at_ms.is_some_and(|end| input.now_ms >= end) {
            // Polling latches expiry. Even a higher priority approval queued
            // before the deadline may no longer authorize a dispatch.
            SuspensionResolution::TimedOut {
                reason: "suspension expired".into(),
            }
        } else if p["timed_out"] == true {
            return Err(RuntimeError::InvalidInput(
                "premature suspension timeout".into(),
            ));
        } else if let Some(decs_val) = p.get("decisions") {
            // Legacy approval events lack a digest. New ones also bind the
            // ordered request bodies seen by the responder.
            if p.get("approval_digest")
                .is_some_and(|d| *d != crate::resolution::approval_digest(&loaded))
            {
                return Err(RuntimeError::InvalidInput("stale approval requests".into()));
            }
            let decisions: Vec<ApprovalDecision> = serde_json::from_value(decs_val.clone())
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            let abort_turn_on_deny = p
                .get("abort_turn_on_deny")
                .map(|v| {
                    v.as_bool().ok_or_else(|| {
                        RuntimeError::InvalidInput("invalid abort_turn_on_deny".into())
                    })
                })
                .transpose()?
                .unwrap_or(false);
            SuspensionResolution::Approval {
                decisions,
                abort_turn_on_deny,
            }
        } else if let Some(ext_val) = p.get("external_tool_result") {
            let result: ToolResultEnvelope = serde_json::from_value(ext_val.clone())
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            SuspensionResolution::ExternalToolResult { result }
        } else if let Some(cr_val) = p.get("child_runs_result") {
            let call_id = cr_val
                .get("call_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    RuntimeError::InvalidInput("child_runs_result missing call_id".into())
                })?
                .to_string();
            let output = cr_val
                .get("output")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let is_error = cr_val
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            SuspensionResolution::ChildRunsResult {
                call_id,
                output,
                is_error,
            }
        } else {
            return Err(RuntimeError::InvalidInput(format!(
                "unsupported suspension_resolved payload for '{susp_id}'"
            )));
        };

        if event.kind == "suspension_resolved" {
            crate::resolution::validate_result(&loaded, &resolution, input.now_ms, false)?;
            let claim = matches!(resolution, SuspensionResolution::Approval { .. })
                .then(|| crate::resolution::approval_digest(&loaded));
            let metadata = loaded
                .snapshot
                .config
                .host_metadata
                .get_or_insert_with(|| serde_json::json!({}))
                .as_object_mut()
                .ok_or_else(|| RuntimeError::InvalidInput("invalid host_metadata".into()))?;
            if let Some(claim) = claim {
                metadata.insert("approval_claim".into(), claim.into());
            }
            metadata.insert(
                "wakeup_event".into(),
                crate::resolution::event_marker(&input.batch),
            );
        }
        return Ok(WakeupPlan::Resume {
            run_id: loaded.run_id,
            suspension_id: susp_id.clone(),
            trigger_trust,
            tainted: loaded.tainted || batch_tainted,
            snapshot: loaded.snapshot,
            input: KernelInput::SuspensionResolved {
                suspension_id: ds_kernel::SuspensionId(susp_id),
                resolution,
            },
        });
    }

    let run_id = derive_wakeup_run_id(&input.batch);
    let goal = format_wakeup_goal(&input.batch);
    let (goal_attachments, history) = wakeup_conversation(&input.batch)?;
    let payload = &input.batch.primary.payload_json;
    let group_id = payload
        .get("group_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let parent_run_id = payload
        .get("parent_run_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let spawn_depth = payload
        .get("spawn_depth")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let effective_tainted = batch_tainted;
    let mut host_metadata =
        serde_json::json!({"wakeup_event":crate::resolution::event_marker(&input.batch)});
    if let Some(route) = peer_request_route(event) {
        host_metadata["peer_reply"] = route;
    }
    // Kept in the run, because a resumed run is driven by another event.
    if let Some(attempt) = std::iter::once(event)
        .chain(&input.batch.coalesced_items)
        .filter_map(|ev| ev.payload_json[RUN_RETRY_KEY]["attempt"].as_u64())
        .max()
    {
        host_metadata[RUN_RETRY_KEY] = serde_json::json!({ "attempt": attempt });
    }
    // A resolution event may contain only the suspension and run ids.
    if group_id.is_some() || spawn_depth > 0 {
        host_metadata["delegation_lineage"] =
            serde_json::json!({"group_id": group_id, "depth": spawn_depth});
    }
    let create_run_cmd = CreateRunCmd {
        tenant_id: input.tenant_id,
        run_id: run_id.clone(),
        agent_id: input.agent_id,
        group_id,
        parent_run_id,
        spawn_depth,
        thread_id: None,
        step_memo_key: None,
        input_digest: None,
        tainted: effective_tainted,
        now_ms: input.now_ms,
    };
    let mut initial_knowledge = input.initial_knowledge;
    let mut memory_index = input.memory_index;
    append_memory(
        input.memory_documents.into_iter().map(PromptMemory::from),
        input
            .shared_memory_documents
            .into_iter()
            .map(PromptMemory::from),
        true,
        &mut initial_knowledge,
        &mut memory_index,
    );
    let mut budget = BudgetConfig::default();
    if let Some(max_turns) = input.max_turns {
        budget.max_turns = max_turns;
    }
    let config = RunConfig {
        goal_attachments,
        history,
        run_id: run_id.clone(),
        goal,
        system_prompt: input.system_prompt,
        directives: input.directives,
        initial_knowledge,
        memory_index,
        memory_writes_enabled: !effective_tainted || input.tainted_memory_proposals,
        skills: input.skills,
        tools: input.tools,
        offload_results: false,
        approval_timeout_ms: None,
        exposure_baseline: None,
        governance: input.governance,
        repeat_fuse: RepeatFuseConfig::default(),
        budget,
        context: ContextConfig::default(),
        prompt_budget: PromptBudgetConfig::default(),
        host_metadata: Some(host_metadata),
    };
    Ok(WakeupPlan::Start {
        run_id,
        trigger_trust,
        tainted: effective_tainted,
        create_run_cmd,
        config,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanApprovalInput {
    pub suspension: LoadedSuspension,
    pub approved: bool,
    pub responder: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default)]
    pub abort_turn_on_deny: bool,
    pub now_ms: u64,
}

pub fn plan_approval_resolution(input: PlanApprovalInput) -> Result<PushInboxCmd, RuntimeError> {
    crate::resolution::ApprovalCommand {
        input,
        per_call: None,
        scope: None,
    }
    .plan()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepDigestInput {
    pub step_key: String,
    pub prompt: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub tools: Vec<ToolSchema>,
    #[serde(default)]
    pub governance: GovernancePolicy,
    #[serde(default)]
    pub model_id: String,
}

/// Execution identity and privileges are part of a durable step's inputs.
/// Keep the original public Rust digest API usable for callers with no scope.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct StepScope {
    pub agent_id: String,
    pub directives: Vec<String>,
    pub tainted: bool,
    pub max_turns: Option<u32>,
    pub tool_policy: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
pub struct ScopedStep {
    #[serde(flatten)]
    pub step: StepDigestInput,
    #[serde(flatten)]
    pub scope: StepScope,
}

pub fn scoped_step_digest(input: ScopedStep) -> String {
    let mut scope = input.scope;
    let base = compute_step_digest(input.step);
    if scope.agent_id.is_empty()
        && scope.directives.is_empty()
        && !scope.tainted
        && scope.max_turns.is_none()
        && scope.tool_policy.is_empty()
    {
        return base;
    }
    scope
        .tool_policy
        .sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    crate::subagent::digest(serde_json::json!([
        "step-v2",
        base,
        scope.agent_id,
        scope.directives,
        scope.tainted,
        scope.max_turns,
        scope.tool_policy
    ]))
}

/// Compute a deterministic SHA-256 cache digest incorporating tools, governance, and model.
pub fn compute_step_digest(mut input: StepDigestInput) -> String {
    input.tools.sort_by(|a, b| a.name.cmp(&b.name));
    let canonical = serde_json::json!({
        "step_key": input.step_key,
        "prompt": input.prompt,
        "system_prompt": input.system_prompt,
        "tools": input.tools,
        "governance": input.governance,
        "model_id": input.model_id,
    });
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Sanity-check helper so `ClaimWakeupCmd` / `BeginToolEffectCmd` types stay coupled in tests.
pub fn _type_anchor(_: Option<ClaimWakeupCmd>, _: Option<BeginToolEffectCmd>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{InboxEventRecord, LeaseToken};

    #[test]
    fn partial_outbox_merge_preserves_start_quiet_caps() {
        let merged = merge_outbox_policy(Some(PartialOutboxPolicy {
            quiet_hours: Some(QuietHoursConfig {
                start_hour: 22,
                start_minute: 0,
                end_hour: 8,
                end_minute: 0,
                utc_offset_minutes: 0,
            }),
            max_per_day: None,
            max_per_hour: None,
            dedupe_window_ms: None,
            default_batch_key: None,
        }));
        assert_eq!(merged.max_per_day, Some(2));
        assert_eq!(merged.max_per_hour, Some(1));
        assert_eq!(merged.dedupe_window_ms, 24 * 3600 * 1000);
        assert!(merged.quiet_hours.is_some());
    }

    #[test]
    fn wakeup_run_id_is_deterministic_per_event() {
        let batch = WakeupBatch {
            lease: LeaseToken {
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                worker_id: "w1".into(),
                generation: 1,
                expires_at_ms: 9999,
            },
            primary: InboxEventRecord {
                id: "evt-123".into(),
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                source: "webhook".into(),
                kind: "event".into(),
                trigger_trust: None,
                dedupe_key: None,
                coalesce_key: None,
                priority: 50,
                payload_json: serde_json::json!({ "goal": "Deploy" }),
                status: "claimed".into(),
                attempts: 1,
                max_attempts: 5,
                available_at_ms: 0,
                created_at_ms: 0,
            },
            coalesced_items: vec![],
            coalesced_count: 1,
        };
        assert_eq!(derive_wakeup_run_id(&batch), "run:inbox:evt-123");
    }

    fn batch(event_id: &str, source: &str, kind: &str, payload: serde_json::Value) -> WakeupBatch {
        WakeupBatch {
            lease: LeaseToken {
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                worker_id: "w1".into(),
                generation: 1,
                expires_at_ms: 9999,
            },
            primary: InboxEventRecord {
                id: event_id.into(),
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                source: source.into(),
                kind: kind.into(),
                trigger_trust: None,
                dedupe_key: None,
                coalesce_key: None,
                priority: 50,
                payload_json: payload,
                status: "claimed".into(),
                attempts: 1,
                max_attempts: 5,
                available_at_ms: 0,
                created_at_ms: 0,
            },
            coalesced_items: vec![],
            coalesced_count: 1,
        }
    }

    fn plan_input(batch: WakeupBatch, checkpoint: Option<RunCheckpoint>) -> PlanWakeupInput {
        PlanWakeupInput {
            tenant_id: "default".into(),
            agent_id: "ops".into(),
            batch,
            suspension: None,
            checkpoint,
            system_prompt: default_sys_prompt(),
            directives: vec![],
            initial_knowledge: vec![],
            memory_index: vec![],
            memory_documents: vec![],
            shared_memory_documents: vec![],
            tainted_memory_proposals: false,
            skills: vec![],
            tools: vec![],
            governance: GovernancePolicy::default(),
            max_turns: None,
            now_ms: 1_000,
        }
    }

    fn checkpoint_for(run_id: &str, tainted: bool) -> RunCheckpoint {
        let started = plan_wakeup(plan_input(
            batch(
                "evt-0",
                "user",
                "event",
                serde_json::json!({ "goal": "Deploy" }),
            ),
            None,
        ))
        .unwrap();
        let WakeupPlan::Start { mut config, .. } = started else {
            panic!("expected a start plan");
        };
        config.run_id = run_id.into();
        config.host_metadata = None; // legacy checkpoint without the event marker
        let (kernel, _) = ds_kernel::RunKernel::start(config, 1_000).unwrap();
        RunCheckpoint {
            tenant_id: "default".into(),
            run_id: run_id.into(),
            agent_id: "ops".into(),
            tainted,
            snapshot: kernel.snapshot(),
            saved_at_ms: 1_000,
        }
    }

    #[test]
    fn replaying_a_tool_proposal_checks_the_replacement_workers_contract() {
        let trace: Vec<crate::model::Decision> =
            serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap();
        let mut cp = checkpoint_for("run:inbox:evt-1", false);
        let cfg = &mut cp.snapshot.config;
        cfg.tools = trace[0].request.tools.clone();
        cfg.host_metadata = Some(serde_json::json!({"model_decision": trace[0].receipt}));
        let mut input = plan_input(
            batch("evt-1", "user", "event", serde_json::json!({})),
            Some(cp),
        );
        input.tools = trace[0].request.tools.clone();
        input.tools.reverse();
        assert!(plan_wakeup(input.clone()).is_ok());
        input.governance.default_action = ds_kernel::PermissionAction::Deny;
        assert!(
            plan_wakeup(input.clone())
                .unwrap_err()
                .to_string()
                .contains("model_contract_changed")
        );
        input.governance = GovernancePolicy::default();
        input.tools.retain(|tool| tool.name != "lookup");
        assert!(
            plan_wakeup(input)
                .unwrap_err()
                .to_string()
                .contains("model_contract_changed")
        );
    }

    #[test]
    fn checkpoint_takes_precedence_over_start_and_resume() {
        let fresh = batch(
            "evt-1",
            "user",
            "event",
            serde_json::json!({ "goal": "Deploy" }),
        );
        let plan = plan_wakeup(plan_input(
            fresh,
            Some(checkpoint_for("run:inbox:evt-1", false)),
        ))
        .unwrap();
        assert!(
            matches!(plan, WakeupPlan::Checkpoint { ref run_id, .. } if run_id == "run:inbox:evt-1")
        );

        // The resolution was applied before the checkpoint: no suspension is needed (or used).
        let resolved = batch(
            "evt-2",
            "approval",
            "suspension_resolved",
            serde_json::json!({ "suspension_id": "s-1", "run_id": "run:inbox:evt-1", "decisions": [] }),
        );
        let plan = plan_wakeup(plan_input(
            resolved,
            Some(checkpoint_for("run:inbox:evt-1", true)),
        ))
        .unwrap();
        match plan {
            WakeupPlan::Checkpoint {
                trigger_trust,
                tainted,
                ..
            } => {
                assert_eq!(trigger_trust, "trusted");
                assert!(
                    tainted,
                    "a run that read untrusted input stays tainted after a restore"
                );
            }
            other => panic!("expected a checkpoint plan, got {other:?}"),
        }
    }

    #[test]
    fn inbox_goal_carries_attachments_and_history_into_the_run() {
        let payload = serde_json::json!({
            "goal": "What changed?",
            "attachments": [{ "media_type": "image/png", "blob_ref": "blob://a" }],
            "history": [
                { "role": "user", "content": "Ship R17." },
                { "role": "assistant", "content": "Shipped." }
            ]
        });
        let plan = plan_wakeup(plan_input(batch("evt-9", "user", "event", payload), None)).unwrap();
        let WakeupPlan::Start { config, .. } = plan else {
            panic!("expected a start plan");
        };
        assert_eq!(config.goal, "What changed?");
        assert_eq!(config.goal_attachments.len(), 1);
        assert_eq!(
            config.goal_attachments[0].blob_ref.as_deref(),
            Some("blob://a")
        );
        assert_eq!(config.history.len(), 2);

        let bad = serde_json::json!({ "goal": "x", "history": [{ "role": "robot" }] });
        let err = plan_wakeup(plan_input(batch("evt-10", "user", "event", bad), None));
        assert!(
            matches!(err, Err(RuntimeError::InvalidInput(ref m)) if m.contains("history")),
            "{err:?}"
        );
    }

    #[test]
    fn only_the_original_resolution_event_can_reissue_an_approved_checkpoint() {
        let event = batch(
            "evt-2",
            "approval",
            "suspension_resolved",
            serde_json::json!({"run_id":"run:inbox:evt-1","suspension_id":"s-1","decisions":[]}),
        );
        let mut cp = checkpoint_for("run:inbox:evt-1", false);
        cp.snapshot.config.host_metadata = Some(serde_json::json!({
            "wakeup_event": crate::resolution::event_marker(&event)
        }));
        let retry = plan_input(event, Some(cp));
        assert!(matches!(
            plan_wakeup(retry.clone()).unwrap(),
            WakeupPlan::Checkpoint { .. }
        ));
        let mut other = retry.clone();
        other.batch.primary.id = "duplicate".into();
        assert!(plan_wakeup(other).is_err());
        let mut other = retry.clone();
        other.batch.primary.payload_json["suspension_id"] = "s-2".into();
        assert!(plan_wakeup(other).is_err());
        let mut other = retry.clone();
        other.checkpoint.as_mut().unwrap().agent_id = "another".into();
        assert!(plan_wakeup(other).is_err());
        let mut other = retry;
        other.checkpoint.as_mut().unwrap().tenant_id = "another".into();
        assert!(plan_wakeup(other).is_err());
    }

    #[test]
    fn reply_addresses_in_normal_messages_do_not_create_a_peer_route() {
        for (source, kind) in [
            ("user", "event"),
            ("webhook", "peer_request"),
            ("agent", "event"),
        ] {
            let b = batch(
                "evt",
                source,
                kind,
                serde_json::json!({
                    "reply_to_agent_id":"victim","reply_to_suspension_id":"round","reply_to_call_id":"id"
                }),
            );
            let WakeupPlan::Start { config, .. } = plan_wakeup(plan_input(b, None)).unwrap() else {
                panic!()
            };
            assert!(config.host_metadata.unwrap().get("peer_reply").is_none());
        }
    }

    #[test]
    fn checkpoint_of_another_run_is_rejected() {
        let fresh = batch(
            "evt-2",
            "user",
            "event",
            serde_json::json!({ "goal": "Deploy" }),
        );
        let err = plan_wakeup(plan_input(
            fresh,
            Some(checkpoint_for("run:inbox:evt-1", false)),
        ));
        assert!(matches!(err, Err(RuntimeError::InvalidInput(_))), "{err:?}");
    }

    #[test]
    fn step_digest_changes_when_tools_or_governance_change() {
        let base = StepDigestInput {
            step_key: "s1".into(),
            prompt: "Do work".into(),
            system_prompt: "Sys".into(),
            tools: vec![ToolSchema {
                name: "a".into(),
                description: "tool a".into(),
                parameters: serde_json::json!({}),
            }],
            governance: GovernancePolicy::default(),
            model_id: "gpt-4o".into(),
        };
        let d1 = compute_step_digest(base.clone());
        let mut altered_tools = base.clone();
        altered_tools.tools.push(ToolSchema {
            name: "b".into(),
            description: "tool b".into(),
            parameters: serde_json::json!({}),
        });
        assert_ne!(d1, compute_step_digest(altered_tools));

        let mut altered_gov = base;
        altered_gov.governance.vetoes = vec!["a".into()];
        assert_ne!(d1, compute_step_digest(altered_gov));
    }

    #[test]
    fn pinned_memories_inline_within_budget_and_max_turns_applies() {
        use crate::types::MemorySlot;
        let doc = |id: &str, name: &str, pinned: bool, body: String| MemoryDocument {
            tenant_id: "default".into(),
            agent_id: "ops".into(),
            id: id.into(),
            slot: MemorySlot::Instructions,
            name: name.into(),
            summary: format!("summary {name}"),
            body_markdown: body,
            revision: 1,
            pinned,
            source_run_id: None,
            updated_by: "human".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
        };
        let mut inp = plan_input(
            batch(
                "evt-pin",
                "user",
                "event",
                serde_json::json!({ "goal": "Hi" }),
            ),
            None,
        );
        inp.max_turns = Some(7);
        inp.memory_documents = vec![
            doc("m1", "persona", true, "Always sign as Lin.".into()),
            doc("m2", "notes", false, "Non-pinned body.".into()),
            doc(
                "m3",
                "huge-pinned",
                true,
                "x".repeat(PINNED_MEMORY_INLINE_BUDGET_BYTES),
            ),
        ];
        let WakeupPlan::Start { config, .. } = plan_wakeup(inp).unwrap() else {
            panic!("expected start plan");
        };
        assert_eq!(config.budget.max_turns, 7);
        assert_eq!(config.initial_knowledge.len(), 1);
        assert_eq!(
            config.initial_knowledge[0].key,
            "memory:instructions:persona"
        );
        assert!(
            config.initial_knowledge[0]
                .content
                .contains("Always sign as Lin.")
        );
        assert!(config.initial_knowledge[0].pinned);
        assert_eq!(config.memory_index.len(), 2);
        assert_eq!(config.memory_index[0].name, "notes");
        assert_eq!(config.memory_index[1].name, "huge-pinned");
    }

    #[test]
    fn child_runs_result_payload_lineage_and_shared_memory_work() {
        use crate::types::MemorySlot;
        use ds_kernel::{RunKernel, SuspensionKind, WaitMode};

        // 1) payload lineage + taint + shared_memory_documents
        let shared_doc = |id: &str, name: &str, pinned: bool, body: &str| MemoryDocument {
            tenant_id: "default".into(),
            agent_id: "shared-team".into(),
            id: id.into(),
            slot: MemorySlot::Instructions,
            name: name.into(),
            summary: format!("shared {name}"),
            body_markdown: body.into(),
            revision: 1,
            pinned,
            source_run_id: None,
            updated_by: "human".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
        };
        let mut inp = plan_input(
            batch(
                "evt-peer",
                "agent",
                "peer_request",
                serde_json::json!({
                    "goal": "Review API",
                    "group_id": "grp-9",
                    "parent_run_id": "run-parent",
                    "spawn_depth": 2,
                    "tainted": true
                }),
            ),
            None,
        );
        inp.shared_memory_documents = vec![
            shared_doc("sm1", "style", true, "Use concise TypeScript."),
            shared_doc("sm2", "history", false, "Old discussion"),
        ];
        let WakeupPlan::Start {
            tainted,
            create_run_cmd,
            config,
            ..
        } = plan_wakeup(inp).unwrap()
        else {
            panic!("expected start plan");
        };
        assert!(tainted);
        assert!(create_run_cmd.tainted);
        assert_eq!(create_run_cmd.group_id.as_deref(), Some("grp-9"));
        assert_eq!(create_run_cmd.parent_run_id.as_deref(), Some("run-parent"));
        assert_eq!(create_run_cmd.spawn_depth, 2);
        assert_eq!(config.initial_knowledge.len(), 1);
        assert_eq!(
            config.initial_knowledge[0].key,
            "shared_memory:instructions:style"
        );
        assert!(config.initial_knowledge[0].pinned);
        assert_eq!(
            config.initial_knowledge[0].content,
            "[SHARED_MEMORY name=style kind=instructions view=body]\nUse concise TypeScript."
        );
        assert_eq!(config.memory_index.len(), 1);
        assert_eq!(config.memory_index[0].id, "shared:sm2");
        assert_eq!(config.memory_index[0].summary, "shared history");

        // 2) child_runs_result suspension_resolved resume
        let (k, _) = RunKernel::start(config, 1).unwrap();
        let snap = k.snapshot();
        let mut susp = LoadedSuspension {
            tenant_id: "default".into(),
            run_id: snap.run_id.clone(),
            agent_id: "ops".into(),
            suspension_id: "susp-cr-1".into(),
            kind: SuspensionKind::ChildRuns {
                call_id: "call-1".into(),
                child_run_ids: vec!["child-1".into()],
                wait_mode: WaitMode::All,
                metadata: None,
            },
            expires_at_ms: None,
            snapshot: snap,
            tainted: false,
        };
        susp.snapshot.phase = ds_kernel::RunPhase::Suspended;
        susp.snapshot.turn_settlement = Some(serde_json::from_value(serde_json::json!({
            "assistant_turn":{"content":"","tool_calls":[]}, "ordered_call_ids":[], "call_names":{},
            "settled":{}, "pending_effects":{}, "parked_calls":[], "parked_approvals":[],
            "active_suspension":{"suspension_id":susp.suspension_id, "kind":susp.kind}
        })).unwrap());
        let mut r_inp = plan_input(
            batch(
                "evt-cr-res",
                "system",
                "suspension_resolved",
                serde_json::json!({
                    "suspension_id": "susp-cr-1",
                    "child_runs_result": {
                        "call_id": "call-1",
                        "output": "peer approved",
                        "is_error": false
                    }
                }),
            ),
            None,
        );
        r_inp.suspension = Some(susp);
        let WakeupPlan::Resume { input, .. } = plan_wakeup(r_inp).unwrap() else {
            panic!("expected resume plan");
        };
        assert!(matches!(
            input,
            KernelInput::SuspensionResolved {
                resolution: SuspensionResolution::ChildRunsResult { ref call_id, ref output, is_error: false },
                ..
            } if call_id == "call-1" && output == "peer approved"
        ));
    }

    #[test]
    fn inbox_trigger_trust_is_allowlist_fail_closed_and_contaminates_batches() {
        for trusted in ["user", "timer", "approval", "agent", "system", "host"] {
            assert_eq!(
                resolve_inbox_trigger_trust(trusted, None).unwrap(),
                "trusted"
            );
        }
        for external in ["webhook", "email", "github", "slack", "custom_http", ""] {
            assert_eq!(
                resolve_inbox_trigger_trust(external, None).unwrap(),
                "untrusted_external"
            );
        }
        assert_eq!(
            resolve_inbox_trigger_trust("custom_http", Some("trusted")).unwrap(),
            "trusted"
        );
        assert_eq!(
            resolve_inbox_trigger_trust("user", Some("untrusted_external")).unwrap(),
            "untrusted_external"
        );
        assert!(matches!(
            resolve_inbox_trigger_trust("user", Some("bogus")),
            Err(RuntimeError::InvalidInput(_))
        ));

        // Coalesced untrusted event contaminates a trusted primary event.
        let mut b = batch(
            "evt-p",
            "user",
            "event",
            serde_json::json!({ "goal": "Go" }),
        );
        let mut coalesced = b.primary.clone();
        coalesced.id = "evt-c".into();
        coalesced.source = "slack".into();
        b.coalesced_items.push(coalesced);
        b.coalesced_count = 2;
        assert_eq!(
            resolve_batch_trigger_trust(&b).unwrap(),
            "untrusted_external"
        );
        let WakeupPlan::Start {
            trigger_trust,
            tainted,
            ..
        } = plan_wakeup(plan_input(b, None)).unwrap()
        else {
            panic!("expected start plan");
        };
        assert_eq!(trigger_trust, "untrusted_external");
        assert!(tainted);
    }

    #[test]
    fn build_suspension_follow_up_inbox_events_extracts_peer_dispatch() {
        let kind = SuspensionKind::ChildRuns {
            call_id: "c1".into(),
            child_run_ids: vec!["peer:reviewer:c1".into()],
            wait_mode: ds_kernel::WaitMode::All,
            metadata: Some(serde_json::json!({
                "peer_dispatch": {
                    "target_agent_id": "reviewer",
                    "dedupe_key": "peer_req:pm:r1:c1",
                    "priority": 70,
                    "payload": {
                        "goal": "Approve?",
                        "reply_to_agent_id": "pm",
                        "reply_to_call_id": "c1"
                    }
                }
            })),
        };
        let events = build_suspension_follow_up_inbox_events("t1", "susp-42", &kind, true, 1234);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tenant_id, "t1");
        assert_eq!(events[0].agent_id, "reviewer");
        assert_eq!(events[0].kind, "peer_request");
        assert_eq!(
            events[0].trigger_trust.as_deref(),
            Some("untrusted_external")
        );
        assert_eq!(
            events[0]
                .payload_json
                .get("reply_to_suspension_id")
                .and_then(|v| v.as_str()),
            Some("susp-42")
        );
    }

    #[test]
    fn peer_dispatch_taint_is_one_way_even_when_metadata_says_trusted() {
        let kind = SuspensionKind::ChildRuns {
            call_id: "c1".into(),
            child_run_ids: vec!["peer:reviewer:c1".into()],
            wait_mode: ds_kernel::WaitMode::All,
            metadata: Some(serde_json::json!({
                "peer_dispatch": {
                    "target_agent_id": "reviewer",
                    "trigger_trust": "trusted",
                    "payload": {
                        "goal": "Review external link",
                        "tainted": false
                    }
                }
            })),
        };
        let events = build_suspension_follow_up_inbox_events("t1", "susp-9", &kind, true, 5000);
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].trigger_trust.as_deref(),
            Some("untrusted_external")
        );
        assert_eq!(
            events[0]
                .payload_json
                .get("tainted")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    #[test]
    fn plan_wakeup_persists_peer_reply_metadata_and_recovers_after_suspension() {
        let mut b = batch(
            "evt-peer",
            "agent",
            "peer_request",
            serde_json::json!({
                "goal": "Check prod",
                "reply_to_agent_id": "pm",
                "reply_to_suspension_id": "susp-pm-1",
                "reply_to_run_id": "run-pm-1",
                "reply_to_call_id": "call-ask-1"
            }),
        );
        b.primary.trigger_trust = Some("trusted".into());
        let WakeupPlan::Start { config, .. } = plan_wakeup(plan_input(b, None)).unwrap() else {
            panic!("expected start");
        };
        let reply_ev = build_peer_reply_follow_up_event(
            "t1",
            config.host_metadata.as_ref(),
            &serde_json::json!({ "suspension_id": "susp-peer-inner", "decisions": [] }),
            "REVIEW_OK",
            false,
            false,
            9999,
        )
        .expect("should recover peer_reply from host_metadata");
        assert_eq!(reply_ev.agent_id, "pm");
        assert_eq!(reply_ev.kind, "suspension_resolved");
        assert_eq!(
            reply_ev
                .payload_json
                .pointer("/child_runs_result/output")
                .and_then(|v| v.as_str()),
            Some("REVIEW_OK")
        );
        assert_eq!(
            reply_ev
                .payload_json
                .get("suspension_id")
                .and_then(|v| v.as_str()),
            Some("susp-pm-1")
        );
        assert_eq!(
            reply_ev.payload_json.get("run_id").and_then(|v| v.as_str()),
            Some("run-pm-1")
        );
    }
}
