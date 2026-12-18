//! Model recovery never needs a live provider for an already committed turn.
use std::sync::{Arc, Mutex};

use ds_runtime::{AgentStore, PushInboxCmd};
use ds_sdk::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, ModelDecision, RecordingProvider, ReplayProvider,
    RunEvent, RunOutcome, SdkError, replay_model_decisions,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::json;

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

#[tokio::test]
async fn recover_after_model_receipt_before_completion() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    store
        .push_inbox(
            serde_json::from_value::<PushInboxCmd>(json!({
                "tenant_id":"default","agent_id":"review","source":"user","kind":"event",
                "priority":50,"payload_json":{"goal":"Read"},"now_ms":1000,"available_at_ms":1000,
            }))
            .unwrap(),
        )
        .unwrap();
    let model = Arc::new(ReplayProvider::from_results([frames()[1]
        .receipt
        .response
        .clone()]));
    let trace = Arc::new(Mutex::new(Vec::new()));
    let run = |fail| {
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
            Arc::new(provider),
        ))
    };
    let failure = run(true).tick_once(Some(1000)).await.err().unwrap();
    assert!(failure.to_string().contains("lost ack"));
    let Some(RunOutcome::Completed {
        run_id,
        output,
        usage,
    }) = run(false).tick_once(Some(301000)).await.unwrap().outcome
    else {
        panic!("expected committed model response")
    };
    assert_eq!(output, "done");
    assert_eq!(usage.total_tokens, 7);
    assert_eq!(model.recorded_requests().len(), 1);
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
    let mut opts = AlwaysOnWorkerOptions::new("review", store.clone(), provider.clone());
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
