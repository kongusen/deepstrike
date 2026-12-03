use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use ds_kernel::{GovernancePolicy, RunConfig, SkillMetadata};
use ds_runtime::host_plan::{
    PlanWakeupInput, StepDigestInput, WakeupPlan, compute_step_digest, derive_wakeup_run_id,
    plan_wakeup,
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
    CancelToken, DriveMode, DriveRunContext, LeaseGuard, NowFn, RunOutcome, default_now_fn,
    drive_run,
};
use crate::error::SdkError;
use crate::events::EventCallback;
use crate::provider::LlmProvider;
use crate::security::RiskClassifier;
use crate::tool::{ToolDef, ToolRegistry, create_always_on_tools};

pub type ShouldWakeFn = Arc<dyn Fn(&WakeupBatch) -> bool + Send + Sync>;
pub type DeliverFn = Arc<
    dyn Fn(OutboxMessageRecord) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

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
    pub system_prompt: String,
    pub directives: Vec<String>,
    pub tools: Vec<ToolDef>,
    pub skills: Vec<SkillMetadata>,
    pub governance: GovernancePolicy,
    pub outbox_policy: OutboxPolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
    pub on_event: Option<EventCallback>,
    pub cancel_token: Option<CancelToken>,
    pub should_wake: Option<ShouldWakeFn>,
    pub deliver: Option<DeliverFn>,
    pub lease_ms: u64,
    /// How often a running wakeup renews its lease. `None`: a third of `lease_ms`, at least 1 s.
    pub lease_renew_interval: Option<Duration>,
    pub approval_channel: String,
    pub now_fn: NowFn,
}

impl AlwaysOnWorkerOptions {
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
            system_prompt: "You are an always-on assistant.".into(),
            directives: Vec::new(),
            tools: Vec::new(),
            skills: Vec::new(),
            governance: GovernancePolicy::default(),
            outbox_policy: OutboxPolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
            on_event: None,
            cancel_token: None,
            should_wake: None,
            deliver: None,
            lease_ms: 30_000,
            lease_renew_interval: None,
            approval_channel: "approval_ui".into(),
            now_fn: default_now_fn(),
        }
    }
}

pub struct AlwaysOnWorker {
    opts: AlwaysOnWorkerOptions,
}

/// Renews a wakeup's lease in the background while its run executes. On the first failed
/// renewal it marks the guard lost (the driver then stops the run) and stops renewing.
/// Dropping it stops the renewals.
struct LeaseRenewal(tokio::task::JoinHandle<()>);

impl LeaseRenewal {
    fn spawn(
        store: Arc<dyn AgentStore>,
        mut lease: LeaseToken,
        extend_ms: u64,
        interval: Duration,
        clock: NowFn,
        guard: LeaseGuard,
    ) -> Self {
        Self(tokio::spawn(async move {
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
                        guard.mark_lost(format!(
                            "lost the lease on agent '{}': {err}",
                            lease.agent_id
                        ));
                        return;
                    }
                }
            }
        }))
    }
}

