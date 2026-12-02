use std::path::Path;

use ds_kernel::{KernelInput, KernelSnapshot, RunConfig, RunKernel, RunPhase, StepOutput};
use ds_runtime::blob::{BlobStore, LocalFsBlobStore};
use ds_runtime::markdown::{load_skills_from_dir, sync_memory_dir_to_store};
use ds_runtime::store::AgentStore;
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, ClaimWakeupCmd, CommitSuspensionCmd,
    CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd, EnqueueOutboxCmd, MarkOutboxDeliveredCmd,
    MarkOutboxFailedCmd, MemorySlot, NackWakeupCmd, PushInboxCmd, RenewLeaseCmd, SqliteAgentStore,
    UpsertMemoryCmd, UpsertSkillCmd, UpsertTimerCmd,
};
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

#[pyclass(unsendable)]
pub struct NativeRunKernel {
    inner: RunKernel,
    initial_step: Option<StepOutput>,
}

#[pymethods]
impl NativeRunKernel {
    #[staticmethod]
    fn start(config_json: &str, now_ms: u64) -> PyResult<Self> {
        let cfg: RunConfig = serde_json::from_str(config_json).map_err(to_py_err)?;
        let (kernel, out) = RunKernel::start(cfg, now_ms).map_err(to_py_err)?;
        Ok(Self {
            inner: kernel,
            initial_step: Some(out),
        })
    }

    #[staticmethod]
    fn restore(snapshot_json: &str) -> PyResult<Self> {
        let snap: KernelSnapshot = serde_json::from_str(snapshot_json).map_err(to_py_err)?;
        let kernel = RunKernel::restore(snap).map_err(to_py_err)?;
        Ok(Self {
            inner: kernel,
            initial_step: None,
        })
    }

