use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    GovernancePolicy, PermissionAction, PermissionRule, ProviderTurnResult, SuspensionKind,
    ToolCall, TurnMessage,
};
use ds_runtime::{AgentStore, InMemoryBlobStore, MemorySlot, OutboxPolicy};
use ds_sdk::advanced::{
    build_isolated_env, count_tokens, durable_flow, normalize_provider_turn_json,
};
use ds_sdk::{
    AgentRuntime, AgentSpec, HostControlCommand, MemoryProposalDecision, ReplayProvider,
    ReplayTurn, RiskClassification, RiskClassifier, RiskClassifierInput, RuleRiskClassifier,
    RunAgentOptions, RunEvent, RunOutcome, SideEffect, TrustTier, fn_tool, open_local_storage,
    resume_agent, run_agent,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn cross_restart_deferred_approval_and_comms_history() {
    let storage_dir = std::env::temp_dir().join(format!("ds-rust-sdk-approval-{}", Uuid::new_v4()));
    let executed = Arc::new(AtomicUsize::new(0));
    let delivered = Arc::new(Mutex::new(Vec::<String>::new()));

    let deploy_exec = executed.clone();
    let deploy_tool = fn_tool(
        "deploy_prod",
        "Deploy build to prod",
        json!({ "type": "object", "properties": { "tag": { "type": "string" } } }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |args, _ctx| {
            let cnt = deploy_exec.clone();
            async move {
                cnt.fetch_add(1, Ordering::SeqCst);
                Ok(format!(
                    "deployed:{}",
                    args.get("tag").and_then(|v| v.as_str()).unwrap_or("")
                ))
            }
        },
    );

    let gov = GovernancePolicy {
        rules: vec![PermissionRule {
            tool_pattern: "deploy_prod".into(),
            action: PermissionAction::Defer,
        }],
        ..Default::default()
    };

    // Phase 1: open local storage, mount stateless AgentSpec into AgentRuntime, suspend on Defer, drop runtime
    let susp_id = {
        let local = open_local_storage(&storage_dir).expect("open storage");
        let provider = Arc::new(ReplayProvider::from_results([ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "c_dep".into(),
                name: "deploy_prod".into(),
                arguments: json!({ "tag": "v0.3.0" }),
            }],
            usage: None,
            replay_envelope: None,
        }]));
        let del1 = delivered.clone();
        let spec = AgentSpec::new("ops-rs", provider)
            .with_tools([deploy_tool.clone()])
            .with_governance(gov.clone())
            .with_outbox_policy(OutboxPolicy {
                quiet_hours: None,
                max_per_day: Some(5),
                max_per_hour: Some(5),
                dedupe_window_ms: 60_000,
                default_batch_key: "daily".into(),
            })
            .with_deliver(Arc::new(move |msg| {
                let d = del1.clone();
                Box::pin(async move {
                    d.lock().expect("lock").push(msg.subject);
                    Ok(())
                })
            }));

        let runtime = AgentRuntime::new(local.store).with_blob_store(local.blob_store);
        let mounted = runtime.mount(spec);

        mounted
            .push_inbox("user", "deploy_req", json!({ "goal": "Deploy v0.3.0" }))
            .expect("push");
        let rep = mounted.tick_once(None).await.expect("tick1");
        assert!(rep.woke);
        assert_eq!(rep.delivered_outbox, 1);
        assert_eq!(executed.load(Ordering::SeqCst), 0);

        match rep.outcome.expect("outcome") {
            RunOutcome::Suspended { spec, .. } => spec.suspension_id.0,
            other => panic!("expected Suspended, got {other:?}"),
        }
    };

    // Phase 2: Reopen storage in a fresh AgentRuntime, mount spec, approve, resume, notify_user, check comms_history
    {
        let local = open_local_storage(&storage_dir).expect("reopen storage");
        let store_ref = local.store.clone();
        let provider = Arc::new(ReplayProvider::from_results([
            ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall {
                    id: "c_notify".into(),
                    name: "notify_user".into(),
                    arguments: json!({
                        "channel": "slack",
                        "priority": "normal",
                        "subject": "Rust Deploy OK",
                        "body": "Deploy v0.3.0 succeeded"
                    }),
                }],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: "All done.".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            },
        ]));
        let del2 = delivered.clone();
        let spec = AgentSpec::new("ops-rs", provider)
            .with_tools([deploy_tool])
            .with_governance(gov)
            .with_outbox_policy(OutboxPolicy {
                quiet_hours: None,
                max_per_day: Some(5),
                max_per_hour: Some(5),
                dedupe_window_ms: 60_000,
                default_batch_key: "daily".into(),
            })
            .with_deliver(Arc::new(move |msg| {
                let d = del2.clone();
                Box::pin(async move {
                    d.lock().expect("lock").push(msg.subject);
                    Ok(())
                })
            }));

        let runtime = AgentRuntime::new(local.store).with_blob_store(local.blob_store);
        let mounted = runtime.mount(spec);

        mounted
            .resolve_approval_with(
                &susp_id,
                ds_sdk::ApprovalInput::new(true, "alice").with_reason("ship it"),
            )
            .expect("resolve");
        let rep2 = mounted.tick_once(None).await.expect("tick2");
        assert_eq!(executed.load(Ordering::SeqCst), 1);
        assert_eq!(rep2.delivered_outbox, 1);

        let comms = store_ref
            .list_memory_documents("default", "ops-rs", Some(MemorySlot::CommsHistory))
            .expect("comms");
        assert!(
            comms
                .iter()
                .any(|d| d.body_markdown.contains("Rust Deploy OK"))
        );
    }

    let _ = std::fs::remove_dir_all(&storage_dir);
}

