//! Model recovery never needs a live provider for an already committed turn.
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ds_kernel::{
    GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest, ProviderTurnResult,
};
use ds_runtime::model::Dispatch;
use ds_runtime::{AgentStore, PushInboxCmd, RuntimeError, StorageCodec};
use ds_sdk::{
    AgentSpec, AlwaysOnWorker, AlwaysOnWorkerOptions, ApprovalInput, DeltaSink, LlmProvider,
    ModelAttempt, ModelAttemptState, ModelDecision, ModelRecovery, RecordingProvider, RecoveryMode,
    ReplayProvider, ReplayTurn, RunAgentOptions, RunEvent, RunOutcome, SdkError, SideEffect,
    TrustTier, approval_resolution, fn_tool, replay_model_decisions, replay_stored_decisions,
    resume_agent, run_agent,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};

fn frames() -> Vec<ModelDecision> {
    serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap()
}

#[test]
fn portable_trace_checks_scope_order_and_content() {
    let mut trace = frames();
    let replay =
        |items: &[ModelDecision]| replay_model_decisions("default", "review", "trace", items, 2);
    let responses = replay(&trace).unwrap();
    assert_eq!(responses[0].tool_calls[0].arguments["label"], "报告");
    assert_eq!(responses[1].content, "done");
    assert!(replay(&trace[..1]).is_err());
    assert!(replay_model_decisions("other", "review", "trace", &trace, 2).is_err());
    trace.reverse();
    assert!(replay(&trace).is_err());
    trace.reverse();
    trace[1].request.state_turn.push('!');
    assert!(replay(&trace).is_err());
    trace[1].request.state_turn.pop();
    trace[0].receipt.response.tool_calls[0].arguments["n"] = json!(2);
    assert!(replay(&trace).is_err());
}

fn enqueue(store: &dyn AgentStore) -> String {
    let result = store
        .push_inbox(
            serde_json::from_value::<PushInboxCmd>(json!({
                "tenant_id":"default","agent_id":"review","source":"user","kind":"event",
                "priority":50,"payload_json":{"goal":"Read"},"now_ms":1000,"available_at_ms":1000,
            }))
            .unwrap(),
        )
        .unwrap();
    format!("run:inbox:{}", result.event_id)
}

#[tokio::test]
async fn recover_after_model_receipt_before_completion() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let run = enqueue(store.as_ref());
    let model = Arc::new(ReplayProvider::from_results([frames()[1]
        .receipt
        .response
        .clone()]));
    let trace = Arc::new(Mutex::new(Vec::new()));
    let worker = |fail| {
        let saved = trace.clone();
        let provider = RecordingProvider::new(model.clone(), move |d| {
            saved.lock().unwrap().push(d.clone());
            if fail {
                return Err(SdkError::Other("lost ack".into()));
            }
            Ok(())
        });
        AlwaysOnWorker::new(AlwaysOnWorkerOptions::new(
            "review",
            store.clone(),
            Arc::new(RecordingProvider::persistent(
                Arc::new(provider),
                store.clone(),
            )),
        ))
    };
    let failure = worker(true).tick_once(Some(1000)).await.err().unwrap();
    assert!(failure.to_string().contains("lost ack"));
    let checkpoint = store.load_run_checkpoint("default", &run).unwrap().unwrap();
    assert_eq!(
        checkpoint.snapshot.config.host_metadata.unwrap()["decision_archive"],
        true
    );
    let ordinary = AlwaysOnWorker::new(AlwaysOnWorkerOptions::new(
        "review",
        store.clone(),
        model.clone(),
    ));
    let error = ordinary.tick_once(Some(301000)).await.err().unwrap();
    assert!(
        error.to_string().contains("decision_archive_required"),
        "{error}"
    );
    let prefix = store
        .load_decision_trace("default", "review", &run)
        .unwrap()
        .unwrap();
    assert!(!prefix.terminal);
    assert_eq!(prefix.count, 1);
    let Some(RunOutcome::Completed {
        run_id,
        output,
        usage,
    }) = worker(false).tick_once(Some(601000)).await.unwrap().outcome
    else {
        panic!("expected committed model response")
    };
    assert_eq!(output, "done");
    assert_eq!(usage.total_tokens, 7);
    assert_eq!(model.recorded_requests().len(), 1);
    let archived = replay_stored_decisions(store.as_ref(), "default", "review", &run_id).unwrap();
    assert_eq!(
        archived.iter().map(|d| d.kind.as_str()).collect::<Vec<_>>(),
        ["model", "terminal"]
    );
    assert_eq!(archived[1].data["output"], "done");
    assert!(
        store
            .load_run_checkpoint("default", &run_id)
            .unwrap()
            .is_none()
    );
    let captured = trace.lock().unwrap();
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].receipt.digest, captured[1].receipt.digest);
    assert_eq!(
        replay_model_decisions("default", "review", &run_id, &captured[..1], 1).unwrap()[0].content,
        output
    );
}

