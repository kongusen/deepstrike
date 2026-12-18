#![cfg(feature = "sqlite")]

use ds_sdk::ds_runtime::{AgentStore, rpc::Input};
use ds_sdk::ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};

#[test]
#[ignore = "requires DS_RPC_TEST_DB from scripts/test-rpc-recovery.sh"]
fn cross_sdk_receipts() {
    let store = SqliteAgentStore::open(std::env::var("DS_RPC_TEST_DB").unwrap()).unwrap();
    let post = |method: &str, body: Value| {
        let input: Input = serde_json::from_value(json!({
            "method":method,"binding":{"tenant_id":"team","key":"task-1","body":body}
        }))
        .unwrap();
        store.rpc_once(input).unwrap()
    };
    let mut audit = json!({
        "agent_id":"ops","tenant_id":"team","category":"test","kind":"created","ts_ms":50,
        "payload_json":{"label":"报告","weight":0.125,"count":1},
    });
    assert_eq!(post("appendAudit", audit.clone()), json!({"result":1}));
    audit["payload_json"]["count"] = json!(2);
    assert_eq!(
        post("appendAudit", audit),
        json!({"error":"idempotency_conflict"})
    );
    assert_eq!(store.list_audit("team", "ops", 0, 10).unwrap().len(), 1);
    let claim = || {
        post(
            "claimNextWakeup",
            json!({
                "agent_id":"ops","tenant_id":"team","now_ms":51,"lease_ms":600_000,"worker_id":"worker",
            }),
        )
    };
    let batch = claim()["result"].take();
    assert_eq!(batch["primary"]["attempts"], 1);
    let ack = || {
        post(
            "ackWakeup",
            json!({
                "lease":batch["lease"],"event_ids":[batch["primary"]["id"]],"release_lease":true,"now_ms":52,
            }),
        )
    };
    assert_eq!(ack(), json!({"result":null}));
    assert_eq!(ack(), json!({"result":null}));
    assert_eq!(claim(), json!({"error":"stale_lease"}));
    let next = store.claim_next_wakeup(serde_json::from_value(json!({
        "agent_id":"ops","tenant_id":"team","now_ms":53,"lease_ms":600_000,"worker_id":"other",
    })).unwrap()).unwrap();
    assert!(next.is_none(), "the original request must create one event");
}
