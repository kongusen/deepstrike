use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use ds_kernel::{
    ApprovalDecision, ApprovalRequestItem, BudgetConfig, BudgetUsage, HostControlCommand,
    KernelInput, KernelSnapshot, RunConfig, SuspensionId, SuspensionKind, SuspensionResolution,
    SuspensionSpec, TurnMessage,
};
use ds_runtime::subagent::{self as sa, Event, Phase};
use ds_runtime::{
    AcquireGroupSlotCmd, AgentStore, BlobStore, ChildApprovalClaim, ChildRunAuthorityCmd,
    CompleteRunCmd, CreateRunGroupCmd, DelegationBinding, GroupSlotOutcome, LeaseToken,
    ListChildRunsCmd, RuntimeError, StoredChild,
};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::{Duration, Instant, timeout_at};
use uuid::Uuid;

use crate::archive::Archive;
use crate::driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, DriveScope, LeaseGuard,
    MemoryProposalDecision, MemoryProposalFn, NowFn, PreparedRequestFn, RunCleanup, RunOutcome,
    TaintGuard, drive_run_with_cleanup,
};
use crate::error::SdkError;
use crate::events::{EventCallback, RunLineage};
use crate::facade::{AgentSpec, ApprovalInput};
use crate::tool::{SideEffect, ToolContext, ToolDef, ToolRegistry, TrustTier, fn_tool};

pub use ds_runtime::subagent::{SubagentContextMode, SubagentMemoryPolicy, SubagentPolicy};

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
    /// Simultaneously executing children across the delegation tree.
    pub max_concurrent: usize,
    /// Admitted children including those parked on approval or waiting on descendants.
    pub max_unfinished: Option<u32>,
    pub max_depth: u32,
    pub max_total_runs: Option<u32>,
    pub max_total_tokens: Option<u64>,
    /// Additional cap per child. Batch siblings also split the available group balance.
    pub max_tokens_per_child: Option<u64>,
    pub max_total_cost_usd: Option<f64>,
    pub estimate_cost_usd: Option<CostEstimatorFn>,
    pub allow_background: bool,
    pub shared_memory_agent_id: Option<String>,
    pub on_child_approval: Option<ChildApprovalFn>,
    /// Upper bound per automatic approval. Defaults to the runtime policy.
    pub approval_timeout: Option<Duration>,
    /// Persist delegations for retry and recovery. Defaults on for Store-backed
    /// agent hosts. Standalone coordinators opt in and call `restore_children`.
    pub durable_child_runs: Option<bool>,
    /// Park blocking delegation tools in a leased Always-On worker. Child
    /// execution and parent resumption each use a subsequent inbox claim.
    pub durable_child_waits: bool,
}

impl Default for DelegationPolicy {
    fn default() -> Self {
        Self {
            max_concurrent: 4,
            max_unfinished: None,
            max_depth: 3,
            max_total_runs: None,
            max_total_tokens: None,
            max_tokens_per_child: None,
            max_total_cost_usd: None,
            estimate_cost_usd: None,
            allow_background: true,
            shared_memory_agent_id: None,
            on_child_approval: None,
            approval_timeout: None,
            durable_child_runs: None,
            durable_child_waits: false,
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
    parent_call_id: String,
    input_digest: Option<String>,
    /// A background call may still be queued when its parent parks. Once
    /// admission commits the Store row is the only source of its request.
    queued: Option<sa::DelegationPlan>,
    allocation: Allocation,
    notice_key: Option<(u64, u32)>,
    background: bool,
    phase: Phase,
    history: Vec<TurnMessage>,
    /// Goal and starting history of this run, kept so a resumed run can rebuild its history.
    goal: String,
    start_history: Vec<TurnMessage>,
    /// Set while the run is suspended: what `resume_child_approval` continues it from.
    suspended: Option<SuspendedChild>,
    cancel_token: CancelToken,
    done_tx: watch::Sender<Option<Value>>,
}

impl ChildRunRecord {
    fn new(
        agent_id: String,
        parent_call_id: String,
        background: bool,
        history: Vec<TurnMessage>,
        cancel_token: CancelToken,
    ) -> Self {
        let (done_tx, _) = watch::channel(None);
        Self {
            agent_id,
            parent_call_id,
            input_digest: None,
            queued: None,
            allocation: Allocation::default(),
            notice_key: None,
            background,
            phase: Phase::Running,
            history,
            goal: String::new(),
            start_history: Vec::new(),
            suspended: None,
            cancel_token,
            done_tx,
        }
    }

    /// Keep each drive's channel independent. A delayed waiter on a suspension
    /// must not see a subsequent approval's result.
    fn next_drive(&mut self) {
        self.done_tx = watch::channel(None).0;
    }

    fn cancellation_reason(&self) -> String {
        match self.cancel_token.reason() {
            ds_kernel::CancelReason::UserRequested => "user_requested".into(),
            ds_kernel::CancelReason::GroupCancelled => "group_cancelled".into(),
            ds_kernel::CancelReason::Timeout => "timeout".into(),
            ds_kernel::CancelReason::HostShutdown => "host_shutdown".into(),
            ds_kernel::CancelReason::Other(reason) => reason,
        }
    }

    fn transition(&self, event: Event, expected: Option<&str>) -> sa::TransitionPlan {
        sa::Transition {
            phase: self.phase,
            event,
            suspension_id: self.suspended.as_ref().and_then(|s| {
                matches!(s.kind, SuspensionKind::Approval { .. }).then(|| s.suspension_id.0.clone())
            }),
            expected_suspension_id: expected.map(str::to_owned),
        }
        .plan()
    }
}

#[derive(Clone)]
struct SuspendedChild {
    snapshot: Box<KernelSnapshot>,
    suspension_id: SuspensionId,
    kind: SuspensionKind,
}

/// A suspended child run to continue in place of starting a new one.
struct ChildResume {
    snapshot: KernelSnapshot,
    suspension_id: SuspensionId,
    resolution: SuspensionResolution,
}

fn child_contract(spec: &AgentSpec) -> Value {
    let policy = spec.subagent_policy.clone().unwrap_or_default();
    let tools: Vec<_> = spec
        .tools
        .iter()
        .map(|tool| {
            let mut contract = json!({
                "name": tool.schema.name, "parameters": tool.schema.parameters,
                "trust_tier": tool.trust_tier, "side_effect": tool.side_effect,
                "sensitive": tool.sensitive, "taint_guard_exempt": tool.taint_guard_exempt,
            });
            if tool.business_key.is_some() {
                contract["business_key"] = json!(true);
            }
            contract
        })
        .collect();
    json!({
        "tools":tools, "governance":spec.governance, "system_prompt":spec.system_prompt,
        "taint_guard":match spec.taint_guard { TaintGuard::Off=>"off", TaintGuard::Defer=>"defer" },
        "allow_memory_writes":policy.allow_memory_writes, "memory_policy":policy.memory_policy,
        "can_spawn_subagents":policy.can_spawn_subagents,
    })
}

pub(crate) fn child_contracts<'a>(agents: impl Iterator<Item = &'a AgentSpec>) -> Value {
    Value::Object(
        agents
            .map(|spec| {
                (
                    spec.id.clone(),
                    Value::String(sa::contract_digest(&child_contract(spec))),
                )
            })
            .collect(),
    )
}

#[derive(serde::Serialize, serde::Deserialize)]
struct QueuedDelegation {
    #[serde(flatten)]
    delegation: sa::DelegationPlan,
    token_grant: Option<u64>,
}

/// Keep a parent turn and its prefix together. The driver replaces this
/// snapshot atomically while queued children retain only their selected data.
#[derive(Default)]
struct ParentFrame {
    turn: Option<u32>,
    turns: Vec<TurnMessage>,
    summary: String,
}

#[derive(serde::Deserialize)]
struct ChildCall {
    parent_call_id: String,
    goal: String,
    history: Option<Vec<TurnMessage>>,
    context_mode: SubagentContextMode,
    artifact_refs: Vec<String>,
    summary: Option<String>,
}

enum ChildDispatch {
    Replay(Value),
    Outcome(RunOutcome),
}

struct ChildBudget {
    group_ensured: bool,
    runs_active: u32,
    totals: sa::Budget,
    tokens_reserved: u64,
}

/// One drive's execution permit. Admission and token reservations survive
/// dropping the permit while the drive waits for approval or descendants.
pub(crate) struct Execution<'a> {
    coordinator: &'a SubagentCoordinator,
    run_id: &'a str,
    cancel: &'a CancelToken,
    local: Mutex<Option<OwnedSemaphorePermit>>,
}