#[tokio::test]
async fn approval_and_delegation_are_replayable_without_reexecuting_the_child() {
    for record_child in [false, true] {
        let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
        let mut delegation = frames()[0].receipt.response.clone();
        delegation.tool_calls[0].name = "spawn_agent".into();
        delegation.tool_calls[0].arguments = json!({"agent_id":"leaf","prompt":"check"});
        let model = Arc::new(ReplayProvider::from_results([
            delegation,
            frames()[1].receipt.response.clone(),
        ]));
        let mut answer = frames()[1].receipt.response.clone();
        answer.content = "verified".into();
        let leaf = Arc::new(ReplayProvider::from_results([answer]));
        let child_provider: Arc<dyn LlmProvider> = if record_child {
            Arc::new(RecordingProvider::persistent(leaf.clone(), store.clone()))
        } else {
            leaf.clone()
        };
        let parent = AgentSpec::new(
            "review",
            Arc::new(RecordingProvider::persistent(model.clone(), store.clone())),
        )
        .with_subagents([AgentSpec::new("leaf", child_provider)])
        .with_governance(GovernancePolicy {
            rules: vec![PermissionRule {
                tool_pattern: "spawn_agent".into(),
                action: PermissionAction::Defer,
            }],
            ..Default::default()
        });
        let opts = || RunAgentOptions {
            store: Some(store.clone()),
            ..Default::default()
        };
        let RunOutcome::Suspended {
            run_id,
            spec,
            snapshot,
        } = run_agent(&parent, "read", opts()).await.unwrap()
        else {
            panic!("delegation should wait for approval")
        };
        assert_eq!(
            snapshot.config.host_metadata.as_ref().unwrap()["decision_archive"],
            true
        );
        let resolution =
            approval_resolution(&spec.kind, &ApprovalInput::new(true, "operator")).unwrap();
        let mut plain = parent.clone();
        plain.provider = model.clone();
        let error = resume_agent(
            &plain,
            &run_id,
            *snapshot.clone(),
            spec.suspension_id.clone(),
            resolution.clone(),
            opts(),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("decision_archive_required"));
        let mut wrong = spec.suspension_id.clone();
        wrong.0.push('!');
        assert!(
            resume_agent(
                &parent,
                &run_id,
                *snapshot.clone(),
                wrong,
                resolution.clone(),
                opts()
            )
            .await
            .is_err()
        );
        let replay =
            || replay_stored_decisions(store.as_ref(), "default", "review", &run_id).unwrap();
        assert_eq!(replay().len(), 1);
        assert!(leaf.recorded_requests().is_empty());
        let outcome = resume_agent(
            &parent,
            &run_id,
            *snapshot,
            spec.suspension_id.clone(),
            resolution.clone(),
            opts(),
        )
        .await
        .unwrap();
        assert!(
            matches!(outcome, RunOutcome::Completed { .. }),
            "{outcome:?}"
        );
        let decisions = replay();
        assert_eq!(
            decisions
                .iter()
                .map(|d| d.kind.as_str())
                .collect::<Vec<_>>(),
            [
                "model",
                "approval",
                "child_admitted",
                "child_settled",
                "tool_results",
                "model",
                "terminal"
            ]
        );
        assert_eq!(decisions[1].data["suspension_id"], spec.suspension_id.0);
        assert_eq!(decisions[1].data["resolution"], json!(resolution));
        assert_eq!(decisions[2].data["agent_id"], "leaf");
        assert_eq!(
            decisions[2].data["child_run_id"],
            decisions[3].data["child_run_id"]
        );
        assert_eq!(decisions[3].data["status"], "completed");
        assert_eq!(decisions[3].data["output"], "verified");
        assert_eq!(decisions[3].data["tokens_used"], 7);
        assert_eq!(decisions[6].data["usage"]["total_tokens"], 11);
        let child_id = decisions[2].data["child_run_id"].as_str().unwrap();
        if record_child {
            let child =
                replay_stored_decisions(store.as_ref(), "default", "leaf", child_id).unwrap();
            assert_eq!(
                child.iter().map(|d| d.kind.as_str()).collect::<Vec<_>>(),
                ["model", "terminal"]
            );
            assert_eq!(child[1].data["output"], "verified");
        } else {
            assert!(
                store
                    .load_decision_trace("default", "leaf", child_id)
                    .unwrap()
                    .is_none()
            );
        }
        assert_eq!(leaf.recorded_requests().len(), 1);
        assert_eq!(model.recorded_requests().len(), 2);
    }
}

