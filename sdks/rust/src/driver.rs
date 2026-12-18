use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ds_kernel::{
    AuthorizedToolCall, BudgetUsage, CancelReason, EffectEnvelope, HostControlCommand,
    KernelEffect, KernelInput, KernelSnapshot, PreparedRequest, ResourceOpRequest,
    ResourceOpResult, RunConfig, RunKernel, RunPhase, StepOutput, SuspensionKind, SuspensionSpec,
    TerminationReason, ToolResultEnvelope,
};
use ds_runtime::model::{self, Attempt, Dispatch, Receipt, RecoveryMode};
use ds_runtime::{
    AgentStore, AuditEventInput, BeginToolEffectCmd, BeginToolEffectOutcome, BlobStore,
    CommitSuspensionCmd, FinishToolEffectCmd, LeaseToken, MemorySlot, SaveRunCheckpointCmd,
    ToolEffectStatus, UpsertMemoryCmd,
};
use serde_json::{Value, json};

use crate::attachments::{
    hydrate_request_attachments, offload_attachments, offload_config_attachments,
    parse_child_runs_pending, parse_tool_result,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunEvent, RunLineage};
use crate::provider::{DeltaSink, LlmProvider};
use crate::security::{RiskClassification, RiskClassifier, RiskClassifierInput};
use crate::subagents::{Execution, SubagentCoordinator};
use crate::tool::{
    SideEffect, ToolContext, ToolDef, ToolRegistry, format_tool_output_with_attachments,
    soft_recoverable_error, system_now_ms,
};

pub type NowFn = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Once a run is tainted (untrusted trigger, or an `mcp_external` tool result entered the
/// context), `Defer` suspends every `write_irreversible` or `sensitive` tool call for human
/// approval instead of executing it. `Off` leaves gating to governance and the risk classifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TaintGuard {
    #[default]
    Defer,
    Off,
}

/// Taint is monotonic (INV-11): a resumed run stays tainted even when the caller didn't pass
/// `trigger_trust`/`tainted` again. The suspension record kept the flag when the run parked.
fn restore_taint(
    ctx: &DriveRunContext,
    input: &KernelInput,
    live_tainted: &AtomicBool,
) -> Result<(), SdkError> {
    if live_tainted.load(Ordering::SeqCst) || ctx.trigger_trust == "untrusted_external" {
        return Ok(());
    }
    let (Some(store), KernelInput::SuspensionResolved { suspension_id, .. }) = (&ctx.store, input)
    else {
        return Ok(());
    };
    if store
        .load_suspension(&ctx.tenant_id, &suspension_id.0)?
        .is_some_and(|s| s.tainted)
    {
        live_tainted.store(true, Ordering::SeqCst);
    }
    Ok(())
}

fn taint_guard_defer(
    ctx: &DriveRunContext,
    def: &ToolDef,
    auth: &AuthorizedToolCall,
    tainted_at_batch_start: bool,
) -> Option<ToolResultEnvelope> {
    if ctx.taint_guard == TaintGuard::Off || !tainted_at_batch_start || def.taint_guard_exempt {
        return None;
    }
    let irreversible = def.side_effect == SideEffect::WriteIrreversible;
    if !irreversible && !def.sensitive {
        return None;
    }
    // The guard is a floor under every governance verdict, auto_or_defer included: a risk
    // classifier may tighten it but never loosen it. Only the kernel-marked dispatch of a call a
    // human approved passes; a later call reusing that id does not.
    if auth.human_approved {
        return None;
    }
    let (what, hint) = if irreversible {
        ("has an irreversible effect", "tainted_irreversible_write")
    } else {
        ("reads sensitive data", "tainted_sensitive_read")
    };
    Some(ToolResultEnvelope::DeferRequested {
        call_id: auth.call.id.clone(),
        reason: format!(
            "Tool '{}' {what} and this run has processed untrusted content; human approval required",
            def.schema.name
        ),
        risk_hint: Some(hint.into()),
    })
}

/// Polled before stepping completed effect inputs back into the kernel so hosts can inject
/// notices, directives, compaction triggers, or grace extensions mid-run.
pub type ControlPoller =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Vec<HostControlCommand>> + Send>> + Send + Sync>;

/// A memory write proposed by the model via `propose_memory`, surfaced to `MemoryProposalFn`.
#[derive(Debug, Clone)]
pub struct MemoryProposal {
    pub call_id: String,
    pub slot: String,
    pub name: String,
    pub summary: String,
    pub content: String,
    pub derived_from: Vec<String>,
    pub run_id: String,
    pub agent_id: String,
    pub tenant_id: String,
}

/// Host policy decision for a model-proposed memory write.
#[derive(Debug, Clone)]
pub struct MemoryProposalDecision {
    pub accepted: bool,
    /// An explicit true requests a local write even when an external receipt is supplied.
    pub persist: bool,
    pub record_id: Option<String>,
    pub message: Option<String>,
}

impl MemoryProposalDecision {
    /// Accepts the proposal and persists it to the configured `AgentStore`.
    pub fn accepted() -> Self {
        Self {
            accepted: true,
            persist: true,
            record_id: None,
            message: None,
        }
    }

    /// Defers the proposal (for example, to an offline review queue) without writing to `AgentStore`.
    pub fn deferred(message: impl Into<String>) -> Self {
        Self {
            accepted: false,
            persist: false,
            record_id: None,
            message: Some(message.into()),
        }
    }

    /// Rejects the proposal without writing to `AgentStore`.
    pub fn rejected(message: impl Into<String>) -> Self {
        Self {
            accepted: false,
            persist: false,
            record_id: None,
            message: Some(message.into()),
        }
    }
}

pub type PreparedRequestFn = Arc<dyn Fn(&PreparedRequest) + Send + Sync>;

/// Optional host policy callback evaluated when the model proposes a memory write.
pub type MemoryProposalFn = Arc<
    dyn Fn(
            MemoryProposal,
        )
            -> Pin<Box<dyn Future<Output = Result<MemoryProposalDecision, SdkError>> + Send>>
        + Send
        + Sync,
>;

pub fn default_now_fn() -> NowFn {
    Arc::new(system_now_ms)
}

/// Shared flag the Always-On worker sets once it can no longer renew its lease. The driver
/// checks it before every effect dispatch and tool execution, so a run that another worker may
/// now own stops instead of executing more tools.
#[derive(Clone, Default)]
pub struct LeaseGuard(Arc<LeaseGuardInner>);

#[derive(Default)]
struct LeaseGuardInner {
    reason: OnceLock<String>,
    notify: tokio::sync::Notify,
}

impl LeaseGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records why the lease was lost; later calls keep the first reason.
    pub fn mark_lost(&self, reason: impl Into<String>) {
        if self.0.reason.set(reason.into()).is_ok() {
            self.0.notify.notify_waiters();
        }
    }

    /// Wake a delegated driver even if the host approval future never resolves.
    pub(crate) async fn lost(guard: Option<&Self>) -> SdkError {
        let Some(guard) = guard else {
            return std::future::pending().await;
        };
        loop {
            let notified = guard.0.notify.notified();
            if let Err(err) = guard.check() {
                return err;
            }
            notified.await;
        }
    }

    pub fn is_lost(&self) -> bool {
        self.0.reason.get().is_some()
    }

    pub fn check(&self) -> Result<(), SdkError> {
        match self.0.reason.get() {
            Some(reason) => Err(SdkError::LeaseLost(reason.clone())),
            None => Ok(()),
        }
    }
}

#[derive(Default)]
struct CancelTokenInner {
    cancelled: AtomicBool,
    reason: Mutex<Option<CancelReason>>,
    notify: tokio::sync::Notify,
}

/// Cooperative run cancellation token mapped to `KernelInput::Cancel`.
#[derive(Clone, Default)]
pub struct CancelToken(Arc<CancelTokenInner>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancel_with(CancelReason::UserRequested);
    }

    pub fn cancel_with(&self, reason: CancelReason) {
        {
            let mut g = self.0.reason.lock().unwrap_or_else(|e| e.into_inner());
            if g.is_none() {
                *g = Some(reason);
            }
        }
        self.0.cancelled.store(true, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::SeqCst)
    }

    pub fn reason(&self) -> CancelReason {
        self.0
            .reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or(CancelReason::UserRequested)
    }

    pub async fn cancelled(&self) -> CancelReason {
        loop {
            let notified = self.0.notify.notified();
            if self.is_cancelled() {
                return self.reason();
            }
            notified.await;
        }
    }
}

pub enum DriveMode {
    Start(RunConfig),
    Resume {
        snapshot: KernelSnapshot,
        input: KernelInput,
    },
    /// Restore a checkpoint and re-issue the effects it was about to dispatch.
    Checkpoint(KernelSnapshot),
}

