use std::collections::BTreeMap;
#[cfg(feature = "sqlite")]
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ds_kernel::{
    ApprovalDecision, ApprovalRequestItem, Attachment, GovernancePolicy, InitialKnowledgeItem,
    KernelInput, KernelSnapshot, MemoryIndexEntry, RunConfig, SuspensionId, SuspensionKind,
    SuspensionResolution, ToolErrorKind, ToolResultEnvelope, TurnMessage, WaitMode,
};
#[cfg(feature = "sqlite")]
use ds_runtime::LocalFsBlobStore;
use ds_runtime::host_plan::{PartialOutboxPolicy, PlanApprovalInput, merge_outbox_policy};
use ds_runtime::reconciliation::{self, EffectLookup, ExternalReceipt};
use ds_runtime::resolution::{ApprovalCommand, ApprovalScope};
use ds_runtime::subagent::{ApprovalInput as RuntimeApproval, CallOverride};
use ds_runtime::{
    AgentStore, BlobStore, ClaimReadyWakeupCmd, FinishToolEffectCmd, ListToolEffectsCmd,
    MissedPolicy, NackWakeupCmd, OutboxPolicy, PushInboxCmd, PushInboxResult, RuntimeError,
    TimerKind, ToolEffectRecord, ToolEffectStatus, UpsertTimerCmd,
};
#[cfg(feature = "sqlite")]
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::attachments::{child_runs_pending_with_metadata, offload_payload_attachments};
use crate::driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, DriveScope, MemoryProposalFn, NowFn,
    PreparedRequestFn, RunOutcome, TaintGuard, default_now_fn, drive_run_with_cleanup,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunLineage};
use crate::provider::LlmProvider;
use crate::security::RiskClassifier;
use crate::subagents::{
    DelegationPolicy, SubagentCoordinator, SubagentCoordinatorOptions, SubagentPolicy,
    create_subagent_tools,
};
use crate::tool::{SideEffect, ToolDef, ToolRegistry, TrustTier, fn_tool};
use crate::worker::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, BackgroundErrorFn, BackgroundPhase,
    ChildRunsSuspendedInfo, DeliverFn, ShouldWakeFn, TickReport, report_background_error,
};

#[derive(Clone, Debug)]
pub struct AgentScheduleSpec {
    pub name: String,
    pub cron: String,
    pub timezone: String,
    pub goal: String,
}

/// Pure, stateless Agent specification holding NO store, blob_store, or filesystem paths.
#[derive(Clone)]
pub struct AgentSpec {
    pub id: String,
    pub description: Option<String>,
    pub provider: Arc<dyn LlmProvider>,
    /// Keep every run's decision history in the run's store. It can hold
    /// private prompts, tool results and outputs. Read it with [`crate::read_archive`].
    pub archive: bool,
    /// Defaults to the provider policy.
    pub recovery: Option<crate::RecoveryPolicy>,
    pub system_prompt: String,
    pub directives: Vec<String>,
    pub tools: Vec<ToolDef>,
    pub governance: GovernancePolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub taint_guard: TaintGuard,
    pub default_tool_timeout: Option<Duration>,
    pub max_run_wall: Option<Duration>,
    pub max_turns: Option<u32>,
    pub on_event: Option<EventCallback>,
    pub poll_control: Option<ControlPoller>,
    pub on_memory_proposal: Option<MemoryProposalFn>,
    pub subagent_policy: Option<SubagentPolicy>,
    pub subagents: Vec<AgentSpec>,
    pub delegation: Option<DelegationPolicy>,
    pub estimate_cost_usd: Option<crate::subagents::CostEstimatorFn>,
    pub schedules: Vec<AgentScheduleSpec>,
    pub outbox_policy: OutboxPolicy,
    pub should_wake: Option<ShouldWakeFn>,
    pub deliver: Option<DeliverFn>,
    pub inline_limit_bytes: usize,
}

impl AgentSpec {
    pub fn new(id: impl Into<String>, provider: Arc<dyn LlmProvider>) -> Self {
        Self {
            id: id.into(),
            description: None,
            provider,
            archive: false,
            recovery: None,
            system_prompt: "You are a helpful assistant.".into(),
            directives: Vec::new(),
            tools: Vec::new(),
            governance: GovernancePolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            taint_guard: TaintGuard::default(),
            default_tool_timeout: None,
            max_run_wall: None,
            max_turns: None,
            on_event: None,
            poll_control: None,
            on_memory_proposal: None,
            subagent_policy: None,
            subagents: Vec::new(),
            delegation: None,
            estimate_cost_usd: None,
            schedules: Vec::new(),
            outbox_policy: OutboxPolicy::default(),
            should_wake: None,
            deliver: None,
            inline_limit_bytes: 8192,
        }
    }

    pub fn with_recovery(mut self, policy: crate::RecoveryPolicy) -> Self {
        self.recovery = Some(policy);
        self
    }

    /// See [`AgentSpec::archive`].
    pub fn with_archive(mut self) -> Self {
        self.archive = true;
        self
    }

    pub fn with_system_prompt(mut self, prompt: impl Into<String>) -> Self {
        self.system_prompt = prompt.into();
        self
    }

    pub fn with_directives(mut self, directives: impl IntoIterator<Item = String>) -> Self {
        self.directives = directives.into_iter().collect();
        self
    }

    pub fn with_tools(mut self, tools: impl IntoIterator<Item = ToolDef>) -> Self {
        self.tools = tools.into_iter().collect();
        self
    }

    pub fn with_governance(mut self, gov: GovernancePolicy) -> Self {
        self.governance = gov;
        self
    }

    pub fn with_taint_guard(mut self, guard: TaintGuard) -> Self {
        self.taint_guard = guard;
        self
    }

    pub fn with_risk_classifier(mut self, clf: Arc<dyn RiskClassifier>, timeout: Duration) -> Self {
        self.risk_classifier = Some(clf);
        self.risk_classifier_timeout = timeout;
        self
    }

    pub fn with_default_tool_timeout(mut self, timeout: Duration) -> Self {
        self.default_tool_timeout = Some(timeout);
        self
    }

    pub fn with_max_run_wall(mut self, duration: Duration) -> Self {
        self.max_run_wall = Some(duration);
        self
    }

    pub fn with_estimate_cost_usd(mut self, estimator: crate::subagents::CostEstimatorFn) -> Self {
        self.estimate_cost_usd = Some(estimator);
        self
    }

    pub fn with_on_event(mut self, cb: EventCallback) -> Self {
        self.on_event = Some(cb);
        self
    }

    pub fn with_poll_control(mut self, poller: ControlPoller) -> Self {
        self.poll_control = Some(poller);
        self
    }