impl Execution<'_> {
    fn release_local(&self) {
        self.local.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    pub(crate) fn yield_to_children(&self, taint: &AtomicBool) -> Result<(), SdkError> {
        if self.coordinator.store.is_some() {
            let mut cmd = self.coordinator.authority_cmd(self.run_id, None);
            cmd.execution = Some(sa::ExecutionAction::Yield);
            self.coordinator.change_execution(cmd, taint)?;
        }
        self.release_local();
        Ok(())
    }

    /// The Store checks a claim and acquires execution in a single transaction.
    /// If a different host holds the last slot, keep the approval intact and
    /// release the local permit so an already admitted sibling can make progress.
    pub(crate) async fn acquire(
        &self,
        claim: Option<(&ChildApprovalClaim, &SuspensionResolution)>,
        taint: &AtomicBool,
    ) -> Result<(), SdkError> {
        let owner = self.coordinator;
        loop {
            if self
                .local
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
            {
                let permit = tokio::select! {
                    biased;
                    err = LeaseGuard::lost(owner.lease_guard.as_ref()) => return Err(err),
                    _ = self.cancel.cancelled() => return Err(SdkError::ChildCancelled),
                    permit = owner.sem.clone().acquire_owned() =>
                        permit.map_err(|_| SdkError::Other("semaphore closed".into()))?,
                };
                *self.local.lock().unwrap_or_else(|e| e.into_inner()) = Some(permit);
            }
            if self.cancel.is_cancelled() {
                return Err(SdkError::ChildCancelled);
            }
            if owner.is_tainted() {
                taint.store(true, Ordering::SeqCst);
            }
            if owner.store.is_none() {
                return Ok(());
            }
            let mut cmd = owner.authority_cmd(self.run_id, claim.map(|(c, _)| c.clone()));
            if let Some((_, resolution)) = claim {
                cmd.resume = owner.durable().then(|| json!({"resolution":resolution}));
            } else {
                cmd.execution = Some(sa::ExecutionAction::Acquire);
            }
            if owner.change_execution(cmd, taint)? {
                return Ok(());
            }
            self.release_local();
            tokio::select! {
                err = LeaseGuard::lost(owner.lease_guard.as_ref()) => return Err(err),
                _ = self.cancel.cancelled() => return Err(SdkError::ChildCancelled),
                _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }
    }
}

#[derive(Default, Clone, Copy)]
struct Allocation {
    batch: u64,
    index: u32,
    batch_tokens: Option<u64>,
    token_grant: Option<u64>,
}

impl Allocation {
    fn key(self) -> (u64, u32) {
        (self.batch, self.index)
    }
}

/// Reserve a position at submission. A later batch cannot overtake one
/// whose slowest background sibling is still in flight.
#[derive(Default)]
struct DispatchQueue {
    last_batch: u64,
    visible_through: u64,
    cursor: Option<u64>,
    prepared: HashMap<String, Allocation>,
    notices: BTreeMap<(u64, u32), Option<HostControlCommand>>,
}

impl DispatchQueue {
    fn allocate_batch(&mut self) -> u64 {
        self.last_batch += 1;
        self.last_batch
    }

    fn register(&mut self, rec: &mut ChildRunRecord, key: (u64, u32)) {
        if rec.background {
            self.notices.insert(key, None);
            rec.notice_key = Some(key);
        }
    }

    fn fill(&mut self, key: (u64, u32), id: &str, agent: &str, status: sa::Status, result: &Value) {
        let field = match status {
            sa::Status::Completed => "output",
            sa::Status::Suspended => "suspension_id",
            _ => "error",
        };
        self.notices.insert(
            key,
            Some(HostControlCommand::InjectNotice {
                text: sa::notice(id, agent, status, result[field].as_str().unwrap_or("")),
            }),
        );
    }

    fn drain(&mut self, visible: bool) -> Vec<HostControlCommand> {
        let pending: Vec<_> = self
            .notices
            .iter()
            .map(|(&(batch, _), command)| sa::NoticeSlot {
                batch,
                ready: command.is_some(),
            })
            .collect();
        let limit = visible.then_some(self.visible_through);
        let mut drained = Vec::new();
        for _ in 0..sa::ready_prefix_through(&pending, limit) {
            let ((batch, _), command) = self.notices.pop_first().expect("ready slot");
            self.cursor = Some(batch);
            drained.push(command.expect("ready command"));
        }
        drained
    }
}

/// Retry only the idempotent completion command. Its first commit may have succeeded
/// before the store lost the reply, so neither execution nor accounting may be retried.
fn complete_with_retry(
    cmd: CompleteRunCmd,
    mut complete: impl FnMut(CompleteRunCmd) -> Result<(), RuntimeError>,
) -> Result<(), SdkError> {
    if complete(cmd.clone()).is_err() {
        let run_id = cmd.run_id.clone();
        complete(cmd).map_err(|source| SdkError::ChildSettlement { run_id, source })?;
    }
    Ok(())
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
    archive: Option<Archive>,
    archive_failure: OnceLock<Arc<RuntimeError>>,
    store: Option<Arc<dyn AgentStore>>,
    blob_store: Option<Arc<dyn BlobStore>>,
    on_event: Option<EventCallback>,
    parent_cancel: Option<CancelToken>,
    delegation: DelegationPolicy,
    now_fn: NowFn,
    agents: HashMap<String, AgentSpec>,
    children: Arc<Mutex<HashMap<String, ChildRunRecord>>>,
    dispatch: Mutex<DispatchQueue>,
    parent_frame: Mutex<ParentFrame>,
    sem: Arc<Semaphore>,
    total_started: Mutex<u32>,
    budget: Arc<Mutex<ChildBudget>>,
    // Bind admission to the parent without granting child drivers the right to release its lease.
    lease_guard: Option<LeaseGuard>,
    parent_lease: Option<LeaseToken>,
    owner_id: Option<String>,
    restored: Mutex<bool>,
}

impl SubagentCoordinator {
    pub fn new(mut opts: SubagentCoordinatorOptions) -> Arc<Self> {
        opts.delegation
            .get_or_insert_with(Default::default)
            .durable_child_runs
            .get_or_insert(false);
        Self::with_guard(opts, None, None, None)
    }

    pub(crate) fn with_guard(
        opts: SubagentCoordinatorOptions,
        lease_guard: Option<LeaseGuard>,
        parent_lease: Option<LeaseToken>,
        archive: Option<Archive>,
    ) -> Arc<Self> {
        Self::with_parent(opts, lease_guard, parent_lease, None, archive)
    }

    fn with_parent(
        opts: SubagentCoordinatorOptions,
        lease_guard: Option<LeaseGuard>,
        parent_lease: Option<LeaseToken>,
        parent: Option<&Self>,
        archive: Option<Archive>,
    ) -> Arc<Self> {
        let mut delegation = opts.delegation.unwrap_or_default();
        let max_concurrent = delegation.max_concurrent.max(1);
        let owner_id = (opts.store.is_some() && delegation.durable_child_runs.unwrap_or(true))
            .then(|| Uuid::new_v4().to_string());
        delegation.durable_child_waits &=
            owner_id.is_some() && parent_lease.is_some() && parent.is_none();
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
            archive,
            archive_failure: OnceLock::new(),
            store: opts.store,
            blob_store: opts.blob_store,
            on_event: opts.on_event,
            parent_cancel: opts.parent_cancel,
            budget: parent
                .filter(|p| p.store.is_none())
                .map(|p| p.budget.clone())
                .unwrap_or_else(|| {
                    Arc::new(Mutex::new(ChildBudget {
                        group_ensured: false,
                        runs_active: 0,
                        tokens_reserved: 0,
                        totals: sa::Budget {
                            max_tokens: delegation.max_total_tokens,
                            ..Default::default()
                        },
                    }))
                }),
            delegation,
            now_fn: opts.now_fn,
            agents,
            children: Arc::new(Mutex::new(HashMap::new())),
            dispatch: Mutex::default(),
            parent_frame: Mutex::default(),
            sem: parent.map_or_else(
                || Arc::new(Semaphore::new(max_concurrent)),
                |p| p.sem.clone(),
            ),
            total_started: Mutex::new(0),
            lease_guard,
            parent_lease,
            owner_id,
            restored: Mutex::new(false),
        })
    }

    /// An empty registry on restart must still validate outstanding children.
    pub(crate) fn was_enabled(snapshot: &KernelSnapshot) -> bool {
        snapshot
            .config
            .tools
            .iter()
            .any(|tool| tool.name == "spawn_agent")
    }

    pub(crate) fn durable(&self) -> bool {
        self.owner_id.is_some()
    }

    pub fn record_parent_request(&self, req: &ds_kernel::PreparedRequest) {
        let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
        queue.visible_through = queue.last_batch;
        *self.parent_frame.lock().unwrap_or_else(|e| e.into_inner()) = ParentFrame {
            turn: Some(req.turn),
            turns: req.turns.clone(),
            summary: req.state_turn.clone(),
        };
    }

    /// A checkpoint or approval may precede admission. Recreate the exact
    /// request seen by the parent when it issued the delegation.
    pub(crate) fn restore_parent_context(&self, mode: &DriveMode) {
        if let DriveMode::Checkpoint(snapshot) | DriveMode::Resume { snapshot, .. } = mode {
            self.restore_parent_snapshot(snapshot);
        }
    }

    fn restore_parent_snapshot(&self, snapshot: &KernelSnapshot) {
        if let Some(cursor) = snapshot
            .config
            .host_metadata
            .as_ref()
            .and_then(|meta| meta["delegation_cursor"].as_u64())
        {
            let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
            queue.cursor = Some(cursor);
            queue.visible_through = cursor;
            queue.last_batch = queue.last_batch.max(cursor);
        }
        if snapshot.context.tainted {
            self.mark_tainted();
        }
        if let Some((turns, summary)) = sa::parent_context(snapshot) {
            *self.parent_frame.lock().unwrap_or_else(|e| e.into_inner()) = ParentFrame {
                turn: Some(snapshot.turn),
                turns,
                summary,
            };
        }
    }

    // Archive failures must stop the parent, never become a model-visible tool result.
    pub(crate) fn check_archive(&self) -> Result<(), SdkError> {
        if let Some(error) = self.archive_failure.get() {
            return Err(SdkError::DecisionArchive(error.clone()));
        }
        Ok(())
    }

    // Propagate rejection to the whole worker immediately, even when the
    // renewal task has not yet observed a lost lease.
    fn observe_fencing(&self, error: &SdkError) -> bool {
        if let SdkError::DecisionArchive(err) = error {
            let _ = self.archive_failure.set(err.clone());
        }
        let rejected = matches!(
            error,
            SdkError::Runtime(RuntimeError::FencingRejected(_))
                | SdkError::ChildAuthority(RuntimeError::FencingRejected(_))
                | SdkError::ChildSettlement {
                    source: RuntimeError::FencingRejected(_),
                    ..
                }
        );
        // A lost acknowledgement can hide a successful claim or settlement.
        // A leased host must retry from its checkpoint before acknowledging the inbox.
        let uncertain = self.durable()
            && matches!(
                error,
                SdkError::ChildAuthority(_)
                    | SdkError::ChildSettlement { .. }
                    | SdkError::DecisionArchive(_)
            );
        if (rejected || uncertain)
            && let Some(guard) = &self.lease_guard
        {
            guard.mark_lost(error.to_string());
        }
        rejected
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
        self.dispatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(false)
    }

    pub(crate) fn drain_visible_notices(&self) -> Vec<HostControlCommand> {
        self.dispatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(true)
    }

    pub(crate) fn notice_cursor(&self) -> u64 {
        self.dispatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cursor
            .unwrap_or(0)
    }

    /// Only requests still waiting to acquire an execution permit lack a
    /// durable row. They travel inside the parent's encoded snapshot.
    pub(crate) fn save_queued(&self, metadata: &mut Value) {
        if !self.delegation.durable_child_waits {
            return;
        }
        let mut queued: Vec<_> = self
            .children
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|rec| rec.phase == Phase::Running)
            .filter_map(|rec| {
                Some((
                    rec.allocation.key(),
                    QueuedDelegation {
                        delegation: rec.queued.clone()?,
                        token_grant: rec.allocation.token_grant,
                    },
                ))
            })
            .collect();
        queued.sort_by_key(|(key, _)| *key);
        if !queued.is_empty() {
            metadata["delegation_pending"] =
                Value::Array(queued.into_iter().map(|(_, item)| json!(item)).collect());
        } else if let Some(metadata) = metadata.as_object_mut() {
            metadata.remove("delegation_pending");
        }
    }

    /// Called after restoring the Store index. A background call can be
    /// admitted between snapshotting its request and releasing the lease.
    /// In that race the Store row wins and we never start a second drive.
    pub(crate) fn restore_queued(
        self: &Arc<Self>,
        snapshot: &KernelSnapshot,
    ) -> Result<(), SdkError> {
        let Some(pending) = snapshot
            .config
            .host_metadata
            .as_ref()
            .and_then(|meta| meta.get("delegation_pending"))
        else {
            return Ok(());
        };
        if pending.as_array().is_some_and(Vec::is_empty) {
            return Ok(());
        }
        if !self.delegation.durable_child_waits {
            return Err(SdkError::Other("durable_child_waits_disabled".into()));
        }
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let mut launches = Vec::new();
        for QueuedDelegation {
            delegation,
            token_grant,
        } in serde_json::from_value::<Vec<QueuedDelegation>>(pending.clone())?
        {
            let id = delegation.run_id.clone();
            let request = &delegation.request;
            let spec = request["agent_id"]
                .as_str()
                .and_then(|agent| self.agents.get(agent));
            let existing = map.get(&id).and_then(|rec| rec.input_digest.as_deref());
            if !ds_runtime::child_wait::queued(
                &self.tenant_id,
                &self.parent_run_id,
                &delegation,
                existing,
                spec.map(child_contract).as_ref(),
            )? {
                continue;
            }
            let spec = spec.ok_or_else(|| SdkError::Other("child_contract_changed".into()))?;
            let call: ChildCall = serde_json::from_value(request.clone())?;
            self.admit_new_run(true)
                .map_err(|e| SdkError::Other(e.to_string()))?;
            let mut rec = ChildRunRecord::new(
                spec.id.clone(),
                call.parent_call_id.clone(),
                true,
                Vec::new(),
                CancelToken::new(),
            );
            rec.allocation = Allocation {
                batch: serde_json::from_value(request["batch"].clone())?,
                index: serde_json::from_value(request["index"].clone())?,
                batch_tokens: request["batch_tokens"].as_u64(),
                token_grant,
            };
            rec.input_digest = Some(delegation.input_digest.clone());
            rec.queued = Some(delegation.clone());
            let key = rec.allocation.key();
            {
                let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
                queue.last_batch = queue.last_batch.max(key.0);
                queue.register(&mut rec, key);
            }
            launches.push(self.clone().execute_child_run(
                spec.clone(),
                id.clone(),
                call,
                rec.cancel_token.clone(),
                None,
                Some(delegation),
                None,
            ));
            map.insert(id, rec);
        }
        drop(map);
        for task in launches {
            tokio::spawn(task);
        }
        Ok(())
    }

    /// A new lease drives just the built-ins authorized by the suspended
    /// turn. Include inline siblings when restoring the original budget split.
    pub(crate) async fn execute_wait_batch(
        self: &Arc<Self>,
        snapshot: &mut KernelSnapshot,
        calls: Vec<ds_kernel::ToolCall>,
    ) -> Result<BTreeMap<String, String>, SdkError> {
        self.restore_parent_snapshot(snapshot);
        self.restore_children().await?;
        self.restore_queued(snapshot)?;
        let turn = snapshot
            .turn_settlement
            .as_ref()
            .ok_or_else(|| SdkError::Other("invalid_child_wait".into()))?;
        self.prepare_batch(turn.assistant_turn.tool_calls.iter())?;
        let builtins = ToolRegistry::new(create_dispatch_tools(self.clone()));
        let calls = calls.into_iter().map(|call| {
            let tool = builtins.get(&call.name);
            let ctx = ToolContext {
                run_id: self.parent_run_id.clone(),
                call_id: call.id.clone(),
                idempotency_key: None,
                tainted: self.is_tainted(),
                taint: Some(self.taint_cell()),
            };
            async move {
                let tool = tool.ok_or_else(|| SdkError::Other("invalid_child_wait".into()))?;
                let output = (tool.exec)(call.arguments, ctx)
                    .await
                    .map_err(SdkError::Other)?;
                Ok::<_, SdkError>((call.id, output))
            }
        });
        let outputs = crate::driver::join_all_try(calls.collect()).await?;
        self.check_archive()?;
        self.save_queued(
            snapshot
                .config
                .host_metadata
                .get_or_insert_with(|| json!({})),
        );
        Ok(outputs.into_iter().collect())
    }

    /// Plan the whole execute_tools effect before any tool can observe a
    /// sibling's completion. An interrupted dispatch retains its original pool.
    pub(crate) fn prepare_batch<'a>(
        &self,
        calls: impl Iterator<Item = &'a ds_kernel::ToolCall> + Clone,
    ) -> Result<(), SdkError> {
        if !calls
            .clone()
            .any(|call| matches!(call.name.as_str(), "spawn_agent" | "send_to_agent"))
        {
            return Ok(());
        }
        let original = if self.durable() {
            let children = self.children.lock().unwrap_or_else(|e| e.into_inner());
            calls.clone().find_map(|call| {
                children
                    .values()
                    .find(|rec| rec.parent_call_id == call.id)
                    .map(|rec| rec.allocation)
            })
        } else {
            None
        };
        let plan = self.batch_plan(
            calls
                .map(|call| sa::BatchCall {
                    id: call.id.clone(),
                    name: call.name.clone(),
                })
                .collect(),
            original.and_then(|saved| saved.batch_tokens),
        )?;
        let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
        queue.prepared.clear();
        if !plan.entries.is_empty() {
            let batch = original.map_or_else(|| queue.allocate_batch(), |saved| saved.batch);
            for entry in plan.entries {
                queue.prepared.insert(
                    entry.call_id,
                    Allocation {
                        batch,
                        index: entry.index,
                        batch_tokens: entry.batch_tokens,
                        token_grant: entry.token_grant,
                    },
                );
            }
        }
        Ok(())
    }

    fn batch_plan(
        &self,
        calls: Vec<sa::BatchCall>,
        batch_tokens: Option<u64>,
    ) -> Result<sa::BatchPlan, SdkError> {
        let group = self
            .store
            .as_ref()
            .map(|store| store.get_run_group(&self.tenant_id, &self.group_id))
            .transpose()?
            .flatten();
        let budget = self.budget.lock().unwrap_or_else(|e| e.into_inner());
        let tokens_reserved = group
            .as_ref()
            .map_or(budget.tokens_reserved, |g| g.tokens_reserved);
        let observed = sa::BudgetInput {
            budget: budget.totals,
            tokens_reserved,
            token_grant: None,
            group: group.map(|g| sa::TokenBalance {
                max_tokens: g.max_total_tokens,
                tokens_used: g.tokens_used,
            }),
            resume: None,
            max_total_cost_usd: None,
        }
        .plan()
        .budget;
        Ok(sa::Batch {
            calls,
            max_tokens: observed.max_tokens,
            tokens_used: observed.tokens_used,
            tokens_reserved,
            max_tokens_per_child: self.delegation.max_tokens_per_child,
            batch_tokens,
        }
        .plan())
    }

    fn allocation(&self, call_id: &str) -> Result<Allocation, SdkError> {
        if let Some(prepared) = self
            .dispatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .prepared
            .remove(call_id)
        {
            return Ok(prepared);
        }
        // Direct coordinator calls are individual submissions.
        let mut allocation = Allocation::default();
        if self.delegation.max_tokens_per_child.is_some() {
            let single = self.batch_plan(
                vec![sa::BatchCall {
                    id: call_id.into(),
                    name: "spawn_agent".into(),
                }],
                None,
            )?;
            let entry = &single.entries[0];
            allocation.token_grant = entry.token_grant;
            allocation.batch_tokens = entry.batch_tokens;
        }
        allocation.batch = self
            .dispatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .allocate_batch();
        Ok(allocation)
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

    /// Stop dispatch, then wait for each child to publish a committed outcome.
    /// Dropping the waiter, including a timeout, does not drop the settlement.
    pub async fn cancel_all(self: &Arc<Self>, reason: &str) -> Result<(), SdkError> {
        self.drain(reason, false).await
    }

    pub(crate) async fn drain_on_suspend(self: &Arc<Self>) -> Result<(), SdkError> {
        let keep_parked = self.durable() && self.delegation.durable_child_runs == Some(true);
        self.drain("parent_finished", keep_parked).await
    }

    async fn drain(self: &Arc<Self>, reason: &str, keep_parked: bool) -> Result<(), SdkError> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let pending = {
            let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            map.iter_mut()
                .filter_map(|(id, rec)| {
                    if rec.phase.is_terminal() || (keep_parked && rec.phase == Phase::Suspended) {
                        return None;
                    }
                    if rec.phase == Phase::Suspended {
                        rec.background = false;
                    }
                    self.request_cancel(id, rec, reason);
                    Some((id.clone(), rec.done_tx.subscribe()))
                })
                .collect::<Vec<_>>()
        };
        let mut errors = Vec::new();
        let mut unfinished = Vec::new();
        for (id, mut done) in pending {
            let _ = timeout_at(deadline, done.wait_for(Option::is_some)).await;
            match done.borrow().as_ref() {
                Some(result) if result["status"] == "failed" => {
                    if let Some(error) = result["error"]
                        .as_str()
                        .filter(|e| e.starts_with("child_settlement_failed:"))
                    {
                        errors.push(error.to_owned());
                    }
                }
                None => unfinished.push(id),
                _ => {}
            }
        }
        if !unfinished.is_empty() {
            unfinished.sort();
            return Err(SdkError::Other(format!(
                "child_drain_timeout: {}",
                unfinished.join(", ")
            )));
        }
        self.check_archive()?;
        errors.sort();
        errors
            .into_iter()
            .next()
            .map_or(Ok(()), |error| Err(SdkError::Other(error)))
    }

    /// Called while holding the children lock. A suspended child has no task
    /// left to settle it, so start exactly one cancellation settlement.
    fn request_cancel(self: &Arc<Self>, id: &str, rec: &mut ChildRunRecord, reason: &str) -> bool {
        let next = rec.transition(Event::Cancel, None);
        if next.phase == rec.phase {
            return false;
        }
        rec.phase = next.phase;
        rec.cancel_token.cancel_with(if reason == "user_requested" {
            ds_kernel::CancelReason::UserRequested
        } else {
            ds_kernel::CancelReason::Other(reason.into())
        });
        if next.cancelled {
            let suspended = rec.suspended.take().expect("suspended drive");
            rec.next_drive();
            let owner = self.clone();
            let id = id.to_owned();
            let reason = reason.to_owned();
            let usage = suspended.snapshot.budget_used;
            let pending_claim = match suspended.kind {
                SuspensionKind::Approval { requests } => Some(ChildApprovalClaim {
                    suspension_id: suspended.suspension_id.0,
                    requests,
                }),
                _ => None,
            };
            tokio::spawn(async move {
                owner
                    .finish_run(
                        &id,
                        sa::Status::Cancelled,
                        String::new(),
                        Some(reason),
                        Some(usage),
                        None,
                        pending_claim,
                    )
                    .await
            });
        }
        true
    }

    /// Estimate outside the lock. Apply the runtime's decision to the latest shared
    /// balance atomically, then retry only the idempotent store command.
    fn archive_admission(
        &self,
        run_id: &str,
        parent_call_id: &str,
        agent_id: &str,
        grant: Option<u64>,
    ) -> Result<(), SdkError> {
        if let Some(log) = &self.archive {
            log.append(
                "child_admitted",
                json!({"child_run_id":run_id,"parent_call_id":parent_call_id,"agent_id":agent_id,"token_grant":grant}),
            )?;
        }
        Ok(())
    }

    fn archive_settlement(
        &self,
        run_id: &str,
        agent_id: &str,
        status: &str,
        output: &str,
        tokens_used: u64,
    ) -> Result<(), SdkError> {
        if let Some(log) = &self.archive {
            log.append("child_settled", json!({"child_run_id":run_id,"agent_id":agent_id,"status":status,"output":output,"tokens_used":tokens_used}))?;
        }
        Ok(())
    }

    fn complete_child(
        &self,
        run_id: &str,
        status: sa::Status,
        output: &str,
        reason: Option<&str>,
        usage: Option<&BudgetUsage>,
        history: &[TurnMessage],
    ) -> Result<sa::SettlementPlan, SdkError> {
        if let Some(guard) = &self.lease_guard {
            guard.check()?;
        }
        let estimate = self
            .delegation
            .estimate_cost_usd
            .as_ref()
            .zip(usage)
            .map_or(0.0, |(estimate, usage)| estimate(usage));
        let tokens_used = usage.map_or(0, |u| u.total_tokens);
        let token_grant = self.token_grant(run_id);
        let mut plan = {
            let mut budget = self.budget.lock().unwrap_or_else(|e| e.into_inner());
            let plan = sa::Settlement {
                budget: budget.totals,
                token_grant,
                tokens_used,
                estimate: Some(estimate),
                status,
                reason: reason.map(str::to_owned),
            }
            .plan();
            budget.totals = plan.budget;
            if self.store.is_none() {
                budget.runs_active -= 1;
                budget.tokens_reserved = budget
                    .tokens_reserved
                    .saturating_sub(token_grant.unwrap_or(0));
            }
            plan
        };
        if let Some(store) = &self.store {
            let output = if plan.suppress_output { "" } else { output };
            let output_json = if self.durable() {
                json!({
                    "output":output, "reason":plan.reason, "usage":usage,
                    "history":if plan.status == sa::Status::Completed {history} else {&[]},
                    "tainted":self.is_tainted(),
                })
            } else {
                json!({"output":output, "reason":plan.reason})
            };
            let cmd = CompleteRunCmd {
                owner_id: self.owner_id.clone(),
                tenant_id: self.tenant_id.clone(),
                run_id: run_id.to_string(),
                status: plan.status.as_str().into(),
                output_json,
                tokens_used,
                cost_used_usd: plan.cost_used_usd,
                lease: None,
                acked_inbox_ids: Vec::new(),
                follow_up_inbox_events: Vec::new(),
                now_ms: (self.now_fn)(),
            };
            complete_with_retry(cmd, |cmd| store.complete_run(cmd))?;
            // A group cancellation and this terminal write can contend for
            // the same row. Publish the winner, even after a lost acknowledgement.
            let observed = store
                .child_run_authority(self.authority_cmd(run_id, None))
                .map_err(|source| SdkError::ChildSettlement {
                    run_id: run_id.into(),
                    source,
                })?;
            let published = sa::Publish {
                status: plan.status,
                stored_status: observed.status,
            }
            .plan();
            if let Some(error) = published.error {
                return Err(SdkError::ChildSettlement {
                    run_id: run_id.into(),
                    source: RuntimeError::InvalidInput(error),
                });
            }
            if let Some(reason) = published.reason {
                plan.status = published.status;
                plan.reason = Some(reason);
                plan.suppress_output = true;
            }
        }
        if self.archive.is_some() {
            let agent_id = self.children.lock().unwrap_or_else(|e| e.into_inner())[run_id]
                .agent_id
                .clone();
            self.archive_settlement(
                run_id,
                &agent_id,
                plan.status.as_str(),
                if plan.suppress_output { "" } else { output },
                tokens_used,
            )?;
        }
        Ok(plan)
    }

    fn authority_cmd(
        &self,
        run_id: &str,
        claim: Option<ChildApprovalClaim>,
    ) -> ChildRunAuthorityCmd {
        ChildRunAuthorityCmd {
            owner_id: self.owner_id.clone(),
            execution: None,
            resume: None,
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            run_id: run_id.into(),
            now_ms: (self.now_fn)(),
            claim,
        }
    }

    /// Read a capped group's latest usage so a new coordinator or a nested child
    /// cannot start with the whole original allowance.
    fn plan_budget(
        &self,
        token_grant: Option<u64>,
        resume: Option<sa::TokenBalance>,
        admitting: bool,
    ) -> Result<sa::BudgetPlan, SdkError> {
        let mut budget = self.budget.lock().unwrap_or_else(|e| e.into_inner());
        let group = if let Some(store) = self
            .store
            .as_ref()
            .filter(|_| !budget.group_ensured || budget.totals.max_tokens.is_some())
        {
            let group = match store.get_run_group(&self.tenant_id, &self.group_id)? {
                Some(group) => group,
                None if budget.group_ensured => {
                    return Err(
                        RuntimeError::NotFound(format!("run_group '{}'", self.group_id)).into(),
                    );
                }
                None => store
                    .create_run_group(CreateRunGroupCmd {
                        tenant_id: self.tenant_id.clone(),
                        group_id: self.group_id.clone(),
                        root_agent_id: self.parent_agent_id.clone(),
                        max_total_runs: self.delegation.max_total_runs,
                        max_concurrent: self.delegation.max_concurrent.max(1) as u32,
                        max_unfinished: self.delegation.max_unfinished,
                        max_spawn_depth: self.delegation.max_depth.max(1),
                        max_total_tokens: self.delegation.max_total_tokens,
                        max_total_cost_usd: self.delegation.max_total_cost_usd,
                        tainted: self.is_tainted(),
                        now_ms: (self.now_fn)(),
                    })
                    .or_else(|err| {
                        // A sibling coordinator can win creation between our read and insert.
                        store
                            .get_run_group(&self.tenant_id, &self.group_id)?
                            .ok_or(err)
                    })?,
            };
            budget.group_ensured = true;
            budget.tokens_reserved = group.tokens_reserved;
            Some(sa::TokenBalance {
                max_tokens: group.max_total_tokens,
                tokens_used: group.tokens_used,
            })
        } else {
            None
        };
        let mut plan = sa::BudgetInput {
            budget: budget.totals,
            token_grant,
            tokens_reserved: budget.tokens_reserved,
            group,
            resume,
            max_total_cost_usd: self.delegation.max_total_cost_usd,
        }
        .plan();
        budget.totals = plan.budget;
        if self.store.is_none() && admitting && plan.error.is_none() {
            // Local descendants share this lock. The check and reservation
            // cannot be interleaved with another admission or settlement.
            let reservation = sa::Reservation {
                max_tokens: budget.totals.max_tokens,
                tokens_used: budget.totals.tokens_used,
                tokens_reserved: budget.tokens_reserved,
                token_grant,
            }
            .plan_local(budget.runs_active, self.delegation.max_unfinished);
            plan.error = reservation.error;
            if plan.error.is_none() {
                budget.runs_active += 1;
            }
            budget.tokens_reserved = budget
                .tokens_reserved
                .saturating_add(reservation.token_grant.unwrap_or(0));
        }
        Ok(plan)
    }

    fn token_grant(&self, run_id: &str) -> Option<u64> {
        self.children.lock().unwrap_or_else(|e| e.into_inner())[run_id]
            .allocation
            .token_grant
    }

    /// Returns false only if the Store kept the claim or waiting state intact.
    fn change_execution(
        &self,
        cmd: ChildRunAuthorityCmd,
        taint: &AtomicBool,
    ) -> Result<bool, SdkError> {
        if let Some(guard) = &self.lease_guard {
            guard.check()?;
        }
        if let Some(store) = &self.store {
            let yielding = matches!(cmd.execution, Some(sa::ExecutionAction::Yield));
            let cancelling = cmd
                .resume
                .as_ref()
                .is_some_and(|r| r.get("cancel").is_some());
            let observed = store
                .child_run_authority(cmd)
                .map_err(SdkError::ChildAuthority)?;
            if observed.tainted {
                taint.store(true, Ordering::SeqCst);
                self.mark_tainted();
            }
            match observed.status.as_str() {
                "running" if !yielding => {}
                "waiting" if yielding => {}
                "busy" if !yielding && !cancelling => return Ok(false),
                "cancelled" => return Err(SdkError::ChildGroupCancelled),
                "expired" => return Err(SdkError::ChildApprovalExpired),
                _ => return Err(SdkError::StaleChildApproval),
            }
        }
        Ok(true)
    }

    async fn resume_mode(
        &self,
        mut resume: ChildResume,
        pending: &mut Option<ChildApprovalClaim>,
        taint: &AtomicBool,
        execution: &Execution<'_>,
    ) -> Result<DriveMode, SdkError> {
        let acquired = execution
            .acquire(pending.as_ref().map(|c| (c, &resume.resolution)), taint)
            .await;
        // A cancelled waiter has not consumed the approval. Settlement must
        // claim that exact round without reacquiring execution.
        if !matches!(acquired, Err(SdkError::ChildCancelled)) {
            *pending = None;
        }
        acquired?;
        // A budget rejection settles this slot, so it too must follow the claim.
        let plan = self.plan_budget(
            self.token_grant(&resume.snapshot.run_id),
            Some(sa::TokenBalance {
                max_tokens: resume.snapshot.config.budget.max_tokens,
                tokens_used: resume.snapshot.budget_used.total_tokens,
            }),
            false,
        )?;
        if let Some(error) = plan.error {
            return Err(SdkError::Other(error));
        }
        resume.snapshot.config.budget.max_tokens = plan.max_tokens;
        Ok(DriveMode::Resume {
            snapshot: resume.snapshot,
            input: KernelInput::SuspensionResolved {
                suspension_id: resume.suspension_id,
                resolution: resume.resolution,
            },
        })
    }

    /// Read only the namespaces selected by the runtime. Parent turns stay in the host.
    fn child_knowledge(
        &self,
        agent_id: &str,
        plan: &sa::ContextPlan,
        artifact_refs: Vec<String>,
        parent_summary: Option<String>,
    ) -> Result<sa::KnowledgePlan, SdkError> {
        let mut own = Vec::new();
        let mut shared = Vec::new();
        if let Some(store) = &self.store {
            if plan.read_own {
                own = store.list_memory_documents(&self.tenant_id, agent_id, None)?;
            }
            if let Some(shared_id) = &plan.shared_id {
                shared = store.list_memory_documents(&self.tenant_id, shared_id, None)?;
            }
        }
        Ok(sa::Knowledge {
            parent_summary,
            artifact_refs,
            own: own.into_iter().map(Into::into).collect(),
            shared: shared.into_iter().map(Into::into).collect(),
            index_memory: plan.read_own,
        }
        .plan())
    }

    /// Publishes the result and its notice together under the same lock as
    /// cancellation and approval. There is no window for an old drive to
    /// overwrite a resumed child's channel.
    fn publish(
        &self,
        id: &str,
        rec: &mut ChildRunRecord,
        status: sa::Status,
        mut result: Value,
    ) -> Value {
        rec.phase = match status {
            sa::Status::Completed => Phase::Completed,
            sa::Status::Failed => Phase::Failed,
            sa::Status::Cancelled => Phase::Cancelled,
            sa::Status::Suspended => Phase::Suspended,
        };
        result["child_run_id"] = json!(id);
        result["agent_id"] = json!(rec.agent_id);
        if rec.background {
            let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
            // Continuing or cancelling a parked approval starts a new drive.
            let slot = rec
                .notice_key
                .take()
                .unwrap_or_else(|| (queue.allocate_batch(), 0));
            queue.fill(slot, id, &rec.agent_id, status, &result);
        } else if let Some(slot) = rec.notice_key.take() {
            self.dispatch
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .notices
                .remove(&slot);
        }
        rec.done_tx.send_replace(Some(result.clone()));
        result
    }

    /// Before admission, and after losing execution authority, do not write
    /// any terminal status to the Store.
    fn local_result(&self, id: &str, status: sa::Status, result: Value) -> Value {
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let rec = map.get_mut(id).expect("registered child");
        if rec.phase == Phase::Cancelling {
            return self.publish(
                id,
                rec,
                sa::Status::Cancelled,
                json!({"status":"cancelled","error":rec.cancellation_reason()}),
            );
        }
        self.publish(id, rec, status, result)
    }

    /// This function owns the only settlement of an admitted child. No
    /// cancellation request can change its status once settlement begins.
    async fn finish_run(
        self: &Arc<Self>,
        id: &str,
        status: sa::Status,
        output: String,
        reason: Option<String>,
        usage: Option<BudgetUsage>,
        last_turns: Option<Vec<TurnMessage>>,
        pending_claim: Option<ChildApprovalClaim>,
    ) -> Value {
        let history = if status == sa::Status::Completed {
            let children = self.children.lock().unwrap_or_else(|e| e.into_inner());
            let rec = &children[id];
            format_child_history(
                &rec.start_history,
                &rec.goal,
                last_turns.as_deref().unwrap_or_default(),
                &output,
            )
        } else {
            Vec::new()
        };
        let owner = self.clone();
        let run_id = id.to_string();
        // A blocking Store or price callback must not pin a Tokio thread
        // that also runs the cancellation deadline.
        let settled = tokio::task::spawn_blocking(move || {
            let (status, reason) = if let Some(claim) = pending_claim {
                let mut cmd = owner.authority_cmd(&run_id, Some(claim));
                cmd.resume = Some(json!({"cancel":reason}));
                match owner.change_execution(cmd, &owner.tainted) {
                    Ok(_) => (status, reason),
                    Err(err @ SdkError::ChildGroupCancelled) => {
                        (sa::Status::Cancelled, Some(err.to_string()))
                    }
                    Err(err @ SdkError::ChildApprovalExpired) => {
                        (sa::Status::Failed, Some(err.to_string()))
                    }
                    Err(err) => return Err(err),
                }
            } else {
                (status, reason)
            };
            let plan = owner.complete_child(
                &run_id,
                status,
                &output,
                reason.as_deref(),
                usage.as_ref(),
                &history,
            )?;
            Ok((plan, output, history))
        })
        .await
        .map_err(|err| SdkError::Other(format!("child_settlement_failed: {id}: {err}")))
        .and_then(std::convert::identity);
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let rec = map.get_mut(id).expect("registered child");
        let (plan, output, history) = match settled {
            Ok(result) => result,
            Err(err) => {
                self.observe_fencing(&err);
                return self.publish(
                    id,
                    rec,
                    sa::Status::Failed,
                    json!({"status":"failed","error":err.to_string()}),
                );
            }
        };
        let result = if plan.status == sa::Status::Completed {
            rec.history = history;
            json!({"status":"completed", "output":output, "usage":usage})
        } else {
            let mut value = json!({"status":plan.status.as_str(), "error":plan.reason});
            if !plan.suppress_output && !output.is_empty() {
                value["output"] = Value::String(output);
            }
            value
        };
        self.publish(id, rec, plan.status, result)
    }

    fn acquire(
        &self,
        store: &dyn AgentStore,
        run_id: &str,
        agent_id: &str,
        binding: Option<(&str, &Value)>,
        token_grant: Option<u64>,
    ) -> Result<GroupSlotOutcome, SdkError> {
        let cmd = AcquireGroupSlotCmd {
            token_grant,
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            run_id: run_id.into(),
            agent_id: agent_id.into(),
            parent_run_id: Some(self.parent_run_id.clone()),
            parent_lease: self.parent_lease.clone(),
            spawn_depth: self.depth + 1,
            parent_tainted: self.is_tainted(),
            step_memo_key: None,
            input_digest: binding.map(|(digest, _)| digest.to_owned()),
            delegation: binding.map(|(_, request)| DelegationBinding {
                owner_id: self.owner_id.clone().expect("durable owner"),
                request: request.clone(),
            }),
            now_ms: (self.now_fn)(),
        };
        store.acquire_group_slot(cmd).map_err(Into::into)
    }

    fn check_failed_admission(&self, store: &dyn AgentStore, id: &str, error: &SdkError) {
        let Some(guard) = self.lease_guard.as_ref().filter(|_| self.durable()) else {
            return;
        };
        // A quota rejection has no effects. If the slot exists or the result
        // cannot be checked, the next lease must recover it before parent ack.
        let rows = store.list_child_runs(ListChildRunsCmd {
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            parent_run_id: self.parent_run_id.clone(),
        });
        if !matches!(rows,Ok(children) if children.iter().all(|row|row.run_id!=id)) {
            guard.mark_lost(error.to_string());
        }
    }

    /// Restore local waiters and follow-up history without re-emitting a
    /// background notice or charging the group for a second completion.
    fn hydrate(
        &self,
        rec: &mut ChildRunRecord,
        row: &StoredChild,
        call: &ChildCall,
    ) -> Result<Option<Value>, SdkError> {
        rec.input_digest = Some(row.input_digest.clone());
        rec.allocation.token_grant = row.token_grant;
        rec.goal = call.goal.clone();
        rec.start_history = call.history.clone().unwrap_or_default();
        let output = row.output_json.as_ref().unwrap_or(&Value::Null);
        // A crash after a Store transition can precede the corresponding append.
        // The runtime deduplicates these events by child run and verifies their data.
        self.archive_admission(
            &row.run_id,
            &call.parent_call_id,
            &row.agent_id,
            row.token_grant,
        )?;
        if matches!(row.status.as_str(), "completed" | "cancelled" | "failed") {
            self.archive_settlement(
                &row.run_id,
                &row.agent_id,
                &row.status,
                output["output"].as_str().unwrap_or(""),
                output["usage"]["total_tokens"].as_u64().unwrap_or(0),
            )?;
        }
        if row.tainted || output["tainted"] == true {
            self.mark_tainted();
        }
        let approval = row
            .suspension
            .as_ref()
            .is_some_and(|s| matches!(s.kind, SuspensionKind::Approval { .. }));
        if sa::needs_driver(
            &row.status,
            approval,
            self.delegation.on_child_approval.is_some(),
        ) {
            return Ok(None);
        }
        // The Store won a race with our first admission. A replay has no
        // new completion to announce and must not leave a hole in the queue.
        if let Some(slot) = rec.notice_key.take() {
            self.dispatch
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .notices
                .remove(&slot);
        }
        let mut value =
            json!({"status":row.status,"child_run_id":row.run_id,"agent_id":row.agent_id});
        match row.status.as_str() {
            "suspended" => {
                let suspension = row
                    .suspension
                    .as_ref()
                    .ok_or_else(|| SdkError::Other("child_suspension_missing".into()))?;
                value["requests"] = match &suspension.kind {
                    SuspensionKind::Approval { requests } => json!(requests),
                    _ => json!([]),
                };
                value["suspension_id"] = json!(suspension.suspension_id);
                rec.suspended = Some(SuspendedChild {
                    snapshot: Box::new(suspension.snapshot.clone()),
                    suspension_id: SuspensionId(suspension.suspension_id.clone()),
                    kind: suspension.kind.clone(),
                });
                rec.phase = Phase::Suspended;
            }
            "completed" => {
                rec.history = serde_json::from_value(output["history"].clone())?;
                value["output"] = output["output"].clone();
                value["usage"] = output["usage"].clone();
                rec.phase = Phase::Completed;
            }
            "failed" | "cancelled" => {
                let reason = output["reason"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if row.status == "cancelled" {
                        "group_cancelled"
                    } else {
                        "failed"
                    });
                value["error"] = json!(reason);
                if output["output"].as_str().is_some_and(|out| !out.is_empty()) {
                    value["output"] = output["output"].clone();
                }
                rec.phase = if row.status == "failed" {
                    Phase::Failed
                } else {
                    Phase::Cancelled
                };
            }
            _ => return Err(SdkError::Other("invalid_child_status".into())),
        }
        rec.done_tx.send_replace(Some(value.clone()));
        Ok(Some(value))
    }

    /// Validate every active descendant before the first ownership transfer.
    /// Settling an intermediate run on a missing contract would strand its children.
    fn validate_subtree(
        &self,
        store: &dyn AgentStore,
        row: &StoredChild,
        spec: Option<&AgentSpec>,
    ) -> Result<(), SdkError> {
        if !matches!(row.status.as_str(), "running" | "suspended") {
            return Ok(());
        }
        let spec = spec
            .filter(|spec| {
                row.request["contract_digest"] == sa::contract_digest(&child_contract(spec))
            })
            .ok_or_else(|| SdkError::Other("child_contract_changed".into()))?;
        if !spec.archive {
            if let Some(loaded) = &row.suspension {
                crate::archive::check_archive(
                    loaded.snapshot.config.host_metadata.as_ref(),
                    false,
                )?;
            } else if let Some(checkpoint) =
                store.load_run_checkpoint(&self.tenant_id, &row.run_id)?
            {
                crate::archive::check_archive(
                    checkpoint.snapshot.config.host_metadata.as_ref(),
                    false,
                )?;
            }
        }
        for child in store.list_child_runs(ListChildRunsCmd {
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            parent_run_id: row.run_id.clone(),
        })? {
            let target = spec
                .subagents
                .iter()
                .rev()
                .find(|agent| agent.id == child.agent_id);
            self.validate_subtree(store, &child, target)?;
        }
        Ok(())
    }

    /// Rebuild direct children from the Store. Hosts call this before
    /// driving the parent, including before reissuing checkpoint effects.
    pub async fn restore_children(self: &Arc<Self>) -> Result<(), SdkError> {
        let Some(store) = self.store.as_ref().filter(|_| self.durable()) else {
            return Ok(());
        };
        let mut restored = self.restored.lock().unwrap_or_else(|e| e.into_inner());
        if *restored {
            return Ok(());
        }
        if let Some(guard) = &self.lease_guard {
            guard.check()?;
        }
        let rows = store.list_child_runs(ListChildRunsCmd {
            tenant_id: self.tenant_id.clone(),
            group_id: self.group_id.clone(),
            parent_run_id: self.parent_run_id.clone(),
        })?;
        if rows.is_empty() {
            *restored = true;
            return Ok(());
        }
        let order = {
            let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
            let order = sa::restore_order(queue.cursor, rows, |row| {
                (row.request["batch"].as_u64(), row.request["index"].as_u64())
            });
            queue.last_batch = queue.last_batch.max(order.last_batch);
            order
        };
        for sa::RestoreEntry { row, .. } in &order.entries {
            self.validate_subtree(store.as_ref(), row, self.agents.get(&row.agent_id))?;
        }
        if let Some(group) = store.get_run_group(&self.tenant_id, &self.group_id)? {
            if group.tainted {
                self.mark_tainted();
            }
            let mut budget = self.budget.lock().unwrap_or_else(|e| e.into_inner());
            budget.totals.tokens_used = budget.totals.tokens_used.max(group.tokens_used);
            budget.totals.cost_used_usd = budget.totals.cost_used_usd.max(group.cost_used_usd);
        }
        let mut launches = Vec::new();
        let mut records = Vec::new();
        for sa::RestoreEntry { mut row, replay } in order.entries {
            let call = serde_json::from_value::<ChildCall>(row.request.clone())?;
            let background = serde_json::from_value(row.request["background"].clone())?;
            let mut rec = ChildRunRecord::new(
                row.agent_id.clone(),
                call.parent_call_id.clone(),
                background,
                Vec::new(),
                CancelToken::new(),
            );
            let id = row.run_id.clone();
            rec.allocation = Allocation {
                batch: row.request["batch"].as_u64().unwrap_or_else(|| {
                    self.dispatch
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .allocate_batch()
                }),
                index: row.request["index"].as_u64().unwrap_or(0) as u32,
                batch_tokens: row.request["batch_tokens"].as_u64(),
                token_grant: row.token_grant,
            };
            if matches!(row.status.as_str(), "running" | "suspended") {
                row = match self.acquire(
                    store.as_ref(),
                    &row.run_id,
                    &row.agent_id,
                    Some((&row.input_digest, &row.request)),
                    row.token_grant,
                )? {
                    GroupSlotOutcome::Recovered { child } => *child,
                    GroupSlotOutcome::Busy {} => {
                        rec.phase = Phase::Failed;
                        rec.input_digest = Some(row.input_digest);
                        rec.done_tx.send_replace(Some(
                            json!({"status":"error","error":"child_busy","child_run_id":id}),
                        ));
                        records.push((id, rec));
                        continue;
                    }
                    _ => return Err(SdkError::Other("missing_child_delegation".into())),
                };
            }
            if let Some(result) = self.hydrate(&mut rec, &row, &call)? {
                if rec.background && replay {
                    let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
                    let status = serde_json::from_value(result["status"].clone())?;
                    queue.fill(rec.allocation.key(), &id, &rec.agent_id, status, &result);
                }
            } else {
                let key = rec.allocation.key();
                self.dispatch
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .register(&mut rec, key);
                launches.push(self.clone().execute_child_run(
                    self.agents[&row.agent_id].clone(),
                    id.clone(),
                    call,
                    rec.cancel_token.clone(),
                    None,
                    None,
                    Some(row),
                ));
            }
            records.push((id, rec));
        }
        *self.total_started.lock().unwrap_or_else(|e| e.into_inner()) += records.len() as u32;
        self.children
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend(records);
        *restored = true;
        for task in launches {
            tokio::spawn(task);
        }
        Ok(())
    }

    fn execute_child_run(
        self: Arc<Self>,
        spec: AgentSpec,
        child_run_id: String,
        mut call: ChildCall,
        child_cancel: CancelToken,
        resume: Option<(ChildResume, ChildApprovalClaim)>,
        delegation: Option<sa::DelegationPlan>,
        mut recovered: Option<StoredChild>,
    ) -> Pin<Box<dyn Future<Output = Value> + Send>> {
        // Tokio orders semaphore waiters by first poll. Join that queue now,
        // before scheduling the task, so later submissions cannot jump ahead.
        // A pending waiter installs the spawned task's waker on its next poll.
        let entry = sa::child_entry(
            resume.is_some(),
            recovered
                .as_ref()
                .map(|row| sa::StoredEntry {
                    status: row.status.clone(),
                    execution_yielded: row.execution_yielded,
                    suspended: row.suspension.is_some(),
                    command: row.resume.as_ref().map(|command| {
                        if command.get("cancel").is_some() {
                            sa::EntryCommand::Cancel
                        } else {
                            sa::EntryCommand::Resolution
                        }
                    }),
                })
                .as_ref(),
        );
        let permit_waiter = entry.permit_first.then(|| {
            let mut acquire = Box::pin(self.sem.clone().acquire_owned());
            let queued = acquire
                .as_mut()
                .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()));
            async move {
                match queued {
                    std::task::Poll::Ready(permit) => permit,
                    std::task::Poll::Pending => acquire.await,
                }
            }
        });
        Box::pin(async move {
            // Resumed and recovered runs already own an admission.
            let (mut resume, mut pending_claim) = resume.unzip();
            let mut needs_settlement = !entry.admit;
            let mut usage_on_failure = resume.as_ref().map(|r| r.snapshot.budget_used);
            if let Some(row) = recovered.as_ref()
                && let Some(suspension) = row.suspension.as_ref()
            {
                // Cancellation can arrive while queued for a permit. A parked
                // approval still requires its single claim before settlement.
                usage_on_failure = Some(suspension.snapshot.budget_used);
                if row.resume.is_none()
                    && let SuspensionKind::Approval { requests } = &suspension.kind
                {
                    pending_claim = Some(ChildApprovalClaim {
                        suspension_id: suspension.suspension_id.clone(),
                        requests: requests.clone(),
                    });
                }
            }
            let last_turns = Arc::new(Mutex::new(Vec::new()));
            let watch_handle = self.parent_cancel.clone().map(|ptok| {
                let ctok = child_cancel.clone();
                if ptok.is_cancelled() {
                    ctok.cancel_with(ptok.reason());
                }
                tokio::spawn(async move {
                    let reason = ptok.cancelled().await;
                    ctok.cancel_with(reason);
                })
            });

            let mut denied = false;
            let execution = Execution {
                coordinator: &self,
                run_id: &child_run_id,
                cancel: &child_cancel,
                local: Mutex::new(None),
            };
            let dispatched: Result<ChildDispatch, SdkError> = async {
                if let Some(waiter) = permit_waiter {
                    let permit = tokio::select! {
                        biased;
                        err = LeaseGuard::lost(self.lease_guard.as_ref()) => return Err(err),
                        _ = child_cancel.cancelled() => return Err(SdkError::ChildCancelled),
                        permit = waiter => permit.map_err(|_| SdkError::Other("semaphore closed".into()))?,
                    };
                    *execution.local.lock().unwrap_or_else(|e| e.into_inner()) = Some(permit);
                }
                if let Some(guard) = &self.lease_guard {
                    guard.check()?;
                }
                if child_cancel.is_cancelled() {
                    return Err(SdkError::ChildCancelled);
                }
                let child_depth = self.depth + 1;
                let mut group_tainted = false;
                let mut budget = BudgetConfig::default();
                let mut parked = None;
                let mut checkpoint = None;
                if !needs_settlement {
                    let grant = self.token_grant(&child_run_id);
                    let plan = self.plan_budget(grant, None, true)?;
                    if let Some(error) = plan.error {
                        denied = true;
                        return Err(SdkError::Other(error));
                    }
                    budget.max_tokens = plan.max_tokens;
                    if let Some(store) = &self.store {
                        let binding = delegation.as_ref().map(|d| (d.input_digest.as_str(), &d.request));
                        let admission = self.acquire(store.as_ref(), &child_run_id, &spec.id, binding, grant)
                            .inspect_err(|err| {
                                // A refusal created no run, so there is nothing to recover.
                                denied = sa::admission_rejection(&err.to_string()).is_some();
                                if !denied {
                                    self.check_failed_admission(store.as_ref(), &child_run_id, err);
                                }
                            })?;
                        match admission {
                            GroupSlotOutcome::Admitted { tainted, token_grant } => {
                                group_tainted = tainted;
                                let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                                let rec = map.get_mut(&child_run_id).expect("registered child");
                                rec.queued = None;
                                if let Some(granted) = token_grant {
                                    budget.max_tokens = Some(granted);
                                    rec.allocation.token_grant = Some(granted);
                                }
                            }
                            GroupSlotOutcome::Recovered { child } => {
                                call = serde_json::from_value(child.request.clone())?;
                                let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                                let rec = map.get_mut(&child_run_id).expect("registered child");
                                if let Some(value) = self.hydrate(rec, &child, &call)? {
                                    return Ok(ChildDispatch::Replay(value));
                                }
                                execution.release_local();
                                recovered = Some(*child);
                            }
                            GroupSlotOutcome::Busy {} => {
                                denied = true;
                                return Err(SdkError::Other("child_busy".into()));
                            }
                            _ => return Err(SdkError::Other("invalid_child_admission".into())),
                        }
                    }
                    needs_settlement = true;
                    if self.archive.is_some() && recovered.is_none() {
                        self.archive_admission(&child_run_id, &call.parent_call_id, &spec.id, self.token_grant(&child_run_id))?;
                    }
                }

                let restoring = recovered.is_some();
                if let Some(row) = recovered {
                    group_tainted |= row.tainted;
                    if let Some(loaded) = row.suspension {
                        group_tainted |= loaded.tainted;
                        usage_on_failure = Some(loaded.snapshot.budget_used);
                        let suspension_id = SuspensionId(loaded.suspension_id);
                        let command = row.resume.unwrap_or_default();
                        if entry.source == sa::EntrySource::Cancel {
                            return Ok(ChildDispatch::Outcome(RunOutcome::Cancelled {
                                run_id: child_run_id.clone(),
                                output: String::new(),
                                reason: command["cancel"].as_str().unwrap_or_default().into(),
                                usage: loaded.snapshot.budget_used,
                            }));
                        }
                        if entry.source == sa::EntrySource::Resume {
                            // A consumed approval carries its exact decision.
                            // It must never call the handler or claim again.
                            resume = Some(ChildResume {
                                snapshot: loaded.snapshot,
                                suspension_id,
                                resolution: serde_json::from_value(command["resolution"].clone())?,
                            });
                        } else {
                            parked = Some(RunOutcome::Suspended {
                                run_id: child_run_id.clone(),
                                snapshot: Box::new(loaded.snapshot),
                                spec: SuspensionSpec {
                                    suspension_id,
                                    kind: loaded.kind,
                                    expires_at_ms: loaded.expires_at_ms,
                                },
                            });
                        }
                    } else {
                        let cp = self.store.as_ref().expect("durable child")
                            .load_run_checkpoint(&self.tenant_id, &child_run_id)?;
                        let plan = self.plan_budget(row.token_grant, cp.as_ref().map(|cp| sa::TokenBalance {
                            max_tokens: cp.snapshot.config.budget.max_tokens,
                            tokens_used: cp.snapshot.budget_used.total_tokens,
                        }), false)?;
                        if let Some(mut cp) = cp {
                            group_tainted |= cp.tainted;
                            usage_on_failure = Some(cp.snapshot.budget_used);
                            cp.snapshot.config.budget.max_tokens = plan.max_tokens;
                            checkpoint = Some(cp.snapshot);
                        }
                        if let Some(error) = plan.error {
                            return Err(SdkError::Other(error));
                        }
                        budget.max_tokens = plan.max_tokens;
                    }
                }
                let ChildCall {
                    parent_call_id, goal, history, context_mode, artifact_refs, summary,
                } = call;

                let context = self.context(&spec, context_mode, group_tainted);
                let child_tainted = context.tainted;
                let (start_history, start_cfg) = if resume.is_some() || parked.is_some() || checkpoint.is_some() {
                    let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                    let hist = map
                        .get(&child_run_id)
                        .map(|r| r.start_history.clone())
                        .unwrap_or_default();
                    (hist, None)
                } else {
                    let start_history = history.unwrap_or_default();
                    let knowledge = self.child_knowledge(&spec.id, &context, artifact_refs, summary)?;
                    let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(rec) = map.get_mut(&child_run_id) {
                        rec.goal = goal.clone();
                        rec.start_history = start_history.clone();
                    }
                    (start_history, Some(knowledge))
                };

                let mut child_tools = spec.tools.clone();
                let mut nested_coord: Option<Arc<SubagentCoordinator>> = None;
                let parent_snapshot = resume.as_ref().map(|r| &r.snapshot)
                    .or(checkpoint.as_ref())
                    .or_else(|| match &parked {
                        Some(RunOutcome::Suspended { snapshot, .. }) => Some(snapshot.as_ref()),
                        _ => None,
                    });
                let child_archive = Archive::new(
                    spec.archive.then(|| self.store.clone()).flatten(),
                    &self.tenant_id,
                    &spec.id,
                    &child_run_id,
                );
                let child_archive = if spec.archive && child_archive.is_none() {
                    return Err(crate::archive::missing_store(&spec.id));
                } else {
                    child_archive
                };
                crate::archive::check_archive(
                    parent_snapshot.and_then(|s| s.config.host_metadata.as_ref()),
                    child_archive.is_some(),
                )?;
                if (context.can_spawn && !spec.subagents.is_empty()) || parent_snapshot.is_some_and(Self::was_enabled) {
                    let nested = SubagentCoordinator::with_parent(SubagentCoordinatorOptions {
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
                    }, self.lease_guard.clone(), self.parent_lease.clone(), Some(&self), child_archive);
                    if let Some(snapshot) = parent_snapshot {
                        nested.restore_parent_snapshot(snapshot);
                    }
                    nested.restore_children().await?;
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

                *last_turns.lock().unwrap_or_else(|e| e.into_inner()) = start_history.clone();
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
                                    out.extend(nc.drain_visible_notices());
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

                if let Some(mt) = spec.max_turns {
                    budget.max_turns = mt;
                }

                let child_cell = nested_coord.as_ref().map(|nc| nc.taint_cell())
                    .unwrap_or_else(|| Arc::new(AtomicBool::new(child_tainted)));
                let mode = match start_cfg {
                    Some(knowledge) => Some(DriveMode::Start(RunConfig {
                        goal_attachments: Vec::new(),
                        history: start_history.clone(),
                        run_id: child_run_id.clone(),
                        goal: goal.clone(),
                        system_prompt: spec.system_prompt.clone(),
                        directives: spec.directives.clone(),
                        initial_knowledge: knowledge.initial_knowledge,
                        memory_index: knowledge.memory_index,
                        memory_writes_enabled: context.memory_writes_enabled,
                        skills: Vec::new(),
                        tools: registry.schemas(),
                        exposure_baseline: None,
                        governance: spec.governance.clone(),
                        repeat_fuse: Default::default(),
                        budget,
                        context: Default::default(),
                        prompt_budget: Default::default(),
                        host_metadata: None,
                    })),
                    None => checkpoint.map(DriveMode::Checkpoint),
                };

                let ctx = DriveRunContext {
                    taint_cell: Some(child_cell.clone()),
                    tenant_id: self.tenant_id.clone(),
                    agent_id: spec.id.clone(),
                    run_id: child_run_id.clone(),
                    provider: spec.provider.clone(),
                    archive: spec.archive,
        recovery: spec.recovery.clone(),
                    tools: registry,
                    store: self.store.clone(),
                    blob_store: self.blob_store.clone(),
                    risk_classifier: spec.risk_classifier.clone(),
                    risk_classifier_timeout: spec.risk_classifier_timeout,
                    taint_guard: spec.taint_guard,
                    default_tool_timeout: spec.default_tool_timeout,
                    max_run_wall: spec.max_run_wall,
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
                    lease_guard: self.lease_guard.clone(),
                    cancel_token: Some(child_cancel.clone()),
                };

                // Drain descendants before committing this child's suspension.
                // Re-arm this hook for each automatically approved round.
                let nested_cleanup = || nested_coord.as_ref().map(|nc|
                    Box::pin(nc.cancel_all("parent_finished")) as RunCleanup<'_>
                );
                let mut cleanup = nested_cleanup();
                let driven: Result<RunOutcome, SdkError> = async {
                    let scope = DriveScope {
                        child_owner: self.owner_id.as_deref(),
                        execution: Some(&execution),
                        coordinator: nested_coord.as_deref(),
                    };
                    // A crash can leave a parent waiting on a child holding
                    // the group's last slot. Restore the subtree first.
                    let mode = if let Some(r) = resume {
                        Some(self.resume_mode(r, &mut pending_claim, &child_cell, &execution).await?)
                    } else {
                        if restoring && parked.is_none() {
                            execution.acquire(None, &child_cell).await?;
                        }
                        mode
                    };
                    let mut outcome = match parked {
                        Some(outcome) => outcome,
                        None => drive_run_with_cleanup(
                            &ctx, mode.expect("child drive"), &mut cleanup, scope,
                        ).await?,
                    };

                    while let RunOutcome::Suspended {
                        ref run_id,
                        ref spec,
                        ref snapshot,
                    } = outcome
                    {
                        // commit_suspension has already released Store execution.
                        execution.release_local();
                        let SuspensionKind::Approval { ref requests } = spec.kind else {
                            break;
                        };
                        pending_claim = Some(ChildApprovalClaim {
                            suspension_id: spec.suspension_id.0.clone(),
                            requests: requests.clone(),
                        });
                        let Some(ref handler) = self.delegation.on_child_approval else {
                            break;
                        };
                        usage_on_failure = Some(snapshot.budget_used);
                        let request = ChildApprovalRequest {
                            child_run_id: run_id.clone(),
                            agent_id: ctx.agent_id.clone(),
                            parent_run_id: self.parent_run_id.clone(),
                            parent_call_id: parent_call_id.clone(),
                            suspension_id: spec.suspension_id.0.clone(),
                            requests: requests.clone(),
                        };
                        let timeout = self.delegation.approval_timeout
                            .unwrap_or(Duration::from_millis(sa::DEFAULT_APPROVAL_TIMEOUT_MS));
                        if timeout.is_zero() {
                            return Err(SdkError::Other("child_approval_timeout".into()));
                        }
                        let started = Instant::now();
                        let decisions = tokio::select! {
                            biased;
                            err = LeaseGuard::lost(self.lease_guard.as_ref()) => return Err(err),
                            _ = child_cancel.cancelled() => return Err(SdkError::ChildCancelled),
                            result = tokio::time::timeout(timeout, async { handler(request).await }) =>
                                result.map_err(|_| SdkError::Other("child_approval_timeout".into()))?,
                        };
                        // A callback may do synchronous work without yielding to the timer.
                        if started.elapsed() >= timeout {
                            return Err(SdkError::Other("child_approval_timeout".into()));
                        }
                        let decisions = decisions?;
                        sa::validate_approval(requests, &decisions).map_err(SdkError::Other)?;
                        let mode = self.resume_mode(ChildResume {
                            snapshot: snapshot.as_ref().clone(),
                            suspension_id: spec.suspension_id.clone(),
                            resolution: SuspensionResolution::Approval {
                                decisions,
                                abort_turn_on_deny: false,
                            },
                        }, &mut pending_claim, &child_cell, &execution).await?;
                        cleanup = nested_cleanup();
                        outcome = drive_run_with_cleanup(&ctx, mode, &mut cleanup, scope).await?;
                    }
                    Ok(outcome)
                }
                .await;
                // The child's output carries whatever taint it picked up back to the parent,
                // even when the child failed.
                if child_cell.load(Ordering::SeqCst) {
                    self.mark_tainted();
                }
                if let Some(cleanup) = cleanup {
                    if let Ok(ref outcome) = driven {
                        usage_on_failure = Some(match outcome {
                            RunOutcome::Completed { usage, .. }
                            | RunOutcome::Failed { usage, .. }
                            | RunOutcome::Cancelled { usage, .. } => *usage,
                            RunOutcome::Suspended { snapshot, .. } => snapshot.budget_used,
                        });
                    }
                    cleanup.await?;
                }
                // This run's terminal describes its kernel. The parent records
                // the authoritative settlement after budgeting and cancellation.
                crate::archive::finish(&ctx, driven).map(ChildDispatch::Outcome)
            }.await;

            if let Some(wh) = watch_handle {
                wh.abort();
            }
            let res = match dispatched {
                Ok(ChildDispatch::Replay(value)) => return value,
                Ok(ChildDispatch::Outcome(outcome)) => Ok(outcome),
                Err(error) => Err(error),
            };
            if let Err(err) = &res
                && (self.observe_fencing(err)
                    || matches!(
                        err,
                        SdkError::ChildAuthority(_)
                            | SdkError::DecisionArchive(_)
                            | SdkError::StaleChildApproval
                            | SdkError::LeaseLost(_)
                    ))
            {
                let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                let rec = map.get_mut(&child_run_id).expect("registered child");
                return self.publish(
                    &child_run_id,
                    rec,
                    sa::Status::Failed,
                    json!({"status":"failed","error":err.to_string()}),
                );
            }
            if !needs_settlement {
                let error = res
                    .expect_err("unadmitted child cannot be driven")
                    .to_string();
                let Some(rejection) = denied.then(|| sa::admission_rejection(&error)).flatten()
                else {
                    let status = if denied { "error" } else { "failed" };
                    return self.local_result(
                        &child_run_id,
                        sa::Status::Failed,
                        json!({"status":status, "error":error}),
                    );
                };
                if rejection.refund_started {
                    // The refusal created no run. Return the provisional
                    // lifetime admission so a later submission can use it.
                    *self.total_started.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
                }
                if !rejection.notify {
                    let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                    map.get_mut(&child_run_id)
                        .expect("registered child")
                        .background = false;
                }
                return self.local_result(
                    &child_run_id,
                    sa::Status::Failed,
                    json!({"status":"error", "error":rejection.error}),
                );
            }

            let cancellation_reason = {
                let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
                let rec = map.get_mut(&child_run_id).expect("registered child");
                if child_cancel.is_cancelled() {
                    rec.phase = rec.transition(Event::Cancel, None).phase;
                }
                let suspended = matches!(res, Ok(RunOutcome::Suspended { .. }));
                let step = rec.transition(
                    if suspended {
                        Event::Suspend
                    } else {
                        Event::Settle
                    },
                    None,
                );
                rec.phase = step.phase;
                if !step.cancelled
                    && let Ok(RunOutcome::Suspended {
                        spec: s, snapshot, ..
                    }) = res
                {
                    let requests = match &s.kind {
                        SuspensionKind::Approval { requests } => json!(requests),
                        _ => json!([]),
                    };
                    let result = json!({"status":"suspended", "suspension_id":s.suspension_id.0, "requests":requests});
                    rec.suspended = Some(SuspendedChild {
                        snapshot,
                        suspension_id: s.suspension_id,
                        kind: s.kind,
                    });
                    return self.publish(&child_run_id, rec, sa::Status::Suspended, result);
                }
                step.cancelled.then(|| rec.cancellation_reason())
            };
            let (status, output, reason, usage) = match res {
                Ok(RunOutcome::Completed { output, usage, .. }) => {
                    (sa::Status::Completed, output, None, Some(usage))
                }
                Ok(RunOutcome::Failed {
                    output,
                    reason,
                    usage,
                    ..
                }) => (sa::Status::Failed, output, Some(reason), Some(usage)),
                Ok(RunOutcome::Cancelled { reason, usage, .. }) => (
                    sa::Status::Cancelled,
                    String::new(),
                    Some(reason),
                    Some(usage),
                ),
                Ok(RunOutcome::Suspended { snapshot, .. }) => (
                    sa::Status::Cancelled,
                    String::new(),
                    None,
                    Some(snapshot.budget_used),
                ),
                Err(err) => (
                    sa::Status::Failed,
                    String::new(),
                    Some(err.to_string()),
                    usage_on_failure,
                ),
            };
            let turns = std::mem::take(&mut *last_turns.lock().unwrap_or_else(|e| e.into_inner()));
            let (status, output, reason) = match cancellation_reason {
                Some(reason) => (sa::Status::Cancelled, String::new(), Some(reason)),
                None if reason.as_deref() == Some("group_cancelled") => {
                    (sa::Status::Cancelled, String::new(), reason)
                }
                None => (status, output, reason),
            };
            self.finish_run(
                &child_run_id,
                status,
                output,
                reason,
                usage,
                Some(turns),
                pending_claim,
            )
            .await
        })
    }

    /// A follow-up creates a fresh run. Apply the same policy and count it once,
    /// only after all admission checks pass, even without a store.
    fn admit_new_run(&self, background: bool) -> Result<(), Value> {
        let mut started = self.total_started.lock().unwrap_or_else(|e| e.into_inner());
        let plan = sa::Admission {
            depth: self.depth,
            max_depth: self.delegation.max_depth,
            started: *started,
            max_total_runs: self.delegation.max_total_runs,
            background,
            allow_background: self.delegation.allow_background,
        }
        .plan();
        if let Some(error) = plan.error {
            return Err(json!({ "status": "error", "error": error }));
        }
        *started = plan.started;
        Ok(())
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
        let mode = context_mode
            .map(SubagentContextMode::parse)
            .unwrap_or_else(|| {
                spec.subagent_policy
                    .as_ref()
                    .map(|p| p.context_mode)
                    .unwrap_or_default()
            });
        self.start_child(
            spec,
            prompt,
            parent_call_id,
            run_in_background,
            mode,
            artifact_refs,
            None,
        )
        .await
    }

    fn context(
        &self,
        spec: &AgentSpec,
        context_mode: SubagentContextMode,
        group_tainted: bool,
    ) -> sa::ContextPlan {
        sa::Context {
            policy: SubagentPolicy {
                context_mode,
                ..spec.subagent_policy.clone().unwrap_or_default()
            },
            parent_agent_id: self.parent_agent_id.clone(),
            shared_memory_agent_id: self.delegation.shared_memory_agent_id.clone(),
            has_store: self.store.is_some(),
            parent_tainted: self.is_tainted(),
            history_tainted: false,
            group_tainted,
            depth: self.depth,
            max_depth: self.delegation.max_depth,
        }
        .plan()
    }

    async fn start_child(
        self: &Arc<Self>,
        spec: AgentSpec,
        goal: &str,
        parent_call_id: &str,
        background: bool,
        context_mode: SubagentContextMode,
        artifact_refs: &[String],
        previous: Option<(&str, Vec<TurnMessage>)>,
    ) -> Value {
        let context = self.context(&spec, context_mode, false);
        let previous_run_id = previous.as_ref().map(|(id, _)| id.to_string());
        let (parent_turn, history, summary) = {
            let frame = self.parent_frame.lock().unwrap_or_else(|e| e.into_inner());
            let history = previous
                .map(|(_, history)| history)
                .or_else(|| context.fork_prefix.then(|| frame.turns.clone()));
            (
                frame.turn,
                history,
                context.inherit_summary.then(|| frame.summary.clone()),
            )
        };
        if let Err(error) = self.restore_children().await {
            return json!({"status":"error","error":error.to_string()});
        }
        let allocation = match self.allocation(parent_call_id) {
            Ok(allocation) => allocation,
            Err(error) => return json!({"status":"error","error":error.to_string()}),
        };
        let delegation = self.durable().then(|| {
            sa::Delegation {
                parent_turn,
                batch: Some(allocation.batch),
                index: Some(allocation.index),
                batch_tokens: allocation.batch_tokens,
                tenant_id: self.tenant_id.clone(),
                parent_run_id: self.parent_run_id.clone(),
                parent_call_id: parent_call_id.into(),
                agent_id: spec.id.clone(),
                goal: goal.into(),
                background,
                context_mode: json!(context_mode).as_str().unwrap().into(),
                artifact_refs: artifact_refs.to_vec(),
                previous_run_id,
                history: history.clone().unwrap_or_default(),
                summary: summary.clone(),
                contract: child_contract(&spec),
            }
            .plan()
        });
        let id = delegation
            .as_ref()
            .map(|d| d.run_id.clone())
            .unwrap_or_else(|| {
                format!(
                    "{}:sub:{}:{}",
                    self.parent_run_id,
                    spec.id,
                    &Uuid::new_v4().to_string()[..8]
                )
            });
        let mut done = {
            let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = map.get(&id) {
                if rec.input_digest.as_deref()
                    != delegation.as_ref().map(|d| d.input_digest.as_str())
                {
                    return json!({"status":"error","error":"delegation_conflict"});
                }
                if let Some(value) = rec.done_tx.borrow().as_ref() {
                    return value.clone();
                }
                rec.done_tx.subscribe()
            } else {
                if let Err(error) = self.admit_new_run(background) {
                    return error;
                }
                let mut rec = ChildRunRecord::new(
                    spec.id.clone(),
                    parent_call_id.into(),
                    background,
                    Vec::new(),
                    CancelToken::new(),
                );
                rec.input_digest = delegation.as_ref().map(|d| d.input_digest.clone());
                if background && self.delegation.durable_child_waits {
                    rec.queued = delegation.clone();
                }
                rec.allocation = allocation;
                self.dispatch
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .register(&mut rec, allocation.key());
                let call = ChildCall {
                    parent_call_id: parent_call_id.into(),
                    goal: goal.into(),
                    history,
                    context_mode,
                    artifact_refs: artifact_refs.to_vec(),
                    summary,
                };
                let done = rec.done_tx.subscribe();
                let token = rec.cancel_token.clone();
                map.insert(id.clone(), rec);
                tokio::spawn(self.clone().execute_child_run(
                    spec.clone(),
                    id.clone(),
                    call,
                    token,
                    None,
                    delegation,
                    None,
                ));
                done
            }
        };
        if background {
            return json!({"status":"running","child_run_id":id,"agent_id":spec.id});
        }
        let _ = done.wait_for(Option::is_some).await;
        done.borrow().clone().expect("drive published a result")
    }

    pub async fn send_to_child(
        self: &Arc<Self>,
        child_run_id: &str,
        message: &str,
        parent_call_id: &str,
        run_in_background: bool,
    ) -> Value {
        if let Err(error) = self.restore_children().await {
            return json!({"status":"error","error":error.to_string()});
        }
        let mut done = {
            let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            let Some(rec) = map.get(child_run_id) else {
                return json!({ "status": "error", "error": format!("unknown child_run_id '{child_run_id}'") });
            };
            rec.done_tx.subscribe()
        };
        let _ = done.wait_for(Option::is_some).await;
        let result = done.borrow().clone().expect("drive published a result");
        if result["status"] == "error" && result["error"] == "child_busy" {
            return result;
        }
        let prev_status = result["status"].as_str().unwrap_or("failed");
        if prev_status != "completed" {
            return json!({
                "status": "error",
                "error": format!("cannot continue child run '{child_run_id}' in status '{prev_status}'")
            });
        }
        let (prev_agent_id, prev_hist) = {
            let map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            let rec = &map[child_run_id];
            (rec.agent_id.clone(), rec.history.clone())
        };
        let Some(spec) = self.agents.get(&prev_agent_id).cloned() else {
            return json!({ "status": "error", "error": format!("unknown subagent '{prev_agent_id}'") });
        };

        self.start_child(
            spec,
            message,
            parent_call_id,
            run_in_background,
            SubagentContextMode::Isolated,
            &[],
            Some((child_run_id, prev_hist)),
        )
        .await
    }

    /// Resume a child run suspended on approval (when `on_child_approval` was not provided). It
    /// keeps the admission and token grant, then reacquires execution before consuming
    /// the approval. Completion or cancellation accounts cumulative usage once.
    pub async fn resume_child_approval(
        self: &Arc<Self>,
        child_run_id: &str,
        suspension_id: &str,
        input: &ApprovalInput,
    ) -> Result<Value, SdkError> {
        self.restore_children().await?;
        let (spec, parent_call_id, goal, cancel_token, resume) = {
            let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
            let rec = map
                .get_mut(child_run_id)
                .ok_or_else(|| SdkError::Other("child_not_suspended".into()))?;
            let next = rec.transition(Event::Resume, Some(suspension_id));
            if let Some(error) = next.error {
                return Err(SdkError::Other(error));
            }
            let suspended = rec.suspended.as_ref().expect("validated approval");
            let spec =
                self.agents.get(&rec.agent_id).cloned().ok_or_else(|| {
                    SdkError::Other(format!("Unknown subagent '{}'", rec.agent_id))
                })?;
            // A malformed response leaves the same approval available to retry.
            let SuspensionKind::Approval { requests } = &suspended.kind else {
                unreachable!("validated approval")
            };
            let resolution = sa::ApprovalInput {
                approved: input.approved,
                responder: input.responder.clone(),
                reason: input.reason.clone(),
                per_call: Some(
                    input
                        .per_call
                        .iter()
                        .map(|(id, decision)| {
                            (
                                id.clone(),
                                sa::CallOverride::Detailed {
                                    approved: decision.approved,
                                    reason: decision.reason.clone(),
                                },
                            )
                        })
                        .collect(),
                ),
                abort_turn_on_deny: input.abort_turn_on_deny,
            }
            .resolve(requests)
            .map_err(SdkError::Other)?;
            if let Some(guard) = &self.lease_guard {
                guard.check()?;
            }
            let suspended = rec.suspended.take().expect("validated approval");
            let SuspensionKind::Approval { requests } = suspended.kind else {
                unreachable!("validated approval")
            };
            rec.phase = next.phase;
            rec.next_drive();
            if rec.background {
                let mut queue = self.dispatch.lock().unwrap_or_else(|e| e.into_inner());
                let batch = queue.allocate_batch();
                queue.register(rec, (batch, 0));
            }
            (
                spec,
                rec.parent_call_id.clone(),
                rec.goal.clone(),
                rec.cancel_token.clone(),
                (
                    ChildResume {
                        snapshot: *suspended.snapshot,
                        suspension_id: suspended.suspension_id.clone(),
                        resolution,
                    },
                    ChildApprovalClaim {
                        suspension_id: suspended.suspension_id.0,
                        requests,
                    },
                ),
            )
        };
        let fut = self.clone().execute_child_run(
            spec,
            child_run_id.to_owned(),
            ChildCall {
                parent_call_id,
                goal,
                history: None,
                context_mode: SubagentContextMode::Isolated,
                artifact_refs: Vec::new(),
                summary: None,
            },
            cancel_token,
            Some(resume),
            None,
            None,
        );
        tokio::spawn(fut)
            .await
            .map_err(|err| SdkError::Other(err.to_string()))
    }

    pub async fn wait_children(&self, run_ids: &[String], timeout: Option<Duration>) -> Value {
        let mut results = serde_json::Map::new();
        let deadline = timeout.and_then(|duration| Instant::now().checked_add(duration));
        // Capture every drive before the first await, including siblings we
        // will not observe until after another child has finished.
        let mut drives = Vec::new();
        {
            let children = self.children.lock().unwrap_or_else(|e| e.into_inner());
            for id in run_ids {
                match children.get(id) {
                    Some(rec) => drives.push((id, rec.done_tx.subscribe())),
                    None => {
                        results.insert(
                            id.clone(),
                            json!({
                                "status":"error", "error":format!("unknown child_run_id '{id}'")
                            }),
                        );
                    }
                }
            }
        }
        for (_, done) in &mut drives {
            if let Some(deadline) = deadline {
                if deadline <= Instant::now() {
                    break;
                }
                let _ = timeout_at(deadline, done.wait_for(Option::is_some)).await;
            } else {
                let _ = done.wait_for(Option::is_some).await;
            }
        }
        // Match publish's lock order: children first, then the drive's watch.
        // No guard lives across an await.
        let children = self.children.lock().unwrap_or_else(|e| e.into_inner());
        for (id, done) in drives {
            let value = done.borrow().clone().unwrap_or_else(|| {
                json!({
                    "status":children[id].phase.as_str(),"child_run_id":id
                })
            });
            results.insert(id.clone(), value);
        }
        drop(children);
        json!({ "results": Value::Object(results) })
    }

    pub fn cancel_child(self: &Arc<Self>, run_id: &str) -> Value {
        let mut map = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = map.get_mut(run_id) else {
            return json!({ "status": "error", "error": format!("unknown child_run_id '{run_id}'") });
        };
        if let Some(result) = rec.done_tx.borrow().as_ref()
            && result["status"] == "error"
            && result["error"] == "child_busy"
        {
            return result.clone();
        }
        let accepted = self.request_cancel(run_id, rec, "user_requested");
        let status = if accepted {
            "cancelling"
        } else {
            rec.phase.as_str()
        };
        json!({ "status":status, "child_run_id": run_id, "cancelled":accepted })
    }
}

