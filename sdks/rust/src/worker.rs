use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use ds_kernel::{GovernancePolicy, RunConfig, SkillMetadata, SuspensionKind};
use ds_runtime::child_wait::{self, Route};
use ds_runtime::delivery::{Message, Receipt};
use ds_runtime::host_plan::{
    PlanWakeupInput, ScopedStep, StepDigestInput, StepScope, WakeupPlan, derive_wakeup_run_id,
    plan_wakeup, resolve_batch_trigger_trust, scoped_step_digest,
};
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, AgentStore, BlobStore, ClaimOutboxCmd, ClaimWakeupCmd,
    CompleteRunCmd, CreateRunGroupCmd, DEFAULT_OUTBOX_CLAIM_TTL_MS, GroupSlotOutcome, LeaseToken,
    MarkOutboxDeliveredCmd, MarkOutboxFailedCmd, NackWakeupCmd, OutboxMessageRecord, OutboxPolicy,
    RenewLeaseCmd, WakeupBatch,
};
use serde_json::json;
use uuid::Uuid;

use crate::driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, DriveScope, LeaseGuard,
    MemoryProposalFn, NowFn, PreparedRequestFn, RunCleanup, RunOutcome, TaintGuard, default_now_fn,
    drive_run, drive_run_with_cleanup,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunLineage};
use crate::facade::AgentSpec;
use crate::provider::LlmProvider;
use crate::security::RiskClassifier;
use crate::subagents::{
    SubagentCoordinator, SubagentCoordinatorOptions, child_contracts, create_subagent_tools,
};
use crate::tool::{ToolDef, ToolRegistry, create_always_on_tools};

pub type ShouldWakeFn = Arc<dyn Fn(&WakeupBatch) -> bool + Send + Sync>;
/// Outbound delivery hook for Outbox messages.
///
/// Outbox delivery is **at-least-once**: if a worker crashes after calling `deliver` and before
/// `mark_outbox_delivered` commits, the message is retried once its claim expires. Implementations
/// must be idempotent (for example, keying external sends on `msg.id` or `msg.dedupe_key`).
pub type DeliverFn = Arc<
    dyn Fn(OutboxMessageRecord) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone)]
pub struct ChildRunsSuspendedInfo {
    pub run_id: String,
    pub suspension_id: String,
    pub call_id: String,
    pub child_run_ids: Vec<String>,
    pub wait_mode: ds_kernel::WaitMode,
}

pub type ChildRunsSuspendedFn = Arc<
    dyn Fn(ChildRunsSuspendedInfo) -> Pin<Box<dyn Future<Output = Result<(), SdkError>> + Send>>
        + Send
        + Sync,
>;
pub type WakeupCompleteFn = Arc<
    dyn Fn(WakeupBatch, RunOutcome) -> Pin<Box<dyn Future<Output = Result<(), SdkError>> + Send>>
        + Send
        + Sync,
>;

/// Where a background loop failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BackgroundPhase {
    /// Reading due timers, expired suspensions or ready wakeups.
    Poll,
    /// Running a wakeup. The wakeup was nacked and will be retried.
    Run,
    /// Delivering outbox messages. A failed delivery is retried after a minute.
    Deliver,
}

/// What failed in a background loop, besides the error itself.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BackgroundErrorInfo {
    pub phase: BackgroundPhase,
    pub agent_id: Option<String>,
    /// The outbox message, for a failed delivery.
    pub message_id: Option<String>,
}

/// Receives the errors of background loops, which keep running after them.
pub type BackgroundErrorFn = Arc<dyn Fn(&SdkError, &BackgroundErrorInfo) + Send + Sync>;

/// Hands an error to `on_error`; a panic inside `on_error` is caught, so the loop keeps running.
pub(crate) fn report_background_error(
    on_error: Option<&BackgroundErrorFn>,
    err: &SdkError,
    phase: BackgroundPhase,
    agent_id: Option<&str>,
    message_id: Option<&str>,
) {
    let Some(on_error) = on_error else { return };
    let info = BackgroundErrorInfo {
        phase,
        agent_id: agent_id.map(str::to_string),
        message_id: message_id.map(str::to_string),
    };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| on_error(err, &info)));
}

pub struct TickReport {
    pub woke: bool,
    pub outcome: Option<RunOutcome>,
    pub delivered_outbox: usize,
}

pub struct AlwaysOnWorkerOptions {
    pub tenant_id: String,
    pub agent_id: String,
    pub worker_id: String,
    pub store: Arc<dyn AgentStore>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub provider: Arc<dyn LlmProvider>,
    /// Keep every run's decision history in `store`; see [`crate::AgentSpec::archive`].
    pub archive: bool,
    /// Defaults to the provider policy.
    pub recovery: Option<crate::RecoveryPolicy>,
    pub system_prompt: String,
    pub directives: Vec<String>,
    pub tools: Vec<ToolDef>,
    pub skills: Vec<SkillMetadata>,
    pub governance: GovernancePolicy,
    pub outbox_policy: OutboxPolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub taint_guard: TaintGuard,
    pub default_tool_timeout: Option<Duration>,
    pub max_run_wall: Option<Duration>,
    pub max_turns: Option<u32>,
    pub inline_limit_bytes: usize,
    pub on_event: Option<EventCallback>,
    pub poll_control: Option<ControlPoller>,
    pub on_memory_proposal: Option<MemoryProposalFn>,
    pub subagents: Vec<AgentSpec>,
    pub delegation: Option<crate::subagents::DelegationPolicy>,
    pub estimate_cost_usd: Option<crate::subagents::CostEstimatorFn>,
    pub shared_memory_agent_id: Option<String>,
    pub on_child_runs_suspended: Option<ChildRunsSuspendedFn>,
    pub on_wakeup_complete: Option<WakeupCompleteFn>,
    pub cancel_token: Option<CancelToken>,
    pub should_wake: Option<ShouldWakeFn>,
    pub deliver: Option<DeliverFn>,
    pub max_coalesced_events: Option<usize>,
    pub max_coalesced_bytes: Option<usize>,
    pub max_coalesced_tokens: Option<usize>,
    pub lease_duration: Duration,
    /// How often a running wakeup renews its lease. `None`: a third of `lease_duration`, at least 1 s.
    pub lease_renew_interval: Option<Duration>,
    pub approval_channel: String,
    pub now_fn: NowFn,
    /// Called when `deliver` fails (the message is retried after a minute). An
    /// [`AgentRuntime`](crate::AgentRuntime) passes its own `on_error` here.
    pub on_error: Option<BackgroundErrorFn>,
}