    pub fn with_on_memory_proposal(mut self, handler: MemoryProposalFn) -> Self {
        self.on_memory_proposal = Some(handler);
        self
    }

    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    pub fn with_subagent_policy(mut self, policy: SubagentPolicy) -> Self {
        self.subagent_policy = Some(policy);
        self
    }

    pub fn with_subagents(mut self, subagents: impl IntoIterator<Item = AgentSpec>) -> Self {
        self.subagents = subagents.into_iter().collect();
        self
    }

    pub fn with_delegation(mut self, delegation: DelegationPolicy) -> Self {
        self.delegation = Some(delegation);
        self
    }

    pub fn with_schedules(
        mut self,
        schedules: impl IntoIterator<Item = AgentScheduleSpec>,
    ) -> Self {
        self.schedules = schedules.into_iter().collect();
        self
    }

    pub fn with_outbox_policy(mut self, policy: OutboxPolicy) -> Self {
        self.outbox_policy = policy;
        self
    }

    pub fn with_partial_outbox_policy(mut self, partial: PartialOutboxPolicy) -> Self {
        self.outbox_policy = merge_outbox_policy(Some(partial));
        self
    }

    pub fn with_should_wake(mut self, f: ShouldWakeFn) -> Self {
        self.should_wake = Some(f);
        self
    }

    pub fn with_deliver(mut self, f: DeliverFn) -> Self {
        self.deliver = Some(f);
        self
    }

    pub fn with_inline_limit_bytes(mut self, limit: usize) -> Self {
        self.inline_limit_bytes = limit;
        self
    }

    pub fn with_max_turns(mut self, max_turns: u32) -> Self {
        self.max_turns = Some(max_turns);
        self
    }

    /// Execute a stateless bounded single-run turn (no store or blob_store attached).
    pub async fn run(&self, goal: impl Into<String>) -> Result<RunOutcome, SdkError> {
        run_agent(self, goal, RunAgentOptions::default()).await
    }
}

pub struct RunAgentOptions {
    pub tenant_id: String,
    pub run_id: Option<String>,
    pub store: Option<Arc<dyn AgentStore>>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub now_fn: NowFn,
    pub cancel_token: Option<CancelToken>,
    pub default_tool_timeout: Option<Duration>,
    pub max_run_wall: Option<Duration>,
    pub max_turns: Option<u32>,
    pub on_event: Option<EventCallback>,
    pub poll_control: Option<ControlPoller>,
    pub on_memory_proposal: Option<MemoryProposalFn>,
    pub lineage: Option<RunLineage>,
    pub initial_knowledge: Vec<InitialKnowledgeItem>,
    pub memory_index: Vec<MemoryIndexEntry>,
    pub memory_writes_enabled: Option<bool>,
    pub on_prepared_request: Option<PreparedRequestFn>,
    /// Earlier conversation the run continues from: user, assistant and tool messages, oldest
    /// first. Each tool message must answer a tool call of the assistant message before it.
    pub history: Vec<TurnMessage>,
    /// A previous run read untrusted input. Preserve it independently of the new goal source.
    pub history_tainted: bool,
    /// Images or documents that go with the goal (see [`crate::attachment`]). With a
    /// `blob_store`, their bytes are stored there and runs keep only references.
    pub attachments: Vec<Attachment>,
    /// Where the goal came from: `"trusted"` (the default) or `"untrusted_external"` (a web
    /// page, an email, another system's message). An untrusted trigger marks the run tainted:
    /// the risk classifier gets `trigger_trust` and `tainted`, and checkpoints record the taint.
    /// Suspensions retain an untrusted trigger across resumes.
    pub trigger_trust: String,
}

impl RunAgentOptions {
    /// Start a fresh run with the visible history and taint of a completed conversation. Turns
    /// that context compaction already removed are not carried over; keep them yourself and
    /// set `history`.
    pub fn continue_from(previous: &RunOutcome) -> Result<Self, SdkError> {
        let RunOutcome::Completed {
            messages, tainted, ..
        } = previous
        else {
            return Err(SdkError::InvalidConversation);
        };
        Ok(Self {
            history: messages.clone(),
            history_tainted: *tainted,
            ..Self::default()
        })
    }
}

impl Default for RunAgentOptions {
    fn default() -> Self {
        Self {
            tenant_id: "default".into(),
            run_id: None,
            store: None,
            blob_store: None,
            now_fn: default_now_fn(),
            cancel_token: None,
            default_tool_timeout: None,
            max_run_wall: None,
            max_turns: None,
            on_event: None,
            poll_control: None,
            on_memory_proposal: None,
            lineage: None,
            initial_knowledge: Vec::new(),
            memory_index: Vec::new(),
            memory_writes_enabled: None,
            on_prepared_request: None,
            history: Vec::new(),
            history_tainted: false,
            attachments: Vec::new(),
            trigger_trust: "trusted".into(),
        }
    }
}

/// Execute a bounded Run of an AgentSpec with explicit host-supplied storage options.
pub async fn run_agent(
    spec: &AgentSpec,
    goal: impl Into<String>,
    mut opts: RunAgentOptions,
) -> Result<RunOutcome, SdkError> {
    let run_id = opts
        .run_id
        .clone()
        .unwrap_or_else(|| format!("run-{}", Uuid::new_v4()));
    let mut budget = ds_kernel::BudgetConfig::default();
    if let Some(limit) = spec.max_turns.into_iter().chain(opts.max_turns).min() {
        budget.max_turns = limit;
    }
    let cfg = RunConfig {
        goal_attachments: std::mem::take(&mut opts.attachments),
        history: std::mem::take(&mut opts.history),
        run_id: run_id.clone(),
        goal: goal.into(),
        system_prompt: spec.system_prompt.clone(),
        directives: spec.directives.clone(),
        initial_knowledge: std::mem::take(&mut opts.initial_knowledge),
        memory_index: std::mem::take(&mut opts.memory_index),
        memory_writes_enabled: opts.memory_writes_enabled.unwrap_or(false),
        skills: Vec::new(),
        tools: Vec::new(),
        offload_results: false,
        approval_timeout_ms: None,
        exposure_baseline: None,
        governance: spec.governance.clone(),
        repeat_fuse: Default::default(),
        budget,
        context: Default::default(),
        prompt_budget: Default::default(),
        host_metadata: None,
    };
    drive_agent(spec, run_id, opts, DriveMode::Start(cfg)).await
}

