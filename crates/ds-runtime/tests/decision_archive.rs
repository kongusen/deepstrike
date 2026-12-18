use ds_runtime::subagent::plan_json;
use serde_json::{Value, json};

// Exercise the JSON plan boundary used by PostgreSQL and the typed replay
// entry point used by both native bindings.
fn plan(input: Value) -> Value {
    serde_json::from_str(&plan_json(&input.to_string()).unwrap()).unwrap()
}
fn event(kind: &str, data: Value) -> Value {
    json!({"tenant_id":"default","agent_id":"review","run_id":"trace","kind":kind,"data":data})
}

#[test]
fn an_interrupted_archived_run_cannot_be_resumed_with_recording_disabled() {
    let check = |metadata: Value, enabled: bool| {
        plan_json(&json!({"op":"archive_check","metadata":metadata,"enabled":enabled}).to_string())
    };
    assert!(check(Value::Null, false).is_ok());
    assert!(check(json!({}), false).is_ok());
    assert!(check(json!({"decision_archive":false}), false).is_ok());
    assert!(check(json!({"decision_archive":true}), true).is_ok());
    assert!(
        check(json!({"decision_archive":true}), false)
            .unwrap_err()
            .to_string()
            .contains("decision_archive_required")
    );
    for malformed in [json!(null), json!(1), json!("true")] {
        assert!(check(json!({"decision_archive":malformed}), true).is_err());
    }
}

#[test]
fn native_archive_checks_the_head_and_links_before_replay() {
    let decisions: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap();
    let mut head = Value::Null;
    let mut tail = Value::Null;
    let mut rows = Vec::new();
    let terminal = event(
        "terminal",
        json!({"status":"completed","output":"done","usage":{
            "input_tokens":8,"output_tokens":3,"cache_read_tokens":0,"cache_write_tokens":0,"turns_used":2,"total_tokens":11,
            "kernel_text_tokens":16,"started_at_ms":1000,"elapsed_ms":128
        }}),
    );
    let result = event(
        "tool_results",
        json!({"effect_id":"eff-2","results":[
            {"kind":"inline","call_id":"a","content":"found","is_error":false}
        ]}),
    );
    let events = [
        event("model", decisions[0].clone()),
        result.clone(),
        event("model", decisions[1].clone()),
        terminal,
    ];
    for (i, e) in events.iter().enumerate() {
        let key = plan(json!({"op":"decision_key","event":e}));
        let request =
            json!({"op":"decision_append","event":e,"head":head,"tail":tail,"existing":null});
        if i == 3 {
            let mut altered = request.clone();
            altered["event"]["data"]["output"] = json!("wrong");
            assert!(plan_json(&altered.to_string()).is_err());
            altered["event"]["data"]["output"] = json!("done");
            altered["event"]["data"]["usage"]["total_tokens"] = json!(12);
            altered["event"]["data"]["usage"]["input_tokens"] = json!(9);
            assert!(plan_json(&altered.to_string()).is_err());
        }
        let write = plan(request);
        assert_eq!(write["entry"]["key"], key);
        assert_eq!(write["entry"]["seq"], i + 1);
        if i == 0 {
            assert_eq!(&write["entry"]["event"], e);
        }
        head = write["head"].clone();
        tail = json!({"seq":i+1,"digest":write["entry"]["digest"]});
        rows.push(
            json!({"seq":i+1,"key":key,"digest":write["entry"]["digest"],"entry":write["entry"]}),
        );
    }

    let mut with_defaults = result;
    with_defaults["data"]["results"][0]["error_kind"] = Value::Null;
    with_defaults["data"]["type"] = json!("tool_results");
    assert!(plan(json!({"op":"decision_append","event":with_defaults,"head":head,"tail":tail,"existing":rows[1]})).is_null());
    let mut read = json!({"op":"decision_read","tenant_id":"default","agent_id":"review","run_id":"trace","head":head,"rows":rows});
    let trace = plan(read.clone());
    assert_eq!(trace["count"], 4);
    assert_eq!(trace["terminal"], true);
    read["head"]["state"]["terminal"] = json!(false);
    assert!(plan_json(&read.to_string()).is_err());
    let mut replay = json!({"op":"decision_replay","tenant_id":"default","agent_id":"review","run_id":"trace","trace":trace});
    let verified = plan(replay.clone());
    assert_eq!(verified[0], events[0]);
    assert_eq!(verified[3]["data"]["usage"]["elapsed_ms"], 0);
    replay["trace"]["events"][1]["event"]["data"]["results"][0]["content"] = json!("changed");
    assert!(plan_json(&replay.to_string()).is_err());
}
