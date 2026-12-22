#[cfg(feature = "sqlite")]
use std::path::Path;

use ds_kernel::{KernelInput, KernelSnapshot, RunConfig, RunKernel, RunPhase, StepOutput};
use ds_runtime::blob::{BlobStore, LocalFsBlobStore};
use ds_runtime::host_plan::{
    PartialOutboxPolicy, PlanWakeupInput, ScopedStep, derive_wakeup_run_id, merge_outbox_policy,
    plan_wakeup, resolve_inbox_trigger_trust, scoped_step_digest,
};
#[cfg(feature = "sqlite")]
use ds_runtime::markdown::{load_skills_from_dir, sync_memory_dir_to_store};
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
use pyo3::exceptions::PyRuntimeError;
use pyo3::prelude::*;

fn to_py_err(err: impl std::fmt::Display) -> PyErr {
    PyRuntimeError::new_err(err.to_string())
}

fn phase_str(p: RunPhase) -> &'static str {
    match p {
        RunPhase::Running => "running",
        RunPhase::AwaitingHost => "awaiting_host",
        RunPhase::Suspended => "suspended",
        RunPhase::Terminal => "terminal",
    }
}

#[pyclass]
pub struct NativeRunKernel {
    inner: std::sync::Mutex<(RunKernel, Option<StepOutput>)>,
}

#[pymethods]
impl NativeRunKernel {
    #[staticmethod]
    fn start(config_json: &str, now_ms: u64) -> PyResult<Self> {
        let cfg: RunConfig = serde_json::from_str(config_json).map_err(to_py_err)?;
        let (kernel, out) = RunKernel::start(cfg, now_ms).map_err(to_py_err)?;
        Ok(Self {
            inner: std::sync::Mutex::new((kernel, Some(out))),
        })
    }

    #[staticmethod]
    fn restore(snapshot_json: &str) -> PyResult<Self> {
        let snap: KernelSnapshot = serde_json::from_str(snapshot_json).map_err(to_py_err)?;
        let kernel = RunKernel::restore(snap).map_err(to_py_err)?;
        Ok(Self {
            inner: std::sync::Mutex::new((kernel, None)),
        })
    }

    fn take_initial_step_json(&self) -> PyResult<Option<String>> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        match guard.1.take() {
            Some(step) => Ok(Some(serde_json::to_string(&step).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn step(&self, input_json: &str, now_ms: u64) -> PyResult<String> {
        let input: KernelInput = serde_json::from_str(input_json).map_err(to_py_err)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        let out = guard.0.step(input, now_ms).map_err(to_py_err)?;
        serde_json::to_string(&out).map_err(to_py_err)
    }

    fn conversation_messages_json(&self) -> PyResult<String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        serde_json::to_string(&guard.0.conversation_messages()).map_err(to_py_err)
    }

    fn snapshot_json(&self) -> PyResult<String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        serde_json::to_string(&guard.0.snapshot()).map_err(to_py_err)
    }

    /// Re-issues the effects a restored checkpoint is still waiting on (same call ids).
    fn outstanding_effects_json(&self) -> PyResult<String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        let out = guard.0.outstanding_effects().map_err(to_py_err)?;
        serde_json::to_string(&out).map_err(to_py_err)
    }

    fn phase(&self) -> PyResult<&'static str> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        Ok(phase_str(guard.0.phase()))
    }

    fn turn(&self) -> PyResult<u32> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        Ok(guard.0.turn())
    }

    fn tainted(&self) -> PyResult<bool> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        Ok(guard.0.tainted())
    }

    fn mark_tainted(&self) -> PyResult<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| PyRuntimeError::new_err("kernel mutex poisoned"))?;
        guard.0.mark_tainted();
        Ok(())
    }
}

#[pyfunction]
fn count_tokens(text: &str) -> u32 {
    ds_kernel::count_tokens(text)
}

#[pyfunction]
fn host_derive_wakeup_run_id(batch_json: &str) -> PyResult<String> {
    let batch = serde_json::from_str(batch_json).map_err(to_py_err)?;
    Ok(derive_wakeup_run_id(&batch))
}

