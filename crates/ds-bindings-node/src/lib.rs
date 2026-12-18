#[cfg(feature = "sqlite")]
use std::path::Path;
use std::sync::Arc;

use ds_kernel::{KernelInput, KernelSnapshot, RunConfig, RunKernel, RunPhase, StepOutput};
use ds_runtime::RuntimeError;
use ds_runtime::blob::{BlobRangePage, BlobStore, LocalFsBlobStore};
use ds_runtime::cron::next_fire_after;
use ds_runtime::host_plan::{
    PartialOutboxPolicy, PlanWakeupInput, ScopedStep, derive_wakeup_run_id, merge_outbox_policy,
    plan_wakeup, resolve_inbox_trigger_trust, scoped_step_digest,
};
#[cfg(feature = "sqlite")]
use ds_runtime::markdown::{load_skills_from_dir, sync_memory_dir_to_store};
use ds_runtime::markdown::{scan_memory_dir, scan_skills_dir};
use ds_runtime::outbox::{OutboxDecisionInput, decide_outbox};
#[cfg(feature = "sqlite")]
use ds_runtime::store::AgentStore;
#[cfg(feature = "sqlite")]
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, ClaimOutboxCmd, ClaimReadyWakeupCmd,
    ClaimWakeupCmd, CommitSuspensionCmd, CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd,
    EnqueueOutboxCmd, FinishToolEffectCmd, ListToolEffectsCmd, MarkOutboxDeliveredCmd,
    MarkOutboxFailedCmd, MemorySlot, NackWakeupCmd, PushInboxCmd, RenewLeaseCmd,
    SaveRunCheckpointCmd, UpsertSkillCmd, UpsertTimerCmd,
};
#[cfg(feature = "sqlite")]
use ds_store_sqlite::SqliteAgentStore;
use napi::bindgen_prelude::*;
use napi_derive::napi;

fn to_napi_err(err: impl std::fmt::Display) -> napi::Error {
    napi::Error::new(Status::GenericFailure, err.to_string())
}

fn phase_str(p: RunPhase) -> &'static str {
    match p {
        RunPhase::Running => "running",
        RunPhase::AwaitingHost => "awaiting_host",
        RunPhase::Suspended => "suspended",
        RunPhase::Terminal => "terminal",
    }
}

pub struct BlockingTask<T> {
    work: Option<Box<dyn FnOnce() -> Result<T> + Send>>,
}

