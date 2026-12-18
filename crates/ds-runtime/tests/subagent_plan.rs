use ds_runtime::subagent::plan_json;
use serde_json::{Value, json};

fn plan(request: &Value) -> Value {
    serde_json::from_str(&plan_json(&request.to_string()).unwrap()).unwrap()
}

#[test]
fn shared_subagent_plans() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/subagent_plan_cases.json")).unwrap();
    for case in cases {
        assert_eq!(plan(&case["input"]), case["expected"], "{}", case["name"]);
    }
}

#[test]
fn fixed_grants_conserve_the_balance_and_prioritize_earlier_calls() {
    use ds_runtime::subagent::{Batch, BatchCall};
    for count in 2..=16 {
        for balance in 0..=32 {
            for cap in [None, Some(0), Some(4)] {
                let plan = Batch {
                    calls: (0..count)
                        .map(|id| BatchCall {
                            id: id.to_string(),
                            name: "spawn_agent".into(),
                        })
                        .collect(),
                    max_tokens: Some(balance + 7),
                    tokens_used: 5,
                    tokens_reserved: 2,
                    max_tokens_per_child: cap,
                    batch_tokens: None,
                }
                .plan();
                let grants: Vec<_> = plan
                    .entries
                    .iter()
                    .map(|e| e.token_grant.unwrap())
                    .collect();
                assert_eq!(grants.len() as u64, count);
                assert_eq!(
                    grants.iter().sum::<u64>(),
                    balance.min(cap.unwrap_or(balance) * count)
                );
                assert!(grants.windows(2).all(|pair| pair[0] >= pair[1]));
                assert!(grants[0] - grants.last().unwrap() <= 1);
            }
        }
    }
}

#[test]
fn pinned_memory_counts_utf8_bytes_across_namespaces_and_notices_count_scalars() {
    let body = "🌐".repeat(4096);
    let knowledge = plan(&json!({
        "op": "knowledge", "index_memory": true,
        "own": [{"id": "1", "slot": "note", "name": "a", "pinned": true, "body_markdown": body}],
        "shared": [{"id": "2", "slot": "note", "name": "b", "pinned": true, "body_markdown": "x", "summary": "overflow"}]
    }));
    assert_eq!(knowledge["initial_knowledge"].as_array().unwrap().len(), 2);
    assert_eq!(knowledge["initial_knowledge"][0]["key"], "memory:note:a");
    assert_eq!(knowledge["initial_knowledge"][0]["pinned"], true);
    assert_eq!(
        knowledge["initial_knowledge"][1],
        json!({
            "key": "shared_memory:note:b", "pinned": false,
            "content": "[SHARED_MEMORY name=b kind=note view=summary]\noverflow",
        })
    );
    assert_eq!(knowledge["memory_index"], json!([]));
    let notice = plan(&json!({
        "op": "notice", "run_id": "r", "agent_id": "a", "status": "completed", "detail": "🌐".repeat(601)
    }));
    assert_eq!(
        notice["text"],
        format!(
            "[SUBAGENT_EVENT run_id=r agent_id=a status=completed] {}",
            "🌐".repeat(600)
        )
    );
}

#[test]
fn delegation_identity_tracks_call_sites_and_only_reuses_the_frozen_request() {
    let request = json!({
        "op":"delegation", "tenant_id":"t", "parent_run_id":"p", "parent_call_id":"c",
        "agent_id":"worker", "goal":"inspect", "context_mode":"fork_prefix", "background":false,
        "history":[{"role":"user","content":"prefix"}],
        "contract":{"tools":[{"name":"read"},{"name":"publish"}]}
    });
    let first = plan(&request);
    for key in ["tenant_id", "parent_run_id", "parent_call_id"] {
        let mut new_call = request.clone();
        new_call[key] = json!("other");
        assert_ne!(plan(&new_call)["run_id"], first["run_id"]);
    }
    let mut retry = request.clone();
    retry["contract"]["tools"].as_array_mut().unwrap().reverse();
    retry["history"] = json!([]);
    let replay = plan(&retry);
    assert_eq!(replay["run_id"], first["run_id"]);
    assert_eq!(replay["input_digest"], first["input_digest"]);
    assert_eq!(first["request"]["history"][0]["content"], "prefix");
    for (key, value) in [
        ("goal", json!("different")),
        ("agent_id", json!("other")),
        ("background", json!(true)),
        ("previous_run_id", json!("r")),
        ("context_mode", json!("isolated")),
        ("artifact_refs", json!(["a"])),
        ("contract", json!({"tools":[{"name":"read"}]})),
    ] {
        let mut changed = retry.clone();
        changed[key] = value;
        let next = plan(&changed);
        assert_eq!(next["run_id"], first["run_id"]);
        assert_ne!(next["input_digest"], first["input_digest"], "{key}");
    }
}

#[test]
fn child_journal_survives_javascript_number_round_trips() {
    use ds_runtime::subagent::{legacy_tool_digest, tool_digest};
    let floats = json!({"data":[1.0,-0.0,3.125]});
    let integers = json!({"data":[1,0,3.125]});
    assert_eq!(tool_digest(&floats), tool_digest(&integers));
    assert_ne!(tool_digest(&floats), legacy_tool_digest(&floats));
    assert_ne!(
        tool_digest(&floats),
        tool_digest(&json!({"data":[1,0,3.12]}))
    );
}