impl AlwaysOnWorkerOptions {
    // The store protocol uses milliseconds. Round up so a positive lease never becomes zero.
    fn lease_ms(&self) -> Result<u64, SdkError> {
        self.lease_duration
            .as_nanos()
            .div_ceil(1_000_000)
            .try_into()
            .map_err(|_| SdkError::Other("lease_duration exceeds store range".into()))
    }

    pub fn new(
        agent_id: impl Into<String>,
        store: Arc<dyn AgentStore>,
        provider: Arc<dyn LlmProvider>,
    ) -> Self {
        Self {
            tenant_id: "default".into(),
            agent_id: agent_id.into(),
            worker_id: format!("worker-{}", &Uuid::new_v4().to_string()[..8]),
            store,
            blob_store: None,
            provider,
            archive: false,
            recovery: None,
            system_prompt: "You are an always-on assistant.".into(),
            directives: Vec::new(),
            tools: Vec::new(),
            skills: Vec::new(),
            governance: GovernancePolicy::default(),
            outbox_policy: OutboxPolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            taint_guard: TaintGuard::default(),
            default_tool_timeout: None,
            max_run_wall: None,
            max_turns: None,
            inline_limit_bytes: 8192,
            on_event: None,
            poll_control: None,
            on_memory_proposal: None,
            subagents: Vec::new(),
            delegation: None,
            estimate_cost_usd: None,
            shared_memory_agent_id: None,
            on_child_runs_suspended: None,
            on_wakeup_complete: None,
            cancel_token: None,
            should_wake: None,
            deliver: None,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
            lease_duration: Duration::from_secs(30),
            lease_renew_interval: None,
            approval_channel: "approval_ui".into(),
            now_fn: default_now_fn(),
            on_error: None,
        }
    }
}

pub struct AlwaysOnWorker {
    opts: AlwaysOnWorkerOptions,
    pub(crate) dispatch_lane: Option<String>,
}

/// Renews a wakeup's lease in the background while its run executes. On the first failed
/// renewal it marks the guard lost (the driver then stops the run) and stops renewing.
/// A cancelled worker future must also interrupt detached child drivers.
struct LeaseRenewal {
    task: tokio::task::JoinHandle<()>,
    guard: LeaseGuard,
}

impl LeaseRenewal {
    fn spawn(
        store: Arc<dyn AgentStore>,
        mut lease: LeaseToken,
        extend_ms: u64,
        interval: Duration,
        clock: NowFn,
        guard: LeaseGuard,
    ) -> Self {
        let renewal_guard = guard.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let renewed = store.renew_lease(RenewLeaseCmd {
                    lease: lease.clone(),
                    extend_ms,
                    now_ms: clock(),
                });
                match renewed {
                    Ok(next) => lease = next,
                    Err(err) => {
                        renewal_guard.mark_lost(format!(
                            "lost the lease on agent '{}': {err}",
                            lease.agent_id
                        ));
                        return;
                    }
                }
            }
        });
        Self { task, guard }
    }
}

impl Drop for LeaseRenewal {
    fn drop(&mut self) {
        self.guard.mark_lost("worker claim closed");
        self.task.abort();
    }
}

impl AlwaysOnWorker {
    pub fn new(opts: AlwaysOnWorkerOptions) -> Self {
        let dispatch_lane = opts
            .delegation
            .as_ref()
            .filter(|policy| policy.durable_child_waits && policy.durable_child_runs != Some(false))
            .map(|_| child_wait::lane(&opts.tenant_id, &opts.agent_id));
        Self {
            opts,
            dispatch_lane,
        }
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        crate::RecoveryPolicy::resolve(self.opts.recovery.as_ref(), self.opts.provider.as_ref())?;
        let clock: NowFn = match now_override {
            Some(fixed) => Arc::new(move || fixed),
            None => self.opts.now_fn.clone(),
        };
        let now = clock();

        self.opts
            .store
            .poll_due_timers_for_tenant(&self.opts.tenant_id, now)?;
        self.opts
            .store
            .poll_expired_suspensions_for_tenant(&self.opts.tenant_id, now)?;

        let mut woke = false;
        let mut outcome: Option<RunOutcome> = None;

        // A child job has its own lease. A different worker can still
        // service the same agent while that job is calling a provider.
        for agent_id in std::iter::once(&self.opts.agent_id).chain(&self.dispatch_lane) {
            let Some(batch) = self.opts.store.claim_next_wakeup(ClaimWakeupCmd {
                tenant_id: self.opts.tenant_id.clone(),
                agent_id: agent_id.clone(),
                worker_id: self.opts.worker_id.clone(),
                lease_ms: self.opts.lease_ms()?,
                now_ms: now,
                max_coalesced_events: self.opts.max_coalesced_events,
                max_coalesced_bytes: self.opts.max_coalesced_bytes,
                max_coalesced_tokens: self.opts.max_coalesced_tokens,
            })?
            else {
                continue;
            };
            let exec_rep = self.execute_claimed_batch(&batch, now_override).await?;
            woke = exec_rep.woke;
            outcome = exec_rep.outcome;
            break;
        }

        let delivered_outbox = self.drain_outbox(now_override).await?;

        Ok(TickReport {
            woke,
            outcome,
            delivered_outbox,
        })
    }