/// A leased run is one the runtime retries if it is interrupted. Before such a run dispatches an
/// irreversible tool, the kernel is checkpointed so the retry re-issues the same calls instead of
/// asking the model again: the tool-effect journal only recognises a call by its id, and a model
/// asked again names its calls anew.
fn needs_checkpoint(
    ctx: &DriveRunContext,
    effects: &[EffectEnvelope],
    scope: DriveScope<'_>,
) -> bool {
    if ctx.store.is_none() {
        return false;
    }
    let calls = effects
        .iter()
        .filter_map(|env| match &env.effect {
            KernelEffect::ExecuteTools { calls } => Some(calls),
            _ => None,
        })
        .flatten()
        .map(|c| {
            let name = c.call.name.as_str();
            let irreversible = ctx
                .tools
                .get(name)
                .is_some_and(|def| def.side_effect == SideEffect::WriteIrreversible);
            (name, irreversible)
        });
    ds_runtime::subagent::needs_checkpoint(
        scope.child_owner.is_some(),
        ctx.lease.is_some(),
        scope.coordinator.is_some_and(SubagentCoordinator::durable),
        calls,
    )
}

pub struct DriveRunContext {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub provider: Arc<dyn LlmProvider>,
    /// Keep this run's decision history in `store`; see [`crate::AgentSpec::archive`].
    pub archive: bool,
    /// Defaults to the provider policy.
    pub recovery: Option<crate::RecoveryPolicy>,
    pub tools: ToolRegistry,
    pub store: Option<Arc<dyn AgentStore>>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub default_tool_timeout: Option<Duration>,
    pub max_run_wall: Option<Duration>,
    pub on_event: Option<EventCallback>,
    pub poll_control: Option<ControlPoller>,
    pub on_memory_proposal: Option<MemoryProposalFn>,
    pub lineage: Option<RunLineage>,
    pub on_prepared_request: Option<PreparedRequestFn>,
    pub trigger_trust: String,
    pub tainted: bool,
    /// The run's live taint flag. When set, the driver uses this cell instead of a private one,
    /// so the caller can read the taint the run ended with, and a sub-agent coordinator sharing
    /// the cell taints its parent when a tainted child's output comes back (INV-11).
    pub taint_cell: Option<Arc<AtomicBool>>,
    /// Taint guard: see [`TaintGuard`].
    pub taint_guard: TaintGuard,
    pub lease: Option<LeaseToken>,
    pub acked_inbox_ids: Vec<String>,
    pub approval_channel: String,
    pub inline_limit_bytes: usize,
    pub now_fn: NowFn,
    /// When set and marked lost, the run stops with `SdkError::LeaseLost` before its next effect.
    pub lease_guard: Option<LeaseGuard>,
    pub cancel_token: Option<CancelToken>,
}

impl DriveRunContext {
    pub fn new(
        run_id: impl Into<String>,
        provider: Arc<dyn LlmProvider>,
        tools: ToolRegistry,
    ) -> Self {
        Self {
            tenant_id: "default".to_string(),
            agent_id: "default-agent".to_string(),
            run_id: run_id.into(),
            provider,
            archive: false,
            recovery: None,
            tools,
            store: None,
            blob_store: None,
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            default_tool_timeout: None,
            max_run_wall: None,
            on_event: None,
            poll_control: None,
            on_memory_proposal: None,
            lineage: None,
            on_prepared_request: None,
            trigger_trust: "trusted".to_string(),
            tainted: false,
            taint_cell: None,
            taint_guard: TaintGuard::default(),
            lease: None,
            acked_inbox_ids: Vec::new(),
            approval_channel: "approval_ui".to_string(),
            inline_limit_bytes: 8192,
            now_fn: default_now_fn(),
            lease_guard: None,
            cancel_token: None,
        }
    }
}

#[derive(Debug, Clone)]
pub enum RunOutcome {
    Completed {
        /// Retained user and assistant messages, ready to continue in another run.
        messages: Vec<ds_kernel::TurnMessage>,
        tainted: bool,
        run_id: String,
        output: String,
        usage: BudgetUsage,
    },
    Suspended {
        run_id: String,
        spec: SuspensionSpec,
        /// The snapshot needed to resume the run. When the run had no `store`, this is the
        /// only copy: keep it and pass it to `resume_agent`.
        snapshot: Box<KernelSnapshot>,
    },
    Failed {
        run_id: String,
        output: String,
        reason: String,
        usage: BudgetUsage,
    },
    Cancelled {
        run_id: String,
        output: String,
        reason: String,
        usage: BudgetUsage,
    },
}

fn emit_event(ctx: &DriveRunContext, event: RunEvent) {
    if let Some(ref cb) = ctx.on_event {
        let out = match (&ctx.lineage, &event) {
            (Some(lin), ev) if !matches!(ev, RunEvent::ChildEvent { .. }) => RunEvent::ChildEvent {
                lineage: lin.clone(),
                event: Box::new(event),
            },
            _ => event,
        };
        cb(out);
    }
}

pub(crate) async fn join_all_try<F, T, E>(futs: Vec<F>) -> Result<Vec<T>, E>
where
    F: Future<Output = Result<T, E>>,
{
    let mut pinned: Vec<Pin<Box<F>>> = futs.into_iter().map(Box::pin).collect();
    let mut out: Vec<Option<T>> = (0..pinned.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_done = true;
        for (idx, fut) in pinned.iter_mut().enumerate() {
            if out[idx].is_some() {
                continue;
            }
            match fut.as_mut().poll(cx) {
                std::task::Poll::Ready(Ok(val)) => out[idx] = Some(val),
                std::task::Poll::Ready(Err(err)) => return std::task::Poll::Ready(Err(err)),
                std::task::Poll::Pending => all_done = false,
            }
        }
        if all_done {
            let collected = std::mem::take(&mut out)
                .into_iter()
                .map(|v| v.unwrap())
                .collect();
            std::task::Poll::Ready(Ok(collected))
        } else {
            std::task::Poll::Pending
        }
    })
    .await
}

fn suspension_kind_str(kind: &SuspensionKind) -> &'static str {
    match kind {
        SuspensionKind::Approval { .. } => "approval",
        SuspensionKind::ExternalTool { .. } => "external_tool",
        SuspensionKind::ChildRuns { .. } => "child_runs",
    }
}

/// Forwards the host's taint latch to the kernel before it records another turn, so findings
/// carried from tainted turns stay apart from the model's own conclusions. The observations it
/// produces ride on the next step, after `run_started`.
struct KernelTaintSync {
    sent: bool,
    observations: Vec<ds_kernel::KernelObservation>,
}

impl KernelTaintSync {
    fn sync(
        &mut self,
        kernel: &mut RunKernel,
        live_tainted: &AtomicBool,
        now_ms: u64,
    ) -> Result<(), SdkError> {
        if self.sent || !live_tainted.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.sent = true;
        let out = kernel.step(
            KernelInput::HostControl(HostControlCommand::MarkTainted { source: None }),
            now_ms,
        )?;
        self.observations = out.observations;
        Ok(())
    }

    fn merge(&mut self, mut step: StepOutput) -> StepOutput {
        if !self.observations.is_empty() {
            let mut obs = std::mem::take(&mut self.observations);
            obs.append(&mut step.observations);
            step.observations = obs;
        }
        step
    }
}

pub async fn drive_run(ctx: &DriveRunContext, mode: DriveMode) -> Result<RunOutcome, SdkError> {
    let out = drive_run_with_cleanup(ctx, mode, &mut None, DriveScope::default()).await;
    crate::archive::finish(ctx, out)
}

/// Private Store authority. A child can write only under its own owner id,
/// and never receives its parent's lease release rights.
#[derive(Clone, Copy, Default)]
pub(crate) struct DriveScope<'a> {
    pub child_owner: Option<&'a str>,
    pub execution: Option<&'a Execution<'a>>,
    pub coordinator: Option<&'a SubagentCoordinator>,
}

impl DriveScope<'_> {
    fn snapshot(
        self,
        kernel: &RunKernel,
        preserve_queued: bool,
        previous: Option<&str>,
    ) -> KernelSnapshot {
        let mut snapshot = kernel.snapshot();
        if let Some(previous) = previous {
            snapshot
                .config
                .host_metadata
                .get_or_insert_with(|| json!({}))["model_cursor"] = previous.into();
        }
        if let Some(coordinator) = self.coordinator {
            let metadata = snapshot
                .config
                .host_metadata
                .get_or_insert_with(|| json!({}));
            metadata["delegation_cursor"] = json!(coordinator.notice_cursor());
            if preserve_queued {
                coordinator.save_queued(metadata);
            } else if let Some(metadata) = metadata.as_object_mut() {
                // An ordinary suspension drained its children. A pending
                // request from an earlier checkpoint must not resurrect one.
                metadata.remove("delegation_pending");
            }
        }
        snapshot
    }
}

pub(crate) type RunCleanup<'a> = Pin<Box<dyn Future<Output = Result<(), SdkError>> + Send + 'a>>;

