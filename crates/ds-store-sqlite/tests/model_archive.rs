use ds_runtime::{
    AgentStore, RuntimeError, StorageCodec,
    model::{Decision, Receipt},
    model_archive::{DecisionEvent, DecisionTrace},
};
use ds_store_sqlite::{SqliteAgentStore, sqlite_ffi::SqliteConn};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Barrier};

fn event(kind: &str, data: Value) -> DecisionEvent {
    DecisionEvent {
        tenant_id: "default".into(),
        agent_id: "review".into(),
        run_id: "trace".into(),
        kind: kind.into(),
        data,
    }
}
fn frames() -> Vec<Value> {
    serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap()
}
fn model(i: usize) -> DecisionEvent {
    event("model", frames()[i].take())
}

fn tools(id: &str) -> DecisionEvent {
    event(
        "tool_results",
        json!({"effect_id":id,"results":[
            {"kind":"inline","call_id":"a","content":"found","is_error":false}
        ]}),
    )
}

fn approval(ok: bool) -> DecisionEvent {
    event(
        "approval",
        json!({
            "suspension_id":"parked",
            "kind":{"kind":"approval","requests":[{
                "call_id":"a","tool_name":"lookup","arguments_json":{"n":0.125,"label":"报告"},"policy_reason":"ask"
            }]},
            "resolution":{"kind":"approval","decisions":[{"call_id":"a","approved":ok,"responder":"host"}]}
        }),
    )
}

fn terminal() -> DecisionEvent {
    event(
        "terminal",
        json!({
            "status":"completed","output":"done","usage":{
                "input_tokens":8,"output_tokens":3,"total_tokens":11,"turns_used":2,"cache_read_tokens":0,
                "cache_write_tokens":0,"kernel_text_tokens":16,"started_at_ms":50,"elapsed_ms":500
            }
        }),
    )
}

fn load(store: &dyn AgentStore) -> Result<Option<DecisionTrace>, RuntimeError> {
    store.load_decision_trace("default", "review", "trace")
}

#[test]
fn decision_replay_checks_the_whole_history_and_its_independent_head() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    assert!(load(&store).unwrap().is_none());
    let mandate = event(
        "mandate",
        json!({
            "mandate_id":"review-order","version":5,"terms_digest":"a".repeat(64),"governance":{"default_action":"defer"}
        }),
    );
    let admitted = event(
        "child_admitted",
        json!({"child_run_id":"c1","parent_call_id":"a","agent_id":"analyst","token_grant":100}),
    );
    let settled = event(
        "child_settled",
        json!({"child_run_id":"c1","agent_id":"analyst","status":"completed","tokens_used":9,"output":"done"}),
    );
    assert!(store.append_decision(settled.clone()).is_err());
    assert!(store.append_decision(model(1)).is_err());
    let mut wrong_scope = model(0);
    wrong_scope.tenant_id = "other".into();
    assert!(store.append_decision(wrong_scope).is_err());
    store.append_decision(mandate.clone()).unwrap();
    store.append_decision(model(0)).unwrap();
    let mut wrong = approval(true);
    wrong.data["kind"]["requests"][0]["arguments_json"]["n"] = json!(0.25);
    assert!(store.append_decision(wrong).is_err());
    store.append_decision(approval(true)).unwrap();
    assert!(store.append_decision(approval(false)).is_err());
    let mut orphan = admitted.clone();
    orphan.data["parent_call_id"] = json!("missing");
    assert!(store.append_decision(orphan).is_err());
    store.append_decision(admitted.clone()).unwrap();
    let mut duplicate = admitted;
    duplicate.data["child_run_id"] = json!("c2");
    assert!(store.append_decision(duplicate).is_err());
    let mut other = settled.clone();
    other.data["agent_id"] = json!("other");
    assert!(store.append_decision(other).is_err());
    store.append_decision(settled).unwrap();
    store.append_decision(tools("eff-2")).unwrap();
    assert!(store.append_decision(tools("unknown")).is_err());
    store.append_decision(model(1)).unwrap();
    assert!(!load(&store).unwrap().unwrap().terminal);
    store.append_decision(terminal()).unwrap();
    let mut changed_time = terminal();
    changed_time.data["usage"]["elapsed_ms"] = json!(9000);
    store.append_decision(changed_time).unwrap();
    store.append_decision(mandate).unwrap();
    store.append_decision(model(0)).unwrap();
    let mut conflict = terminal();
    conflict.data["output"] = json!("replaced");
    assert!(store.append_decision(conflict).is_err());
    assert!(
        store
            .append_decision(event(
                "child_admitted",
                json!({"child_run_id":"late","agent_id":"analyst"})
            ))
            .is_err()
    );
    let trace = load(&store).unwrap().unwrap();
    assert!(trace.terminal);
    assert_eq!(trace.count, 8);
    assert!(
        store
            .load_decision_trace("other", "review", "trace")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .load_decision_trace("default", "other", "trace")
            .unwrap()
            .is_none()
    );
    assert!(trace.archive("other", "review", "trace").is_err());
    let check = |t: &DecisionTrace| t.archive("default", "review", "trace").map(|a| a.events);
    let events = check(&trace).unwrap();
    assert_eq!(events.len(), 8);
    assert_eq!(events.last().unwrap().data["usage"]["elapsed_ms"], 0);
    let mut tampered = trace.clone();
    tampered.events[0].event.data["version"] = json!(6);
    assert!(check(&tampered).is_err());
    let mut tampered = trace.clone();
    tampered.events.swap(3, 4);
    assert!(check(&tampered).is_err());
    let mut tampered = trace.clone();
    tampered.terminal = false;
    assert!(check(&tampered).is_err());
    let mut tampered = trace;
    tampered.events.pop();
    assert!(check(&tampered).is_err());
}

