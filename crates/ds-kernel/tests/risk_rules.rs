use ds_kernel::tool_gate::plan_json;
use serde_json::{Value, json};

fn classify(input: Value) -> Value {
    let input = json!({"op": "risk_rules", "rules": input, "input": input}).to_string();
    serde_json::from_str(&plan_json(&input).unwrap()).unwrap()
}

/// The SDKs run the same file through their public classifiers.
#[test]
fn shared_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/risk_rule_cases.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut input = json!({"tool_name": "act", "arguments": {}, "trigger_trust": "trusted",
            "trust_tier": "host_trusted", "side_effect": "read_only"});
        for (key, value) in case.as_object().unwrap() {
            input[key] = value.clone();
        }
        let verdict = classify(input);
        assert_eq!(verdict["risk_hint"], case["hint"], "{}", case["name"]);
        let decision = if case["hint"].is_null() {
            "allow"
        } else {
            "defer"
        };
        assert_eq!(verdict["decision"], decision, "{}", case["name"]);
    }
}

#[test]
fn missing_tool_facts_count_as_an_untrusted_irreversible_write() {
    let verdict = classify(json!({"tool_name": "act"}));
    assert_eq!(verdict["risk_hint"], "tainted_irreversible_write");
}