struct InterruptArchive(&'static str, &'static str, std::sync::atomic::AtomicBool);

impl StorageCodec for InterruptArchive {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        if let Ok(value) = serde_json::from_slice::<Value>(plain)
            && value["event"]["agent_id"] == self.0
            && value["event"]["kind"] == self.1
            && self.2.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(RuntimeError::Codec("archive interruption".into()));
        }
        Ok(plain.to_vec())
    }

    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        Ok(stored.to_vec())
    }
}

#[tokio::test]
async fn interrupted_delegation_archive_stops_parent_and_recovers_each_transition_once() {
    for (agent, kind) in [
        ("review", "child_admitted"),
        ("leaf", "model"),
        ("leaf", "terminal"),
        ("review", "child_settled"),
        ("review", "tool_results"),
        ("review", "terminal"),
    ] {
        let store = Arc::new(
            SqliteAgentStore::open_in_memory()
                .unwrap()
                .with_codec(Arc::new(InterruptArchive(agent, kind, true.into()))),
        );
        let run = enqueue(store.as_ref());
        let mut delegation = frames()[0].receipt.response.clone();
        delegation.tool_calls[0].name = "spawn_agent".into();
        delegation.tool_calls[0].arguments = json!({"agent_id":"leaf","prompt":"check"});
        let model = Arc::new(ReplayProvider::from_results([
            delegation,
            frames()[1].receipt.response.clone(),
        ]));
        let leaf = Arc::new(ReplayProvider::from_results([frames()[1]
            .receipt
            .response
            .clone()]));
        let worker = |record_child| {
            let provider: Arc<dyn LlmProvider> = if record_child {
                Arc::new(RecordingProvider::persistent(leaf.clone(), store.clone()))
            } else {
                leaf.clone()
            };
            let mut opts = AlwaysOnWorkerOptions::new(
                "review",
                store.clone(),
                Arc::new(RecordingProvider::persistent(model.clone(), store.clone())),
            );
            opts.subagents = vec![AgentSpec::new("leaf", provider)];
            AlwaysOnWorker::new(opts)
        };
        let err = worker(true).tick_once(Some(1000)).await.err().unwrap();
        assert!(
            err.to_string().contains("archive interruption"),
            "{agent} {kind}: {err}"
        );
        if agent == "leaf" {
            let err = worker(false).tick_once(Some(301000)).await.err().unwrap();
            assert!(
                err.to_string().contains("decision_archive_required"),
                "{agent} {kind}: {err}"
            );
        }
        let result = worker(true).tick_once(Some(601000)).await.unwrap().outcome;
        assert!(
            matches!(result, Some(RunOutcome::Completed { .. })),
            "{agent} {kind}: {result:?}"
        );
        let decisions = replay_stored_decisions(store.as_ref(), "default", "review", &run).unwrap();
        assert_eq!(
            decisions
                .iter()
                .map(|d| d.kind.as_str())
                .collect::<Vec<_>>(),
            [
                "model",
                "child_admitted",
                "child_settled",
                "tool_results",
                "model",
                "terminal"
            ]
        );
        assert_eq!(decisions[2].data["status"], "completed");
        let child_id = decisions[1].data["child_run_id"].as_str().unwrap();
        let child = replay_stored_decisions(store.as_ref(), "default", "leaf", child_id).unwrap();
        assert_eq!(
            child.iter().map(|d| d.kind.as_str()).collect::<Vec<_>>(),
            ["model", "terminal"]
        );
        assert_eq!(leaf.recorded_requests().len(), 1);
        assert_eq!(model.recorded_requests().len(), 2);
    }
}

