use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    ApprovalDecision, GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest,
    ProviderTurnResult, ToolCall, TurnMessage,
};
use ds_runtime::{AgentStore, MemorySlot, UpsertMemoryCmd};
use ds_store_sqlite::SqliteAgentStore;
use ds_sdk::{
    AgentRuntime, AgentSpec, ChildApprovalRequest, DelegationPolicy, LlmProvider, ReplayProvider,
    ReplayTurn, RiskClassification, RiskClassifier, RiskClassifierInput, RunAgentOptions, RunEvent,
    RunOutcome, SdkError, SideEffect, SubagentMemoryPolicy, SubagentPolicy, TrustTier,
    durable_flow, fn_tool, run_agent,
};
use serde_json::{Value, json};

struct DeferClassifier;

#[async_trait]
impl RiskClassifier for DeferClassifier {
    async fn classify(&self, _input: RiskClassifierInput) -> Result<RiskClassification, String> {
        Ok(RiskClassification::Defer {
            reason: "needs signoff".into(),
            risk_hint: Some("prod".into()),
        })
    }
}

struct SlowProvider;

#[async_trait]
impl LlmProvider for SlowProvider {
    async fn complete(&self, _request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        tokio::time::sleep(Duration::from_secs(2)).await;
        Ok(ProviderTurnResult {
            content: "NEVER".into(),
            tool_calls: Vec::new(),
            usage: None,
            replay_envelope: None,
        })
    }
}

