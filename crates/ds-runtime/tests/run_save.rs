use ds_runtime::subagent::plan_json;
use serde_json::{Value, json};

fn plan(input: Value) -> Result<Value, String> {
    plan_json(&input.to_string())
        .map(|out| serde_json::from_str(&out).unwrap())
        .map_err(|e| e.to_string())
}

fn model_marks() -> (Value, Value) {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap();
    let frame = &fixture[0];
    let receipt = &frame["receipt"];
    let attempt = plan(json!({
        "op": "model_prepare", "scope": receipt["scope"], "request": frame["request"],
        "model_id": "m", "mode": "resend",
    }))
    .unwrap();
    (attempt, receipt.clone())
}

fn checkpoint(model: Value) -> Value {
    json!({
        "op": "run_checkpoint", "tainted": false, "marks": {}, "model": model, "now_ms": 1,
        "writer": {"tenant_id": "t", "run_id": "r", "agent_id": "a", "owner_id": "o"},
        "host_metadata": {"mine": 0.1},
    })
}

fn open(mode: &str, host_metadata: &Value) -> Result<Value, String> {
    plan(json!({
        "op": "run_open", "mode": mode, "stored": true, "leased": true, "durable_child": false,
        "host_metadata": host_metadata,
    }))
}

/// What a checkpoint writes, the next driver reads back once.
#[test]
fn a_saved_model_request_is_handed_over_exactly_once() {
    let (attempt, receipt) = model_marks();
    for (name, value, field) in [
        ("attempt", &attempt, "pending"),
        ("receipt", &receipt, "replay"),
    ] {
        let saved = plan(checkpoint(json!({name: value}))).unwrap();
        let opened = open("checkpoint", &saved["host_metadata"]).unwrap();
        assert_eq!(&opened[field], value, "{name}");
        assert_eq!(opened["host_metadata"], json!({"mine": 0.1}), "{name}");
        assert_eq!(opened["durable"], true);
    }
}

#[test]
fn a_checkpoint_cannot_hold_a_request_and_its_response() {
    let (attempt, receipt) = model_marks();
    assert!(plan(checkpoint(json!({"attempt": attempt, "receipt": receipt}))).is_err());
    let both = json!({"model_attempt": attempt, "model_decision": receipt});
    assert!(open("checkpoint", &both).is_err());
}

#[test]
fn a_child_wait_without_a_lease_is_refused_when_stored() {
    let wait = |stored: bool| {
        json!({
            "op": "run_hands_off", "stored": stored, "leased": false,
            "kind": {"kind": "child_runs", "call_id": "c", "child_run_ids": ["k"],
                "wait_mode": "all", "metadata": {"delegation_wait_v1": "digest"}},
        })
    };
    assert!(
        plan(wait(true))
            .unwrap_err()
            .contains("unleased_child_wait")
    );
    assert_eq!(plan(wait(false)).unwrap(), false);
}

#[test]
fn metadata_that_cannot_hold_a_mark_is_refused() {
    let mut input = checkpoint(Value::Null);
    input["marks"] = json!({"archived": true});
    input["host_metadata"] = json!("text");
    assert!(plan(input).unwrap_err().contains("invalid host_metadata"));
}