impl<T> Task for BlockingTask<T>
where
    T: Send + ToNapiValue + TypeName + 'static,
{
    type Output = T;
    type JsValue = T;

    fn compute(&mut self) -> Result<Self::Output> {
        let work = self.work.take().ok_or_else(|| {
            napi::Error::new(Status::GenericFailure, "blocking task already executed")
        })?;
        work()
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

fn spawn_blocking<F, T>(work: F) -> AsyncTask<BlockingTask<T>>
where
    F: FnOnce() -> Result<T> + Send + 'static,
    T: Send + ToNapiValue + TypeName + 'static,
{
    AsyncTask::new(BlockingTask {
        work: Some(Box::new(work)),
    })
}

pub struct VoidTask {
    work: Option<Box<dyn FnOnce() -> Result<()> + Send>>,
}

impl Task for VoidTask {
    type Output = ();
    type JsValue = Undefined;

    fn compute(&mut self) -> Result<Self::Output> {
        let work = self.work.take().ok_or_else(|| {
            napi::Error::new(Status::GenericFailure, "void task already executed")
        })?;
        work()
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> Result<Self::JsValue> {
        Ok(())
    }
}

#[cfg(feature = "sqlite")]
fn spawn_void<F>(work: F) -> AsyncTask<VoidTask>
where
    F: FnOnce() -> Result<()> + Send + 'static,
{
    AsyncTask::new(VoidTask {
        work: Some(Box::new(work)),
    })
}

pub struct BlobReadRangeTask {
    store: Arc<LocalFsBlobStore>,
    blob_ref: String,
    offset: u64,
    limit: u64,
}

impl Task for BlobReadRangeTask {
    type Output = BlobRangePage;
    type JsValue = BlobPageJs;

    fn compute(&mut self) -> Result<Self::Output> {
        self.store
            .read_range(&self.blob_ref, self.offset, self.limit)
            .map_err(to_napi_err)
    }

    fn resolve(&mut self, _env: Env, page: Self::Output) -> Result<Self::JsValue> {
        Ok(BlobPageJs {
            content: Buffer::from(page.content),
            total_bytes: page.total_bytes as f64,
            has_more: page.has_more,
        })
    }
}

#[napi]
pub struct NativeRunKernel {
    inner: RunKernel,
    initial_step: Option<StepOutput>,
}

#[napi]
impl NativeRunKernel {
    #[napi(factory)]
    pub fn start(config_json: String, now_ms: f64) -> Result<Self> {
        let cfg: RunConfig = serde_json::from_str(&config_json).map_err(to_napi_err)?;
        let (kernel, out) = RunKernel::start(cfg, now_ms.max(0.0) as u64).map_err(to_napi_err)?;
        Ok(Self {
            inner: kernel,
            initial_step: Some(out),
        })
    }

    #[napi(factory)]
    pub fn restore(snapshot_json: String) -> Result<Self> {
        let snap: KernelSnapshot = serde_json::from_str(&snapshot_json).map_err(to_napi_err)?;
        let kernel = RunKernel::restore(snap).map_err(to_napi_err)?;
        Ok(Self {
            inner: kernel,
            initial_step: None,
        })
    }

    #[napi]
    pub fn take_initial_step_json(&mut self) -> Result<Option<String>> {
        match self.initial_step.take() {
            Some(step) => Ok(Some(serde_json::to_string(&step).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn step(&mut self, input_json: String, now_ms: f64) -> Result<String> {
        let input: KernelInput = serde_json::from_str(&input_json).map_err(to_napi_err)?;
        let out = self
            .inner
            .step(input, now_ms.max(0.0) as u64)
            .map_err(to_napi_err)?;
        serde_json::to_string(&out).map_err(to_napi_err)
    }

    #[napi]
    pub fn snapshot_json(&self) -> Result<String> {
        serde_json::to_string(&self.inner.snapshot()).map_err(to_napi_err)
    }

    /// Re-issues the effects a restored checkpoint is still waiting on (same call ids).
    #[napi]
    pub fn outstanding_effects_json(&mut self) -> Result<String> {
        let out = self.inner.outstanding_effects().map_err(to_napi_err)?;
        serde_json::to_string(&out).map_err(to_napi_err)
    }

    #[napi]
    pub fn phase(&self) -> String {
        phase_str(self.inner.phase()).to_string()
    }

    #[napi]
    pub fn turn(&self) -> u32 {
        self.inner.turn()
    }
}

#[napi]
pub fn host_derive_wakeup_run_id(batch_json: String) -> Result<String> {
    let batch = serde_json::from_str(&batch_json).map_err(to_napi_err)?;
    Ok(derive_wakeup_run_id(&batch))
}

#[napi]
pub fn advance_goal(log_json: String, state_json: String) -> Result<String> {
    let log = serde_json::from_str(&log_json).map_err(to_napi_err)?;
    let checkpoint = serde_json::from_str(&state_json).map_err(to_napi_err)?;
    let state = ds_runtime::goals::advance_goal(&log, checkpoint).map_err(to_napi_err)?;
    serde_json::to_string(&state).map_err(to_napi_err)
}

#[napi]
pub fn replay_goal(input_json: String) -> Result<String> {
    ds_runtime::goals::replay_goal_json(&input_json).map_err(to_napi_err)
}

#[napi]
pub fn host_plan_delivery(input_json: String) -> Result<String> {
    ds_runtime::delivery::plan_json(&input_json).map_err(to_napi_err)
}

#[napi]
pub fn host_plan_inbox(input_json: String) -> Result<u32> {
    let input: ds_runtime::inbox::CoalescingInput =
        serde_json::from_str(&input_json).map_err(to_napi_err)?;
    input
        .coalesced_len()
        .map(|count| count as u32)
        .map_err(to_napi_err)
}

#[napi]
pub fn host_plan_memory(input_json: String) -> Result<String> {
    ds_runtime::memory::plan_json(&input_json).map_err(to_napi_err)
}

#[napi]
pub fn host_plan_subagent(input_json: String) -> Result<String> {
    ds_runtime::subagent::plan_json(&input_json).map_err(to_napi_err)
}

#[napi]
pub fn host_plan_wakeup(input_json: String) -> Result<String> {
    let input: PlanWakeupInput = serde_json::from_str(&input_json).map_err(to_napi_err)?;
    let plan = plan_wakeup(input).map_err(to_napi_err)?;
    serde_json::to_string(&plan).map_err(to_napi_err)
}

#[napi]
pub fn host_plan_approval(input_json: String) -> Result<String> {
    let input: ds_runtime::resolution::ApprovalCommand =
        serde_json::from_str(&input_json).map_err(to_napi_err)?;
    let decision = input.plan().map_err(to_napi_err)?;
    serde_json::to_string(&decision).map_err(to_napi_err)
}

#[napi]
pub fn host_merge_outbox_policy(partial_json: Option<String>) -> Result<String> {
    let partial: Option<PartialOutboxPolicy> = match partial_json {
        Some(raw) => Some(serde_json::from_str(&raw).map_err(to_napi_err)?),
        None => None,
    };
    let merged = merge_outbox_policy(partial);
    serde_json::to_string(&merged).map_err(to_napi_err)
}

#[napi]
pub fn host_compute_step_digest(input_json: String) -> Result<String> {
    let input: ScopedStep = serde_json::from_str(&input_json).map_err(to_napi_err)?;
    Ok(scoped_step_digest(input))
}

#[napi]
pub fn host_resolve_inbox_trigger_trust(
    source: String,
    explicit: Option<String>,
) -> Result<String> {
    resolve_inbox_trigger_trust(&source, explicit.as_deref())
        .map(str::to_string)
        .map_err(to_napi_err)
}

#[napi]
pub fn count_tokens(text: String) -> u32 {
    ds_kernel::count_tokens(&text)
}

/// The next fire time of a cron timer strictly after `after_ms`, in UTC ms. Errors with the
/// store's `invalid input: ...` message when the expression or timezone is invalid.
#[napi]
pub fn host_cron_next_fire_after(expr: String, timezone: String, after_ms: i64) -> Result<i64> {
    let after = u64::try_from(after_ms).map_err(to_napi_err)?;
    let next = next_fire_after(&expr, &timezone, after).map_err(to_napi_err)?;
    i64::try_from(next).map_err(to_napi_err)
}

/// How a store enqueues one outbox message: `{status, suppression_reason, batch_key, not_before_ms}`.
#[napi]
pub fn host_decide_outbox(input_json: String) -> Result<String> {
    let input: OutboxDecisionInput = serde_json::from_str(&input_json).map_err(to_napi_err)?;
    serde_json::to_string(&decide_outbox(&input)).map_err(to_napi_err)
}

/// The memory upserts a store applies to sync `<dir>/{instructions,preferences,...}/*.md`.
#[napi]
pub fn host_scan_memory_dir(
    tenant_id: String,
    agent_id: String,
    dir_path: String,
    now_ms: i64,
) -> Result<String> {
    let now = u64::try_from(now_ms).map_err(to_napi_err)?;
    let cmds = scan_memory_dir(&tenant_id, &agent_id, std::path::Path::new(&dir_path), now)
        .map_err(to_napi_err)?;
    serde_json::to_string(&cmds).map_err(to_napi_err)
}

/// The skill upserts a store applies to load `<dir>/*/SKILL.md`.
#[napi]
pub fn host_scan_skills_dir(
    tenant_id: String,
    scope_id: String,
    dir_path: String,
    now_ms: i64,
) -> Result<String> {
    let now = u64::try_from(now_ms).map_err(to_napi_err)?;
    let cmds = scan_skills_dir(&tenant_id, &scope_id, std::path::Path::new(&dir_path), now)
        .map_err(to_napi_err)?;
    serde_json::to_string(&cmds).map_err(to_napi_err)
}

#[cfg(feature = "sqlite")]
#[napi]
pub struct NativeRuntimeStore {
    inner: Arc<SqliteAgentStore>,
}

#[cfg(feature = "sqlite")]
#[napi]
impl NativeRuntimeStore {
    #[napi(factory)]
    pub fn open(db_path: String) -> Result<Self> {
        let store = SqliteAgentStore::open(db_path).map_err(to_napi_err)?;
        Ok(Self {
            inner: Arc::new(store),
        })
    }

    #[napi(factory)]
    pub fn open_in_memory() -> Result<Self> {
        let store = SqliteAgentStore::open_in_memory().map_err(to_napi_err)?;
        Ok(Self {
            inner: Arc::new(store),
        })
    }

    #[napi]
    pub fn rpc_once(&self, input_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let input = serde_json::from_str(&input_json).map_err(to_napi_err)?;
            let reply = store.rpc_once(input).map_err(to_napi_err)?;
            serde_json::to_string(&reply).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn push_inbox(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: PushInboxCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.push_inbox(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn claim_next_wakeup(&self, cmd_json: String) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: ClaimWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            match store.claim_next_wakeup(cmd).map_err(to_napi_err)? {
                Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn claim_next_ready_wakeup(
        &self,
        cmd_json: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: ClaimReadyWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            match store.claim_next_ready_wakeup(cmd).map_err(to_napi_err)? {
                Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn renew_lease(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: RenewLeaseCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.renew_lease(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn ack_wakeup(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: AckWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.ack_wakeup(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn nack_wakeup(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: NackWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.nack_wakeup(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn upsert_timer(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: UpsertTimerCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.upsert_timer(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn cancel_timer(
        &self,
        tenant_id: String,
        agent_id: String,
        name: String,
        now_ms: f64,
    ) -> AsyncTask<BlockingTask<bool>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            store
                .cancel_timer(&tenant_id, &agent_id, &name, now_ms.max(0.0) as u64)
                .map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn cancel_followup(
        &self,
        tenant_id: String,
        agent_id: String,
        name: String,
        now_ms: f64,
    ) -> AsyncTask<BlockingTask<bool>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            store
                .cancel_followup(&tenant_id, &agent_id, &name, now_ms.max(0.0) as u64)
                .map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_timers(
        &self,
        tenant_id: String,
        agent_id: String,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .list_timers(&tenant_id, &agent_id)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn poll_due_timers(
        &self,
        now_ms: f64,
        tenant_id: Option<String>,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let now = now_ms.max(0.0) as u64;
            let res = match tenant_id.as_deref() {
                Some(tid) => store.poll_due_timers_for_tenant(tid, now),
                None => store.poll_due_timers(now),
            }
            .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn create_run_group(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: CreateRunGroupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.create_run_group(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn get_run_group(
        &self,
        tenant_id: String,
        group_id: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            match store
                .get_run_group(&tenant_id, &group_id)
                .map_err(to_napi_err)?
            {
                Some(g) => Ok(Some(serde_json::to_string(&g).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn acquire_group_slot(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: AcquireGroupSlotCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.acquire_group_slot(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_child_runs(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.list_child_runs(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn child_run_authority(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.child_run_authority(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn cancel_run_group(
        &self,
        tenant_id: String,
        group_id: String,
        reason: String,
        now_ms: f64,
    ) -> AsyncTask<BlockingTask<u32>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let n = store
                .cancel_run_group(&tenant_id, &group_id, &reason, now_ms.max(0.0) as u64)
                .map_err(to_napi_err)?;
            Ok(n as u32)
        })
    }

    #[napi]
    pub fn create_run(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: CreateRunCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.create_run(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn commit_suspension(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: CommitSuspensionCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.commit_suspension(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn save_run_checkpoint(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: SaveRunCheckpointCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.save_run_checkpoint(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn load_run_checkpoint(
        &self,
        tenant_id: String,
        run_id: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            match store
                .load_run_checkpoint(&tenant_id, &run_id)
                .map_err(to_napi_err)?
            {
                Some(cp) => Ok(Some(serde_json::to_string(&cp).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn append_decision(&self, event_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let event = serde_json::from_str(&event_json).map_err(to_napi_err)?;
            store.append_decision(event).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn load_decision_trace(
        &self,
        tenant_id: String,
        agent_id: String,
        run_id: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            store
                .load_decision_trace(&tenant_id, &agent_id, &run_id)
                .map_err(to_napi_err)?
                .map(|trace| serde_json::to_string(&trace).map_err(to_napi_err))
                .transpose()
        })
    }

    #[napi]
    pub fn load_suspension(
        &self,
        tenant_id: String,
        suspension_id: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            match store
                .load_suspension(&tenant_id, &suspension_id)
                .map_err(to_napi_err)?
            {
                Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn poll_expired_suspensions(
        &self,
        now_ms: f64,
        tenant_id: Option<String>,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let now = now_ms.max(0.0) as u64;
            let res = match tenant_id.as_deref() {
                Some(tid) => store.poll_expired_suspensions_for_tenant(tid, now),
                None => store.poll_expired_suspensions(now),
            }
            .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn complete_run(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: CompleteRunCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.complete_run(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn begin_tool_effect(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let input: ds_runtime::reconciliation::EffectBegin =
                serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store
                .begin_tool_effect_with_legacy(input.cmd, input.legacy_args_sha256)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn begin_business_effect(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let input: ds_runtime::business::Begin =
                serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store
                .begin_business_effect(input.cmd, input.business_key_hash)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn finish_tool_effect(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: FinishToolEffectCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.finish_tool_effect(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_tool_effects(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: ListToolEffectsCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.list_tool_effects(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn enqueue_outbox(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: EnqueueOutboxCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.enqueue_outbox(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn claim_due_outbox(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: ClaimOutboxCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.claim_due_outbox(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn mark_outbox_delivered(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: ds_runtime::delivery::Receipt<MarkOutboxDeliveredCmd> =
                serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.mark_outbox_delivered_fenced(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn mark_outbox_failed(&self, cmd_json: String) -> AsyncTask<VoidTask> {
        let store = Arc::clone(&self.inner);
        spawn_void(move || {
            let cmd: ds_runtime::delivery::Receipt<MarkOutboxFailedCmd> =
                serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            store.mark_outbox_failed_fenced(cmd).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_outbox(
        &self,
        tenant_id: String,
        agent_id: String,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .list_outbox(&tenant_id, &agent_id)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn upsert_memory(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let write = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.upsert_memory_fenced(write).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn get_memory(
        &self,
        tenant_id: String,
        agent_id: String,
        record_id: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            match store
                .get_memory(&tenant_id, &agent_id, &record_id)
                .map_err(to_napi_err)?
            {
                Some(d) => Ok(Some(serde_json::to_string(&d).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn list_memory_index(
        &self,
        tenant_id: String,
        agent_id: String,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .list_memory_index(&tenant_id, &agent_id)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn search_memory(
        &self,
        tenant_id: String,
        agent_id: String,
        query: String,
        top_k: u32,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .search_memory(&tenant_id, &agent_id, &query, top_k as usize)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_memory_documents(
        &self,
        tenant_id: String,
        agent_id: String,
        slot: Option<String>,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let parsed = match slot {
                Some(s) => Some(MemorySlot::from_str(&s).map_err(to_napi_err)?),
                None => None,
            };
            let res = store
                .list_memory_documents(&tenant_id, &agent_id, parsed)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn upsert_skill(&self, cmd_json: String) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let cmd: UpsertSkillCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
            let res = store.upsert_skill(cmd).map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn list_skill_catalog(
        &self,
        tenant_id: String,
        agent_id: String,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .list_skill_catalog(&tenant_id, &agent_id)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn get_skill_body(
        &self,
        tenant_id: String,
        agent_id: String,
        skill_name: String,
    ) -> AsyncTask<BlockingTask<Option<String>>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            match store
                .get_skill_body(&tenant_id, &agent_id, &skill_name)
                .map_err(to_napi_err)?
            {
                Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_napi_err)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn append_audit(&self, event_json: String) -> AsyncTask<BlockingTask<f64>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let ev: AuditEventInput = serde_json::from_str(&event_json).map_err(to_napi_err)?;
            let seq = store.append_audit(ev).map_err(to_napi_err)?;
            Ok(seq as f64)
        })
    }

    #[napi]
    pub fn list_audit(
        &self,
        tenant_id: String,
        agent_id: String,
        since_seq: f64,
        limit: u32,
    ) -> AsyncTask<BlockingTask<String>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let res = store
                .list_audit(&tenant_id, &agent_id, since_seq as i64, limit as usize)
                .map_err(to_napi_err)?;
            serde_json::to_string(&res).map_err(to_napi_err)
        })
    }

    #[napi]
    pub fn sync_memory_dir(
        &self,
        tenant_id: String,
        agent_id: String,
        dir_path: String,
        now_ms: f64,
    ) -> AsyncTask<BlockingTask<u32>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let n = sync_memory_dir_to_store(
                store.as_ref(),
                &tenant_id,
                &agent_id,
                Path::new(&dir_path),
                now_ms.max(0.0) as u64,
            )
            .map_err(to_napi_err)?;
            Ok(n as u32)
        })
    }

    #[napi]
    pub fn load_skills_dir(
        &self,
        tenant_id: String,
        scope_id: String,
        dir_path: String,
        now_ms: f64,
    ) -> AsyncTask<BlockingTask<u32>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || {
            let n = load_skills_from_dir(
                store.as_ref(),
                &tenant_id,
                &scope_id,
                Path::new(&dir_path),
                now_ms.max(0.0) as u64,
            )
            .map_err(to_napi_err)?;
            Ok(n as u32)
        })
    }
}

#[napi(object)]
pub struct BlobPutJs {
    pub blob_ref: String,
    pub sha256: String,
    pub byte_len: f64,
}

#[napi(object)]
pub struct BlobPageJs {
    pub content: Buffer,
    pub total_bytes: f64,
    pub has_more: bool,
}

#[napi]
pub struct NativeBlobStore {
    inner: Arc<LocalFsBlobStore>,
}

#[napi]
impl NativeBlobStore {
    #[napi(factory)]
    pub fn open(root_dir: String) -> Result<Self> {
        let inner = LocalFsBlobStore::new(root_dir).map_err(|e: RuntimeError| to_napi_err(e))?;
        Ok(Self {
            inner: Arc::new(inner),
        })
    }

    #[napi]
    pub fn put(&self, tenant_id: String, data: Buffer) -> AsyncTask<BlockingTask<BlobPutJs>> {
        let store = Arc::clone(&self.inner);
        let bytes = data.to_vec();
        spawn_blocking(move || {
            let res = store.put(&tenant_id, &bytes).map_err(to_napi_err)?;
            Ok(BlobPutJs {
                blob_ref: res.blob_ref,
                sha256: res.sha256,
                byte_len: res.byte_len as f64,
            })
        })
    }

    #[napi]
    pub fn read_range(
        &self,
        blob_ref: String,
        offset: f64,
        limit: f64,
    ) -> AsyncTask<BlobReadRangeTask> {
        AsyncTask::new(BlobReadRangeTask {
            store: Arc::clone(&self.inner),
            blob_ref,
            offset: offset.max(0.0) as u64,
            limit: limit.max(0.0) as u64,
        })
    }

    #[napi]
    pub fn delete(&self, blob_ref: String) -> AsyncTask<BlockingTask<bool>> {
        let store = Arc::clone(&self.inner);
        spawn_blocking(move || store.delete(&blob_ref).map_err(to_napi_err))
    }
}