/// Starts and approval resumes install the same coordinator and host tools.
/// A restored kernel still owns the original tool exposure and approval scope.
async fn drive_agent(
    spec: &AgentSpec,
    run_id: String,
    opts: RunAgentOptions,
    mut mode: DriveMode,
) -> Result<RunOutcome, SdkError> {
    let mut ctx = run_context(
        spec,
        ToolRegistry::new(spec.tools.clone()),
        run_id.clone(),
        opts,
    );
    let mut coordinator = None;
    let parent_snapshot = match &mode {
        DriveMode::Resume { snapshot, .. } | DriveMode::Checkpoint(snapshot) => Some(snapshot),
        DriveMode::Start(_) => None,
    };
    if let Some(snapshot) = parent_snapshot {
        ctx.tainted |= snapshot.context.tainted;
        if snapshot
            .config
            .host_metadata
            .as_ref()
            .is_some_and(|m| m["trigger_trust"] == "untrusted_external")
        {
            ctx.trigger_trust = "untrusted_external".into();
            ctx.tainted = true;
        }
    }
    let archive = crate::archive::Archive::for_context(&ctx)?;
    crate::archive::check_archive(
        parent_snapshot.and_then(|s| s.config.host_metadata.as_ref()),
        archive.is_some(),
    )?;
    if !spec.subagents.is_empty() || parent_snapshot.is_some_and(SubagentCoordinator::was_enabled) {
        let saved = parent_snapshot
            .and_then(|s| s.config.host_metadata.as_ref())
            .and_then(|meta| meta.get("delegation_lineage"));
        let group_id = saved
            .and_then(|lineage| lineage["group_id"].as_str())
            .map(str::to_owned)
            .or_else(|| ctx.lineage.as_ref().map(|l| l.group_id.clone()))
            .unwrap_or_else(|| format!("grp:{run_id}"));
        let depth = saved
            .and_then(|lineage| lineage["depth"].as_u64())
            .map(|depth| depth as u32)
            .or_else(|| ctx.lineage.as_ref().map(|l| l.depth))
            .unwrap_or(0);
        if ctx.lineage.is_some()
            && let DriveMode::Start(config) = &mut mode
        {
            config.host_metadata =
                Some(json!({"delegation_lineage":{"group_id":group_id,"depth":depth}}));
        }
        let coord = SubagentCoordinator::with_guard(
            SubagentCoordinatorOptions {
                agents: spec.subagents.clone(),
                parent_run_id: run_id.clone(),
                parent_agent_id: spec.id.clone(),
                tenant_id: ctx.tenant_id.clone(),
                group_id,
                depth,
                tainted: ctx.tainted,
                store: ctx.store.clone(),
                blob_store: ctx.blob_store.clone(),
                on_event: ctx.on_event.clone(),
                parent_cancel: ctx.cancel_token.clone(),
                delegation: spec.delegation.clone(),
                now_fn: ctx.now_fn.clone(),
            },
            None,
            None,
            archive,
        );
        coord.restore_parent_context(&mode);
        coord.restore_children().await?;
        let mut tools = spec.tools.clone();
        tools.extend(create_subagent_tools(coord.clone()));
        ctx.tools = ToolRegistry::new(tools);
        coordinator = Some(coord);
    }

    if let Some(ref coord) = coordinator {
        // One taint flag for the run and its sub-agents (INV-11).
        ctx.taint_cell = Some(coord.taint_cell());
        let user_poll = ctx.poll_control.clone();
        let c1 = coord.clone();
        ctx.poll_control = Some(Arc::new(move || {
            let up = user_poll.clone();
            let c1 = c1.clone();
            Box::pin(async move {
                let mut out = match up {
                    Some(f) => f().await,
                    None => Vec::new(),
                };
                out.extend(c1.drain_visible_notices());
                out
            })
        }));
        let user_prep = ctx.on_prepared_request.clone();
        let c2 = coord.clone();
        ctx.on_prepared_request = Some(Arc::new(move |req| {
            c2.record_parent_request(req);
            if let Some(ref up) = user_prep {
                up(req);
            }
        }));
    }
    if let DriveMode::Start(config) = &mut mode {
        config.tools = ctx.tools.schemas();
    }
    let out = drive_run_with_cleanup(
        &ctx,
        mode,
        &mut None,
        DriveScope {
            child_owner: None,
            execution: None,
            coordinator: coordinator.as_deref(),
        },
    )
    .await;
    if let Some(coord) = coordinator {
        if matches!(out, Ok(RunOutcome::Suspended { .. })) {
            coord.drain_on_suspend().await?;
        } else {
            coord.cancel_all("parent_finished").await?;
        }
    }
    crate::archive::finish(&ctx, out)
}

fn run_context(
    spec: &AgentSpec,
    registry: ToolRegistry,
    run_id: String,
    opts: RunAgentOptions,
) -> DriveRunContext {
    let on_event = match (&spec.on_event, &opts.on_event) {
        (Some(s), Some(o)) => {
            let s = s.clone();
            let o = o.clone();
            Some(Arc::new(move |ev: crate::events::RunEvent| {
                s(ev.clone());
                o(ev);
            }) as EventCallback)
        }
        (Some(s), None) => Some(s.clone()),
        (None, Some(o)) => Some(o.clone()),
        (None, None) => None,
    };
    DriveRunContext {
        taint_cell: None,
        tenant_id: opts.tenant_id,
        agent_id: spec.id.clone(),
        run_id,
        provider: spec.provider.clone(),
        archive: spec.archive,
        recovery: spec.recovery.clone(),
        tools: registry,
        store: opts.store,
        blob_store: opts.blob_store,
        risk_classifier: spec.risk_classifier.clone(),
        risk_classifier_timeout: spec.risk_classifier_timeout,
        taint_guard: spec.taint_guard,
        default_tool_timeout: opts.default_tool_timeout.or(spec.default_tool_timeout),
        max_run_wall: opts.max_run_wall.or(spec.max_run_wall),
        on_event,
        poll_control: opts.poll_control.or_else(|| spec.poll_control.clone()),
        on_memory_proposal: opts
            .on_memory_proposal
            .or_else(|| spec.on_memory_proposal.clone()),
        shared_memory_agent_id: spec
            .delegation
            .as_ref()
            .and_then(|d| d.shared_memory_agent_id.clone()),
        lineage: opts.lineage,
        on_prepared_request: opts.on_prepared_request,
        tainted: opts.history_tainted || opts.trigger_trust == "untrusted_external",
        trigger_trust: opts.trigger_trust,
        lease: None,
        acked_inbox_ids: Vec::new(),
        approval_channel: "approval_ui".into(),
        inline_limit_bytes: spec.inline_limit_bytes,
        now_fn: opts.now_fn,
        lease_guard: None,
        cancel_token: opts.cancel_token,
    }
}

/// Per-call override for [`ApprovalInput`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallApprovalOverride {
    pub approved: bool,
    pub reason: Option<String>,
}

/// Decision input for resolving an approval suspension (`resolve_approval_with` / `approval_resolution`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalInput {
    pub approved: bool,
    pub responder: String,
    pub reason: Option<String>,
    pub per_call: BTreeMap<String, CallApprovalOverride>,
    pub abort_turn_on_deny: bool,
}

