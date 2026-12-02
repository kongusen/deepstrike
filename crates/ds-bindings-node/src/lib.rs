use std::path::Path;

use ds_kernel::{KernelInput, KernelSnapshot, RunConfig, RunKernel, RunPhase, StepOutput};
use ds_runtime::blob::{BlobStore, LocalFsBlobStore};
use ds_runtime::markdown::{load_skills_from_dir, sync_memory_dir_to_store};
use ds_runtime::store::AgentStore;
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, AuditEventInput, ClaimWakeupCmd, CommitSuspensionCmd,
    CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd, EnqueueOutboxCmd, MarkOutboxDeliveredCmd,
    MarkOutboxFailedCmd, MemorySlot, NackWakeupCmd, PushInboxCmd, RenewLeaseCmd, RuntimeError,
    SqliteAgentStore, UpsertMemoryCmd, UpsertSkillCmd, UpsertTimerCmd,
};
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
pub struct NativeRuntimeStore {
    inner: SqliteAgentStore,
}

#[napi]
impl NativeRuntimeStore {
    #[napi(factory)]
    pub fn open(db_path: String) -> Result<Self> {
        let store = SqliteAgentStore::open(db_path).map_err(to_napi_err)?;
        Ok(Self { inner: store })
    }

    #[napi(factory)]
    pub fn open_in_memory() -> Result<Self> {
        let store = SqliteAgentStore::open_in_memory().map_err(to_napi_err)?;
        Ok(Self { inner: store })
    }

