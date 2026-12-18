use ds_runtime::rpc::{Binding, Input};
use ds_runtime::{AgentStore, OutboxPolicy, RenewLeaseCmd, RuntimeError, StorageCodec};
use ds_store_sqlite::{SqliteAgentStore, sqlite_ffi::SqliteConn};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Barrier;

struct Database(PathBuf);

impl Database {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("ds-rpc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir.join("db.sqlite"))
    }

    fn open(&self) -> SqliteAgentStore {
        SqliteAgentStore::open(&self.0).unwrap()
    }

    fn sql(&self, sql: &str) {
        SqliteConn::open(self.0.to_str().unwrap())
            .unwrap()
            .execute_batch(sql)
            .unwrap();
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
    }
}

fn request(method: &str, key: &str, body: Value) -> Input {
    Input {
        method: method.into(),
        binding: Some(Binding {
            tenant_id: Some("t".into()),
            key: key.into(),
            body,
        }),
    }
}

fn audit(n: u64) -> Input {
    request(
        "appendAudit",
        "one",
        json!({
            "tenant_id":"t", "agent_id":"a", "ts_ms":50,
            "category":"test", "kind":"receipt", "payload_json":{"n":n, "message":"你好"},
        }),
    )
}

#[test]
fn independent_connections_commit_one_mutation_and_replay_after_restart() {
    let db = Database::new();
    let stores: Vec<_> = (0..8).map(|_| db.open()).collect();
    let start = Barrier::new(stores.len());
    std::thread::scope(|scope| {
        for store in &stores {
            scope.spawn(|| {
                start.wait();
                assert_eq!(store.rpc_once(audit(1)).unwrap(), json!({"result":1}));
            });
        }
    });
    drop(stores);
    let after_restart = db.open();
    assert_eq!(
        after_restart.rpc_once(audit(1)).unwrap(),
        json!({"result":1})
    );
    assert_eq!(
        after_restart.rpc_once(audit(2)).unwrap(),
        json!({"error":"idempotency_conflict"})
    );
    assert_eq!(after_restart.list_audit("t", "a", 0, 10).unwrap().len(), 1);
}

#[test]
fn receipt_failure_rolls_back_the_command_and_releases_the_connection() {
    let db = Database::new();
    let store = db.open();
    db.sql(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON rpc_receipts
            BEGIN SELECT RAISE(ABORT, 'interrupted receipt'); END;",
    );
    assert!(
        store
            .rpc_once(audit(1))
            .unwrap_err()
            .to_string()
            .contains("interrupted receipt")
    );
    assert!(db.open().list_audit("t", "a", 0, 10).unwrap().is_empty());
    db.sql("DROP TRIGGER fail_receipt;");
    assert_eq!(store.rpc_once(audit(2)).unwrap(), json!({"result":1}));
    assert_eq!(
        db.open().list_audit("t", "a", 0, 10).unwrap()[0].payload_json["n"],
        2
    );
}

#[test]
fn older_database_keeps_its_history_and_receipts_use_the_configured_codec() {
    struct Tagged;
    impl StorageCodec for Tagged {
        fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
            Ok([b"encoded:".as_slice(), plain].concat())
        }
        fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
            stored
                .strip_prefix(b"encoded:")
                .map(Vec::from)
                .ok_or_else(|| RuntimeError::Codec("expected encoded receipt".into()))
        }
    }

    let db = Database::new();
    db.sql(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
         INSERT INTO schema_migrations VALUES(6, 0);
         CREATE TABLE audit_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, agent_id TEXT,
            run_id TEXT, group_id TEXT, ts INTEGER, category TEXT, kind TEXT, payload_json TEXT);
         INSERT INTO audit_events VALUES(42,'t','a',NULL,NULL,0,'history','existing','{}');",
    );
    let open = || db.open().with_codec(std::sync::Arc::new(Tagged));
    assert_eq!(open().rpc_once(audit(1)).unwrap(), json!({"result":43}));
    // A service with the wrong codec must fail safely, without dispatch.
    assert!(db.open().rpc_once(audit(1)).is_err());
    assert_eq!(open().rpc_once(audit(1)).unwrap(), json!({"result":43}));
    let audit = open().list_audit("t", "a", 0, 10).unwrap();
    assert_eq!(audit.len(), 2);
    assert_eq!(audit[0].kind, "existing");
}

