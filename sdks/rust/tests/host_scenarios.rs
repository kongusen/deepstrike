use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    ApprovalDecision, GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest,
    ProviderTurnResult, SuspensionResolution, ToolCall, ToolSchema,
};
use ds_runtime::host_plan::{
    PartialOutboxPolicy, StepDigestInput, compute_step_digest, merge_outbox_policy,
};
use ds_runtime::{AgentStore, BeginToolEffectCmd, FinishToolEffectCmd, ToolEffectStatus};
use ds_sdk::advanced::durable_flow;
use ds_sdk::{
    AgentRuntime, AgentSpec, CancelToken, LlmProvider, ReplayProvider, ReplayTurn, RunAgentOptions,
    RunEvent, RunOutcome, SdkError, SideEffect, TrustTier, fn_tool, resume_agent, run_agent,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[derive(Clone)]
struct SlowModel {
    delay_ms: u64,
}

#[async_trait]
impl LlmProvider for SlowModel {
    async fn complete(&self, _request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        tokio::time::sleep(Duration::from_millis(self.delay_ms)).await;
        Ok(ProviderTurnResult {
            content: "late".into(),
            tool_calls: Vec::new(),
            usage: None,
            replay_envelope: None,
        })
    }
}

#[tokio::test]
async fn rust_sdk_passes_cross_language_host_scenarios() {
    let fixture_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/host_scenario_cases.json");
    let raw: Value =
        serde_json::from_str(&fs::read_to_string(fixture_path).expect("fixture")).expect("json");
    let scenarios = raw["scenarios"].as_array().expect("scenarios");

    for sc in scenarios {
        let name = sc["name"].as_str().unwrap();
        let kind = sc["kind"].as_str().unwrap();
        let goal = sc["goal"].as_str().unwrap();

        match kind {
            "tool_roundtrip" => {
                let store = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
                let exec_cnt = Arc::new(AtomicUsize::new(0));
                let cnt_c = exec_cnt.clone();
                let res_text = sc["tool"]["result"].as_str().unwrap().to_string();
                let tool_name = sc["tool"]["name"].as_str().unwrap().to_string();
                let call_id = sc["call_id"].as_str().unwrap().to_string();
                let arguments = sc["arguments"].clone();
                let final_output = sc["final_output"].as_str().unwrap().to_string();

                let t = fn_tool(
                    tool_name.clone(),
                    tool_name.clone(),
                    json!({ "type": "object" }),
                    TrustTier::HostTrusted,
                    SideEffect::ReadOnly,
                    move |_, _| {
                        let c = cnt_c.clone();
                        let r = res_text.clone();
                        async move {
                            c.fetch_add(1, Ordering::SeqCst);
                            Ok(r)
                        }
                    },
                );
                let events = Arc::new(Mutex::new(Vec::<String>::new()));
                let ev_c = events.clone();
                let provider = Arc::new(ReplayProvider::new(vec![
                    ReplayTurn::Static(ProviderTurnResult {
                        content: String::new(),
                        tool_calls: vec![ToolCall {
                            id: call_id,
                            name: tool_name,
                            arguments,
                        }],
                        usage: None,
                        replay_envelope: None,
                    }),
                    ReplayTurn::Static(ProviderTurnResult {
                        content: final_output.clone(),
                        tool_calls: Vec::new(),
                        usage: None,
                        replay_envelope: None,
                    }),
                ]));
                let spec = AgentSpec::new("scen-rust", provider).with_tools([t]);
                let out = run_agent(
                    &spec,
                    goal,
                    RunAgentOptions {
                        store: Some(store),
                        on_event: Some(Arc::new(move |ev| {
                            let tag = match ev {
                                RunEvent::RunStarted { .. } => "run_started",
                                RunEvent::ProviderCalled { .. } => "provider_called",
                                RunEvent::ProviderResult { .. } => "provider_result",
                                RunEvent::ToolStart { .. } => "tool_start",
                                RunEvent::ToolEnd { .. } => "tool_end",
                                RunEvent::Suspended { .. } => "suspended",
                                RunEvent::KernelObservation { .. } => "kernel_observation",
                                RunEvent::RunFinished { .. } => "run_finished",
                                RunEvent::ProviderDelta { .. } => "provider_delta",
                                _ => "other",
                            };
                            ev_c.lock().unwrap().push(tag.into());
                        })),
                        ..Default::default()
                    },
                )
                .await
                .expect("run");
                match out {
                    RunOutcome::Completed { output, .. } => {
                        assert_eq!(output, final_output, "{name}")
                    }
                    other => panic!("{name}: unexpected {other:?}"),
                }
                assert_eq!(exec_cnt.load(Ordering::SeqCst), 1, "{name}");
                let captured = events.lock().unwrap();
                for exp in sc["expected_events"].as_array().unwrap() {
                    let s = exp.as_str().unwrap();
                    assert!(
                        captured.contains(&s.to_string()),
                        "{name} missing event {s}"
                    );
                }
            }
            "defer_resume" => {
                let store: Arc<dyn AgentStore> =
                    Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
                let exec_cnt = Arc::new(AtomicUsize::new(0));
                let cnt_c = exec_cnt.clone();
                let res_text = sc["tool"]["result"].as_str().unwrap().to_string();
                let tool_name = sc["tool"]["name"].as_str().unwrap().to_string();
                let call_id = sc["call_id"].as_str().unwrap().to_string();
                let arguments = sc["arguments"].clone();
                let final_output = sc["final_output"].as_str().unwrap().to_string();

                let t = fn_tool(
                    tool_name.clone(),
                    tool_name.clone(),
                    json!({ "type": "object" }),
                    TrustTier::HostTrusted,
                    SideEffect::WriteIrreversible,
                    move |_, _| {
                        let c = cnt_c.clone();
                        let r = res_text.clone();
                        async move {
                            c.fetch_add(1, Ordering::SeqCst);
                            Ok(r)
                        }
                    },
                );
                let gov = GovernancePolicy {
                    rules: vec![PermissionRule {
                        tool_pattern: tool_name.clone(),
                        action: PermissionAction::Defer,
                    }],
                    ..Default::default()
                };
                let provider = Arc::new(ReplayProvider::new(vec![
                    ReplayTurn::Static(ProviderTurnResult {
                        content: String::new(),
                        tool_calls: vec![ToolCall {
                            id: call_id.clone(),
                            name: tool_name,
                            arguments,
                        }],
                        usage: None,
                        replay_envelope: None,
                    }),
                    ReplayTurn::Static(ProviderTurnResult {
                        content: final_output.clone(),
                        tool_calls: Vec::new(),
                        usage: None,
                        replay_envelope: None,
                    }),
                ]));
                let spec = AgentSpec::new("scen-defer", provider)
                    .with_tools([t])
                    .with_governance(gov);
                let susp = run_agent(
                    &spec,
                    goal,
                    RunAgentOptions {
                        store: Some(store.clone()),
                        ..Default::default()
                    },
                )
                .await
                .expect("susp");
                let (run_id, spec_s, snap) = match susp {
                    RunOutcome::Suspended {
                        run_id,
                        spec,
                        snapshot,
                    } => (run_id, spec, *snapshot),
                    other => panic!("{name}: expected suspended, got {other:?}"),
                };
                assert_eq!(exec_cnt.load(Ordering::SeqCst), 0, "{name}");
                let done = resume_agent(
                    &spec,
                    run_id,
                    snap,
                    spec_s.suspension_id,
                    SuspensionResolution::Approval {
                        decisions: vec![ApprovalDecision {
                            call_id,
                            approved: true,
                            responder: "ops".into(),
                            reason: None,
                        }],
                        abort_turn_on_deny: false,
                    },
                    RunAgentOptions {
                        store: Some(store),
                        ..Default::default()
                    },
                )
                .await
                .expect("resume");
                match done {
                    RunOutcome::Completed { output, .. } => {
                        assert_eq!(output, final_output, "{name}")
                    }
                    other => panic!("{name}: expected completed, got {other:?}"),
                }
                assert_eq!(exec_cnt.load(Ordering::SeqCst), 1, "{name}");
            }
            "journal_preseeded" => {
                let store: Arc<dyn AgentStore> =
                    Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
                let run_id = sc["run_id"].as_str().unwrap().to_string();
                let call_id = sc["call_id"].as_str().unwrap().to_string();
                let tool_name = sc["tool"]["name"].as_str().unwrap().to_string();
                let arguments = sc["arguments"].clone();
                let args_sha = {
                    let mut h = Sha256::new();
                    h.update(serde_json::to_vec(&arguments).unwrap());
                    format!("{:x}", h.finalize())
                };
                store
                    .begin_tool_effect(BeginToolEffectCmd {
                        owner_id: None,
                        tenant_id: "default".into(),
                        run_id: run_id.clone(),
                        call_id: call_id.clone(),
                        tool_name: tool_name.clone(),
                        args_sha256: args_sha,
                        side_effect: "write_irreversible".into(),
                        lease: None,
                        now_ms: 1_767_800_000_000,
                    })
                    .unwrap();
                if sc["preseed_status"].as_str().unwrap() == "committed" {
                    store
                        .finish_tool_effect(FinishToolEffectCmd {
                            owner_id: None,
                            tenant_id: "default".into(),
                            run_id: run_id.clone(),
                            call_id: call_id.clone(),
                            status: ToolEffectStatus::Committed,
                            result_envelope_json: Some(json!({
                                "kind": "inline",
                                "call_id": call_id,
                                "content": sc["preseed_envelope_content"].as_str().unwrap(),
                                "is_error": false,
                            })),
                            lease: None,
                            now_ms: 1_767_800_000_010,
                        })
                        .unwrap();
                }

                let exec_cnt = Arc::new(AtomicUsize::new(0));
                let cnt_c = exec_cnt.clone();
                let t = fn_tool(
                    tool_name.clone(),
                    tool_name.clone(),
                    json!({ "type": "object" }),
                    TrustTier::HostTrusted,
                    SideEffect::WriteIrreversible,
                    move |_, _| {
                        let c = cnt_c.clone();
                        async move {
                            c.fetch_add(1, Ordering::SeqCst);
                            Ok("should-not-run".into())
                        }
                    },
                );
                let expected_contains = sc["expected_tool_contains"].as_str().unwrap().to_string();
                let expected_err = sc["expected_tool_is_error"].as_bool().unwrap();
                let final_output = sc["final_output"].as_str().unwrap().to_string();
                let provider = Arc::new(ReplayProvider::new(vec![
                    ReplayTurn::Static(ProviderTurnResult {
                        content: String::new(),
                        tool_calls: vec![ToolCall {
                            id: call_id,
                            name: tool_name,
                            arguments,
                        }],
                        usage: None,
                        replay_envelope: None,
                    }),
                    ReplayTurn::from_fn(move |req| {
                        let last = req.turns.last().unwrap();
                        match last {
                            ds_kernel::TurnMessage::Tool {
                                content, is_error, ..
                            } => {
                                assert_eq!(*is_error, expected_err);
                                assert!(content.contains(&expected_contains), "{content}");
                            }
                            other => panic!("expected tool turn, got {other:?}"),
                        }
                        Ok(ProviderTurnResult {
                            content: final_output.clone(),
                            tool_calls: Vec::new(),
                            usage: None,
                            replay_envelope: None,
                        })
                    }),
                ]));
                let spec = AgentSpec::new("scen-journal", provider).with_tools([t]);
                let out = run_agent(
                    &spec,
                    goal,
                    RunAgentOptions {
                        run_id: Some(run_id),
                        store: Some(store),
                        ..Default::default()
                    },
                )
                .await
                .expect("run");
                assert!(matches!(out, RunOutcome::Completed { .. }), "{name}");
                assert_eq!(exec_cnt.load(Ordering::SeqCst), 0, "{name}");
            }
            "cancel_mid_provider" => {
                let token = CancelToken::new();
                let tok_c = token.clone();
                let cancel_ms = sc["cancel_after_ms"].as_u64().unwrap();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(cancel_ms)).await;
                    tok_c.cancel();
                });
                let spec = AgentSpec::new(
                    "scen-cancel",
                    Arc::new(SlowModel {
                        delay_ms: sc["provider_delay_ms"].as_u64().unwrap(),
                    }),
                );
                let out = run_agent(
                    &spec,
                    goal,
                    RunAgentOptions {
                        cancel_token: Some(token),
                        ..Default::default()
                    },
                )
                .await
                .expect("run");
                assert!(
                    matches!(out, RunOutcome::Cancelled { .. }),
                    "{name}: {out:?}"
                );
            }
            "tool_timeout" => {
                let delay_ms = sc["tool"]["delay_ms"].as_u64().unwrap();
                let timeout_ms = sc["tool"]["timeout_ms"].as_u64().unwrap();
                let tool_name = sc["tool"]["name"].as_str().unwrap().to_string();
                let call_id = sc["call_id"].as_str().unwrap().to_string();
                let arguments = sc["arguments"].clone();
                let expected_contains = sc["expected_tool_contains"].as_str().unwrap().to_string();
                let final_output = sc["final_output"].as_str().unwrap().to_string();

                let slow_tool = fn_tool(
                    tool_name.clone(),
                    tool_name.clone(),
                    json!({ "type": "object" }),
                    TrustTier::HostTrusted,
                    SideEffect::ReadOnly,
                    move |_, _| async move {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        Ok("done".into())
                    },
                )
                .with_timeout(Duration::from_millis(timeout_ms));

                let provider = Arc::new(ReplayProvider::new(vec![
                    ReplayTurn::Static(ProviderTurnResult {
                        content: String::new(),
                        tool_calls: vec![ToolCall {
                            id: call_id,
                            name: tool_name,
                            arguments,
                        }],
                        usage: None,
                        replay_envelope: None,
                    }),
                    ReplayTurn::from_fn(move |req| {
                        let last = req.turns.last().unwrap();
                        match last {
                            ds_kernel::TurnMessage::Tool {
                                content, is_error, ..
                            } => {
                                assert!(*is_error);
                                assert!(content.contains(&expected_contains), "{content}");
                            }
                            other => panic!("expected tool turn, got {other:?}"),
                        }
                        Ok(ProviderTurnResult {
                            content: final_output.clone(),
                            tool_calls: Vec::new(),
                            usage: None,
                            replay_envelope: None,
                        })
                    }),
                ]));
                let spec = AgentSpec::new("scen-timeout", provider).with_tools([slow_tool]);
                let out = run_agent(&spec, goal, RunAgentOptions::default())
                    .await
                    .expect("run");
                assert!(matches!(out, RunOutcome::Completed { .. }), "{name}");
            }
            other => panic!("unknown fixture scenario kind: {other}"),
        }
    }
}

