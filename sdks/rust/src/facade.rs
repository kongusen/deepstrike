use std::collections::BTreeMap;
#[cfg(feature = "sqlite")]
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ds_kernel::{
    ApprovalDecision, GovernancePolicy, KernelInput, KernelSnapshot, RunConfig, SuspensionId,
    SuspensionKind, SuspensionResolution,
};
use ds_runtime::host_plan::{PartialOutboxPolicy, merge_outbox_policy};
#[cfg(feature = "sqlite")]
use ds_runtime::LocalFsBlobStore;
use ds_runtime::{
    AgentStore, BlobStore, ClaimReadyWakeupCmd, MissedPolicy, NackWakeupCmd, OutboxPolicy,
    PushInboxCmd, PushInboxResult, TimerKind, UpsertTimerCmd,
};
#[cfg(feature = "sqlite")]
use ds_store_sqlite::SqliteAgentStore;
use serde_json::json;
use uuid::Uuid;

use crate::driver::{
    CancelToken, DriveMode, DriveRunContext, NowFn, RunOutcome, default_now_fn, drive_run,
};
use crate::error::SdkError;
use crate::events::EventCallback;
use crate::provider::LlmProvider;
use crate::security::RiskClassifier;
use crate::tool::{ToolDef, ToolRegistry};
use crate::worker::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, DeliverFn, ShouldWakeFn, TickReport,
};

#[derive(Clone, Debug)]
pub struct AgentScheduleSpec {
    pub name: String,
    pub cron: String,
    pub timezone: String,
    pub goal: String,
}

/// Pure, stateless Agent specification holding NO store, blob_store, or filesystem paths.
#[derive(Clone)]
pub struct AgentSpec {
    pub id: String,
    pub provider: Arc<dyn LlmProvider>,
    pub system_prompt: String,
    pub directives: Vec<String>,
    pub tools: Vec<ToolDef>,
    pub governance: GovernancePolicy,
    pub risk_classifier: Option<Arc<dyn RiskClassifier>>,
    pub risk_classifier_timeout: Duration,
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
    pub on_event: Option<EventCallback>,
    pub schedules: Vec<AgentScheduleSpec>,
    pub outbox_policy: OutboxPolicy,
    pub should_wake: Option<ShouldWakeFn>,
    pub deliver: Option<DeliverFn>,
    pub inline_limit_bytes: usize,
}

impl AgentSpec {
    pub fn new(id: impl Into<String>, provider: Arc<dyn LlmProvider>) -> Self {
        Self {
            id: id.into(),
            provider,
            system_prompt: "You are a helpful assistant.".into(),
            directives: Vec::new(),
            tools: Vec::new(),
            governance: GovernancePolicy::default(),
            risk_classifier: None,
            risk_classifier_timeout: Duration::from_secs(5),
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
            on_event: None,
            schedules: Vec::new(),
            outbox_policy: OutboxPolicy::default(),
            should_wake: None,
            deliver: None,
            inline_limit_bytes: 8192,
        }
    }

    pub fn with_system_prompt(mut self, prompt: impl Into<String>) -> Self {
        self.system_prompt = prompt.into();
        self
    }

    pub fn with_directives(mut self, directives: impl IntoIterator<Item = String>) -> Self {
        self.directives = directives.into_iter().collect();
        self
    }

    pub fn with_tools(mut self, tools: impl IntoIterator<Item = ToolDef>) -> Self {
        self.tools = tools.into_iter().collect();
        self
    }

    pub fn with_governance(mut self, gov: GovernancePolicy) -> Self {
        self.governance = gov;
        self
    }

    pub fn with_risk_classifier(
        mut self,
        clf: Arc<dyn RiskClassifier>,
        timeout: Duration,
    ) -> Self {
        self.risk_classifier = Some(clf);
        self.risk_classifier_timeout = timeout;
        self
    }

