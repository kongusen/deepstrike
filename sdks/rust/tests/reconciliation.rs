//! Verified external outcomes survive crashes and retries without another tool request.
use std::sync::{Arc, Mutex};

use ds_kernel::{ProviderTurnResult, ToolCall, TurnMessage};
use ds_runtime::{
    AgentStore, BeginToolEffectCmd, ListToolEffectsCmd, ToolEffectRecord, ToolEffectStatus,
};
use ds_sdk::advanced::{ExternalReceipt, list_unresolved_tool_effects, reconcile_tool_effect};
use ds_sdk::{
    AgentSpec, ReplayProvider, RunAgentOptions, SdkError, SideEffect, ToolError, TrustTier,
    fn_tool, run_agent,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/reconciliation_cases.json")).unwrap()
}

async fn run(
    store: Arc<SqliteAgentStore>,
    sent: Arc<Mutex<Vec<String>>>,
    args: Value,
) -> Result<(String, bool), SdkError> {
    let provider = Arc::new(ReplayProvider::from_results([
        ProviderTurnResult {
            content: String::new(),
            tool_calls: vec![ToolCall {
                id: "publish-1".into(),
                name: "publish".into(),
                arguments: args,
            }],
            usage: None,
            replay_envelope: None,
        },
        ProviderTurnResult {
            content: "done".into(),
            tool_calls: vec![],
            usage: None,
            replay_envelope: None,
        },
    ]));
    let publish = fn_tool(
        "publish",
        "Publish",
        json!({"type":"object"}),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |_, ctx| {
            sent.lock().unwrap().push(ctx.idempotency_key.unwrap());
            async {
                Err(ToolError::new("lost response")
                    .with_code("effect_outcome_unknown")
                    .into())
            }
        },
    );
    run_agent(
        &AgentSpec::new("publisher", provider.clone()).with_tools([publish]),
        "publish",
        RunAgentOptions {
            tenant_id: "alpha".into(),
            run_id: Some("order/中文".into()),
            store: Some(store),
            now_fn: Arc::new(|| 100),
            ..Default::default()
        },
    )
    .await?;
    Ok(provider.recorded_requests()[1]
        .turns
        .iter()
        .find_map(|turn| {
            if let TurnMessage::Tool {
                content, is_error, ..
            } = turn
            {
                Some((content.clone(), *is_error))
            } else {
                None
            }
        })
        .unwrap())
}

fn patched(mut original: Value, patch: &Value) -> Value {
    if let Some(fields) = patch.as_object() {
        original.as_object_mut().unwrap().extend(fields.clone());
    }
    original
}

