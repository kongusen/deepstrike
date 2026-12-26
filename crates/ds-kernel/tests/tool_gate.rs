use ds_kernel::tool_gate::plan_json;
use serde_json::{Value, json};

fn plan(input: Value) -> Value {
    serde_json::from_str(&plan_json(&input.to_string()).unwrap()).unwrap()
}

fn tool(trust: &str, effect: &str) -> Value {
    json!({"trust_tier": trust, "side_effect": effect})
}

/// Plan one call, with `batch` and `call` overriding the defaults.
fn one(tool: Value, batch: Value, call: Value) -> Value {
    let mut c = json!({"id": "c1", "name": "t", "tool": tool});
    c.as_object_mut()
        .unwrap()
        .extend(call.as_object().unwrap().clone());
    let mut b = json!({"op": "batch", "tainted": false, "calls": [c]});
    b.as_object_mut()
        .unwrap()
        .extend(batch.as_object().unwrap().clone());
    plan(b)[0].clone()
}

#[test]
fn tainted_runs_defer_irreversible_and_sensitive_calls_only() {
    let tainted = json!({"tainted": true});
    for (effect, sensitive, hint) in [
        (
            "write_irreversible",
            false,
            Some("tainted_irreversible_write"),
        ),
        (
            "write_irreversible",
            true,
            Some("tainted_irreversible_write"),
        ),
        ("read_only", true, Some("tainted_sensitive_read")),
        ("write_reversible", true, Some("tainted_sensitive_read")),
        ("read_only", false, None),
        ("write_reversible", false, None),
    ] {
        let facts =
            json!({"trust_tier": "host_trusted", "side_effect": effect, "sensitive": sensitive});
        let gate = one(facts.clone(), tainted.clone(), json!({}));
        match hint {
            Some(hint) => {
                assert_eq!(gate["action"], "settle");
                assert_eq!(gate["result"]["kind"], "defer_requested");
                assert_eq!(gate["result"]["risk_hint"], hint);
            }
            None => assert_eq!(gate["action"], "execute"),
        }
        // A clean run executes, and carries the same answer in case it is tainted later.
        let clean = one(facts, json!({}), json!({}));
        assert_eq!(clean["action"], "execute");
        assert_eq!(clean["if_tainted"]["risk_hint"], json!(hint));
    }
}

#[test]
fn undeclared_or_unrecognized_facts_fail_closed() {
    for facts in [
        json!({}),
        json!({"trust_tier": null, "side_effect": null}),
        tool("host-trusted", "readonly"),
    ] {
        let gate = one(facts, json!({"tainted": true, "store": true}), json!({}));
        assert_eq!(gate["result"]["risk_hint"], "tainted_irreversible_write");
        assert_eq!(gate["taints"], true);
        assert_eq!(gate["irreversible"], true);
        assert_eq!(gate["journal"], true);
    }
}

#[test]
fn exemptions_need_an_explicit_reason() {
    let write = tool("host_trusted", "write_irreversible");
    let tainted = json!({"tainted": true});
    let approved = one(
        write.clone(),
        tainted.clone(),
        json!({"human_approved": true}),
    );
    let off = one(
        write,
        json!({"tainted": true, "guard_off": true}),
        json!({}),
    );
    let exempt = one(
        json!({"trust_tier": "host_trusted", "side_effect": "write_irreversible", "taint_guard_exempt": true}),
        tainted,
        json!({}),
    );
    for gate in [approved, off, exempt] {
        assert_eq!(gate["action"], "execute");
        assert_eq!(gate["if_tainted"], Value::Null);
    }
}

#[test]
fn an_untrusted_call_taints_its_siblings_but_not_itself() {
    let call = |id: &str, tool: Value| json!({"id": id, "name": id, "tool": tool});
    let fetch = || tool("mcp_external", "write_irreversible");
    let send = || tool("host_trusted", "write_irreversible");
    let actions = |calls: Value| -> Vec<Value> {
        plan(json!({"op": "batch", "tainted": false, "calls": calls}))
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["action"].clone())
            .collect()
    };
    assert_eq!(actions(json!([call("a", fetch())])), ["execute"]);
    assert_eq!(
        actions(json!([call("a", fetch()), call("b", send())])),
        ["execute", "settle"]
    );
    assert_eq!(
        actions(json!([call("a", fetch()), call("b", fetch())])),
        ["settle", "settle"]
    );
    // An unregistered name runs nothing, so it taints nothing.
    let missing = plan(json!({"op": "batch", "tainted": false, "calls": [
        {"id": "x", "name": "ghost"}, call("b", send())
    ]}));
    assert_eq!(missing[0]["result"]["is_error"], true);
    assert_eq!(missing[0]["result"]["error_kind"], "recoverable");
    assert_eq!(missing[1]["action"], "execute");
}

#[test]
fn the_guard_outranks_the_classifier() {
    let risky = json!({"requires_risk_check": true});
    let write = || tool("host_trusted", "write_irreversible");
    let with = |tainted| json!({"tainted": tainted, "classifier": true});
    assert_eq!(
        one(write(), with(false), risky.clone())["action"],
        "classify"
    );
    assert_eq!(one(write(), with(true), risky.clone())["action"], "settle");
    let missing = one(write(), json!({}), risky);
    assert_eq!(missing["result"]["risk_hint"], "missing_classifier");
}

