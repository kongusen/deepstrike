use std::collections::BTreeMap;
#[cfg(feature = "sqlite")]
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ds_kernel::{
    ApprovalDecision, Attachment, GovernancePolicy, InitialKnowledgeItem, KernelInput,
    KernelSnapshot, MemoryIndexEntry, RunConfig, SuspensionId, SuspensionKind,
    SuspensionResolution, ToolErrorKind, ToolResultEnvelope, TurnMessage, WaitMode,
};
use ds_runtime::host_plan::{PartialOutboxPolicy, derive_wakeup_run_id, merge_outbox_policy};
#[cfg(feature = "sqlite")]
use ds_runtime::LocalFsBlobStore;
use ds_runtime::{
    AgentStore, BlobStore, ClaimReadyWakeupCmd, FinishToolEffectCmd, LeaseToken,
    ListToolEffectsCmd, MissedPolicy, NackWakeupCmd, OutboxPolicy, PushInboxCmd, PushInboxResult,
    RuntimeError, TimerKind, ToolEffectRecord, ToolEffectStatus, UpsertTimerCmd, WakeupBatch,
};
#[cfg(feature = "sqlite")]
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::attachments::{child_runs_pending, offload_payload_attachments};
use crate::driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, MemoryProposalFn, NowFn,
    PreparedRequestFn, RunOutcome, default_now_fn, drive_run,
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
    pub system_prompt: String,
    pub directives: Vec<String>,
    pub tools: Vec<ToolDef>,
    pub governance: GovernancePolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
    pub max_turns: Option<u32>,
    pub on_event: Option<EventCallback>,
    pub poll_control: Option<ControlPoller>,
    pub on_memory_proposal: Option<MemoryProposalFn>,
    pub subagent_policy: Option<SubagentPolicy>,
    pub subagents: Vec<AgentSpec>,
    pub delegation: Option<DelegationPolicy>,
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
            system_prompt: "You are a helpful assistant.".into(),
            directives: Vec::new(),
            tools: Vec::new(),
            governance: GovernancePolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
            max_turns: None,
            on_event: None,
            poll_control: None,
            on_memory_proposal: None,
            subagent_policy: None,
            subagents: Vec::new(),
            delegation: None,
            schedules: Vec::new(),
            outbox_policy: OutboxPolicy::default(),
            should_wake: None,
            deliver: None,
            inline_limit_bytes: 8192,
        }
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

    pub fn with_risk_classifier(
        mut self,
        clf: Arc<dyn RiskClassifier>,
        timeout: Duration,
    ) -> Self {
        self.risk_classifier = Some(clf);
        self.risk_classifier_timeout = timeout;
        self
    }

    pub fn with_default_tool_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.default_tool_timeout_ms = Some(timeout_ms);
        self
    }

    pub fn with_max_run_wall_ms(mut self, wall_ms: u64) -> Self {
        self.max_run_wall_ms = Some(wall_ms);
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

    pub fn with_schedules(mut self, schedules: impl IntoIterator<Item = AgentScheduleSpec>) -> Self {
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
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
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
    /// Images or documents that go with the goal (see [`crate::attachment`]). With a
    /// `blob_store`, their bytes are stored there and runs keep only references.
    pub attachments: Vec<Attachment>,
    /// Where the goal came from: `"trusted"` (the default) or `"untrusted_external"` (a web
    /// page, an email, another system's message). An untrusted trigger marks the run tainted:
    /// the risk classifier gets `trigger_trust` and `tainted`, and checkpoints record the taint.
    /// Pass the same value to [`resume_agent`].
    pub trigger_trust: String,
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
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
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
    let mut tools = spec.tools.clone();
    let mut coordinator: Option<Arc<SubagentCoordinator>> = None;
    let effective_tainted = opts.trigger_trust == "untrusted_external";
    let merged_on_event = match (&spec.on_event, &opts.on_event) {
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

    if !spec.subagents.is_empty() {
        let group_id = opts
            .lineage
            .as_ref()
            .map(|l| l.group_id.clone())
            .unwrap_or_else(|| format!("grp:{run_id}"));
        let depth = opts.lineage.as_ref().map(|l| l.depth).unwrap_or(0);
        let coord = SubagentCoordinator::new(SubagentCoordinatorOptions {
            agents: spec.subagents.clone(),
            parent_run_id: run_id.clone(),
            parent_agent_id: spec.id.clone(),
            tenant_id: opts.tenant_id.clone(),
            group_id,
            depth,
            tainted: effective_tainted,
            store: opts.store.clone(),
            blob_store: opts.blob_store.clone(),
            on_event: merged_on_event.clone(),
            parent_cancel: opts.cancel_token.clone(),
            delegation: spec.delegation.clone(),
            now_fn: opts.now_fn.clone(),
        });
        tools.extend(create_subagent_tools(coord.clone()));
        coordinator = Some(coord);
    }

    let registry = ToolRegistry::new(tools);
    let mut budget = ds_kernel::BudgetConfig::default();
    if let Some(max_turns) = spec.max_turns {
        budget.max_turns = max_turns;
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
        tools: registry.schemas(),
        exposure_baseline: None,
        governance: spec.governance.clone(),
        repeat_fuse: Default::default(),
        budget,
        context: Default::default(),
        prompt_budget: Default::default(),
    };
    let mut ctx = run_context(spec, registry, run_id, opts);
    if let Some(ref coord) = coordinator {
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
                out.extend(c1.drain_notices());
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
    let out = drive_run(&ctx, DriveMode::Start(cfg)).await;
    if let Some(coord) = coordinator {
        coord.cancel_all("parent_finished");
    }
    out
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
        tenant_id: opts.tenant_id,
        agent_id: spec.id.clone(),
        run_id,
        provider: spec.provider.clone(),
        tools: registry,
        store: opts.store,
        blob_store: opts.blob_store,
        risk_classifier: spec.risk_classifier.clone(),
        risk_classifier_timeout: spec.risk_classifier_timeout,
        default_tool_timeout_ms: opts.default_tool_timeout_ms.or(spec.default_tool_timeout_ms),
        max_run_wall_ms: opts.max_run_wall_ms.or(spec.max_run_wall_ms),
        on_event,
        poll_control: opts.poll_control.or_else(|| spec.poll_control.clone()),
        on_memory_proposal: opts
            .on_memory_proposal
            .or_else(|| spec.on_memory_proposal.clone()),
        lineage: opts.lineage,
        on_prepared_request: opts.on_prepared_request,
        tainted: opts.trigger_trust == "untrusted_external",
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
    let registry = ToolRegistry::new(spec.tools.clone());
    let ctx = run_context(spec, registry, run_id.into(), opts);
    drive_run(
        &ctx,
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
/// an error when the outcome is `Failed`) instead of reporting an unknown outcome. Replaces any
/// outcome already recorded for the call.
pub fn resolve_tool_effect(store: &dyn AgentStore, input: ResolveToolEffect) -> Result<(), SdkError> {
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
        let payload_json =
            offload_payload_attachments(payload_json, &self.tenant_id, self.blob_store.as_deref())?;
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: self.agent_id.clone(),
            source: source.into(),
            kind: kind.into(),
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
        let loaded = self
            .store
            .load_suspension(&self.tenant_id, suspension_id)?
            .ok_or_else(|| SdkError::Other(format!("No suspended run for '{suspension_id}'")))?;
        let decisions: Vec<ApprovalDecision> = match loaded.kind {
            SuspensionKind::Approval { requests } => requests
                .into_iter()
                .map(|r| ApprovalDecision {
                    call_id: r.call_id,
                    approved,
                    responder: responder.to_string(),
                    reason: reason.map(ToOwned::to_owned),
                })
                .collect(),
            _ => {
                return Err(SdkError::Other(format!(
                    "Suspension '{suspension_id}' is not an approval"
                )))
            }
        };
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: self.agent_id.clone(),
            source: "approval".into(),
            kind: "suspension_resolved".into(),
            dedupe_key: Some(format!("resolve:{suspension_id}")),
            coalesce_key: None,
            priority: 90,
            payload_json: json!({
                "suspension_id": suspension_id,
                "run_id": loaded.run_id,
                "decisions": decisions,
                "abort_turn_on_deny": false
            }),
            max_attempts: 5,
            available_at_ms: now,
            now_ms: now,
        })?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        self.ensure_schedules().await?;
        self.worker.tick_once(now_override).await
    }
}

#[derive(Clone)]
struct PendingPeerDispatch {
    target_agent_id: String,
    dedupe_key: String,
    payload: Value,
}

#[derive(Clone)]
struct PeerReplyTarget {
    reply_to_agent_id: String,
    reply_to_suspension_id: String,
    reply_to_call_id: String,
}

/// Stateful host container owning storage adapters and hosting one or more stateless `AgentSpec`s.
pub struct AgentRuntime {
    tenant_id: String,
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    poll_interval: Duration,
    max_concurrent_runs: usize,
    shared_memory_agent_id: Option<String>,
    now_fn: NowFn,
    mounted: Arc<Mutex<BTreeMap<String, Arc<MountedAgent>>>>,
    agent_descriptions: Arc<Mutex<BTreeMap<String, String>>>,
    pending_peer_dispatches: Arc<Mutex<BTreeMap<String, BTreeMap<String, PendingPeerDispatch>>>>,
    peer_reply_targets: Arc<Mutex<BTreeMap<String, PeerReplyTarget>>>,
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
            shared_memory_agent_id: None,
            now_fn: default_now_fn(),
            mounted: Arc::new(Mutex::new(BTreeMap::new())),
            agent_descriptions: Arc::new(Mutex::new(BTreeMap::new())),
            pending_peer_dispatches: Arc::new(Mutex::new(BTreeMap::new())),
            peer_reply_targets: Arc::new(Mutex::new(BTreeMap::new())),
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

        let mut opts = AlwaysOnWorkerOptions::new(spec.id.clone(), self.store.clone(), spec.provider);
        opts.tenant_id = self.tenant_id.clone();
        opts.blob_store = self.blob_store.clone();
        opts.system_prompt = spec.system_prompt;
        opts.directives = spec.directives;
        opts.tools = spec.tools;
        opts.governance = spec.governance;
        opts.outbox_policy = spec.outbox_policy;
        opts.risk_classifier = spec.risk_classifier;
        opts.risk_classifier_timeout = spec.risk_classifier_timeout;
        opts.default_tool_timeout_ms = spec.default_tool_timeout_ms;
        opts.max_run_wall_ms = spec.max_run_wall_ms;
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
        opts.delegation = spec.delegation;

        let caller_id = spec.id.clone();
        let tenant_id = self.tenant_id.clone();
        let store_s = self.store.clone();
        let pending_s = self.pending_peer_dispatches.clone();
        let reply_s = self.peer_reply_targets.clone();
        let now_s = self.now_fn.clone();
        let wake_s = self.wake_notify.clone();
        opts.on_child_runs_suspended = Some(Arc::new(move |info: ChildRunsSuspendedInfo| {
            let caller_id = caller_id.clone();
            let tenant_id = tenant_id.clone();
            let store = store_s.clone();
            let pending = pending_s.clone();
            let replies = reply_s.clone();
            let now_fn = now_s.clone();
            let wake = wake_s.clone();
            Box::pin(async move {
                let entry = {
                    let mut pmap = pending.lock().unwrap_or_else(|e| e.into_inner());
                    let taken = pmap
                        .get_mut(&info.run_id)
                        .and_then(|by_call| by_call.remove(&info.call_id));
                    if pmap.get(&info.run_id).is_some_and(|m| m.is_empty()) {
                        pmap.remove(&info.run_id);
                    }
                    taken
                };
                let Some(dispatch) = entry else {
                    return Ok(());
                };
                let mut payload = dispatch.payload;
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert(
                        "reply_to_suspension_id".into(),
                        Value::String(info.suspension_id.clone()),
                    );
                }
                let now = now_fn();
                let pushed = store.push_inbox(PushInboxCmd {
                    tenant_id: tenant_id.clone(),
                    agent_id: dispatch.target_agent_id.clone(),
                    source: "agent".into(),
                    kind: "peer_request".into(),
                    dedupe_key: Some(dispatch.dedupe_key),
                    coalesce_key: None,
                    priority: 70,
                    payload_json: payload.clone(),
                    max_attempts: 5,
                    available_at_ms: now,
                    now_ms: now,
                })?;
                let peer_run_id = derive_wakeup_run_id(&WakeupBatch {
                    lease: LeaseToken {
                        tenant_id: tenant_id.clone(),
                        agent_id: dispatch.target_agent_id.clone(),
                        worker_id: String::new(),
                        generation: 0,
                        expires_at_ms: 0,
                    },
                    primary: ds_runtime::InboxEventRecord {
                        id: pushed.event_id,
                        tenant_id,
                        agent_id: dispatch.target_agent_id,
                        source: "agent".into(),
                        kind: "peer_request".into(),
                        dedupe_key: None,
                        coalesce_key: None,
                        priority: 70,
                        payload_json: payload,
                        status: "queued".into(),
                        attempts: 0,
                        max_attempts: 5,
                        available_at_ms: 0,
                        created_at_ms: 0,
                    },
                    coalesced_items: Vec::new(),
                    coalesced_count: 1,
                });
                replies
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(
                        peer_run_id,
                        PeerReplyTarget {
                            reply_to_agent_id: caller_id,
                            reply_to_suspension_id: info.suspension_id,
                            reply_to_call_id: info.call_id,
                        },
                    );
                wake.notify_one();
                Ok(())
            })
        }));

        let tenant_w = self.tenant_id.clone();
        let store_w = self.store.clone();
        let reply_w = self.peer_reply_targets.clone();
        let now_w = self.now_fn.clone();
        let wake_w = self.wake_notify.clone();
        opts.on_wakeup_complete = Some(Arc::new(move |batch, outcome| {
            let tenant_id = tenant_w.clone();
            let store = store_w.clone();
            let replies = reply_w.clone();
            let now_fn = now_w.clone();
            let wake = wake_w.clone();
            Box::pin(async move {
                let (run_id, output, is_error) = match outcome {
                    RunOutcome::Completed { run_id, output, .. } => (run_id, output, false),
                    RunOutcome::Failed { run_id, output, reason, .. }
                    | RunOutcome::Cancelled { run_id, output, reason, .. } => (
                        run_id,
                        if output.is_empty() { reason } else { output },
                        true,
                    ),
                    RunOutcome::Suspended { .. } => return Ok(()),
                };
                let mapped = replies
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&run_id);
                let p = &batch.primary.payload_json;
                let reply_to_agent = mapped
                    .as_ref()
                    .map(|m| m.reply_to_agent_id.clone())
                    .or_else(|| p.get("reply_to_agent_id").and_then(|v| v.as_str()).map(ToOwned::to_owned));
                let reply_to_susp = mapped
                    .as_ref()
                    .map(|m| m.reply_to_suspension_id.clone())
                    .or_else(|| p.get("reply_to_suspension_id").and_then(|v| v.as_str()).map(ToOwned::to_owned));
                let reply_to_call = mapped
                    .as_ref()
                    .map(|m| m.reply_to_call_id.clone())
                    .or_else(|| p.get("reply_to_call_id").and_then(|v| v.as_str()).map(ToOwned::to_owned));
                if let (Some(a), Some(s), Some(c)) = (reply_to_agent, reply_to_susp, reply_to_call) {
                    let now = now_fn();
                    store.push_inbox(PushInboxCmd {
                        tenant_id,
                        agent_id: a,
                        source: "agent".into(),
                        kind: "suspension_resolved".into(),
                        dedupe_key: Some(format!("child_res:{s}")),
                        coalesce_key: None,
                        priority: 90,
                        payload_json: json!({
                            "suspension_id": s,
                            "child_runs_result": {
                                "call_id": c,
                                "output": output,
                                "is_error": is_error,
                            }
                        }),
                        max_attempts: 5,
                        available_at_ms: now,
                        now_ms: now,
                    })?;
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
            format!("Send an asynchronous fire-and-forget message to a peer agent's Inbox.{peer_hint}"),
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
                    let target = args.get("agent_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let msg = args.get("message").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let now = now_fn();
                    let res = store
                        .push_inbox(PushInboxCmd {
                            tenant_id,
                            agent_id: target.clone(),
                            source: "agent".into(),
                            kind: "peer_message".into(),
                            dedupe_key: Some(format!("peer_msg:{caller}:{}:{}", ctx.run_id, ctx.call_id)),
                            coalesce_key: None,
                            priority: 60,
                            payload_json: json!({
                                "goal": msg,
                                "from_agent_id": caller,
                                "group_id": gid.unwrap_or_else(|| format!("team:{}", ctx.run_id)),
                                "parent_run_id": ctx.run_id,
                                "tainted": tainted,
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
        );

        let pending_ask = self.pending_peer_dispatches.clone();
        let caller_ask = caller_agent_id.to_string();
        let group_ask = group_id.map(ToOwned::to_owned);
        let ask_tool = fn_tool(
            "ask_peer",
            format!("Ask a persistent peer agent a question and suspend this run until the peer responds.{peer_hint}"),
            json!({
                "type": "object",
                "properties": { "agent_id": { "type": "string" }, "question": { "type": "string" } },
                "required": ["agent_id", "question"]
            }),
            TrustTier::HostTrusted,
            SideEffect::ReadOnly,
            move |args, ctx| {
                let pending = pending_ask.clone();
                let caller = caller_ask.clone();
                let gid = group_ask.clone();
                async move {
                    let target = args.get("agent_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let question = args.get("question").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let dispatch = PendingPeerDispatch {
                        target_agent_id: target.clone(),
                        dedupe_key: format!("peer_req:{caller}:{}:{}", ctx.run_id, ctx.call_id),
                        payload: json!({
                            "goal": question,
                            "from_agent_id": caller,
                            "group_id": gid.unwrap_or_else(|| format!("team:{}", ctx.run_id)),
                            "parent_run_id": ctx.run_id,
                            "spawn_depth": 1,
                            "reply_to_agent_id": caller,
                            "reply_to_call_id": ctx.call_id,
                            "tainted": tainted,
                        }),
                    };
                    pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .entry(ctx.run_id.clone())
                        .or_default()
                        .insert(ctx.call_id.clone(), dispatch);
                    Ok(child_runs_pending(vec![format!("peer:{target}:{}", ctx.call_id)], WaitMode::All))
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
        let worker_id = format!("runtime-{}", &Uuid::new_v4().to_string()[..8]);
        let on_error = self.on_error.clone();

        let handle = tokio::spawn(async move {
            let poll_failed = |err: RuntimeError| {
                report_background_error(on_error.as_ref(), &err.into(), BackgroundPhase::Poll, None, None);
            };
            while run_flag.load(Ordering::SeqCst) {
                let ts = now_fn();
                let due_timers = store.poll_due_timers(ts).unwrap_or_else(|e| {
                    poll_failed(e);
                    Vec::new()
                });
                let expired = store.poll_expired_suspensions(ts).unwrap_or_else(|e| {
                    poll_failed(e);
                    Vec::new()
                });
                if !due_timers.is_empty() || !expired.is_empty() {
                    wake_notify.notify_one();
                }

                let snapshot: BTreeMap<String, Arc<MountedAgent>> = {
                    mounted.lock().unwrap_or_else(|e| e.into_inner()).clone()
                };
                let agent_ids: Vec<String> = snapshot.keys().cloned().collect();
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
                    let Some(agent_handle) = snapshot.get(&batch.primary.agent_id).cloned() else {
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
                        let agent_id = batch.primary.agent_id.clone();
                        if let Err(err) = agent_handle.worker.execute_claimed_batch(&batch, None).await {
                            // The wakeup was nacked, so it will be retried.
                            report_background_error(on_error.as_ref(), &err, BackgroundPhase::Run, Some(&agent_id), None);
                        }
                        if let Err(err) = agent_handle.worker.drain_outbox(None).await {
                            report_background_error(on_error.as_ref(), &err, BackgroundPhase::Deliver, Some(&agent_id), None);
                        }
                        notify.notify_one();
                    });
                }

                for (agent_id, h) in &snapshot {
                    if let Err(err) = h.worker.drain_outbox(None).await {
                        report_background_error(on_error.as_ref(), &err, BackgroundPhase::Deliver, Some(agent_id), None);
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
        run_agent(
            spec,
            goal,
            RunAgentOptions {
                tenant_id: self.tenant_id.clone(),
                run_id: None,
                store: Some(self.store.clone()),
                blob_store: self.blob_store.clone(),
                now_fn: self.now_fn.clone(),
                ..Default::default()
            },
        )
        .await
    }
}