impl ApprovalInput {
    fn overrides(&self) -> BTreeMap<String, CallOverride> {
        self.per_call
            .iter()
            .map(|(id, ov)| {
                (
                    id.clone(),
                    CallOverride::Detailed {
                        approved: ov.approved,
                        reason: ov.reason.clone(),
                    },
                )
            })
            .collect()
    }

    pub fn new(approved: bool, responder: impl Into<String>) -> Self {
        Self {
            approved,
            responder: responder.into(),
            reason: None,
            per_call: BTreeMap::new(),
            abort_turn_on_deny: false,
        }
    }

    pub fn with_reason(mut self, reason: impl Into<String>) -> Self {
        self.reason = Some(reason.into());
        self
    }

    pub fn with_per_call(
        mut self,
        call_id: impl Into<String>,
        approved: bool,
        reason: Option<String>,
    ) -> Self {
        self.per_call
            .insert(call_id.into(), CallApprovalOverride { approved, reason });
        self
    }

    pub fn with_abort_turn_on_deny(mut self, abort: bool) -> Self {
        self.abort_turn_on_deny = abort;
        self
    }
}

/// Turn an [`ApprovalInput`] into one `ApprovalDecision` per pending request, rejecting unknown `per_call` ids.
pub fn build_approval_decisions(
    requests: &[ApprovalRequestItem],
    input: &ApprovalInput,
) -> Result<Vec<ApprovalDecision>, SdkError> {
    RuntimeApproval {
        approved: input.approved,
        responder: input.responder.clone(),
        reason: input.reason.clone(),
        per_call: Some(input.overrides()),
        abort_turn_on_deny: input.abort_turn_on_deny,
    }
    .decisions(requests)
    .map_err(SdkError::Other)
}

fn suspension_kind_name(kind: &SuspensionKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|v| v.get("kind")?.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".into())
}

/// Build the [`SuspensionResolution`] for an approval suspension, for [`resume_agent`].
pub fn approval_resolution(
    suspension_kind: &SuspensionKind,
    input: &ApprovalInput,
) -> Result<SuspensionResolution, SdkError> {
    let requests = match suspension_kind {
        SuspensionKind::Approval { requests } => requests,
        other => return Err(SdkError::NotAnApproval(suspension_kind_name(other))),
    };
    Ok(SuspensionResolution::Approval {
        decisions: build_approval_decisions(requests, input)?,
        abort_turn_on_deny: input.abort_turn_on_deny,
    })
}

/// Build the resolution for a `child_runs` suspension.
pub fn child_runs_resolution(
    call_id: impl Into<String>,
    output: impl Into<String>,
    is_error: bool,
) -> SuspensionResolution {
    SuspensionResolution::ChildRunsResult {
        call_id: call_id.into(),
        output: output.into(),
        is_error,
    }
}

/// Continue a run suspended by `run_agent`, from the snapshot in its `RunOutcome::Suspended`.
///
/// `opts.run_id` is ignored: the run keeps the id of the suspended run.
pub async fn resume_agent(
    spec: &AgentSpec,
    run_id: impl Into<String>,
    snapshot: KernelSnapshot,
    suspension_id: SuspensionId,
    resolution: SuspensionResolution,
    opts: RunAgentOptions,
) -> Result<RunOutcome, SdkError> {
    let run_id = run_id.into();
    if snapshot.run_id != run_id {
        return Err(SdkError::SnapshotRunMismatch);
    }
    drive_agent(
        spec,
        run_id,
        opts,
        DriveMode::Resume {
            snapshot,
            input: KernelInput::SuspensionResolved {
                suspension_id,
                resolution,
            },
        },
    )
    .await
}

/// Irreversible tool calls whose outcome no attempt recorded: the worker died, or the tool timed
/// out, while the call ran. A retry of such a call tells the model the outcome is unknown. Check
/// the external system, then record what happened with [`resolve_tool_effect`]. The store must
/// implement `list_tool_effects`.
pub fn list_unresolved_tool_effects(
    store: &dyn AgentStore,
    tenant_id: &str,
    run_id: Option<&str>,
    limit: usize,
) -> Result<Vec<ToolEffectRecord>, SdkError> {
    Ok(store.list_tool_effects(ListToolEffectsCmd {
        tenant_id: tenant_id.to_string(),
        run_id: run_id.map(str::to_string),
        status: Some(ToolEffectStatus::Intent),
        limit,
    })?)
}

/// Read a verified external receipt for an unresolved irreversible tool call.
/// The lookup must be read-only. A pending receipt leaves the intent open and
/// returns None. The same receipt can safely be retried after a lost acknowledgement.
pub async fn reconcile_tool_effect<F, Fut>(
    store: &dyn AgentStore,
    intent: &ToolEffectRecord,
    lookup: F,
    now_ms: u64,
) -> Result<Option<ToolEffectStatus>, SdkError>
where
    F: FnOnce(EffectLookup) -> Fut,
    Fut: std::future::Future<Output = Result<ExternalReceipt, SdkError>>,
{
    let receipt = lookup(reconciliation::lookup(intent)?).await?;
    let Some(cmd) = reconciliation::plan(intent, receipt, now_ms)? else {
        return Ok(None);
    };
    let status = cmd.status;
    store.finish_tool_effect(cmd)?;
    Ok(Some(status))
}

/// What an operator found when checking an irreversible call from
/// [`list_unresolved_tool_effects`].
#[derive(Debug, Clone)]
pub struct ResolveToolEffect {
    pub tenant_id: String,
    pub run_id: String,
    pub call_id: String,
    /// `Committed` or `Failed`.
    pub outcome: ToolEffectStatus,
    /// The tool result the model gets when a retry replays this call.
    pub content: String,
    pub now_ms: u64,
}

/// Records the outcome of an irreversible call. A later retry of the call replays `content` (as
/// an error when the outcome is `Failed`) instead of reporting an unknown outcome. A conflicting
/// terminal result is rejected.
pub fn resolve_tool_effect(
    store: &dyn AgentStore,
    input: ResolveToolEffect,
) -> Result<(), SdkError> {
    let failed = match input.outcome {
        ToolEffectStatus::Committed => false,
        ToolEffectStatus::Failed => true,
        ToolEffectStatus::Intent => {
            return Err(SdkError::Other(
                "resolve_tool_effect needs a Committed or Failed outcome".into(),
            ));
        }
    };
    let envelope = ToolResultEnvelope::Inline {
        attachments: Vec::new(),
        call_id: input.call_id.clone(),
        content: input.content,
        is_error: failed,
        error_kind: failed.then_some(ToolErrorKind::Recoverable),
    };
    store.finish_tool_effect(FinishToolEffectCmd {
        owner_id: None,
        tenant_id: input.tenant_id,
        run_id: input.run_id,
        call_id: input.call_id,
        status: input.outcome,
        result_envelope_json: Some(serde_json::to_value(&envelope)?),
        lease: None,
        now_ms: input.now_ms,
    })?;
    Ok(())
}