impl Drop for LeaseRenewal {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl AlwaysOnWorker {
    pub fn new(opts: AlwaysOnWorkerOptions) -> Self {
        Self { opts }
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        let clock: NowFn = match now_override {
            Some(fixed) => Arc::new(move || fixed),
            None => self.opts.now_fn.clone(),
        };
        let now = clock();

        self.opts.store.poll_due_timers(now)?;
        self.opts.store.poll_expired_suspensions(now)?;

        let mut woke = false;
        let mut outcome: Option<RunOutcome> = None;

        if let Some(batch) = self.opts.store.claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: self.opts.tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            worker_id: self.opts.worker_id.clone(),
            lease_ms: self.opts.lease_ms,
            now_ms: now,
        })? {
            let exec_rep = self.execute_claimed_batch(&batch, now_override).await?;
            woke = exec_rep.woke;
            outcome = exec_rep.outcome;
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
        let lease = batch.lease.clone();
        let lease_guard = LeaseGuard::new();
        let _renewal = LeaseRenewal::spawn(
            self.opts.store.clone(),
            lease.clone(),
            self.opts.lease_ms,
            self.opts
                .lease_renew_interval
                .unwrap_or_else(|| Duration::from_millis((self.opts.lease_ms / 3).max(1_000))),
            clock.clone(),
            lease_guard.clone(),
        );

        let allow_wake = self
            .opts
            .should_wake
            .as_ref()
            .map(|f| f(batch))
            .unwrap_or(true);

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
                Ok(run_out) => {
                    match &run_out {
                        RunOutcome::Suspended { .. } => {}
                        RunOutcome::Completed {
                            run_id,
                            output,
                            usage,
                        } => {
                            self.opts.store.complete_run(CompleteRunCmd {
                                tenant_id: self.opts.tenant_id.clone(),
                                run_id: run_id.clone(),
                                status: "completed".into(),
                                output_json: json!({ "output": output }),
                                tokens_used: usage.total_tokens,
                                cost_used_usd: 0.0,
                                lease: Some(lease),
                                acked_inbox_ids: acked_ids,
                                now_ms: clock(),
                            })?;
                        }
                        RunOutcome::Failed {
                            run_id,
                            output,
                            reason,
                            usage,
                        } => {
                            self.opts.store.complete_run(CompleteRunCmd {
                                tenant_id: self.opts.tenant_id.clone(),
                                run_id: run_id.clone(),
                                status: "failed".into(),
                                output_json: json!({ "output": output, "reason": reason }),
                                tokens_used: usage.total_tokens,
                                cost_used_usd: 0.0,
                                lease: Some(lease),
                                acked_inbox_ids: acked_ids,
                                now_ms: clock(),
                            })?;
                        }
                        RunOutcome::Cancelled {
                            run_id,
                            output,
                            reason,
                            usage,
                        } => {
                            self.opts.store.complete_run(CompleteRunCmd {
                                tenant_id: self.opts.tenant_id.clone(),
                                run_id: run_id.clone(),
                                status: "cancelled".into(),
                                output_json: json!({ "output": output, "reason": reason }),
                                tokens_used: usage.total_tokens,
                                cost_used_usd: 0.0,
                                lease: Some(lease),
                                acked_inbox_ids: acked_ids,
                                now_ms: clock(),
                            })?;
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
            let msg_id = msg.id.clone();
            match deliver_fn(msg).await {
                Ok(()) => {
                    self.opts.store.mark_outbox_delivered(MarkOutboxDeliveredCmd {
                        tenant_id: self.opts.tenant_id.clone(),
                        message_id: msg_id,
                        now_ms: clock(),
                    })?;
                    delivered_outbox += 1;
                }
                Err(_) => {
                    self.opts.store.mark_outbox_failed(MarkOutboxFailedCmd {
                        tenant_id: self.opts.tenant_id.clone(),
                        message_id: msg_id,
                        retry_after_ms: 60_000,
                        now_ms: clock(),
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
    ) -> Result<RunOutcome, SdkError> {
        let store = &self.opts.store;
        let tenant_id = &self.opts.tenant_id;
        // Every attempt at this wakeup drives the same run. If an earlier attempt was
        // interrupted after checkpointing, continue from there: its calls keep their ids, so
        // the effect journal recognises the ones that already started.
        let derived_run_id = derive_wakeup_run_id(batch);
        let checkpoint = store.load_run_checkpoint(tenant_id, &derived_run_id)?;

        let loaded = if batch.primary.kind == "suspension_resolved" && checkpoint.is_none() {
            let susp_id = batch
                .primary
                .payload_json
                .get("suspension_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(
                store
                    .load_suspension(tenant_id, susp_id)?
                    .ok_or_else(|| SdkError::Other(format!("Suspended run not found for '{susp_id}'")))?,
            )
        } else {
            None
        };

        let run_id = loaded
            .as_ref()
            .map(|l| l.run_id.clone())
            .unwrap_or_else(|| derived_run_id.clone());
        let mut all_tools = self.opts.tools.clone();
        all_tools.extend(create_always_on_tools(
            store.clone(),
            tenant_id.clone(),
            self.opts.agent_id.clone(),
            run_id,
            self.opts.outbox_policy.clone(),
            now_fn.clone(),
        ));
        let registry = ToolRegistry::new(all_tools);

        // Only a run that starts from scratch needs memory and skills for its prompt.
        let fresh = checkpoint.is_none() && loaded.is_none();
        let (memory_index, skills) = if fresh {
            let store_skills = store.list_skill_catalog(tenant_id, &self.opts.agent_id)?;
            (
                store.list_memory_index(tenant_id, &self.opts.agent_id)?,
                if store_skills.is_empty() {
                    self.opts.skills.clone()
                } else {
                    store_skills
                },
            )
        } else {
            (Vec::new(), Vec::new())
        };

        let plan = plan_wakeup(PlanWakeupInput {
            tenant_id: tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            batch: batch.clone(),
            suspension: loaded,
            checkpoint,
            system_prompt: self.opts.system_prompt.clone(),
            directives: self.opts.directives.clone(),
            memory_index,
            skills,
            tools: registry.schemas(),
            governance: self.opts.governance.clone(),
            now_ms: now_fn(),
        })?;

        let (run_id, trigger_trust, tainted, mode) = match plan {
            WakeupPlan::Start {
                run_id,
                trigger_trust,
                tainted,
                create_run_cmd,
                config,
            } => {
                // Idempotent: a retry after a failure before any checkpoint starts the run over.
                store.create_run(create_run_cmd)?;
                (run_id, trigger_trust, tainted, DriveMode::Start(config))
            }
            WakeupPlan::Resume {
                run_id,
                trigger_trust,
                tainted,
                snapshot,
                input,
                ..
            } => (run_id, trigger_trust, tainted, DriveMode::Resume { snapshot, input }),
            WakeupPlan::Checkpoint {
                run_id,
                trigger_trust,
                tainted,
                snapshot,
            } => (run_id, trigger_trust, tainted, DriveMode::Checkpoint(snapshot)),
        };

        let ctx = DriveRunContext {
            tenant_id: tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            run_id,
            provider: self.opts.provider.clone(),
            tools: registry,
            store: Some(store.clone()),
            blob_store: self.opts.blob_store.clone(),
            risk_classifier: self.opts.risk_classifier.clone(),
            risk_classifier_timeout: self.opts.risk_classifier_timeout,
            default_tool_timeout_ms: self.opts.default_tool_timeout_ms,
            max_run_wall_ms: self.opts.max_run_wall_ms,
            on_event: self.opts.on_event.clone(),
            trigger_trust,
            tainted,
            lease: Some(batch.lease.clone()),
            acked_inbox_ids: acked_ids.to_vec(),
            approval_channel: self.opts.approval_channel.clone(),
            inline_limit_bytes: 8192,
            now_fn,
            lease_guard: Some(lease_guard.clone()),
            cancel_token: self.opts.cancel_token.clone(),
        };
        drive_run(&ctx, mode).await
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
    pub async fn agent(
        &self,
        step_key: &str,
        prompt: &str,
        tools: Vec<ToolDef>,
        governance: GovernancePolicy,
    ) -> Result<DurableStepOutput, SdkError> {
        let registry = ToolRegistry::new(tools);
        let system_prompt = "You are a focused task agent.";
        let digest = compute_step_digest(StepDigestInput {
            step_key: step_key.to_string(),
            prompt: prompt.to_string(),
            system_prompt: system_prompt.to_string(),
            tools: registry.schemas(),
            governance: governance.clone(),
            model_id: String::new(),
        });
        let run_id = format!("{}:{}:{}", self.group_id, step_key, &Uuid::new_v4().to_string()[..6]);

        match self.store.acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            run_id: run_id.clone(),
            agent_id: self.agent_id.clone(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_tainted: false,
            step_memo_key: Some(step_key.to_string()),
            input_digest: Some(digest),
            now_ms: (self.now_fn)(),
        })? {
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
            GroupSlotOutcome::Admitted { tainted } => {
                let cfg = RunConfig {
                    run_id: run_id.clone(),
                    goal: prompt.to_string(),
                    system_prompt: system_prompt.into(),
                    directives: Vec::new(),
                    initial_knowledge: Vec::new(),
                    memory_index: Vec::new(),
                    memory_writes_enabled: false,
                    skills: Vec::new(),
                    tools: registry.schemas(),
                    exposure_baseline: None,
                    governance,
                    repeat_fuse: Default::default(),
                    budget: Default::default(),
                    context: Default::default(),
                    prompt_budget: Default::default(),
                };
                let ctx = DriveRunContext {
                    tenant_id: self.tenant_id.clone(),
                    agent_id: self.agent_id.clone(),
                    run_id: run_id.clone(),
                    provider: self.provider.clone(),
                    tools: registry,
                    store: Some(self.store.clone()),
                    blob_store: self.blob_store.clone(),
                    risk_classifier: None,
                    risk_classifier_timeout: Duration::from_secs(5),
                    default_tool_timeout_ms: None,
                    max_run_wall_ms: None,
                    on_event: None,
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
                let outcome = drive_run(&ctx, DriveMode::Start(cfg)).await?;
                match outcome {
                    RunOutcome::Suspended {
                        run_id,
                        spec,
                        snapshot,
                    } => Err(SdkError::Suspended {
                        run_id,
                        suspension_id: spec.suspension_id.0,
                        suspension_kind: spec.kind,
                        step_key: step_key.to_string(),
                        snapshot,
                    }),
                    RunOutcome::Completed { output, usage, .. } => {
                        self.store.complete_run(CompleteRunCmd {
                            tenant_id: self.tenant_id.clone(),
                            run_id,
                            status: "completed".into(),
                            output_json: json!({ "output": output }),
                            tokens_used: usage.total_tokens,
                            cost_used_usd: 0.0,
                            lease: None,
                            acked_inbox_ids: Vec::new(),
                            now_ms: (self.now_fn)(),
                        })?;
                        Ok(DurableStepOutput {
                            output,
                            memo_hit: false,
                        })
                    }
                    other => Err(SdkError::Other(format!(
                        "durable_flow step '{step_key}' did not complete: {other:?}"
                    ))),
                }
            }
        }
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