#[tokio::test]
#[ignore = "requires model checkpoints from the TypeScript and Python processes"]
async fn cross_sdk_model_replay() {
    let path = std::env::var("DS_MODEL_DB").unwrap();
    let store = Arc::new(SqliteAgentStore::open(path).unwrap());
    let trace: Vec<ModelDecision> =
        serde_json::from_slice(&std::fs::read(std::env::var("DS_MODEL_TRACE").unwrap()).unwrap())
            .unwrap();
    let run_id = &trace[0].receipt.scope.run_id;
    let turns = replay_model_decisions("default", "review", run_id, &trace, 2).unwrap();
    assert_eq!(turns[0].tool_calls[0].arguments["label"], "报告");
    assert_eq!(turns[1].content, "done");
    let provider = Arc::new(ReplayProvider::from_results([]));
    let events = Arc::new(Mutex::new(Vec::new()));
    let mut opts = AlwaysOnWorkerOptions::new(
        "review",
        store.clone(),
        Arc::new(RecordingProvider::persistent(
            provider.clone(),
            store.clone(),
        )),
    );
    let observed = events.clone();
    opts.on_event = Some(Arc::new(move |ev| observed.lock().unwrap().push(ev)));
    let worker = AlwaysOnWorker::new(opts);
    let Some(RunOutcome::Completed { output, usage, .. }) =
        worker.tick_once(Some(601000)).await.unwrap().outcome
    else {
        panic!("expected second recorded response");
    };
    assert_eq!(output, "done");
    assert_eq!(usage.total_tokens, 11);
    assert!(!worker.tick_once(Some(601000)).await.unwrap().woke);
    assert!(provider.recorded_requests().is_empty());
    let archived = replay_stored_decisions(store.as_ref(), "default", "review", run_id).unwrap();
    assert!(
        store
            .load_decision_trace("default", "review", run_id)
            .unwrap()
            .unwrap()
            .terminal
    );
    assert_eq!(
        archived.iter().map(|d| d.kind.as_str()).collect::<Vec<_>>(),
        ["model", "tool_results", "model", "terminal"]
    );
    assert_eq!(archived[0].data, json!(trace[0]));
    assert_eq!(archived[1].data["results"][0]["content"], "found");
    assert_eq!(archived[1].data["results"][0]["call_id"], "a");
    assert_eq!(archived[2].data, json!(trace[1]));
    assert_eq!(archived[3].data["output"], "done");
    assert_eq!(archived[3].data["usage"]["total_tokens"], 11);
    assert!(
        store
            .load_run_checkpoint("default", run_id)
            .unwrap()
            .is_none()
    );
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, RunEvent::ProviderReplayed { turn: 2, .. }))
    );
}

#[test]
fn request_recovery_matches_portable_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/model_requests.json")).unwrap();
    let frames = frames();
    let req = &frames[fixture["request_index"].as_u64().unwrap() as usize].request;
    let response = &frames[fixture["response_index"].as_u64().unwrap() as usize]
        .receipt
        .response;
    for case in fixture["cases"].as_array().unwrap() {
        let prepare = |saved| {
            ModelAttempt::prepare(
                serde_json::from_value(fixture["scope"].clone()).unwrap(),
                req,
                fixture["model_id"].as_str().unwrap().into(),
                None,
                serde_json::from_value(case["mode"].clone()).unwrap(),
                saved,
            )
        };
        let mut attempt = prepare(None).unwrap();
        for _ in 0..case["prior_attempts"].as_u64().unwrap() {
            let Dispatch::Send { attempt: next, .. } = attempt.dispatch(None, 0, None).unwrap()
            else {
                panic!("fixture requires a send");
            };
            assert_eq!(next.idempotency_key, attempt.idempotency_key);
            attempt = next;
        }
        let mut changed = attempt.clone();
        changed.attempts += 1;
        assert!(prepare(Some(&changed)).is_err());
        let prepared = prepare(Some(&attempt)).unwrap();
        let recovery = match case["recovery"].as_str() {
            None => None,
            Some("pending") => Some(ModelRecovery::Pending),
            Some("missing") => Some(ModelRecovery::Missing {
                idempotency_key: attempt.idempotency_key.clone(),
            }),
            Some(outcome) => Some(ModelRecovery::Completed {
                idempotency_key: if outcome == "wrong_key" {
                    "wrong".into()
                } else {
                    attempt.idempotency_key.clone()
                },
                response: response.clone(),
            }),
        };
        let result = prepared.dispatch(
            case["max_tokens"].as_u64(),
            case["total_tokens"].as_u64().unwrap_or_default(),
            recovery,
        );
        if let Some(error) = case["error"].as_str() {
            assert!(result.unwrap_err().to_string().contains(error), "{case}");
        } else {
            let action = serde_json::to_value(result.unwrap()).unwrap();
            assert_eq!(action["action"], case["action"], "{case}");
            assert_eq!(
                action["estimated_retry_tokens"],
                case["estimated_retry_tokens"]
            );
            if action["action"] == "recovered" {
                assert_eq!(action["response"], json!(response));
            }
        }
    }
}