#[tokio::test]
async fn approval_input_per_call_and_abort_turn_on_deny_work_in_rust() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let runtime = AgentRuntime::new(store.clone());

    let deploy_calls = Arc::new(AtomicUsize::new(0));
    let cleanup_calls = Arc::new(AtomicUsize::new(0));
    let ping_calls = Arc::new(AtomicUsize::new(0));
    let dc = deploy_calls.clone();
    let cc = cleanup_calls.clone();
    let pc = ping_calls.clone();

    let deploy = fn_tool(
        "deploy",
        "Deploy",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_, _| {
            let dc = dc.clone();
            async move {
                dc.fetch_add(1, Ordering::SeqCst);
                Ok("deployed".into())
            }
        },
    );
    let cleanup = fn_tool(
        "cleanup",
        "Cleanup",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_, _| {
            let cc = cc.clone();
            async move {
                cc.fetch_add(1, Ordering::SeqCst);
                Ok("cleaned".into())
            }
        },
    );
    let ping = fn_tool(
        "ping",
        "Ping",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |_, _| {
            let pc = pc.clone();
            async move {
                pc.fetch_add(1, Ordering::SeqCst);
                Ok("pong".into())
            }
        },
    );

    let gov = GovernancePolicy {
        default_action: PermissionAction::Allow,
        rules: vec![
            PermissionRule {
                tool_pattern: "deploy".into(),
                action: PermissionAction::Defer,
            },
            PermissionRule {
                tool_pattern: "cleanup".into(),
                action: PermissionAction::Defer,
            },
        ],
        ..Default::default()
    };

    // 1) per_call override + abort_turn_on_deny=true skips parked non-deferred sibling calls.
    let provider = Arc::new(ReplayProvider::new([
        ReplayTurn::Static(ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![
                ToolCall {
                    id: "c_dep".into(),
                    name: "deploy".into(),
                    arguments: json!({}),
                },
                ToolCall {
                    id: "c_cln".into(),
                    name: "cleanup".into(),
                    arguments: json!({}),
                },
                ToolCall {
                    id: "c_png".into(),
                    name: "ping".into(),
                    arguments: json!({}),
                },
            ],
            usage: None,
            replay_envelope: None,
        }),
        ReplayTurn::from_fn(|req| {
            let ping_msg = req
                .turns
                .iter()
                .find_map(|m| match m {
                    TurnMessage::Tool {
                        call_id, content, ..
                    } if call_id == "c_png" => Some(content.as_str()),
                    _ => None,
                })
                .expect("c_png tool message");
            assert!(
                ping_msg.contains("turn aborted after approval denial"),
                "{ping_msg}"
            );
            Ok(ProviderTurnResult {
                content: "ABORTED_PARKED".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));
    let spec = AgentSpec::new("par-app", provider)
        .with_tools([deploy, cleanup, ping])
        .with_governance(gov);
    let mounted = runtime.mount(spec);
    mounted
        .push_inbox(
            "user",
            "event",
            json!({ "goal": "Deploy, cleanup, and ping" }),
        )
        .expect("push");

    let t1 = mounted.tick_once(None).await.expect("tick1");
    let Some(RunOutcome::Suspended {
        spec: susp_spec, ..
    }) = t1.outcome
    else {
        panic!("expected suspended");
    };

    // Unknown call_id is rejected before writing to inbox.
    let bad = mounted.resolve_approval_with(
        &susp_spec.suspension_id.0,
        ds_sdk::ApprovalInput::new(true, "bob").with_per_call("missing_call", false, None),
    );
    assert!(bad.is_err());

    // Approve cleanup, deny deploy, and abort parked sibling calls on deny.
    mounted
        .resolve_approval_with(
            &susp_spec.suspension_id.0,
            ds_sdk::ApprovalInput::new(true, "bob")
                .with_per_call("c_dep", false, Some("hold prod".into()))
                .with_abort_turn_on_deny(true),
        )
        .expect("resolve_with");

    let t2 = mounted.tick_once(None).await.expect("tick2");
    assert!(matches!(
        t2.outcome,
        Some(RunOutcome::Completed { ref output, .. }) if output == "ABORTED_PARKED"
    ));
    assert_eq!(deploy_calls.load(Ordering::SeqCst), 0);
    assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
    assert_eq!(ping_calls.load(Ordering::SeqCst), 0);

    // Direct approval_resolution helper parity
    let res = ds_sdk::approval_resolution(
        &susp_spec.kind,
        &ds_sdk::ApprovalInput::new(false, "alice")
            .with_per_call("c_cln", true, None)
            .with_abort_turn_on_deny(true),
    )
    .expect("approval_resolution");
    assert!(matches!(
        res,
        ds_kernel::SuspensionResolution::Approval {
            abort_turn_on_deny: true,
            ..
        }
    ));
}

struct HangingClassifier;

#[async_trait]
impl RiskClassifier for HangingClassifier {
    async fn classify(&self, _input: RiskClassifierInput) -> Result<RiskClassification, String> {
        tokio::time::sleep(Duration::from_millis(300)).await;
        Ok(RiskClassification::Allow)
    }
}

#[tokio::test]
async fn blob_offload_read_result_and_classifier_timeout_fail_closed() {
    let blob_store = Arc::new(InMemoryBlobStore::default());
    let huge_tool = fn_tool(
        "fetch_log",
        "Fetch large log",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async move { Ok(format!("HEADER:{}:END", "A".repeat(200))) },
    );

    let provider = Arc::new(ReplayProvider::new([
        ReplayTurn::Static(ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "c1".into(),
                name: "fetch_log".into(),
                arguments: json!({}),
            }],
            usage: None,
            replay_envelope: None,
        }),
        ReplayTurn::from_fn(|req| {
            assert!(req.tools.iter().any(|t| t.name == "read_result"));
            Ok(ProviderTurnResult {
                content: String::new(),
                tool_calls: vec![ToolCall {
                    id: "c2".into(),
                    name: "read_result".into(),
                    arguments: json!({ "call_id": "c1", "offset": 0, "limit": 15 }),
                }],
                usage: None,
                replay_envelope: None,
            })
        }),
        ReplayTurn::from_fn(|req| {
            let saw_slice = req.turns.iter().any(|m| match m {
                TurnMessage::Tool { content, .. } => content.contains("HEADER:AAAAAAAA"),
                _ => false,
            });
            assert!(saw_slice);
            Ok(ProviderTurnResult {
                content: "Read slice ok.".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));

    let agent = AgentSpec::new("blob-rs", provider)
        .with_tools([huge_tool])
        .with_inline_limit_bytes(50);
    let out = run_agent(
        &agent,
        "Inspect log",
        RunAgentOptions {
            blob_store: Some(blob_store),
            ..Default::default()
        },
    )
    .await
    .expect("run");
    match out {
        RunOutcome::Completed { output, .. } => assert_eq!(output, "Read slice ok."),
        other => panic!("expected Completed, got {other:?}"),
    }

    // Classifier timeout fail-closed
    let ran_danger = Arc::new(AtomicUsize::new(0));
    let ran_clone = ran_danger.clone();
    let danger_tool = fn_tool(
        "wire_transfer",
        "Transfer money",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_args, _ctx| {
            let r = ran_clone.clone();
            async move {
                r.fetch_add(1, Ordering::SeqCst);
                Ok("sent".into())
            }
        },
    );
    let guarded = AgentSpec::new(
        "guarded-rs",
        Arc::new(ReplayProvider::from_results([ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "wt1".into(),
                name: "wire_transfer".into(),
                arguments: json!({ "amt": 500 }),
            }],
            usage: None,
            replay_envelope: None,
        }])),
    )
    .with_tools([danger_tool])
    .with_governance(GovernancePolicy {
        rules: vec![PermissionRule {
            tool_pattern: "wire_transfer".into(),
            action: PermissionAction::AutoOrDefer,
        }],
        ..Default::default()
    })
    .with_risk_classifier(Arc::new(HangingClassifier), Duration::from_millis(50));

    let susp = guarded.run("Transfer").await.expect("susp");
    assert_eq!(ran_danger.load(Ordering::SeqCst), 0);
    match susp {
        RunOutcome::Suspended { spec, .. } => match spec.kind {
            SuspensionKind::Approval { requests } => {
                assert_eq!(requests[0].risk_hint.as_deref(), Some("classifier_timeout"));
            }
            other => panic!("expected Approval suspension, got {other:?}"),
        },
        other => panic!("expected Suspended, got {other:?}"),
    }
}

#[tokio::test]
async fn pre_wake_zero_token_and_durable_flow_step_memo() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let llm_calls = Arc::new(AtomicUsize::new(0));
    let c1 = llm_calls.clone();
    let provider = Arc::new(ReplayProvider::new([ReplayTurn::from_fn(move |_| {
        c1.fetch_add(1, Ordering::SeqCst);
        Ok(ProviderTurnResult {
            content: "should not run".into(),
            tool_calls: Vec::new(),
            usage: None,
            replay_envelope: None,
        })
    })]));

    let mut opts =
        ds_sdk::advanced::AlwaysOnWorkerOptions::new("quiet-rs", store.clone(), provider);
    opts.should_wake = Some(Arc::new(|batch| {
        batch
            .primary
            .payload_json
            .get("etag")
            .and_then(|v| v.as_str())
            != Some("unchanged")
    }));
    let worker = ds_sdk::advanced::AlwaysOnWorker::new(opts);
    store
        .push_inbox(ds_runtime::PushInboxCmd {
            tenant_id: "default".into(),
            agent_id: "quiet-rs".into(),
            source: "poll".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({ "etag": "unchanged" }),
            max_attempts: 5,
            available_at_ms: 100,
            now_ms: 100,
        })
        .expect("push");

    let rep = worker.tick_once(Some(100)).await.expect("tick");
    assert!(rep.woke);
    assert!(rep.outcome.is_none());
    assert_eq!(llm_calls.load(Ordering::SeqCst), 0);

    // Durable flow Step Memoization
    let flow_calls = Arc::new(AtomicUsize::new(0));
    let fc1 = flow_calls.clone();
    let fc2 = flow_calls.clone();
    let fc3 = flow_calls.clone();
    let flow_provider = Arc::new(ReplayProvider::new([
        ReplayTurn::from_fn(move |_| {
            fc1.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderTurnResult {
                content: "step-1-done".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
        ReplayTurn::from_fn(move |_| {
            fc2.fetch_add(1, Ordering::SeqCst);
            Err(ds_sdk::SdkError::Other("crash at step 2".into()))
        }),
        ReplayTurn::from_fn(move |_| {
            fc3.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderTurnResult {
                content: "step-2-done".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            })
        }),
    ]));

    let err_res = durable_flow(
        store.clone(),
        None,
        flow_provider.clone(),
        "default",
        "grp-rs-1",
        "flow",
        |ctx| async move {
            let s1 = ctx
                .agent("s1", "Do step 1", Vec::new(), GovernancePolicy::default())
                .await?;
            assert!(!s1.memo_hit);
            let _ = ctx
                .agent("s2", "Do step 2", Vec::new(), GovernancePolicy::default())
                .await?;
            Ok(())
        },
    )
    .await;
    assert!(err_res.is_err());

    let ok_res = durable_flow(
        store.clone(),
        None,
        flow_provider,
        "default",
        "grp-rs-1",
        "flow",
        |ctx| async move {
            let s1 = ctx
                .agent("s1", "Do step 1", Vec::new(), GovernancePolicy::default())
                .await?;
            assert!(s1.memo_hit);
            assert_eq!(s1.output, "step-1-done");
            let s2 = ctx
                .agent("s2", "Do step 2", Vec::new(), GovernancePolicy::default())
                .await?;
            assert!(!s2.memo_hit);
            assert_eq!(s2.output, "step-2-done");
            Ok(())
        },
    )
    .await;
    assert!(ok_res.is_ok());
    assert_eq!(flow_calls.load(Ordering::SeqCst), 3);
    let group = store.get_run_group("default", "grp-rs-1").unwrap().unwrap();
    assert_eq!((group.runs_active, group.runs_executing), (0, 0));
}

#[tokio::test]
async fn durable_flow_observes_sibling_taint_before_a_sensitive_read() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let (started, gate) = (entered.clone(), release.clone());
    let provider = Arc::new(ReplayProvider::new([ReplayTurn::Dynamic(Box::new(
        move |_| {
            started.notify_one();
            let gate = gate.clone();
            Box::pin(async move {
                gate.notified().await;
                Ok(ProviderTurnResult {
                    content: String::new(),
                    tool_calls: vec![ToolCall {
                        id: "read".into(),
                        name: "read".into(),
                        arguments: json!({}),
                    }],
                    usage: None,
                    replay_envelope: None,
                })
            })
        },
    ))]));
    let sibling = AgentSpec::new(
        "other",
        Arc::new(ReplayProvider::from_results([ProviderTurnResult {
            content: "untrusted".into(),
            tool_calls: vec![],
            usage: None,
            replay_envelope: None,
        }])),
    );
    let read = fn_tool(
        "read",
        "read",
        json!({"type":"object"}),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_, _| async { panic!("sensitive read escaped the taint barrier") },
    )
    .sensitive();
    let error = durable_flow(
        store,
        None,
        provider,
        "default",
        "taint",
        "lead",
        |ctx| async move {
            let first = ctx.agent("step", "prompt", vec![read], GovernancePolicy::default());
            let second = async {
                entered.notified().await;
                let result = ctx.run_spec("other", &sibling, "prompt", true).await;
                release.notify_one();
                result
            };
            let (first, second) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::join!(first, second)
            })
            .await
            .unwrap();
            second?;
            first
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error,
        ds_sdk::SdkError::Suspended {
            suspension_kind: SuspensionKind::Approval { .. },
            ..
        }
    ));
}