    #[napi]
    pub fn push_inbox(&self, cmd_json: String) -> Result<String> {
        let cmd: PushInboxCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.push_inbox(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn claim_next_wakeup(&self, cmd_json: String) -> Result<Option<String>> {
        let cmd: ClaimWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        match self.inner.claim_next_wakeup(cmd).map_err(to_napi_err)? {
            Some(b) => Ok(Some(serde_json::to_string(&b).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn renew_lease(&self, cmd_json: String) -> Result<String> {
        let cmd: RenewLeaseCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.renew_lease(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn ack_wakeup(&self, cmd_json: String) -> Result<()> {
        let cmd: AckWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.ack_wakeup(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn nack_wakeup(&self, cmd_json: String) -> Result<()> {
        let cmd: NackWakeupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.nack_wakeup(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn upsert_timer(&self, cmd_json: String) -> Result<String> {
        let cmd: UpsertTimerCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.upsert_timer(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn cancel_timer(
        &self,
        tenant_id: String,
        agent_id: String,
        name: String,
        now_ms: f64,
    ) -> Result<bool> {
        self.inner
            .cancel_timer(&tenant_id, &agent_id, &name, now_ms.max(0.0) as u64)
            .map_err(to_napi_err)
    }

    #[napi]
    pub fn list_timers(&self, tenant_id: String, agent_id: String) -> Result<String> {
        let res = self
            .inner
            .list_timers(&tenant_id, &agent_id)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn poll_due_timers(&self, now_ms: f64) -> Result<String> {
        let res = self
            .inner
            .poll_due_timers(now_ms.max(0.0) as u64)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn create_run_group(&self, cmd_json: String) -> Result<String> {
        let cmd: CreateRunGroupCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.create_run_group(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn get_run_group(&self, tenant_id: String, group_id: String) -> Result<Option<String>> {
        match self
            .inner
            .get_run_group(&tenant_id, &group_id)
            .map_err(to_napi_err)?
        {
            Some(g) => Ok(Some(serde_json::to_string(&g).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn acquire_group_slot(&self, cmd_json: String) -> Result<String> {
        let cmd: AcquireGroupSlotCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.acquire_group_slot(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn cancel_run_group(
        &self,
        tenant_id: String,
        group_id: String,
        reason: String,
        now_ms: f64,
    ) -> Result<u32> {
        let n = self
            .inner
            .cancel_run_group(&tenant_id, &group_id, &reason, now_ms.max(0.0) as u64)
            .map_err(to_napi_err)?;
        Ok(n as u32)
    }

    #[napi]
    pub fn create_run(&self, cmd_json: String) -> Result<()> {
        let cmd: CreateRunCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.create_run(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn commit_suspension(&self, cmd_json: String) -> Result<()> {
        let cmd: CommitSuspensionCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.commit_suspension(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn load_suspension(&self, tenant_id: String, suspension_id: String) -> Result<Option<String>> {
        match self
            .inner
            .load_suspension(&tenant_id, &suspension_id)
            .map_err(to_napi_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn poll_expired_suspensions(&self, now_ms: f64) -> Result<String> {
        let res = self
            .inner
            .poll_expired_suspensions(now_ms.max(0.0) as u64)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn complete_run(&self, cmd_json: String) -> Result<()> {
        let cmd: CompleteRunCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.complete_run(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn enqueue_outbox(&self, cmd_json: String) -> Result<String> {
        let cmd: EnqueueOutboxCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.enqueue_outbox(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn poll_due_outbox(&self, now_ms: f64, limit: u32) -> Result<String> {
        let res = self
            .inner
            .poll_due_outbox(now_ms.max(0.0) as u64, limit as usize)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn mark_outbox_delivered(&self, cmd_json: String) -> Result<()> {
        let cmd: MarkOutboxDeliveredCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.mark_outbox_delivered(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn mark_outbox_failed(&self, cmd_json: String) -> Result<()> {
        let cmd: MarkOutboxFailedCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        self.inner.mark_outbox_failed(cmd).map_err(to_napi_err)
    }

    #[napi]
    pub fn list_outbox(&self, tenant_id: String, agent_id: String) -> Result<String> {
        let res = self
            .inner
            .list_outbox(&tenant_id, &agent_id)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn upsert_memory(&self, cmd_json: String) -> Result<String> {
        let cmd: UpsertMemoryCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.upsert_memory(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn get_memory(
        &self,
        tenant_id: String,
        agent_id: String,
        record_id: String,
    ) -> Result<Option<String>> {
        match self
            .inner
            .get_memory(&tenant_id, &agent_id, &record_id)
            .map_err(to_napi_err)?
        {
            Some(d) => Ok(Some(serde_json::to_string(&d).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn list_memory_index(&self, tenant_id: String, agent_id: String) -> Result<String> {
        let res = self
            .inner
            .list_memory_index(&tenant_id, &agent_id)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn search_memory(
        &self,
        tenant_id: String,
        agent_id: String,
        query: String,
        top_k: u32,
    ) -> Result<String> {
        let res = self
            .inner
            .search_memory(&tenant_id, &agent_id, &query, top_k as usize)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn list_memory_documents(
        &self,
        tenant_id: String,
        agent_id: String,
        slot: Option<String>,
    ) -> Result<String> {
        let parsed = match slot {
            Some(s) => Some(MemorySlot::from_str(&s).map_err(to_napi_err)?),
            None => None,
        };
        let res = self
            .inner
            .list_memory_documents(&tenant_id, &agent_id, parsed)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn upsert_skill(&self, cmd_json: String) -> Result<String> {
        let cmd: UpsertSkillCmd = serde_json::from_str(&cmd_json).map_err(to_napi_err)?;
        let res = self.inner.upsert_skill(cmd).map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn list_skill_catalog(&self, tenant_id: String, agent_id: String) -> Result<String> {
        let res = self
            .inner
            .list_skill_catalog(&tenant_id, &agent_id)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn get_skill_body(
        &self,
        tenant_id: String,
        agent_id: String,
        skill_name: String,
    ) -> Result<Option<String>> {
        match self
            .inner
            .get_skill_body(&tenant_id, &agent_id, &skill_name)
            .map_err(to_napi_err)?
        {
            Some(s) => Ok(Some(serde_json::to_string(&s).map_err(to_napi_err)?)),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn append_audit(&self, event_json: String) -> Result<f64> {
        let ev: AuditEventInput = serde_json::from_str(&event_json).map_err(to_napi_err)?;
        let seq = self.inner.append_audit(ev).map_err(to_napi_err)?;
        Ok(seq as f64)
    }

    #[napi]
    pub fn list_audit(
        &self,
        tenant_id: String,
        agent_id: String,
        since_seq: f64,
        limit: u32,
    ) -> Result<String> {
        let res = self
            .inner
            .list_audit(&tenant_id, &agent_id, since_seq as i64, limit as usize)
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(to_napi_err)
    }

    #[napi]
    pub fn sync_memory_dir(
        &self,
        tenant_id: String,
        agent_id: String,
        dir_path: String,
        now_ms: f64,
    ) -> Result<u32> {
        let n = sync_memory_dir_to_store(
            &self.inner,
            &tenant_id,
            &agent_id,
            Path::new(&dir_path),
            now_ms.max(0.0) as u64,
        )
        .map_err(to_napi_err)?;
        Ok(n as u32)
    }

    #[napi]
    pub fn load_skills_dir(
        &self,
        tenant_id: String,
        scope_id: String,
        dir_path: String,
        now_ms: f64,
    ) -> Result<u32> {
        let n = load_skills_from_dir(
            &self.inner,
            &tenant_id,
            &scope_id,
            Path::new(&dir_path),
            now_ms.max(0.0) as u64,
        )
        .map_err(to_napi_err)?;
        Ok(n as u32)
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
    inner: LocalFsBlobStore,
}

#[napi]
impl NativeBlobStore {
    #[napi(factory)]
    pub fn open(root_dir: String) -> Result<Self> {
        let inner = LocalFsBlobStore::new(root_dir).map_err(|e: RuntimeError| to_napi_err(e))?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn put(&self, tenant_id: String, data: Buffer) -> Result<BlobPutJs> {
        let res = self.inner.put(&tenant_id, &data).map_err(to_napi_err)?;
        Ok(BlobPutJs {
            blob_ref: res.blob_ref,
            sha256: res.sha256,
            byte_len: res.byte_len as f64,
        })
    }

    #[napi]
    pub fn read_range(&self, blob_ref: String, offset: f64, limit: f64) -> Result<BlobPageJs> {
        let page = self
            .inner
            .read_range(&blob_ref, offset.max(0.0) as u64, limit.max(0.0) as u64)
            .map_err(to_napi_err)?;
        Ok(BlobPageJs {
            content: Buffer::from(page.content),
            total_bytes: page.total_bytes as f64,
            has_more: page.has_more,
        })
    }

    #[napi]
    pub fn delete(&self, blob_ref: String) -> Result<bool> {
        self.inner.delete(&blob_ref).map_err(to_napi_err)
    }
}