fn saved_attempt(store: &dyn AgentStore, run: &str) -> ModelAttempt {
    let cp = store.load_run_checkpoint("default", run).unwrap().unwrap();
    let metadata = cp.snapshot.config.host_metadata.unwrap();
    assert!(metadata.get("model_decision").is_none());
    serde_json::from_value(metadata["model_attempt"].clone()).unwrap()
}

/// Reject the first sent marker. The remote operation cannot have started.
struct InterruptBeforeSend(std::sync::atomic::AtomicBool);

impl StorageCodec for InterruptBeforeSend {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        if let Ok(value) = serde_json::from_slice::<Value>(plain)
            && value["config"]["host_metadata"]["model_attempt"]["state"] == "sent"
            && self.0.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(RuntimeError::Codec("pre-dispatch interruption".into()));
        }
        Ok(plain.to_vec())
    }

    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        Ok(stored.to_vec())
    }
}

struct Service {
    mode: RecoveryMode,
    lose_first: bool,
    sends: Mutex<Vec<ModelAttempt>>,
    lookups: Mutex<Vec<ModelAttempt>>,
    pending: std::sync::atomic::AtomicBool,
}

impl Service {
    fn new(mode: RecoveryMode, lose_first: bool) -> Arc<Self> {
        Arc::new(Self {
            mode,
            lose_first,
            sends: Mutex::new(vec![]),
            lookups: Mutex::new(vec![]),
            pending: std::sync::atomic::AtomicBool::new(false),
        })
    }
}

#[async_trait]
impl LlmProvider for Service {
    fn model_id(&self) -> &str {
        "mock-v1"
    }

    fn recovery_mode(&self) -> RecoveryMode {
        self.mode
    }

    async fn complete(&self, _: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        panic!("the keyed path must never fall back to a plain call")
    }

    async fn complete_keyed(
        &self,
        req: PreparedRequest,
        attempt: &ModelAttempt,
        _: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        assert_eq!(attempt.state, ModelAttemptState::Sent);
        assert_eq!(req.turn, attempt.turn);
        self.sends.lock().unwrap().push(attempt.clone());
        if self.lose_first && attempt.attempts == 1 {
            return Err(SdkError::Provider("lost response".into()));
        }
        Ok(frames()[1].receipt.response.clone())
    }

    async fn lookup(&self, attempt: &ModelAttempt) -> Result<ModelRecovery, SdkError> {
        self.lookups.lock().unwrap().push(attempt.clone());
        if self
            .pending
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(ModelRecovery::Pending);
        }
        Ok(ModelRecovery::Completed {
            idempotency_key: attempt.idempotency_key.clone(),
            response: frames()[1].receipt.response.clone(),
        })
    }
}

