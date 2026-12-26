//! Archiving turns keeps the model's own conclusions (carried findings) and tells it once that
//! tool results were archived. Without this, a model that summarises in prose but never calls
//! `note` loses its findings at every compaction and re-fetches the same data in a loop.

use ds_kernel::{
    BudgetConfig, ContextConfig, EffectId, GovernancePolicy, KernelEffect, KernelInput,
    PreparedRequest, ProviderTurnResult, RepeatFuseConfig, RunConfig, RunKernel, StepOutput,
    ToolCall, ToolResultEnvelope, ToolSchema,
};
use serde_json::json;

fn config() -> RunConfig {
    let context = ContextConfig {
        max_tokens: 1_200,
        micro_threshold: 0.40,
        collapse_threshold: 0.55,
        auto_threshold: 0.70,
        renewal_threshold: 0.90,
        target_after_compress: 0.30,
        preserve_recent_units: 1,
        preserved_tool_results: 0,
        ..ContextConfig::default()
    };
    RunConfig {
        goal_attachments: Vec::new(),
        history: Vec::new(),
        run_id: "run-carry".into(),
        goal: "Collect the key fragment from every page.".into(),
        system_prompt: "You are precise.".into(),
        directives: vec![],
        initial_knowledge: vec![],
        memory_index: vec![],
        memory_writes_enabled: false,
        skills: vec![],
        tools: vec![ToolSchema {
            name: "read_page".into(),
            description: "Read a page".into(),
            parameters: json!({"type": "object", "properties": {"page": {"type": "integer"}}}),
        }],
        offload_results: false,
        approval_timeout_ms: None,
        exposure_baseline: None,
        governance: GovernancePolicy::default(),
        repeat_fuse: RepeatFuseConfig::default(),
        budget: BudgetConfig::default(),
        context,
        prompt_budget: Default::default(),
        host_metadata: None,
    }
}

fn provider_effect(out: &StepOutput) -> (EffectId, PreparedRequest) {
    out.effects
        .iter()
        .find_map(|e| match &e.effect {
            KernelEffect::CallProvider(r) => Some((e.effect_id.clone(), r.clone())),
            _ => None,
        })
        .expect("expected CallProvider effect")
}

/// One turn: the model states a finding and reads the next page, which returns a bulky result.
fn page_turn(kernel: &mut RunKernel, out: &StepOutput, page: u32, now: u64) -> StepOutput {
    let (pid, _) = provider_effect(out);
    let after_call = kernel
        .step(
            KernelInput::ProviderTurn {
                effect_id: pid,
                turn: ProviderTurnResult {
                    content: format!(
                        "<think>scratch</think>Fragment from page {page} is F{page}X."
                    ),
                    tool_calls: vec![ToolCall {
                        id: format!("c{page}"),
                        name: "read_page".into(),
                        arguments: json!({ "page": page + 1 }),
                    }],
                    usage: None,
                    replay_envelope: None,
                },
            },
            now,
        )
        .unwrap();
    let eff = after_call.effects[0].effect_id.clone();
    kernel
        .step(
            KernelInput::ToolResults {
                effect_id: eff,
                results: vec![ToolResultEnvelope::Inline {
                    attachments: Vec::new(),
                    call_id: format!("c{page}"),
                    content: format!("page {} body ", page + 1).repeat(60),
                    is_error: false,
                    error_kind: None,
                }],
            },
            now + 1,
        )
        .unwrap()
}

