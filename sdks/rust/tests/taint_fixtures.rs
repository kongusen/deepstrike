//! Runs fixtures/taint_cases.json through the Rust SDK and the kernel.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use ds_kernel::{
    GovernancePolicy, KernelInput, KernelSnapshot, ProviderTurnResult, RunConfig, RunKernel,
    StepOutput, SuspensionKind,
};
use ds_sdk::{
    AgentSpec, ApprovalInput, ReplayProvider, RiskClassification, RiskClassifier,
    RiskClassifierInput, RunAgentOptions, RunOutcome, SideEffect, TaintGuard, TrustTier,
    approval_resolution, fn_tool, resume_agent, run_agent,
};
use serde_json::{Value, json};

fn fixture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/taint_cases.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("json")
}

struct AllowAll(Arc<Mutex<usize>>);

#[async_trait]
impl RiskClassifier for AllowAll {
    async fn classify(&self, _input: RiskClassifierInput) -> Result<RiskClassification, String> {
        *self.0.lock().unwrap() += 1;
        Ok(RiskClassification::Allow)
    }
}

type Counts = Arc<Mutex<BTreeMap<String, usize>>>;

fn make_tool(spec: &Value, counts: Counts) -> ds_sdk::ToolDef {
    let name = spec["name"].as_str().unwrap().to_string();
    let behavior = spec["behavior"].as_str().unwrap().to_string();
    let result = spec["result"].as_str().unwrap().to_string();
    let trust: TrustTier = serde_json::from_value(spec["trust_tier"].clone()).unwrap();
    let side: SideEffect = serde_json::from_value(spec["side_effect"].clone()).unwrap();
    let tool_name = name.clone();
    let def = fn_tool(
        name.clone(),
        name,
        json!({ "type": "object" }),
        trust,
        side,
        move |_args, ctx| {
            let counts = counts.clone();
            let behavior = behavior.clone();
            let result = result.clone();
            let tool_name = tool_name.clone();
            async move {
                *counts.lock().unwrap().entry(tool_name).or_default() += 1;
                match behavior.as_str() {
                    "throw" => Err(result),
                    "mark_tainted" => {
                        ctx.mark_tainted();
                        Ok(result)
                    }
                    _ => Ok(result),
                }
            }
        },
    );
    if spec["sensitive"].as_bool().unwrap_or(false) {
        def.sensitive()
    } else {
        def
    }
}

fn check_stage(
    case: &Value,
    i: usize,
    out: &RunOutcome,
    counts: &Counts,
    classifier_calls: &Arc<Mutex<usize>>,
) {
    let e = &case["stages"][i]["expect"];
    let name = case["name"].as_str().unwrap();
    let where_ = format!("{name} stage {i}");
    let status = match out {
        RunOutcome::Completed { .. } => "completed",
        RunOutcome::Suspended { .. } => "suspended",
        other => panic!("{where_}: unexpected outcome {other:?}"),
    };
    assert_eq!(status, e["status"].as_str().unwrap(), "{where_}");
    if let RunOutcome::Suspended { spec, snapshot, .. } = out {
        if let SuspensionKind::Approval { requests } = &spec.kind {
            if let Some(cid) = e["call_id"].as_str() {
                assert_eq!(requests[0].call_id, cid, "{where_}");
            }
            if let Some(hint) = e["risk_hint"].as_str() {
                assert_eq!(requests[0].risk_hint.as_deref(), Some(hint), "{where_}");
            }
        } else {
            panic!("{where_}: expected an approval suspension");
        }
        if let Some(t) = e["kernel_tainted"].as_bool() {
            assert_eq!(snapshot.context.tainted, t, "{where_}");
        }
    }
    if let Some(map) = e["exec_counts"].as_object() {
        let counts = counts.lock().unwrap();
        for (tool, n) in map {
            assert_eq!(
                counts.get(tool).copied().unwrap_or(0) as u64,
                n.as_u64().unwrap(),
                "{where_}: {tool}"
            );
        }
    }
    if let Some(n) = e["classifier_calls"].as_u64() {
        assert_eq!(
            *classifier_calls.lock().unwrap() as u64,
            n,
            "{where_}: classifier"
        );
    }
}

