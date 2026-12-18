//! Runs fixtures/subagent_scenarios.json, as TypeScript and Python do.
//!
//! The format and projections are described in sdks/typescript/tests/subagent_scenarios.test.mjs.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use ds_kernel::{
    GovernancePolicy, PermissionAction, PreparedRequest, ProviderTurnResult, TurnMessage,
};
use ds_runtime::AgentStore;
use ds_sdk::advanced::{SubagentCoordinator, SubagentCoordinatorOptions, default_now_fn};
use ds_sdk::{AgentSpec, ApprovalInput, DelegationPolicy, ReplayProvider, SubagentPolicy, fn_tool};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};

const GROUP_FIELDS: [&str; 4] = [
    "runs_started",
    "runs_active",
    "tokens_used",
    "cost_used_usd",
];

type ToolLog = Arc<Mutex<Vec<Value>>>;

/// One semaphore reports that the tool started, the other lets it return.
struct Gate {
    entered: tokio::sync::Semaphore,
    released: tokio::sync::Semaphore,
}

impl Default for Gate {
    fn default() -> Self {
        Self {
            entered: tokio::sync::Semaphore::new(0),
            released: tokio::sync::Semaphore::new(0),
        }
    }
}

type Gates = HashMap<String, Arc<Gate>>;

fn reply(r: &Value) -> ProviderTurnResult {
    let tokens = r["tokens"].as_u64().unwrap();
    let calls = match r["call"].as_str() {
        Some(name) => {
            json!([{"id": r["id"].as_str().unwrap_or("tool1"), "name": name, "arguments": {}}])
        }
        None => json!([]),
    };
    serde_json::from_value(json!({
        "content": r["text"].as_str().unwrap_or(""),
        "tool_calls": calls,
        "usage": {"input_tokens": tokens - 1, "output_tokens": 1},
    }))
    .unwrap()
}

fn delegation(limits: &Value, cost: &Value) -> DelegationPolicy {
    let mut d = DelegationPolicy {
        allow_background: limits["allow_background"].as_bool().unwrap_or(true),
        max_total_runs: limits["max_total_runs"].as_u64().map(|n| n as u32),
        max_total_tokens: limits["max_total_tokens"].as_u64(),
        max_total_cost_usd: limits["max_total_cost_usd"].as_f64(),
        ..Default::default()
    };
    if let Some(n) = limits["max_concurrent"].as_u64() {
        d.max_concurrent = n as usize;
    }
    if cost == "invalid" {
        // Rust estimators cannot throw. A non-finite price is the same failure.
        d.estimate_cost_usd = Some(Arc::new(|_| f64::NAN));
    } else if cost == "infinite" {
        d.estimate_cost_usd = Some(Arc::new(|_| f64::INFINITY));
    } else if let Some(per_token) = cost["per_token"].as_f64() {
        d.estimate_cost_usd = Some(Arc::new(move |u| u.total_tokens as f64 * per_token));
    }
    d
}

fn build_agents(
    sc: &Value,
    log: &ToolLog,
    gates: &Gates,
) -> (Vec<AgentSpec>, HashMap<String, Arc<ReplayProvider>>) {
    let mut models = HashMap::new();
    let mut agents = Vec::new();
    for a in sc["agents"].as_array().unwrap() {
        let id = a["id"].as_str().unwrap().to_string();
        let model = Arc::new(ReplayProvider::from_results(
            a["replies"].as_array().unwrap().iter().map(reply),
        ));
        models.insert(id.clone(), model.clone());
        let tools = a["tools"].as_array().into_iter().flatten().map(|t| {
            let name = t["name"].as_str().unwrap().to_string();
            let result = t["result"].as_str().unwrap().to_string();
            let log = log.clone();
            let logged = name.clone();
            let gate = t["gate"].as_str().map(|g| gates[g].clone());
            fn_tool(
                name.clone(),
                name,
                json!({"type": "object"}),
                serde_json::from_value(t.get("trust").cloned().unwrap_or(json!("host_trusted")))
                    .unwrap(),
                serde_json::from_value(t.get("side_effect").cloned().unwrap_or(json!("read_only")))
                    .unwrap(),
                move |_args, ctx| {
                    log.lock().unwrap().push(json!([logged, ctx.tainted]));
                    let result = result.clone();
                    let gate = gate.clone();
                    async move {
                        if let Some(gate) = gate {
                            gate.entered.add_permits(1);
                            gate.released.acquire().await.unwrap().forget();
                        }
                        Ok(result)
                    }
                },
            )
        });
        let mut spec = AgentSpec::new(id, model).with_tools(tools.collect::<Vec<_>>());
        if let Some(n) = a["max_turns"].as_u64() {
            spec = spec.with_max_turns(n as u32);
        }
        if let Some(policy) = a.get("policy") {
            spec = spec.with_subagent_policy(
                serde_json::from_value::<SubagentPolicy>(policy.clone()).unwrap(),
            );
        }
        if a["defer"] == true {
            spec = spec.with_governance(GovernancePolicy {
                default_action: PermissionAction::Defer,
                ..Default::default()
            });
        }
        if let Some(ids) = a["subagents"].as_array() {
            let nested = ids.iter().map(|id| {
                let id = id.as_str().unwrap();
                agents
                    .iter()
                    .find(|s: &&AgentSpec| s.id == id)
                    .cloned()
                    .expect("defined earlier")
            });
            spec = spec.with_subagents(nested.collect::<Vec<_>>());
        }
        agents.push(spec);
    }
    (agents, models)
}

