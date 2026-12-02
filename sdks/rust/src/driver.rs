use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use ds_kernel::{
    AuthorizedToolCall, BudgetUsage, KernelEffect, KernelInput, KernelSnapshot, ResourceOpRequest,
    ResourceOpResult, RunConfig, RunKernel, RunPhase, StepOutput, SuspensionSpec, TerminationReason,
    ToolResultEnvelope,
};
use ds_runtime::{
    AgentStore, AuditEventInput, BlobStore, CommitSuspensionCmd, LeaseToken, MemorySlot,
    UpsertMemoryCmd,
};
use serde_json::Value;

use crate::error::SdkError;
use crate::provider::LlmProvider;
use crate::security::{RiskClassification, RiskClassifier, RiskClassifierInput};
use crate::tool::{ToolRegistry, ToolContext, format_tool_output_with_blob, soft_recoverable_error, system_now_ms};

pub type NowFn = Arc<dyn Fn() -> u64 + Send + Sync>;

pub fn default_now_fn() -> NowFn {
    Arc::new(system_now_ms)
}

pub enum DriveMode {
    Start(RunConfig),
    Resume {
        snapshot: KernelSnapshot,
        input: KernelInput,
    },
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
    pub trigger_trust: String,
    pub tainted: bool,
    pub lease: Option<LeaseToken>,
    pub acked_inbox_ids: Vec<String>,
    pub approval_channel: String,
    pub inline_limit_bytes: usize,
    pub now_fn: NowFn,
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
            trigger_trust: "trusted".to_string(),
            tainted: false,
            lease: None,
            acked_inbox_ids: Vec::new(),
            approval_channel: "approval_ui".to_string(),
            inline_limit_bytes: 8192,
            now_fn: default_now_fn(),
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

pub async fn drive_run(ctx: &DriveRunContext, mode: DriveMode) -> Result<RunOutcome, SdkError> {
    let (mut kernel, mut step): (RunKernel, StepOutput) = match mode {
        DriveMode::Start(cfg) => RunKernel::start(cfg, (ctx.now_fn)())?,
        DriveMode::Resume { snapshot, input } => {
            let mut k = RunKernel::restore(snapshot)?;
            let s = k.step(input, (ctx.now_fn)())?;
            (k, s)
        }
    };

    loop {
        if let Some(ref store) = ctx.store {
            for obs in &step.observations {
                let payload: Value = serde_json::to_value(obs)?;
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

        if step.phase == RunPhase::Terminal {
            for env in step.effects {
                if let KernelEffect::Complete(term) = env.effect {
                    return Ok(match term.reason {
                        TerminationReason::Completed => RunOutcome::Completed {
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            usage: term.usage,
                        },
                        TerminationReason::Cancelled => RunOutcome::Cancelled {
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            reason: "cancelled".to_string(),
                            usage: term.usage,
                        },
                        other => RunOutcome::Failed {
                            run_id: ctx.run_id.clone(),
                            output: term.output,
                            reason: term.fault.unwrap_or_else(|| format!("{other:?}")),
                            usage: term.usage,
                        },
                    });
                }
            }
            return Err(SdkError::Other("terminal phase missing Complete effect".into()));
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

            if let Some(ref store) = ctx.store {
                store.commit_suspension(CommitSuspensionCmd {
                    tenant_id: ctx.tenant_id.clone(),
                    run_id: ctx.run_id.clone(),
                    agent_id: ctx.agent_id.clone(),
                    lease: ctx.lease.clone(),
                    suspension_id: susp.suspension_id.0.clone(),
                    kind: susp.kind.clone(),
                    expires_at_ms: susp.expires_at_ms,
                    snapshot: kernel.snapshot(),
                    acked_inbox_ids: ctx.acked_inbox_ids.clone(),
                    approval_channel: Some(ctx.approval_channel.clone()),
                    now_ms: (ctx.now_fn)(),
                })?;
            }
            return Ok(RunOutcome::Suspended {
                run_id: ctx.run_id.clone(),
                spec: susp,
            });
        }

        let mut futs: Vec<std::pin::Pin<Box<dyn Future<Output = Result<KernelInput, SdkError>> + Send>>> =
            Vec::new();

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
                    futs.push(Box::pin(async move {
                        let turn = prov.complete(req).await?;
                        Ok(KernelInput::ProviderTurn {
                            effect_id: eid,
                            turn,
                        })
                    }));
                }
                KernelEffect::ExecuteTools { calls } => {
                    let eid = env.effect_id;
                    futs.push(Box::pin(async move {
                        let mut results = Vec::with_capacity(calls.len());
                        for c in calls {
                            results.push(execute_authorized_call(c, ctx).await);
                        }
                        Ok(KernelInput::ToolResults {
                            effect_id: eid,
                            results,
                        })
                    }));
                }
                KernelEffect::ResourceOp(op) => {
                    let eid = env.effect_id;
                    let result = execute_resource_op(op, ctx);
                    futs.push(Box::pin(async move {
                        Ok(KernelInput::ResourceResult {
                            effect_id: eid,
                            result,
                        })
                    }));
                }
                KernelEffect::Suspend(_) | KernelEffect::Complete(_) => {}
            }
        }

        let mut next_inputs = Vec::with_capacity(futs.len());
        for f in futs {
            next_inputs.push(f.await?);
        }
        let mut iter = next_inputs.into_iter();
        let first = iter.next().ok_or_else(|| {
            SdkError::Other("active step produced no blocking effects".into())
        })?;
        step = kernel.step(first, (ctx.now_fn)())?;
        for inp in iter {
            step = kernel.step(inp, (ctx.now_fn)())?;
        }
    }
}