#[tokio::test]
async fn rust_sdk_passes_the_taint_host_cases() {
    let fx = fixture();
    for case in fx["host_cases"].as_array().unwrap() {
        let counts: Counts = Arc::new(Mutex::new(BTreeMap::new()));
        let classifier_calls = Arc::new(Mutex::new(0usize));
        let script: Vec<ProviderTurnResult> =
            serde_json::from_value(case["script"].clone()).unwrap();
        let tools: Vec<_> = case["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| make_tool(t, counts.clone()))
            .collect();
        let mut spec = AgentSpec::new(
            format!("fx-{}", case["name"].as_str().unwrap()),
            Arc::new(ReplayProvider::from_results(script)),
        )
        .with_tools(tools);
        if case["taint_guard"].as_str() == Some("off") {
            spec = spec.with_taint_guard(TaintGuard::Off);
        }
        if !case["governance"].is_null() {
            let policy: GovernancePolicy =
                serde_json::from_value(case["governance"].clone()).unwrap();
            spec = spec.with_governance(policy);
        }
        if case["classifier"].as_str() == Some("allow_all") {
            spec = spec.with_risk_classifier(
                Arc::new(AllowAll(classifier_calls.clone())),
                Duration::from_secs(5),
            );
        }
        let trigger = case["trigger_trust"]
            .as_str()
            .unwrap_or("trusted")
            .to_string();
        let mut out = run_agent(
            &spec,
            case["goal"].as_str().unwrap(),
            RunAgentOptions {
                trigger_trust: trigger,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        check_stage(case, 0, &out, &counts, &classifier_calls);
        for i in 1..case["stages"].as_array().unwrap().len() {
            let RunOutcome::Suspended {
                run_id,
                spec: susp,
                snapshot,
            } = out
            else {
                panic!("{}: stage {i} resumes a suspension", case["name"]);
            };
            let approved = case["stages"][i]["resume"]["approved"].as_bool().unwrap();
            let resolution =
                approval_resolution(&susp.kind, &ApprovalInput::new(approved, "fixture")).unwrap();
            out = resume_agent(
                &spec,
                run_id,
                *snapshot,
                susp.suspension_id,
                resolution,
                RunAgentOptions::default(),
            )
            .await
            .unwrap();
            check_stage(case, i, &out, &counts, &classifier_calls);
        }
    }
}

fn section<'a>(state_turn: &'a str, name: &str) -> Option<String> {
    let lines: Vec<&'a str> = state_turn.split('\n').collect();
    let at = lines.iter().position(|l| l.starts_with(name))?;
    let mut out = vec![lines[at]];
    for l in &lines[at + 1..] {
        if !l.starts_with("  ") {
            break;
        }
        out.push(l);
    }
    Some(out.join("\n"))
}

fn effect_of(out: &StepOutput, kind: &str) -> Option<Value> {
    let v = serde_json::to_value(out).unwrap();
    v["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["effect"]["type"] == kind)
        .cloned()
}

/// Steps a kernel case. A host_control step yields no effects, so the pending provider call is
/// remembered across steps.
struct KernelDriver {
    kernel: RunKernel,
    out: StepOutput,
    now: u64,
    observations: Vec<Value>,
    pending: Option<Value>,
    last_request: Option<Value>,
}

impl KernelDriver {
    fn new(kernel: RunKernel, first: StepOutput) -> Self {
        let pending = effect_of(&first, "call_provider");
        let mut d = Self {
            kernel,
            now: 1_000,
            observations: Vec::new(),
            last_request: pending.as_ref().map(|p| p["effect"].clone()),
            pending,
            out: first,
        };
        d.record();
        d
    }

    fn record(&mut self) {
        let obs = serde_json::to_value(&self.out.observations).unwrap();
        self.observations
            .extend(obs.as_array().unwrap().iter().cloned());
    }

    fn step(&mut self, input: Value) {
        self.now += 1;
        let input: KernelInput = serde_json::from_value(input).unwrap();
        self.out = self.kernel.step(input, self.now).unwrap();
        self.record();
        if let Some(call) = effect_of(&self.out, "call_provider") {
            self.last_request = Some(call["effect"].clone());
            self.pending = Some(call);
        }
    }
}

#[test]
fn rust_kernel_passes_the_taint_kernel_cases() {
    let fx = fixture();
    for case in fx["kernel_cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let config: RunConfig = serde_json::from_value(case["config"].clone()).unwrap();
        let (kernel, first) = RunKernel::start(config, 1_000).unwrap();
        let mut d = KernelDriver::new(kernel, first);
        for s in case["steps"].as_array().unwrap() {
            if let Some(m) = s.get("mark_tainted") {
                let mut cmd = json!({ "type": "host_control", "cmd": "mark_tainted" });
                if let Some(src) = m.as_str() {
                    cmd["source"] = json!(src);
                }
                d.step(cmd);
                continue;
            }
            let eid = d.pending.as_ref().expect("pending provider call")["effect_id"].clone();
            d.step(json!({ "type": "provider_turn", "effect_id": eid, "turn": s["provider"] }));
            if let Some(results) = s["tool_results"].as_array() {
                let eid =
                    effect_of(&d.out, "execute_tools").expect("execute_tools")["effect_id"].clone();
                let results: Vec<Value> = results
                    .iter()
                    .map(|r| {
                        json!({
                            "kind": "inline",
                            "call_id": r["call_id"],
                            "content": r["content"].as_str().unwrap()
                                .repeat(r["repeat"].as_u64().unwrap_or(1) as usize),
                            "is_error": false,
                        })
                    })
                    .collect();
                d.step(json!({ "type": "tool_results", "effect_id": eid, "results": results }));
            }
        }
        let KernelDriver {
            kernel,
            observations,
            last_request,
            ..
        } = d;

        let e = &case["expect"];
        let snapshot: KernelSnapshot = kernel.snapshot();
        let state_turn = last_request.unwrap()["state_turn"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(
            snapshot.context.tainted,
            e["snapshot_tainted"].as_bool().unwrap(),
            "{name}"
        );
        for (kind, n) in e["observation_counts"].as_object().unwrap() {
            let got = observations.iter().filter(|o| o["kind"] == *kind).count() as u64;
            assert_eq!(got, n.as_u64().unwrap(), "{name}: {kind}");
        }
        for (sec, rule) in e["sections"].as_object().unwrap() {
            let body = section(&state_turn, sec);
            if rule["missing"].as_bool() == Some(true) {
                assert!(
                    body.is_none(),
                    "{name}: {sec} should be missing\n{state_turn}"
                );
                continue;
            }
            let body = body.unwrap_or_else(|| panic!("{name}: {sec} missing\n{state_turn}"));
            for t in rule["contains"].as_array().unwrap() {
                let t = t.as_str().unwrap();
                assert!(body.contains(t), "{name}: {sec} lacks {t}\n{state_turn}");
            }
            for t in rule["absent"].as_array().unwrap() {
                let t = t.as_str().unwrap();
                assert!(!body.contains(t), "{name}: {sec} has {t}\n{state_turn}");
            }
        }
        for t in e["state_turn_contains"].as_array().unwrap() {
            let t = t.as_str().unwrap();
            assert!(state_turn.contains(t), "{name}: lacks {t}\n{state_turn}");
        }
    }
}
