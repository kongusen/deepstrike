use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ds_kernel::{ApprovalDecision, GovernancePolicy, RunConfig, SuspensionKind};
use ds_runtime::{
    AgentStore, BlobStore, LocalFsBlobStore, OutboxPolicy, PushInboxCmd, PushInboxResult,
    SqliteAgentStore,
};
use serde_json::json;
use uuid::Uuid;

use crate::driver::{DriveMode, DriveRunContext, NowFn, RunOutcome, default_now_fn, drive_run};
use crate::error::SdkError;
use crate::provider::LlmProvider;
use crate::security::RiskClassifier;
use crate::tool::{ToolDef, ToolRegistry};
use crate::worker::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, DeliverFn, ShouldWakeFn, TickReport,
};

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

    pub fn with_outbox_policy(mut self, policy: OutboxPolicy) -> Self {
        self.outbox_policy = policy;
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
}

impl Default for RunAgentOptions {
    fn default() -> Self {
        Self {
            tenant_id: "default".into(),
            run_id: None,
            store: None,
            blob_store: None,
            now_fn: default_now_fn(),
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
    let ctx = DriveRunContext {
        tenant_id: opts.tenant_id,
        agent_id: spec.id.clone(),
        run_id,
        provider: spec.provider.clone(),
        tools: registry,
        store: opts.store,
        blob_store: opts.blob_store,
        risk_classifier: spec.risk_classifier.clone(),
        risk_classifier_timeout: spec.risk_classifier_timeout,
        trigger_trust: "trusted".into(),
        tainted: false,
        lease: None,
        acked_inbox_ids: Vec::new(),
        approval_channel: "approval_ui".into(),
        inline_limit_bytes: spec.inline_limit_bytes,
        now_fn: opts.now_fn,
    };
    drive_run(&ctx, DriveMode::Start(cfg)).await
}

pub struct LocalStorage {
    pub store: Arc<SqliteAgentStore>,
    pub blob_store: Arc<LocalFsBlobStore>,
}

/// Explicit convenience factory for local SQLite + LocalFsBlobStore storage outside Agent definitions.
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
    worker: AlwaysOnWorker,
    now_fn: NowFn,
}

impl MountedAgent {
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn push_inbox(
        &self,
        source: &str,
        kind: &str,
        payload_json: serde_json::Value,
    ) -> Result<PushInboxResult, SdkError> {
        let now = (self.now_fn)();
        Ok(self.store.push_inbox(PushInboxCmd {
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
        })?)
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
        Ok(self.store.push_inbox(PushInboxCmd {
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
        })?)
    }

    pub async fn tick_once(&self, now_override: Option<u64>) -> Result<TickReport, SdkError> {
        self.worker.tick_once(now_override).await
    }
}

/// Stateful host container owning storage adapters and hosting one or more stateless `AgentSpec`s.
pub struct AgentRuntime {
    tenant_id: String,
    store: Arc<dyn AgentStore>,
    blob_store: Option<Arc<dyn BlobStore>>,
    now_fn: NowFn,
}

impl AgentRuntime {
    pub fn new(store: Arc<dyn AgentStore>) -> Self {
        Self {
            tenant_id: "default".into(),
            store,
            blob_store: None,
            now_fn: default_now_fn(),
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

    pub fn mount(&self, spec: AgentSpec) -> MountedAgent {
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
        opts.should_wake = spec.should_wake;
        opts.deliver = spec.deliver;
        opts.now_fn = self.now_fn.clone();

        MountedAgent {
            tenant_id: self.tenant_id.clone(),
            agent_id: spec.id,
            store: self.store.clone(),
            worker: AlwaysOnWorker::new(opts),
            now_fn: self.now_fn.clone(),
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
            },
        )
        .await
    }
}