fn project_result(r: &Value) -> Value {
    if r["status"] == "suspended" {
        let tools: Vec<_> = r["requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|q| q["tool_name"].clone())
            .collect();
        return json!(["suspended", tools]);
    }
    // A failure must not publish an answer, so any output beside an error is shown.
    let output = r
        .get("output")
        .filter(|o| o.as_str().is_some_and(|s| !s.is_empty()));
    if let (Some(e), Some(o)) = (r.get("error").filter(|e| !e.is_null()), output) {
        return json!([r["status"], e, o]);
    }
    let text = match r.get("error") {
        Some(e) if !e.is_null() => e.clone(),
        _ => r.get("output").cloned().unwrap_or(Value::Null),
    };
    json!([r["status"], text])
}

fn project_request(r: &PreparedRequest) -> Value {
    let history: Vec<String> = r
        .turns
        .iter()
        .map(|m| match m {
            TurnMessage::Tool { content, .. } => format!("tool:{content}"),
            TurnMessage::Assistant {
                content,
                tool_calls,
                ..
            } if content.is_empty() && !tool_calls.is_empty() => {
                let names: Vec<_> = tool_calls.iter().map(|c| c.name.as_str()).collect();
                format!("call:{}", names.join(","))
            }
            TurnMessage::User { content, .. } | TurnMessage::Assistant { content, .. } => {
                content.clone()
            }
        })
        .collect();
    json!({
        "summary": r.system_knowledge.contains("PARENT_SUMMARY"),
        "artifact": r.system_knowledge.contains("blob:detail"),
        "history": history,
        "writes": r.tools.iter().any(|t| t.name == "propose_memory"),
        "spawn": r.tools.iter().any(|t| t.name == "spawn_agent"),
    })
}

/// JSON numbers from f64 never equal integer literals in serde_json. Compare whole values as integers.
fn number(v: &Value) -> Value {
    match v.as_f64() {
        Some(f) if v.is_f64() && f.fract() == 0.0 => json!(f as i64),
        _ => v.clone(),
    }
}

fn snake_code(message: &str) -> String {
    message
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'))
        .find(|w| {
            w.contains('_') && w.starts_with(|c: char| c.is_ascii_lowercase()) && !w.ends_with('_')
        })
        .unwrap_or(message)
        .to_string()
}

type Ids = HashMap<String, String>;
type Rounds = HashMap<String, Vec<String>>;

/// Bind an alias to the run and record each suspension a child reports.
fn remember(ids: &mut Ids, rounds: &mut Rounds, alias: Option<&str>, r: &Value) -> Value {
    if let (Some(alias), Some(id)) = (alias, r["child_run_id"].as_str()) {
        ids.insert(alias.into(), id.into());
    }
    if r["status"] == "suspended" {
        let id = r["child_run_id"].as_str().unwrap().to_string();
        rounds
            .entry(id)
            .or_default()
            .push(r["suspension_id"].as_str().unwrap().into());
    }
    project_result(r)
}

fn coordinator(
    agents: &[AgentSpec],
    store: &Option<Arc<dyn AgentStore>>,
    tainted: bool,
    delegation: DelegationPolicy,
) -> Arc<SubagentCoordinator> {
    SubagentCoordinator::new(SubagentCoordinatorOptions {
        agents: agents.to_vec(),
        parent_run_id: "parent".into(),
        parent_agent_id: "lead".into(),
        tenant_id: "default".into(),
        group_id: String::new(),
        depth: 0,
        tainted,
        store: store.clone(),
        blob_store: None,
        on_event: None,
        parent_cancel: None,
        delegation: Some(delegation),
        now_fn: default_now_fn(),
    })
}

async fn run_scenario(fixture: &Value, sc: &Value, store_kind: &str) -> Result<(), String> {
    let store: Option<Arc<dyn AgentStore>> = (store_kind == "sqlite")
        .then(|| Arc::new(SqliteAgentStore::open_in_memory().unwrap()) as _);
    let log: ToolLog = Arc::default();
    let gates: Gates = sc["agents"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|a| a["tools"].as_array().into_iter().flatten())
        .filter_map(|t| t["gate"].as_str())
        .map(|g| (g.to_string(), Arc::new(Gate::default())))
        .collect();
    let (agents, models) = build_agents(sc, &log, &gates);
    let open = |over: &Value| {
        let tainted = over["tainted"].as_bool().unwrap_or(sc["tainted"] == true);
        let limits = over.get("delegation").unwrap_or(&sc["delegation"]);
        coordinator(&agents, &store, tainted, delegation(limits, &sc["cost"]))
    };
    let mut coord = open(&json!({}));
    if sc["parent_request"] == true {
        coord.record_parent_request(
            &serde_json::from_value(fixture["parent_request"].clone()).unwrap(),
        );
    }
    let group = |coord: &SubagentCoordinator, fields: &[&str]| {
        let g = store
            .as_ref()
            .unwrap()
            .get_run_group("default", &coord.group_id)
            .unwrap()
            .unwrap();
        let g = serde_json::to_value(g).unwrap();
        Value::Object(
            fields
                .iter()
                .map(|k| (k.to_string(), number(&g[*k])))
                .collect(),
        )
    };
    let fields_of = |v: &Value| -> Vec<String> {
        match v {
            Value::Array(a) => a.iter().map(|f| f.as_str().unwrap().to_string()).collect(),
            Value::Object(o) => o.keys().cloned().collect(),
            _ => GROUP_FIELDS.iter().map(|f| f.to_string()).collect(),
        }
    };
    let mut ids = Ids::new();
    let mut rounds = Rounds::new();

    let mut steps = Vec::new();
    for step in sc["steps"].as_array().unwrap() {
        let s = |k: &str| step[k].as_str().unwrap();
        let background = step["background"] == true;
        let projected = if let Some(agent) = step["spawn"].as_str() {
            let artifacts: Vec<String> =
                serde_json::from_value(step.get("artifacts").cloned().unwrap_or(json!([])))
                    .unwrap();
            let r = coord
                .spawn(
                    agent,
                    s("prompt"),
                    s("call"),
                    background,
                    step["context_mode"].as_str(),
                    &artifacts,
                )
                .await;
            remember(&mut ids, &mut rounds, step["as"].as_str(), &r)
        } else if let Some(alias) = step["send"].as_str() {
            let id = ids[alias].clone();
            let r = coord
                .send_to_child(&id, s("message"), s("call"), background)
                .await;
            remember(&mut ids, &mut rounds, step["as"].as_str(), &r)
        } else if let Some(aliases) = step["wait"].as_array() {
            let run_ids: Vec<String> = aliases
                .iter()
                .map(|a| ids[a.as_str().unwrap()].clone())
                .collect();
            let res = coord
                .wait_children(
                    &run_ids,
                    step["timeout_ms"]
                        .as_u64()
                        .map(std::time::Duration::from_millis),
                )
                .await;
            let results: Vec<_> = run_ids
                .iter()
                .map(|id| remember(&mut ids, &mut rounds, None, &res["results"][id]))
                .collect();
            json!(["wait", results])
        } else if let Some(alias) = step["approve"].as_str() {
            let id = ids[alias].clone();
            let seen = &rounds[&id];
            let sid = if step["round"] == "first" {
                &seen[0]
            } else {
                seen.last().unwrap()
            }
            .clone();
            let input = ApprovalInput::new(step["approved"] == true, s("responder"));
            match coord.resume_child_approval(&id, &sid, &input).await {
                Ok(r) => remember(&mut ids, &mut rounds, None, &r),
                Err(err) => json!(["throws", snake_code(&err.to_string())]),
            }
        } else if let Some(alias) = step["cancel"].as_str() {
            let r = coord.cancel_child(&ids[alias].clone());
            match r.get("error").filter(|e| !e.is_null()) {
                Some(e) => json!([r["status"], e]),
                None => json!([r["status"], r["cancelled"] == true]),
            }
        } else if let Some(fields) = step.get("group") {
            let fields = fields_of(fields);
            let fields: Vec<&str> = fields.iter().map(String::as_str).collect();
            json!(["group", group(&coord, &fields)])
        } else if let Some(reason) = step["cancel_group"].as_str() {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64;
            store
                .as_ref()
                .unwrap()
                .cancel_run_group("default", &coord.group_id, reason, now)
                .unwrap();
            json!(["group_cancelled", reason])
        } else if step.get("notices").is_some() {
            let texts: Vec<String> = coord
                .drain_notices()
                .into_iter()
                .map(|n| {
                    let text = serde_json::to_value(n).unwrap()["text"]
                        .as_str()
                        .unwrap()
                        .to_string();
                    let status = text.split("status=").nth(1).unwrap();
                    let status: String = status
                        .chars()
                        .take_while(|c| c.is_alphanumeric() || *c == '_')
                        .collect();
                    let detail = text.split_once(']').unwrap().1.trim_start();
                    format!("{status}:{detail}")
                })
                .collect();
            json!(["notices", texts])
        } else if step.get("tool_log").is_some() {
            json!(["tool_log", log.lock().unwrap().clone()])
        } else if let Some(g) = step["until"].as_str() {
            gates[g].entered.acquire().await.unwrap().forget();
            json!(["entered", g])
        } else if let Some(g) = step["release"].as_str() {
            gates[g].released.add_permits(1);
            json!(["released", g])
        } else if let Some(over) = step.get("reopen") {
            coord = open(over);
            json!(["reopened", null])
        } else {
            panic!("unknown step {step}");
        };
        steps.push(projected);
    }

    let expect = &sc["expect"];
    let mut actual = json!({"steps": steps});
    if let Some(requests) = expect["requests"].as_object() {
        let mut out = serde_json::Map::new();
        for (agent_id, want) in requests {
            let want = want.as_array().unwrap();
            let got: Vec<Value> = models[agent_id]
                .recorded_requests()
                .iter()
                .map(project_request)
                .collect();
            let got = if got.len() == want.len() {
                got.iter()
                    .zip(want)
                    .map(|(g, w)| {
                        Value::Object(
                            w.as_object()
                                .unwrap()
                                .keys()
                                .map(|k| (k.clone(), g[k].clone()))
                                .collect(),
                        )
                    })
                    .collect()
            } else {
                got
            };
            out.insert(agent_id.clone(), json!(got));
        }
        actual["requests"] = Value::Object(out);
    }
    if expect.get("tool_log").is_some() {
        actual["tool_log"] = json!(log.lock().unwrap().clone());
    }
    if let Some(tainted) = expect["tainted"].as_object() {
        // TypeScript and Python track taint per child. The Rust coordinator shares one taint
        // cell with all of its children, so any tainted child reports the coordinator tainted.
        actual["tainted"] = Value::Object(
            tainted
                .keys()
                .map(|a| (a.clone(), json!(coord.is_tainted())))
                .collect(),
        );
    }
    if let Some(want) = expect.get("group") {
        let fields = fields_of(want);
        let fields: Vec<&str> = fields.iter().map(String::as_str).collect();
        actual["group"] = group(&coord, &fields);
    }
    if &actual == expect {
        return Ok(());
    }
    Err(format!(
        "{} (store={store_kind})\n  expected: {expect}\n  actual:   {actual}",
        sc["name"].as_str().unwrap()
    ))
}

#[tokio::test]
async fn shared_subagent_scenarios() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/subagent_scenarios.json")).unwrap();
    // Report every failing scenario, not only the first.
    let mut failures = Vec::new();
    for sc in fixture["scenarios"].as_array().unwrap() {
        let stores = sc.get("stores").cloned().unwrap_or(json!(["sqlite"]));
        for kind in stores.as_array().unwrap() {
            if let Err(failure) = run_scenario(&fixture, sc, kind.as_str().unwrap()).await {
                failures.push(failure);
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} scenario(s) failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