    fn take_initial_step_json(&mut self) -> PyResult<Option<String>> {
        match self.initial_step.take() {
            Some(step) => Ok(Some(serde_json::to_string(&step).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn step(&mut self, input_json: &str, now_ms: u64) -> PyResult<String> {
        let input: KernelInput = serde_json::from_str(input_json).map_err(to_py_err)?;
        let out = self.inner.step(input, now_ms).map_err(to_py_err)?;
        serde_json::to_string(&out).map_err(to_py_err)
    }

    fn snapshot_json(&self) -> PyResult<String> {
        serde_json::to_string(&self.inner.snapshot()).map_err(to_py_err)
    }

    fn phase(&self) -> &'static str {
        phase_str(self.inner.phase())
    }

    fn turn(&self) -> u32 {
        self.inner.turn()
    }
}

#[pyclass]
pub struct NativeRuntimeStore {
    inner: SqliteAgentStore,
}

#[pymethods]
impl NativeRuntimeStore {
    #[staticmethod]
    fn open(db_path: &str) -> PyResult<Self> {
        let store = SqliteAgentStore::open(db_path).map_err(to_py_err)?;
        Ok(Self { inner: store })
    }

    #[staticmethod]
    fn open_in_memory() -> PyResult<Self> {
        let store = SqliteAgentStore::open_in_memory().map_err(to_py_err)?;
        Ok(Self { inner: store })
    }

    fn push_inbox(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: PushInboxCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.push_inbox(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn claim_next_wakeup(&self, cmd_json: &str) -> PyResult<Option<String>> {
        let cmd: ClaimWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        match self.inner.claim_next_wakeup(cmd).map_err(to_py_err)? {
            Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn renew_lease(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: RenewLeaseCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.renew_lease(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn ack_wakeup(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: AckWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.ack_wakeup(cmd).map_err(to_py_err)
    }

    fn nack_wakeup(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: NackWakeupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.nack_wakeup(cmd).map_err(to_py_err)
    }

    fn upsert_timer(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: UpsertTimerCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.upsert_timer(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn cancel_timer(&self, tenant_id: &str, agent_id: &str, name: &str, now_ms: u64) -> PyResult<bool> {
        self.inner
            .cancel_timer(tenant_id, agent_id, name, now_ms)
            .map_err(to_py_err)
    }

    fn list_timers(&self, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = self
            .inner
            .list_timers(tenant_id, agent_id)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn poll_due_timers(&self, now_ms: u64) -> PyResult<String> {
        let res = self.inner.poll_due_timers(now_ms).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn create_run_group(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: CreateRunGroupCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.create_run_group(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_run_group(&self, tenant_id: &str, group_id: &str) -> PyResult<Option<String>> {
        match self
            .inner
            .get_run_group(tenant_id, group_id)
            .map_err(to_py_err)?
        {
            Some(g) => Ok(Some(serde_json::to_string(&g).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn acquire_group_slot(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: AcquireGroupSlotCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.acquire_group_slot(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn cancel_run_group(
        &self,
        tenant_id: &str,
        group_id: &str,
        reason: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        self.inner
            .cancel_run_group(tenant_id, group_id, reason, now_ms)
            .map_err(to_py_err)
    }

    fn create_run(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: CreateRunCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.create_run(cmd).map_err(to_py_err)
    }

    fn commit_suspension(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: CommitSuspensionCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.commit_suspension(cmd).map_err(to_py_err)
    }

    fn load_suspension(&self, tenant_id: &str, suspension_id: &str) -> PyResult<Option<String>> {
        match self
            .inner
            .load_suspension(tenant_id, suspension_id)
            .map_err(to_py_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn poll_expired_suspensions(&self, now_ms: u64) -> PyResult<String> {
        let res = self
            .inner
            .poll_expired_suspensions(now_ms)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn complete_run(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: CompleteRunCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.complete_run(cmd).map_err(to_py_err)
    }

    fn enqueue_outbox(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: EnqueueOutboxCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.enqueue_outbox(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn poll_due_outbox(&self, now_ms: u64, limit: usize) -> PyResult<String> {
        let res = self
            .inner
            .poll_due_outbox(now_ms, limit)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn mark_outbox_delivered(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: MarkOutboxDeliveredCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.mark_outbox_delivered(cmd).map_err(to_py_err)
    }

    fn mark_outbox_failed(&self, cmd_json: &str) -> PyResult<()> {
        let cmd: MarkOutboxFailedCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        self.inner.mark_outbox_failed(cmd).map_err(to_py_err)
    }

    fn list_outbox(&self, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = self
            .inner
            .list_outbox(tenant_id, agent_id)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn upsert_memory(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: UpsertMemoryCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.upsert_memory(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        record_id: &str,
    ) -> PyResult<Option<String>> {
        match self
            .inner
            .get_memory(tenant_id, agent_id, record_id)
            .map_err(to_py_err)?
        {
            Some(d) => Ok(Some(serde_json::to_string(&d).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn list_memory_index(&self, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = self
            .inner
            .list_memory_index(tenant_id, agent_id)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn search_memory(
        &self,
        tenant_id: &str,
        agent_id: &str,
        query: &str,
        top_k: usize,
    ) -> PyResult<String> {
        let res = self
            .inner
            .search_memory(tenant_id, agent_id, query, top_k)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    #[pyo3(signature = (tenant_id, agent_id, slot=None))]
    fn list_memory_documents(
        &self,
        tenant_id: &str,
        agent_id: &str,
        slot: Option<&str>,
    ) -> PyResult<String> {
        let parsed = match slot {
            Some(s) => Some(MemorySlot::from_str(s).map_err(to_py_err)?),
            None => None,
        };
        let res = self
            .inner
            .list_memory_documents(tenant_id, agent_id, parsed)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn upsert_skill(&self, cmd_json: &str) -> PyResult<String> {
        let cmd: UpsertSkillCmd = serde_json::from_str(cmd_json).map_err(to_py_err)?;
        let res = self.inner.upsert_skill(cmd).map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn list_skill_catalog(&self, tenant_id: &str, agent_id: &str) -> PyResult<String> {
        let res = self
            .inner
            .list_skill_catalog(tenant_id, agent_id)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn get_skill_body(
        &self,
        tenant_id: &str,
        agent_id: &str,
        skill_name: &str,
    ) -> PyResult<Option<String>> {
        match self
            .inner
            .get_skill_body(tenant_id, agent_id, skill_name)
            .map_err(to_py_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_py_err)?)),
            None => Ok(None),
        }
    }

    fn append_audit(&self, event_json: &str) -> PyResult<i64> {
        let ev: AuditEventInput = serde_json::from_str(event_json).map_err(to_py_err)?;
        self.inner.append_audit(ev).map_err(to_py_err)
    }

    fn list_audit(
        &self,
        tenant_id: &str,
        agent_id: &str,
        since_seq: i64,
        limit: usize,
    ) -> PyResult<String> {
        let res = self
            .inner
            .list_audit(tenant_id, agent_id, since_seq, limit)
            .map_err(to_py_err)?;
        serde_json::to_string(&res).map_err(to_py_err)
    }

    fn sync_memory_dir(
        &self,
        tenant_id: &str,
        agent_id: &str,
        dir_path: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        sync_memory_dir_to_store(&self.inner, tenant_id, agent_id, Path::new(dir_path), now_ms)
            .map_err(to_py_err)
    }

    fn load_skills_dir(
        &self,
        tenant_id: &str,
        scope_id: &str,
        dir_path: &str,
        now_ms: u64,
    ) -> PyResult<usize> {
        load_skills_from_dir(&self.inner, tenant_id, scope_id, Path::new(dir_path), now_ms)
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
    fn open(root_dir: &str) -> PyResult<Self> {
        let inner = LocalFsBlobStore::new(root_dir).map_err(to_py_err)?;
        Ok(Self { inner })
    }

    fn put(&self, tenant_id: &str, data: &[u8]) -> PyResult<(String, String, u64)> {
        let res = self.inner.put(tenant_id, data).map_err(to_py_err)?;
        Ok((res.blob_ref, res.sha256, res.byte_len))
    }

    fn read_range(
        &self,
        blob_ref: &str,
        offset: u64,
        limit: u64,
    ) -> PyResult<(Vec<u8>, u64, bool)> {
        let page = self
            .inner
            .read_range(blob_ref, offset, limit)
            .map_err(to_py_err)?;
        Ok((page.content, page.total_bytes, page.has_more))
    }

    fn delete(&self, blob_ref: &str) -> PyResult<bool> {
        self.inner.delete(blob_ref).map_err(to_py_err)
    }
}

#[pymodule]
fn _native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<NativeRunKernel>()?;
    m.add_class::<NativeRuntimeStore>()?;
    m.add_class::<NativeBlobStore>()?;
    Ok(())
}