#[tokio::test]
async fn prepared_can_dispatch_after_an_interruption_before_send() {
    let store = Arc::new(
        SqliteAgentStore::open_in_memory()
            .unwrap()
            .with_codec(Arc::new(InterruptBeforeSend(true.into()))),
    );
    let run = enqueue(store.as_ref());
    let model = Service::new(RecoveryMode::Reconcile, false);
    let worker = || {
        AlwaysOnWorker::new(AlwaysOnWorkerOptions::new(
            "review",
            store.clone(),
            model.clone(),
        ))
    };
    let err = worker().tick_once(Some(1000)).await.err().unwrap();
    assert!(err.to_string().contains("pre-dispatch interruption"));
    assert!(model.sends.lock().unwrap().is_empty());
    // A prepared request is not saved on its own, so nothing marks it as possibly sent.
    let cp = store.load_run_checkpoint("default", &run).unwrap();
    assert!(cp.is_none_or(|cp| {
        cp.snapshot
            .config
            .host_metadata
            .is_none_or(|m| m.get("model_attempt").is_none())
    }));
    assert!(matches!(
        worker().tick_once(Some(301000)).await.unwrap().outcome,
        Some(RunOutcome::Completed { .. })
    ));
    assert!(model.lookups.lock().unwrap().is_empty());
    let sent = model.sends.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].attempts, 1);
}

#[tokio::test]
async fn sent_retries_preserve_identity_and_require_keyed_confirmation() {
    for mode in [
        RecoveryMode::Idempotent,
        RecoveryMode::Lookup,
        RecoveryMode::Reconcile,
    ] {
        let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
        let run = enqueue(store.as_ref());
        let service = Service::new(mode, true);
        service
            .pending
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let worker = || {
            let provider = RecordingProvider::new(service.clone(), |_| Ok(()));
            AlwaysOnWorker::new(AlwaysOnWorkerOptions::new(
                "review",
                store.clone(),
                Arc::new(provider),
            ))
        };
        let err = worker().tick_once(Some(1000)).await.err().unwrap();
        assert!(err.to_string().contains("lost response"));
        let first = saved_attempt(store.as_ref(), &run);
        assert_eq!(first.state, ModelAttemptState::Sent);
        assert_eq!(first.attempts, 1);
        assert_eq!(service.sends.lock().unwrap().as_slice(), &[first.clone()]);
        if mode != RecoveryMode::Idempotent {
            let err = worker().tick_once(Some(301000)).await.err().unwrap();
            assert!(err.to_string().contains("model_request_pending"));
            assert_eq!(saved_attempt(store.as_ref(), &run), first);
        }
        let Some(RunOutcome::Completed { usage, output, .. }) =
            worker().tick_once(Some(601000)).await.unwrap().outcome
        else {
            panic!("expected recovered decision")
        };
        assert_eq!(output, "done");
        assert_eq!(usage.total_tokens, 7);
        let sent = service.sends.lock().unwrap();
        let lookups = service.lookups.lock().unwrap();
        if mode == RecoveryMode::Idempotent {
            assert_eq!(sent.len(), 2);
            assert_eq!(sent[1].idempotency_key, first.idempotency_key);
            assert_eq!(sent[1].attempts, 2);
            assert!(lookups.is_empty());
        } else {
            assert_eq!(sent.len(), 1);
            assert_eq!(*lookups, vec![first.clone(), first]);
        }
    }
}

#[tokio::test]
async fn resend_estimates_previous_prompts_once_across_a_lost_receipt_ack() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let run = enqueue(store.as_ref());
    let provider = Arc::new(ReplayProvider::new([
        ReplayTurn::from_fn(|_| Err(SdkError::Other("interrupted".into()))),
        ReplayTurn::from_fn(|_| Err(SdkError::Other("interrupted".into()))),
        ReplayTurn::Static(frames()[1].receipt.response.clone()),
    ]));
    let charges = Arc::new(Mutex::new(Vec::new()));
    let worker = |fail| {
        let wrapped = RecordingProvider::new(provider.clone(), move |_| {
            if fail {
                Err(SdkError::Other("lost receipt".into()))
            } else {
                Ok(())
            }
        });
        let mut opts = AlwaysOnWorkerOptions::new("review", store.clone(), Arc::new(wrapped));
        let events = charges.clone();
        opts.on_event = Some(Arc::new(move |e| {
            if let RunEvent::ProviderCalled {
                estimated_retry_tokens,
                ..
            } = e
            {
                events
                    .lock()
                    .unwrap()
                    .push(estimated_retry_tokens.unwrap_or_default());
            }
        }));
        AlwaysOnWorker::new(opts)
    };
    for time in [1000, 301000] {
        assert!(
            worker(false)
                .tick_once(Some(time))
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("interrupted")
        );
    }
    let pending = saved_attempt(store.as_ref(), &run);
    assert_eq!(pending.attempts, 2);
    let estimated = pending.estimated_tokens;
    assert!(
        worker(true)
            .tick_once(Some(601000))
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("lost receipt")
    );
    let Some(RunOutcome::Completed { usage, .. }) =
        worker(false).tick_once(Some(901000)).await.unwrap().outcome
    else {
        panic!("expected replay")
    };
    assert_eq!(usage.input_tokens, 5 + 2 * u64::from(estimated));
    assert_eq!(usage.total_tokens, 7 + 2 * u64::from(estimated));
    assert_eq!(*charges.lock().unwrap(), vec![0, estimated, estimated * 2]);
    assert_eq!(provider.recorded_requests().len(), 3);
}

