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
        if i == 2 {
            assert_eq!(write["entry"]["version"], 2);
            assert_eq!(write["entry"]["event"]["data"]["base"]["seq"], 1);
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
    assert_eq!(verified[2], events[2]);
    assert_eq!(verified[3]["data"]["usage"]["elapsed_ms"], 0);
    replay["trace"]["events"][1]["event"]["data"]["results"][0]["content"] = json!("changed");
    assert!(plan_json(&replay.to_string()).is_err());
}

/// A long run resends every earlier turn, tool list and system prompt. Each
/// stored model entry keeps only what changed and replay rebuilds the rest.
struct LongRun {
    head: Value,
    tail: Value,
    rows: Vec<Value>,
    stored: usize,
    resent: usize,
    events: Vec<Value>,
    turns: Vec<Value>,
    previous: Option<String>,
}

impl LongRun {
    fn new() -> Self {
        Self {
            head: Value::Null,
            tail: Value::Null,
            rows: Vec::new(),
            stored: 0,
            resent: 0,
            events: Vec::new(),
            turns: Vec::new(),
            previous: None,
        }
    }

    fn append(&mut self, e: Value) -> Value {
        let write = plan(
            json!({"op":"decision_append","event":e,"head":self.head,"tail":self.tail,"existing":null}),
        );
        let seq = self.rows.len() + 1;
        self.head = write["head"].clone();
        self.tail = json!({"seq":seq,"digest":write["entry"]["digest"]});
        self.stored += write["entry"].to_string().len();
        self.resent += e.to_string().len();
        self.rows.push(json!({"seq":seq,"key":write["entry"]["key"],"digest":write["entry"]["digest"],"entry":write["entry"]}));
        self.events.push(e);
        write["entry"].clone()
    }

    /// One model turn proposing `lookup`, then its result.
    fn turn(&mut self, template: &Value) -> Value {
        let turn = self.events.iter().filter(|e| e["kind"] == "model").count() as u32 + 1;
        let call = format!("c{turn}");
        let mut request: ds_kernel::PreparedRequest =
            serde_json::from_value(template.clone()).unwrap();
        request.turn = turn;
        request.state_turn = format!("[TASK STATE]\nturn: {turn}\n");
        request.turns = serde_json::from_value(json!(self.turns)).unwrap();
        let response: ds_kernel::ProviderTurnResult = serde_json::from_value(json!({
            "content": "", "tool_calls": [{"id": call, "name": "lookup", "arguments": {"n": turn}}],
            "usage": {"input_tokens": 3, "output_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0}
        }))
        .unwrap();
        let scope = ds_runtime::model::Scope {
            tenant_id: "default".into(),
            agent_id: "review".into(),
            run_id: "trace".into(),
            effect_id: format!("m{turn}"),
        };
        let receipt = ds_runtime::model::Receipt::record(
            scope,
            &request,
            response,
            "mock-v1".into(),
            1000,
            self.previous.clone(),
        )
        .unwrap();
        self.previous = Some(receipt.digest.clone());
        let entry = self.append(event(
            "model",
            json!({"request": request, "receipt": receipt}),
        ));
        let output = format!("found {turn} {}", "x".repeat(200));
        self.append(event(
            "tool_results",
            json!({"effect_id":format!("t{turn}"),"type":"tool_results","results":[
                {"kind":"inline","call_id":call,"content":output,"is_error":false,"error_kind":null}
            ]}),
        ));
        self.turns
            .push(json!({"role":"assistant","content":"","tool_calls":[
                {"id":call,"name":"lookup","arguments":{"n":turn}}
            ]}));
        self.turns.push(json!({"role":"tool","call_id":call,"tool_name":"lookup","content":output,"is_error":false}));
        entry
    }

    fn replay(&self) -> Vec<Value> {
        let trace = plan(
            json!({"op":"decision_read","tenant_id":"default","agent_id":"review","run_id":"trace","head":self.head,"rows":self.rows}),
        );
        plan(json!({"op":"decision_replay","tenant_id":"default","agent_id":"review","run_id":"trace","trace":trace}))
            .as_array()
            .unwrap()
            .clone()
    }
}

fn template() -> Value {
    let decisions: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/model_decisions.json")).unwrap();
    decisions[1]["request"].clone()
}

#[test]
fn a_long_archived_run_stores_each_request_as_what_changed() {
    let template = template();
    let mut run = LongRun::new();
    let first = run.turn(&template);
    assert_eq!(first["version"], 1);
    assert!(first["event"]["data"]["request"].is_object());
    let mut sizes = Vec::new();
    for _ in 1..40 {
        let entry = run.turn(&template);
        assert_eq!(entry["version"], 2);
        let base = &entry["event"]["data"]["base"];
        assert!(entry["event"]["data"].get("request").is_none());
        assert_eq!(base["request"]["turns"].as_array().unwrap().len(), 2);
        assert!(base["same"].as_array().unwrap().contains(&json!("tools")));
        sizes.push(entry.to_string().len());
    }
    // Resending the prefix grows quadratically; each stored entry stays flat.
    assert!(sizes[38] < sizes[0] + 64, "{sizes:?}");
    assert!(
        run.stored * 4 < run.resent,
        "{} vs {}",
        run.stored,
        run.resent
    );
    assert_eq!(run.replay(), run.events);

    // A retry after a lost acknowledgement matches the compact row.
    let i = run.events.len() - 2;
    let retry = json!({"op":"decision_append","event":run.events[i],"head":run.head,"tail":run.tail,"existing":run.rows[i]});
    assert!(plan(retry.clone()).is_null());
    let mut changed = retry;
    changed["event"]["data"]["request"]["state_turn"] = json!("tampered");
    assert!(plan_json(&changed.to_string()).is_err());

    // Rows that disagree with their base are refused on read.
    let mut rows = run.rows.clone();
    rows[4]["entry"]["event"]["data"]["base"]["turns"] = json!(3);
    let read = json!({"op":"decision_read","tenant_id":"default","agent_id":"review","run_id":"trace","head":run.head,"rows":rows});
    assert!(plan_json(&read.to_string()).is_err());
}

#[test]
fn an_archive_written_before_compact_entries_keeps_growing() {
    let template = template();
    let mut run = LongRun::new();
    for _ in 0..3 {
        run.turn(&template);
    }
    // Rewrite every row and the head as a release without compact entries did.
    let events = run.replay();
    let (mut head, mut previous) = (Value::Null, Value::Null);
    let mut tail = Value::Null;
    for (i, e) in events.iter().enumerate() {
        let mut entry = json!({"version":1,"seq":i+1,"key":run.rows[i]["key"],"previous_digest":previous,"event":e});
        entry["digest"] = json!(ds_runtime::subagent::tool_digest(&json!([
            "decision-event-v1",
            i + 1,
            entry["key"],
            previous,
            e
        ])));
        previous = entry["digest"].clone();
        tail = json!({"seq":i+1,"digest":previous});
        run.rows[i] = json!({"seq":i+1,"key":entry["key"],"digest":previous,"entry":entry});
        head = run.head.clone();
    }
    let state = head["state"].clone();
    head = json!({"tail":tail,"state":state,"checksum":ds_runtime::subagent::tool_digest(&json!([
        "decision-head-v1","default","review","trace",tail,state
    ]))});
    run.head = head;
    run.tail = tail;
    assert_eq!(run.replay(), run.events);

    assert_eq!(run.turn(&template)["version"], 1);
    assert_eq!(run.turn(&template)["version"], 2);
    assert_eq!(run.replay(), run.events);
}
