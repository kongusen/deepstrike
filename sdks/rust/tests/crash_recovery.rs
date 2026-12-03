//! A worker that dies mid-run must not repeat irreversible effects when another worker retries.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest, ProviderTurnResult,
    ToolCall, TurnMessage,
};
use ds_runtime::host_plan::{PlanApprovalInput, plan_approval_resolution};
use ds_runtime::{AgentStore, PushInboxCmd};
use ds_sdk::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, LlmProvider, RunOutcome, SdkError, SideEffect, ToolDef,
    TrustTier, fn_tool,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::json;
use tokio::sync::Notify;
use uuid::Uuid;

const LEASE_MS: u64 = 30_000;

/// Behaves like a real model: asks for the next tool in `plan` until each has a result, then
/// reports the results. Like real providers it names every call anew, so a retry that asks it
/// again gets the same request under a different call id.
struct ModelFollowing {
    plan: Vec<&'static str>,
    fail_first: bool,
    requests: AtomicUsize,
}

impl ModelFollowing {
    fn new(plan: Vec<&'static str>) -> Arc<Self> {
        Arc::new(Self { plan, fail_first: false, requests: AtomicUsize::new(0) })
    }

    /// Answered requests, not counting a deliberately failed one.
    fn answered(&self) -> usize {
        self.requests.load(Ordering::SeqCst) - usize::from(self.fail_first)
    }
}

#[async_trait]
impl LlmProvider for ModelFollowing {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        if self.requests.fetch_add(1, Ordering::SeqCst) == 0 && self.fail_first {
            return Err(SdkError::Other("529 overloaded".into()));
        }
        let results: Vec<String> = request
            .turns
            .iter()
            .filter_map(|m| match m {
                TurnMessage::Tool { content, .. } => Some(content.clone()),
                _ => None,
            })
            .collect();
        let tool_calls = match self.plan.get(results.len()) {
            Some(name) => vec![ToolCall {
                id: format!("toolu_{}", Uuid::new_v4()),
                name: (*name).into(),
                arguments: json!({}),
            }],
            None => Vec::new(),
        };
        let content = if tool_calls.is_empty() { results.join(" | ") } else { String::new() };
        Ok(ProviderTurnResult { content, tool_calls, usage: None, replay_envelope: None })
    }
}

/// An irreversible tool. With a `stuck` gate its first execution blocks until released: the
/// process "dies" inside it.
fn irreversible(name: &'static str, runs: Arc<AtomicUsize>, stuck: Option<Arc<Notify>>) -> ToolDef {
    fn_tool(
        name,
        "Irreversible action",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_args, _ctx| {
            let (runs, stuck) = (runs.clone(), stuck.clone());
            async move {
                let n = runs.fetch_add(1, Ordering::SeqCst) + 1;
                if let (1, Some(gate)) = (n, stuck) {
                    gate.notified().await;
                }
                Ok(format!("{name} done"))
            }
        },
    )
}

struct Harness {
    store: Arc<dyn AgentStore>,
    now: Arc<AtomicU64>,
}

impl Harness {
    fn new() -> Self {
        Self {
            store: Arc::new(SqliteAgentStore::open_in_memory().expect("mem")),
            now: Arc::new(AtomicU64::new(1_000_000)),
        }
    }

    fn worker(
        &self,
        worker_id: &str,
        provider: Arc<ModelFollowing>,
        tools: Vec<ToolDef>,
        governance: GovernancePolicy,
    ) -> Arc<AlwaysOnWorker> {
        let mut opts = AlwaysOnWorkerOptions::new("ops", self.store.clone(), provider);
        opts.worker_id = worker_id.into();
        opts.tools = tools;
        opts.governance = governance;
        opts.lease_ms = LEASE_MS;
        let clock = self.now.clone();
        opts.now_fn = Arc::new(move || clock.load(Ordering::SeqCst));
        Arc::new(AlwaysOnWorker::new(opts))
    }

    fn push_event(&self) {
        let now = self.now.load(Ordering::SeqCst);
        self.store
            .push_inbox(PushInboxCmd {
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                source: "user".into(),
                kind: "event".into(),
                dedupe_key: None,
                coalesce_key: None,
                priority: 50,
                payload_json: json!({ "goal": "Do the job" }),
                max_attempts: 5,
                available_at_ms: now,
                now_ms: now,
            })
            .expect("push");
    }

    fn advance(&self, ms: u64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
    }
}

async fn until(cond: impl Fn() -> bool) {
    for _ in 0..200 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(cond(), "condition not reached");
}

fn completed_output(outcome: Option<RunOutcome>) -> (String, String) {
    match outcome {
        Some(RunOutcome::Completed { run_id, output, .. }) => (run_id, output),
        other => panic!("expected a completed run, got {other:?}"),
    }
}