    pub async fn execute_claimed_batch(
        &self,
        batch: &WakeupBatch,
        now_override: Option<u64>,
    ) -> Result<TickReport, SdkError> {
        let clock: NowFn = match now_override {
            Some(fixed) => Arc::new(move || fixed),
            None => self.opts.now_fn.clone(),
        };
        let mut acked_ids = Vec::with_capacity(1 + batch.coalesced_items.len());
        acked_ids.push(batch.primary.id.clone());
        for item in &batch.coalesced_items {
            acked_ids.push(item.id.clone());
        }
        if !ds_runtime::inbox::valid_batch(
            batch,
            &self.opts.tenant_id,
            &self.opts.agent_id,
            self.dispatch_lane.as_deref(),
        ) {
            return Err(SdkError::Other("wakeup_lease_mismatch".into()));
        }
        let lease_ms = self.opts.lease_ms()?;
        // The scheduler may have held this batch past its lease expiry.
        let lease = self
            .opts
            .store
            .renew_lease(RenewLeaseCmd {
                lease: batch.lease.clone(),
                extend_ms: lease_ms,
                now_ms: clock(),
            })
            .map_err(|err| SdkError::LeaseLost(err.to_string()))?;
        let lease_guard = LeaseGuard::new();
        let _renewal = LeaseRenewal::spawn(
            self.opts.store.clone(),
            lease.clone(),
            lease_ms,
            self.opts
                .lease_renew_interval
                .unwrap_or_else(|| (self.opts.lease_duration / 3).max(Duration::from_secs(1))),
            clock.clone(),
            lease_guard.clone(),
        );

        let on_lane = self.dispatch_lane.as_ref() == Some(&lease.agent_id);
        let allow_wake = on_lane == (batch.primary.kind == child_wait::DISPATCH)
            && (child_wait::internal(&batch.primary.kind)
                || self.opts.should_wake.as_ref().is_none_or(|f| f(batch)));

        let mut outcome = None;
        if !allow_wake {
            self.opts.store.ack_wakeup(AckWakeupCmd {
                lease,
                event_ids: acked_ids,
                release_lease: true,
                now_ms: clock(),
            })?;
        } else {
            match self
                .execute_wakeup(batch, &acked_ids, clock.clone(), &lease_guard)
                .await
            {
                // Dispatch acknowledgements and stale deliveries never
                // complete, bill or notify the parent a second time.
                Ok(None) => {}
                Ok(Some((run_out, host_metadata, run_tainted))) => {
                    if let RunOutcome::Suspended {
                        ref run_id,
                        ref spec,
                        ..
                    } = run_out
                    {
                        if let SuspensionKind::ChildRuns {
                            ref call_id,
                            ref child_run_ids,
                            wait_mode,
                            ..
                        } = spec.kind
                        {
                            if !child_wait::managed(&spec.kind)
                                && let Some(ref cb) = self.opts.on_child_runs_suspended
                            {
                                cb(ChildRunsSuspendedInfo {
                                    run_id: run_id.clone(),
                                    suspension_id: spec.suspension_id.0.clone(),
                                    call_id: call_id.clone(),
                                    child_run_ids: child_run_ids.clone(),
                                    wait_mode,
                                })
                                .await?;
                            }
                        }
                    } else {
                        let done_ts = clock();
                        let follow_up_inbox_events: Vec<ds_runtime::PushInboxCmd> = match &run_out {
                            RunOutcome::Completed { output, .. } => {
                                ds_runtime::host_plan::build_peer_reply_follow_up_event(
                                    &self.opts.tenant_id,
                                    host_metadata.as_ref(),
                                    &serde_json::Value::Null,
                                    output,
                                    false,
                                    run_tainted,
                                    done_ts,
                                )
                                .into_iter()
                                .collect()
                            }
                            RunOutcome::Failed { output, reason, .. }
                            | RunOutcome::Cancelled { output, reason, .. } => {
                                let msg = if output.is_empty() {
                                    reason.as_str()
                                } else {
                                    output.as_str()
                                };
                                ds_runtime::host_plan::build_peer_reply_follow_up_event(
                                    &self.opts.tenant_id,
                                    host_metadata.as_ref(),
                                    &serde_json::Value::Null,
                                    msg,
                                    true,
                                    run_tainted,
                                    done_ts,
                                )
                                .into_iter()
                                .collect()
                            }
                            RunOutcome::Suspended { .. } => Vec::new(),
                        };
                        match &run_out {
                            RunOutcome::Suspended { .. } => {}
                            RunOutcome::Completed {
                                run_id,
                                output,
                                usage,
                                ..
                            } => {
                                let cost_used_usd = self
                                    .opts
                                    .estimate_cost_usd
                                    .as_ref()
                                    .map(|f| f(usage).max(0.0))
                                    .filter(|c| c.is_finite())
                                    .unwrap_or(0.0);
                                self.opts.store.complete_run(CompleteRunCmd {
                                    owner_id: None,
                                    tenant_id: self.opts.tenant_id.clone(),
                                    run_id: run_id.clone(),
                                    status: "completed".into(),
                                    output_json: json!({ "output": output }),
                                    tokens_used: usage.total_tokens,
                                    cost_used_usd,
                                    lease: Some(lease),
                                    acked_inbox_ids: acked_ids,
                                    follow_up_inbox_events,
                                    now_ms: done_ts,
                                })?;
                            }
                            RunOutcome::Failed {
                                run_id,
                                output,
                                reason,
                                usage,
                            } => {
                                let cost_used_usd = self
                                    .opts
                                    .estimate_cost_usd
                                    .as_ref()
                                    .map(|f| f(usage).max(0.0))
                                    .filter(|c| c.is_finite())
                                    .unwrap_or(0.0);
                                self.opts.store.complete_run(CompleteRunCmd {
                                    owner_id: None,
                                    tenant_id: self.opts.tenant_id.clone(),
                                    run_id: run_id.clone(),
                                    status: "failed".into(),
                                    output_json: json!({ "output": output, "reason": reason }),
                                    tokens_used: usage.total_tokens,
                                    cost_used_usd,
                                    lease: Some(lease),
                                    acked_inbox_ids: acked_ids,
                                    follow_up_inbox_events,
                                    now_ms: done_ts,
                                })?;
                            }
                            RunOutcome::Cancelled {
                                run_id,
                                output,
                                reason,
                                usage,
                            } => {
                                let cost_used_usd = self
                                    .opts
                                    .estimate_cost_usd
                                    .as_ref()
                                    .map(|f| f(usage).max(0.0))
                                    .filter(|c| c.is_finite())
                                    .unwrap_or(0.0);
                                self.opts.store.complete_run(CompleteRunCmd {
                                    owner_id: None,
                                    tenant_id: self.opts.tenant_id.clone(),
                                    run_id: run_id.clone(),
                                    status: "cancelled".into(),
                                    output_json: json!({ "output": output, "reason": reason }),
                                    tokens_used: usage.total_tokens,
                                    cost_used_usd,
                                    lease: Some(lease),
                                    acked_inbox_ids: acked_ids,
                                    follow_up_inbox_events,
                                    now_ms: done_ts,
                                })?;
                            }
                        }
                        if let Some(ref cb) = self.opts.on_wakeup_complete {
                            cb(batch.clone(), run_out.clone()).await?;
                        }
                    }
                    outcome = Some(run_out);
                }
                Err(err) => {
                    let _ = self.opts.store.nack_wakeup(NackWakeupCmd {
                        lease,
                        event_ids: acked_ids,
                        error: err.to_string(),
                        retry_after_ms: 5_000,
                        release_lease: true,
                        now_ms: clock(),
                    });
                    return Err(err);
                }
            }
        }

        Ok(TickReport {
            woke: true,
            outcome,
            delivered_outbox: 0,
        })
    }