#[cfg(feature = "sqlite")]
pub struct LocalStorage {
    pub store: Arc<SqliteAgentStore>,
    pub blob_store: Arc<LocalFsBlobStore>,
}

/// Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions.
#[cfg(feature = "sqlite")]
pub fn open_local_storage(dir: impl AsRef<Path>) -> Result<LocalStorage, SdkError> {
    let root = dir.as_ref();
    std::fs::create_dir_all(root).map_err(|e| SdkError::Other(e.to_string()))?;
    let store = Arc::new(SqliteAgentStore::open(root.join("agent.db"))?);
    let blob_store = Arc::new(LocalFsBlobStore::new(root.join("blobs"))?);
    Ok(LocalStorage { store, blob_store })
}

/// Mounted Always-On agent handle managed by an `AgentRuntime`; does not expose storage publicly.
pub struct MountedAgent {
    tenant_id: String,
    agent_id: String,
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    worker: Arc<AlwaysOnWorker>,
    schedules: Vec<AgentScheduleSpec>,
    schedules_registered: tokio::sync::Mutex<bool>,
    now_fn: NowFn,
    wake_notify: Arc<tokio::sync::Notify>,
}

impl MountedAgent {
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn list_archives(
        &self,
        after_run_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<String>, SdkError> {
        crate::list_archives(
            self.store.as_ref(),
            &self.tenant_id,
            &self.agent_id,
            after_run_id,
            limit,
        )
    }

    pub fn read_archive(&self, run_id: &str) -> Result<Option<crate::RunArchive>, SdkError> {
        crate::read_archive(self.store.as_ref(), &self.tenant_id, &self.agent_id, run_id)
    }

    pub async fn ensure_schedules(&self) -> Result<(), SdkError> {
        if self.schedules.is_empty() {
            return Ok(());
        }
        let mut guard = self.schedules_registered.lock().await;
        if *guard {
            return Ok(());
        }
        for s in &self.schedules {
            self.store.upsert_timer(UpsertTimerCmd {
                tenant_id: self.tenant_id.clone(),
                agent_id: self.agent_id.clone(),
                kind: TimerKind::Cron,
                name: s.name.clone(),
                cron_expr: Some(s.cron.clone()),
                timezone: s.timezone.clone(),
                next_fire_at_ms: None,
                missed_policy: MissedPolicy::Coalesce,
                payload_json: json!({ "goal": s.goal }),
                created_by: "host".into(),
                now_ms: (self.now_fn)(),
            })?;
        }
        *guard = true;
        Ok(())
    }

    /// Queue a message for the agent. A payload `{ "goal": ... }` starts a run; it may also
    /// carry `"attachments"` and `"history"` (as in [`RunAgentOptions`]). Attachment bytes go to
    /// the runtime's blob store, when it has one, so the inbox keeps only references.
    pub fn push_inbox(
        &self,
        source: &str,
        kind: &str,
        payload_json: serde_json::Value,
    ) -> Result<PushInboxResult, SdkError> {
        self.push_inbox_with_trust(source, kind, None, payload_json)
    }

    /// Queue a message for the agent with an explicit `trigger_trust` (`"trusted"` or
    /// `"untrusted_external"`). When `None`, the store allows only known internal sources to
    /// default to `"trusted"` and marks all other sources `"untrusted_external"`.
    pub fn push_inbox_with_trust(
        &self,
        source: &str,
        kind: &str,
        trigger_trust: Option<&str>,
        payload_json: serde_json::Value,
    ) -> Result<PushInboxResult, SdkError> {
        let payload_json =
            offload_payload_attachments(payload_json, &self.tenant_id, self.blob_store.as_deref())?;
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: self.agent_id.clone(),
            source: source.into(),
            kind: kind.into(),
            trigger_trust: trigger_trust.map(ToOwned::to_owned),
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json,
            max_attempts: 5,
            available_at_ms: now,
            now_ms: now,
        })?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub fn resolve_approval(
        &self,
        suspension_id: &str,
        approved: bool,
        responder: &str,
        reason: Option<&str>,
    ) -> Result<PushInboxResult, SdkError> {
        let mut input = ApprovalInput::new(approved, responder);
        if let Some(r) = reason {
            input = input.with_reason(r);
        }
        self.resolve_approval_with(suspension_id, input)
    }

    /// Resolve an approval suspension with per-call overrides and `abort_turn_on_deny`.
    pub fn resolve_approval_with(
        &self,
        suspension_id: &str,
        input: ApprovalInput,
    ) -> Result<PushInboxResult, SdkError> {
        if input.responder.trim().is_empty() {
            return Err(SdkError::Other(
                "Approval responder must not be empty".into(),
            ));
        }
        let loaded = self
            .store
            .load_suspension(&self.tenant_id, suspension_id)?
            .ok_or_else(|| SdkError::Other(format!("No suspended run for '{suspension_id}'")))?;
        let cmd = ApprovalCommand {
            scope: Some(ApprovalScope {
                tenant_id: self.tenant_id.clone(),
                agent_id: self.agent_id.clone(),
                suspension_id: suspension_id.into(),
            }),
            per_call: Some(input.overrides()),
            input: PlanApprovalInput {
                suspension: loaded,
                approved: input.approved,
                responder: input.responder,
                reason: input.reason,
                call_id: None,
                abort_turn_on_deny: input.abort_turn_on_deny,
                now_ms: (self.now_fn)(),
            },
        }
        .plan()?;
        let res = self.store.push_inbox(cmd)?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        self.ensure_schedules().await?;
        self.worker.tick_once(now_override).await
    }
}

/// Stateful host container owning storage adapters and hosting one or more stateless `AgentSpec`s.
pub struct AgentRuntime {
    tenant_id: String,
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    poll_interval: Duration,
    max_concurrent_runs: usize,
    max_coalesced_events: Option<usize>,
    max_coalesced_bytes: Option<usize>,
    max_coalesced_tokens: Option<usize>,
    shared_memory_agent_id: Option<String>,
    now_fn: NowFn,
    mounted: Arc<Mutex<BTreeMap<String, Arc<MountedAgent>>>>,
    agent_descriptions: Arc<Mutex<BTreeMap<String, String>>>,
    wake_notify: Arc<tokio::sync::Notify>,
    scheduler: Mutex<Option<(Arc<AtomicBool>, tokio::task::JoinHandle<()>)>>,
    on_error: Option<BackgroundErrorFn>,
}