#[pyfunction]
fn replay_goal(input_json: &str) -> PyResult<String> {
    ds_runtime::goals::replay_goal_json(input_json).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_delivery(input_json: &str) -> PyResult<String> {
    ds_runtime::delivery::plan_json(input_json).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_memory(input_json: &str) -> PyResult<String> {
    ds_runtime::memory::plan_json(input_json).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_subagent(input_json: &str) -> PyResult<String> {
    ds_runtime::subagent::plan_json(input_json).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_tools(input_json: &str) -> PyResult<String> {
    ds_kernel::tool_gate::plan_json(input_json).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_wakeup(input_json: &str) -> PyResult<String> {
    let input: PlanWakeupInput = serde_json::from_str(input_json).map_err(to_py_err)?;
    let plan = plan_wakeup(input).map_err(to_py_err)?;
    serde_json::to_string(&plan).map_err(to_py_err)
}

#[pyfunction]
fn host_plan_approval(input_json: &str) -> PyResult<String> {
    let input: ds_runtime::resolution::ApprovalCommand =
        serde_json::from_str(input_json).map_err(to_py_err)?;
    let decision = input.plan().map_err(to_py_err)?;
    serde_json::to_string(&decision).map_err(to_py_err)
}

#[pyfunction]
#[pyo3(signature = (partial_json=None))]
fn host_merge_outbox_policy(partial_json: Option<&str>) -> PyResult<String> {
    let partial: Option<PartialOutboxPolicy> = match partial_json {
        Some(raw) => Some(serde_json::from_str(raw).map_err(to_py_err)?),
        None => None,
    };
    let merged = merge_outbox_policy(partial);
    serde_json::to_string(&merged).map_err(to_py_err)
}

#[pyfunction]
fn host_compute_step_digest(input_json: &str) -> PyResult<String> {
    let input: ScopedStep = serde_json::from_str(input_json).map_err(to_py_err)?;
    Ok(scoped_step_digest(input))
}

#[pyfunction]
#[pyo3(signature = (source, explicit=None))]
fn host_resolve_inbox_trigger_trust(source: &str, explicit: Option<&str>) -> PyResult<String> {
    resolve_inbox_trigger_trust(source, explicit)
        .map(str::to_string)
        .map_err(to_py_err)
}

#[cfg(feature = "sqlite")]
#[pyclass]
pub struct NativeRuntimeStore {
    inner: SqliteAgentStore,
}

#[cfg(feature = "sqlite")]
#[pymethods]
impl NativeRuntimeStore {
    #[staticmethod]
    fn open(py: Python<'_>, db_path: &str) -> PyResult<Self> {
        let store = py
            .allow_threads(|| SqliteAgentStore::open(db_path))
            .map_err(to_py_err)?;
        Ok(Self { inner: store })
    }

    #[staticmethod]
    fn open_in_memory(py: Python<'_>) -> PyResult<Self> {
        let store = py
            .allow_threads(SqliteAgentStore::open_in_memory)
            .map_err(to_py_err)?;
        Ok(Self { inner: store })
    }

    fn rpc_once(&self, py: Python<'_>, input_json: &str) -> PyResult<String> {
        let input = serde_json::from_str(input_json).map_err(to_py_err)?;
        let reply = py
            .allow_threads(|| self.inner.rpc_once(input))
            .map_err(to_py_err)?;
        serde_json::to_string(&reply).map_err(to_py_err)
    }

    fn push_inbox(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: PushInboxCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.push_inbox(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn claim_next_wakeup(&self, py: Python<'_>, cmd_json: &str) -> PyResult<Option<String>> {
        let cmd: ClaimWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        match py
            .allow_threads(|| self.inner.claim_next_wakeup(cmd))
            .map_err(to_py_err)?
        {
            Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn claim_next_ready_wakeup(&self, py: Python<'_>, cmd_json: &str) -> PyResult<Option<String>> {
        let cmd: ClaimReadyWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        match py
            .allow_threads(|| self.inner.claim_next_ready_wakeup(cmd))
            .map_err(to_py_err)?
        {
            Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn renew_lease(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: RenewLeaseCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.renew_lease(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn ack_wakeup(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: AckWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.ack_wakeup(cmd))
            .map_err(to_py_err)
    }

    fn nack_wakeup(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: NackWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.nack_wakeup(cmd))
            .map_err(to_py_err)
    }

    fn upsert_timer(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: UpsertTimerCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.upsert_timer(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn cancel_timer(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
    ) -> PyResult<bool> {
        py.allow_threads(|| self.inner.cancel_timer(tenant_id, agent_id, name, now_ms))
            .map_err(to_py_err)
    }

    fn cancel_followup(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        name: &str,
        now_ms: u64,
    ) -> PyResult<bool> {
        py.allow_threads(|| {
            self.inner
                .cancel_followup(tenant_id, agent_id, name, now_ms)
        })
        .map_err(to_py_err)
    }

    fn list_timers(&self, py: Python<'_>, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.list_timers(tenant_id, agent_id))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    #[pyo3(signature = (now_ms, tenant_id=None))]
    fn poll_due_timers(
        &self,
        py: Python<'_>,
        now_ms: u64,
        tenant_id: Option<&str>,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| match tenant_id {
                Some(tid) => self.inner.poll_due_timers_for_tenant(tid, now_ms),
                None => self.inner.poll_due_timers(now_ms),
            })
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn create_run_group(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: CreateRunGroupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.create_run_group(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_run_group(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        group_id: &str,
    ) -> PyResult<Option<String>> {
        match py
            .allow_threads(|| self.inner.get_run_group(tenant_id, group_id))
            .map_err(to_py_err)?
        {
            Some(g) => Ok(Some(serde_json::to_string(&g).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn acquire_group_slot(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: AcquireGroupSlotCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.acquire_group_slot(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn list_child_runs(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.list_child_runs(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn child_run_authority(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.child_run_authority(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn cancel_run_group(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        group_id: &str,
        reason: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        py.allow_threads(|| {
            self.inner
                .cancel_run_group(tenant_id, group_id, reason, now_ms)
        })
        .map_err(to_py_err)
    }

    fn create_run(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: CreateRunCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.create_run(cmd))
            .map_err(to_py_err)
    }

    fn commit_suspension(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: CommitSuspensionCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.commit_suspension(cmd))
            .map_err(to_py_err)
    }

    fn save_run_checkpoint(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: SaveRunCheckpointCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.save_run_checkpoint(cmd))
            .map_err(to_py_err)
    }

    fn load_run_checkpoint(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        run_id: &str,
    ) -> PyResult<Option<String>> {
        match py
            .allow_threads(|| self.inner.load_run_checkpoint(tenant_id, run_id))
            .map_err(to_py_err)?
        {
            Some(cp) => Ok(Some(serde_json::to_string(&cp).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn append_decision(&self, py: Python<'_>, event_json: &str) -> PyResult<()> {
        let event = serde_json::from_str(event_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.append_decision(event))
            .map_err(to_py_err)
    }

    #[pyo3(signature = (tenant_id, agent_id, limit, after_run_id=None))]
    fn list_archives(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        limit: u32,
        after_run_id: Option<&str>,
    ) -> PyResult<Vec<String>> {
        py.allow_threads(|| {
            self.inner
                .list_archives(tenant_id, agent_id, after_run_id, limit)
        })
        .map_err(to_py_err)
    }

    fn load_decision_trace(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> PyResult<Option<String>> {
        py.allow_threads(|| self.inner.load_decision_trace(tenant_id, agent_id, run_id))
            .map_err(to_py_err)?
            .map(|trace| serde_json::to_string(&trace).map_err(to_py_err))
            .transpose()
    }

    fn load_suspension(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        suspension_id: &str,
    ) -> PyResult<Option<String>> {
        match py
            .allow_threads(|| self.inner.load_suspension(tenant_id, suspension_id))
            .map_err(to_py_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    #[pyo3(signature = (now_ms, tenant_id=None))]
    fn poll_expired_suspensions(
        &self,
        py: Python<'_>,
        now_ms: u64,
        tenant_id: Option<&str>,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| match tenant_id {
                Some(tid) => self.inner.poll_expired_suspensions_for_tenant(tid, now_ms),
                None => self.inner.poll_expired_suspensions(now_ms),
            })
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn complete_run(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: CompleteRunCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.complete_run(cmd))
            .map_err(to_py_err)
    }

    fn begin_tool_effect(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let input: ds_runtime::reconciliation::EffectBegin =
            serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| {
                self.inner
                    .begin_tool_effect_with_legacy(input.cmd, input.legacy_args_sha256)
            })
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn begin_business_effect(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let input: ds_runtime::business::Begin =
            serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| {
                self.inner
                    .begin_business_effect(input.cmd, input.business_key_hash)
            })
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn finish_tool_effect(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: FinishToolEffectCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.finish_tool_effect(cmd))
            .map_err(to_py_err)
    }

    fn list_tool_effects(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: ListToolEffectsCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.list_tool_effects(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn enqueue_outbox(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: EnqueueOutboxCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.enqueue_outbox(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn claim_due_outbox(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: ClaimOutboxCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.claim_due_outbox(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn mark_outbox_delivered(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: ds_runtime::delivery::Receipt<MarkOutboxDeliveredCmd> =
            serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.mark_outbox_delivered_fenced(cmd))
            .map_err(to_py_err)
    }

    fn mark_outbox_failed(&self, py: Python<'_>, cmd_json: &str) -> PyResult<()> {
        let cmd: ds_runtime::delivery::Receipt<MarkOutboxFailedCmd> =
            serde_json::from_str(cmd_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.mark_outbox_failed_fenced(cmd))
            .map_err(to_py_err)
    }

    fn list_outbox(&self, py: Python<'_>, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.list_outbox(tenant_id, agent_id))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn upsert_memory(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let write = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.upsert_memory_fenced(write))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_memory(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        record_id: &str,
    ) -> PyResult<Option<String>> {
        match py
            .allow_threads(|| self.inner.get_memory(tenant_id, agent_id, record_id))
            .map_err(to_py_err)?
        {
            Some(d) => Ok(Some(serde_json::to_string(&d).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn list_memory_index(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.list_memory_index(tenant_id, agent_id))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn search_memory(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        query: &str,
        top_k: usize,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.search_memory(tenant_id, agent_id, query, top_k))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    #[pyo3(signature = (tenant_id, agent_id, slot=None))]
    fn list_memory_documents(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        slot: Option<&str>,
    ) -> PyResult<String> {
        let parsed = match slot {
            Some(s) => Some(MemorySlot::from_str(s).map_err(to_py_err)?),
            None => None,
        };
        let res = py
            .allow_threads(|| {
                self.inner
                    .list_memory_documents(tenant_id, agent_id, parsed)
            })
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn upsert_skill(&self, py: Python<'_>, cmd_json: &str) -> PyResult<String> {
        let cmd: UpsertSkillCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = py
            .allow_threads(|| self.inner.upsert_skill(cmd))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn list_skill_catalog(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.list_skill_catalog(tenant_id, agent_id))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_skill_body(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        skill_name: &str,
    ) -> PyResult<Option<String>> {
        match py
            .allow_threads(|| self.inner.get_skill_body(tenant_id, agent_id, skill_name))
            .map_err(to_py_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn append_audit(&self, py: Python<'_>, event_json: &str) -> PyResult<i64> {
        let ev: AuditEventInput = serde_json::from_str(event_json).map_err(to_py_err)?;
        py.allow_threads(|| self.inner.append_audit(ev))
            .map_err(to_py_err)
    }

    fn list_audit(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        since_seq: i64,
        limit: usize,
    ) -> PyResult<String> {
        let res = py
            .allow_threads(|| self.inner.list_audit(tenant_id, agent_id, since_seq, limit))
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn sync_memory_dir(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        agent_id: &str,
        dir_path: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        py.allow_threads(|| {
            sync_memory_dir_to_store(
                &self.inner,
                tenant_id,
                agent_id,
                Path::new(dir_path),
                now_ms,
            )
        })
        .map_err(to_py_err)
    }

    fn load_skills_dir(
        &self,
        py: Python<'_>,
        tenant_id: &str,
        scope_id: &str,
        dir_path: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        py.allow_threads(|| {
            load_skills_from_dir(
                &self.inner,
                tenant_id,
                scope_id,
                Path::new(dir_path),
                now_ms,
            )
        })
        .map_err(to_py_err)
    }
}

#[pyclass]
pub struct NativeBlobStore {
    inner: LocalFsBlobStore,
}

#[pymethods]
impl NativeBlobStore {
    #[staticmethod]
    fn open(py: Python<'_>, root_dir: &str) -> PyResult<Self> {
        let inner = py
            .allow_threads(|| LocalFsBlobStore::new(root_dir))
            .map_err(to_py_err)?;
        Ok(Self { inner })
    }

    fn put(&self, py: Python<'_>, tenant_id: &str, data: &[u8]) -> PyResult<(String, String, u64)> {
        let res = py
            .allow_threads(|| self.inner.put(tenant_id, data))
            .map_err(to_py_err)?;
        Ok((res.blob_ref, res.sha256, res.byte_len))
    }

    fn read_range(
        &self,
        py: Python<'_>,
        blob_ref: &str,
        offset: u64,
        limit: u64,
    ) -> PyResult<(Vec<u8>, u64, bool)> {
        let page = py
            .allow_threads(|| self.inner.read_range(blob_ref, offset, limit))
            .map_err(to_py_err)?;
        Ok((page.content, page.total_bytes, page.has_more))
    }

    fn delete(&self, py: Python<'_>, blob_ref: &str) -> PyResult<bool> {
        py.allow_threads(|| self.inner.delete(blob_ref))
            .map_err(to_py_err)
    }
}

#[pymodule]
fn _native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<NativeRunKernel>()?;
    #[cfg(feature = "sqlite")]
    m.add_class::<NativeRuntimeStore>()?;
    m.add_class::<NativeBlobStore>()?;
    m.add_function(wrap_pyfunction!(host_derive_wakeup_run_id, m)?)?;
    m.add_function(wrap_pyfunction!(replay_goal, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_subagent, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_delivery, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_memory, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_tools, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_wakeup, m)?)?;
    m.add_function(wrap_pyfunction!(host_plan_approval, m)?)?;
    m.add_function(wrap_pyfunction!(host_merge_outbox_policy, m)?)?;
    m.add_function(wrap_pyfunction!(host_compute_step_digest, m)?)?;
    m.add_function(wrap_pyfunction!(host_resolve_inbox_trigger_trust, m)?)?;
    m.add_function(wrap_pyfunction!(count_tokens, m)?)?;
    Ok(())
}