    pub async fn drain_outbox(&self, now_override: Option<u64>) -> Result<usize, SdkError> {
        let Some(ref deliver_fn) = self.opts.deliver else {
            return Ok(0);
        };
        let clock: NowFn = match now_override {
            Some(fixed) => Arc::new(move || fixed),
            None => self.opts.now_fn.clone(),
        };
        let mut delivered_outbox = 0;
        let due = self.opts.store.claim_due_outbox(ClaimOutboxCmd {
            tenant_id: self.opts.tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            now_ms: clock(),
            limit: 20,
            claim_ttl_ms: DEFAULT_OUTBOX_CLAIM_TTL_MS,
        })?;
        for msg in due {
            let Some(claim) =
                Message::from(&msg).prepare(&self.opts.tenant_id, &self.opts.agent_id, clock())
            else {
                continue;
            };
            let msg_id = msg.id.clone();
            match deliver_fn(msg).await {
                Ok(()) => {
                    self.opts.store.mark_outbox_delivered_fenced(Receipt {
                        cmd: MarkOutboxDeliveredCmd {
                            tenant_id: self.opts.tenant_id.clone(),
                            message_id: msg_id,
                            now_ms: clock(),
                        },
                        claim: Some(claim),
                    })?;
                    delivered_outbox += 1;
                }
                Err(reason) => {
                    report_background_error(
                        self.opts.on_error.as_ref(),
                        &SdkError::Other(reason),
                        BackgroundPhase::Deliver,
                        Some(&self.opts.agent_id),
                        Some(&msg_id),
                    );
                    self.opts.store.mark_outbox_failed_fenced(Receipt {
                        cmd: MarkOutboxFailedCmd {
                            tenant_id: self.opts.tenant_id.clone(),
                            message_id: msg_id,
                            retry_after_ms: 60_000,
                            now_ms: clock(),
                        },
                        claim: Some(claim),
                    })?;
                }
            }
        }
        Ok(delivered_outbox)
    }