type EffectFuture<'a> =
    Pin<Box<dyn Future<Output = Result<(KernelInput, Option<Attempt>), SdkError>> + Send + 'a>>;

/// A leased worker must finish its child settlements while it still owns the lease.
/// Other hosts use the public driver without a cleanup hook.
pub(crate) async fn drive_run_with_cleanup(
    ctx: &DriveRunContext,
    mut mode: DriveMode,
    cleanup: &mut Option<RunCleanup<'_>>,
    scope: DriveScope<'_>,
) -> Result<RunOutcome, SdkError> {
    let archive = crate::archive::Archive::for_context(ctx)?;
    let metadata = match &mut mode {
        DriveMode::Start(config) => &mut config.host_metadata,
        DriveMode::Checkpoint(snapshot) | DriveMode::Resume { snapshot, .. } => {
            &mut snapshot.config.host_metadata
        }
    };
    crate::archive::check_archive(metadata.as_ref(), archive.is_some())?;
    if ctx.trigger_trust == "untrusted_external" {
        metadata
            .get_or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| SdkError::Other("invalid host_metadata".into()))?
            .insert("trigger_trust".into(), json!(ctx.trigger_trust));
    }
    if archive.is_some() {
        metadata
            .get_or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| SdkError::Other("invalid host_metadata".into()))?
            .insert("decision_archive".into(), Value::Bool(true));
    }
    let live_tainted = ctx
        .taint_cell
        .clone()
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    if ctx.tainted || ctx.trigger_trust == "untrusted_external" {
        live_tainted.store(true, Ordering::SeqCst);
    }
    let wall_deadline = ctx
        .max_run_wall
        .map(|timeout| {
            tokio::time::Instant::now()
                .checked_add(timeout.max(Duration::from_millis(1)))
                .ok_or_else(|| {
                    SdkError::Other("max_run_wall exceeds the supported clock range".into())
                })
        })
        .transpose()?;

    let mut taint_sync = KernelTaintSync {
        sent: false,
        observations: Vec::new(),
    };
    let mut previous = match &mode {
        DriveMode::Resume { snapshot, .. } | DriveMode::Checkpoint(snapshot) => snapshot
            .config
            .host_metadata
            .as_ref()
            .and_then(|m| m["model_cursor"].as_str())
            .map(str::to_owned),
        DriveMode::Start(_) => None,
    };
    let mut replay: Option<Receipt> = None;
    let mut pending: Option<Attempt> = None;
    let recovery_mode =
        crate::RecoveryPolicy::resolve(ctx.recovery.as_ref(), ctx.provider.as_ref())?;
    let durable_model = ctx.store.is_some() && (ctx.lease.is_some() || scope.child_owner.is_some());
    let mut claim_approval = ctx.lease.is_some()
        && matches!(&mode, DriveMode::Resume {snapshot, ..}
        if snapshot.config.host_metadata.as_ref().is_some_and(|m| m.get("approval_claim").is_some()));
    let (mut kernel, mut step): (RunKernel, StepOutput) = match mode {
        DriveMode::Start(mut cfg) => {
            offload_config_attachments(&mut cfg, &ctx.tenant_id, ctx.blob_store.as_deref())?;
            RunKernel::start(cfg, (ctx.now_fn)())?
        }
        DriveMode::Resume { snapshot, input } => {
            let resolved = if let Some(log) = &archive
                && let Some(spec) = snapshot
                    .turn_settlement
                    .as_ref()
                    .and_then(|s| s.active_suspension.as_ref())
                && let KernelInput::SuspensionResolved {
                    suspension_id,
                    resolution,
                } = &input
            {
                Some((
                    log,
                    if matches!(spec.kind, SuspensionKind::Approval { .. }) {
                        "approval"
                    } else {
                        "tool_resolution"
                    },
                    json!({"suspension_id":suspension_id,"kind":spec.kind,"resolution":resolution}),
                ))
            } else {
                None
            };
            // The kernel snapshot records taint (INV-11), so a resume needs no store.
            if snapshot.context.tainted {
                live_tainted.store(true, Ordering::SeqCst);
            }
            let mut k = RunKernel::restore(snapshot)?;
            restore_taint(ctx, &input, &live_tainted)?;
            taint_sync.sync(&mut k, &live_tainted, (ctx.now_fn)())?;
            let s = taint_sync.merge(k.step(input, (ctx.now_fn)())?);
            // A rejected suspension resolution must never become replay evidence.
            if let Some((log, kind, data)) = resolved {
                ensure_lease_held(ctx)?;
                log.append(kind, data)?;
            }
            (k, s)
        }
        DriveMode::Checkpoint(mut snapshot) => {
            model::check_attempt(snapshot.config.host_metadata.as_ref())?;
            if let Some(metadata) = snapshot
                .config
                .host_metadata
                .as_mut()
                .and_then(Value::as_object_mut)
            {
                replay = metadata
                    .remove(model::RECEIPT)
                    .map(serde_json::from_value)
                    .transpose()?;
                pending = metadata
                    .remove(model::ATTEMPT)
                    .map(serde_json::from_value)
                    .transpose()?;
            }
            if snapshot.context.tainted {
                live_tainted.store(true, Ordering::SeqCst);
            }
            let mut k = RunKernel::restore(snapshot)?;
            taint_sync.sync(&mut k, &live_tainted, (ctx.now_fn)())?;
            let s = taint_sync.merge(k.outstanding_effects()?);
            (k, s)
        }
    };

    emit_event(
        ctx,
        RunEvent::RunStarted {
            tenant_id: ctx.tenant_id.clone(),
            agent_id: ctx.agent_id.clone(),
            run_id: ctx.run_id.clone(),
            ts_ms: (ctx.now_fn)(),
        },
    );

    loop {
        if let Some(coordinator) = scope.coordinator {
            coordinator.check_archive()?;
        }
        ensure_lease_held(ctx)?;
        emit_observations(ctx, &step.observations)?;

        if step.phase == RunPhase::Terminal {
            for env in step.effects {
                if let KernelEffect::Complete(term) = env.effect {
                    let delegated = ctx
                        .lineage
                        .as_ref()
                        .is_some_and(|l| l.parent_run_id.is_some());
                    let (status_str, reason_str) = match term.reason {
                        TerminationReason::Completed => ("completed", "completed".to_string()),
                        TerminationReason::Cancelled => ("cancelled", "cancelled".to_string()),
                        // Delegated results and notices are read by the parent model. Use the
                        // kernel's wire name, as the Node and Python drivers do.
                        other if delegated => (
                            "failed",
                            serde_json::to_value(other)?
                                .as_str()
                                .unwrap_or("fault")
                                .to_owned(),
                        ),
                        other => (
                            "failed",
                            term.fault.clone().unwrap_or_else(|| format!("{other:?}")),
                        ),
                    };
                    emit_event(
                        ctx,
                        RunEvent::RunFinished {
                            run_id: ctx.run_id.clone(),
                            status: status_str.to_string(),
                            reason: Some(reason_str.clone()),
                            ts_ms: (ctx.now_fn)(),
                        },
                    );
                    return Ok(match term.reason {
                        TerminationReason::Completed => RunOutcome::Completed {
                            messages: kernel.conversation_messages(),
                            tainted: live_tainted.load(Ordering::SeqCst),
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            usage: term.usage,
                        },
                        TerminationReason::Cancelled => RunOutcome::Cancelled {
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            reason: reason_str,
                            usage: term.usage,
                        },
                        _ => RunOutcome::Failed {
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            reason: reason_str,
                            usage: term.usage,
                        },
                    });
                }
            }
            return Err(SdkError::Other(
                "terminal phase missing Complete effect".into(),
            ));
        }

        // Check again at dispatch: a host hook or an awaited classifier can
        // revoke execution after the kernel issued the effect.
        match check_child_authority(ctx, &live_tainted, scope.child_owner, false) {
            Err(SdkError::ChildGroupCancelled) => {
                return Ok(cancelled_child(ctx, &kernel, "group_cancelled"));
            }
            result => {
                result?;
            }
        }

        if step.phase == RunPhase::Suspended {
            let susp = step
                .effects
                .into_iter()
                .find_map(|env| match env.effect {
                    KernelEffect::Suspend(s) => Some(s),
                    _ => None,
                })
                .ok_or_else(|| SdkError::Other("suspended phase missing Suspend effect".into()))?;

            // commit_suspension releases the worker's lease. Take the hook
            // before awaiting so a failure or timeout is never drained twice.
            let handoff = ctx.lease.is_some() && ds_runtime::child_wait::managed(&susp.kind);
            if let Some(cleanup) = cleanup.take() {
                // A child handoff preserves running rows and queued requests.
                // Normal suspension still uses the host's cancellation drain.
                if !handoff {
                    cleanup.await?;
                }
                ensure_lease_held(ctx)?;
            }
            let snapshot = scope.snapshot(&kernel, handoff, previous.as_deref());
            if let Some(ref store) = ctx.store {
                let now = (ctx.now_fn)();
                let cur_tainted = live_tainted.load(Ordering::SeqCst);
                let follow_up_inbox_events =
                    ds_runtime::host_plan::build_suspension_follow_up_inbox_events(
                        &ctx.tenant_id,
                        &susp.suspension_id.0,
                        &susp.kind,
                        cur_tainted,
                        now,
                    );
                let mut commit = CommitSuspensionCmd {
                    owner_id: scope.child_owner.map(str::to_owned),
                    tenant_id: ctx.tenant_id.clone(),
                    run_id: ctx.run_id.clone(),
                    agent_id: ctx.agent_id.clone(),
                    lease: ctx.lease.clone(),
                    suspension_id: susp.suspension_id.0.clone(),
                    kind: susp.kind.clone(),
                    expires_at_ms: susp.expires_at_ms,
                    snapshot: snapshot.clone(),
                    acked_inbox_ids: ctx.acked_inbox_ids.clone(),
                    approval_channel: Some(ctx.approval_channel.clone()),
                    follow_up_inbox_events,
                    tainted: cur_tainted,
                    now_ms: now,
                };
                if let Some(event) = ds_runtime::child_wait::dispatch(&commit) {
                    commit.follow_up_inbox_events.push(event);
                    // The next lease owns admission and settlement. Interrupt
                    // local child drivers without cancelling the durable rows.
                    if let Some(guard) = &ctx.lease_guard {
                        guard.mark_lost("child wait handoff");
                    }
                }
                store.commit_suspension(commit)?;
            }
            emit_event(
                ctx,
                RunEvent::Suspended {
                    run_id: ctx.run_id.clone(),
                    suspension_id: susp.suspension_id.0.clone(),
                    kind: suspension_kind_str(&susp.kind).to_string(),
                    ts_ms: (ctx.now_fn)(),
                },
            );
            // Always hand the snapshot back: without a store it is the only way to resume.
            return Ok(RunOutcome::Suspended {
                run_id: ctx.run_id.clone(),
                spec: susp,
                snapshot: Box::new(snapshot),
            });
        }

        if let Some(ref tok) = ctx.cancel_token {
            if tok.is_cancelled() {
                step = kernel.step(
                    KernelInput::Cancel {
                        reason: tok.reason(),
                    },
                    (ctx.now_fn)(),
                )?;
                continue;
            }
        }
        if let Some(dl) = wall_deadline {
            if tokio::time::Instant::now() >= dl {
                step = kernel.step(
                    KernelInput::Cancel {
                        reason: CancelReason::Timeout,
                    },
                    (ctx.now_fn)(),
                )?;
                continue;
            }
        }

        let provider_step = step
            .effects
            .iter()
            .any(|env| matches!(env.effect, KernelEffect::CallProvider(_)));
        if (replay.is_some() || pending.is_some()) && !provider_step {
            return Err(SdkError::Other("model_decision_mismatch".into()));
        }
        if !provider_step && (claim_approval || needs_checkpoint(ctx, &step.effects, scope)) {
            claim_approval = false;
            save_checkpoint(
                ctx,
                &kernel,
                scope,
                &live_tainted,
                previous.as_deref(),
                None,
            )?;
        }

        let mut captured = None;
        let mut futs: Vec<EffectFuture<'_>> = Vec::new();

        for env in step.effects {
            match env.effect {
                KernelEffect::ArchiveContext(batch) => {
                    if let Some(ref bs) = ctx.blob_store {
                        let bytes = serde_json::to_vec(&batch)?;
                        let _ = bs.put(&ctx.tenant_id, &bytes);
                    }
                }
                KernelEffect::CallProvider(req) => {
                    let prov = ctx.provider.clone();
                    let eid = env.effect_id;
                    let eid_str = eid.0.clone();
                    let turn_num = req.turn;
                    let binding = model::Scope {
                        tenant_id: ctx.tenant_id.clone(),
                        agent_id: ctx.agent_id.clone(),
                        run_id: ctx.run_id.clone(),
                        effect_id: eid_str.clone(),
                    };
                    let replayed = replay
                        .as_ref()
                        .map(|r| r.replay(&binding, &req, previous.as_deref()))
                        .transpose()?;
                    let mode = recovery_mode;
                    let attempt = if replayed.is_none()
                        && (durable_model || mode != RecoveryMode::Resend || pending.is_some())
                    {
                        let saved = pending.take();
                        let prepared = Attempt::prepare(
                            binding.clone(),
                            &req,
                            prov.model_id().to_owned(),
                            previous.clone(),
                            mode,
                            saved.as_ref(),
                        )?;
                        // Nothing has been sent yet, so a takeover can rebuild this request from
                        // the last checkpoint. Save here only to claim an approval; the send
                        // itself is saved before the provider call.
                        if durable_model && saved.is_none() && claim_approval {
                            claim_approval = false;
                            save_checkpoint(
                                ctx,
                                &kernel,
                                scope,
                                &live_tainted,
                                previous.as_deref(),
                                Some((model::ATTEMPT, serde_json::to_value(&prepared)?)),
                            )?;
                        }
                        Some(prepared)
                    } else {
                        None
                    };
                    if attempt.is_some() || archive.is_some() || replayed.is_some() {
                        captured = Some((binding, req.clone()));
                    }
                    let blob_store = ctx.blob_store.clone();
                    let on_event = ctx.on_event.clone();
                    let run_id = ctx.run_id.clone();
                    let now_fn = ctx.now_fn.clone();
                    let on_prepared = ctx.on_prepared_request.clone();
                    let lineage = ctx.lineage.clone();
                    let lt = &live_tainted;
                    let kernel_ref = &kernel;
                    futs.push(Box::pin(async move {
                        let mut sent = None;
                        let mut estimated_retry_tokens = 0;
                        let mut recovered = replayed;
                        if let Some(attempt) = attempt {
                            let (limit, used) =
                                if attempt.attempts > 0 && attempt.mode == RecoveryMode::Resend {
                                    let snapshot = kernel_ref.snapshot();
                                    (
                                        snapshot.config.budget.max_tokens,
                                        snapshot.budget_used.total_tokens,
                                    )
                                } else {
                                    (None, 0)
                                };
                            let mut dispatch = attempt.dispatch(limit, used, None)?;
                            if matches!(dispatch, Dispatch::Lookup) {
                                check_child_dispatch(ctx, lt, scope.child_owner, false)?;
                                ensure_lease_held(ctx)?;
                                let evidence = match &ctx.recovery {
                                    Some(crate::RecoveryPolicy::ReconcileWith(lookup)) => {
                                        lookup(attempt.clone()).await?
                                    }
                                    _ => prov.lookup(&attempt).await?,
                                };
                                ensure_lease_held(ctx)?;
                                dispatch = attempt.dispatch(limit, used, Some(evidence))?;
                            }
                            match dispatch {
                                Dispatch::Recovered { response } => {
                                    recovered = Some(response);
                                    sent = Some(attempt);
                                }
                                Dispatch::Send {
                                    attempt,
                                    estimated_retry_tokens: tokens,
                                } => {
                                    estimated_retry_tokens = tokens;
                                    sent = Some(attempt);
                                }
                                Dispatch::Lookup => {
                                    return Err(SdkError::Other("model_request_pending".into()));
                                }
                            }
                        }
                        if let Some(turn) = recovered {
                            check_child_dispatch(ctx, lt, scope.child_owner, false)?;
                            if let Some(ref hook) = on_prepared {
                                hook(&req);
                            }
                            return Ok((
                                KernelInput::ProviderTurn {
                                    effect_id: eid,
                                    turn,
                                },
                                sent,
                            ));
                        }
                        let req = hydrate_request_attachments(req, blob_store.as_deref())?;
                        if let Some(ref hook) = on_prepared {
                            hook(&req);
                        }
                        check_child_dispatch(ctx, lt, scope.child_owner, false)?;
                        let sink = on_event.map(|cb| {
                            let run_id_cb = run_id.clone();
                            let now_fn_cb = now_fn.clone();
                            let eid_cb = eid_str.clone();
                            let cb_ref = cb.clone();
                            let lin_cb = lineage.clone();
                            let sink: DeltaSink = Arc::new(move |delta| {
                                let ev = RunEvent::ProviderDelta {
                                    run_id: run_id_cb.clone(),
                                    turn: turn_num,
                                    effect_id: Some(eid_cb.clone()),
                                    delta,
                                    ts_ms: now_fn_cb(),
                                };
                                cb_ref(match lin_cb {
                                    Some(ref lin) => RunEvent::ChildEvent {
                                        lineage: lin.clone(),
                                        event: Box::new(ev),
                                    },
                                    None => ev,
                                })
                            });
                            sink
                        });
                        ensure_lease_held(ctx)?;
                        if durable_model && let Some(attempt) = &sent {
                            save_checkpoint(
                                ctx,
                                kernel_ref,
                                scope,
                                lt,
                                attempt.previous_digest.as_deref(),
                                Some((model::ATTEMPT, serde_json::to_value(attempt)?)),
                            )?;
                        }
                        emit_event(
                            ctx,
                            RunEvent::ProviderCalled {
                                run_id: ctx.run_id.clone(),
                                turn: turn_num,
                                effect_id: Some(eid_str),
                                attempts: sent.as_ref().map(|attempt| attempt.attempts),
                                estimated_retry_tokens: (estimated_retry_tokens > 0)
                                    .then_some(estimated_retry_tokens),
                                ts_ms: (ctx.now_fn)(),
                            },
                        );
                        ensure_lease_held(ctx)?;
                        check_child_dispatch(ctx, lt, scope.child_owner, false)?;
                        let turn = match &sent {
                            Some(attempt) if attempt.mode != RecoveryMode::Resend => {
                                prov.complete_keyed(req, attempt, sink).await?
                            }
                            _ => match sink {
                                Some(sink) => prov.complete_streaming(req, sink).await?,
                                None => prov.complete(req).await?,
                            },
                        };
                        Ok((
                            KernelInput::ProviderTurn {
                                effect_id: eid,
                                turn,
                            },
                            sent,
                        ))
                    }));
                }
                KernelEffect::ExecuteTools { calls } => {
                    if let Some(coordinator) = scope.coordinator {
                        coordinator.prepare_batch(calls.iter().map(|auth| &auth.call))?;
                    }
                    let eid = env.effect_id;
                    let all_read_only = calls.len() > 1
                        && calls.iter().all(|c| {
                            ctx.tools
                                .get(&c.call.name)
                                .is_some_and(|d| d.side_effect == SideEffect::ReadOnly)
                        });
                    let lt = &live_tainted;
                    // Taint is judged per batch: a run tainted at batch start taints every call,
                    // and an untrusted call taints the calls batched with it, whose results would
                    // share a context with its output.
                    let tainted_at_start =
                        lt.load(Ordering::SeqCst) || ctx.trigger_trust == "untrusted_external";
                    let untrusted: Vec<bool> = calls
                        .iter()
                        .map(|c| {
                            ctx.tools.get(&c.call.name).is_some_and(|d| {
                                d.trust_tier == crate::tool::TrustTier::McpExternal
                            })
                        })
                        .collect();
                    let untrusted_count = untrusted.iter().filter(|u| **u).count();
                    let tainted_for = move |i: usize| {
                        tainted_at_start || untrusted_count - usize::from(untrusted[i]) > 0
                    };
                    futs.push(Box::pin(async move {
                        // Finish ordinary work while holding execution. Only a
                        // nested coordinator waiting on descendants can yield.
                        // Other effects in this step are awaited serially below.
                        let mut results = Vec::with_capacity(calls.len());
                        let (waiting, ordinary): (Vec<_>, Vec<_>) =
                            calls.into_iter().enumerate().partition(|(_, c)| {
                                scope.execution.is_some()
                                    && scope.coordinator.is_some()
                                    && ds_runtime::subagent::waits_for_child(
                                        &c.call.name,
                                        &c.call.arguments,
                                    )
                            });
                        let reorder = !waiting.is_empty() && !ordinary.is_empty();
                        for (batch, yielded) in [(ordinary, false), (waiting, true)] {
                            if batch.is_empty() {
                                continue;
                            }
                            let execution = scope.execution.filter(|_| yielded);
                            if let Some(execution) = execution {
                                execution.yield_to_children(lt)?;
                            }
                            let tainted_for = &tainted_for;
                            let work = batch.into_iter().map(|(i, call)| async move {
                                execute_authorized_call(
                                    call,
                                    ctx,
                                    lt,
                                    tainted_for(i),
                                    scope.child_owner,
                                    yielded,
                                )
                                .await
                                .map(|result| (i, result))
                            });
                            if all_read_only {
                                results.extend(join_all_try(work.collect()).await?);
                            } else {
                                for call in work {
                                    results.push(call.await?);
                                }
                            }
                            if let Some(execution) = execution {
                                execution.acquire(None, lt).await?;
                            }
                        }
                        if reorder {
                            results.sort_unstable_by_key(|(index, _)| *index);
                        }
                        let results = results.into_iter().map(|(_, result)| result).collect();
                        Ok((
                            KernelInput::ToolResults {
                                effect_id: eid,
                                results,
                            },
                            None,
                        ))
                    }));
                }
                KernelEffect::ResourceOp(op) => {
                    let eid = env.effect_id;
                    let op_name = resource_op_name(&op).to_string();
                    let call_id = op.call_id().to_string();
                    let lt = &live_tainted;
                    let on_event = ctx.on_event.clone();
                    let run_id = ctx.run_id.clone();
                    let now_fn = ctx.now_fn.clone();
                    let lin_r = ctx.lineage.clone();
                    futs.push(Box::pin(async move {
                        if let Some(ref cb) = on_event {
                            let ev = RunEvent::ResourceOpStart {
                                run_id: run_id.clone(),
                                call_id: call_id.clone(),
                                op: op_name.clone(),
                                ts_ms: now_fn(),
                            };
                            cb(match lin_r {
                                Some(ref lin) => RunEvent::ChildEvent {
                                    lineage: lin.clone(),
                                    event: Box::new(ev),
                                },
                                None => ev,
                            });
                        }
                        let started = Instant::now();
                        check_child_dispatch(ctx, lt, scope.child_owner, false)?;
                        let result = execute_resource_op(op, ctx, lt, scope.child_owner).await;
                        let is_error = matches!(
                            result,
                            ResourceOpResult::Error { .. }
                                | ResourceOpResult::MemoryProposed {
                                    accepted: false,
                                    ..
                                }
                        );
                        if let Some(ref cb) = on_event {
                            let ev = RunEvent::ResourceOpEnd {
                                run_id,
                                call_id,
                                op: op_name,
                                is_error,
                                duration_ms: started.elapsed().as_millis() as u64,
                                ts_ms: now_fn(),
                            };
                            cb(match lin_r {
                                Some(lin) => RunEvent::ChildEvent {
                                    lineage: lin,
                                    event: Box::new(ev),
                                },
                                None => ev,
                            });
                        }
                        Ok((
                            KernelInput::ResourceResult {
                                effect_id: eid,
                                result,
                            },
                            None,
                        ))
                    }));
                }
                KernelEffect::Suspend(_) | KernelEffect::Complete(_) => {}
            }
        }

        let run_effects = async {
            let mut next_inputs = Vec::with_capacity(futs.len());
            let mut sent = None;
            for f in futs {
                let (input, attempt) = f.await?;
                next_inputs.push(input);
                sent = sent.or(attempt);
            }
            Ok::<_, SdkError>((next_inputs, sent))
        };

        let cancel_fut = async {
            match ctx.cancel_token {
                Some(ref tok) => tok.cancelled().await,
                None => std::future::pending::<CancelReason>().await,
            }
        };

        let wall_fut = async {
            match wall_deadline {
                Some(dl) => tokio::time::sleep_until(dl).await,
                None => std::future::pending::<()>().await,
            }
        };

        let (mut next_inputs, sent) = tokio::select! {
            err = LeaseGuard::lost(ctx.lease_guard.as_ref()), if delegated_lineage(ctx).is_some() => return Err(err),
            res = run_effects => match res {
                Err(SdkError::ChildGroupCancelled) => return Ok(cancelled_child(ctx, &kernel, "group_cancelled")),
                Err(SdkError::ChildCancelled) => return Ok(cancelled_child(ctx, &kernel, "cancelled")),
                result => result?,
            },
            reason = cancel_fut => {
                ensure_lease_held(ctx)?;
                step = kernel.step(KernelInput::Cancel { reason }, (ctx.now_fn)())?;
                continue;
            }
            _ = wall_fut => {
                ensure_lease_held(ctx)?;
                step = kernel.step(KernelInput::Cancel { reason: CancelReason::Timeout }, (ctx.now_fn)())?;
                continue;
            }
        };
        if let Some(coordinator) = scope.coordinator {
            coordinator.check_archive()?;
        }
        ensure_lease_held(ctx)?;

        if let [KernelInput::ProviderTurn { effect_id, turn }] = next_inputs.as_mut_slice() {
            let was_replayed = replay.is_some();
            if let Some((binding, request)) = captured {
                let receipt = match replay.take() {
                    Some(saved) => saved,
                    None => Receipt::record_attempt(
                        binding,
                        &request,
                        turn.clone(),
                        ctx.provider.model_id().to_owned(),
                        (ctx.now_fn)(),
                        previous.clone(),
                        sent.as_ref(),
                    )?,
                };
                if durable_model && !was_replayed {
                    save_checkpoint(
                        ctx,
                        &kernel,
                        scope,
                        &live_tainted,
                        previous.as_deref(),
                        Some((model::RECEIPT, serde_json::to_value(&receipt)?)),
                    )?;
                }
                ensure_lease_held(ctx)?;
                *turn = receipt.response.clone();
                let digest = receipt.digest.clone();
                previous = Some(digest.clone());
                if let Some(log) = &archive {
                    let decision = model::Decision { request, receipt };
                    log.append("model", serde_json::to_value(&decision)?)?;
                    ensure_lease_held(ctx)?;
                }
                if was_replayed {
                    emit_event(
                        ctx,
                        RunEvent::ProviderReplayed {
                            run_id: ctx.run_id.clone(),
                            effect_id: effect_id.0.clone(),
                            turn: kernel.turn(),
                            digest,
                            ts_ms: (ctx.now_fn)(),
                        },
                    );
                }
            }
            if !was_replayed {
                let usage = turn.usage.as_ref();
                emit_event(
                    ctx,
                    RunEvent::ProviderResult {
                        run_id: ctx.run_id.clone(),
                        turn: kernel.turn(),
                        effect_id: Some(effect_id.0.clone()),
                        tool_call_count: turn.tool_calls.len(),
                        input_tokens: usage.map(|u| u.input_tokens),
                        output_tokens: usage.map(|u| u.output_tokens),
                        cache_read_tokens: usage.map(|u| u.cache_read_tokens),
                        cache_write_tokens: usage.map(|u| u.cache_write_tokens),
                        ts_ms: (ctx.now_fn)(),
                    },
                );
            }
        }

        if let Some(log) = &archive {
            for input in &next_inputs {
                let kind = match input {
                    KernelInput::ToolResults { .. } => "tool_results",
                    KernelInput::ResourceResult { .. } => "resource_result",
                    _ => continue,
                };
                log.append(kind, serde_json::to_value(input)?)?;
                ensure_lease_held(ctx)?;
            }
        }
        if let Some(ref poller) = ctx.poll_control {
            for cmd in (poller)().await {
                let ctrl_step = kernel.step(KernelInput::HostControl(cmd), (ctx.now_fn)())?;
                emit_observations(ctx, &ctrl_step.observations)?;
            }
        }

        let mut iter = next_inputs.into_iter();
        let first = iter
            .next()
            .ok_or_else(|| SdkError::Other("active step produced no blocking effects".into()))?;
        taint_sync.sync(&mut kernel, &live_tainted, (ctx.now_fn)())?;
        step = taint_sync.merge(kernel.step(first, (ctx.now_fn)())?);
        for inp in iter {
            step = taint_sync.merge(kernel.step(inp, (ctx.now_fn)())?);
        }
    }
}