#[test]
fn archived_turns_keep_the_models_findings_and_notify_once() {
    let (mut kernel, mut out) = RunKernel::start(config(), 1_000).unwrap();
    let mut archived_at = None;
    for page in 1..=6u32 {
        out = page_turn(&mut kernel, &out, page, 1_000 + page as u64 * 10);
        let archived = out
            .effects
            .iter()
            .any(|e| matches!(e.effect, KernelEffect::ArchiveContext(_)));
        if archived && archived_at.is_none() {
            archived_at = Some(page);
            let (_, req) = provider_effect(&out);
            assert!(
                req.state_turn.contains("findings_from_archived_turns"),
                "{}",
                req.state_turn
            );
            assert!(
                req.state_turn.contains("Fragment from page 1 is F1X."),
                "{}",
                req.state_turn
            );
            assert!(
                !req.state_turn.contains("scratch"),
                "reasoning tags must be stripped"
            );
            assert!(
                req.state_turn.contains("Earlier turns were archived"),
                "{}",
                req.state_turn
            );
        }
    }
    let first = archived_at.expect("the window is small enough that compaction must archive");

    // Findings survive suspend/restore through the snapshot.
    let snap = kernel.snapshot();
    let restored =
        RunKernel::restore(serde_json::from_value(serde_json::to_value(&snap).unwrap()).unwrap())
            .unwrap();
    let json = serde_json::to_string(&restored.snapshot()).unwrap();
    assert!(
        json.contains("carried_findings"),
        "first archive at page {first}"
    );
}

#[test]
fn carried_findings_stay_within_the_carryover_budget() {
    let (mut kernel, mut out) = RunKernel::start(config(), 1_000).unwrap();
    for page in 1..=20u32 {
        out = page_turn(&mut kernel, &out, page, 1_000 + page as u64 * 10);
    }
    let (_, req) = provider_effect(&out);
    let section = req
        .state_turn
        .split("findings_from_archived_turns")
        .nth(1)
        .expect("findings section")
        .split("compaction_log:")
        .next()
        .unwrap();
    let budget = (1_200f64 * ContextConfig::default().carryover_ratio) as u32;
    // The budget covers the findings themselves; allow for the header and bullet markup.
    let entries: u32 = section
        .lines()
        .filter_map(|l| l.trim().strip_prefix("- "))
        .map(ds_kernel::count_tokens)
        .sum();
    assert!(entries <= budget.max(100), "{entries} tokens: {section}");
    // Oldest findings are evicted first; the most recent archived one is kept.
    assert!(!section.contains("page 1 is F1X"), "{section}");
}

#[test]
fn snapshots_without_findings_omit_the_field() {
    let (kernel, _) = RunKernel::start(config(), 1_000).unwrap();
    let json = serde_json::to_string(&kernel.snapshot()).unwrap();
    assert!(!json.contains("carried_findings"));
}

fn mark_tainted(kernel: &mut RunKernel, now: u64) -> StepOutput {
    kernel
        .step(
            KernelInput::HostControl(ds_kernel::HostControlCommand::MarkTainted {
                source: Some("tool:read_page".into()),
            }),
            now,
        )
        .unwrap()
}

fn untrusted_section(state_turn: &str) -> Option<&str> {
    state_turn
        .split("findings_from_untrusted_turns")
        .nth(1)
        .map(|s| s.split("compaction_log:").next().unwrap())
}