    pub fn with_default_tool_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.default_tool_timeout_ms = Some(timeout_ms);
        self
    }

    pub fn with_max_run_wall_ms(mut self, wall_ms: u64) -> Self {
        self.max_run_wall_ms = Some(wall_ms);
        self
    }

    pub fn with_on_event(mut self, cb: EventCallback) -> Self {
        self.on_event = Some(cb);
        self
    }

    pub fn with_schedules(mut self, schedules: impl IntoIterator<Item = AgentScheduleSpec>) -> Self {
        self.schedules = schedules.into_iter().collect();
        self
    }

    pub fn with_outbox_policy(mut self, policy: OutboxPolicy) -> Self {
        self.outbox_policy = policy;
        self
    }

    pub fn with_partial_outbox_policy(mut self, partial: PartialOutboxPolicy) -> Self {
        self.outbox_policy = merge_outbox_policy(Some(partial));
        self
    }

    pub fn with_should_wake(mut self, f: ShouldWakeFn) -> Self {
        self.should_wake = Some(f);
        self
    }

    pub fn with_deliver(mut self, f: DeliverFn) -> Self {
        self.deliver = Some(f);
        self
    }

    pub fn with_inline_limit_bytes(mut self, limit: usize) -> Self {
        self.inline_limit_bytes = limit;
        self
    }

    /// Execute a stateless bounded single-run turn (no store or blob_store attached).
    pub async fn run(&self, goal: impl Into<String>) -> Result<RunOutcome, SdkError> {
        run_agent(self, goal, RunAgentOptions::default()).await
    }
}

pub struct RunAgentOptions {
    pub tenant_id: String,
    pub run_id: Option<String>,
    pub store: Option<Arc<dyn AgentStore>>,
    pub blob_store: Option<Arc<dyn BlobStore>>,
    pub now_fn: NowFn,
    pub cancel_token: Option<CancelToken>,
    pub default_tool_timeout_ms: Option<u64>,
    pub max_run_wall_ms: Option<u64>,
    pub on_event: Option<EventCallback>,
}

impl Default for RunAgentOptions {
    fn default() -> Self {
        Self {
            tenant_id: "default".into(),
            run_id: None,
            store: None,
            blob_store: None,
            now_fn: default_now_fn(),
            cancel_token: None,
            default_tool_timeout_ms: None,
            max_run_wall_ms: None,
            on_event: None,
        }
    }
}

/// Execute a bounded Run of an AgentSpec with explicit host-supplied storage options.
pub async fn run_agent(
    spec: &AgentSpec,
    goal: impl Into<String>,
    opts: RunAgentOptions,
) -> Result<RunOutcome, SdkError> {
    let run_id = opts
        .run_id
        .clone()
        .unwrap_or_else(|| format!("run-{}", Uuid::new_v4()));
    let registry = ToolRegistry::new(spec.tools.clone());
    let cfg = RunConfig {
        run_id: run_id.clone(),
        goal: goal.into(),
        system_prompt: spec.system_prompt.clone(),
        directives: spec.directives.clone(),
        initial_knowledge: Vec::new(),
        memory_index: Vec::new(),
        memory_writes_enabled: false,
        skills: Vec::new(),
        tools: registry.schemas(),
        exposure_baseline: None,
        governance: spec.governance.clone(),
        repeat_fuse: Default::default(),
        budget: Default::default(),
        context: Default::default(),
        prompt_budget: Default::default(),
    };
    let ctx = run_context(spec, registry, run_id, opts);
    drive_run(&ctx, DriveMode::Start(cfg)).await
}

fn run_context(
    spec: &AgentSpec,
    registry: ToolRegistry,
    run_id: String,
    opts: RunAgentOptions,
) -> DriveRunContext {
    DriveRunContext {
        tenant_id: opts.tenant_id,
        agent_id: spec.id.clone(),
        run_id,
        provider: spec.provider.clone(),
        tools: registry,
        store: opts.store,
        blob_store: opts.blob_store,
        risk_classifier: spec.risk_classifier.clone(),
        risk_classifier_timeout: spec.risk_classifier_timeout,
        default_tool_timeout_ms: opts.default_tool_timeout_ms.or(spec.default_tool_timeout_ms),
        max_run_wall_ms: opts.max_run_wall_ms.or(spec.max_run_wall_ms),
        on_event: opts.on_event.or_else(|| spec.on_event.clone()),
        trigger_trust: "trusted".into(),
        tainted: false,
        lease: None,
        acked_inbox_ids: Vec::new(),
        approval_channel: "approval_ui".into(),
        inline_limit_bytes: spec.inline_limit_bytes,
        now_fn: opts.now_fn,
        lease_guard: None,
        cancel_token: opts.cancel_token,
    }
}