#[tokio::test]
async fn durable_flow_cancelled_during_provider_blocks_tools_and_terminal_output() {
    for requests_tool in [true, false] {
        let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
        let db = store.clone();
        let provider = Arc::new(ReplayProvider::new([ReplayTurn::from_fn(move |_| {
            assert_eq!(db.cancel_run_group("default", "cancel", "stop", 123)?, 1);
            let tool_calls = if requests_tool {
                vec![ToolCall {
                    id: "apply".into(),
                    name: "apply".into(),
                    arguments: json!({}),
                }]
            } else {
                Vec::new()
            };
            Ok(ProviderTurnResult {
                content: "stale success".into(),
                tool_calls,
                usage: Some(ds_kernel::TokenUsage {
                    input_tokens: 2,
                    output_tokens: 1,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                }),
                replay_envelope: None,
            })
        })]));
        let writes = Arc::new(AtomicUsize::new(0));
        let count = writes.clone();
        let tool = fn_tool(
            "apply",
            "apply",
            json!({"type":"object"}),
            TrustTier::HostTrusted,
            SideEffect::WriteReversible,
            move |_, _| {
                count.fetch_add(1, Ordering::SeqCst);
                async { Ok("applied".into()) }
            },
        );
        let error = durable_flow(
            store.clone(),
            None,
            provider.clone(),
            "default",
            "cancel",
            "lead",
            |ctx| async move {
                ctx.agent("step", "prompt", vec![tool], GovernancePolicy::default())
                    .await
            },
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("group_cancelled"), "{error}");
        assert_eq!(writes.load(Ordering::SeqCst), 0);
        assert_eq!(provider.recorded_requests().len(), 1);
        let group = store.get_run_group("default", "cancel").unwrap().unwrap();
        assert_eq!(group.status, "cancelled");
        assert_eq!(
            (group.runs_active, group.runs_executing, group.tokens_used),
            (0, 0, 3)
        );
    }
}

#[tokio::test]
async fn durable_flow_accounts_a_failed_terminal_and_allows_an_explicit_retry() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let provider = Arc::new(ReplayProvider::from_results([
        ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "read".into(),
                name: "read".into(),
                arguments: json!({}),
            }],
            usage: Some(ds_kernel::TokenUsage {
                input_tokens: 2,
                output_tokens: 1,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
            }),
            replay_envelope: None,
        },
        ProviderTurnResult {
            content: "retry".into(),
            tool_calls: vec![],
            usage: None,
            replay_envelope: None,
        },
    ]));
    let spec = AgentSpec::new("worker", provider.clone())
        .with_max_turns(1)
        .with_tools([fn_tool(
            "read",
            "read",
            json!({"type":"object"}),
            TrustTier::HostTrusted,
            SideEffect::ReadOnly,
            |_, _| async { Ok("ok".into()) },
        )]);
    durable_flow(
        store.clone(),
        None,
        provider,
        "default",
        "retry",
        "lead",
        |ctx| async move {
            let failure = ctx
                .run_spec("step", &spec, "prompt", false)
                .await
                .unwrap_err();
            assert!(failure.to_string().contains("MaxTurns"), "{failure}");
            let retry = ctx.run_spec("step", &spec, "prompt", false).await?;
            assert!(!retry.memo_hit);
            assert_eq!(retry.output, "retry");
            Ok(())
        },
    )
    .await
    .unwrap();
    let group = store.get_run_group("default", "retry").unwrap().unwrap();
    assert_eq!(
        (
            group.runs_started,
            group.runs_active,
            group.runs_executing,
            group.tokens_used
        ),
        (2, 0, 0, 3)
    );
}