fn save_checkpoint(
    ctx: &DriveRunContext,
    kernel: &RunKernel,
    scope: DriveScope<'_>,
    live_tainted: &AtomicBool,
    previous: Option<&str>,
    marker: Option<(&str, Value)>,
) -> Result<(), SdkError> {
    if let Some(ref store) = ctx.store {
        let mut snapshot = scope.snapshot(kernel, true, previous);
        if let Some((name, value)) = marker {
            let metadata = snapshot
                .config
                .host_metadata
                .get_or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| SdkError::Other("invalid host_metadata".into()))?;
            metadata.insert(name.into(), value);
        }
        store.save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: scope.child_owner.map(str::to_owned),
            tenant_id: ctx.tenant_id.clone(),
            run_id: ctx.run_id.clone(),
            agent_id: ctx.agent_id.clone(),
            tainted: live_tainted.load(Ordering::SeqCst),
            snapshot,
            lease: ctx.lease.clone(),
            now_ms: (ctx.now_fn)(),
        })?;
    }
    Ok(())
}

fn cancelled_child(ctx: &DriveRunContext, kernel: &RunKernel, reason: &str) -> RunOutcome {
    RunOutcome::Cancelled {
        run_id: ctx.run_id.clone(),
        output: String::new(),
        reason: reason.into(),
        usage: kernel.snapshot().budget_used,
    }
}