fn event(key: &str) -> Input {
    request(
        "pushInbox",
        key,
        json!({
            "tenant_id":"t","agent_id":"a","now_ms":1,"available_at_ms":1,
            "source":"user","kind":"message","payload_json":{"goal":key},"coalesce_key":"batch",
        }),
    )
}

fn claim(key: &str) -> Input {
    request(
        "claimNextReadyWakeup",
        key,
        json!({
            "tenant_id":"t","agent_ids":["a"],"worker_id":"w","now_ms":1,"lease_ms":60_000,
        }),
    )
}

#[test]
fn automatic_empty_polls_leave_no_receipt_and_partial_ack_fences_the_batch() {
    let db = Database::new();
    let a = db.open();
    let b = db.open();
    let key = "ds-retry-v1:transport";
    for id in [key, "explicit"] {
        assert_eq!(a.rpc_once(claim(id)).unwrap(), json!({"result":null}));
    }
    a.rpc_once(event("first")).unwrap();
    a.rpc_once(event("second")).unwrap();
    assert_eq!(
        b.rpc_once(claim("explicit")).unwrap(),
        json!({"result":null})
    );
    let result = a.rpc_once(claim(key)).unwrap();
    assert_eq!(result["result"]["coalesced_count"], 2);
    assert_eq!(b.rpc_once(claim(key)).unwrap(), result);
    let ack = || {
        request(
            "ackWakeup",
            "ack",
            json!({
                "lease": result["result"]["lease"],
                "event_ids":[result["result"]["coalesced_items"][0]["id"]],
                "release_lease":false,"now_ms":2,
            }),
        )
    };
    assert_eq!(a.rpc_once(ack()).unwrap(), json!({"result":null}));
    assert_eq!(
        b.rpc_once(claim(key)).unwrap(),
        json!({"error":"stale_lease"})
    );
    assert_eq!(b.rpc_once(ack()).unwrap(), json!({"result":null}));
}

#[test]
fn renewal_does_not_extend_the_original_rpc_capability() {
    let db = Database::new();
    let a = db.open();
    a.rpc_once(event("one")).unwrap();
    let result = a.rpc_once(claim("claim")).unwrap();
    let lease = serde_json::from_value(result["result"]["lease"].clone()).unwrap();
    a.renew_lease(RenewLeaseCmd {
        lease,
        extend_ms: 300_000,
        now_ms: 3,
    })
    .unwrap();
    db.sql("UPDATE rpc_receipts SET created_at_ms = created_at_ms - 62000");
    assert_eq!(
        db.open().rpc_once(claim("claim")).unwrap(),
        json!({"error":"stale_lease"})
    );
}

#[test]
fn outbox_delivery_cannot_be_claimed_twice_with_the_same_key() {
    let db = Database::new();
    let store = db.open();
    store
        .rpc_once(request(
            "enqueueOutbox",
            "enqueue",
            json!({
                "tenant_id":"t","agent_id":"a","channel":"notify","priority":"high",
                "subject":"test","body":"once","now_ms":1,"policy":OutboxPolicy::default(),
            }),
        ))
        .unwrap();
    let delivery = || {
        request(
            "claimDueOutbox",
            "delivery",
            json!({
                "tenant_id":"t","agent_id":"a","limit":1,"now_ms":2,
            }),
        )
    };
    assert_eq!(
        store.rpc_once(delivery()).unwrap()["result"][0]["body"],
        "once"
    );
    assert_eq!(
        db.open().rpc_once(delivery()).unwrap(),
        json!({"error":"claim_replayed"})
    );
}