impl AgentRuntime {
    pub fn new(store: Arc<dyn AgentStore>) -> Self {
        Self {
            tenant_id: "default".into(),
            store,
            blob_store: None,
            poll_interval: Duration::from_millis(500),
            max_concurrent_runs: 4,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
            shared_memory_agent_id: None,
            now_fn: default_now_fn(),
            mounted: Arc::new(Mutex::new(BTreeMap::new())),
            agent_descriptions: Arc::new(Mutex::new(BTreeMap::new())),
            wake_notify: Arc::new(tokio::sync::Notify::new()),
            scheduler: Mutex::new(None),
            on_error: None,
        }
    }

    pub fn with_shared_memory_agent_id(mut self, agent_id: impl Into<String>) -> Self {
        self.shared_memory_agent_id = Some(agent_id.into());
        self
    }

    /// Called when the scheduler ([`start`](Self::start)) or a mounted agent fails in the
    /// background: polling the store, running a wakeup, or delivering an outbox message. The
    /// scheduler keeps going either way. Set it before mounting agents: each mounted agent's
    /// worker gets it for its deliveries.
    pub fn with_on_error(mut self, on_error: BackgroundErrorFn) -> Self {
        self.on_error = Some(on_error);
        self
    }

    pub fn with_blob_store(mut self, blob_store: Arc<dyn BlobStore>) -> Self {
        self.blob_store = Some(blob_store);
        self
    }

    pub fn with_tenant_id(mut self, tenant_id: impl Into<String>) -> Self {
        self.tenant_id = tenant_id.into();
        self
    }

    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    pub fn with_max_concurrent_runs(mut self, limit: usize) -> Self {
        self.max_concurrent_runs = limit.max(1);
        self
    }

    pub fn with_max_coalesced_events(mut self, limit: usize) -> Self {
        self.max_coalesced_events = Some(limit);
        self
    }

    pub fn with_max_coalesced_bytes(mut self, limit: usize) -> Self {
        self.max_coalesced_bytes = Some(limit);
        self
    }

    pub fn with_max_coalesced_tokens(mut self, limit: usize) -> Self {
        self.max_coalesced_tokens = Some(limit);
        self
    }

    pub fn with_now_fn(mut self, now_fn: NowFn) -> Self {
        self.now_fn = now_fn;
        self
    }

    pub fn store(&self) -> &Arc<dyn AgentStore> {
        &self.store
    }

