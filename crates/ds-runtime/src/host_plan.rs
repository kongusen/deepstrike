//! Deterministic, zero-I/O host planning logic shared across TypeScript, Python, Rust, and WASM.

use ds_kernel::{
    ApprovalDecision, Attachment, BudgetConfig, ContextConfig, GovernancePolicy, InitialKnowledgeItem,
    KernelInput, MemoryIndexEntry, PromptBudgetConfig, RepeatFuseConfig, RunConfig, SkillMetadata,
    SuspensionKind, SuspensionResolution, ToolErrorKind, ToolResultEnvelope, ToolSchema,
    TurnMessage,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::types::{
    BeginToolEffectCmd, ClaimWakeupCmd, CreateRunCmd, LoadedSuspension, MemoryDocument, OutboxPolicy,
    PushInboxCmd, QuietHoursConfig, RunCheckpoint, RuntimeError, WakeupBatch,
};

/// Maximum total markdown bytes of `pinned` memory documents inlined into `initial_knowledge`
/// when planning a wakeup. Pinned memories beyond this budget fall back to index entries.
pub const PINNED_MEMORY_INLINE_BUDGET_BYTES: usize = 16_384;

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
    if batch.primary.kind == "suspension_resolved" {
        if let Some(rid) = batch.primary.payload_json.get("run_id").and_then(|v| v.as_str()) {
            if !rid.trim().is_empty() {
                return rid.to_string();
            }
        }
    }
    format!("run:inbox:{}", batch.primary.id)
}