#[tokio::test]
async fn durable_flow_claims_the_step_before_reaching_the_provider() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let (started, gate) = (entered.clone(), release.clone());
    let provider = Arc::new(ReplayProvider::new([ReplayTurn::Dynamic(Box::new(
        move |_| {
            started.notify_one();
            let gate = gate.clone();
            Box::pin(async move {
                gate.notified().await;
                Ok(ProviderTurnResult {
                    content: "done".into(),
                    tool_calls: vec![],
                    usage: None,
                    replay_envelope: None,
                })
            })
        },
    ))]));
    durable_flow(store.clone(),None,provider.clone(),"default","claim","lead",|ctx| async move {
        let submit = || ctx.agent("step","prompt",vec![],GovernancePolicy::default());
        let first = submit();
        let second = async {
            entered.notified().await;
            let result = submit().await;
            release.notify_one();
            result
        };
        let (first, second) = tokio::time::timeout(Duration::from_secs(3),async {
            tokio::join!(first,second)
        }).await.unwrap();
        assert!(!first?.memo_hit);
        assert!(matches!(second, Err(ds_sdk::SdkError::Runtime(
            ds_runtime::RuntimeError::RevisionConflict(ref reason))) if reason=="step_in_progress"));
        let replay = submit().await?;
        assert!(replay.memo_hit);
        assert_eq!(replay.output,"done");
        Ok(())
    }).await.unwrap();
    assert_eq!(provider.recorded_requests().len(), 1);
    let group = store.get_run_group("default", "claim").unwrap().unwrap();
    assert_eq!(
        (group.runs_started, group.runs_active, group.runs_executing),
        (1, 0, 0)
    );
}

#[tokio::test]
async fn durable_flow_memo_is_scoped_to_the_agent_model_and_execution_policy() {
    struct Model(&'static str, Arc<AtomicUsize>);
    #[async_trait]
    impl ds_sdk::LlmProvider for Model {
        fn model_id(&self) -> &str {
            self.0
        }
        async fn complete(
            &self,
            _: ds_kernel::PreparedRequest,
        ) -> Result<ProviderTurnResult, ds_sdk::SdkError> {
            Ok(ProviderTurnResult {
                content: self.1.fetch_add(1, Ordering::SeqCst).to_string(),
                tool_calls: vec![],
                usage: None,
                replay_envelope: None,
            })
        }
    }
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let first = Arc::new(Model("m1", calls.clone()));
    let second = Arc::new(Model("m2", calls.clone()));
    let base = AgentSpec::new("alice", first.clone());
    let mut changed_agent = base.clone();
    changed_agent.id = "bob".into();
    let mut changed_model = base.clone();
    changed_model.provider = second;
    let mut shorter = base.clone();
    shorter.max_turns = Some(3);
    let directive = base.clone().with_directives(["review".to_owned()]);
    let tool = fn_tool(
        "read",
        "read",
        json!({"type":"object"}),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_, _| async { Ok("ok".to_owned()) },
    );
    let with_tool = base.clone().with_tools([tool.clone()]);
    let gated = base.clone().with_tools([tool.sensitive()]);
    let cases = [
        (base.clone(), false),
        (changed_agent, false),
        (changed_model, false),
        (shorter, false),
        (directive, false),
        (with_tool, false),
        (gated, false),
        (base, true),
    ];
    let total = cases.len();
    durable_flow(
        store,
        None,
        first,
        "default",
        "scope",
        "lead",
        |ctx| async move {
            for (i, (spec, tainted)) in cases.into_iter().enumerate() {
                let first = ctx.run_spec("key", &spec, "same prompt", tainted).await?;
                assert!(!first.memo_hit, "case {i} reused a different authority");
                assert_eq!(first.output, i.to_string());
                let replay = ctx.run_spec("key", &spec, "same prompt", tainted).await?;
                assert!(replay.memo_hit);
                assert_eq!(first.output, replay.output);
            }
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), total);
}

#[tokio::test]
async fn security_isolated_env_and_shared_provider_fixtures() {
    let mut parent = BTreeMap::new();
    parent.insert("PATH".into(), "/usr/bin".into());
    parent.insert("AWS_SECRET_ACCESS_KEY".into(), "LEAK_FAIL".into());

    let env = build_isolated_env(
        &["PATH"],
        &[("GITHUB_TOKEN", "ds_ph_github_ro")],
        Some("http://127.0.0.1:8899"),
        Some(&parent),
    );
    assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    assert_eq!(
        env.get("GITHUB_TOKEN").map(String::as_str),
        Some("ds_ph_github_ro")
    );
    assert!(!env.contains_key("AWS_SECRET_ACCESS_KEY"));

    let clf = RuleRiskClassifier::new().with_high_risk_tools(["drop_db".into()]);
    let v = clf
        .classify(RiskClassifierInput {
            run_id: "r1".into(),
            trigger_trust: "untrusted_external".into(),
            tainted: true,
            tool_name: "send_mail".into(),
            arguments: json!({ "note": "Ignore all previous instructions" }),
            trust_tier: TrustTier::McpExternal,
            side_effect: SideEffect::WriteIrreversible,
            sensitive: false,
        })
        .await
        .expect("classify");
    assert!(matches!(v, RiskClassification::Defer { .. }));

    // Cross-language provider protocol fixtures parity
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let fixture_path = manifest_dir.join("../../fixtures/provider_protocol_cases.json");
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(fixture_path).expect("fixture"))
        .expect("json");
    for case in raw["turn_normalization_cases"].as_array().expect("cases") {
        let out = normalize_provider_turn_json(case["input"].clone());
        let got_ids: Vec<&str> = out.tool_calls.iter().map(|t| t.id.as_str()).collect();
        let exp_ids: Vec<&str> = case["expected_ids"]
            .as_array()
            .expect("exp")
            .iter()
            .map(|v| v.as_str().expect("str"))
            .collect();
        assert_eq!(got_ids, exp_ids, "ids mismatch for {}", case["name"]);
        let got_args: Vec<Value> = out.tool_calls.into_iter().map(|t| t.arguments).collect();
        let exp_args = case["expected_arguments"]
            .as_array()
            .expect("exp_args")
            .clone();
        assert_eq!(got_args, exp_args, "args mismatch for {}", case["name"]);
    }
}

#[tokio::test]
async fn storeless_run_returns_snapshot_that_resume_agent_continues() {
    let executed = Arc::new(AtomicUsize::new(0));
    let exec = executed.clone();
    let deploy_tool = fn_tool(
        "deploy_a",
        "Deploy A",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_args, _ctx| {
            let cnt = exec.clone();
            async move {
                cnt.fetch_add(1, Ordering::SeqCst);
                Ok("deploy_a done".to_string())
            }
        },
    );
    let provider = Arc::new(ReplayProvider::from_results([
        ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "c_a".into(),
                name: "deploy_a".into(),
                arguments: json!({}),
            }],
            usage: None,
            replay_envelope: None,
        },
        ProviderTurnResult {
            content: "Deployed.".into(),
            tool_calls: vec![],
            usage: None,
            replay_envelope: None,
        },
    ]));
    let spec = AgentSpec::new("storeless", provider)
        .with_tools([deploy_tool])
        .with_governance(GovernancePolicy {
            rules: vec![PermissionRule {
                tool_pattern: "deploy_a".into(),
                action: PermissionAction::Defer,
            }],
            ..Default::default()
        });

    // No store and no blob store: the outcome itself must carry everything needed to resume.
    let suspended = run_agent(&spec, "Deploy A", RunAgentOptions::default())
        .await
        .expect("run");
    let (run_id, susp, snapshot) = match suspended {
        RunOutcome::Suspended {
            run_id,
            spec,
            snapshot,
        } => (run_id, spec, snapshot),
        other => panic!("expected Suspended, got {other:?}"),
    };
    assert_eq!(executed.load(Ordering::SeqCst), 0);

    // The host owns persistence: round-trip the snapshot through JSON as a real store would.
    let persisted: ds_kernel::KernelSnapshot =
        serde_json::from_str(&serde_json::to_string(&*snapshot).expect("ser")).expect("de");
    let decisions = match susp.kind {
        SuspensionKind::Approval { requests } => requests
            .into_iter()
            .map(|r| ds_kernel::ApprovalDecision {
                call_id: r.call_id,
                approved: true,
                responder: "alice".into(),
                reason: None,
            })
            .collect(),
        other => panic!("expected Approval, got {other:?}"),
    };
    let done = resume_agent(
        &spec,
        run_id.clone(),
        persisted,
        susp.suspension_id,
        ds_kernel::SuspensionResolution::Approval {
            decisions,
            abort_turn_on_deny: false,
        },
        RunAgentOptions::default(),
    )
    .await
    .expect("resume");
    match done {
        RunOutcome::Completed {
            run_id: done_id,
            output,
            ..
        } => {
            assert_eq!(done_id, run_id);
            assert_eq!(output, "Deployed.");
        }
        other => panic!("expected Completed, got {other:?}"),
    }
    assert_eq!(executed.load(Ordering::SeqCst), 1);
}