#[tokio::test]
async fn only_verified_receipts_close_an_irreversible_intent() {
    let f = fixture();
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let sent = Arc::new(Mutex::new(vec![]));
    let (text, failed) = run(store.clone(), sent.clone(), f["arguments"].clone())
        .await
        .unwrap();
    assert!(failed && text.contains("EFFECT_OUTCOME_UNKNOWN"));
    let entries = || list_unresolved_tool_effects(store.as_ref(), "alpha", None, 10).unwrap();
    let intent: ToolEffectRecord = serde_json::from_value(f["intent"].clone()).unwrap();
    assert_eq!(entries(), [intent.clone()]);
    let changed: BeginToolEffectCmd = serde_json::from_value(patched(
        f["intent"].clone(),
        &json!({"args_sha256":f["legacy"]["rust"], "now_ms":100}),
    ))
    .unwrap();
    let error = store
        .begin_tool_effect_with_legacy(changed, Some(intent.args_sha256.clone()))
        .unwrap_err();
    assert!(error.to_string().contains("identity mismatch"));
    let result = reconcile_tool_effect(
        store.as_ref(),
        &intent,
        |q| {
            assert_eq!(q.idempotency_key, sent.lock().unwrap()[0]);
            async { Ok(ExternalReceipt::Pending) }
        },
        101,
    )
    .await
    .unwrap();
    assert_eq!(result, None);
    for case in f["invalid"].as_array().unwrap() {
        let changed =
            serde_json::from_value(patched(f["intent"].clone(), &case["intent"])).unwrap();
        let receipt =
            serde_json::from_value(patched(f["receipt"].clone(), &case["receipt"])).unwrap();
        let error = reconcile_tool_effect(store.as_ref(), &changed, |_| async { Ok(receipt) }, 102)
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains(case["error"].as_str().unwrap()),
            "{case}: {error}"
        );
    }
    assert_eq!(entries(), [intent.clone()]);
    for now in [200, 300] {
        let status = reconcile_tool_effect(
            store.as_ref(),
            &intent,
            |_| async { Ok(serde_json::from_value(f["receipt"].clone())?) },
            now,
        )
        .await
        .unwrap();
        assert_eq!(status, Some(ToolEffectStatus::Committed));
    }
    assert!(entries().is_empty());
    for patch in [
        json!({"outcome":"failed"}),
        json!({"content":"other"}),
        json!({"receipt_id":"other"}),
    ] {
        let err = reconcile_tool_effect(
            store.as_ref(),
            &intent,
            |_| async {
                Ok(serde_json::from_value(patched(
                    f["receipt"].clone(),
                    &patch,
                ))?)
            },
            301,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("conflicting external receipt"));
    }
    let row = store
        .list_tool_effects(ListToolEffectsCmd {
            tenant_id: "alpha".into(),
            run_id: None,
            status: None,
            limit: 1,
        })
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(row.updated_at_ms, 200);
    assert_eq!(
        row.result_envelope_json.unwrap()["ds_reconciliation"]["receipt_id"],
        f["receipt"]["receipt_id"]
    );
    let replay = run(store.clone(), sent.clone(), f["arguments"].clone())
        .await
        .unwrap();
    assert_eq!(replay, ("published ✓".into(), false));
    let err = run(store, sent.clone(), json!({"qty":2}))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("identity mismatch"));
    assert_eq!(
        *sent.lock().unwrap(),
        [f["receipt"]["idempotency_key"].as_str().unwrap()]
    );
}

#[tokio::test]
async fn legacy_rust_root_digests_replay_verified_failures() {
    let f = fixture();
    let path = std::env::temp_dir().join(format!("ds-legacy-{}.sqlite", uuid::Uuid::new_v4()));
    let before = SqliteAgentStore::open(&path).unwrap();
    let cmd: BeginToolEffectCmd = serde_json::from_value(patched(
        f["intent"].clone(),
        &json!({"args_sha256":f["legacy"]["rust"], "now_ms":100}),
    ))
    .unwrap();
    before.begin_tool_effect(cmd).unwrap();
    drop(before);
    ds_store_sqlite::sqlite_ffi::SqliteConn::open(path.to_str().unwrap())
        .unwrap()
        .execute_batch("ALTER TABLE tool_effect_journal DROP COLUMN args_version")
        .unwrap();
    let store = Arc::new(SqliteAgentStore::open(&path).unwrap());
    let old = list_unresolved_tool_effects(store.as_ref(), "alpha", None, 1)
        .unwrap()
        .pop()
        .unwrap();
    let status = reconcile_tool_effect(
        store.as_ref(),
        &old,
        |q| async move {
            Ok(ExternalReceipt::Failed {
                idempotency_key: q.idempotency_key,
                receipt_id: "provider:3".into(),
                content: "declined".into(),
            })
        },
        200,
    )
    .await
    .unwrap();
    assert_eq!(status, Some(ToolEffectStatus::Failed));
    let sent = Arc::new(Mutex::new(vec![]));
    let result = run(store, sent.clone(), f["arguments"].clone())
        .await
        .unwrap();
    assert_eq!(result, ("declined".into(), true));
    assert!(sent.lock().unwrap().is_empty());
    std::fs::remove_file(path).unwrap();
}

#[tokio::test]
#[ignore = "requires DS_EFFECT_DB from the TypeScript and Python stages"]
async fn cross_sdk_reconciliation() {
    let store = Arc::new(SqliteAgentStore::open(std::env::var("DS_EFFECT_DB").unwrap()).unwrap());
    let sent = Arc::new(Mutex::new(vec![]));
    let replay = run(store, sent.clone(), fixture()["arguments"].clone())
        .await
        .unwrap();
    assert_eq!(replay, ("published ✓".into(), false));
    assert!(sent.lock().unwrap().is_empty());
}