#[tokio::test]
async fn rust_runtime_scheduler_immediate_wake_outbox_merge_and_durable_flow_suspended() {
    let merged = merge_outbox_policy(Some(PartialOutboxPolicy {
        default_batch_key: Some("custom-rs".into()),
        ..Default::default()
    }));
    assert_eq!(merged.max_per_day, Some(2));
    assert_eq!(merged.max_per_hour, Some(1));
    assert_eq!(merged.default_batch_key, "custom-rs");

    let d1 = compute_step_digest(StepDigestInput {
        step_key: "s1".into(),
        prompt: "go".into(),
        system_prompt: "sys".into(),
        tools: Vec::new(),
        governance: GovernancePolicy::default(),
        model_id: String::new(),
    });
    let d2 = compute_step_digest(StepDigestInput {
        step_key: "s1".into(),
        prompt: "go".into(),
        system_prompt: "sys".into(),
        tools: vec![ToolSchema {
            name: "deploy".into(),
            description: "d".into(),
            parameters: json!({}),
        }],
        governance: GovernancePolicy::default(),
        model_id: String::new(),
    });
    assert_ne!(d1, d2);

    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let notified = Arc::new(tokio::sync::Notify::new());
    let notif_c = notified.clone();

    struct WakeModel(Arc<tokio::sync::Notify>);
    #[async_trait]
    impl LlmProvider for WakeModel {
        async fn complete(&self, _req: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
            self.0.notify_one();
            Ok(ProviderTurnResult {
                content: "fast".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }
    }

    // A push wakes the scheduler at once: the run starts long before the next poll would.
    // The bound is far below the poll interval, not an absolute latency, so a slow CI runner
    // does not fail it.
    let runtime = AgentRuntime::new(store.clone()).with_poll_interval(Duration::from_secs(30));
    let h = runtime.mount(AgentSpec::new("sched-rs", Arc::new(WakeModel(notif_c))));
    runtime.start().await.expect("start");
    h.push_inbox("api", "event", json!({ "goal": "wake fast" }))
        .expect("push");
    tokio::time::timeout(Duration::from_secs(5), notified.notified())
        .await
        .expect("a push must wake the scheduler before the next poll");
    runtime.stop();

    let deploy = fn_tool(
        "deploy",
        "deploy",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        |_, _| async { Ok("ok".into()) },
    );
    let provider = Arc::new(ReplayProvider::new(vec![ReplayTurn::Static(
        ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "df1".into(),
                name: "deploy".into(),
                arguments: json!({}),
            }],
            usage: None,
            replay_envelope: None,
        },
    )]));
    let err = durable_flow(
        store,
        None,
        provider,
        "default",
        "rs-flow-susp",
        "flow-agent",
        |flow| async move {
            flow.agent(
                "step-1",
                "Deploy",
                vec![deploy],
                GovernancePolicy {
                    rules: vec![PermissionRule {
                        tool_pattern: "deploy".into(),
                        action: PermissionAction::Defer,
                    }],
                    ..Default::default()
                },
            )
            .await
        },
    )
    .await
    .unwrap_err();
    assert!(
        matches!(err, SdkError::Suspended { .. }),
        "expected SdkError::Suspended, got {err:?}"
    );
}