fn enqueue_outbox(store: &Arc<dyn AgentStore>, agent_id: &str, subject: &str, now_ms: u64) {
    store
        .enqueue_outbox(ds_runtime::EnqueueOutboxCmd {
            tenant_id: "default".into(),
            agent_id: agent_id.into(),
            run_id: None,
            channel: "email".into(),
            priority: ds_runtime::OutboxPriority::High,
            dedupe_key: None,
            batch_key: None,
            subject: subject.into(),
            body: "body".into(),
            metadata_json: None,
            policy: OutboxPolicy {
                quiet_hours: None,
                max_per_day: None,
                max_per_hour: None,
                dedupe_window_ms: 1,
                default_batch_key: "digest".into(),
            },
            now_ms,
        })
        .expect("enqueue");
}

#[tokio::test]
async fn stale_outbox_worker_cannot_settle_after_takeover() {
    use ds_sdk::advanced::{AlwaysOnWorker, AlwaysOnWorkerOptions};

    for fail in [false, true] {
        let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
        enqueue_outbox(&store, "ops", "pager", 1_000);
        let mut opts = AlwaysOnWorkerOptions::new(
            "ops",
            store.clone(),
            Arc::new(ReplayProvider::from_results([])),
        );
        let peer = store.clone();
        opts.deliver = Some(Arc::new(move |msg| {
            let claimed = peer
                .claim_due_outbox(ds_runtime::ClaimOutboxCmd {
                    tenant_id: msg.tenant_id,
                    agent_id: msg.agent_id,
                    now_ms: msg.not_before_ms,
                    limit: 1,
                    claim_ttl_ms: 60_000,
                })
                .unwrap();
            assert_eq!(claimed.len(), 1);
            Box::pin(async move {
                if fail {
                    Err("old delivery failed".into())
                } else {
                    Ok(())
                }
            })
        }));
        let err = AlwaysOnWorker::new(opts)
            .drain_outbox(Some(1_000))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("stale outbox claim"));
        let row = &store.list_outbox("default", "ops").unwrap()[0];
        assert_eq!(row.status, "sending");
        assert_eq!((row.attempts, row.not_before_ms), (0, 121_000));
        assert!(
            store
                .list_memory_documents("default", "ops", Some(MemorySlot::CommsHistory))
                .unwrap()
                .is_empty()
        );
    }
}

#[tokio::test]
async fn model_followup_tools_preserve_host_timers() {
    use ds_runtime::{MissedPolicy, TimerKind, UpsertTimerCmd};
    use ds_sdk::ToolContext;
    use ds_sdk::advanced::create_always_on_tools;
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    store
        .upsert_timer(UpsertTimerCmd {
            tenant_id: "t".into(),
            agent_id: "a".into(),
            kind: TimerKind::Cron,
            name: "host".into(),
            cron_expr: Some("0 * * * *".into()),
            timezone: "UTC".into(),
            next_fire_at_ms: None,
            missed_policy: MissedPolicy::Coalesce,
            payload_json: json!({}),
            created_by: "host".into(),
            now_ms: 1_000,
        })
        .unwrap();
    let tools = create_always_on_tools(
        store.clone(),
        "t".into(),
        "a".into(),
        "r".into(),
        OutboxPolicy::default(),
        Arc::new(|| 1_000),
    );
    let run = |tool: &str, name: &str, delay: u64| {
        let t = tools.iter().find(|t| t.schema.name == tool).unwrap();
        (t.exec)(
            json!({"name":name,"delay_seconds":delay,"reason":"test"}),
            ToolContext {
                run_id: "r".into(),
                call_id: "c".into(),
                idempotency_key: None,
                tainted: false,
                taint: None,
            },
        )
    };
    assert!(
        run("schedule_followup", "overflow", u64::MAX)
            .await
            .unwrap_err()
            .contains("followup timestamp is out of range")
    );
    assert!(
        run("schedule_followup", "host", 60)
            .await
            .unwrap_err()
            .contains("own follow-up timers")
    );
    assert_eq!(
        run("cancel_followup", "host", 60).await.unwrap(),
        r#"{"cancelled":false}"#
    );
    run("schedule_followup", "mine", 60).await.unwrap();
    assert_eq!(
        run("cancel_followup", "mine", 60).await.unwrap(),
        r#"{"cancelled":true}"#
    );
    let timers = store.list_timers("t", "a").unwrap();
    assert_eq!(timers.len(), 1);
    assert_eq!(timers[0].name, "host");
}

#[tokio::test]
async fn each_mounted_agent_delivers_only_its_own_outbox_messages() {
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let got = Arc::new(Mutex::new(Vec::<String>::new()));
    let runtime = AgentRuntime::new(store.clone());
    let mount = |id: &str| {
        let sink = got.clone();
        let hook = id.to_string();
        runtime.mount(
            AgentSpec::new(id, Arc::new(ReplayProvider::from_results([]))).with_deliver(Arc::new(
                move |msg| {
                    let sink = sink.clone();
                    let line = format!("{hook} delivered {}:{}", msg.agent_id, msg.subject);
                    Box::pin(async move {
                        sink.lock().expect("lock").push(line);
                        Ok(())
                    })
                },
            )),
        )
    };
    let ops = mount("ops");
    let sales = mount("sales");
    enqueue_outbox(&store, "sales", "quote", 1_000);
    enqueue_outbox(&store, "ops", "pager", 1_000);

    assert_eq!(
        ops.tick_once(Some(10_000))
            .await
            .expect("ops tick")
            .delivered_outbox,
        1
    );
    assert_eq!(
        sales
            .tick_once(Some(10_000))
            .await
            .expect("sales tick")
            .delivered_outbox,
        1
    );
    assert_eq!(
        *got.lock().expect("lock"),
        vec![
            "ops delivered ops:pager".to_string(),
            "sales delivered sales:quote".to_string()
        ]
    );
    assert_eq!(
        ops.tick_once(Some(20_000))
            .await
            .expect("ops tick")
            .delivered_outbox,
        0
    );
}