#[tokio::test]
async fn wakeup_that_failed_before_any_checkpoint_starts_over_on_retry() {
    let h = Harness::new();
    let provider = Arc::new(ModelFollowing {
        plan: vec![],
        fail_first: true,
        requests: AtomicUsize::new(0),
    });
    let worker = h.worker("w-a", provider.clone(), vec![], GovernancePolicy::default());
    h.push_event();

    assert!(worker.tick_once(None).await.is_err(), "the provider failure surfaces");
    h.advance(10 * 60_000); // past the nack backoff
    completed_output(worker.tick_once(None).await.expect("retry").outcome);
    assert_eq!(provider.answered(), 1);
}

#[tokio::test]
async fn crash_inside_irreversible_tool_does_not_run_it_again_when_another_worker_retries() {
    let h = Harness::new();
    let charges = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(Notify::new());
    let provider = ModelFollowing::new(vec!["charge"]);
    let tools = || vec![irreversible("charge", charges.clone(), Some(gate.clone()))];
    h.push_event();

    let a = h.worker("w-a", provider.clone(), tools(), GovernancePolicy::default());
    let crashed = tokio::spawn(async move { a.tick_once(None).await });
    until(|| charges.load(Ordering::SeqCst) == 1).await;

    h.advance(5 * 60_000); // w-a's lease has long expired
    let b = h.worker("w-b", provider.clone(), tools(), GovernancePolicy::default());
    let (run_id, output) = completed_output(b.tick_once(None).await.expect("retry").outcome);
    assert_eq!(charges.load(Ordering::SeqCst), 1, "the charge must not run twice");
    assert_eq!(provider.answered(), 2, "the retry resumes at the checkpoint instead of asking the model again");
    assert!(output.contains("EFFECT_OUTCOME_UNKNOWN"), "{output}");
    assert!(h.store.load_run_checkpoint("default", &run_id).unwrap().is_none(), "cleared on completion");

    // The crashed worker finally returns: it is fenced off and changes nothing.
    gate.notify_one();
    assert!(crashed.await.expect("join").is_err());
    assert_eq!(charges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn crash_later_in_resumed_run_repeats_neither_the_approved_call_nor_the_interrupted_one() {
    let h = Harness::new();
    let deploys = Arc::new(AtomicUsize::new(0));
    let notifies = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(Notify::new());
    let provider = ModelFollowing::new(vec!["deploy", "notify"]);
    let governance = GovernancePolicy {
        default_action: PermissionAction::Allow,
        rules: vec![PermissionRule { tool_pattern: "deploy".into(), action: PermissionAction::Defer }],
        ..Default::default()
    };
    let tools = || {
        vec![
            irreversible("deploy", deploys.clone(), None),
            irreversible("notify", notifies.clone(), Some(gate.clone())),
        ]
    };
    h.push_event();

    let a = h.worker("w-a", provider.clone(), tools(), governance.clone());
    let suspension_id = match a.tick_once(None).await.expect("tick").outcome {
        Some(RunOutcome::Suspended { spec, .. }) => spec.suspension_id.0,
        other => panic!("expected a suspension, got {other:?}"),
    };
    let suspension = h.store.load_suspension("default", &suspension_id).unwrap().expect("suspension");
    h.store
        .push_inbox(
            plan_approval_resolution(PlanApprovalInput {
                suspension,
                approved: true,
                responder: "ops".into(),
                reason: None,
                call_id: None,
                abort_turn_on_deny: false,
                now_ms: h.now.load(Ordering::SeqCst),
            })
            .expect("approval"),
        )
        .expect("push approval");

    // Runs the approved deploy, then dies inside notify.
    let crashed = tokio::spawn(async move { a.tick_once(None).await });
    until(|| notifies.load(Ordering::SeqCst) == 1).await;
    assert_eq!(deploys.load(Ordering::SeqCst), 1);

    h.advance(5 * 60_000);
    let b = h.worker("w-b", provider.clone(), tools(), governance);
    let (_, output) = completed_output(b.tick_once(None).await.expect("retry").outcome);
    assert_eq!(deploys.load(Ordering::SeqCst), 1);
    assert_eq!(notifies.load(Ordering::SeqCst), 1);
    assert_eq!(provider.answered(), 3, "the turn that asked for notify is not asked again");
    assert!(output.contains("EFFECT_OUTCOME_UNKNOWN"), "{output}");

    gate.notify_one();
    assert!(crashed.await.expect("join").is_err());
    assert_eq!((deploys.load(Ordering::SeqCst), notifies.load(Ordering::SeqCst)), (1, 1));
}