async fn execute_authorized_call(
    auth: AuthorizedToolCall,
    ctx: &DriveRunContext,
) -> ToolResultEnvelope {
    let call = auth.call;
    let Some(def) = ctx.tools.get(&call.name).cloned() else {
        return soft_recoverable_error(
            &call.id,
            format!("Tool '{}' is not registered in ToolRegistry", call.name),
        );
    };

    if auth.requires_risk_check {
        let Some(ref clf) = ctx.risk_classifier else {
            return ToolResultEnvelope::DeferRequested {
                call_id: call.id,
                reason: "auto_or_defer policy requires risk_classifier (fail-closed)".into(),
                risk_hint: Some("missing_classifier".into()),
            };
        };
        let input = RiskClassifierInput {
            run_id: ctx.run_id.clone(),
            trigger_trust: ctx.trigger_trust.clone(),
            tainted: ctx.tainted,
            tool_name: call.name.clone(),
            arguments: call.arguments.clone(),
            trust_tier: def.trust_tier,
            side_effect: def.side_effect,
        };
        match tokio::time::timeout(ctx.risk_classifier_timeout, clf.classify(input)).await {
            Err(_) => {
                return ToolResultEnvelope::DeferRequested {
                    call_id: call.id,
                    reason: "risk classifier timeout (fail-closed)".into(),
                    risk_hint: Some("classifier_timeout".into()),
                };
            }
            Ok(Err(err)) => {
                return ToolResultEnvelope::DeferRequested {
                    call_id: call.id,
                    reason: format!("risk classifier error (fail-closed): {err}"),
                    risk_hint: Some("classifier_error".into()),
                };
            }
            Ok(Ok(RiskClassification::Defer { reason, risk_hint })) => {
                return ToolResultEnvelope::DeferRequested {
                    call_id: call.id,
                    reason,
                    risk_hint,
                };
            }
            Ok(Ok(RiskClassification::Allow)) => {}
        }
    }

    let exec_ctx = ToolContext {
        run_id: ctx.run_id.clone(),
        call_id: call.id.clone(),
    };
    match (def.exec)(call.arguments, exec_ctx).await {
        Ok(content) => format_tool_output_with_blob(
            &call.id,
            content,
            &ctx.tenant_id,
            ctx.blob_store.as_deref(),
            ctx.inline_limit_bytes,
        ),
        Err(err) => soft_recoverable_error(&call.id, err),
    }
}

fn parse_memory_slot(raw: &str) -> MemorySlot {
    match raw {
        "instructions" => MemorySlot::Instructions,
        "preferences" => MemorySlot::Preferences,
        "comms_history" => MemorySlot::CommsHistory,
        _ => MemorySlot::ActiveTasks,
    }
}

fn execute_resource_op(op: ResourceOpRequest, ctx: &DriveRunContext) -> ResourceOpResult {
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
                        content: format!("[MEMORY id={} name={}]\n{}", doc.id, doc.name, doc.body_markdown),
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
                match store.search_memory(&ctx.tenant_id, &ctx.agent_id, query.as_deref().unwrap_or(""), top_k as usize) {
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
            ..
        } => {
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
                now_ms: (ctx.now_fn)(),
            }) {
                Ok(doc) => ResourceOpResult::MemoryProposed {
                    call_id,
                    record_id: doc.id,
                    accepted: true,
                    message: "memory persisted".into(),
                },
                Err(err) => ResourceOpResult::Error {
                    call_id,
                    message: err.to_string(),
                },
            }
        }
    }
}