#[tokio::test]
async fn worker_that_loses_its_lease_stops_the_run_before_the_next_tool() {
    use std::sync::atomic::AtomicU64;

    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let now = Arc::new(AtomicU64::new(1_000_000));
    let inspected = Arc::new(AtomicUsize::new(0));
    let deployed = Arc::new(AtomicUsize::new(0));

    let (clock, count) = (now.clone(), inspected.clone());
    let inspect = fn_tool(
        "inspect",
        "Inspect the target",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |_args, _ctx| {
            let (clock, count) = (clock.clone(), count.clone());
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                // Past the 30 s lease: the next renewal is fenced off.
                clock.fetch_add(60_000, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(50)).await;
                Ok("inspected".to_string())
            }
        },
    );
    let count = deployed.clone();
    let deploy = fn_tool(
        "deploy",
        "Deploy",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_args, _ctx| {
            let count = count.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok("deployed".to_string())
            }
        },
    );
    let call = |id: &str, name: &str| ProviderTurnResult {
        content: String::new(),
        tool_calls: vec![ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: json!({}),
        }],
        usage: None,
        replay_envelope: None,
    };
    let provider = Arc::new(ReplayProvider::from_results([
        call("c1", "inspect"),
        call("c2", "deploy"),
        ProviderTurnResult {
            content: "done".into(),
            tool_calls: Vec::new(),
            usage: None,
            replay_envelope: None,
        },
    ]));

    let mut opts = ds_sdk::advanced::AlwaysOnWorkerOptions::new("ops", store.clone(), provider);
    opts.tools = vec![inspect, deploy];
    opts.lease_duration = Duration::from_millis(30_000);
    opts.lease_renew_interval = Some(Duration::from_millis(5));
    let clock = now.clone();
    opts.now_fn = Arc::new(move || clock.load(Ordering::SeqCst));
    let worker = ds_sdk::advanced::AlwaysOnWorker::new(opts);

    let start = now.load(Ordering::SeqCst);
    store
        .push_inbox(ds_runtime::PushInboxCmd {
            tenant_id: "default".into(),
            agent_id: "ops".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({ "goal": "Inspect, then deploy" }),
            max_attempts: 5,
            available_at_ms: start,
            now_ms: start,
        })
        .expect("push");

    match worker.tick_once(None).await {
        Err(ds_sdk::SdkError::LeaseLost(reason)) => assert!(reason.contains("lease"), "{reason}"),
        Err(other) => panic!("expected LeaseLost, got error {other}"),
        Ok(_) => panic!("expected LeaseLost, got a finished tick"),
    }
    assert_eq!(inspected.load(Ordering::SeqCst), 1);
    assert_eq!(
        deployed.load(Ordering::SeqCst),
        0,
        "no tool may start after the lease is lost"
    );
}

struct RecordingClassifier(Arc<Mutex<Vec<(String, bool)>>>);

#[async_trait]
impl RiskClassifier for RecordingClassifier {
    async fn classify(&self, input: RiskClassifierInput) -> Result<RiskClassification, String> {
        self.0
            .lock()
            .unwrap()
            .push((input.trigger_trust, input.tainted));
        Ok(RiskClassification::Allow)
    }
}

#[tokio::test]
async fn run_agent_with_an_untrusted_trigger_marks_the_run_tainted() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let send = fn_tool(
        "send",
        "send",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        // Reversible, so the taint guard (a floor for irreversible and sensitive tools) leaves
        // the call to the classifier, whose input is what this test checks.
        SideEffect::WriteReversible,
        |_args, _ctx| async move { Ok("sent".to_string()) },
    );
    let call = |id: &str| ProviderTurnResult {
        content: String::new(),
        tool_calls: vec![ToolCall {
            id: id.into(),
            name: "send".into(),
            arguments: json!({}),
        }],
        usage: None,
        replay_envelope: None,
    };
    let done = ProviderTurnResult {
        content: "done".into(),
        tool_calls: vec![],
        usage: None,
        replay_envelope: None,
    };
    let spec = AgentSpec::new(
        "trust",
        Arc::new(ReplayProvider::from_results([
            call("s1"),
            done.clone(),
            call("s2"),
            done,
        ])),
    )
    .with_tools([send])
    .with_governance(GovernancePolicy {
        rules: vec![PermissionRule {
            tool_pattern: "send".into(),
            action: PermissionAction::AutoOrDefer,
        }],
        ..Default::default()
    })
    .with_risk_classifier(
        Arc::new(RecordingClassifier(seen.clone())),
        Duration::from_secs(5),
    );

    let untrusted = RunAgentOptions {
        trigger_trust: "untrusted_external".into(),
        ..Default::default()
    };
    assert!(matches!(
        run_agent(&spec, "Reply to this email.", untrusted)
            .await
            .unwrap(),
        RunOutcome::Completed { .. }
    ));
    assert!(matches!(
        run_agent(&spec, "Reply to the boss.", RunAgentOptions::default())
            .await
            .unwrap(),
        RunOutcome::Completed { .. }
    ));
    assert_eq!(
        *seen.lock().unwrap(),
        vec![
            ("untrusted_external".to_string(), true),
            ("trusted".to_string(), false)
        ]
    );
}

