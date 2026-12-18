//! A worker that dies mid-run must not repeat irreversible effects when another worker retries.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest, ProviderTurnResult,
    ToolCall, TurnMessage,
};
use ds_runtime::host_plan::{PlanApprovalInput, plan_approval_resolution};
use ds_runtime::{AgentStore, PushInboxCmd, ToolEffectStatus};
use ds_sdk::advanced::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, ResolveToolEffect, list_unresolved_tool_effects,
    resolve_tool_effect,
};
use ds_sdk::{
    LlmProvider, RunOutcome, SdkError, SideEffect, ToolDef, ToolError, TrustTier, fn_tool,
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
    /// When set, the second request waits for this gate: the process "dies" in the model call.
    stall_second: Option<Arc<Notify>>,
    requests: AtomicUsize,
}

impl ModelFollowing {
    fn new(plan: Vec<&'static str>) -> Arc<Self> {
        Arc::new(Self {
            plan,
            fail_first: false,
            stall_second: None,
            requests: AtomicUsize::new(0),
        })
    }

    /// Answered requests, not counting a deliberately failed one.
    fn answered(&self) -> usize {
        self.requests.load(Ordering::SeqCst) - usize::from(self.fail_first)
    }
}

#[async_trait]
impl LlmProvider for ModelFollowing {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        let n = self.requests.fetch_add(1, Ordering::SeqCst);
        if n == 0 && self.fail_first {
            return Err(SdkError::Other("529 overloaded".into()));
        }
        if let (1, Some(gate)) = (n, &self.stall_second) {
            gate.notified().await;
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
        let content = if tool_calls.is_empty() {
            results.join(" | ")
        } else {
            String::new()
        };
        Ok(ProviderTurnResult {
            content,
            tool_calls,
            usage: None,
            replay_envelope: None,
        })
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
        opts.lease_duration = Duration::from_millis(LEASE_MS);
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
                trigger_trust: None,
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
        stall_second: None,
        requests: AtomicUsize::new(0),
    });
    let worker = h.worker("w-a", provider.clone(), vec![], GovernancePolicy::default());
    h.push_event();

    assert!(
        worker.tick_once(None).await.is_err(),
        "the provider failure surfaces"
    );
    h.advance(10 * 60_000); // past the nack backoff
    completed_output(worker.tick_once(None).await.expect("retry").outcome);
    assert_eq!(provider.answered(), 1);
}