/// A leased peer worker can have a parent id but owns an independent inbox
/// lease. Only delegated runs share a parent's lease loss signal.
fn delegated_lineage(ctx: &DriveRunContext) -> Option<&RunLineage> {
    ctx.lineage
        .as_ref()
        .filter(|l| ctx.lease.is_none() && l.parent_run_id.is_some())
}

/// Flow steps own a group admission without borrowing a child owner token
/// or a peer worker's inbox lease. Cancellation closes the whole group.
pub(crate) fn active_flow_taint(
    store: &dyn AgentStore,
    tenant_id: &str,
    group_id: &str,
) -> Result<bool, SdkError> {
    let group = store
        .get_run_group(tenant_id, group_id)?
        .filter(|group| group.status == "active")
        .ok_or(SdkError::ChildGroupCancelled)?;
    Ok(group.tainted)
}

fn check_child_authority(
    ctx: &DriveRunContext,
    taint: &AtomicBool,
    owner_id: Option<&str>,
    yielded: bool,
) -> Result<bool, SdkError> {
    if let Some(lineage) = ctx
        .lineage
        .as_ref()
        .filter(|l| ctx.lease.is_none() && l.parent_run_id.is_none() && l.depth == 1)
        && let Some(store) = &ctx.store
    {
        let observed = active_flow_taint(store.as_ref(), &ctx.tenant_id, &lineage.group_id)?;
        if observed {
            taint.store(true, Ordering::SeqCst);
        }
        return Ok(observed);
    }
    let Some(lineage) = delegated_lineage(ctx) else {
        return Ok(false);
    };
    ensure_lease_held(ctx)?;
    let Some(store) = &ctx.store else {
        return Ok(false);
    };
    let observed = store
        .child_run_authority(ds_runtime::ChildRunAuthorityCmd {
            execution: None,
            owner_id: owner_id.map(str::to_owned),
            tenant_id: ctx.tenant_id.clone(),
            group_id: lineage.group_id.clone(),
            run_id: ctx.run_id.clone(),
            now_ms: (ctx.now_fn)(),
            claim: None,
            resume: None,
        })
        .map_err(SdkError::ChildAuthority)?;
    if observed.tainted {
        taint.store(true, Ordering::SeqCst);
    }
    match observed.status.as_str() {
        "running" if !yielded => Ok(observed.tainted),
        "waiting" if yielded => Ok(observed.tainted),
        "cancelled" => Err(SdkError::ChildGroupCancelled),
        _ => Err(SdkError::StaleChildApproval),
    }
}