    pub fn blob_store(&self) -> Option<&Arc<dyn BlobStore>> {
        self.blob_store.as_ref()
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn notify_wakeup(&self) {
        self.wake_notify.notify_one();
    }

    pub fn mount(&self, spec: AgentSpec) -> Arc<MountedAgent> {
        let desc = spec
            .description
            .clone()
            .unwrap_or_else(|| spec.system_prompt.chars().take(120).collect());
        self.agent_descriptions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(spec.id.clone(), desc);

        let mut opts =
            AlwaysOnWorkerOptions::new(spec.id.clone(), self.store.clone(), spec.provider);
        opts.tenant_id = self.tenant_id.clone();
        opts.blob_store = self.blob_store.clone();
        opts.archive = spec.archive;
        opts.recovery = spec.recovery;
        opts.system_prompt = spec.system_prompt;
        opts.directives = spec.directives;
        opts.tools = spec.tools;
        opts.governance = spec.governance;
        opts.outbox_policy = spec.outbox_policy;
        opts.risk_classifier = spec.risk_classifier;
        opts.risk_classifier_timeout = spec.risk_classifier_timeout;
        opts.taint_guard = spec.taint_guard;
        opts.default_tool_timeout = spec.default_tool_timeout;
        opts.max_run_wall = spec.max_run_wall;
        opts.max_turns = spec.max_turns;
        opts.inline_limit_bytes = spec.inline_limit_bytes;
        opts.on_event = spec.on_event;
        opts.poll_control = spec.poll_control;
        opts.on_memory_proposal = spec.on_memory_proposal;
        opts.shared_memory_agent_id = spec
            .delegation
            .as_ref()
            .and_then(|d| d.shared_memory_agent_id.clone())
            .or_else(|| self.shared_memory_agent_id.clone());
        opts.subagents = spec.subagents;
        opts.estimate_cost_usd = spec.estimate_cost_usd.or_else(|| {
            spec.delegation
                .as_ref()
                .and_then(|d| d.estimate_cost_usd.clone())
        });
        opts.delegation = spec.delegation;
        opts.max_coalesced_events = self.max_coalesced_events;
        opts.max_coalesced_bytes = self.max_coalesced_bytes;
        opts.max_coalesced_tokens = self.max_coalesced_tokens;

        let wake_s = self.wake_notify.clone();
        opts.on_child_runs_suspended = Some(Arc::new(move |_info: ChildRunsSuspendedInfo| {
            let wake = wake_s.clone();
            Box::pin(async move {
                wake.notify_one();
                Ok(())
            })
        }));

        let wake_w = self.wake_notify.clone();
        opts.on_wakeup_complete = Some(Arc::new(move |_batch, outcome| {
            let wake = wake_w.clone();
            Box::pin(async move {
                if !matches!(outcome, RunOutcome::Suspended { .. }) {
                    wake.notify_one();
                }
                Ok(())
            })
        }));

        opts.should_wake = spec.should_wake;
        opts.deliver = spec.deliver;
        opts.now_fn = self.now_fn.clone();
        opts.on_error = self.on_error.clone();

        let agent_id = spec.id;
        let handle = Arc::new(MountedAgent {
            tenant_id: self.tenant_id.clone(),
            agent_id: agent_id.clone(),
            store: self.store.clone(),
            blob_store: self.blob_store.clone(),
            worker: Arc::new(AlwaysOnWorker::new(opts)),
            schedules: spec.schedules,
            schedules_registered: tokio::sync::Mutex::new(false),
            now_fn: self.now_fn.clone(),
            wake_notify: self.wake_notify.clone(),
        });
        let mut map = self.mounted.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(agent_id, handle.clone());
        handle
    }

    pub fn resolve_child_runs(
        &self,
        agent_id: &str,
        suspension_id: &str,
        call_id: &str,
        output: &str,
        is_error: bool,
    ) -> Result<PushInboxResult, SdkError> {
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: agent_id.to_string(),
            source: "agent".into(),
            kind: "suspension_resolved".into(),
            trigger_trust: Some("trusted".into()),
            dedupe_key: Some(format!("child_res:{suspension_id}")),
            coalesce_key: None,
            priority: 90,
            payload_json: json!({
                "suspension_id": suspension_id,
                "child_runs_result": {
                    "call_id": call_id,
                    "output": output,
                    "is_error": is_error,
                }
            }),
            max_attempts: 5,
            available_at_ms: now,
            now_ms: now,
        })?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub fn create_team_tools(
        &self,
        caller_agent_id: &str,
        peers: &[(&str, Option<&str>)],
        group_id: Option<&str>,
        tainted: bool,
    ) -> Vec<ToolDef> {
        let descs = self
            .agent_descriptions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let peer_desc = peers
            .iter()
            .map(|(pid, explicit)| {
                let d = explicit
                    .map(ToOwned::to_owned)
                    .or_else(|| descs.get(*pid).cloned())
                    .unwrap_or_else(|| "Peer agent".into());
                format!("- {pid}: {d}")
            })
            .collect::<Vec<_>>()
            .join("\n");
        let peer_hint = if peer_desc.is_empty() {
            String::new()
        } else {
            format!("\nPeers:\n{peer_desc}")
        };

        let store_send = self.store.clone();
        let tenant_send = self.tenant_id.clone();
        let caller_send = caller_agent_id.to_string();
        let group_send = group_id.map(ToOwned::to_owned);
        let now_send = self.now_fn.clone();
        let wake_send = self.wake_notify.clone();
        let send_tool = fn_tool(
            "send_to_peer",
            format!(
                "Send an asynchronous fire-and-forget message to a peer agent's Inbox.{peer_hint}"
            ),
            json!({
                "type": "object",
                "properties": { "agent_id": { "type": "string" }, "message": { "type": "string" } },
                "required": ["agent_id", "message"]
            }),
            TrustTier::HostTrusted,
            SideEffect::WriteIrreversible,
            move |args, ctx| {
                let store = store_send.clone();
                let tenant_id = tenant_send.clone();
                let caller = caller_send.clone();
                let gid = group_send.clone();
                let now_fn = now_send.clone();
                let wake = wake_send.clone();
                async move {
                    let target = args
                        .get("agent_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let msg = args
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let effective_tainted = tainted || ctx.tainted;
                    let now = now_fn();
                    let res = store
                        .push_inbox(PushInboxCmd {
                            tenant_id,
                            agent_id: target.clone(),
                            source: "agent".into(),
                            kind: "peer_message".into(),
                            trigger_trust: Some(if effective_tainted {
                                "untrusted_external".into()
                            } else {
                                "trusted".into()
                            }),
                            dedupe_key: Some(format!(
                                "peer_msg:{caller}:{}:{}",
                                ctx.run_id, ctx.call_id
                            )),
                            coalesce_key: None,
                            priority: 60,
                            payload_json: json!({
                                "goal": msg,
                                "from_agent_id": caller,
                                "group_id": gid.unwrap_or_else(|| format!("team:{}", ctx.run_id)),
                                "parent_run_id": ctx.run_id,
                                "tainted": effective_tainted,
                            }),
                            max_attempts: 5,
                            available_at_ms: now,
                            now_ms: now,
                        })
                        .map_err(|e| e.to_string())?;
                    wake.notify_one();
                    Ok(json!({ "status": "queued", "target_agent_id": target, "event_id": res.event_id }).to_string())
                }
            },
        )
        // Delivered as untrusted when this run is tainted, so taint travels with the message.
        .taint_guard_exempt();

        let caller_ask = caller_agent_id.to_string();
        let group_ask = group_id.map(ToOwned::to_owned);
        let ask_tool = fn_tool(
            "ask_peer",
            format!(
                "Ask a persistent peer agent a question and suspend this run until the peer responds.{peer_hint}"
            ),
            json!({
                "type": "object",
                "properties": { "agent_id": { "type": "string" }, "question": { "type": "string" } },
                "required": ["agent_id", "question"]
            }),
            TrustTier::HostTrusted,
            SideEffect::ReadOnly,
            move |args, ctx| {
                let caller = caller_ask.clone();
                let gid = group_ask.clone();
                async move {
                    let target = args
                        .get("agent_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let question = args
                        .get("question")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let mut dispatch = json!({
                        "target_agent_id": target,
                        "dedupe_key": format!("peer_req:{caller}:{}:{}", ctx.run_id, ctx.call_id),
                        "priority": 70,
                        "payload": {
                            "goal": question,
                            "from_agent_id": caller,
                            "group_id": gid.unwrap_or_else(|| format!("team:{}", ctx.run_id)),
                            "parent_run_id": ctx.run_id,
                            "spawn_depth": 1,
                            "reply_to_agent_id": caller,
                            "reply_to_run_id": ctx.run_id,
                            "reply_to_call_id": ctx.call_id,
                            "tainted": tainted,
                        }
                    });
                    if tainted {
                        if let Some(obj) = dispatch.as_object_mut() {
                            obj.insert(
                                "trigger_trust".into(),
                                Value::String("untrusted_external".into()),
                            );
                        }
                    }
                    Ok(child_runs_pending_with_metadata(
                        vec![format!("peer:{target}:{}", ctx.call_id)],
                        WaitMode::All,
                        json!({ "peer_dispatch": dispatch }),
                    ))
                }
            },
        );

        vec![send_tool, ask_tool]
    }

    pub async fn start(&self) -> Result<(), SdkError> {
        {
            let guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_some() {
                return Ok(());
            }
        }
        let handles: Vec<Arc<MountedAgent>> = {
            let map = self.mounted.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for h in handles {
            h.ensure_schedules().await?;
        }

        let running = Arc::new(AtomicBool::new(true));
        let run_flag = running.clone();
        let tenant_id = self.tenant_id.clone();
        let store = self.store.clone();
        let now_fn = self.now_fn.clone();
        let mounted = self.mounted.clone();
        let wake_notify = self.wake_notify.clone();
        let poll_interval = self.poll_interval;
        let sem = Arc::new(tokio::sync::Semaphore::new(self.max_concurrent_runs));
        let max_coalesced_events = self.max_coalesced_events;
        let max_coalesced_bytes = self.max_coalesced_bytes;
        let max_coalesced_tokens = self.max_coalesced_tokens;
        let worker_id = format!("runtime-{}", &Uuid::new_v4().to_string()[..8]);
        let on_error = self.on_error.clone();

        let handle = tokio::spawn(async move {
            let poll_failed = |err: RuntimeError| {
                report_background_error(
                    on_error.as_ref(),
                    &err.into(),
                    BackgroundPhase::Poll,
                    None,
                    None,
                );
            };
            while run_flag.load(Ordering::SeqCst) {
                let ts = now_fn();
                let due_timers = store
                    .poll_due_timers_for_tenant(&tenant_id, ts)
                    .unwrap_or_else(|e| {
                        poll_failed(e);
                        Vec::new()
                    });
                let expired = store
                    .poll_expired_suspensions_for_tenant(&tenant_id, ts)
                    .unwrap_or_else(|e| {
                        poll_failed(e);
                        Vec::new()
                    });
                if !due_timers.is_empty() || !expired.is_empty() {
                    wake_notify.notify_one();
                }

                let snapshot: BTreeMap<String, Arc<MountedAgent>> =
                    { mounted.lock().unwrap_or_else(|e| e.into_inner()).clone() };
                // Only dispatch events use this second lease. The real
                // handle remains the owner of callbacks, tools and outbox.
                let lanes: BTreeMap<_, _> = snapshot
                    .values()
                    .filter_map(|handle| {
                        handle
                            .worker
                            .dispatch_lane
                            .as_ref()
                            .map(|lane| (lane.clone(), handle.clone()))
                    })
                    .collect();
                let agent_ids: Vec<String> = snapshot.keys().chain(lanes.keys()).cloned().collect();
                while run_flag.load(Ordering::SeqCst) && !agent_ids.is_empty() {
                    let Ok(permit) = sem.clone().try_acquire_owned() else {
                        break;
                    };
                    let claimed = store.claim_next_ready_wakeup(ClaimReadyWakeupCmd {
                        tenant_id: tenant_id.clone(),
                        agent_ids: agent_ids.clone(),
                        worker_id: worker_id.clone(),
                        lease_ms: 30_000,
                        now_ms: now_fn(),
                        max_coalesced_events,
                        max_coalesced_bytes,
                        max_coalesced_tokens,
                    });
                    let batch = match claimed {
                        Ok(Some(batch)) => batch,
                        Ok(None) => {
                            drop(permit);
                            break;
                        }
                        Err(err) => {
                            drop(permit);
                            poll_failed(err);
                            break;
                        }
                    };
                    let dispatch = batch.primary.kind == ds_runtime::child_wait::DISPATCH;
                    let on_lane = lanes.contains_key(&batch.primary.agent_id);
                    if on_lane != dispatch {
                        let mut event_ids = vec![batch.primary.id];
                        event_ids.extend(batch.coalesced_items.into_iter().map(|event| event.id));
                        if let Err(err) = store.ack_wakeup(ds_runtime::AckWakeupCmd {
                            lease: batch.lease,
                            event_ids,
                            release_lease: true,
                            now_ms: now_fn(),
                        }) {
                            poll_failed(err);
                            break;
                        }
                        continue;
                    }
                    let handles = if dispatch { &lanes } else { &snapshot };
                    let Some(agent_handle) = handles.get(&batch.primary.agent_id).cloned() else {
                        drop(permit);
                        let mut ids = vec![batch.primary.id.clone()];
                        ids.extend(batch.coalesced_items.iter().map(|c| c.id.clone()));
                        let _ = store.nack_wakeup(NackWakeupCmd {
                            lease: batch.lease,
                            event_ids: ids,
                            error: format!("Agent '{}' not mounted", batch.primary.agent_id),
                            retry_after_ms: 5_000,
                            release_lease: true,
                            now_ms: now_fn(),
                        });
                        continue;
                    };
                    let notify = wake_notify.clone();
                    let on_error = on_error.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let agent_id = agent_handle.agent_id.clone();
                        if let Err(err) = agent_handle
                            .worker
                            .execute_claimed_batch(&batch, None)
                            .await
                        {
                            // The wakeup was nacked, so it will be retried.
                            report_background_error(
                                on_error.as_ref(),
                                &err,
                                BackgroundPhase::Run,
                                Some(&agent_id),
                                None,
                            );
                        }
                        if let Err(err) = agent_handle.worker.drain_outbox(None).await {
                            report_background_error(
                                on_error.as_ref(),
                                &err,
                                BackgroundPhase::Deliver,
                                Some(&agent_id),
                                None,
                            );
                        }
                        notify.notify_one();
                    });
                }

                for (agent_id, h) in &snapshot {
                    if let Err(err) = h.worker.drain_outbox(None).await {
                        report_background_error(
                            on_error.as_ref(),
                            &err,
                            BackgroundPhase::Deliver,
                            Some(agent_id),
                            None,
                        );
                    }
                }

                if !run_flag.load(Ordering::SeqCst) {
                    break;
                }
                tokio::select! {
                    _ = wake_notify.notified() => {},
                    _ = tokio::time::sleep(poll_interval) => {},
                }
            }
        });

        let mut guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((running, handle));
        Ok(())
    }

    pub fn stop(&self) {
        let taken = {
            let mut guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        if let Some((running, handle)) = taken {
            running.store(false, Ordering::SeqCst);
            self.wake_notify.notify_waiters();
            handle.abort();
        }
    }

    pub async fn run(
        &self,
        spec: &AgentSpec,
        goal: impl Into<String>,
    ) -> Result<RunOutcome, SdkError> {
        self.run_with_options(spec, goal, RunAgentOptions::default())
            .await
    }

    fn bind(&self, mut opts: RunAgentOptions) -> RunAgentOptions {
        opts.tenant_id = self.tenant_id.clone();
        opts.store = Some(self.store.clone());
        opts.blob_store = self.blob_store.clone();
        opts.now_fn = self.now_fn.clone();
        opts
    }

    pub async fn run_with_options(
        &self,
        spec: &AgentSpec,
        goal: impl Into<String>,
        opts: RunAgentOptions,
    ) -> Result<RunOutcome, SdkError> {
        run_agent(spec, goal, self.bind(opts)).await
    }

    pub fn stream(&self, spec: &AgentSpec, goal: impl Into<String>) -> crate::RunStream {
        self.stream_with_options(spec, goal, RunAgentOptions::default())
    }

    pub fn stream_with_options(
        &self,
        spec: &AgentSpec,
        goal: impl Into<String>,
        opts: RunAgentOptions,
    ) -> crate::RunStream {
        crate::stream_agent(spec, goal, self.bind(opts))
    }

    pub async fn resume(
        &self,
        spec: &AgentSpec,
        suspended: RunOutcome,
        resolution: SuspensionResolution,
    ) -> Result<RunOutcome, SdkError> {
        self.resume_with_options(spec, suspended, resolution, RunAgentOptions::default())
            .await
    }

    pub async fn resume_with_options(
        &self,
        spec: &AgentSpec,
        suspended: RunOutcome,
        resolution: SuspensionResolution,
        opts: RunAgentOptions,
    ) -> Result<RunOutcome, SdkError> {
        let RunOutcome::Suspended {
            run_id,
            snapshot,
            spec: suspension,
        } = suspended
        else {
            return Err(SdkError::Other("expected a suspended run".into()));
        };
        resume_agent(
            spec,
            run_id,
            *snapshot,
            suspension.suspension_id,
            resolution,
            self.bind(opts),
        )
        .await
    }

    pub fn list_archives(
        &self,
        agent_id: &str,
        after_run_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<String>, SdkError> {
        crate::list_archives(
            self.store.as_ref(),
            &self.tenant_id,
            agent_id,
            after_run_id,
            limit,
        )
    }

    pub fn read_archive(
        &self,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Option<crate::RunArchive>, SdkError> {
        crate::read_archive(self.store.as_ref(), &self.tenant_id, agent_id, run_id)
    }
}
