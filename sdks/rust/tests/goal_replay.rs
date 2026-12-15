use ds_sdk::{GoalReplay, replay_goal};
use serde_json::{Value, to_value};

#[test]
fn replay_shared_goal_cases() {
    let fixtures: Value =
        serde_json::from_str(include_str!("../../../fixtures/goal_replay_cases.json")).unwrap();
    for suite in fixtures.as_array().unwrap() {
        for case in suite["cases"].as_array().unwrap() {
            let mut input = suite["contract"].clone();
            input["events"] = case["order"]
                .as_array()
                .unwrap()
                .iter()
                .map(|key| suite["pool"][key.as_str().unwrap()].clone())
                .collect();
            let log: GoalReplay = serde_json::from_value(input).unwrap();
            let name = &case["name"];
            match replay_goal(&log) {
                Ok(projection) => {
                    assert_eq!(to_value(projection).unwrap(), case["expect"], "{name}")
                }
                Err(code) => assert_eq!(code, case["error"], "{name}"),
            }
        }
    }
}