pub fn create_subagent_tools(coordinator: Arc<SubagentCoordinator>) -> Vec<ToolDef> {
    let mut tools = create_dispatch_tools(coordinator.clone());
    if coordinator.delegation.durable_child_waits {
        let contracts = Arc::new(child_contracts(coordinator.agents.values()));
        for tool in &mut tools {
            let exec = tool.exec.clone();
            let name = tool.schema.name.clone();
            let coordinator = coordinator.clone();
            let contracts = contracts.clone();
            tool.exec = Arc::new(move |args, ctx| {
                if let Some((ids, metadata)) = ds_runtime::child_wait::pending(
                    &coordinator.tenant_id,
                    &coordinator.parent_run_id,
                    &ctx.call_id,
                    &name,
                    &args,
                    &contracts,
                ) {
                    if ctx.tainted {
                        coordinator.mark_tainted();
                    }
                    return Box::pin(async move {
                        Ok(crate::attachments::child_runs_pending_with_metadata(
                            ids,
                            ds_kernel::WaitMode::All,
                            metadata,
                        ))
                    });
                }
                exec(args, ctx)
            });
        }
    }
    tools
}

/// The durable child job can only run the registered coordinator operations.
/// Never look up a user tool by a name carried in an inbox event.
fn create_dispatch_tools(coordinator: Arc<SubagentCoordinator>) -> Vec<ToolDef> {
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
                let waited = coord
                    .wait_children(&ids, timeout_ms.map(Duration::from_millis))
                    .await;
                Ok(sa::ordered_results(&ids, &waited["results"]))
            }
        },
    );

    let c4 = coordinator;
    let cancel_tool = fn_tool(
        "cancel_agent",
        "Request cancellation of a running or suspended sub-agent by `run_id`.",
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_retries_the_identical_command_once_only() {
        let cmd = CompleteRunCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "child".into(),
            status: "completed".into(),
            output_json: json!({"output": "result"}),
            tokens_used: 13,
            cost_used_usd: 0.25,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 123,
        };
        for failures in 0..=2 {
            let mut attempts = 0;
            let result = complete_with_retry(cmd.clone(), |attempt| {
                attempts += 1;
                assert_eq!(attempt, cmd);
                if attempts <= failures {
                    Err(RuntimeError::Sqlite("no reply".into()))
                } else {
                    Ok(())
                }
            });
            assert_eq!(attempts, (failures + 1).min(2));
            assert_eq!(result.is_ok(), failures < 2);
        }
    }
}