pub fn format_wakeup_goal(batch: &WakeupBatch) -> String {
    if let Some(goal) = batch.primary.payload_json.get("goal").and_then(|v| v.as_str()) {
        return goal.to_string();
    }
    let timer_goal = batch
        .primary
        .payload_json
        .get("payload")
        .and_then(|p| p.get("goal"))
        .and_then(|v| v.as_str());
    if let Some(g) = timer_goal {
        return format!("Scheduled wakeup ({}): {g}", batch.primary.kind);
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
        Some(v) if !v.is_null() => serde_json::from_value(v.clone()).map_err(|e| {
            RuntimeError::InvalidInput(format!("inbox payload 'attachments': {e}"))
        })?,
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

pub fn plan_wakeup(input: PlanWakeupInput) -> Result<WakeupPlan, RuntimeError> {
    let untrusted = matches!(input.batch.primary.source.as_str(), "webhook" | "email");
    let trigger_trust = if untrusted {
        "untrusted_external".to_string()
    } else {
        "trusted".to_string()
    };

    if let Some(cp) = input.checkpoint {
        let expected = derive_wakeup_run_id(&input.batch);
        if cp.run_id != expected {
            return Err(RuntimeError::InvalidInput(format!(
                "checkpoint belongs to run '{}', but this wakeup drives run '{expected}'",
                cp.run_id
            )));
        }
        // A suspension_resolved wakeup with a checkpoint already applied its resolution
        // before the interruption: resuming from the checkpoint must not apply it again.
        return Ok(WakeupPlan::Checkpoint {
            run_id: cp.run_id,
            trigger_trust,
            tainted: cp.tainted || untrusted,
            snapshot: cp.snapshot,
        });
    }

    if input.batch.primary.kind == "suspension_resolved" {
        let susp_id = input
            .batch
            .primary
            .payload_json
            .get("suspension_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::InvalidInput("suspension_resolved missing suspension_id".into()))?
            .to_string();
        let loaded = input.suspension.ok_or_else(|| {
            RuntimeError::NotFound(format!(
                "suspended run not found for suspension_id='{susp_id}'"
            ))
        })?;
        let p = &input.batch.primary.payload_json;
        let resolution = if p.get("timed_out").and_then(|v| v.as_bool()).unwrap_or(false) {
            SuspensionResolution::TimedOut {
                reason: "suspension expired".into(),
            }
        } else if let Some(decs_val) = p.get("decisions") {
            let decisions: Vec<ApprovalDecision> = serde_json::from_value(decs_val.clone())
                .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
            let abort_turn_on_deny = p
                .get("abort_turn_on_deny")
                .and_then(|v| v.as_bool())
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
                .ok_or_else(|| RuntimeError::InvalidInput("child_runs_result missing call_id".into()))?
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

        return Ok(WakeupPlan::Resume {
            run_id: loaded.run_id,
            suspension_id: susp_id.clone(),
            trigger_trust,
            tainted: loaded.tainted,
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
    let payload_tainted = payload
        .get("tainted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let effective_tainted = untrusted || payload_tainted;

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
    let mut inline_bytes: usize = 0;
    for (prefix, docs) in [
        ("memory", &input.memory_documents),
        ("shared_memory", &input.shared_memory_documents),
    ] {
        for doc in docs {
            let len = doc.body_markdown.len();
            if doc.pinned && inline_bytes.saturating_add(len) <= PINNED_MEMORY_INLINE_BUDGET_BYTES {
                inline_bytes = inline_bytes.saturating_add(len);
                initial_knowledge.push(InitialKnowledgeItem {
                    key: format!("{prefix}:{}:{}", doc.slot.as_str(), doc.name),
                    content: format!(
                        "[MEMORY id={} name={} kind={}]\n{}",
                        doc.id,
                        doc.name,
                        doc.slot.as_str(),
                        doc.body_markdown
                    ),
                    pinned: true,
                });
            } else {
                memory_index.push(doc.to_index_entry());
            }
        }
    }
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
        memory_writes_enabled: true,
        skills: input.skills,
        tools: input.tools,
        exposure_baseline: None,
        governance: input.governance,
        repeat_fuse: RepeatFuseConfig::default(),
        budget,
        context: ContextConfig::default(),
        prompt_budget: PromptBudgetConfig::default(),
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
    let requests = match input.suspension.kind {
        SuspensionKind::Approval { requests } => requests,
        _ => {
            return Err(RuntimeError::InvalidInput(format!(
                "suspension '{}' is not an approval",
                input.suspension.suspension_id
            )));
        }
    };
    let decisions: Vec<ApprovalDecision> = requests
        .into_iter()
        .filter(|r| match &input.call_id {
            Some(cid) => &r.call_id == cid,
            None => true,
        })
        .map(|r| ApprovalDecision {
            call_id: r.call_id,
            approved: input.approved,
            responder: input.responder.clone(),
            reason: input.reason.clone(),
        })
        .collect();

    Ok(PushInboxCmd {
        tenant_id: input.suspension.tenant_id,
        agent_id: input.suspension.agent_id,
        source: "approval".into(),
        kind: "suspension_resolved".into(),
        dedupe_key: Some(format!("resolve:{}", input.suspension.suspension_id)),
        coalesce_key: None,
        priority: 90,
        payload_json: serde_json::json!({
            "suspension_id": input.suspension.suspension_id,
            "run_id": input.suspension.run_id,
            "decisions": decisions,
            "abort_turn_on_deny": input.abort_turn_on_deny,
        }),
        max_attempts: 5,
        available_at_ms: input.now_ms,
        now_ms: input.now_ms,
    })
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

pub fn format_effect_unknown_envelope(call_id: &str, tool_name: &str) -> ToolResultEnvelope {
    ToolResultEnvelope::Inline {
        attachments: Vec::new(),
        call_id: call_id.to_string(),
        content: format!(
            "[EFFECT_OUTCOME_UNKNOWN] Previous attempt crashed or timed out mid-execution for irreversible tool '{tool_name}'. Verify external state before retrying."
        ),
        is_error: true,
        error_kind: Some(ToolErrorKind::Recoverable),
    }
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
            skills: vec![],
            tools: vec![],
            governance: GovernancePolicy::default(),
            max_turns: None,
            now_ms: 1_000,
        }
    }

    fn checkpoint_for(run_id: &str, tainted: bool) -> RunCheckpoint {
        let started = plan_wakeup(plan_input(
            batch("evt-0", "user", "event", serde_json::json!({ "goal": "Deploy" })),
            None,
        ))
        .unwrap();
        let WakeupPlan::Start { mut config, .. } = started else {
            panic!("expected a start plan");
        };
        config.run_id = run_id.into();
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
    fn checkpoint_takes_precedence_over_start_and_resume() {
        let fresh = batch("evt-1", "user", "event", serde_json::json!({ "goal": "Deploy" }));
        let plan = plan_wakeup(plan_input(fresh, Some(checkpoint_for("run:inbox:evt-1", false)))).unwrap();
        assert!(matches!(plan, WakeupPlan::Checkpoint { ref run_id, .. } if run_id == "run:inbox:evt-1"));

        // The resolution was applied before the checkpoint: no suspension is needed (or used).
        let resolved = batch(
            "evt-2",
            "approval",
            "suspension_resolved",
            serde_json::json!({ "suspension_id": "s-1", "run_id": "run:inbox:evt-1", "decisions": [] }),
        );
        let plan = plan_wakeup(plan_input(resolved, Some(checkpoint_for("run:inbox:evt-1", true)))).unwrap();
        match plan {
            WakeupPlan::Checkpoint { trigger_trust, tainted, .. } => {
                assert_eq!(trigger_trust, "trusted");
                assert!(tainted, "a run that read untrusted input stays tainted after a restore");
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
        assert_eq!(config.goal_attachments[0].blob_ref.as_deref(), Some("blob://a"));
        assert_eq!(config.history.len(), 2);

        let bad = serde_json::json!({ "goal": "x", "history": [{ "role": "robot" }] });
        let err = plan_wakeup(plan_input(batch("evt-10", "user", "event", bad), None));
        assert!(matches!(err, Err(RuntimeError::InvalidInput(ref m)) if m.contains("history")), "{err:?}");
    }

    #[test]
    fn checkpoint_of_another_run_is_rejected() {
        let fresh = batch("evt-2", "user", "event", serde_json::json!({ "goal": "Deploy" }));
        let err = plan_wakeup(plan_input(fresh, Some(checkpoint_for("run:inbox:evt-1", false))));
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
            batch("evt-pin", "user", "event", serde_json::json!({ "goal": "Hi" })),
            None,
        );
        inp.max_turns = Some(7);
        inp.memory_documents = vec![
            doc("m1", "persona", true, "Always sign as Lin.".into()),
            doc("m2", "notes", false, "Non-pinned body.".into()),
            doc("m3", "huge-pinned", true, "x".repeat(PINNED_MEMORY_INLINE_BUDGET_BYTES)),
        ];
        let WakeupPlan::Start { config, .. } = plan_wakeup(inp).unwrap() else {
            panic!("expected start plan");
        };
        assert_eq!(config.budget.max_turns, 7);
        assert_eq!(config.initial_knowledge.len(), 1);
        assert_eq!(config.initial_knowledge[0].key, "memory:instructions:persona");
        assert!(config.initial_knowledge[0].content.contains("Always sign as Lin."));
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
        assert_eq!(config.initial_knowledge[0].key, "shared_memory:instructions:style");
        assert_eq!(config.memory_index.len(), 1);
        assert_eq!(config.memory_index[0].name, "history");

        // 2) child_runs_result suspension_resolved resume
        let (k, _) = RunKernel::start(config, 1).unwrap();
        let snap = k.snapshot();
        let susp = LoadedSuspension {
            tenant_id: "default".into(),
            run_id: "run-parent".into(),
            agent_id: "ops".into(),
            suspension_id: "susp-cr-1".into(),
            kind: SuspensionKind::ChildRuns {
                call_id: "call-1".into(),
                child_run_ids: vec!["child-1".into()],
                wait_mode: WaitMode::All,
            },
            expires_at_ms: None,
            snapshot: snap,
            tainted: false,
        };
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
}