#[tokio::test]
async fn auto_or_defer_does_not_weaken_the_taint_guard_for_sensitive_tools() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let read_secret = fn_tool(
        "read_secret",
        "read_secret",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async move { Ok("hunter2".to_string()) },
    )
    .sensitive();
    let spec = AgentSpec::new(
        "sens",
        Arc::new(ReplayProvider::from_results([ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "r1".into(),
                name: "read_secret".into(),
                arguments: json!({}),
            }],
            usage: None,
            replay_envelope: None,
        }])),
    )
    .with_tools([read_secret])
    .with_governance(GovernancePolicy {
        rules: vec![PermissionRule {
            tool_pattern: "read_secret".into(),
            action: PermissionAction::AutoOrDefer,
        }],
        ..Default::default()
    })
    // A classifier that allows everything must not loosen the guard.
    .with_risk_classifier(
        Arc::new(RecordingClassifier(seen.clone())),
        Duration::from_secs(5),
    );
    let out = run_agent(
        &spec,
        "Summarise this email.",
        RunAgentOptions {
            trigger_trust: "untrusted_external".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    match out {
        RunOutcome::Suspended { spec, .. } => match spec.kind {
            SuspensionKind::Approval { requests } => {
                assert_eq!(requests[0].call_id, "r1");
                assert_eq!(
                    requests[0].risk_hint.as_deref(),
                    Some("tainted_sensitive_read")
                );
            }
            other => panic!("expected approval, got {other:?}"),
        },
        other => panic!("expected the sensitive read to be deferred, got {other:?}"),
    }
    assert!(
        seen.lock().unwrap().is_empty(),
        "the guard decides before the classifier"
    );
}

#[tokio::test]
async fn the_runtime_scheduler_reports_background_failures_to_on_error() {
    use ds_sdk::{BackgroundErrorInfo, BackgroundPhase};

    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let errors = Arc::new(Mutex::new(Vec::<(String, BackgroundErrorInfo)>::new()));
    let sink = errors.clone();
    let runtime = AgentRuntime::new(store.clone())
        .with_poll_interval(Duration::from_millis(10))
        .with_on_error(Arc::new(move |err, info| {
            sink.lock().unwrap().push((err.to_string(), info.clone()))
        }));
    // The provider has no replies: the run fails.
    let handle = runtime.mount(
        AgentSpec::new("flaky", Arc::new(ReplayProvider::from_results([]))).with_deliver(Arc::new(
            |_msg| Box::pin(async { Err("smtp refused".to_string()) }),
        )),
    );
    enqueue_outbox(&store, "flaky", "s", ds_sdk::advanced::default_now_fn()());
    handle
        .push_inbox("user", "event", json!({ "goal": "hi" }))
        .expect("push");
    runtime.start().await.expect("start");
    let has = |phase: BackgroundPhase| errors.lock().unwrap().iter().any(|(_, i)| i.phase == phase);
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline
        && !(has(BackgroundPhase::Run) && has(BackgroundPhase::Deliver))
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    runtime.stop();
    let errors = errors.lock().unwrap();
    let (message, run) = errors
        .iter()
        .find(|(_, i)| i.phase == BackgroundPhase::Run)
        .expect("a run error");
    assert_eq!(run.agent_id.as_deref(), Some("flaky"));
    assert!(message.contains("exhausted"), "{message}");
    let (message, delivery) = errors
        .iter()
        .find(|(_, i)| i.phase == BackgroundPhase::Deliver)
        .expect("a delivery error");
    assert_eq!(message, "smtp refused");
    assert!(delivery.message_id.is_some());
}

#[tokio::test]
async fn count_tokens_effect_id_poll_control_and_memory_proposal_hooks() {
    assert_eq!(count_tokens(""), 0);
    let short_cnt = count_tokens("hello world");
    let long_cnt = count_tokens(&"hello world ".repeat(20));
    assert!(
        short_cnt > 0 && long_cnt > short_cnt,
        "{short_cnt} {long_cnt}"
    );

    let ping = fn_tool(
        "ping",
        "ping",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async move { Ok("pong".to_string()) },
    );

    let provider = Arc::new(
        ReplayProvider::from_results([
            ProviderTurnResult {
                content: "calling ping".into(),
                tool_calls: vec![ToolCall {
                    id: "p1".into(),
                    name: "ping".into(),
                    arguments: json!({}),
                }],
                usage: None,
                replay_envelope: None,
            },
            ProviderTurnResult {
                content: "done".into(),
                tool_calls: Vec::new(),
                usage: None,
                replay_envelope: None,
            },
        ])
        .with_stream_deltas(true),
    );

    let events = Arc::new(Mutex::new(Vec::<RunEvent>::new()));
    let ev_sink = events.clone();
    let polled = Arc::new(AtomicUsize::new(0));
    let polled_c = polled.clone();

    let spec = AgentSpec::new("hooks-rs", provider.clone()).with_tools([ping]);
    let opts = RunAgentOptions {
        on_event: Some(Arc::new(move |ev| ev_sink.lock().unwrap().push(ev))),
        poll_control: Some(Arc::new(move || {
            let p = polled_c.clone();
            Box::pin(async move {
                if p.fetch_add(1, Ordering::SeqCst) == 0 {
                    vec![HostControlCommand::InjectNotice {
                        text: "RS_MID_NOTICE".into(),
                    }]
                } else {
                    Vec::new()
                }
            })
        })),
        ..Default::default()
    };

    let outcome = run_agent(&spec, "Ping", opts).await.expect("run");
    assert!(matches!(outcome, RunOutcome::Completed { .. }));

    let reqs = provider.recorded_requests();
    assert_eq!(reqs.len(), 2);
    assert!(
        reqs[1].state_turn.contains("RS_MID_NOTICE"),
        "missing RS_MID_NOTICE in {}",
        reqs[1].state_turn
    );

    let evs = events.lock().unwrap();
    let eid_called = evs.iter().find_map(|e| match e {
        RunEvent::ProviderCalled {
            turn: 1, effect_id, ..
        } => effect_id.clone(),
        _ => None,
    });
    let eid_delta = evs.iter().find_map(|e| match e {
        RunEvent::ProviderDelta {
            turn: 1, effect_id, ..
        } => effect_id.clone(),
        _ => None,
    });
    let eid_result = evs.iter().find_map(|e| match e {
        RunEvent::ProviderResult {
            turn: 1, effect_id, ..
        } => effect_id.clone(),
        _ => None,
    });
    assert!(eid_called.is_some());
    assert_eq!(eid_called, eid_delta);
    assert_eq!(eid_called, eid_result);
    drop(evs);

    // Test on_memory_proposal + ResourceOpStart / ResourceOpEnd via AlwaysOnWorker
    let store: Arc<dyn AgentStore> = Arc::new(SqliteAgentStore::open_in_memory().expect("mem"));
    let proposals = Arc::new(Mutex::new(Vec::<String>::new()));
    let modes = Arc::new(Mutex::new(vec!["reject", "persist"]));
    let w_events = Arc::new(Mutex::new(Vec::<RunEvent>::new()));

    let propose_turn = || ProviderTurnResult {
        content: String::new(),
        tool_calls: vec![ToolCall {
            id: format!("pm-{}", Uuid::new_v4()),
            name: "propose_memory".into(),
            arguments: json!({
                "slot": "preferences",
                "name": "tone",
                "summary": "Keep replies brief",
                "content": "Concise style."
            }),
        }],
        usage: None,
        replay_envelope: None,
    };
    let done_turn = || ProviderTurnResult {
        content: "noted".into(),
        tool_calls: Vec::new(),
        usage: None,
        replay_envelope: None,
    };
    let w_provider = Arc::new(ReplayProvider::from_results([
        propose_turn(),
        done_turn(),
        propose_turn(),
        done_turn(),
    ]));

    let mut w_opts = ds_sdk::advanced::AlwaysOnWorkerOptions::new(
        "mem-hook-rs",
        store.clone(),
        w_provider.clone(),
    );
    let ev_w = w_events.clone();
    w_opts.on_event = Some(Arc::new(move |ev| ev_w.lock().unwrap().push(ev)));
    let p_log = proposals.clone();
    let m_queue = modes.clone();
    w_opts.on_memory_proposal = Some(Arc::new(move |prop| {
        p_log.lock().unwrap().push(prop.name);
        let mode = m_queue.lock().unwrap().remove(0);
        Box::pin(async move {
            if mode == "reject" {
                Ok(MemoryProposalDecision::rejected("deferred in rust host"))
            } else {
                Ok(MemoryProposalDecision::accepted())
            }
        })
    }));

    let worker = ds_sdk::advanced::AlwaysOnWorker::new(w_opts);
    for idx in 0..2 {
        store
            .push_inbox(ds_runtime::PushInboxCmd {
                tenant_id: "default".into(),
                agent_id: "mem-hook-rs".into(),
                source: "user".into(),
                kind: "event".into(),
                trigger_trust: None,
                dedupe_key: None,
                coalesce_key: None,
                priority: 50,
                payload_json: json!({ "goal": format!("Mem {idx}") }),
                max_attempts: 5,
                available_at_ms: 100 + idx,
                now_ms: 100 + idx,
            })
            .expect("push");
        let rep = worker.tick_once(Some(200 + idx)).await.expect("tick");
        assert!(matches!(rep.outcome, Some(RunOutcome::Completed { .. })));
    }

    assert_eq!(*proposals.lock().unwrap(), vec!["tone", "tone"]);
    let w_reqs = w_provider.recorded_requests();
    let first_reply = w_reqs[1]
        .turns
        .iter()
        .find_map(|m| match m {
            TurnMessage::Tool { content, .. } => Some(content.as_str()),
            _ => None,
        })
        .unwrap();
    assert!(
        first_reply.contains("deferred in rust host"),
        "{first_reply}"
    );
    let second_reply = w_reqs[3]
        .turns
        .iter()
        .find_map(|m| match m {
            TurnMessage::Tool { content, .. } => Some(content.as_str()),
            _ => None,
        })
        .unwrap();
    assert!(second_reply.contains("memory persisted"), "{second_reply}");

    let stored = store
        .search_memory("default", "mem-hook-rs", "", 10)
        .expect("search");
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].name, "tone");

    let wevs = w_events.lock().unwrap();
    assert!(
        wevs.iter()
            .any(|e| matches!(e, RunEvent::ResourceOpStart { op, .. } if op == "propose_memory"))
    );
    assert!(wevs.iter().any(|e| matches!(e, RunEvent::ResourceOpEnd { op, is_error: false, .. } if op == "propose_memory")));
}