/// Continue a run suspended by `run_agent`, from the snapshot in its `RunOutcome::Suspended`.
///
/// `opts.run_id` is ignored: the run keeps the id of the suspended run.
pub async fn resume_agent(
    spec: &AgentSpec,
    run_id: impl Into<String>,
    snapshot: KernelSnapshot,
    suspension_id: SuspensionId,
    resolution: SuspensionResolution,
    opts: RunAgentOptions,
) -> Result<RunOutcome, SdkError> {
    let registry = ToolRegistry::new(spec.tools.clone());
    let ctx = run_context(spec, registry, run_id.into(), opts);
    drive_run(
        &ctx,
        DriveMode::Resume {
            snapshot,
            input: KernelInput::SuspensionResolved {
                suspension_id,
                resolution,
            },
        },
    )
    .await
}

#[cfg(feature = "sqlite")]
pub struct LocalStorage {
    pub store: Arc<SqliteAgentStore>,
    pub blob_store: Arc<LocalFsBlobStore>,
}

/// Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions.
#[cfg(feature = "sqlite")]
pub fn open_local_storage(dir: impl AsRef<Path>) -> Result<LocalStorage, SdkError> {
    let root = dir.as_ref();
    std::fs::create_dir_all(root).map_err(|e| SdkError::Other(e.to_string()))?;
    let store = Arc::new(SqliteAgentStore::open(root.join("agent.db"))?);
    let blob_store = Arc::new(LocalFsBlobStore::new(root.join("blobs"))?);
    Ok(LocalStorage { store, blob_store })
}

/// Mounted Always-On agent handle managed by an `AgentRuntime`; does not expose storage publicly.
pub struct MountedAgent {
    tenant_id: String,
    agent_id: String,
    store: Arc<dyn AgentStore>,
    worker: Arc<AlwaysOnWorker>,
    schedules: Vec<AgentScheduleSpec>,
    schedules_registered: tokio::sync::Mutex<bool>,
    now_fn: NowFn,
    wake_notify: Arc<tokio::sync::Notify>,
}

impl MountedAgent {
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub async fn ensure_schedules(&self) -> Result<(), SdkError> {
        if self.schedules.is_empty() {
            return Ok(());
        }
        let mut guard = self.schedules_registered.lock().await;
        if *guard {
            return Ok(());
        }
        for s in &self.schedules {
            self.store.upsert_timer(UpsertTimerCmd {
                tenant_id: self.tenant_id.clone(),
                agent_id: self.agent_id.clone(),
                kind: TimerKind::Cron,
                name: s.name.clone(),
                cron_expr: Some(s.cron.clone()),
                timezone: s.timezone.clone(),
                next_fire_at_ms: None,
                missed_policy: MissedPolicy::Coalesce,
                payload_json: json!({ "goal": s.goal }),
                created_by: "host".into(),
                now_ms: (self.now_fn)(),
            })?;
        }
        *guard = true;
        Ok(())
    }

    pub fn push_inbox(
        &self,
        source: &str,
        kind: &str,
        payload_json: serde_json::Value,
    ) -> Result<PushInboxResult, SdkError> {
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: self.agent_id.clone(),
            source: source.into(),
            kind: kind.into(),
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json,
            max_attempts: 5,
            available_at_ms: now,
            now_ms: now,
        })?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub fn resolve_approval(
        &self,
        suspension_id: &str,
        approved: bool,
        responder: &str,
        reason: Option<&str>,
    ) -> Result<PushInboxResult, SdkError> {
        let loaded = self
            .store
            .load_suspension(&self.tenant_id, suspension_id)?
            .ok_or_else(|| SdkError::Other(format!("No suspended run for '{suspension_id}'")))?;
        let decisions: Vec<ApprovalDecision> = match loaded.kind {
            SuspensionKind::Approval { requests } => requests
                .into_iter()
                .map(|r| ApprovalDecision {
                    call_id: r.call_id,
                    approved,
                    responder: responder.to_string(),
                    reason: reason.map(ToOwned::to_owned),
                })
                .collect(),
            _ => {
                return Err(SdkError::Other(format!(
                    "Suspension '{suspension_id}' is not an approval"
                )))
            }
        };
        let now = (self.now_fn)();
        let res = self.store.push_inbox(PushInboxCmd {
            tenant_id: self.tenant_id.clone(),
            agent_id: self.agent_id.clone(),
            source: "approval".into(),
            kind: "suspension_resolved".into(),
            dedupe_key: Some(format!("resolve:{suspension_id}")),
            coalesce_key: None,
            priority: 90,
            payload_json: json!({
                "suspension_id": suspension_id,
                "run_id": loaded.run_id,
                "decisions": decisions,
                "abort_turn_on_deny": false
            }),
            max_attempts: 5,
            available_at_ms: now,
            now_ms: now,
        })?;
        self.wake_notify.notify_one();
        Ok(res)
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        self.ensure_schedules().await?;
        self.worker.tick_once(now_override).await
    }
}