fn check_child_dispatch(
    ctx: &DriveRunContext,
    taint: &AtomicBool,
    owner_id: Option<&str>,
    yielded: bool,
) -> Result<bool, SdkError> {
    let tainted = check_child_authority(ctx, taint, owner_id, yielded)?;
    if delegated_lineage(ctx).is_some()
        && ctx
            .cancel_token
            .as_ref()
            .is_some_and(CancelToken::is_cancelled)
    {
        return Err(SdkError::ChildCancelled);
    }
    Ok(tainted)
}

fn ensure_lease_held(ctx: &DriveRunContext) -> Result<(), SdkError> {
    match ctx.lease_guard {
        Some(ref guard) => guard.check(),
        None => Ok(()),
    }
}

fn side_effect_str(se: SideEffect) -> &'static str {
    match se {
        SideEffect::ReadOnly => "read_only",
        SideEffect::WriteReversible => "write_reversible",
        SideEffect::WriteIrreversible => "write_irreversible",
    }
}

fn envelope_is_error(env: &ToolResultEnvelope) -> bool {
    match env {
        ToolResultEnvelope::Inline { is_error, .. } => *is_error,
        ToolResultEnvelope::External { is_error, .. } => *is_error,
        _ => false,
    }
}

/// `Err` only when the run must stop (lost lease); a failing tool is a result, not an error.
async fn execute_authorized_call(
    auth: AuthorizedToolCall,
    ctx: &DriveRunContext,
    live_tainted: &Arc<AtomicBool>,
    tainted_at_batch_start: bool,
    owner_id: Option<&str>,
    yielded: bool,
) -> Result<ToolResultEnvelope, SdkError> {
    let Some(def) = ctx.tools.get(&auth.call.name).cloned() else {
        return Ok(soft_recoverable_error(
            &auth.call.id,
            format!(
                "Tool '{}' is not registered in ToolRegistry",
                auth.call.name
            ),
        ));
    };
    if let Some(deferred) = taint_guard_defer(ctx, &def, &auth, tainted_at_batch_start) {
        return Ok(deferred);
    }
    let call = &auth.call;

    if auth.requires_risk_check {
        let Some(ref clf) = ctx.risk_classifier else {
            return Ok(ToolResultEnvelope::DeferRequested {
                call_id: call.id.clone(),
                reason: "auto_or_defer policy requires risk_classifier (fail-closed)".into(),
                risk_hint: Some("missing_classifier".into()),
            });
        };
        let input = RiskClassifierInput {
            run_id: ctx.run_id.clone(),
            trigger_trust: ctx.trigger_trust.clone(),
            tainted: live_tainted.load(Ordering::SeqCst),
            tool_name: call.name.clone(),
            arguments: call.arguments.clone(),
            trust_tier: def.trust_tier,
            side_effect: def.side_effect,
            sensitive: def.sensitive,
        };
        let deferred = |reason: String, hint: Option<String>| ToolResultEnvelope::DeferRequested {
            call_id: call.id.clone(),
            reason,
            risk_hint: hint,
        };
        match tokio::time::timeout(ctx.risk_classifier_timeout, clf.classify(input)).await {
            Err(_) => {
                return Ok(deferred(
                    "risk classifier timeout (fail-closed)".into(),
                    Some("classifier_timeout".into()),
                ));
            }
            Ok(Err(err)) => {
                return Ok(deferred(
                    format!("risk classifier error (fail-closed): {err}"),
                    Some("classifier_error".into()),
                ));
            }
            Ok(Ok(RiskClassification::Defer { reason, risk_hint })) => {
                return Ok(deferred(reason, risk_hint));
            }
            Ok(Ok(RiskClassification::Allow)) => {}
        }
    }

    ensure_lease_held(ctx)?;

    let started = Instant::now();
    emit_event(
        ctx,
        RunEvent::ToolStart {
            run_id: ctx.run_id.clone(),
            call_id: call.id.clone(),
            tool_name: call.name.clone(),
            side_effect: def.side_effect,
            ts_ms: (ctx.now_fn)(),
        },
    );

    if check_child_dispatch(ctx, live_tainted, owner_id, yielded)?
        && let Some(deferred) = taint_guard_defer(ctx, &def, &auth, true)
    {
        return Ok(deferred);
    }
    let use_journal = ctx.store.is_some() && def.side_effect == SideEffect::WriteIrreversible;
    if def.business_key.is_some() && def.side_effect != SideEffect::WriteIrreversible {
        return Err(SdkError::Other(
            "business_key_requires_write_irreversible".into(),
        ));
    }
    if def.business_key.is_some() && !use_journal {
        return Err(SdkError::Other("business_effect_store_required".into()));
    }
    let business = def
        .business_key
        .as_ref()
        .map(|key| ds_runtime::business::key(&ctx.tenant_id, &key(&call.arguments)))
        .transpose()?;
    if use_journal {
        if let Some(ref store) = ctx.store {
            let intent = BeginToolEffectCmd {
                owner_id: owner_id.map(str::to_owned),
                tenant_id: ctx.tenant_id.clone(),
                run_id: ctx.run_id.clone(),
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                args_sha256: ds_runtime::subagent::tool_digest(&call.arguments),
                side_effect: side_effect_str(def.side_effect).into(),
                lease: ctx.lease.clone(),
                now_ms: (ctx.now_fn)(),
            };
            let outcome = if let Some(hash) = &business {
                store.begin_business_effect(intent, hash.clone())?
            } else {
                let legacy = owner_id
                    .is_none()
                    .then(|| ds_runtime::subagent::legacy_tool_digest(&call.arguments))
                    .filter(|old| old != &intent.args_sha256);
                store.begin_tool_effect_with_legacy(intent, legacy)?
            };
            match outcome {
                BeginToolEffectOutcome::Proceed => {
                    // Recording the intent can block. Permission may have been
                    // revoked before we get to invoke the irreversible tool.
                    if check_child_dispatch(ctx, live_tainted, owner_id, false)?
                        && let Some(deferred) = taint_guard_defer(ctx, &def, &auth, true)
                    {
                        return Ok(deferred);
                    }
                }
                BeginToolEffectOutcome::AlreadyCommitted {
                    result_envelope_json,
                } => {
                    if def.trust_tier == crate::tool::TrustTier::McpExternal {
                        live_tainted.store(true, Ordering::SeqCst);
                    }
                    let replayed: ToolResultEnvelope =
                        serde_json::from_value(result_envelope_json)?;
                    emit_event(
                        ctx,
                        RunEvent::ToolEnd {
                            run_id: ctx.run_id.clone(),
                            call_id: call.id.clone(),
                            tool_name: call.name.clone(),
                            is_error: envelope_is_error(&replayed),
                            duration_ms: started.elapsed().as_millis() as u64,
                            effect_outcome: Some("already_committed".into()),
                            ts_ms: (ctx.now_fn)(),
                        },
                    );
                    return Ok(replayed);
                }
                BeginToolEffectOutcome::InFlightUnknown {
                    tool_name,
                    started_at_ms,
                } => {
                    emit_event(
                        ctx,
                        RunEvent::ToolEnd {
                            run_id: ctx.run_id.clone(),
                            call_id: call.id.clone(),
                            tool_name: call.name.clone(),
                            is_error: true,
                            duration_ms: started.elapsed().as_millis() as u64,
                            effect_outcome: Some("in_flight_unknown".into()),
                            ts_ms: (ctx.now_fn)(),
                        },
                    );
                    return Ok(soft_recoverable_error(
                        &call.id,
                        format!(
                            "[EFFECT_OUTCOME_UNKNOWN] Tool '{tool_name}' (call_id={}, started_at_ms={started_at_ms}) was already started before interruption/timeout. Do not retry irreversible side effects without verifying state first.",
                            call.id
                        ),
                    ));
                }
            }
        }
    }

    // A root worker may lose its lease while the store records the intent.
    ensure_lease_held(ctx)?;
    let call = auth.call;
    let exec_ctx = ToolContext {
        run_id: ctx.run_id.clone(),
        call_id: call.id.clone(),
        idempotency_key: business.or_else(|| {
            (def.side_effect == SideEffect::WriteIrreversible).then(|| {
                ds_runtime::reconciliation::effect_key(&ctx.tenant_id, &ctx.run_id, &call.id)
            })
        }),
        tainted: live_tainted.load(Ordering::SeqCst),
        taint: Some(live_tainted.clone()),
    };
    let timeout = def.timeout.or(ctx.default_tool_timeout);
    let exec_fut = (def.exec)(call.arguments, exec_ctx);
    let timed_res = match timeout {
        Some(limit) => {
            let limit = limit.max(Duration::from_millis(1));
            tokio::time::timeout(limit, exec_fut)
                .await
                .map_err(|_| limit.as_millis())
        }
        None => Ok(exec_fut.await),
    };

    ensure_lease_held(ctx)?;
    if def.trust_tier == crate::tool::TrustTier::McpExternal {
        live_tainted.store(true, Ordering::SeqCst);
    }

    match timed_res {
        Err(ms) => {
            emit_event(
                ctx,
                RunEvent::ToolEnd {
                    run_id: ctx.run_id.clone(),
                    call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    is_error: true,
                    duration_ms: started.elapsed().as_millis() as u64,
                    effect_outcome: if use_journal {
                        Some("in_flight_unknown".into())
                    } else {
                        None
                    },
                    ts_ms: (ctx.now_fn)(),
                },
            );
            Ok(soft_recoverable_error(
                &call.id,
                if use_journal {
                    format!(
                        "[EFFECT_OUTCOME_UNKNOWN] Tool '{}' timed out after {ms}ms; irreversible outcome is unknown.",
                        call.name
                    )
                } else {
                    format!("Tool '{}' timed out after {ms}ms", call.name)
                },
            ))
        }
        Ok(Ok(content)) => {
            if let Some((child_run_ids, wait_mode, metadata)) = parse_child_runs_pending(&content) {
                emit_event(
                    ctx,
                    RunEvent::ToolEnd {
                        run_id: ctx.run_id.clone(),
                        call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        is_error: false,
                        duration_ms: started.elapsed().as_millis() as u64,
                        effect_outcome: None,
                        ts_ms: (ctx.now_fn)(),
                    },
                );
                return Ok(ToolResultEnvelope::ChildRunsPending {
                    call_id: call.id,
                    child_run_ids,
                    wait_mode,
                    metadata,
                });
            }
            let (content, attachments) = match parse_tool_result(&content) {
                Some((content, attachments)) => (
                    content,
                    offload_attachments(attachments, &ctx.tenant_id, ctx.blob_store.as_deref())?,
                ),
                None => (content, Vec::new()),
            };
            let env = format_tool_output_with_attachments(
                &call.id,
                content,
                attachments,
                &ctx.tenant_id,
                ctx.blob_store.as_deref(),
                ctx.inline_limit_bytes,
            );
            if use_journal {
                if let Some(ref store) = ctx.store {
                    store.finish_tool_effect(FinishToolEffectCmd {
                        owner_id: owner_id.map(str::to_owned),
                        tenant_id: ctx.tenant_id.clone(),
                        run_id: ctx.run_id.clone(),
                        call_id: call.id.clone(),
                        status: ToolEffectStatus::Committed,
                        result_envelope_json: Some(serde_json::to_value(&env)?),
                        lease: ctx.lease.clone(),
                        now_ms: (ctx.now_fn)(),
                    })?;
                }
            }
            emit_event(
                ctx,
                RunEvent::ToolEnd {
                    run_id: ctx.run_id.clone(),
                    call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    is_error: envelope_is_error(&env),
                    duration_ms: started.elapsed().as_millis() as u64,
                    effect_outcome: if use_journal {
                        Some("proceed".into())
                    } else {
                        None
                    },
                    ts_ms: (ctx.now_fn)(),
                },
            );
            Ok(env)
        }
        Ok(Err(err)) => {
            let unknown = if def.side_effect == SideEffect::WriteIrreversible {
                ds_runtime::reconciliation::uncertain_error(&call.id, &call.name, &err, None)
            } else {
                None
            };
            let ambiguous = unknown.is_some();
            let failed = unknown.unwrap_or_else(|| soft_recoverable_error(&call.id, err));
            if use_journal && !ambiguous {
                if let Some(ref store) = ctx.store {
                    // Recorded with the error, so a retry of this call replays the failure
                    // instead of running the irreversible tool a second time.
                    store.finish_tool_effect(FinishToolEffectCmd {
                        owner_id: owner_id.map(str::to_owned),
                        tenant_id: ctx.tenant_id.clone(),
                        run_id: ctx.run_id.clone(),
                        call_id: call.id.clone(),
                        status: ToolEffectStatus::Failed,
                        result_envelope_json: Some(serde_json::to_value(&failed)?),
                        lease: ctx.lease.clone(),
                        now_ms: (ctx.now_fn)(),
                    })?;
                }
            }
            emit_event(
                ctx,
                RunEvent::ToolEnd {
                    run_id: ctx.run_id.clone(),
                    call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    is_error: true,
                    duration_ms: started.elapsed().as_millis() as u64,
                    effect_outcome: if use_journal {
                        Some(
                            if ambiguous {
                                "in_flight_unknown"
                            } else {
                                "proceed"
                            }
                            .into(),
                        )
                    } else {
                        None
                    },
                    ts_ms: (ctx.now_fn)(),
                },
            );
            Ok(failed)
        }
    }
}