#[test]
fn only_an_allow_verdict_lets_a_call_run() {
    let ask = |mut answer: Value| {
        answer["op"] = "classified".into();
        answer["call_id"] = "c1".into();
        plan(answer)
    };
    assert_eq!(
        ask(json!({"outcome": "verdict", "decision": "allow"})),
        Value::Null
    );
    for answer in [
        json!({"outcome": "verdict"}),
        json!({"outcome": "verdict", "decision": "ALLOW"}),
        json!({"outcome": "verdict", "decision": "defer", "reason": "r", "risk_hint": "h"}),
        json!({"outcome": "timeout"}),
        json!({"outcome": "error", "message": "boom"}),
    ] {
        assert_eq!(ask(answer)["kind"], "defer_requested");
    }
}

fn settle(journal: bool, mut outcome: Value) -> Value {
    for (key, value) in [
        ("op", json!("settle")),
        ("call_id", json!("c1")),
        ("tool_name", json!("t")),
        ("irreversible", json!(true)),
        ("journal", json!(journal)),
    ] {
        outcome[key] = value;
    }
    plan(outcome)
}

fn text(settlement: &Value) -> &str {
    settlement["result"]["content"].as_str().unwrap()
}

#[test]
fn a_certain_outcome_closes_the_intent() {
    let ok = json!({"outcome": "returned", "is_error": false});
    assert_eq!(
        settle(true, ok.clone()),
        json!({"result": null, "receipt": "committed", "is_error": false, "effect_outcome": "proceed", "abort": false})
    );
    assert_eq!(
        settle(false, ok),
        json!({"result": null, "receipt": null, "is_error": false, "effect_outcome": null, "abort": false})
    );
    let failed = settle(true, json!({"outcome": "failed", "error": "declined"}));
    assert_eq!(failed["receipt"], "failed");
    assert_eq!(failed["effect_outcome"], "proceed");
    assert_eq!(text(&failed), "declined");
    let replayed = settle(
        true,
        json!({"outcome": "already_committed", "is_error": true}),
    );
    assert_eq!(replayed["effect_outcome"], "already_committed");
    assert_eq!(
        (&replayed["receipt"], &replayed["is_error"]),
        (&Value::Null, &json!(true))
    );
}

#[test]
fn an_uncertain_outcome_never_writes_a_receipt() {
    for outcome in [
        json!({"outcome": "timed_out", "timeout_ms": 50}),
        json!({"outcome": "in_flight_unknown", "started_at_ms": 7}),
        json!({"outcome": "failed", "error": "lost", "code": "effect_outcome_unknown"}),
        json!({"outcome": "failed", "error": "{\"code\":\"effect_outcome_unknown\"}"}),
    ] {
        let settled = settle(true, outcome);
        assert_eq!(settled["receipt"], Value::Null);
        assert_eq!(settled["effect_outcome"], "in_flight_unknown");
        assert!(text(&settled).starts_with("[EFFECT_OUTCOME_UNKNOWN]"));
    }
    let cancelled = settle(
        true,
        json!({"outcome": "failed", "error": "aborted", "cancelled": true}),
    );
    assert_eq!(cancelled["receipt"], Value::Null);
    assert_eq!(cancelled["effect_outcome"], "in_flight_unknown");
    let plain = settle(false, json!({"outcome": "timed_out", "timeout_ms": 50}));
    assert_eq!(text(&plain), "Tool 't' timed out after 50ms");
}

#[test]
fn a_lost_receipt_aborts_only_a_journaled_call() {
    let lost = json!({"outcome": "failed", "error": "disk full", "returned": true});
    let journaled = settle(true, lost.clone());
    assert_eq!(journaled["abort"], true);
    assert_eq!(journaled["receipt"], Value::Null);
    let plain = settle(false, lost);
    assert_eq!(plain["abort"], false);
    assert_eq!(text(&plain), "disk full");
}

#[test]
fn a_call_waiting_for_child_runs_stays_open() {
    let waiting = settle(
        true,
        json!({"outcome": "returned", "is_error": false, "pending_children": true}),
    );
    assert_eq!(waiting["receipt"], Value::Null);
    assert_eq!(waiting["effect_outcome"], Value::Null);
}

#[test]
fn an_approved_irreversible_call_runs_alone_in_the_proposed_order() {
    let stages = |calls: &[(&str, bool)]| -> Vec<u64> {
        let calls: Vec<_> = calls
            .iter()
            .enumerate()
            .map(|(i, (effect, approved))| {
                json!({"id": format!("c{i}"), "name": "t", "human_approved": approved,
                    "tool": tool("host_trusted", effect)})
            })
            .collect();
        plan(json!({"op": "batch", "tainted": false, "calls": calls}))
            .as_array()
            .unwrap()
            .iter()
            .map(|gate| gate["stage"].as_u64().unwrap())
            .collect()
    };
    let (read, write) = (("read_only", false), ("write_irreversible", true));
    assert_eq!(stages(&[read, read, write, read, read]), [0, 0, 1, 2, 2]);
    assert_eq!(stages(&[write, write, read]), [0, 1, 2]);
    // Without an approval nothing changes: the turn still runs together.
    assert_eq!(
        stages(&[read, ("write_irreversible", false), read]),
        [0, 0, 0]
    );
    assert_eq!(stages(&[("read_only", true), read]), [0, 0]);
}