/// Stateful host container owning storage adapters and hosting one or more stateless `AgentSpec`s.
pub struct AgentRuntime {
    tenant_id: String,
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    poll_interval: Duration,
    max_concurrent_runs: usize,
    now_fn: NowFn,
    mounted: Arc<Mutex<BTreeMap<String, Arc<MountedAgent>>>>,
    wake_notify: Arc<tokio::sync::Notify>,
    scheduler: Mutex<Option<(Arc<AtomicBool>, tokio::task::JoinHandle<()>)>>,
}

impl AgentRuntime {
    pub fn new(store: Arc<dyn AgentStore>) -> Self {
        Self {
            tenant_id: "default".into(),
            store,
            blob_store: None,
            poll_interval: Duration::from_millis(500),
            max_concurrent_runs: 4,
            now_fn: default_now_fn(),
            mounted: Arc::new(Mutex::new(BTreeMap::new())),
            wake_notify: Arc::new(tokio::sync::Notify::new()),
            scheduler: Mutex::new(None),
        }
    }

    pub fn with_blob_store(mut self, blob_store: Arc<dyn BlobStore>) -> Self {
        self.blob_store = Some(blob_store);
        self
    }

    pub fn with_tenant_id(mut self, tenant_id: impl Into<String>) -> Self {
        self.tenant_id = tenant_id.into();
        self
    }

    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    pub fn with_max_concurrent_runs(mut self, limit: usize) -> Self {
        self.max_concurrent_runs = limit.max(1);
        self
    }

    pub fn with_now_fn(mut self, now_fn: NowFn) -> Self {
        self.now_fn = now_fn;
        self
    }

    pub fn store(&self) -> &Arc<dyn AgentStore> {
        &self.store
    }