#[test]
fn approval_references_denials_and_provider_call_id_reuse() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    assert!(store.append_decision(tools("eff-2")).is_err());
    assert!(store.append_decision(approval(true)).is_err());
    store.append_decision(model(0)).unwrap();
    let defer = event(
        "tool_results",
        json!({"effect_id":"eff-2","results":[{"kind":"defer_requested","call_id":"a","reason":"ask"}]}),
    );
    store.append_decision(defer).unwrap();
    assert!(store.append_decision(tools("eff-3")).is_err());
    assert!(store.append_decision(model(1)).is_err());
    store.append_decision(approval(false)).unwrap();
    assert!(store.append_decision(tools("eff-3")).is_err());

    let second: Decision = serde_json::from_value(frames()[1].clone()).unwrap();
    let previous = second.receipt.previous_digest.clone();
    let r = second.receipt;
    let new_response: ds_kernel::ProviderTurnResult =
        serde_json::from_value(frames()[0]["receipt"]["response"].clone()).unwrap();
    let make = |prior| {
        let receipt = Receipt::record(
            r.scope.clone(),
            &second.request,
            new_response.clone(),
            r.model_id.clone(),
            r.recorded_at_ms,
            prior,
        )
        .unwrap();
        event("model", json!({"receipt":receipt,"request":second.request}))
    };
    assert!(store.append_decision(make(Some("wrong".into()))).is_err());
    store.append_decision(make(previous)).unwrap();
    assert!(store.append_decision(tools("eff-4")).is_err());
    let mut rewritten = tools("eff-4");
    rewritten.data["results"][0]["call_id"] = json!("ds_t2_0");
    store.append_decision(rewritten).unwrap();
    assert!(load(&store).unwrap().is_some());
}

#[test]
fn external_resolution_binds_job_and_call_before_deferring_for_approval() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    store.append_decision(model(0)).unwrap();
    let pending = event(
        "tool_results",
        json!({"effect_id":"eff-2","results":[{
            "kind":"async_pending","call_id":"a","external_job_id":"job-1","summary":"queued"
        }]}),
    );
    store.append_decision(pending).unwrap();
    assert!(store.append_decision(model(1)).is_err());
    let resolution = event(
        "tool_resolution",
        json!({
            "suspension_id":"external",
            "kind":{"kind":"external_tool","call_id":"a","tool_name":"lookup",
                    "external_job_id":"job-1","summary":"queued"},
            "resolution":{"kind":"external_tool_result","result":{
                "kind":"defer_requested","call_id":"a","reason":"ask"
            }}
        }),
    );
    let mut wrong_job = resolution.clone();
    wrong_job.data["kind"]["external_job_id"] = json!("other-job");
    assert!(store.append_decision(wrong_job).is_err());
    let mut wrong_call = resolution.clone();
    wrong_call.data["resolution"]["result"]["call_id"] = json!("other-call");
    assert!(store.append_decision(wrong_call).is_err());
    store.append_decision(resolution.clone()).unwrap();
    store.append_decision(resolution).unwrap();
    assert!(store.append_decision(tools("eff-5")).is_err());
    store.append_decision(approval(true)).unwrap();
    store.append_decision(tools("eff-5")).unwrap();
    let trace = load(&store).unwrap().unwrap();
    let events = trace.archive("default", "review", "trace").unwrap().events;
    assert_eq!(events.len(), 5);
    assert_eq!(events[2].kind, "tool_resolution");
    assert_eq!(
        events[2].data["resolution"]["result"]["kind"],
        "defer_requested"
    );
    assert_eq!(events[4].data["results"][0]["content"], "found");
}