fn emit_observations<T: serde::Serialize>(
    ctx: &DriveRunContext,
    observations: &[T],
) -> Result<(), SdkError> {
    for obs in observations {
        let payload: Value = serde_json::to_value(obs)?;
        emit_event(
            ctx,
            RunEvent::KernelObservation {
                run_id: ctx.run_id.clone(),
                observation: payload.clone(),
                ts_ms: (ctx.now_fn)(),
            },
        );
        if let Some(ref store) = ctx.store {
            let kind = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("observation")
                .to_string();
            let _ = store.append_audit(AuditEventInput {
                tenant_id: ctx.tenant_id.clone(),
                agent_id: ctx.agent_id.clone(),
                run_id: Some(ctx.run_id.clone()),
                group_id: None,
                ts_ms: (ctx.now_fn)(),
                category: "kernel".to_string(),
                kind,
                payload_json: payload,
            });
        }
    }
    Ok(())
}

fn resource_op_name(op: &ResourceOpRequest) -> &'static str {
    match op {
        ResourceOpRequest::ReadPayloadPage { .. } => "read_payload_page",
        ResourceOpRequest::ReadSkillBody { .. } => "read_skill_body",
        ResourceOpRequest::ReadMemory { .. } => "read_memory",
        ResourceOpRequest::ProposeMemory { .. } => "propose_memory",
    }
}