    pub fn blob_store(&self) -> Option<&Arc<dyn BlobStore>> {
        self.blob_store.as_ref()
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn notify_wakeup(&self) {
        self.wake_notify.notify_one();
    }

    pub fn mount(&self, spec: AgentSpec) -> Arc<MountedAgent> {
        let mut opts = AlwaysOnWorkerOptions::new(spec.id.clone(), self.store.clone(), spec.provider);
        opts.tenant_id = self.tenant_id.clone();
        opts.blob_store = self.blob_store.clone();
        opts.system_prompt = spec.system_prompt;
        opts.directives = spec.directives;
        opts.tools = spec.tools;
        opts.governance = spec.governance;
        opts.outbox_policy = spec.outbox_policy;
        opts.risk_classifier = spec.risk_classifier;
        opts.risk_classifier_timeout = spec.risk_classifier_timeout;
        opts.default_tool_timeout_ms = spec.default_tool_timeout_ms;
        opts.max_run_wall_ms = spec.max_run_wall_ms;
        opts.on_event = spec.on_event;
        opts.should_wake = spec.should_wake;
        opts.deliver = spec.deliver;
        opts.now_fn = self.now_fn.clone();

        let agent_id = spec.id;
        let handle = Arc::new(MountedAgent {
            tenant_id: self.tenant_id.clone(),
            agent_id: agent_id.clone(),
            store: self.store.clone(),
            worker: Arc::new(AlwaysOnWorker::new(opts)),
            schedules: spec.schedules,
            schedules_registered: tokio::sync::Mutex::new(false),
            now_fn: self.now_fn.clone(),
            wake_notify: self.wake_notify.clone(),
        });
        let mut map = self.mounted.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(agent_id, handle.clone());
        handle
    }

    pub async fn start(&self) -> Result<(), SdkError> {
        {
            let guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_some() {
                return Ok(());
            }
        }
        let handles: Vec<Arc<MountedAgent>> = {
            let map = self.mounted.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for h in handles {
            h.ensure_schedules().await?;
        }

        let running = Arc::new(AtomicBool::new(true));
        let run_flag = running.clone();
        let tenant_id = self.tenant_id.clone();
        let store = self.store.clone();
        let now_fn = self.now_fn.clone();
        let mounted = self.mounted.clone();
        let wake_notify = self.wake_notify.clone();
        let poll_interval = self.poll_interval;
        let sem = Arc::new(tokio::sync::Semaphore::new(self.max_concurrent_runs));
        let worker_id = format!("runtime-{}", &Uuid::new_v4().to_string()[..8]);

        let handle = tokio::spawn(async move {
            while run_flag.load(Ordering::SeqCst) {
                let ts = now_fn();
                let due_timers = store.poll_due_timers(ts).unwrap_or_default();
                let expired = store.poll_expired_suspensions(ts).unwrap_or_default();
                if !due_timers.is_empty() || !expired.is_empty() {
                    wake_notify.notify_one();
                }

                let snapshot: BTreeMap<String, Arc<MountedAgent>> = {
                    mounted.lock().unwrap_or_else(|e| e.into_inner()).clone()
                };
                let agent_ids: Vec<String> = snapshot.keys().cloned().collect();
                while run_flag.load(Ordering::SeqCst) && !agent_ids.is_empty() {
                    let Ok(permit) = sem.clone().try_acquire_owned() else {
                        break;
                    };
                    let claimed = store.claim_next_ready_wakeup(ClaimReadyWakeupCmd {
                        tenant_id: tenant_id.clone(),
                        agent_ids: agent_ids.clone(),
                        worker_id: worker_id.clone(),
                        lease_ms: 30_000,
                        now_ms: now_fn(),
                    });
                    let Some(batch) = claimed.ok().flatten() else {
                        drop(permit);
                        break;
                    };
                    let Some(agent_handle) = snapshot.get(&batch.primary.agent_id).cloned() else {
                        drop(permit);
                        let mut ids = vec![batch.primary.id.clone()];
                        ids.extend(batch.coalesced_items.iter().map(|c| c.id.clone()));
                        let _ = store.nack_wakeup(NackWakeupCmd {
                            lease: batch.lease,
                            event_ids: ids,
                            error: format!("Agent '{}' not mounted", batch.primary.agent_id),
                            retry_after_ms: 5_000,
                            release_lease: true,
                            now_ms: now_fn(),
                        });
                        continue;
                    };
                    let notify = wake_notify.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = agent_handle.worker.execute_claimed_batch(&batch, None).await;
                        let _ = agent_handle.worker.drain_outbox(None).await;
                        notify.notify_one();
                    });
                }

                for h in snapshot.values() {
                    let _ = h.worker.drain_outbox(None).await;
                }

                if !run_flag.load(Ordering::SeqCst) {
                    break;
                }
                tokio::select! {
                    _ = wake_notify.notified() => {},
                    _ = tokio::time::sleep(poll_interval) => {},
                }
            }
        });

        let mut guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((running, handle));
        Ok(())
    }

    pub fn stop(&self) {
        let taken = {
            let mut guard = self.scheduler.lock().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        if let Some((running, handle)) = taken {
            running.store(false, Ordering::SeqCst);
            self.wake_notify.notify_waiters();
            handle.abort();
        }
    }

    pub async fn run(
        &self,
        spec: &AgentSpec,
        goal: impl Into<String>,
    ) -> Result<RunOutcome, SdkError> {
        run_agent(
            spec,
            goal,
            RunAgentOptions {
                tenant_id: self.tenant_id.clone(),
                run_id: None,
                store: Some(self.store.clone()),
                blob_store: self.blob_store.clone(),
                now_fn: self.now_fn.clone(),
                ..Default::default()
            },
        )
        .await
    }
}