#[tokio::test]
async fn lease_loss_during_intent_recording_stops_a_root_tool_before_dispatch() {
    let h = Harness::new();
    let charges = Arc::new(AtomicUsize::new(0));
    let tools =
        ds_sdk::advanced::ToolRegistry::new([irreversible("charge", charges.clone(), None)]);
    let config = serde_json::from_value(json!({
        "run_id": "test", "goal": "charge", "tools": tools.schemas()
    }))
    .unwrap();
    let mut ctx =
        ds_sdk::advanced::DriveRunContext::new("test", ModelFollowing::new(vec!["charge"]), tools);
    ctx.store = Some(h.store.clone());
    let guard = ds_sdk::advanced::LeaseGuard::new();
    ctx.lease_guard = Some(guard.clone());
    ctx.on_event = Some(Arc::new(move |event| {
        if matches!(event, ds_sdk::RunEvent::ToolStart { .. }) {
            guard.mark_lost("lost lease");
        }
    }));
    assert!(matches!(
        ds_sdk::advanced::drive_run(&ctx, ds_sdk::advanced::DriveMode::Start(config)).await,
        Err(SdkError::LeaseLost(_))
    ));
    assert_eq!(charges.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn crash_inside_irreversible_tool_does_not_run_it_again_when_another_worker_retries() {
    let h = Harness::new();
    let charges = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(Notify::new());
    let provider = ModelFollowing::new(vec!["charge"]);
    let tools = || vec![irreversible("charge", charges.clone(), Some(gate.clone()))];
    h.push_event();

    let a = h.worker(
        "w-a",
        provider.clone(),
        tools(),
        GovernancePolicy::default(),
    );
    let crashed = tokio::spawn(async move { a.tick_once(None).await });
    until(|| charges.load(Ordering::SeqCst) == 1).await;

    h.advance(5 * 60_000); // w-a's lease has long expired
    let b = h.worker(
        "w-b",
        provider.clone(),
        tools(),
        GovernancePolicy::default(),
    );
    let (run_id, output) = completed_output(b.tick_once(None).await.expect("retry").outcome);
    assert_eq!(
        charges.load(Ordering::SeqCst),
        1,
        "the charge must not run twice"
    );
    assert_eq!(
        provider.answered(),
        2,
        "the retry resumes at the checkpoint instead of asking the model again"
    );
    assert!(output.contains("EFFECT_OUTCOME_UNKNOWN"), "{output}");
    assert!(
        h.store
            .load_run_checkpoint("default", &run_id)
            .unwrap()
            .is_none(),
        "cleared on completion"
    );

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
        rules: vec![PermissionRule {
            tool_pattern: "deploy".into(),
            action: PermissionAction::Defer,
        }],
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
    let suspension = h
        .store
        .load_suspension("default", &suspension_id)
        .unwrap()
        .expect("suspension");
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
    assert_eq!(
        provider.answered(),
        3,
        "the turn that asked for notify is not asked again"
    );
    assert!(output.contains("EFFECT_OUTCOME_UNKNOWN"), "{output}");

    gate.notify_one();
    assert!(crashed.await.expect("join").is_err());
    assert_eq!(
        (
            deploys.load(Ordering::SeqCst),
            notifies.load(Ordering::SeqCst)
        ),
        (1, 1)
    );
}

#[tokio::test]
async fn failed_irreversible_call_is_replayed_not_run_again_when_another_worker_retries() {
    let h = Harness::new();
    let charges = Arc::new(AtomicUsize::new(0));
    let stall = Arc::new(Notify::new());
    // The model call after the failed charge never returns on the first worker: the process dies
    // after the failure was recorded but before the run moved on.
    let provider = Arc::new(ModelFollowing {
        plan: vec!["charge"],
        fail_first: false,
        stall_second: Some(stall.clone()),
        requests: AtomicUsize::new(0),
    });
    let declined = || {
        let charges = charges.clone();
        vec![fn_tool(
            "charge",
            "Charge the card",
            json!({ "type": "object" }),
            TrustTier::HostTrusted,
            SideEffect::WriteIrreversible,
            move |_args, _ctx| {
                let charges = charges.clone();
                async move {
                    charges.fetch_add(1, Ordering::SeqCst);
                    Err(ToolError::new("card declined")
                        .with_code("card_declined")
                        .with_hint("ask for another card")
                        .into())
                }
            },
        )]
    };
    h.push_event();

    let a = h.worker(
        "w-a",
        provider.clone(),
        declined(),
        GovernancePolicy::default(),
    );
    let crashed = tokio::spawn(async move { a.tick_once(None).await });
    until(|| provider.requests.load(Ordering::SeqCst) == 2).await;
    assert_eq!(charges.load(Ordering::SeqCst), 1);

    h.advance(5 * 60_000);
    let b = h.worker(
        "w-b",
        provider.clone(),
        declined(),
        GovernancePolicy::default(),
    );
    let (_, output) = completed_output(b.tick_once(None).await.expect("retry").outcome);
    assert_eq!(
        charges.load(Ordering::SeqCst),
        1,
        "the failed charge must not run again under the same call id"
    );
    assert_eq!(
        output,
        r#"{"message":"card declined","code":"card_declined","hint":"ask for another card"}"#
    );

    stall.notify_one();
    assert!(crashed.await.expect("join").is_err());
    assert_eq!(charges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn resolve_tool_effect_records_an_unknown_outcome_and_the_retry_replays_it() {
    let h = Harness::new();
    let charges = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(Notify::new());
    let provider = ModelFollowing::new(vec!["charge"]);
    let tools = || vec![irreversible("charge", charges.clone(), Some(gate.clone()))];
    h.push_event();

    let a = h.worker(
        "w-a",
        provider.clone(),
        tools(),
        GovernancePolicy::default(),
    );
    let crashed = tokio::spawn(async move { a.tick_once(None).await });
    until(|| charges.load(Ordering::SeqCst) == 1).await;

    // An operator finds the call, checks the payment system, and records what happened.
    let unresolved = list_unresolved_tool_effects(h.store.as_ref(), "default", None, 100).unwrap();
    assert_eq!(unresolved.len(), 1);
    assert_eq!(unresolved[0].tool_name, "charge");
    resolve_tool_effect(
        h.store.as_ref(),
        ResolveToolEffect {
            tenant_id: "default".into(),
            run_id: unresolved[0].run_id.clone(),
            call_id: unresolved[0].call_id.clone(),
            outcome: ToolEffectStatus::Committed,
            content: "charged $5 (verified with the payment provider)".into(),
            now_ms: h.now.load(Ordering::SeqCst),
        },
    )
    .unwrap();
    assert!(
        list_unresolved_tool_effects(h.store.as_ref(), "default", None, 100)
            .unwrap()
            .is_empty()
    );

    h.advance(5 * 60_000);
    let b = h.worker(
        "w-b",
        provider.clone(),
        tools(),
        GovernancePolicy::default(),
    );
    let (_, output) = completed_output(b.tick_once(None).await.expect("retry").outcome);
    assert_eq!(output, "charged $5 (verified with the payment provider)");
    assert_eq!(charges.load(Ordering::SeqCst), 1);

    gate.notify_one();
    assert!(crashed.await.expect("join").is_err());
}

#[tokio::test]
async fn queued_approval_cannot_outrun_expiry_and_duplicate_timeout_only_acknowledges() {
    let h = Harness::new();
    let deploys = Arc::new(AtomicUsize::new(0));
    let provider = ModelFollowing::new(vec!["deploy"]);
    let worker = h.worker(
        "ops",
        provider.clone(),
        vec![irreversible("deploy", deploys.clone(), None)],
        GovernancePolicy {
            default_action: PermissionAction::Defer,
            ..Default::default()
        },
    );
    h.push_event();
    let Some(RunOutcome::Suspended { spec, .. }) = worker.tick_once(None).await.unwrap().outcome
    else {
        panic!("expected approval");
    };
    let load = || {
        h.store
            .load_suspension("default", &spec.suspension_id.0)
            .unwrap()
            .unwrap()
    };
    let suspension = load();
    let now_ms = h.now.load(Ordering::SeqCst);
    h.store
        .commit_suspension(ds_runtime::CommitSuspensionCmd {
            owner_id: None,
            tenant_id: suspension.tenant_id.clone(),
            run_id: suspension.run_id.clone(),
            agent_id: suspension.agent_id.clone(),
            lease: None,
            suspension_id: suspension.suspension_id.clone(),
            kind: suspension.kind.clone(),
            expires_at_ms: Some(now_ms + 10),
            snapshot: suspension.snapshot.clone(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![],
            tainted: false,
            now_ms,
        })
        .unwrap();
    let mut approval = PlanApprovalInput {
        suspension,
        approved: true,
        responder: "ops".into(),
        call_id: None,
        reason: None,
        abort_turn_on_deny: false,
        now_ms,
    };
    assert!(
        plan_approval_resolution(PlanApprovalInput {
            responder: " ".into(),
            ..approval.clone()
        })
        .is_err()
    );
    assert!(
        plan_approval_resolution(PlanApprovalInput {
            call_id: Some("wrong".into()),
            ..approval.clone()
        })
        .is_err()
    );
    h.store
        .push_inbox(plan_approval_resolution(approval.clone()).unwrap())
        .unwrap();
    h.advance(10);
    approval.now_ms += 10;
    assert_eq!(
        h.store
            .poll_expired_suspensions(approval.now_ms)
            .unwrap()
            .len(),
        1
    );
    approval.suspension = load();
    assert!(
        plan_approval_resolution(approval)
            .unwrap_err()
            .to_string()
            .contains("expired")
    );
    let (_, output) = completed_output(worker.tick_once(None).await.unwrap().outcome);
    assert!(output.contains("suspension timed out"));
    assert_eq!(deploys.load(Ordering::SeqCst), 0);
    let duplicate = worker.tick_once(None).await.unwrap();
    assert!(duplicate.woke && duplicate.outcome.is_none());
    assert!(!worker.tick_once(None).await.unwrap().woke);
    assert_eq!(provider.answered(), 2);
}

#[tokio::test]
async fn invalid_resolutions_cannot_spend_a_pending_approval_or_redirect_its_reply() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../fixtures/approval_wakeup_cases.json")).unwrap();
    let h = Harness::new();
    let deploys = Arc::new(AtomicUsize::new(0));
    let provider = ModelFollowing::new(vec!["deploy"]);
    let worker = h.worker(
        "ops",
        provider.clone(),
        vec![irreversible("deploy", deploys.clone(), None)],
        GovernancePolicy {
            default_action: PermissionAction::Defer,
            ..Default::default()
        },
    );
    h.push_event();
    let Some(RunOutcome::Suspended { spec, .. }) = worker.tick_once(None).await.unwrap().outcome
    else {
        panic!("expected approval");
    };
    let now_ms = h.now.load(Ordering::SeqCst);
    let suspension = h
        .store
        .load_suspension("default", &spec.suspension_id.0)
        .unwrap()
        .unwrap();
    let approval = PlanApprovalInput {
        suspension,
        approved: true,
        responder: "ops".into(),
        call_id: None,
        reason: None,
        abort_turn_on_deny: false,
        now_ms,
    };
    let mut damaged = approval.clone();
    let calls = &mut damaged
        .suspension
        .snapshot
        .turn_settlement
        .as_mut()
        .unwrap()
        .assistant_turn
        .tool_calls;
    let mut duplicate = calls[0].clone();
    duplicate.arguments = json!({"text": "not reviewed"});
    calls.push(duplicate);
    assert!(
        plan_approval_resolution(damaged)
            .unwrap_err()
            .to_string()
            .contains("duplicate tool call id")
    );
    let mut valid = plan_approval_resolution(approval).unwrap();
    for case in cases {
        let mut event = valid.clone();
        event.dedupe_key = None;
        if let Some(patch) = case["payload"].as_object() {
            event
                .payload_json
                .as_object_mut()
                .unwrap()
                .extend(patch.clone());
        }
        if let Some(source) = case["source"].as_str() {
            event.source = source.into();
        }
        if let Some(trust) = case["trigger_trust"].as_str() {
            event.trigger_trust = Some(trust.into());
        }
        h.store.push_inbox(event).unwrap();
        let error = worker
            .tick_once(None)
            .await
            .err()
            .expect("invalid decision");
        assert!(
            error.to_string().contains(case["error"].as_str().unwrap()),
            "{case}: {error}"
        );
    }
    assert_eq!(deploys.load(Ordering::SeqCst), 0);
    assert_eq!(provider.answered(), 1);
    valid.payload_json["reply_to_agent_id"] = json!("unrelated");
    valid.payload_json["reply_to_suspension_id"] = json!("other");
    valid.payload_json["reply_to_call_id"] = json!("other");
    h.store.push_inbox(valid).unwrap();
    completed_output(worker.tick_once(None).await.unwrap().outcome);
    assert_eq!(deploys.load(Ordering::SeqCst), 1);
    assert!(
        h.store
            .claim_next_wakeup(ds_runtime::ClaimWakeupCmd {
                tenant_id: "default".into(),
                agent_id: "unrelated".into(),
                worker_id: "test".into(),
                lease_ms: LEASE_MS,
                now_ms,
                max_coalesced_events: None,
                max_coalesced_bytes: None,
                max_coalesced_tokens: None,
            })
            .unwrap()
            .is_none()
    );
}