#[tokio::test]
#[ignore = "requires an outstanding second request from the TypeScript and Python processes"]
async fn cross_sdk_request_recovery() {
    let store = Arc::new(SqliteAgentStore::open(std::env::var("DS_REQUEST_DB").unwrap()).unwrap());
    let run = std::fs::read_to_string(std::env::var("DS_REQUEST_RUN").unwrap()).unwrap();
    let pending = saved_attempt(store.as_ref(), run.trim());
    assert_eq!(pending.turn, 2);
    assert_eq!(pending.attempts, 1);
    assert_eq!(pending.state, ModelAttemptState::Sent);
    let service = Service::new(RecoveryMode::Lookup, false);
    let mut opts = AlwaysOnWorkerOptions::new("review", store.clone(), service.clone());
    opts.tools = vec![fn_tool(
        "lookup",
        "Read",
        json!({"type":"object","properties":{}}),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_, _| async { panic!("the first decision was already executed by Python") },
    )];
    let worker = AlwaysOnWorker::new(opts);
    let Some(RunOutcome::Completed {
        run_id,
        output,
        usage,
    }) = worker.tick_once(Some(601000)).await.unwrap().outcome
    else {
        panic!("expected recovered response")
    };
    assert_eq!(run_id, run.trim());
    assert_eq!(output, "done");
    assert_eq!(usage.total_tokens, 11);
    assert!(service.sends.lock().unwrap().is_empty());
    assert_eq!(*service.lookups.lock().unwrap(), vec![pending]);
    assert!(
        store
            .load_run_checkpoint("default", &run_id)
            .unwrap()
            .is_none()
    );
    assert!(!worker.tick_once(Some(901000)).await.unwrap().woke);
}

#[tokio::test]
async fn ordinary_model_can_wait_for_read_only_reconciliation() {
    struct Plain(std::sync::atomic::AtomicUsize);
    #[async_trait]
    impl LlmProvider for Plain {
        fn model_id(&self) -> &str {
            "mock-v1"
        }
        async fn complete(&self, _: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err(SdkError::Provider("lost response".into()))
        }
    }

    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let run = enqueue(store.as_ref());
    let plain = Arc::new(Plain(0.into()));
    let worker = |model| {
        AlwaysOnWorker::new(AlwaysOnWorkerOptions::new(
            "review",
            store.clone(),
            Arc::new(model),
        ))
    };
    let policy = || ds_sdk::RecoveryProvider::reconcile(plain.clone());
    let err = worker(policy()).tick_once(Some(1000)).await.err().unwrap();
    assert!(err.to_string().contains("lost response"));
    let err = worker(policy())
        .tick_once(Some(301000))
        .await
        .err()
        .unwrap();
    assert!(err.to_string().contains("model_request_pending"));
    let err = worker(ds_sdk::RecoveryProvider::resend(plain.clone()))
        .tick_once(Some(601000))
        .await
        .err()
        .unwrap();
    assert!(err.to_string().contains("model_attempt_mismatch"));
    let saved = saved_attempt(store.as_ref(), &run);
    let provider = policy().with_lookup(move |attempt| {
        assert_eq!(attempt, saved);
        async move {
            Ok(ModelRecovery::Completed {
                idempotency_key: attempt.idempotency_key,
                response: frames()[1].receipt.response.clone(),
            })
        }
    });
    let tick = worker(provider).tick_once(Some(901000)).await.unwrap();
    assert!(matches!(tick.outcome,Some(RunOutcome::Completed{output,..}) if output=="done"));
    assert_eq!(plain.0.load(std::sync::atomic::Ordering::SeqCst), 1);
}
