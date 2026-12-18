use ds_kernel::{ProviderTurnResult, ToolCall, TurnMessage};
use ds_sdk::{
    AgentSpec, ReplayProvider, RunAgentOptions, SdkError, SideEffect, TrustTier, fn_tool, run_agent,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::Value;
use std::sync::{Arc, Mutex};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/business_effects.json")).unwrap()
}

async fn refund(
    store: Arc<SqliteAgentStore>,
    run_id: &str,
    args: Value,
    sent: Arc<Mutex<Vec<String>>>,
) -> Result<String, SdkError> {
    let model = Arc::new(ReplayProvider::from_results([
        ProviderTurnResult {
            content: String::new(),
            usage: None,
            replay_envelope: None,
            tool_calls: vec![ToolCall {
                id: run_id.into(),
                name: "refund".into(),
                arguments: args,
            }],
        },
        ProviderTurnResult {
            content: "done".into(),
            tool_calls: vec![],
            usage: None,
            replay_envelope: None,
        },
    ]));
    let tool = fn_tool(
        "refund",
        "Refund",
        serde_json::json!({}),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_, ctx| {
            sent.lock().unwrap().push(ctx.idempotency_key.unwrap());
            async { Ok("refunded ✓".into()) }
        },
    )
    .with_business_key(|a| format!("refund:{}", a["order"].as_str().unwrap()));
    run_agent(
        &AgentSpec::new("billing", model.clone()).with_tools([tool]),
        "refund",
        RunAgentOptions {
            tenant_id: "alpha".into(),
            run_id: Some(run_id.into()),
            store: Some(store),
            ..Default::default()
        },
    )
    .await?;
    Ok(model.recorded_requests()[1]
        .turns
        .iter()
        .find_map(|t| match t {
            TurnMessage::Tool {
                call_id, content, ..
            } if call_id == run_id => Some(content.clone()),
            _ => None,
        })
        .unwrap())
}

#[tokio::test]
async fn new_call_reuses_business_intent_but_rejects_new_amount() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let sent = Arc::new(Mutex::new(vec![]));
    let f = fixture();
    for run in ["a", "b"] {
        assert_eq!(
            refund(store.clone(), run, f["arguments"].clone(), sent.clone())
                .await
                .unwrap(),
            f["receipt"]["content"]
        );
    }
    let err = refund(store, "c", f["conflict"].clone(), sent.clone())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("business_key_conflict"));
    assert_eq!(
        sent.lock().unwrap().as_slice(),
        &[f["receipt"]["idempotency_key"].as_str().unwrap()]
    );
}

#[tokio::test]
#[ignore = "requires the TypeScript intent and Python reconciliation"]
async fn cross_sdk_business_effect() {
    let store = Arc::new(SqliteAgentStore::open(std::env::var("DS_BUSINESS_DB").unwrap()).unwrap());
    let sent = Arc::new(Mutex::new(vec![]));
    let f = fixture();
    let result = refund(store, "rust", f["arguments"].clone(), sent.clone())
        .await
        .unwrap();
    assert_eq!(result, f["receipt"]["content"]);
    assert!(sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn failed_original_replays_its_failure_for_the_same_business_key() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let f = fixture();
    let mut results = Vec::new();
    for run in ["a", "b"] {
        let model = Arc::new(ReplayProvider::from_results([
            ProviderTurnResult {
                content: String::new(),
                usage: None,
                replay_envelope: None,
                tool_calls: vec![ToolCall {
                    id: run.into(),
                    name: "refund".into(),
                    arguments: f["arguments"].clone(),
                }],
            },
            ProviderTurnResult {
                content: "done".into(),
                tool_calls: vec![],
                usage: None,
                replay_envelope: None,
            },
        ]));
        let log = calls.clone();
        let tool = fn_tool(
            "refund",
            "Refund",
            serde_json::json!({}),
            TrustTier::HostTrusted,
            SideEffect::WriteIrreversible,
            move |_, ctx| {
                log.lock().unwrap().push(ctx.run_id.clone());
                async { Err("card_declined: card declined".to_string()) }
            },
        )
        .with_business_key(|a| format!("refund:{}", a["order"].as_str().unwrap()));
        run_agent(
            &AgentSpec::new("billing", model.clone()).with_tools([tool]),
            "refund",
            RunAgentOptions {
                tenant_id: "alpha".into(),
                run_id: Some(run.into()),
                store: Some(store.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let result = model.recorded_requests()[1]
            .turns
            .iter()
            .find_map(|t| match t {
                TurnMessage::Tool {
                    content, is_error, ..
                } => Some((content.clone(), *is_error)),
                _ => None,
            })
            .unwrap();
        results.push(result);
    }
    assert_eq!(calls.lock().unwrap().as_slice(), &["a"]);
    assert!(results[0].1 && results[1].1);
    assert_eq!(results[0].0, results[1].0);
    assert!(results[0].0.contains("card_declined"));
}

#[test]
#[should_panic(expected = "business_key_requires_write_irreversible: refund")]
fn business_key_requires_an_irreversible_tool() {
    let _ = fn_tool(
        "refund",
        "Refund",
        serde_json::json!({}),
        TrustTier::HostTrusted,
        SideEffect::WriteReversible,
        |_, _| async { Ok(String::new()) },
    )
    .with_business_key(|_| "x".into());
}
