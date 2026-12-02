use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use ds_kernel::{
    ApprovalDecision, GovernancePolicy, KernelInput, RunConfig, SuspensionResolution,
    ToolResultEnvelope,
};
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, AgentStore, BlobStore, ClaimWakeupCmd, CompleteRunCmd,
    CreateRunCmd, CreateRunGroupCmd, GroupSlotOutcome, MarkOutboxDeliveredCmd, MarkOutboxFailedCmd,
    NackWakeupCmd, OutboxMessageRecord, OutboxPolicy, WakeupBatch,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::driver::{DriveMode, DriveRunContext, NowFn, RunOutcome, default_now_fn, drive_run};
use crate::error::SdkError;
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
    pub governance: GovernancePolicy,
    pub outbox_policy: OutboxPolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub should_wake: Option<ShouldWakeFn>,
    pub deliver: Option<DeliverFn>,
    pub lease_ms: u64,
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
            governance: GovernancePolicy::default(),
            outbox_policy: OutboxPolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            should_wake: None,
            deliver: None,
            lease_ms: 30_000,
            approval_channel: "approval_ui".into(),
            now_fn: default_now_fn(),
        }
    }
}

pub struct AlwaysOnWorker {
    opts: AlwaysOnWorkerOptions,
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
            woke = true;
            let mut acked_ids = Vec::with_capacity(1 + batch.coalesced_items.len());
            acked_ids.push(batch.primary.id.clone());
            for item in &batch.coalesced_items {
                acked_ids.push(item.id.clone());
            }
            let lease = batch.lease.clone();

            let allow_wake = self
                .opts
                .should_wake
                .as_ref()
                .map(|f| f(&batch))
                .unwrap_or(true);