#[tokio::test]
async fn subagent_foreground_parallel_approval_bubbling_and_child_events() {
    let timeline = Arc::new(Mutex::new(Vec::<String>::new()));
    let tl_fast = timeline.clone();
    let fast_tool = fn_tool(
        "read_fast",
        "fast",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |_args, _ctx| {
            let tl = tl_fast.clone();
            async move {
                tl.lock().unwrap().push("fast:done".into());
                Ok("fast-ok".to_string())
            }
        },
    );

    let tl_dep = timeline.clone();
    let deploy_tool = fn_tool(
        "deploy_prod",
        "deploy",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_args, _ctx| {
            let tl = tl_dep.clone();
            async move {
                tl.lock().unwrap().push("deploy:executed".into());
                Ok("deployed-v1".to_string())
            }
        },
    );

    let fast = AgentSpec::new(
        "fast",
        Arc::new(ReplayProvider::from_results([
            ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall { id: "f1".into(), name: "read_fast".into(), arguments: json!({}) }],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: "FAST_RESULT".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            },
        ])),
    )
    .with_description("Fast explorer")
    .with_tools([fast_tool]);

    let reviewer = AgentSpec::new(
        "reviewer",
        Arc::new(ReplayProvider::from_results([
            ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall { id: "d1".into(), name: "deploy_prod".into(), arguments: json!({}) }],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: "DEPLOYED_RESULT".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            },
        ])),
    )
    .with_description("Needs approval")
    .with_tools([deploy_tool])
    .with_governance(GovernancePolicy {
        rules: vec![PermissionRule {
            tool_pattern: "deploy_prod".into(),
            action: PermissionAction::AutoOrDefer,
        }],
        ..Default::default()
    })
    .with_risk_classifier(Arc::new(DeferClassifier), Duration::from_secs(5));

    let notify = Arc::new(tokio::sync::Notify::new());
    let notify_cb = notify.clone();
    let approvals = Arc::new(Mutex::new(Vec::<ChildApprovalRequest>::new()));
    let app_log = approvals.clone();
    let tl_app = timeline.clone();

    let events = Arc::new(Mutex::new(Vec::<RunEvent>::new()));
    let ev_sink = events.clone();

    let parent_provider = Arc::new(ReplayProvider::new([
        ReplayTurn::Static(ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![
                ToolCall { id: "sp-fast".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "fast", "prompt": "Inspect" }) },
                ToolCall { id: "sp-rev".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "reviewer", "prompt": "Ship" }) },
            ],
            usage: None,
            replay_envelope: None,
        }),
        ReplayTurn::from_fn(|req| {
            let outs: Vec<String> = req
                .turns
                .iter()
                .filter_map(|m| match m {
                    TurnMessage::Tool { content, .. } => Some(content.clone()),
                    _ => None,
                })
                .collect();
            Ok(ProviderTurnResult {
                content: format!("PARENTSUM:{}", outs.join("|")),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));

    let parent = AgentSpec::new("orchestrator", parent_provider)
        .with_subagents([fast, reviewer])
        .with_delegation(DelegationPolicy {
            on_child_approval: Some(Arc::new(move |req| {
                let app_log = app_log.clone();
                let tl = tl_app.clone();
                let n = notify_cb.clone();
                Box::pin(async move {
                    app_log.lock().unwrap().push(req.clone());
                    tl.lock().unwrap().push("approval:requested".into());
                    n.notified().await;
                    Ok(req
                        .requests
                        .into_iter()
                        .map(|r| ApprovalDecision {
                            call_id: r.call_id,
                            approved: true,
                            responder: "alice".into(),
                            reason: Some("ok".into()),
                        })
                        .collect())
                })
            })),
            ..Default::default()
        })
        .with_on_event(Arc::new(move |ev| ev_sink.lock().unwrap().push(ev)));

    let handle = tokio::spawn(async move {
        run_agent(
            &parent,
            "Coordinate",
            RunAgentOptions {
                run_id: Some("parent-rs-1".into()),
                ..Default::default()
            },
        )
        .await
    });

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        {
            let tl = timeline.lock().unwrap();
            if tl.iter().any(|s| s == "fast:done") && tl.iter().any(|s| s == "approval:requested") {
                break;
            }
        }
        assert!(std::time::Instant::now() < deadline, "timeout waiting for fast + approval");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    notify.notify_one();

    let outcome = handle.await.unwrap().unwrap();
    match outcome {
        RunOutcome::Completed { output, .. } => {
            assert!(output.contains("FAST_RESULT"), "{output}");
            assert!(output.contains("DEPLOYED_RESULT"), "{output}");
        }
        other => panic!("expected Completed, got {other:?}"),
    }

    let app = approvals.lock().unwrap();
    assert_eq!(app.len(), 1);
    assert_eq!(app[0].parent_run_id, "parent-rs-1");
    assert_eq!(app[0].parent_call_id, "sp-rev");

    let evs = events.lock().unwrap();
    let child_fin = evs
        .iter()
        .filter(|e| matches!(e, RunEvent::ChildEvent { event, .. } if matches!(event.as_ref(), RunEvent::RunFinished { .. })))
        .count();
    assert_eq!(child_fin, 2);
}

#[tokio::test]
async fn subagent_background_notice_wait_cancel_and_resumable_send() {
    let yield_tool = fn_tool(
        "short_wait",
        "wait",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            Ok("waited".to_string())
        },
    );

    let bg_worker = AgentSpec::new(
        "worker",
        Arc::new(ReplayProvider::new([
            ReplayTurn::from_fn(|req| {
                let tag = if req.state_turn.contains("Followup:") { "FOLLOWUP" } else { "INITIAL" };
                Ok(ProviderTurnResult {
                    content: format!("BG_ECHO:{tag}"),
                    tool_calls: Vec::new(),
                    usage: None,
                    replay_envelope: None,
                })
            }),
            ReplayTurn::from_fn(|req| {
                let tag = if req.state_turn.contains("Followup:") { "FOLLOWUP" } else { "INITIAL" };
                Ok(ProviderTurnResult {
                    content: format!("BG_ECHO:{tag}"),
                    tool_calls: Vec::new(),
                    usage: None,
                    replay_envelope: None,
                })
            }),
        ])),
    )
    .with_description("Background worker");

    let slow_worker = AgentSpec::new("slow", Arc::new(SlowProvider)).with_description("Slow worker");

    let bg_id = Arc::new(Mutex::new(String::new()));
    let bg_id_c = bg_id.clone();
    let parent_provider = Arc::new(ReplayProvider::new([
        ReplayTurn::Static(ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![
                ToolCall { id: "b1".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "worker", "prompt": "Do bg", "run_in_background": true }) },
                ToolCall { id: "b2".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "slow", "prompt": "Slow", "run_in_background": true }) },
            ],
            usage: None,
            replay_envelope: None,
        }),
        ReplayTurn::from_fn(move |req| {
            let msgs: Vec<Value> = req
                .turns
                .iter()
                .filter_map(|m| match m {
                    TurnMessage::Tool { content, .. } => serde_json::from_str(content).ok(),
                    _ => None,
                })
                .collect();
            let b = msgs[0].get("child_run_id").unwrap().as_str().unwrap().to_string();
            let s = msgs[1].get("child_run_id").unwrap().as_str().unwrap().to_string();
            *bg_id_c.lock().unwrap() = b.clone();
            Ok(ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![
                    ToolCall { id: "y1".into(), name: "short_wait".into(), arguments: json!({}) },
                    ToolCall { id: "c1".into(), name: "cancel_agent".into(), arguments: json!({ "run_id": s }) },
                    ToolCall { id: "w1".into(), name: "wait_agents".into(), arguments: json!({ "run_ids": [b] }) },
                ],
                usage: None,
                replay_envelope: None,
            })
        }),
        ReplayTurn::from_fn(move |req| {
            assert!(
                req.state_turn.contains("[SUBAGENT_EVENT") && req.state_turn.contains("BG_ECHO:INITIAL"),
                "expected notice in state_turn: {}",
                req.state_turn
            );
            let b = bg_id.lock().unwrap().clone();
            Ok(ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall {
                    id: "f1".into(),
                    name: "send_to_agent".into(),
                    arguments: json!({ "child_run_id": b, "message": "Followup: summary" }),
                }],
                usage: None,
                replay_envelope: None,
            })
        }),
        ReplayTurn::from_fn(|req| {
            let last = req
                .turns
                .iter()
                .rev()
                .find_map(|m| match m {
                    TurnMessage::Tool { content, .. } => Some(content.clone()),
                    _ => None,
                })
                .unwrap();
            Ok(ProviderTurnResult {
                content: format!("ALL_DONE:{last}"),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));

    let parent = AgentSpec::new("leader", parent_provider)
        .with_tools([yield_tool])
        .with_subagents([bg_worker, slow_worker]);

    let outcome = run_agent(&parent, "Run background workflow", RunAgentOptions::default())
        .await
        .unwrap();
    match outcome {
        RunOutcome::Completed { output, .. } => assert!(output.contains("BG_ECHO:FOLLOWUP"), "{output}"),
        other => panic!("expected Completed, got {other:?}"),
    }
}

#[tokio::test]
async fn subagent_context_modes_tainted_memory_barrier_durable_flow_spec_and_team_peers() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: "default".into(),
            agent_id: "parent-mem".into(),
            slot: MemorySlot::Instructions,
            name: "house_rule".into(),
            summary: "House rule".into(),
            body_markdown: "ALWAYS_USE_STRICT_TYPES".into(),
            pinned: true,
            source_run_id: None,
            updated_by: "human".into(),
            expected_revision: None,
            now_ms: 1_000,
        })
        .unwrap();

    let child_provider = Arc::new(ReplayProvider::from_results([
        ProviderTurnResult { content: "child-ok".into(), tool_calls: Vec::new(), usage: None, replay_envelope: None },
        ProviderTurnResult { content: "child-ok".into(), tool_calls: Vec::new(), usage: None, replay_envelope: None },
    ]));
    let child = AgentSpec::new("child", child_provider.clone()).with_subagent_policy(SubagentPolicy {
        memory_policy: SubagentMemoryPolicy::InheritPinnedReadonly,
        allow_memory_writes: true,
        ..Default::default()
    });

    let prep = fn_tool(
        "prep",
        "prep",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async move { Ok("PREP_CONTEXT_TOKEN".to_string()) },
    );

    let parent = AgentSpec::new(
        "parent-mem",
        Arc::new(ReplayProvider::from_results([
            ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall { id: "p1".into(), name: "prep".into(), arguments: json!({}) }],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![
                    ToolCall { id: "s1".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "child", "prompt": "Summary task", "context_mode": "inherit_summary" }) },
                    ToolCall { id: "s2".into(), name: "spawn_agent".into(), arguments: json!({ "agent_id": "child", "prompt": "Fork task", "context_mode": "fork_prefix" }) },
                ],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: "parent-ok".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            },
        ])),
    )
    .with_tools([prep])
    .with_subagents([child]);

    let out = run_agent(
        &parent,
        "Untrusted",
        RunAgentOptions {
            store: Some(store.clone()),
            trigger_trust: "untrusted_external".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(matches!(out, RunOutcome::Completed { .. }));

    let obs = child_provider.recorded_requests();
    assert_eq!(obs.len(), 2);
    let summary_req = obs.iter().find(|r| r.state_turn.contains("Summary task")).unwrap();
    let fork_req = obs.iter().find(|r| r.state_turn.contains("Fork task")).unwrap();
    assert!(summary_req.system_knowledge.contains("ALWAYS_USE_STRICT_TYPES"));
    assert!(summary_req.system_knowledge.contains("parent_task_summary"));
    assert!(fork_req.turns.iter().any(|m| match m {
        TurnMessage::Tool { content, .. } => content.contains("PREP_CONTEXT_TOKEN"),
        _ => false,
    }));
    assert!(!summary_req.tools.iter().any(|t| t.name == "propose_memory"));

    // Form 2: durable_flow run_spec
    let step_calls = Arc::new(AtomicUsize::new(0));
    let sc = step_calls.clone();
    let sc2 = step_calls.clone();
    let spec_prov = Arc::new(ReplayProvider::new([
        ReplayTurn::from_fn(move |_| {
            sc.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderTurnResult {
                content: "FLOW_SPEC_OK".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
        ReplayTurn::from_fn(move |_| {
            sc2.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderTurnResult {
                content: "FLOW_SPEC_OK".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));
    let spec_worker = AgentSpec::new("spec-worker", spec_prov.clone());

    let r1 = durable_flow(store.clone(), None, spec_prov.clone(), "default", "df-rs-1", "flow", |ctx| {
        let sw = spec_worker.clone();
        async move { ctx.run_spec("step-a", &sw, "Do work", false).await }
    })
    .await
    .unwrap();
    assert_eq!(r1.output, "FLOW_SPEC_OK");
    assert!(!r1.memo_hit);

    let r2 = durable_flow(store.clone(), None, spec_prov, "default", "df-rs-1", "flow", |ctx| {
        let sw = spec_worker.clone();
        async move { ctx.run_spec("step-a", &sw, "Do work", false).await }
    })
    .await
    .unwrap();
    assert_eq!(r2.output, "FLOW_SPEC_OK");
    assert!(r2.memo_hit);
    assert_eq!(step_calls.load(Ordering::SeqCst), 1);

    // Persistent Team on AgentRuntime: ask_peer -> ChildRuns suspend -> reviewer answers -> PM completes
    let runtime = AgentRuntime::new(store).with_poll_interval(Duration::from_millis(10));
    let peer_notices = Arc::new(Mutex::new(Vec::<String>::new()));
    let pn0 = peer_notices.clone();
    let pn1 = peer_notices.clone();
    let make_reviewer_turn = |pn: Arc<Mutex<Vec<String>>>| {
        ReplayTurn::from_fn(move |req| {
            if req.state_turn.contains("async hello") {
                pn.lock().unwrap().push("got_async".into());
                Ok(ProviderTurnResult { content: "ack".into(), tool_calls: Vec::new(), usage: None, replay_envelope: None })
            } else {
                Ok(ProviderTurnResult { content: "REVIEW_APPROVED".into(), tool_calls: Vec::new(), usage: None, replay_envelope: None })
            }
        })
    };
    let reviewer = AgentSpec::new(
        "reviewer",
        Arc::new(ReplayProvider::new([
            make_reviewer_turn(pn0),
            make_reviewer_turn(pn1),
        ])),
    );

    let pm_outcomes = Arc::new(Mutex::new(Vec::<String>::new()));
    let pmo = pm_outcomes.clone();
    let pm = AgentSpec::new(
        "pm",
        Arc::new(ReplayProvider::new([
            ReplayTurn::Static(ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![
                    ToolCall { id: "m1".into(), name: "send_to_peer".into(), arguments: json!({ "agent_id": "reviewer", "message": "async hello" }) },
                    ToolCall { id: "a1".into(), name: "ask_peer".into(), arguments: json!({ "agent_id": "reviewer", "question": "Approve launch?" }) },
                ],
                usage: None,
                replay_envelope: None,
            }),
            ReplayTurn::from_fn(|req| {
                let reply = req
                    .turns
                    .iter()
                    .find_map(|m| match m {
                        TurnMessage::Tool { call_id, content, .. } if call_id == "a1" => Some(content.clone()),
                        _ => None,
                    })
                    .unwrap();
                Ok(ProviderTurnResult {
                    content: format!("PM_FINAL:{reply}"),
                    tool_calls: Vec::new(),
                    usage: None,
                    replay_envelope: None,
                })
            }),
        ])),
    )
    .with_tools(runtime.create_team_tools("pm", &[("reviewer", None)], None, false))
    .with_on_event(Arc::new(move |ev| {
        if let RunEvent::RunFinished { status, .. } = ev {
            pmo.lock().unwrap().push(status);
        }
    }));

    let pm_handle = runtime.mount(pm);
    runtime.mount(reviewer);
    pm_handle.push_inbox("user", "event", json!({ "goal": "Launch" })).unwrap();
    runtime.start().await.unwrap();

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline
        && (pm_outcomes.lock().unwrap().is_empty()
            || !peer_notices.lock().unwrap().contains(&"got_async".to_string()))
    {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    runtime.stop();

    assert_eq!(*pm_outcomes.lock().unwrap(), vec!["completed".to_string()]);
    assert!(peer_notices.lock().unwrap().contains(&"got_async".to_string()));
}