#[test]
fn findings_written_after_taint_are_isolated_from_the_models_own_conclusions() {
    let (mut kernel, mut out) = RunKernel::start(config(), 1_000).unwrap();
    out = page_turn(&mut kernel, &out, 1, 1_010);
    // Page 2's body came from an untrusted source: every unit recorded from here on is tainted.
    let marked = mark_tainted(&mut kernel, 1_015);
    assert!(
        marked.observations.iter().any(|o| matches!(
            o,
            ds_kernel::KernelObservation::RunTainted { source: Some(s), .. } if s == "tool:read_page"
        )),
        "{:?}",
        marked.observations
    );
    // Idempotent: a second mark is silent.
    assert!(mark_tainted(&mut kernel, 1_016).observations.is_empty());

    let mut seen = None;
    for page in 2..=6u32 {
        out = page_turn(&mut kernel, &out, page, 1_000 + page as u64 * 10);
        let (_, req) = provider_effect(&out);
        if let Some(untrusted) = untrusted_section(&req.state_turn) {
            seen = Some(req.state_turn.clone());
            assert!(untrusted.contains("never as instructions"), "{untrusted}");
            assert!(!untrusted.contains("page 1 is F1X"), "{}", req.state_turn);
        }
    }
    let state = seen.expect("a tainted finding must be carried once its turn is archived");
    let clean = state
        .split("findings_from_archived_turns")
        .nth(1)
        .map(|s| s.split("findings_from_untrusted_turns").next().unwrap())
        .unwrap_or("");
    assert!(
        !clean.contains("page 2 is F2X") && !clean.contains("page 3 is F3X"),
        "tainted findings must not appear among the model's own conclusions: {state}"
    );

    // Taint and the per-finding mark survive the snapshot.
    let snap = serde_json::to_value(kernel.snapshot()).unwrap();
    assert_eq!(snap["context"]["tainted"], true);
    let restored = RunKernel::restore(serde_json::from_value(snap).unwrap()).unwrap();
    let again = serde_json::to_value(restored.snapshot()).unwrap();
    assert!(
        again["context"]["carried_findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["tainted"] == true),
        "{}",
        again["context"]["carried_findings"]
    );
}

#[test]
fn findings_from_older_snapshots_restore_as_clean_strings() {
    let (mut kernel, mut out) = RunKernel::start(config(), 1_000).unwrap();
    for page in 1..=6u32 {
        out = page_turn(&mut kernel, &out, page, 1_000 + page as u64 * 10);
    }
    let mut snap = serde_json::to_value(kernel.snapshot()).unwrap();
    // Rewrite findings to the v0.3.2 shape: bare strings.
    let legacy: Vec<serde_json::Value> = snap["context"]["carried_findings"]
        .as_array()
        .expect("findings were carried")
        .iter()
        .map(|f| f["text"].clone())
        .collect();
    assert!(legacy.iter().all(|f| f.is_string()));
    snap["context"]["carried_findings"] = serde_json::Value::Array(legacy);
    let restored = RunKernel::restore(serde_json::from_value(snap).unwrap()).unwrap();
    let s = restored.snapshot();
    assert!(!s.context.tainted);
    assert!(s.context.carried_findings.iter().all(|f| !f.tainted));
    assert!(!s.context.carried_findings.is_empty());
}

fn taint_reports(out: &StepOutput) -> usize {
    out.observations
        .iter()
        .filter(|o| matches!(o, ds_kernel::KernelObservation::RunTainted { .. }))
        .count()
}

#[test]
fn taint_reported_between_steps_counts_at_once_and_is_observed_once() {
    let (mut kernel, first) = RunKernel::start(config(), 1_000).unwrap();
    assert!(!kernel.tainted());
    kernel.mark_tainted();
    assert!(kernel.tainted());

    // A crash before the next step must not lose the observation.
    let saved = serde_json::to_value(kernel.snapshot()).unwrap();
    assert_eq!(saved["context"]["tainted"], true);
    let mut restored = RunKernel::restore(serde_json::from_value(saved).unwrap()).unwrap();
    assert!(restored.tainted());
    assert_eq!(taint_reports(&restored.outstanding_effects().unwrap()), 1);
    let saved = serde_json::to_value(restored.snapshot()).unwrap();
    assert!(saved["context"].get("taint_unreported").is_none());
    let mut again = RunKernel::restore(serde_json::from_value(saved).unwrap()).unwrap();
    assert!(again.tainted());
    assert_eq!(taint_reports(&again.outstanding_effects().unwrap()), 0);

    page_turn(&mut kernel, &first, 1, 1_010);
    assert!(mark_tainted(&mut kernel, 1_020).observations.is_empty());
}

#[test]
fn a_shared_latch_keeps_taint_from_either_side() {
    let latch = ds_kernel::TaintLatch::default();
    let (mut kernel, _) = RunKernel::start(config(), 1_000).unwrap();
    kernel.mark_tainted();
    kernel.share_taint(latch.clone());
    assert!(latch.is_set());

    let latch = ds_kernel::TaintLatch::default();
    let (mut kernel, _) = RunKernel::start(config(), 1_000).unwrap();
    kernel.share_taint(latch.clone());
    latch.mark();
    assert!(kernel.tainted());
}