#[test]
fn child_resolution_must_match_the_pending_wait() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    store.append_decision(model(0)).unwrap();
    let pending = event(
        "tool_results",
        json!({"effect_id":"eff-2","results":[{
            "kind":"child_runs_pending","call_id":"a","child_run_ids":["c1"],"wait_mode":"all"
        }]}),
    );
    store.append_decision(pending).unwrap();
    let resolution = event(
        "tool_resolution",
        json!({
            "suspension_id":"children",
            "kind":{"kind":"child_runs","call_id":"a","child_run_ids":["c1"],"wait_mode":"all"},
            "resolution":{"kind":"child_runs_result","call_id":"a","output":"found","is_error":false}
        }),
    );
    let mut wrong = resolution.clone();
    wrong.data["kind"]["child_run_ids"] = json!(["c2"]);
    assert!(store.append_decision(wrong).is_err());
    store.append_decision(resolution).unwrap();
    assert!(store.append_decision(tools("eff-4")).is_err());
    let trace = load(&store).unwrap().unwrap();
    assert_eq!(trace.events[2].event.data["resolution"]["output"], "found");
}

#[test]
fn missing_approval_decisions_deny_the_omitted_calls() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    store.append_decision(model(0)).unwrap();
    let mut empty = approval(true);
    empty.data["resolution"]["decisions"] = json!([]);
    store.append_decision(empty).unwrap();
    assert!(store.append_decision(tools("eff-3")).is_err());
    let mut retry = approval(true);
    retry.data["suspension_id"] = json!("another");
    assert!(store.append_decision(retry).is_err());
    assert_eq!(load(&store).unwrap().unwrap().count, 2);
}

#[test]
fn failed_terminal_must_account_for_the_billed_model_turns() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    store.append_decision(model(0)).unwrap();
    store.append_decision(tools("eff-2")).unwrap();
    store.append_decision(model(1)).unwrap();
    let mut failed = terminal();
    failed.data["status"] = json!("failed");
    // Keep the total internally consistent so only the receipts expose the mismatch.
    let mut underbilled = failed.clone();
    underbilled.data["usage"]["input_tokens"] = json!(3);
    underbilled.data["usage"]["total_tokens"] = json!(6);
    assert!(store.append_decision(underbilled).is_err());
    let mut forged_cache = failed.clone();
    forged_cache.data["usage"]["cache_read_tokens"] = json!(9);
    assert!(store.append_decision(forged_cache).is_err());
    let mut extra_turns = failed.clone();
    extra_turns.data["usage"]["turns_used"] = json!(4);
    assert!(store.append_decision(extra_turns).is_err());
    let mut forged_output = failed.clone();
    forged_output.data["output"] = json!("replaced");
    assert!(store.append_decision(forged_output).is_err());
    store.append_decision(failed).unwrap();
    let trace = load(&store).unwrap().unwrap();
    assert!(trace.terminal);
    assert_eq!(trace.count, 4);
}

struct Db(PathBuf);
impl Db {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("ds-archive-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path.join("db.sqlite"))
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
impl Drop for Db {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
    }
}

#[test]
fn two_instances_append_once_and_detect_orphaned_or_truncated_storage() {
    let db = Db::new();
    let stores = [db.open(), db.open()];
    let barrier = Barrier::new(2);
    std::thread::scope(|scope| {
        for s in &stores {
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                s.append_decision(model(0)).unwrap();
            });
        }
    });
    drop(stores);
    let store = db.open();
    assert_eq!(load(&store).unwrap().unwrap().count, 1);
    store.append_decision(tools("eff-2")).unwrap();
    db.sql("DELETE FROM decision_events WHERE seq=2");
    assert!(load(&store).is_err());
    assert!(store.append_decision(model(1)).is_err());
    db.sql("DELETE FROM decision_heads");
    assert!(load(&store).is_err());
    assert!(store.append_decision(model(0)).is_err());
}

struct FailHead;
impl StorageCodec for FailHead {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        let obj: Value = serde_json::from_slice(plain).unwrap();
        if obj.get("state").is_some() {
            return Err(RuntimeError::Codec("head failure".into()));
        }
        Ok(plain.to_vec())
    }
    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        Ok(stored.to_vec())
    }
}

#[test]
fn failed_head_write_rolls_back_event_and_index_tampering_is_detected() {
    let db = Db::new();
    let broken = db.open().with_codec(Arc::new(FailHead));
    assert!(
        broken
            .append_decision(model(0))
            .unwrap_err()
            .to_string()
            .contains("head failure")
    );
    let fresh = db.open();
    assert!(load(&fresh).unwrap().is_none());
    fresh.append_decision(model(0)).unwrap();
    db.sql("UPDATE decision_events SET event_key='other'");
    assert!(load(&fresh).is_err());
}
