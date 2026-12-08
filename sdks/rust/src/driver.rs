use std::collections::BTreeMap;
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
use ds_runtime::{
    AgentStore, AuditEventInput, BeginToolEffectCmd, BeginToolEffectOutcome, BlobStore,
    CommitSuspensionCmd, FinishToolEffectCmd, LeaseToken, MemorySlot, SaveRunCheckpointCmd,
    ToolEffectStatus, UpsertMemoryCmd,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::attachments::{
    hydrate_request_attachments, offload_attachments, offload_config_attachments,
    parse_child_runs_pending, parse_tool_result,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunEvent, RunLineage};
use crate::provider::{DeltaSink, LlmProvider};
use crate::security::{RiskClassification, RiskClassifier, RiskClassifierInput};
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
pub struct LeaseGuard(Arc<OnceLock<String>>);

impl LeaseGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records why the lease was lost; later calls keep the first reason.
    pub fn mark_lost(&self, reason: impl Into<String>) {
        let _ = self.0.set(reason.into());
    }

    pub fn is_lost(&self) -> bool {
        self.0.get().is_some()
    }

    pub fn check(&self) -> Result<(), SdkError> {
        match self.0.get() {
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
fn needs_checkpoint(ctx: &DriveRunContext, effects: &[EffectEnvelope]) -> bool {
    if ctx.store.is_none() || ctx.lease.is_none() {
        return false;
    }
    effects.iter().any(|env| match &env.effect {
        KernelEffect::ExecuteTools { calls } => calls.iter().any(|c| {
            ctx.tools
                .get(&c.call.name)
                .is_some_and(|def| def.side_effect == SideEffect::WriteIrreversible)
        }),
        _ => false,
    })
}

pub struct DriveRunContext {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub provider: Arc<dyn LlmProvider>,
    pub tools: ToolRegistry,
    pub store: Option<Arc<dyn AgentStore>>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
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
            tools,
            store: None,
            blob_store: None,
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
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

async fn join_all_try<F, T, E>(futs: Vec<F>) -> Result<Vec<T>, E>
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

fn canonicalize_value(val: &Value) -> Value {
    match val {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_value).collect()),
        Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_value(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn sha256_canonical(val: &Value) -> String {
    let bytes = serde_json::to_vec(&canonicalize_value(val)).unwrap_or_default();
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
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
    let live_tainted = ctx
        .taint_cell
        .clone()
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    if ctx.tainted || ctx.trigger_trust == "untrusted_external" {
        live_tainted.store(true, Ordering::SeqCst);
    }
    let wall_deadline = ctx
        .max_run_wall_ms
        .map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms.max(1)));

    let mut taint_sync = KernelTaintSync {
        sent: false,
        observations: Vec::new(),
    };
    let (mut kernel, mut step): (RunKernel, StepOutput) = match mode {
        DriveMode::Start(mut cfg) => {
            offload_config_attachments(&mut cfg, &ctx.tenant_id, ctx.blob_store.as_deref())?;
            RunKernel::start(cfg, (ctx.now_fn)())?
        }
        DriveMode::Resume { snapshot, input } => {
            // The kernel snapshot records taint (INV-11), so a resume needs no store.
            if snapshot.context.tainted {
                live_tainted.store(true, Ordering::SeqCst);
            }
            let mut k = RunKernel::restore(snapshot)?;
            restore_taint(ctx, &input, &live_tainted)?;
            taint_sync.sync(&mut k, &live_tainted, (ctx.now_fn)())?;
            let s = taint_sync.merge(k.step(input, (ctx.now_fn)())?);
            (k, s)
        }
        DriveMode::Checkpoint(snapshot) => {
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
        ensure_lease_held(ctx)?;
        emit_observations(ctx, &step.observations)?;

        if step.phase == RunPhase::Terminal {
            for env in step.effects {
                if let KernelEffect::Complete(term) = env.effect {
                    let (status_str, reason_str) = match term.reason {
                        TerminationReason::Completed => ("completed", "completed".to_string()),
                        TerminationReason::Cancelled => ("cancelled", "cancelled".to_string()),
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

        if step.phase == RunPhase::Suspended {
            let susp = step
                .effects
                .into_iter()
                .find_map(|env| match env.effect {
                    KernelEffect::Suspend(s) => Some(s),
                    _ => None,
                })
                .ok_or_else(|| SdkError::Other("suspended phase missing Suspend effect".into()))?;

            let snapshot = kernel.snapshot();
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
                store.commit_suspension(CommitSuspensionCmd {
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
                })?;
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

        if needs_checkpoint(ctx, &step.effects) {
            if let Some(ref store) = ctx.store {
                store.save_run_checkpoint(SaveRunCheckpointCmd {
                    tenant_id: ctx.tenant_id.clone(),
                    run_id: ctx.run_id.clone(),
                    agent_id: ctx.agent_id.clone(),
                    tainted: live_tainted.load(Ordering::SeqCst),
                    snapshot: kernel.snapshot(),
                    lease: ctx.lease.clone(),
                    now_ms: (ctx.now_fn)(),
                })?;
            }
        }

        let mut futs: Vec<
            std::pin::Pin<Box<dyn Future<Output = Result<KernelInput, SdkError>> + Send + '_>>,
        > = Vec::new();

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
                    emit_event(
                        ctx,
                        RunEvent::ProviderCalled {
                            run_id: ctx.run_id.clone(),
                            turn: turn_num,
                            effect_id: Some(eid_str.clone()),
                            ts_ms: (ctx.now_fn)(),
                        },
                    );
                    let blob_store = ctx.blob_store.clone();
                    let on_event = ctx.on_event.clone();
                    let run_id = ctx.run_id.clone();
                    let now_fn = ctx.now_fn.clone();
                    let on_prepared = ctx.on_prepared_request.clone();
                    let lineage = ctx.lineage.clone();
                    futs.push(Box::pin(async move {
                        let req = hydrate_request_attachments(req, blob_store.as_deref())?;
                        if let Some(ref hook) = on_prepared {
                            hook(&req);
                        }
                        let turn = match on_event {
                            Some(cb) => {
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
                                let res = prov.complete_streaming(req, sink).await?;
                                let usage = res.usage.as_ref();
                                let res_ev = RunEvent::ProviderResult {
                                    run_id,
                                    turn: turn_num,
                                    effect_id: Some(eid_str),
                                    tool_call_count: res.tool_calls.len(),
                                    input_tokens: usage.map(|u| u.input_tokens),
                                    output_tokens: usage.map(|u| u.output_tokens),
                                    cache_read_tokens: usage.map(|u| u.cache_read_tokens),
                                    cache_write_tokens: usage.map(|u| u.cache_write_tokens),
                                    ts_ms: now_fn(),
                                };
                                cb(match lineage {
                                    Some(lin) => RunEvent::ChildEvent {
                                        lineage: lin,
                                        event: Box::new(res_ev),
                                    },
                                    None => res_ev,
                                });
                                res
                            }
                            None => prov.complete(req).await?,
                        };
                        Ok(KernelInput::ProviderTurn {
                            effect_id: eid,
                            turn,
                        })
                    }));
                }
                KernelEffect::ExecuteTools { calls } => {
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
                        let results = if all_read_only {
                            let tool_futs = calls
                                .into_iter()
                                .enumerate()
                                .map(|(i, c)| execute_authorized_call(c, ctx, lt, tainted_for(i)))
                                .collect();
                            join_all_try(tool_futs).await?
                        } else {
                            let mut results = Vec::with_capacity(calls.len());
                            for (i, c) in calls.into_iter().enumerate() {
                                results.push(
                                    execute_authorized_call(c, ctx, lt, tainted_for(i)).await?,
                                );
                            }
                            results
                        };
                        Ok(KernelInput::ToolResults {
                            effect_id: eid,
                            results,
                        })
                    }));
                }
                KernelEffect::ResourceOp(op) => {
                    let eid = env.effect_id;
                    let op_name = resource_op_name(&op).to_string();
                    let call_id = op.call_id().to_string();
                    let deps = ResourceOpDeps {
                        tenant_id: ctx.tenant_id.clone(),
                        agent_id: ctx.agent_id.clone(),
                        run_id: ctx.run_id.clone(),
                        tainted: live_tainted.load(Ordering::SeqCst),
                        lease: ctx.lease.clone(),
                        store: ctx.store.clone(),
                        blob_store: ctx.blob_store.clone(),
                        on_memory_proposal: ctx.on_memory_proposal.clone(),
                        now_fn: ctx.now_fn.clone(),
                    };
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
                        let result = execute_resource_op(op, deps).await;
                        let is_error = matches!(result, ResourceOpResult::Error { .. });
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
                        Ok(KernelInput::ResourceResult {
                            effect_id: eid,
                            result,
                        })
                    }));
                }
                KernelEffect::Suspend(_) | KernelEffect::Complete(_) => {}
            }
        }

        let run_effects = async {
            let mut next_inputs = Vec::with_capacity(futs.len());
            for f in futs {
                next_inputs.push(f.await?);
            }
            Ok::<Vec<KernelInput>, SdkError>(next_inputs)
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

        let next_inputs = tokio::select! {
            res = run_effects => res?,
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
        ensure_lease_held(ctx)?;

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
    let call = auth.call;

    if auth.requires_risk_check {
        let Some(ref clf) = ctx.risk_classifier else {
            return Ok(ToolResultEnvelope::DeferRequested {
                call_id: call.id,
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

    let use_journal = ctx.store.is_some() && def.side_effect == SideEffect::WriteIrreversible;
    if use_journal {
        if let Some(ref store) = ctx.store {
            let outcome = store.begin_tool_effect(BeginToolEffectCmd {
                tenant_id: ctx.tenant_id.clone(),
                run_id: ctx.run_id.clone(),
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                args_sha256: sha256_canonical(&call.arguments),
                side_effect: side_effect_str(def.side_effect).into(),
                lease: ctx.lease.clone(),
                now_ms: (ctx.now_fn)(),
            })?;
            match outcome {
                BeginToolEffectOutcome::Proceed => {}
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

    let exec_ctx = ToolContext {
        run_id: ctx.run_id.clone(),
        call_id: call.id.clone(),
        tainted: live_tainted.load(Ordering::SeqCst),
        taint: Some(live_tainted.clone()),
    };
    let timeout_ms = def.timeout_ms.or(ctx.default_tool_timeout_ms);
    let exec_fut = (def.exec)(call.arguments, exec_ctx);
    let timed_res = match timeout_ms {
        Some(ms) => match tokio::time::timeout(Duration::from_millis(ms.max(1)), exec_fut).await {
            Ok(inner) => Ok(inner),
            Err(_) => Err(ms),
        },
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
            let failed = soft_recoverable_error(&call.id, err);
            if use_journal {
                if let Some(ref store) = ctx.store {
                    // Recorded with the error, so a retry of this call replays the failure
                    // instead of running the irreversible tool a second time.
                    store.finish_tool_effect(FinishToolEffectCmd {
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
                        Some("proceed".into())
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

struct ResourceOpDeps {
    tenant_id: String,
    agent_id: String,
    run_id: String,
    tainted: bool,
    lease: Option<LeaseToken>,
    store: Option<Arc<dyn AgentStore>>,
    blob_store: Option<Arc<dyn BlobStore>>,
    on_memory_proposal: Option<MemoryProposalFn>,
    now_fn: NowFn,
}

fn parse_memory_slot(raw: &str) -> MemorySlot {
    match raw {
        "instructions" => MemorySlot::Instructions,
        "preferences" => MemorySlot::Preferences,
        "comms_history" => MemorySlot::CommsHistory,
        _ => MemorySlot::ActiveTasks,
    }
}

async fn execute_resource_op(op: ResourceOpRequest, ctx: ResourceOpDeps) -> ResourceOpResult {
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
            if ctx.tainted && ctx.on_memory_proposal.is_none() {
                return ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: String::new(),
                    accepted: false,
                    message: "memory writes are blocked for tainted runs".into(),
                };
            }
            let mut decision = MemoryProposalDecision::accepted();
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
                    Ok(d) => decision = d,
                    Err(err) => {
                        return ResourceOpResult::Error {
                            call_id,
                            message: err.to_string(),
                        };
                    }
                }
            }
            let should_persist =
                decision.accepted && decision.persist && decision.record_id.is_none();
            if !should_persist {
                let default_msg = if decision.accepted {
                    "memory proposal accepted"
                } else {
                    "memory proposal rejected"
                };
                return ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: decision.record_id.unwrap_or_default(),
                    accepted: decision.accepted,
                    message: decision.message.unwrap_or_else(|| default_msg.into()),
                };
            }
            let Some(ref store) = ctx.store else {
                return ResourceOpResult::Error {
                    call_id,
                    message: "AgentStore not configured".into(),
                };
            };
            match store.upsert_memory(UpsertMemoryCmd {
                tenant_id: ctx.tenant_id.clone(),
                agent_id: ctx.agent_id.clone(),
                slot: parse_memory_slot(&slot),
                name,
                summary,
                body_markdown: content,
                pinned: false,
                source_run_id: Some(ctx.run_id.clone()),
                updated_by: "model".into(),
                expected_revision: None,
                lease: ctx.lease.clone(),
                now_ms: (ctx.now_fn)(),
            }) {
                Ok(doc) => ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: doc.id,
                    accepted: true,
                    message: decision
                        .message
                        .unwrap_or_else(|| "memory persisted".into()),
                },
                Err(err) => ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                },
            }
        }
    }
}
