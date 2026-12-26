//! Conversation history (`RunConfig::history`) and attachments (images) carried through the kernel.

use ds_kernel::{
    Attachment, ContextConfig, DEFAULT_ATTACHMENT_TOKENS, EffectId, KernelEffect, KernelFault,
    KernelInput, KernelSnapshot, PreparedRequest, ProviderTurnResult, RunConfig, RunKernel,
    StepOutput, ToolCall, ToolResultEnvelope, ToolSchema, TurnMessage,
};
use pretty_assertions::assert_eq;
use serde_json::json;

fn config(goal: &str) -> RunConfig {
    RunConfig {
        run_id: "run-h".into(),
        goal: goal.into(),
        goal_attachments: Vec::new(),
        history: Vec::new(),
        system_prompt: "You are concise.".into(),
        directives: Vec::new(),
        initial_knowledge: Vec::new(),
        memory_index: Vec::new(),
        memory_writes_enabled: false,
        skills: Vec::new(),
        tools: vec![ToolSchema {
            name: "screenshot".into(),
            description: "Take a screenshot.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        }],
        offload_results: false,
        approval_timeout_ms: None,
        exposure_baseline: None,
        governance: Default::default(),
        repeat_fuse: Default::default(),
        budget: Default::default(),
        context: ContextConfig::default(),
        prompt_budget: Default::default(),
        host_metadata: None,
    }
}

fn image(data: &str) -> Attachment {
    Attachment {
        media_type: "image/png".into(),
        data: Some(data.into()),
        blob_ref: None,
        sha256: None,
        byte_len: None,
        name: None,
        token_estimate: None,
    }
}

fn user(content: &str) -> TurnMessage {
    TurnMessage::User {
        content: content.into(),
        attachments: Vec::new(),
    }
}

fn assistant(content: &str, calls: &[(&str, &str)]) -> TurnMessage {
    TurnMessage::Assistant {
        content: content.into(),
        tool_calls: calls
            .iter()
            .map(|(id, name)| ToolCall {
                id: (*id).into(),
                name: (*name).into(),
                arguments: json!({}),
            })
            .collect(),
        replay_envelope: None,
    }
}

fn tool(call_id: &str, content: &str) -> TurnMessage {
    TurnMessage::Tool {
        call_id: call_id.into(),
        tool_name: "screenshot".into(),
        content: content.into(),
        is_error: false,
        attachments: Vec::new(),
    }
}

fn provider_request(out: &StepOutput) -> (EffectId, PreparedRequest) {
    out.effects
        .iter()
        .find_map(|e| match &e.effect {
            KernelEffect::CallProvider(req) => Some((e.effect_id.clone(), req.clone())),
            _ => None,
        })
        .expect("a CallProvider effect")
}

fn conversation() -> Vec<TurnMessage> {
    vec![
        user("What is on the home page?"),
        assistant("Let me look.", &[("h1", "screenshot")]),
        tool("h1", "captured"),
        assistant("A hero banner and a sign-up form.", &[]),
        user("Make the banner blue."),
        assistant("Done.", &[]),
    ]
}

#[test]
fn history_is_sent_before_the_goal_in_order() {
    let mut cfg = config("Now make it green.");
    cfg.history = conversation();
    let (_kernel, out) = RunKernel::start(cfg, 1_000).unwrap();
    let (_, req) = provider_request(&out);

    assert_eq!(req.turns, conversation());
    assert!(req.state_turn.contains("goal: Now make it green."));
    assert_eq!(req.fingerprint.turn_unit_hashes.len(), 3);
}

#[test]
fn seeded_history_is_not_kept_twice_and_survives_restore() {
    let mut cfg = config("Continue.");
    cfg.history = conversation();
    let (kernel, out) = RunKernel::start(cfg, 1_000).unwrap();
    let (_, req) = provider_request(&out);

    let snap = kernel.snapshot();
    assert!(
        snap.config.history.is_empty(),
        "history lives in the context, not the config"
    );
    let json = serde_json::to_value(&snap).unwrap();
    assert!(json["config"].get("history").is_none());

    let restored: KernelSnapshot = serde_json::from_value(json).unwrap();
    let mut restored = RunKernel::restore(restored).unwrap();
    assert_eq!(restored.snapshot(), snap);

    // Both kernels render the same next request, history included.
    let mut original = kernel;
    let (eff, _) = provider_request(&out);
    let next = |k: &mut RunKernel| {
        let out = k
            .step(
                KernelInput::ProviderTurn {
                    effect_id: eff.clone(),
                    turn: ProviderTurnResult {
                        content: "".into(),
                        tool_calls: vec![ToolCall {
                            id: "n1".into(),
                            name: "screenshot".into(),
                            arguments: json!({}),
                        }],
                        usage: None,
                        replay_envelope: None,
                    },
                },
                2_000,
            )
            .unwrap();
        let exec = out.effects[0].effect_id.clone();
        let out = k
            .step(
                KernelInput::ToolResults {
                    effect_id: exec,
                    results: vec![ToolResultEnvelope::Inline {
                        call_id: "n1".into(),
                        content: "ok".into(),
                        is_error: false,
                        error_kind: None,
                        attachments: Vec::new(),
                    }],
                },
                2_001,
            )
            .unwrap();
        provider_request(&out).1
    };
    let a = next(&mut original);
    let b = next(&mut restored);
    assert_eq!(a, b);
    assert_eq!(a.turns[..req.turns.len()], req.turns[..]);
}

#[test]
fn malformed_history_is_rejected() {
    let cases: Vec<(Vec<TurnMessage>, &str)> = vec![
        (vec![tool("x", "orphan")], "no assistant tool call"),
        (
            vec![user("hi"), assistant("", &[("a", "screenshot")])],
            "has no tool message",
        ),
        (
            vec![assistant("", &[("a", "screenshot")]), tool("b", "wrong id")],
            "answers no tool call",
        ),
        (
            vec![
                assistant("", &[("a", "screenshot")]),
                tool("a", "1"),
                tool("a", "2"),
            ],
            "answered twice",
        ),
        (
            vec![TurnMessage::User {
                content: "look".into(),
                attachments: vec![Attachment {
                    blob_ref: Some("b".into()),
                    ..image("AAAA")
                }],
            }],
            "exactly one of data and blob_ref",
        ),
    ];
    for (history, expected) in cases {
        let mut cfg = config("x");
        cfg.history = history;
        match RunKernel::start(cfg, 0) {
            Err(KernelFault::InvalidConfig(msg)) => {
                assert!(
                    msg.contains(expected),
                    "{msg:?} should mention {expected:?}"
                )
            }
            other => panic!(
                "expected InvalidConfig mentioning {expected:?}, got {:?}",
                other.map(|_| ())
            ),
        }
    }
}

#[test]
fn goal_attachments_ride_with_every_state_turn_and_count_toward_tokens() {
    let plain = RunKernel::start(config("Describe this."), 0).unwrap().1;
    let (_, plain_req) = provider_request(&plain);
    assert!(plain_req.state_attachments.is_empty());

    let mut cfg = config("Describe this.");
    cfg.goal_attachments = vec![image("iVBORw0KGgo=")];
    let (mut kernel, out) = RunKernel::start(cfg, 0).unwrap();
    let (eff, req) = provider_request(&out);
    assert_eq!(req.state_attachments, vec![image("iVBORw0KGgo=")]);
    assert_eq!(
        req.estimated_tokens,
        plain_req.estimated_tokens + DEFAULT_ATTACHMENT_TOKENS
    );

    let next = kernel
        .step(
            KernelInput::ProviderTurn {
                effect_id: eff,
                turn: ProviderTurnResult {
                    content: "".into(),
                    tool_calls: vec![ToolCall {
                        id: "c1".into(),
                        name: "screenshot".into(),
                        arguments: json!({}),
                    }],
                    usage: None,
                    replay_envelope: None,
                },
            },
            1,
        )
        .unwrap();
    let exec = next.effects[0].effect_id.clone();
    let after_tool = kernel
        .step(
            KernelInput::ToolResults {
                effect_id: exec,
                results: vec![ToolResultEnvelope::Inline {
                    call_id: "c1".into(),
                    content: "captured".into(),
                    is_error: false,
                    error_kind: None,
                    attachments: vec![image("c2NyZWVu")],
                }],
            },
            2,
        )
        .unwrap();
    let (_, req2) = provider_request(&after_tool);
    assert_eq!(req2.state_attachments, vec![image("iVBORw0KGgo=")]);
    match req2.turns.last().unwrap() {
        TurnMessage::Tool {
            attachments,
            content,
            ..
        } => {
            assert_eq!(content, "captured");
            assert_eq!(attachments, &vec![image("c2NyZWVu")]);
        }
        other => panic!("expected the tool message last, got {other:?}"),
    }
}

#[test]
fn messages_without_attachments_serialize_exactly_as_in_0_3_0() {
    // Turn-unit fingerprints hash the serialized messages: a text-only message must not change.
    assert_eq!(
        serde_json::to_value(user("hi")).unwrap(),
        json!({ "role": "user", "content": "hi" })
    );
    assert_eq!(
        serde_json::to_value(tool("c", "ok")).unwrap(),
        json!({ "role": "tool", "call_id": "c", "tool_name": "screenshot", "content": "ok", "is_error": false })
    );
    let old: TurnMessage =
        serde_json::from_value(json!({ "role": "user", "content": "hi" })).unwrap();
    assert_eq!(old, user("hi"));
    let cfg = serde_json::to_value(config("x")).unwrap();
    assert!(cfg.get("history").is_none() && cfg.get("goal_attachments").is_none());
    let env: ToolResultEnvelope = serde_json::from_value(
        json!({ "kind": "inline", "call_id": "c", "content": "ok", "is_error": false }),
    )
    .unwrap();
    assert!(
        matches!(env, ToolResultEnvelope::Inline { ref attachments, .. } if attachments.is_empty())
    );
}

#[test]
fn micro_compaction_drops_attachments_of_old_tool_results() {
    let mut cfg = config("Keep going.");
    cfg.context = ContextConfig {
        max_tokens: 8_000,
        preserve_recent_units: 1,
        preserved_tool_results: 0,
        knowledge_budget_ratio: 0.0,
        ..ContextConfig::default()
    };
    // Three old screenshots (3 × 1,600 tokens) push the context past the micro threshold.
    let mut history = Vec::new();
    for i in 0..3 {
        let id = format!("s{i}");
        history.push(user(&format!("Screenshot {i}, please.")));
        history.push(assistant("", &[(id.as_str(), "screenshot")]));
        history.push(TurnMessage::Tool {
            call_id: id.clone(),
            tool_name: "screenshot".into(),
            content: format!("shot {i}"),
            is_error: false,
            attachments: vec![image("AAAA")],
        });
    }
    history.push(user("Thanks."));
    history.push(assistant("You're welcome.", &[]));
    cfg.history = history;

    let (mut kernel, out) = RunKernel::start(cfg, 0).unwrap();
    let (eff, req) = provider_request(&out);
    let images = |r: &PreparedRequest| {
        r.turns
            .iter()
            .filter(
                |m| matches!(m, TurnMessage::Tool { attachments, .. } if !attachments.is_empty()),
            )
            .count()
    };
    assert_eq!(images(&req), 3, "the first request is not compacted");

    // The next request runs compaction.
    let out = kernel
        .step(
            KernelInput::ProviderTurn {
                effect_id: eff,
                turn: ProviderTurnResult {
                    content: "".into(),
                    tool_calls: vec![ToolCall {
                        id: "n1".into(),
                        name: "screenshot".into(),
                        arguments: json!({}),
                    }],
                    usage: None,
                    replay_envelope: None,
                },
            },
            1,
        )
        .unwrap();
    let exec = out.effects[0].effect_id.clone();
    let out = kernel
        .step(
            KernelInput::ToolResults {
                effect_id: exec,
                results: vec![ToolResultEnvelope::Inline {
                    call_id: "n1".into(),
                    content: "fresh".into(),
                    is_error: false,
                    error_kind: None,
                    attachments: vec![image("BBBB")],
                }],
            },
            2,
        )
        .unwrap();
    let (_, req2) = provider_request(&out);
    assert_eq!(images(&req2), 1, "only the newest unit keeps its image");
    let removed = req2
        .turns
        .iter()
        .filter(|m| matches!(m, TurnMessage::Tool { content, .. } if content.contains("attachment removed to save context")))
        .count();
    assert_eq!(removed, 3);
    assert!(req2.estimated_tokens < req.estimated_tokens + DEFAULT_ATTACHMENT_TOKENS);
}