    async fn execute_wakeup(
        &self,
        batch: &WakeupBatch,
        acked_ids: &[String],
        now_fn: NowFn,
        lease_guard: &LeaseGuard,
    ) -> Result<Option<(RunOutcome, Option<serde_json::Value>, bool)>, SdkError> {
        let store = &self.opts.store;
        let tenant_id = &self.opts.tenant_id;
        // Every attempt at this wakeup drives the same run. If an earlier attempt was
        // interrupted after checkpointing, continue from there: its calls keep their ids, so
        // the effect journal recognises the ones that already started.
        let derived_run_id = derive_wakeup_run_id(batch);
        let checkpoint = store.load_run_checkpoint(tenant_id, &derived_run_id)?;

        let internal = child_wait::internal(&batch.primary.kind);
        let loaded =
            if (batch.primary.kind == "suspension_resolved" || internal) && checkpoint.is_none() {
                let susp_id = batch
                    .primary
                    .payload_json
                    .get("suspension_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let loaded = store.load_suspension(tenant_id, susp_id)?;
                if !internal && loaded.is_none() {
                    // Another resolution already consumed this round.
                    store.ack_wakeup(AckWakeupCmd {
                        lease: batch.lease.clone(),
                        event_ids: acked_ids.to_vec(),
                        release_lease: true,
                        now_ms: now_fn(),
                    })?;
                    return Ok(None);
                }
                loaded
            } else {
                None
            };
        let mut dispatch = None;
        if internal
            && !checkpoint
                .as_ref()
                .is_some_and(|cp| child_wait::checkpoint_ready(batch, cp))
        {
            let contracts = child_contracts(self.opts.subagents.iter());
            match child_wait::route(batch, loaded.as_ref(), &contracts, now_fn())? {
                Route::Skip => {
                    store.ack_wakeup(AckWakeupCmd {
                        lease: batch.lease.clone(),
                        event_ids: acked_ids.to_vec(),
                        release_lease: true,
                        now_ms: now_fn(),
                    })?;
                    return Ok(None);
                }
                Route::Dispatch { calls } => {
                    dispatch = Some(calls);
                }
                Route::Ready => {}
            }
        }

        let run_id = loaded
            .as_ref()
            .map(|l| l.run_id.clone())
            .unwrap_or_else(|| derived_run_id.clone());
        let mut all_tools = self.opts.tools.clone();
        all_tools.extend(create_always_on_tools(
            store.clone(),
            tenant_id.clone(),
            self.opts.agent_id.clone(),
            run_id.clone(),
            self.opts.outbox_policy.clone(),
            now_fn.clone(),
        ));

        // Only a run that starts from scratch needs memory and skills for its prompt.
        let fresh = checkpoint.is_none() && loaded.is_none();
        let shared_memory_agent_id = self.opts.shared_memory_agent_id.clone().or_else(|| {
            self.opts
                .delegation
                .as_ref()
                .and_then(|d| d.shared_memory_agent_id.clone())
        });
        let (memory_documents, shared_memory_documents, skills) = if fresh {
            let store_skills = store.list_skill_catalog(tenant_id, &self.opts.agent_id)?;
            let shared_docs = match shared_memory_agent_id.as_deref() {
                Some(sid) => store.list_memory_documents(tenant_id, sid, None)?,
                None => Vec::new(),
            };
            (
                store.list_memory_documents(tenant_id, &self.opts.agent_id, None)?,
                shared_docs,
                if store_skills.is_empty() {
                    self.opts.skills.clone()
                } else {
                    store_skills
                },
            )
        } else {
            (Vec::new(), Vec::new(), Vec::new())
        };

        let payload_obj = &batch.primary.payload_json;
        let parent_snapshot = checkpoint
            .as_ref()
            .map(|c| &c.snapshot)
            .or_else(|| loaded.as_ref().map(|s| &s.snapshot));
        let archive = crate::archive::Archive::new(
            self.opts.archive.then(|| self.opts.store.clone()),
            tenant_id,
            &self.opts.agent_id,
            &run_id,
        );
        crate::archive::check_archive(
            parent_snapshot.and_then(|s| s.config.host_metadata.as_ref()),
            archive.is_some(),
        )?;
        let lineage = parent_snapshot
            .and_then(|s| s.config.host_metadata.as_ref())
            .and_then(|m| m.get("delegation_lineage"));
        let payload_group = lineage
            .and_then(|l| l.get("group_id"))
            .or_else(|| payload_obj.get("group_id"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let group_id = payload_group
            .clone()
            .unwrap_or_else(|| format!("grp:{run_id}"));
        let depth = lineage
            .and_then(|l| l.get("depth"))
            .or_else(|| payload_obj.get("spawn_depth"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        let payload_tainted = payload_obj
            .get("tainted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let effective_tainted = loaded.as_ref().map(|l| l.tainted).unwrap_or(false)
            || checkpoint.as_ref().is_some_and(|cp| cp.tainted)
            || payload_tainted
            || resolve_batch_trigger_trust(batch)? == "untrusted_external";

        let coordinator = if !self.opts.subagents.is_empty()
            || parent_snapshot.is_some_and(SubagentCoordinator::was_enabled)
        {
            let coord = SubagentCoordinator::with_guard(
                SubagentCoordinatorOptions {
                    agents: self.opts.subagents.clone(),
                    parent_run_id: run_id.clone(),
                    parent_agent_id: self.opts.agent_id.clone(),
                    tenant_id: tenant_id.clone(),
                    group_id: group_id.clone(),
                    depth,
                    tainted: effective_tainted,
                    store: Some(store.clone()),
                    blob_store: self.opts.blob_store.clone(),
                    on_event: self.opts.on_event.clone(),
                    parent_cancel: self.opts.cancel_token.clone(),
                    delegation: self.opts.delegation.clone(),
                    now_fn: now_fn.clone(),
                },
                Some(lease_guard.clone()),
                Some(batch.lease.clone()),
                archive,
            );
            if dispatch.is_none() {
                all_tools.extend(create_subagent_tools(coord.clone()));
            }
            Some(coord)
        } else {
            None
        };
        if let Some(calls) = dispatch {
            let loaded = loaded.ok_or_else(|| SdkError::Other("invalid_child_wait".into()))?;
            let coord = coordinator.ok_or_else(|| SdkError::Other("invalid_child_wait".into()))?;
            let outputs = coord.execute_wait_batch(&loaded.snapshot, calls).await?;
            lease_guard.check()?;
            let commit = child_wait::finish(
                loaded,
                batch,
                outputs,
                &coord.saved_delegations(),
                coord.is_tainted(),
                now_fn(),
            )?;
            lease_guard.mark_lost("child wait handoff");
            store.commit_suspension(commit)?;
            return Ok(None);
        }
        let registry = ToolRegistry::new(all_tools);

        let plan = plan_wakeup(PlanWakeupInput {
            tenant_id: tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            batch: batch.clone(),
            suspension: loaded,
            checkpoint,
            system_prompt: self.opts.system_prompt.clone(),
            directives: self.opts.directives.clone(),
            initial_knowledge: Vec::new(),
            memory_index: Vec::new(),
            memory_documents,
            shared_memory_documents,
            tainted_memory_proposals: false,
            skills,
            tools: registry.schemas(),
            governance: self.opts.governance.clone(),
            max_turns: self.opts.max_turns,
            now_ms: now_fn(),
        })?;

        let (plan_run_id, trigger_trust, tainted, mode, host_metadata) = match plan {
            WakeupPlan::Start {
                run_id,
                trigger_trust,
                tainted,
                create_run_cmd,
                config,
            } => {
                // Idempotent: a retry after a failure before any checkpoint starts the run over.
                store.create_run(create_run_cmd)?;
                let meta = config.host_metadata.clone();
                (
                    run_id,
                    trigger_trust,
                    tainted,
                    DriveMode::Start(config),
                    meta,
                )
            }
            WakeupPlan::Resume {
                run_id,
                trigger_trust,
                tainted,
                snapshot,
                input,
                ..
            } => {
                let meta = snapshot.config.host_metadata.clone();
                (
                    run_id,
                    trigger_trust,
                    tainted,
                    DriveMode::Resume { snapshot, input },
                    meta,
                )
            }
            WakeupPlan::Checkpoint {
                run_id,
                trigger_trust,
                tainted,
                snapshot,
            } => {
                let meta = snapshot.config.host_metadata.clone();
                (
                    run_id,
                    trigger_trust,
                    tainted,
                    DriveMode::Checkpoint(snapshot),
                    meta,
                )
            }
        };

        if let Some(c) = &coordinator {
            c.restore_parent_context(&mode);
            c.restore_children().await?;
            if let DriveMode::Resume { snapshot, .. } | DriveMode::Checkpoint(snapshot) = &mode {
                c.restore_queued(snapshot)?;
            }
        }
        let merged_poll: Option<ControlPoller> = match (&self.opts.poll_control, &coordinator) {
            (Some(u), Some(c)) => {
                let u = u.clone();
                let c = c.clone();
                Some(Arc::new(move || {
                    let u = u.clone();
                    let c = c.clone();
                    Box::pin(async move {
                        let mut out = u().await;
                        out.extend(c.drain_visible_notices());
                        out
                    })
                }))
            }
            (None, Some(c)) => {
                let c = c.clone();
                Some(Arc::new(move || {
                    let c = c.clone();
                    Box::pin(async move { c.drain_visible_notices() })
                }))
            }
            (u, None) => u.clone(),
        };

        let on_prepared_request: Option<PreparedRequestFn> = coordinator.as_ref().map(|c| {
            let c = c.clone();
            Arc::new(move |req: &ds_kernel::PreparedRequest| c.record_parent_request(req))
                as PreparedRequestFn
        });

        let lineage = payload_group.map(|gid| RunLineage {
            group_id: gid,
            parent_run_id: payload_obj
                .get("parent_run_id")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned),
            parent_call_id: None,
            depth,
            agent_id: self.opts.agent_id.clone(),
        });

        // Shared with the sub-agent coordinator, and read back after the run so a peer reply
        // carries the taint this run ended with.
        let taint_cell = coordinator
            .as_ref()
            .map(|c| c.taint_cell())
            .unwrap_or_default();
        let ctx = DriveRunContext {
            taint_cell: Some(taint_cell.clone()),
            tenant_id: tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            run_id: plan_run_id,
            provider: self.opts.provider.clone(),
            archive: self.opts.archive,
            recovery: self.opts.recovery.clone(),
            tools: registry,
            store: Some(store.clone()),
            blob_store: self.opts.blob_store.clone(),
            risk_classifier: self.opts.risk_classifier.clone(),
            risk_classifier_timeout: self.opts.risk_classifier_timeout,
            taint_guard: self.opts.taint_guard,
            default_tool_timeout: self.opts.default_tool_timeout,
            max_run_wall: self.opts.max_run_wall,
            on_event: self.opts.on_event.clone(),
            poll_control: merged_poll,
            on_memory_proposal: self.opts.on_memory_proposal.clone(),
            shared_memory_agent_id,
            lineage,
            on_prepared_request,
            trigger_trust,
            tainted,
            lease: Some(batch.lease.clone()),
            acked_inbox_ids: acked_ids.to_vec(),
            approval_channel: self.opts.approval_channel.clone(),
            inline_limit_bytes: self.opts.inline_limit_bytes,
            now_fn,
            lease_guard: Some(lease_guard.clone()),
            cancel_token: self.opts.cancel_token.clone(),
        };
        let mut cleanup = coordinator
            .as_ref()
            .map(|c| Box::pin(c.drain_on_suspend()) as RunCleanup<'_>);
        let out = drive_run_with_cleanup(
            &ctx,
            mode,
            &mut cleanup,
            DriveScope {
                child_owner: None,
                execution: None,
                coordinator: coordinator.as_deref(),
            },
        )
        .await;
        // Suspensions consume this hook before committing. On every other exit
        // the worker still owns its lease and drains the children here.
        if cleanup.is_some()
            && let Some(coord) = &coordinator
        {
            coord.cancel_all("parent_finished").await?;
            // A background child can lose its settlement acknowledgement
            // after the parent's final model turn.
            lease_guard.check()?;
        }
        Ok(Some((
            crate::archive::finish(&ctx, out)?,
            host_metadata,
            taint_cell.is_set(),
        )))
    }
}

#[derive(Debug)]
pub struct DurableStepOutput {
    pub output: String,
    pub memo_hit: bool,
}

pub struct DurableFlowContext {
    pub tenant_id: String,
    pub group_id: String,
    pub agent_id: String,
    pub store: Arc<dyn AgentStore>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub provider: Arc<dyn LlmProvider>,
    pub now_fn: NowFn,
}

impl DurableFlowContext {
    #[allow(clippy::too_many_arguments)]
    async fn execute_step(
        &self,
        step_key: &str,
        prompt: &str,
        step_agent_id: &str,
        provider: Arc<dyn LlmProvider>,
        archive: bool,
        recovery: Option<crate::RecoveryPolicy>,
        system_prompt: &str,
        directives: Vec<String>,
        tools: Vec<ToolDef>,
        governance: GovernancePolicy,
        risk_classifier: Option<Arc<dyn RiskClassifier>>,
        max_turns: Option<u32>,
        on_memory_proposal: Option<MemoryProposalFn>,
        on_event: Option<EventCallback>,
        parent_tainted: bool,
    ) -> Result<DurableStepOutput, SdkError> {
        let tool_policy = tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.schema.name, "trust_tier": t.trust_tier, "side_effect": t.side_effect,
                    "sensitive":t.sensitive, "taint_guard_exempt":t.taint_guard_exempt,
                })
            })
            .collect();
        let registry = ToolRegistry::new(tools);
        let digest = scoped_step_digest(ScopedStep {
            step: StepDigestInput {
                step_key: step_key.to_string(),
                prompt: prompt.to_string(),
                system_prompt: system_prompt.to_string(),
                tools: registry.schemas(),
                governance: governance.clone(),
                model_id: provider.model_id().to_owned(),
            },
            scope: StepScope {
                agent_id: step_agent_id.to_owned(),
                directives: directives.clone(),
                tainted: parent_tainted,
                max_turns,
                tool_policy,
            },
        });
        let run_id = format!(
            "{}:{}:{}",
            self.group_id,
            step_key,
            &Uuid::new_v4().to_string()[..6]
        );

        match self.store.acquire_group_slot(AcquireGroupSlotCmd {
            delegation: None,
            token_grant: None,
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            run_id: run_id.clone(),
            agent_id: step_agent_id.to_string(),
            parent_run_id: None,
            parent_lease: None,
            spawn_depth: 1,
            parent_tainted,
            step_memo_key: Some(step_key.to_string()),
            input_digest: Some(digest),
            now_ms: (self.now_fn)(),
        })? {
            GroupSlotOutcome::Recovered { .. } | GroupSlotOutcome::Busy {} => Err(SdkError::Other(
                "unexpected delegation in durable flow".into(),
            )),
            GroupSlotOutcome::MemoHit { output_json } => {
                let output = output_json
                    .get("output")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                Ok(DurableStepOutput {
                    output,
                    memo_hit: true,
                })
            }
            GroupSlotOutcome::Admitted { tainted, .. } => {
                let mut budget = ds_kernel::BudgetConfig::default();
                if let Some(mt) = max_turns {
                    budget.max_turns = mt;
                }
                let cfg = RunConfig {
                    goal_attachments: Vec::new(),
                    history: Vec::new(),
                    run_id: run_id.clone(),
                    goal: prompt.to_string(),
                    system_prompt: system_prompt.into(),
                    directives,
                    initial_knowledge: Vec::new(),
                    memory_index: Vec::new(),
                    memory_writes_enabled: false,
                    skills: Vec::new(),
                    tools: registry.schemas(),
                    offload_results: false,
                    approval_timeout_ms: None,
                    exposure_baseline: None,
                    governance,
                    repeat_fuse: Default::default(),
                    budget,
                    context: Default::default(),
                    prompt_budget: Default::default(),
                    host_metadata: None,
                };
                let ctx = DriveRunContext {
                    taint_cell: None,
                    tenant_id: self.tenant_id.clone(),
                    agent_id: step_agent_id.to_string(),
                    run_id: run_id.clone(),
                    provider,
                    archive,
                    recovery,
                    tools: registry,
                    store: Some(self.store.clone()),
                    blob_store: self.blob_store.clone(),
                    risk_classifier,
                    risk_classifier_timeout: Duration::from_secs(5),
                    taint_guard: TaintGuard::default(),
                    default_tool_timeout: None,
                    max_run_wall: None,
                    on_event,
                    poll_control: None,
                    on_memory_proposal,
                    shared_memory_agent_id: None,
                    lineage: Some(RunLineage {
                        group_id: self.group_id.clone(),
                        parent_run_id: None,
                        parent_call_id: None,
                        depth: 1,
                        agent_id: step_agent_id.to_string(),
                    }),
                    on_prepared_request: None,
                    trigger_trust: "trusted".into(),
                    tainted,
                    lease: None,
                    acked_inbox_ids: Vec::new(),
                    approval_channel: "approval_ui".into(),
                    inline_limit_bytes: 8192,
                    now_fn: self.now_fn.clone(),
                    lease_guard: None,
                    cancel_token: None,
                };
                // A failed attempt must release its admission, but never
                // overwrite a suspension or turn a lost completion ack into
                // a second, contradictory settlement.
                let settle = |status: &str, mut output_json: serde_json::Value, tokens_used| {
                    output_json["run_id"] = json!(run_id);
                    self.store.complete_run(CompleteRunCmd {
                        owner_id: None,
                        tenant_id: self.tenant_id.clone(),
                        run_id: run_id.clone(),
                        status: status.into(),
                        output_json,
                        tokens_used,
                        cost_used_usd: 0.0,
                        lease: None,
                        acked_inbox_ids: Vec::new(),
                        follow_up_inbox_events: Vec::new(),
                        now_ms: (self.now_fn)(),
                    })
                };
                match drive_run(&ctx, DriveMode::Start(cfg)).await {
                    Ok(RunOutcome::Suspended {
                        run_id,
                        spec,
                        snapshot,
                    }) => Err(SdkError::Suspended {
                        run_id,
                        suspension_id: spec.suspension_id.0,
                        suspension_kind: spec.kind,
                        step_key: step_key.to_string(),
                        snapshot,
                    }),
                    Ok(RunOutcome::Completed { output, usage, .. }) => {
                        settle("completed", json!({"output":output}), usage.total_tokens)?;
                        // Group cancellation can win while the model is
                        // returning its last turn or the Store is settling.
                        crate::driver::active_flow_taint(
                            self.store.as_ref(),
                            &self.tenant_id,
                            &self.group_id,
                        )?;
                        Ok(DurableStepOutput {
                            output,
                            memo_hit: false,
                        })
                    }
                    Ok(RunOutcome::Failed {
                        output,
                        reason,
                        usage,
                        ..
                    }) => {
                        settle(
                            "failed",
                            json!({"output":output,"reason":reason}),
                            usage.total_tokens,
                        )?;
                        Err(SdkError::Other(format!(
                            "durable_flow step '{step_key}' failed: {reason}"
                        )))
                    }
                    Ok(RunOutcome::Cancelled {
                        output,
                        reason,
                        usage,
                        ..
                    }) => {
                        settle(
                            "cancelled",
                            json!({"output":output,"reason":reason}),
                            usage.total_tokens,
                        )?;
                        Err(SdkError::Other(format!(
                            "durable_flow step '{step_key}' cancelled: {reason}"
                        )))
                    }
                    Err(err) => {
                        settle("failed", json!({"host_error":true}), 0)?;
                        Err(err)
                    }
                }
            }
        }
    }

    pub async fn agent(
        &self,
        step_key: &str,
        prompt: &str,
        tools: Vec<ToolDef>,
        governance: GovernancePolicy,
    ) -> Result<DurableStepOutput, SdkError> {
        self.execute_step(
            step_key,
            prompt,
            &self.agent_id,
            self.provider.clone(),
            false,
            None,
            "You are a focused task agent.",
            Vec::new(),
            tools,
            governance,
            None,
            None,
            None,
            None,
            false,
        )
        .await
    }

    /// Execute a portable `AgentSpec` step with `RunGroup` slot control and 0-token Step Memoization.
    pub async fn run_spec(
        &self,
        step_key: &str,
        spec: &AgentSpec,
        prompt: &str,
        tainted: bool,
    ) -> Result<DurableStepOutput, SdkError> {
        self.execute_step(
            step_key,
            prompt,
            &spec.id,
            spec.provider.clone(),
            spec.archive,
            spec.recovery.clone(),
            &spec.system_prompt,
            spec.directives.clone(),
            spec.tools.clone(),
            spec.governance.clone(),
            spec.risk_classifier.clone(),
            spec.max_turns,
            spec.on_memory_proposal.clone(),
            spec.on_event.clone(),
            tainted,
        )
        .await
    }
}

pub async fn durable_flow<F, Fut, R>(
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    provider: Arc<dyn LlmProvider>,
    tenant_id: &str,
    group_id: &str,
    agent_id: &str,
    f: F,
) -> Result<R, SdkError>
where
    F: FnOnce(Arc<DurableFlowContext>) -> Fut,
    Fut: Future<Output = Result<R, SdkError>>,
{
    let now_fn = default_now_fn();
    if store.get_run_group(tenant_id, group_id)?.is_none() {
        store.create_run_group(CreateRunGroupCmd {
            tenant_id: tenant_id.to_string(),
            group_id: group_id.to_string(),
            root_agent_id: agent_id.to_string(),
            max_total_runs: None,
            max_concurrent: 4,
            max_unfinished: None,
            max_spawn_depth: 3,
            max_total_tokens: None,
            max_total_cost_usd: None,
            tainted: false,
            now_ms: now_fn(),
        })?;
    }
    let ctx = Arc::new(DurableFlowContext {
        tenant_id: tenant_id.to_string(),
        group_id: group_id.to_string(),
        agent_id: agent_id.to_string(),
        store,
        blob_store,
        provider,
        now_fn,
    });
    f(ctx).await
}