            if !allow_wake {
                self.opts.store.ack_wakeup(AckWakeupCmd {
                    lease,
                    event_ids: acked_ids,
                    release_lease: true,
                    now_ms: clock(),
                })?;
            } else {
                match self.execute_wakeup(&batch, &acked_ids, clock.clone()).await {
                    Ok(run_out) => {
                        match &run_out {
                            RunOutcome::Suspended { .. } => {}
                            RunOutcome::Completed { run_id, output, usage } => {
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
                            RunOutcome::Failed { run_id, output, reason, usage } => {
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
                            RunOutcome::Cancelled { run_id, output, reason, usage } => {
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
        }

        let mut delivered_outbox = 0;
        if let Some(ref deliver_fn) = self.opts.deliver {
            let due = self.opts.store.poll_due_outbox(clock(), 20)?;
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
        }

        Ok(TickReport {
            woke,
            outcome,
            delivered_outbox,
        })
    }

    async fn execute_wakeup(
        &self,
        batch: &WakeupBatch,
        acked_ids: &[String],
        now_fn: NowFn,
    ) -> Result<RunOutcome, SdkError> {
        let is_resume = batch.primary.kind == "suspension_resolved";
        let run_id = if is_resume {
            batch
                .primary
                .payload_json
                .get("run_id")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("run-{}", Uuid::new_v4()))
        } else {
            format!("run-{}", Uuid::new_v4())
        };

        let mut all_tools = self.opts.tools.clone();
        all_tools.extend(create_always_on_tools(
            self.opts.store.clone(),
            self.opts.tenant_id.clone(),
            self.opts.agent_id.clone(),
            run_id.clone(),
            self.opts.outbox_policy.clone(),
            now_fn.clone(),
        ));
        let registry = ToolRegistry::new(all_tools);
        let untrusted = matches!(batch.primary.source.as_str(), "webhook" | "email");

        if is_resume {
            let susp_id = batch
                .primary
                .payload_json
                .get("suspension_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let loaded = self
                .opts
                .store
                .load_suspension(&self.opts.tenant_id, &susp_id)?
                .ok_or_else(|| SdkError::Other(format!("Suspended run not found for '{susp_id}'")))?;

            let p = &batch.primary.payload_json;
            let resolution = if p.get("timed_out").and_then(|v| v.as_bool()) == Some(true) {
                SuspensionResolution::TimedOut {
                    reason: "suspension expired".into(),
                }
            } else if let Some(decs_val) = p.get("decisions") {
                let decisions: Vec<ApprovalDecision> = serde_json::from_value(decs_val.clone())?;
                SuspensionResolution::Approval {
                    decisions,
                    abort_turn_on_deny: p
                        .get("abort_turn_on_deny")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                }
            } else if let Some(ext) = p.get("external_tool_result") {
                let result: ToolResultEnvelope = serde_json::from_value(ext.clone())?;
                SuspensionResolution::ExternalToolResult { result }
            } else {
                return Err(SdkError::Other(format!(
                    "Unsupported suspension_resolved payload for '{susp_id}'"
                )));
            };

            let ctx = DriveRunContext {
                tenant_id: self.opts.tenant_id.clone(),
                agent_id: self.opts.agent_id.clone(),
                run_id: loaded.run_id.clone(),
                provider: self.opts.provider.clone(),
                tools: registry,
                store: Some(self.opts.store.clone()),
                blob_store: self.opts.blob_store.clone(),
                risk_classifier: self.opts.risk_classifier.clone(),
                risk_classifier_timeout: self.opts.risk_classifier_timeout,
                trigger_trust: if untrusted {
                    "untrusted_external".into()
                } else {
                    "trusted".into()
                },
                tainted: loaded.tainted,
                lease: Some(batch.lease.clone()),
                acked_inbox_ids: acked_ids.to_vec(),
                approval_channel: self.opts.approval_channel.clone(),
                inline_limit_bytes: 8192,
                now_fn,
            };
            return drive_run(
                &ctx,
                DriveMode::Resume {
                    snapshot: loaded.snapshot,
                    input: KernelInput::SuspensionResolved {
                        suspension_id: ds_kernel::SuspensionId(susp_id),
                        resolution,
                    },
                },
            )
            .await;
        }

        let memory_index = self
            .opts
            .store
            .list_memory_index(&self.opts.tenant_id, &self.opts.agent_id)?;
        let skills = self
            .opts
            .store
            .list_skill_catalog(&self.opts.tenant_id, &self.opts.agent_id)?;
        let goal = batch
            .primary
            .payload_json
            .get("goal")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("[WAKEUP kind={}] {}", batch.primary.kind, batch.primary.payload_json));

        self.opts.store.create_run(CreateRunCmd {
            tenant_id: self.opts.tenant_id.clone(),
            run_id: run_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            group_id: None,
            parent_run_id: None,
            spawn_depth: 0,
            thread_id: None,
            step_memo_key: None,
            input_digest: None,
            tainted: untrusted,
            now_ms: now_fn(),
        })?;

        let cfg = RunConfig {
            run_id: run_id.clone(),
            goal,
            system_prompt: self.opts.system_prompt.clone(),
            directives: self.opts.directives.clone(),
            initial_knowledge: Vec::new(),
            memory_index,
            memory_writes_enabled: true,
            skills,
            tools: registry.schemas(),
            exposure_baseline: None,
            governance: self.opts.governance.clone(),
            repeat_fuse: Default::default(),
            budget: Default::default(),
            context: Default::default(),
            prompt_budget: Default::default(),
        };

        let ctx = DriveRunContext {
            tenant_id: self.opts.tenant_id.clone(),
            agent_id: self.opts.agent_id.clone(),
            run_id,
            provider: self.opts.provider.clone(),
            tools: registry,
            store: Some(self.opts.store.clone()),
            blob_store: self.opts.blob_store.clone(),
            risk_classifier: self.opts.risk_classifier.clone(),
            risk_classifier_timeout: self.opts.risk_classifier_timeout,
            trigger_trust: if untrusted {
                "untrusted_external".into()
            } else {
                "trusted".into()
            },
            tainted: untrusted,
            lease: Some(batch.lease.clone()),
            acked_inbox_ids: acked_ids.to_vec(),
            approval_channel: self.opts.approval_channel.clone(),
            inline_limit_bytes: 8192,
            now_fn,
        };
        drive_run(&ctx, DriveMode::Start(cfg)).await
    }
}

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
        let mut hasher = Sha256::new();
        hasher.update(serde_json::to_vec(&json!({ "stepKey": step_key, "prompt": prompt }))?);
        let digest = format!("{:x}", hasher.finalize());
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
                let registry = ToolRegistry::new(tools);
                let cfg = RunConfig {
                    run_id: run_id.clone(),
                    goal: prompt.to_string(),
                    system_prompt: "You are a focused task agent.".into(),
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
                    trigger_trust: "trusted".into(),
                    tainted,
                    lease: None,
                    acked_inbox_ids: Vec::new(),
                    approval_channel: "approval_ui".into(),
                    inline_limit_bytes: 8192,
                    now_fn: self.now_fn.clone(),
                };
                let outcome = drive_run(&ctx, DriveMode::Start(cfg)).await?;
                match outcome {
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
                    other => Err(SdkError::Other(format!("durable_flow step '{step_key}' did not complete: {other:?}"))),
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