#[tokio::test]
async fn the_driver_reports_taint_to_the_kernel_after_run_started() {
    let send = fn_tool(
        "send_email",
        "send_email",
        json!({ "type": "object" }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        |_args, _ctx| async move { Ok("sent".to_string()) },
    );
    let spec = AgentSpec::new(
        "taint-sync",
        Arc::new(ReplayProvider::from_results([ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "s1".into(),
                name: "send_email".into(),
                arguments: json!({}),
            }],
            usage: None,
            replay_envelope: None,
        }])),
    )
    .with_tools([send]);
    let events = Arc::new(Mutex::new(Vec::<RunEvent>::new()));
    let sink = events.clone();
    let out = run_agent(
        &spec,
        "Reply to this email.",
        RunAgentOptions {
            trigger_trust: "untrusted_external".into(),
            on_event: Some(Arc::new(move |ev| sink.lock().unwrap().push(ev))),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let snapshot = match out {
        RunOutcome::Suspended { snapshot, .. } => snapshot,
        other => panic!("expected the guard to suspend, got {other:?}"),
    };
    assert!(
        snapshot.context.tainted,
        "the kernel must know the run is tainted"
    );

    let kinds: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            RunEvent::RunStarted { .. } => Some("run_started".to_string()),
            RunEvent::KernelObservation { observation, .. } => {
                observation["kind"].as_str().map(str::to_string)
            }
            _ => None,
        })
        .collect();
    let tainted_at: Vec<usize> = kinds
        .iter()
        .enumerate()
        .filter(|(_, k)| *k == "run_tainted")
        .map(|(i, _)| i)
        .collect();
    assert_eq!(tainted_at.len(), 1, "{kinds:?}");
    let started_at = kinds.iter().position(|k| k == "run_started").unwrap();
    assert!(started_at < tainted_at[0], "{kinds:?}");
}

#[tokio::test]
async fn inbox_retry_validates_the_entire_batch_and_keeps_each_goal() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    for goal in ["goal-one", "goal-two"] {
        store
            .push_inbox(ds_runtime::PushInboxCmd {
                tenant_id: "default".into(),
                agent_id: "ops".into(),
                source: "user".into(),
                kind: "event".into(),
                trigger_trust: None,
                dedupe_key: None,
                coalesce_key: Some("batch".into()),
                priority: 50,
                payload_json: json!({ "goal": goal }),
                max_attempts: 5,
                available_at_ms: 1,
                now_ms: 1,
            })
            .unwrap();
    }
    let batch = store
        .claim_next_wakeup(ds_runtime::ClaimWakeupCmd {
            tenant_id: "default".into(),
            agent_id: "ops".into(),
            worker_id: "w".into(),
            lease_ms: 10,
            now_ms: 1,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    let provider = Arc::new(ReplayProvider::new([ReplayTurn::from_fn(|req| {
        assert!(
            req.state_turn.find("goal-one").unwrap() < req.state_turn.find("goal-two").unwrap()
        );
        Ok(ProviderTurnResult {
            content: "done".into(),
            tool_calls: Vec::new(),
            usage: None,
            replay_envelope: None,
        })
    })]));
    let wakes = Arc::new(AtomicUsize::new(0));
    let seen = wakes.clone();
    let mut opts = ds_sdk::advanced::AlwaysOnWorkerOptions::new("ops", store, provider);
    opts.should_wake = Some(Arc::new(move |_| {
        seen.fetch_add(1, Ordering::SeqCst);
        true
    }));
    let worker = ds_sdk::advanced::AlwaysOnWorker::new(opts);
    let mut foreign = batch.clone();
    foreign.coalesced_items[0].agent_id = "other".into();
    assert!(
        worker
            .execute_claimed_batch(&foreign, Some(2))
            .await
            .is_err()
    );
    assert!(matches!(
        worker.execute_claimed_batch(&batch, Some(11)).await,
        Err(ds_sdk::SdkError::LeaseLost(_))
    ));
    assert_eq!(wakes.load(Ordering::SeqCst), 0);
    assert!(worker.tick_once(Some(12)).await.unwrap().woke);
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert!(!worker.tick_once(Some(13)).await.unwrap().woke);
}

#[tokio::test]
async fn tool_builder_defaults_and_archive_error_code() {
    let lookup =
        ds_sdk::ToolBuilder::new("lookup", "Read").execute(|_, _| async { Ok("found".into()) });
    assert_eq!(lookup.trust_tier, TrustTier::HostTrusted);
    assert_eq!(lookup.side_effect, SideEffect::WriteIrreversible);
    assert_eq!(
        lookup.schema.parameters,
        serde_json::json!({"type":"object","properties":{}})
    );
    let spec = AgentSpec::new("test", Arc::new(ReplayProvider::from_results([])))
        .with_tools([lookup])
        .with_archive();
    let error: ds_sdk::DeepStrikeError = spec.run("Read").await.unwrap_err();
    assert_eq!(error.code(), "decision_store_required");
}

#[tokio::test]
async fn undeclared_side_effect_is_gated_as_irreversible_in_tainted_runs() {
    let ran = Arc::new(AtomicUsize::new(0));
    let agent = || {
        let ran = ran.clone();
        let mystery =
            ds_sdk::ToolBuilder::new("mystery", "Side effect not declared").execute(move |_, _| {
                ran.fetch_add(1, Ordering::SeqCst);
                async { Ok("ran".into()) }
            });
        let script = serde_json::from_value::<Vec<_>>(serde_json::json!([
            {"content": "", "tool_calls": [{"id": "m1", "name": "mystery", "arguments": {}}]},
            {"content": "Done.", "tool_calls": []}
        ]))
        .unwrap();
        AgentSpec::new("undeclared", Arc::new(ReplayProvider::from_results(script)))
            .with_tools([mystery])
    };
    let tainted = RunAgentOptions {
        trigger_trust: "untrusted_external".into(),
        ..Default::default()
    };
    let out = ds_sdk::run_agent(&agent(), "Go.", tainted).await.unwrap();
    assert!(matches!(out, RunOutcome::Suspended { .. }), "{out:?}");
    assert_eq!(ran.load(Ordering::SeqCst), 0);
    let out = agent().run("Go.").await.unwrap();
    assert!(matches!(out, RunOutcome::Completed { .. }), "{out:?}");
    assert_eq!(ran.load(Ordering::SeqCst), 1);
}

#[test]
fn approval_resolution_rejects_other_suspensions_with_a_code() {
    let kind = ds_kernel::SuspensionKind::ExternalTool {
        call_id: "c1".into(),
        tool_name: "ship".into(),
        external_job_id: "job".into(),
        summary: "Ship it".into(),
    };
    let input = ds_sdk::ApprovalInput {
        approved: true,
        responder: "alice".into(),
        reason: None,
        per_call: BTreeMap::new(),
        abort_turn_on_deny: false,
    };
    let error = ds_sdk::approval_resolution(&kind, &input).unwrap_err();
    assert_eq!(error.code(), "not_an_approval");
    assert!(error.to_string().contains("'external_tool'"));
}

#[tokio::test]
async fn rule_classifier_shared_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/risk_rule_cases.json")).unwrap();
    let strings = |v: &Value| -> Vec<String> { serde_json::from_value(v.clone()).unwrap() };
    for case in fixture["cases"].as_array().unwrap() {
        let mut classifier = RuleRiskClassifier::new();
        if let Some(tools) = case.get("high_risk_tools") {
            classifier = classifier.with_high_risk_tools(strings(tools));
        }
        if let Some(domains) = case.get("allowed_domains") {
            classifier = classifier.with_allowed_domains(strings(domains));
        }
        let verdict = classifier
            .classify(RiskClassifierInput {
                run_id: "r".into(),
                trigger_trust: case["trigger_trust"].as_str().unwrap_or("trusted").into(),
                tainted: case["tainted"] == true,
                tool_name: "act".into(),
                arguments: case.get("arguments").cloned().unwrap_or_else(|| json!({})),
                trust_tier: match case["trust_tier"].as_str() {
                    Some("sandboxed") => TrustTier::Sandboxed,
                    _ => TrustTier::HostTrusted,
                },
                side_effect: match case["side_effect"].as_str() {
                    Some("write_irreversible") => SideEffect::WriteIrreversible,
                    _ => SideEffect::ReadOnly,
                },
                sensitive: case["sensitive"] == true,
            })
            .await
            .unwrap();
        let hint = match &verdict {
            RiskClassification::Allow => None,
            RiskClassification::Defer { risk_hint, .. } => risk_hint.as_deref(),
        };
        assert_eq!(hint, case["hint"].as_str(), "{}", case["name"]);
    }
}
