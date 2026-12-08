use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use ds_kernel::{
    ApprovalDecision, ApprovalRequestItem, BudgetConfig, HostControlCommand, InitialKnowledgeItem,
    KernelInput, MemoryIndexEntry, RunConfig, SuspensionKind, SuspensionResolution, TurnMessage,
};
use ds_runtime::{
    AcquireGroupSlotCmd, AgentStore, BlobStore, CompleteRunCmd, CreateRunGroupCmd, GroupSlotOutcome,
};
use serde_json::{Value, json};
use tokio::sync::{Notify, Semaphore, watch};
use uuid::Uuid;

use crate::driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, MemoryProposalDecision,
    MemoryProposalFn, NowFn, PreparedRequestFn, RunOutcome, drive_run,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunLineage};
use crate::facade::AgentSpec;
use crate::tool::{SideEffect, ToolDef, ToolRegistry, TrustTier, fn_tool};

const PINNED_MEMORY_BUDGET_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SubagentContextMode {
    #[default]
    Isolated,
    InheritSummary,
    ForkPrefix,
}

impl SubagentContextMode {
    fn parse(raw: &str) -> Self {
        match raw {
            "inherit_summary" => Self::InheritSummary,
            "fork_prefix" => Self::ForkPrefix,
            _ => Self::Isolated,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SubagentMemoryPolicy {
    #[default]
    InheritPinnedReadonly,
    Isolated,
    OwnNamespace,
}

#[derive(Debug, Clone)]
pub struct SubagentPolicy {
    pub context_mode: SubagentContextMode,
    pub memory_policy: SubagentMemoryPolicy,
    pub allow_memory_writes: bool,
    pub can_spawn_subagents: bool,
}

impl Default for SubagentPolicy {
    fn default() -> Self {
        Self {
            context_mode: SubagentContextMode::Isolated,
            memory_policy: SubagentMemoryPolicy::InheritPinnedReadonly,
            allow_memory_writes: false,
            can_spawn_subagents: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChildApprovalRequest {
    pub child_run_id: String,
    pub agent_id: String,
    pub parent_run_id: String,
    pub parent_call_id: String,
    pub suspension_id: String,
    pub requests: Vec<ApprovalRequestItem>,
}

pub type ChildApprovalFn = Arc<
    dyn Fn(
            ChildApprovalRequest,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<ApprovalDecision>, SdkError>> + Send>>
        + Send
        + Sync,
>;

pub type CostEstimatorFn = Arc<dyn Fn(&ds_kernel::BudgetUsage) -> f64 + Send + Sync>;

#[derive(Clone)]
pub struct DelegationPolicy {
    pub max_concurrent: usize,
    pub max_depth: u32,
    pub max_total_runs: Option<u32>,
    pub max_total_tokens: Option<u64>,
    pub max_total_cost_usd: Option<f64>,
    pub estimate_cost_usd: Option<CostEstimatorFn>,
    pub allow_background: bool,
    pub shared_memory_agent_id: Option<String>,
    pub on_child_approval: Option<ChildApprovalFn>,
}

impl Default for DelegationPolicy {
    fn default() -> Self {
        Self {
            max_concurrent: 4,
            max_depth: 3,
            max_total_runs: None,
            max_total_tokens: None,
            max_total_cost_usd: None,
            estimate_cost_usd: None,
            allow_background: true,
            shared_memory_agent_id: None,
            on_child_approval: None,
        }
    }
}

pub struct SubagentCoordinatorOptions {
    pub agents: Vec<AgentSpec>,
    pub parent_run_id: String,
    pub parent_agent_id: String,
    pub tenant_id: String,
    pub group_id: String,
    pub depth: u32,
    pub tainted: bool,
    pub store: Option<Arc<dyn AgentStore>>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub on_event: Option<EventCallback>,
    pub parent_cancel: Option<CancelToken>,
    pub delegation: Option<DelegationPolicy>,
    pub now_fn: NowFn,
}

#[derive(Clone)]
struct ChildRunRecord {
    agent_id: String,
    status: String,
    output: Option<String>,
    error: Option<String>,
    history: Vec<TurnMessage>,
    cancel_token: CancelToken,
    done_tx: watch::Sender<Option<Value>>,
    done_rx: watch::Receiver<Option<Value>>,
}

fn format_child_history(
    prior: &[TurnMessage],
    goal: &str,
    last_turns: &[TurnMessage],
    final_output: &str,
) -> Vec<TurnMessage> {
    let mut out = prior.to_vec();
    out.push(TurnMessage::User {
        content: goal.to_string(),
        attachments: Vec::new(),
    });
    if last_turns.len() > prior.len() {
        out.extend_from_slice(&last_turns[prior.len()..]);
    }
    out.push(TurnMessage::Assistant {
        content: final_output.to_string(),
        tool_calls: Vec::new(),
        replay_envelope: None,
    });
    out
}

pub struct SubagentCoordinator {
    pub tenant_id: String,
    pub parent_run_id: String,
    pub parent_agent_id: String,
    pub group_id: String,
    pub depth: u32,
    /// Shared with the parent run's `DriveRunContext::taint_cell`: the parent's taint flows to
    /// children it spawns, and a child's taint flows back with its output (INV-11).
    tainted: Arc<AtomicBool>,
    store: Option<Arc<dyn AgentStore>>,
    blob_store: Option<Arc<dyn BlobStore>>,
    on_event: Option<EventCallback>,
    parent_cancel: Option<CancelToken>,
    delegation: DelegationPolicy,
    now_fn: NowFn,
    agents: HashMap<String, AgentSpec>,
    children: Arc<Mutex<HashMap<String, ChildRunRecord>>>,
    pending_notices: Mutex<Vec<HostControlCommand>>,
    last_parent_state_turn: Mutex<String>,
    last_parent_turns: Mutex<Vec<TurnMessage>>,
    sem: Arc<Semaphore>,
    group_ensured: Mutex<bool>,
    total_started: Mutex<u32>,
    total_tokens: Mutex<u64>,
    total_cost_usd: Mutex<f64>,
    bg_notify: Arc<Notify>,
}

impl SubagentCoordinator {
    pub fn new(opts: SubagentCoordinatorOptions) -> Arc<Self> {
        let delegation = opts.delegation.unwrap_or_default();
        let max_concurrent = delegation.max_concurrent.max(1);
        let mut agents = HashMap::new();
        for a in opts.agents {
            agents.insert(a.id.clone(), a);
        }
        let group_id = if opts.group_id.is_empty() {
            format!("grp:{}", opts.parent_run_id)
        } else {
            opts.group_id
        };
        Arc::new(Self {
            tenant_id: opts.tenant_id,
            parent_run_id: opts.parent_run_id,
            parent_agent_id: opts.parent_agent_id,
            group_id,
            depth: opts.depth,
            tainted: Arc::new(AtomicBool::new(opts.tainted)),
            store: opts.store,
            blob_store: opts.blob_store,
            on_event: opts.on_event,
            parent_cancel: opts.parent_cancel,
            delegation,
            now_fn: opts.now_fn,
            agents,
            children: Arc::new(Mutex::new(HashMap::new())),
            pending_notices: Mutex::new(Vec::new()),
            last_parent_state_turn: Mutex::new(String::new()),
            last_parent_turns: Mutex::new(Vec::new()),
            sem: Arc::new(Semaphore::new(max_concurrent)),
            group_ensured: Mutex::new(false),
            total_started: Mutex::new(0),
            total_tokens: Mutex::new(0),
            total_cost_usd: Mutex::new(0.0),
            bg_notify: Arc::new(Notify::new()),
        })
    }

    pub fn record_parent_request(&self, req: &ds_kernel::PreparedRequest) {
        *self
            .last_parent_state_turn
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = req.state_turn.clone();
        *self
            .last_parent_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = req.turns.clone();
    }

    /// Monotonically mark this coordinator tainted when the parent becomes tainted mid-run (INV-11).
    pub fn mark_tainted(&self) {
        self.tainted.store(true, Ordering::SeqCst);
    }

    pub fn is_tainted(&self) -> bool {
        self.tainted.load(Ordering::SeqCst)
    }

    /// The taint cell to hand the parent run as `DriveRunContext::taint_cell`, so the parent and
    /// its sub-agents share one monotonic taint flag.
    pub fn taint_cell(&self) -> Arc<AtomicBool> {
        self.tainted.clone()
    }

    pub fn drain_notices(&self) -> Vec<HostControlCommand> {
        let mut guard = self
            .pending_notices
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    }

    pub fn list_available_agents(&self) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = self
            .agents
            .values()
            .map(|a| {
                let desc = a
                    .description
                    .clone()
                    .unwrap_or_else(|| a.system_prompt.chars().take(120).collect());
                (a.id.clone(), desc)
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    pub fn cancel_all(&self, reason: &str) {
        let cancel_reason = if reason == "user_requested" {
            ds_kernel::CancelReason::UserRequested
        } else {
            ds_kernel::CancelReason::Other(reason.to_string())
        };
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        for rec in map.values_mut() {
            if rec.status == "running" {
                rec.status = "cancelled".to_string();
                rec.cancel_token.cancel_with(cancel_reason.clone());
            }
        }
    }

    fn ensure_group(&self) -> Result<(), SdkError> {
        let Some(ref store) = self.store else {
            return Ok(());
        };
        let mut guard = self.group_ensured.lock().unwrap_or_else(|e| e.into_inner());
        if *guard {
            return Ok(());
        }
        if store
            .get_run_group(&self.tenant_id, &self.group_id)?
            .is_none()
        {
            store.create_run_group(CreateRunGroupCmd {
                tenant_id: self.tenant_id.clone(),
                group_id: self.group_id.clone(),
                root_agent_id: self.parent_agent_id.clone(),
                max_total_runs: self.delegation.max_total_runs,
                max_concurrent: self.delegation.max_concurrent.max(1) as u32,
                max_spawn_depth: self.delegation.max_depth.max(1),
                max_total_tokens: self.delegation.max_total_tokens,
                max_total_cost_usd: self.delegation.max_total_cost_usd,
                tainted: self.is_tainted(),
                now_ms: (self.now_fn)(),
            })?;
        }
        *guard = true;
        Ok(())
    }

    fn build_child_context(
        &self,
        spec: &AgentSpec,
        child_tainted: bool,
        context_mode: SubagentContextMode,
        artifact_refs: &[String],
    ) -> Result<
        (
            Vec<InitialKnowledgeItem>,
            Vec<MemoryIndexEntry>,
            bool,
            Vec<TurnMessage>,
        ),
        SdkError,
    > {
        let mut initial_knowledge = Vec::new();
        let mut memory_index = Vec::new();
        let policy = spec.subagent_policy.clone().unwrap_or_default();

        if context_mode == SubagentContextMode::InheritSummary {
            let state_turn = self
                .last_parent_state_turn
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if !state_turn.is_empty() {
                initial_knowledge.push(InitialKnowledgeItem {
                    key: "parent_task_summary".into(),
                    content: state_turn,
                    pinned: false,
                });
            }
        }
        if !artifact_refs.is_empty() {
            let bullets = artifact_refs
                .iter()
                .map(|r| format!("- {r}"))
                .collect::<Vec<_>>()
                .join("\n");
            initial_knowledge.push(InitialKnowledgeItem {
                key: "handoff_artifacts".into(),
                content: format!("Referenced parent artifacts / handles:\n{bullets}"),
                pinned: false,
            });
        }

        let history = if context_mode == SubagentContextMode::ForkPrefix {
            self.last_parent_turns
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        } else {
            Vec::new()
        };

        let mut memory_writes_enabled = false;
        if let Some(ref store) = self.store {
            if policy.memory_policy != SubagentMemoryPolicy::Isolated {
                let mut used_bytes = 0usize;
                let mut push_doc = |prefix: &str, doc: ds_runtime::MemoryDocument| {
                    let body_len = doc.body_markdown.len();
                    if doc.pinned && used_bytes + body_len <= PINNED_MEMORY_BUDGET_BYTES {
                        used_bytes += body_len;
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
                    } else if policy.memory_policy == SubagentMemoryPolicy::OwnNamespace {
                        memory_index.push(doc.to_index_entry());
                    }
                };
                match policy.memory_policy {
                    SubagentMemoryPolicy::InheritPinnedReadonly => {
                        let shared_id = self
                            .delegation
                            .shared_memory_agent_id
                            .as_deref()
                            .unwrap_or(&self.parent_agent_id);
                        for doc in store.list_memory_documents(&self.tenant_id, shared_id, None)? {
                            if doc.pinned {
                                push_doc("shared_memory", doc);
                            }
                        }
                        memory_writes_enabled = policy.allow_memory_writes && !child_tainted;
                    }
                    SubagentMemoryPolicy::OwnNamespace => {
                        for doc in store.list_memory_documents(&self.tenant_id, &spec.id, None)? {
                            push_doc("memory", doc);
                        }
                        if let Some(ref shared_id) = self.delegation.shared_memory_agent_id {
                            for doc in
                                store.list_memory_documents(&self.tenant_id, shared_id, None)?
                            {
                                if doc.pinned {
                                    push_doc("shared_memory", doc);
                                }
                            }
                        }
                        memory_writes_enabled = policy.allow_memory_writes && !child_tainted;
                    }
                    SubagentMemoryPolicy::Isolated => {}
                }
            }
        }
        if child_tainted {
            memory_writes_enabled = false;
        }
        Ok((
            initial_knowledge,
            memory_index,
            memory_writes_enabled,
            history,
        ))
    }

    fn execute_child_run(
        self: Arc<Self>,
        spec: AgentSpec,
        child_run_id: String,
        parent_call_id: String,
        goal: String,
        prior_history: Option<Vec<TurnMessage>>,
        context_mode: SubagentContextMode,
        artifact_refs: Vec<String>,
        background: bool,
        child_cancel: CancelToken,
    ) -> Pin<Box<dyn Future<Output = Value> + Send>> {
        Box::pin(async move {
            let _permit = match self.sem.acquire().await {
                Ok(p) => p,
                Err(_) => {
                    return json!({ "status": "failed", "child_run_id": child_run_id, "error": "semaphore closed" });
                }
            };

            let watch_handle = self.parent_cancel.clone().map(|ptok| {
                let ctok = child_cancel.clone();
                tokio::spawn(async move {
                    let reason = ptok.cancelled().await;
                    ctok.cancel_with(reason);
                })
            });

            let res = async {
                if let Some(max_tokens) = self.delegation.max_total_tokens {
                    let used = *self.total_tokens.lock().unwrap_or_else(|e| e.into_inner());
                    if used >= max_tokens {
                        return Ok::<Value, SdkError>(json!({
                            "status": "error",
                            "child_run_id": child_run_id,
                            "error": "max_total_tokens_exceeded"
                        }));
                    }
                }
                if let Some(max_cost) = self.delegation.max_total_cost_usd {
                    let used = *self.total_cost_usd.lock().unwrap_or_else(|e| e.into_inner());
                    if used >= max_cost {
                        return Ok::<Value, SdkError>(json!({
                            "status": "error",
                            "child_run_id": child_run_id,
                            "error": "max_total_cost_usd_exceeded"
                        }));
                    }
                }

                let child_depth = self.depth + 1;
                let child_tainted = self.is_tainted();
                if let Some(ref store) = self.store {
                    self.ensure_group()?;
                    if let GroupSlotOutcome::MemoHit { output_json } =
                        store.acquire_group_slot(AcquireGroupSlotCmd {
                            tenant_id: self.tenant_id.clone(),
                            group_id: self.group_id.clone(),
                            run_id: child_run_id.clone(),
                            agent_id: spec.id.clone(),
                            parent_run_id: Some(self.parent_run_id.clone()),
                            spawn_depth: child_depth,
                            parent_tainted: child_tainted,
                            step_memo_key: None,
                            input_digest: None,
                            now_ms: (self.now_fn)(),
                        })?
                    {
                        let out = output_json
                            .get("output")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        return Ok(json!({
                            "status": "completed",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "output": out,
                        }));
                    }
                }

                let (init_know, mem_idx, mem_writes, built_hist) = self.build_child_context(
                    &spec,
                    child_tainted,
                    context_mode,
                    &artifact_refs,
                )?;
                let start_history = prior_history.unwrap_or(built_hist);

                let policy = spec.subagent_policy.clone().unwrap_or_default();
                let mut child_tools = spec.tools.clone();
                let mut nested_coord: Option<Arc<SubagentCoordinator>> = None;
                if policy.can_spawn_subagents
                    && !spec.subagents.is_empty()
                    && child_depth < self.delegation.max_depth
                {
                    let nested = SubagentCoordinator::new(SubagentCoordinatorOptions {
                        agents: spec.subagents.clone(),
                        parent_run_id: child_run_id.clone(),
                        parent_agent_id: spec.id.clone(),
                        tenant_id: self.tenant_id.clone(),
                        group_id: self.group_id.clone(),
                        depth: child_depth,
                        tainted: child_tainted,
                        store: self.store.clone(),
                        blob_store: self.blob_store.clone(),
                        on_event: self.on_event.clone(),
                        parent_cancel: Some(child_cancel.clone()),
                        delegation: Some(self.delegation.clone()),
                        now_fn: self.now_fn.clone(),
                    });
                    child_tools.extend(create_subagent_tools(nested.clone()));
                    nested_coord = Some(nested);
                }

                let registry = ToolRegistry::new(child_tools);
                let lineage = RunLineage {
                    group_id: self.group_id.clone(),
                    parent_run_id: Some(self.parent_run_id.clone()),
                    parent_call_id: Some(parent_call_id.clone()),
                    depth: child_depth,
                    agent_id: spec.id.clone(),
                };

                let last_turns = Arc::new(Mutex::new(start_history.clone()));
                let lt_clone = last_turns.clone();
                let nested_clone = nested_coord.clone();
                let on_prepared: PreparedRequestFn = Arc::new(move |req| {
                    *lt_clone.lock().unwrap_or_else(|e| e.into_inner()) = req.turns.clone();
                    if let Some(ref nc) = nested_clone {
                        nc.record_parent_request(req);
                    }
                });

                let on_event: Option<EventCallback> =
                    match (spec.on_event.clone(), self.on_event.clone()) {
                        (None, None) => None,
                        (Some(s), None) => Some(s),
                        (None, Some(p)) => Some(p),
                        (Some(s), Some(p)) => Some(Arc::new(move |ev| {
                            s(ev.clone());
                            p(ev);
                        })),
                    };

                let user_poll = spec.poll_control.clone();
                let nested_poll = nested_coord.clone();
                let poll_control: Option<ControlPoller> =
                    if user_poll.is_some() || nested_poll.is_some() {
                        Some(Arc::new(move || {
                            let up = user_poll.clone();
                            let np = nested_poll.clone();
                            Box::pin(async move {
                                let mut out = match up {
                                    Some(f) => f().await,
                                    None => Vec::new(),
                                };
                                if let Some(nc) = np {
                                    out.extend(nc.drain_notices());
                                }
                                out
                            })
                        }))
                    } else {
                        None
                    };

                let on_memory_proposal: Option<MemoryProposalFn> = if child_tainted {
                    Some(Arc::new(|_p| {
                        Box::pin(async {
                            Ok(MemoryProposalDecision::rejected(
                                "tainted subagent cannot propose persistent memory",
                            ))
                        })
                    }))
                } else {
                    spec.on_memory_proposal.clone()
                };

                let mut budget = BudgetConfig::default();
                if let Some(mt) = spec.max_turns {
                    budget.max_turns = mt;
                }

                let cfg = RunConfig {
                    goal_attachments: Vec::new(),
                    history: start_history.clone(),
                    run_id: child_run_id.clone(),
                    goal: goal.clone(),
                    system_prompt: spec.system_prompt.clone(),
                    directives: spec.directives.clone(),
                    initial_knowledge: init_know,
                    memory_index: mem_idx,
                    memory_writes_enabled: mem_writes,
                    skills: Vec::new(),
                    tools: registry.schemas(),
                    exposure_baseline: None,
                    governance: spec.governance.clone(),
                    repeat_fuse: Default::default(),
                    budget,
                    context: Default::default(),
                    prompt_budget: Default::default(),
                    host_metadata: None,
                };

                // The child's live taint: shared with its own sub-agents when it has any.
                let child_cell = nested_coord
                    .as_ref()
                    .map(|nc| nc.taint_cell())
                    .unwrap_or_else(|| Arc::new(AtomicBool::new(child_tainted)));
                let ctx = DriveRunContext {
                    taint_cell: Some(child_cell.clone()),
                    tenant_id: self.tenant_id.clone(),
                    agent_id: spec.id.clone(),
                    run_id: child_run_id.clone(),
                    provider: spec.provider.clone(),
                    tools: registry,
                    store: self.store.clone(),
                    blob_store: self.blob_store.clone(),
                    risk_classifier: spec.risk_classifier.clone(),
                    risk_classifier_timeout: spec.risk_classifier_timeout,
                    taint_guard: spec.taint_guard,
                    default_tool_timeout_ms: spec.default_tool_timeout_ms,
                    max_run_wall_ms: spec.max_run_wall_ms,
                    on_event,
                    poll_control,
                    on_memory_proposal,
                    lineage: Some(lineage),
                    on_prepared_request: Some(on_prepared),
                    trigger_trust: if child_tainted {
                        "untrusted_external".into()
                    } else {
                        "trusted".into()
                    },
                    tainted: child_tainted,
                    lease: None,
                    acked_inbox_ids: Vec::new(),
                    approval_channel: "approval_ui".into(),
                    inline_limit_bytes: spec.inline_limit_bytes,
                    now_fn: self.now_fn.clone(),
                    lease_guard: None,
                    cancel_token: Some(child_cancel.clone()),
                };

                let driven: Result<RunOutcome, SdkError> = async {
                let mut outcome = drive_run(&ctx, DriveMode::Start(cfg)).await?;

                while let RunOutcome::Suspended {
                    ref run_id,
                    ref spec,
                    ref snapshot,
                } = outcome
                {
                    let SuspensionKind::Approval { ref requests } = spec.kind else {
                        break;
                    };
                    let Some(ref handler) = self.delegation.on_child_approval else {
                        break;
                    };
                    let decisions = handler(ChildApprovalRequest {
                        child_run_id: run_id.clone(),
                        agent_id: ctx.agent_id.clone(),
                        parent_run_id: self.parent_run_id.clone(),
                        parent_call_id: parent_call_id.clone(),
                        suspension_id: spec.suspension_id.0.clone(),
                        requests: requests.clone(),
                    })
                    .await?;
                    outcome = drive_run(
                        &ctx,
                        DriveMode::Resume {
                            snapshot: snapshot.as_ref().clone(),
                            input: KernelInput::SuspensionResolved {
                                suspension_id: spec.suspension_id.clone(),
                                resolution: SuspensionResolution::Approval {
                                    decisions,
                                    abort_turn_on_deny: false,
                                },
                            },
                        },
                    )
                    .await?;
                }
                Ok(outcome)
                }
                .await;
                // The child's output carries whatever taint it picked up back to the parent,
                // even when the child failed.
                if child_cell.load(Ordering::SeqCst) {
                    self.mark_tainted();
                }
                let outcome = driven?;

                if let Some(ref nc) = nested_coord {
                    nc.cancel_all("parent_finished");
                }

                let (tokens_used, cost_used_usd) = match &outcome {
                    RunOutcome::Completed { usage, .. }
                    | RunOutcome::Failed { usage, .. }
                    | RunOutcome::Cancelled { usage, .. } => {
                        let c = self
                            .delegation
                            .estimate_cost_usd
                            .as_ref()
                            .map(|f| f(usage).max(0.0))
                            .unwrap_or(0.0);
                        (usage.total_tokens, if c.is_finite() { c } else { 0.0 })
                    }
                    RunOutcome::Suspended { .. } => (0, 0.0),
                };
                *self.total_tokens.lock().unwrap_or_else(|e| e.into_inner()) += tokens_used;
                *self.total_cost_usd.lock().unwrap_or_else(|e| e.into_inner()) += cost_used_usd;

                if let Some(ref store) = self.store {
                    if !matches!(outcome, RunOutcome::Suspended { .. }) {
                        let (status_s, out_s, reason_opt) = match &outcome {
                            RunOutcome::Completed { output, .. } => ("completed", output.as_str(), None),
                            RunOutcome::Cancelled { output, reason, .. } => ("cancelled", output.as_str(), Some(reason.as_str())),
                            RunOutcome::Failed { output, reason, .. } => ("failed", output.as_str(), Some(reason.as_str())),
                            RunOutcome::Suspended { .. } => unreachable!(),
                        };
                        let _ = store.complete_run(CompleteRunCmd {
                            tenant_id: self.tenant_id.clone(),
                            run_id: child_run_id.clone(),
                            status: status_s.into(),
                            output_json: json!({ "output": out_s, "reason": reason_opt }),
                            tokens_used,
                            cost_used_usd,
                            lease: None,
                            acked_inbox_ids: Vec::new(),
                            follow_up_inbox_events: Vec::new(),
                            now_ms: (self.now_fn)(),
                        });
                    }
                }

                Ok(match outcome {
                    RunOutcome::Completed { output, .. } => {
                        let turns_snapshot = last_turns.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        let hist = format_child_history(&start_history, &goal, &turns_snapshot, &output);
                        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(rec) = map.get_mut(&child_run_id) {
                            rec.status = "completed".into();
                            rec.output = Some(output.clone());
                            rec.history = hist;
                        }
                        if background {
                            let preview: String = output.chars().take(600).collect();
                            self.pending_notices
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(HostControlCommand::InjectNotice {
                                    text: format!(
                                        "[SUBAGENT_EVENT run_id={child_run_id} agent_id={} status=completed] {preview}",
                                        spec.id
                                    ),
                                });
                        }
                        json!({
                            "status": "completed",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "output": output
                        })
                    }
                    RunOutcome::Suspended { spec: s, .. } => {
                        let reqs = match s.kind {
                            SuspensionKind::Approval { requests } => serde_json::to_value(requests).unwrap_or(json!([])),
                            _ => json!([]),
                        };
                        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(rec) = map.get_mut(&child_run_id) {
                            rec.status = "suspended".into();
                        }
                        if background {
                            self.pending_notices
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(HostControlCommand::InjectNotice {
                                    text: format!(
                                        "[SUBAGENT_EVENT run_id={child_run_id} agent_id={} status=suspended suspension_id={}] awaiting approval",
                                        spec.id, s.suspension_id.0
                                    ),
                                });
                        }
                        json!({
                            "status": "suspended",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "suspension_id": s.suspension_id.0,
                            "requests": reqs
                        })
                    }
                    RunOutcome::Cancelled { reason, .. } => {
                        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(rec) = map.get_mut(&child_run_id) {
                            rec.status = "cancelled".into();
                            rec.error = Some(reason.clone());
                        }
                        if background {
                            self.pending_notices
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(HostControlCommand::InjectNotice {
                                    text: format!(
                                        "[SUBAGENT_EVENT run_id={child_run_id} agent_id={} status=cancelled] {reason}",
                                        spec.id
                                    ),
                                });
                        }
                        json!({
                            "status": "cancelled",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "error": reason
                        })
                    }
                    RunOutcome::Failed { reason, output, .. } => {
                        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(rec) = map.get_mut(&child_run_id) {
                            rec.status = "failed".into();
                            rec.error = Some(reason.clone());
                        }
                        if background {
                            self.pending_notices
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(HostControlCommand::InjectNotice {
                                    text: format!(
                                        "[SUBAGENT_EVENT run_id={child_run_id} agent_id={} status=failed] {reason}",
                                        spec.id
                                    ),
                                });
                        }
                        json!({
                            "status": "failed",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "error": reason,
                            "output": output
                        })
                    }
                })
            }
            .await;

            if let Some(wh) = watch_handle {
                wh.abort();
            }

            let val = match res {
                Ok(v) => v,
                Err(e) => {
                    let msg = e.to_string();
                    let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(rec) = map.get_mut(&child_run_id) {
                        rec.status = if rec.cancel_token.is_cancelled() {
                            "cancelled".into()
                        } else {
                            "failed".into()
                        };
                        rec.error = Some(msg.clone());
                    }
                    json!({ "status": "failed", "child_run_id": child_run_id, "error": msg })
                }
            };

            let tx = {
                let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                map.get(&child_run_id).map(|r| r.done_tx.clone())
            };
            if let Some(tx) = tx {
                let _ = tx.send(Some(val.clone()));
            }
            self.bg_notify.notify_waiters();
            val
        })
    }

    pub async fn spawn(
        self: &Arc<Self>,
        agent_id: &str,
        prompt: &str,
        parent_call_id: &str,
        run_in_background: bool,
        context_mode: Option<&str>,
        artifact_refs: &[String],
    ) -> Value {
        let Some(spec) = self.agents.get(agent_id).cloned() else {
            let avail: Vec<&str> = self.agents.keys().map(String::as_str).collect();
            return json!({
                "status": "error",
                "error": format!("unknown subagent '{agent_id}' (available: {})", avail.join(", "))
            });
        };
        if self.depth + 1 > self.delegation.max_depth {
            return json!({
                "status": "error",
                "error": format!("max_spawn_depth ({}) exceeded", self.delegation.max_depth)
            });
        }
        {
            let mut started = self.total_started.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(max_runs) = self.delegation.max_total_runs {
                if *started >= max_runs {
                    return json!({ "status": "error", "error": format!("max_total_runs ({max_runs}) exceeded") });
                }
            }
            *started += 1;
        }
        if run_in_background && !self.delegation.allow_background {
            return json!({ "status": "error", "error": "background subagents are disabled by host policy" });
        }

        let child_run_id = format!(
            "{}:sub:{}:{}",
            self.parent_run_id,
            spec.id,
            &Uuid::new_v4().to_string()[..8]
        );
        let cancel_token = CancelToken::new();
        let (done_tx, done_rx) = watch::channel(None);
        {
            let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(
                child_run_id.clone(),
                ChildRunRecord {
                    agent_id: spec.id.clone(),
                    status: "running".into(),
                    output: None,
                    error: None,
                    history: Vec::new(),
                    cancel_token: cancel_token.clone(),
                    done_tx,
                    done_rx,
                },
            );
        }

        let eff_ctx = context_mode
            .map(SubagentContextMode::parse)
            .unwrap_or_else(|| {
                spec.subagent_policy
                    .as_ref()
                    .map(|p| p.context_mode)
                    .unwrap_or(SubagentContextMode::Isolated)
            });

        let fut = self.clone().execute_child_run(
            spec,
            child_run_id.clone(),
            parent_call_id.to_string(),
            prompt.to_string(),
            None,
            eff_ctx,
            artifact_refs.to_vec(),
            run_in_background,
            cancel_token,
        );

        if run_in_background {
            tokio::spawn(fut);
            return json!({ "status": "running", "child_run_id": child_run_id, "agent_id": agent_id });
        }
        fut.await
    }

    pub async fn send_to_child(
        self: &Arc<Self>,
        child_run_id: &str,
        message: &str,
        parent_call_id: &str,
        run_in_background: bool,
    ) -> Value {
        let (prev_agent_id, mut prev_status, mut prev_hist, mut done_rx) = {
            let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            let Some(rec) = map.get(child_run_id) else {
                return json!({ "status": "error", "error": format!("unknown child_run_id '{child_run_id}'") });
            };
            (
                rec.agent_id.clone(),
                rec.status.clone(),
                rec.history.clone(),
                rec.done_rx.clone(),
            )
        };
        if prev_status == "running" {
            while done_rx.borrow().is_none() {
                if done_rx.changed().await.is_err() {
                    break;
                }
            }
            let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = map.get(child_run_id) {
                prev_status = rec.status.clone();
                prev_hist = rec.history.clone();
            }
        }
        if prev_status != "completed" {
            return json!({
                "status": "error",
                "error": format!("cannot continue child run '{child_run_id}' in status '{prev_status}'")
            });
        }
        let Some(spec) = self.agents.get(&prev_agent_id).cloned() else {
            return json!({ "status": "error", "error": format!("unknown subagent '{prev_agent_id}'") });
        };

        let new_run_id = format!(
            "{}:sub:{}:{}",
            self.parent_run_id,
            spec.id,
            &Uuid::new_v4().to_string()[..8]
        );
        let cancel_token = CancelToken::new();
        let (done_tx, new_done_rx) = watch::channel(None);
        {
            let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(
                new_run_id.clone(),
                ChildRunRecord {
                    agent_id: spec.id.clone(),
                    status: "running".into(),
                    output: None,
                    error: None,
                    history: prev_hist.clone(),
                    cancel_token: cancel_token.clone(),
                    done_tx,
                    done_rx: new_done_rx,
                },
            );
        }

        let fut = self.clone().execute_child_run(
            spec,
            new_run_id.clone(),
            parent_call_id.to_string(),
            message.to_string(),
            Some(prev_hist),
            SubagentContextMode::Isolated,
            Vec::new(),
            run_in_background,
            cancel_token,
        );

        if run_in_background {
            tokio::spawn(fut);
            return json!({ "status": "running", "child_run_id": new_run_id, "agent_id": prev_agent_id });
        }
        fut.await
    }

    pub async fn wait_children(&self, run_ids: &[String], timeout_ms: Option<u64>) -> Value {
        let mut results = serde_json::Map::new();
        let deadline =
            timeout_ms.map(|ms| tokio::time::Instant::now() + std::time::Duration::from_millis(ms));
        loop {
            let mut pending = false;
            {
                let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                for rid in run_ids {
                    match map.get(rid) {
                        None => {
                            results.insert(
                                rid.clone(),
                                json!({ "status": "error", "error": format!("unknown child_run_id '{rid}'") }),
                            );
                        }
                        Some(rec) => {
                            if let Some(ref val) = *rec.done_rx.borrow() {
                                results.insert(rid.clone(), val.clone());
                            } else if rec.status != "running" {
                                results.insert(
                                    rid.clone(),
                                    json!({
                                        "status": rec.status,
                                        "child_run_id": rid,
                                        "agent_id": rec.agent_id,
                                        "output": rec.output,
                                        "error": rec.error,
                                    }),
                                );
                            } else {
                                pending = true;
                            }
                        }
                    }
                }
            }
            if !pending {
                break;
            }
            if let Some(dl) = deadline {
                if tokio::time::Instant::now() >= dl {
                    for rid in run_ids {
                        if !results.contains_key(rid) {
                            results.insert(
                                rid.clone(),
                                json!({ "status": "running", "child_run_id": rid }),
                            );
                        }
                    }
                    break;
                }
                let _ = tokio::time::timeout_at(dl, self.bg_notify.notified()).await;
            } else {
                self.bg_notify.notified().await;
            }
        }
        json!({ "results": Value::Object(results) })
    }

    pub fn cancel_child(&self, run_id: &str) -> Value {
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = map.get_mut(run_id) else {
            return json!({ "status": "error", "error": format!("unknown child_run_id '{run_id}'") });
        };
        if rec.status != "running" {
            return json!({ "status": rec.status, "child_run_id": run_id, "cancelled": false });
        }
        rec.cancel_token.cancel();
        rec.status = "cancelled".into();
        let _ = rec.done_tx.send(Some(json!({
            "status": "cancelled",
            "child_run_id": run_id,
            "agent_id": rec.agent_id,
            "error": "cancelled"
        })));
        self.bg_notify.notify_waiters();
        json!({ "status": "cancelled", "child_run_id": run_id, "cancelled": true })
    }
}

pub fn create_subagent_tools(coordinator: Arc<SubagentCoordinator>) -> Vec<ToolDef> {
    let catalog = coordinator
        .list_available_agents()
        .into_iter()
        .map(|(id, desc)| format!("- {id}: {desc}"))
        .collect::<Vec<_>>()
        .join("\n");

    let c1 = coordinator.clone();
    let spawn_tool = fn_tool(
        "spawn_agent",
        format!(
            "Delegate a focused task to a specialized sub-agent. Available sub-agents:\n{catalog}\nUse run_in_background=true to continue working while the sub-agent runs asynchronously."
        ),
        json!({
            "type": "object",
            "properties": {
                "agent_id": { "type": "string" },
                "prompt": { "type": "string" },
                "run_in_background": { "type": "boolean" },
                "context_mode": { "type": "string", "enum": ["isolated", "inherit_summary", "fork_prefix"] },
                "artifact_refs": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["agent_id", "prompt"]
        }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |args, ctx| {
            let coord = c1.clone();
            async move {
                if ctx.tainted {
                    coord.mark_tainted();
                }
                let agent_id = args
                    .get("agent_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let prompt = args
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let bg = args
                    .get("run_in_background")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let ctx_mode = args
                    .get("context_mode")
                    .and_then(|v| v.as_str())
                    .map(ToOwned::to_owned);
                let refs: Vec<String> = args
                    .get("artifact_refs")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let res = coord
                    .spawn(
                        &agent_id,
                        &prompt,
                        &ctx.call_id,
                        bg,
                        ctx_mode.as_deref(),
                        &refs,
                    )
                    .await;
                Ok(res.to_string())
            }
        },
    );

    let c2 = coordinator.clone();
    let send_tool = fn_tool(
        "send_to_agent",
        "Continue a previously completed sub-agent run (`child_run_id`) with a follow-up message.",
        json!({
            "type": "object",
            "properties": {
                "child_run_id": { "type": "string" },
                "message": { "type": "string" },
                "run_in_background": { "type": "boolean" }
            },
            "required": ["child_run_id", "message"]
        }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |args, ctx| {
            let coord = c2.clone();
            async move {
                if ctx.tainted {
                    coord.mark_tainted();
                }
                let cid = args
                    .get("child_run_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let msg = args
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let bg = args
                    .get("run_in_background")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                Ok(coord
                    .send_to_child(&cid, &msg, &ctx.call_id, bg)
                    .await
                    .to_string())
            }
        },
    );

    let c3 = coordinator.clone();
    let wait_tool = fn_tool(
        "wait_agents",
        "Wait for one or more background sub-agent runs to finish and collect their outputs.",
        json!({
            "type": "object",
            "properties": {
                "run_ids": { "type": "array", "items": { "type": "string" } },
                "timeout_ms": { "type": "integer" }
            },
            "required": ["run_ids"]
        }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |args, _ctx| {
            let coord = c3.clone();
            async move {
                let ids: Vec<String> = args
                    .get("run_ids")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let timeout_ms = args.get("timeout_ms").and_then(|v| v.as_u64());
                Ok(coord.wait_children(&ids, timeout_ms).await.to_string())
            }
        },
    );

    let c4 = coordinator;
    let cancel_tool = fn_tool(
        "cancel_agent",
        "Cancel a running background sub-agent by `run_id`.",
        json!({
            "type": "object",
            "properties": { "run_id": { "type": "string" } },
            "required": ["run_id"]
        }),
        TrustTier::HostTrusted,
        SideEffect::WriteReversible,
        move |args, _ctx| {
            let coord = c4.clone();
            async move {
                let rid = args.get("run_id").and_then(|v| v.as_str()).unwrap_or("");
                Ok(coord.cancel_child(rid).to_string())
            }
        },
    );

    vec![spawn_tool, send_tool, wait_tool, cancel_tool]
}