async fn execute_resource_op(
    op: ResourceOpRequest,
    ctx: &DriveRunContext,
    tainted: &AtomicBool,
    owner_id: Option<&str>,
) -> ResourceOpResult {
    match op {
        ResourceOpRequest::ReadPayloadPage {
            call_id,
            blob_ref,
            offset,
            limit,
        } => {
            let Some(ref bs) = ctx.blob_store else {
                return ResourceOpResult::Error {
                    call_id,
                    message: "BlobStore not configured".into(),
                };
            };
            match bs.read_range(&blob_ref, offset, limit) {
                Ok(page) => ResourceOpResult::PayloadPage {
                    call_id,
                    content: String::from_utf8_lossy(&page.content).to_string(),
                    total_bytes: page.total_bytes,
                    has_more: page.has_more,
                },
                Err(err) => ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                },
            }
        }
        ResourceOpRequest::ReadSkillBody {
            call_id,
            skill_name,
        } => {
            let Some(ref store) = ctx.store else {
                return ResourceOpResult::Error {
                    call_id,
                    message: "AgentStore not configured".into(),
                };
            };
            match store.get_skill_body(&ctx.tenant_id, &ctx.agent_id, &skill_name) {
                Ok(Some(doc)) => ResourceOpResult::SkillBody {
                    call_id,
                    skill_name,
                    body: doc.body_markdown,
                },
                Ok(None) => ResourceOpResult::Error {
                    call_id,
                    message: format!("Skill '{skill_name}' not found"),
                },
                Err(err) => ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                },
            }
        }
        ResourceOpRequest::ReadMemory {
            call_id,
            record_id,
            query,
            top_k,
        } => {
            let Some(ref store) = ctx.store else {
                return ResourceOpResult::Error {
                    call_id,
                    message: "AgentStore not configured".into(),
                };
            };
            if let Some(rid) = record_id {
                match store.get_memory(&ctx.tenant_id, &ctx.agent_id, &rid) {
                    Ok(Some(doc)) => ResourceOpResult::MemoryContent {
                        call_id,
                        content: format!(
                            "[MEMORY id={} name={}]\n{}",
                            doc.id, doc.name, doc.body_markdown
                        ),
                    },
                    Ok(None) => ResourceOpResult::Error {
                        call_id,
                        message: format!("Memory '{rid}' not found"),
                    },
                    Err(err) => ResourceOpResult::Error {
                        call_id,
                        message: err.to_string(),
                    },
                }
            } else {
                match store.search_memory(
                    &ctx.tenant_id,
                    &ctx.agent_id,
                    query.as_deref().unwrap_or(""),
                    top_k as usize,
                ) {
                    Ok(hits) => ResourceOpResult::MemoryContent {
                        call_id,
                        content: serde_json::to_string(&hits).unwrap_or_else(|_| "[]".into()),
                    },
                    Err(err) => ResourceOpResult::Error {
                        call_id,
                        message: err.to_string(),
                    },
                }
            }
        }
        ResourceOpRequest::ProposeMemory {
            call_id,
            slot,
            name,
            summary,
            content,
            derived_from,
        } => {
            let mut decision = None;
            if let Some(ref handler) = ctx.on_memory_proposal {
                let proposal = MemoryProposal {
                    call_id: call_id.clone(),
                    slot: slot.clone(),
                    name: name.clone(),
                    summary: summary.clone(),
                    content: content.clone(),
                    derived_from,
                    run_id: ctx.run_id.clone(),
                    agent_id: ctx.agent_id.clone(),
                    tenant_id: ctx.tenant_id.clone(),
                };
                match (handler)(proposal).await {
                    Ok(d) => {
                        decision = Some(ds_runtime::memory::Decision {
                            accepted: d.accepted,
                            persist: Some(d.persist),
                            record_id: d.record_id,
                            message: d.message,
                        });
                    }
                    Err(err) => {
                        return ResourceOpResult::Error {
                            call_id,
                            message: err.to_string(),
                        };
                    }
                }
            }
            let plan = ds_runtime::memory::proposal(tainted.load(Ordering::SeqCst), decision);
            if !plan.persist {
                return ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: plan.record_id,
                    accepted: plan.accepted,
                    message: plan.message,
                };
            }
            let Some(ref store) = ctx.store else {
                return ResourceOpResult::Error {
                    call_id,
                    message: "AgentStore not configured".into(),
                };
            };
            if ctx
                .cancel_token
                .as_ref()
                .is_some_and(CancelToken::is_cancelled)
            {
                return ResourceOpResult::Error {
                    call_id,
                    message: "cancelled".into(),
                };
            }
            if let Err(err) = ensure_lease_held(ctx) {
                return ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                };
            }
            let slot = match MemorySlot::from_str(&slot) {
                Ok(slot) => slot,
                Err(err) => {
                    return ResourceOpResult::Error {
                        call_id,
                        message: err.to_string(),
                    };
                }
            };
            let cmd = UpsertMemoryCmd {
                tenant_id: ctx.tenant_id.clone(),
                agent_id: ctx.agent_id.clone(),
                slot,
                name,
                summary,
                body_markdown: content,
                pinned: false,
                source_run_id: Some(ctx.run_id.clone()),
                updated_by: "model".into(),
                expected_revision: None,
                lease: ctx.lease.clone(),
                now_ms: (ctx.now_fn)(),
            };
            match store.upsert_memory_fenced(ds_runtime::memory::Write {
                cmd,
                owner_id: owner_id.map(str::to_owned),
            }) {
                Ok(doc) => ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: doc.id,
                    accepted: true,
                    message: plan.message,
                },
                Err(err) => ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                },
            }
        }
    }
}
