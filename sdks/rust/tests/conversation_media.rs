//! 0.3.1: conversation history, attachments (images, PDFs) and streaming provider output.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ds_kernel::{
    GovernancePolicy, PermissionAction, PermissionRule, PreparedRequest, ProviderTurnResult,
    ToolCall, TurnMessage,
};
use ds_runtime::InMemoryBlobStore;
use ds_sdk::advanced::openai_max_tokens_param;
use ds_sdk::{
    AgentRuntime, AgentSpec, AnthropicProvider, DeltaSink, GeminiProvider, LlmProvider,
    OpenAiProvider, OpenAiResponsesProvider, ProviderDelta, ReplayProvider, RunAgentOptions,
    RunEvent, RunOutcome, SdkError, SideEffect, TrustTier, attachment, fn_tool, run_agent,
    tool_result,
};
use ds_store_sqlite::SqliteAgentStore;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake-image-bytes";

fn text_turn(content: &str) -> ProviderTurnResult {
    ProviderTurnResult {
        content: content.into(),
        tool_calls: vec![],
        usage: None,
        replay_envelope: None,
    }
}

fn call_turn(id: &str, name: &str, arguments: Value) -> ProviderTurnResult {
    ProviderTurnResult {
        content: String::new(),
        tool_calls: vec![ToolCall {
            id: id.into(),
            name: name.into(),
            arguments,
        }],
        usage: None,
        replay_envelope: None,
    }
}

fn sample_history() -> Vec<TurnMessage> {
    vec![
        TurnMessage::User {
            content: "What is 6 times 7?".into(),
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: "Let me compute it.".into(),
            tool_calls: vec![ToolCall {
                id: "h1".into(),
                name: "calc".into(),
                arguments: json!({ "expr": "6*7" }),
            }],
            replay_envelope: None,
        },
        TurnMessage::Tool {
            call_id: "h1".into(),
            tool_name: "calc".into(),
            content: "42".into(),
            is_error: false,
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: "It is 42.".into(),
            tool_calls: vec![],
            replay_envelope: None,
        },
    ]
}

/// A tool whose call the governance policy defers, so the run suspends with its snapshot.
fn deferred_spec(provider: Arc<ReplayProvider>) -> AgentSpec {
    let tool = fn_tool(
        "deploy",
        "Deploy",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        |_args, _ctx| async { Ok("deployed".to_string()) },
    );
    AgentSpec::new("media", provider)
        .with_tools([tool])
        .with_governance(GovernancePolicy {
            rules: vec![PermissionRule {
                tool_pattern: "deploy".into(),
                action: PermissionAction::Defer,
            }],
            ..Default::default()
        })
}

#[tokio::test]
async fn duration_limits_apply_to_tool_calls_and_the_whole_run() {
    let slow = ds_sdk::ToolBuilder::new("slow", "Wait indefinitely")
        .execute(|_, _| std::future::pending());
    let model = Arc::new(ReplayProvider::from_results([
        call_turn("a", "slow", json!({})),
        text_turn("handled"),
        call_turn("b", "slow", json!({})),
    ]));
    let spec = AgentSpec::new("timer", model.clone())
        .with_tools([slow])
        .with_default_tool_timeout(Duration::from_millis(5))
        .with_max_run_wall(Duration::from_secs(2));
    let outcome = spec.run("First").await.unwrap();
    assert!(matches!(outcome, RunOutcome::Completed { .. }));
    assert!(model.recorded_requests()[1].turns.iter().any(|turn| {
        matches!(turn, TurnMessage::Tool { content, is_error: true, .. } if content.contains("timed out after 5ms"))
    }));
    let outcome = run_agent(
        &spec,
        "Second",
        RunAgentOptions {
            default_tool_timeout: Some(Duration::from_secs(2)),
            max_run_wall: Some(Duration::from_millis(20)),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(outcome, RunOutcome::Cancelled { .. }),
        "{outcome:?}"
    );
}

#[tokio::test]
async fn continue_from_carries_visible_messages_attachments_and_trust() {
    let mut lookup = call_turn("q", "lookup", json!({}));
    lookup.content = "private plan".into();
    let model = Arc::new(ReplayProvider::from_results([
        lookup,
        text_turn("42"),
        text_turn("84"),
        text_turn("85"),
    ]));
    let tool = ds_sdk::ToolBuilder::new("lookup", "Read")
        .side_effect(ds_sdk::SideEffect::ReadOnly)
        .execute(|_, _| async { Ok("private result".to_string()) });
    let spec = AgentSpec::new("chat", model.clone()).with_tools([tool]);
    let first = run_agent(
        &spec,
        "Read",
        RunAgentOptions {
            attachments: vec![attachment("image/png", PNG)],
            trigger_trust: "untrusted_external".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let RunOutcome::Completed {
        messages, run_id, ..
    } = &first
    else {
        panic!("{first:?}")
    };
    assert_eq!(messages.len(), 2);
    assert!(
        matches!(&messages[0], TurnMessage::User {content, attachments}
        if content == "Read" && attachments == &[attachment("image/png", PNG)])
    );
    assert!(
        matches!(&messages[1], TurnMessage::Assistant {content, tool_calls, replay_envelope: None}
        if content == "42" && tool_calls.is_empty())
    );
    let second = ds_sdk::stream_agent(
        &spec,
        "Double",
        RunAgentOptions::continue_from(&first).unwrap(),
    )
    .into_outcome()
    .await
    .unwrap();
    assert_eq!(model.recorded_requests()[2].turns, *messages);
    let RunOutcome::Completed {
        messages,
        run_id: second_id,
        tainted: true,
        ..
    } = &second
    else {
        panic!("{second:?}")
    };
    assert_ne!(run_id, second_id);
    let third = run_agent(
        &spec,
        "Add one",
        RunAgentOptions::continue_from(&second).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(model.recorded_requests()[3].turns, *messages);
    let RunOutcome::Completed {
        messages,
        tainted: true,
        ..
    } = third
    else {
        panic!("{third:?}")
    };
    let content: Vec<_> = messages
        .iter()
        .map(|m| match m {
            TurnMessage::User { content, .. } | TurnMessage::Assistant { content, .. } => {
                content.as_str()
            }
            _ => panic!("unexpected internal tool message"),
        })
        .collect();
    assert_eq!(content, ["Read", "42", "Double", "84", "Add one", "85"]);
}

#[tokio::test]
async fn history_is_sent_before_the_goal() {
    let provider = Arc::new(ReplayProvider::from_results([text_turn(
        "And doubled, 84.",
    )]));
    let spec = AgentSpec::new("history", provider.clone());
    let out = run_agent(
        &spec,
        "Now double it.",
        RunAgentOptions {
            history: sample_history(),
            ..Default::default()
        },
    )
    .await
    .expect("run");
    assert!(
        matches!(out, RunOutcome::Completed { ref output, .. } if output == "And doubled, 84.")
    );

    let req = &provider.recorded_requests()[0];
    assert_eq!(req.turns, sample_history());
    assert!(req.state_turn.contains("Now double it."));
}

#[tokio::test]
async fn malformed_history_is_rejected() {
    let provider = Arc::new(ReplayProvider::from_results([text_turn("unused")]));
    let spec = AgentSpec::new("history", provider.clone());
    let err = run_agent(
        &spec,
        "go",
        RunAgentOptions {
            history: vec![TurnMessage::Tool {
                call_id: "x".into(),
                tool_name: "calc".into(),
                content: "1".into(),
                is_error: false,
                attachments: vec![],
            }],
            ..Default::default()
        },
    )
    .await
    .expect_err("history without its tool call");
    assert!(matches!(err, SdkError::Kernel(_)), "{err:?}");
    assert!(err.to_string().contains("history[0]"), "{err}");
    assert!(provider.recorded_requests().is_empty());
}

#[tokio::test]
async fn goal_attachments_go_to_the_blob_store_and_back_to_the_provider() {
    let image = attachment("image/png", PNG);
    let data = image.data.clone().expect("inline data");
    let blobs = Arc::new(InMemoryBlobStore::default());
    let provider = Arc::new(ReplayProvider::from_results([call_turn(
        "c1",
        "deploy",
        json!({}),
    )]));
    let out = run_agent(
        &deferred_spec(provider.clone()),
        "What is in the picture?",
        RunAgentOptions {
            blob_store: Some(blobs.clone()),
            attachments: vec![image],
            ..Default::default()
        },
    )
    .await
    .expect("run");

    let req = &provider.recorded_requests()[0];
    assert_eq!(req.state_attachments.len(), 1);
    let sent = &req.state_attachments[0];
    assert_eq!(
        sent.data.as_deref(),
        Some(data.as_str()),
        "the provider gets the bytes"
    );
    assert!(
        sent.blob_ref
            .as_deref()
            .is_some_and(|r| r.starts_with("blob://"))
    );
    assert!(req.estimated_tokens >= ds_kernel::DEFAULT_ATTACHMENT_TOKENS);

    let RunOutcome::Suspended { snapshot, .. } = out else {
        panic!("expected a suspension, got {out:?}");
    };
    let snapshot_json = serde_json::to_string(&snapshot).expect("snapshot json");
    assert!(
        snapshot_json.contains("blob://"),
        "the snapshot keeps the reference"
    );
    assert!(
        !snapshot_json.contains(&data),
        "the snapshot keeps no attachment bytes"
    );
}

#[tokio::test]
async fn attachments_stay_inline_without_a_blob_store() {
    let image = attachment("image/png", PNG);
    let provider = Arc::new(ReplayProvider::from_results([text_turn("A cat.")]));
    let spec = AgentSpec::new("inline", provider.clone());
    run_agent(
        &spec,
        "Describe it.",
        RunAgentOptions {
            attachments: vec![image.clone()],
            ..Default::default()
        },
    )
    .await
    .expect("run");
    let req = &provider.recorded_requests()[0];
    assert_eq!(req.state_attachments, vec![image]);
}

#[tokio::test]
async fn a_tool_can_return_a_screenshot() {
    let blobs = Arc::new(InMemoryBlobStore::default());
    let provider = Arc::new(ReplayProvider::from_results([
        call_turn("s1", "screenshot", json!({})),
        text_turn("The page shows a login form."),
    ]));
    let tool = fn_tool(
        "screenshot",
        "Capture the screen",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async {
            Ok(tool_result(
                "Captured 1 screenshot.",
                vec![attachment("image/png", PNG)],
            ))
        },
    );
    let spec = AgentSpec::new("browser", provider.clone()).with_tools([tool]);
    let out = run_agent(
        &spec,
        "What does the page show?",
        RunAgentOptions {
            blob_store: Some(blobs),
            ..Default::default()
        },
    )
    .await
    .expect("run");
    assert!(matches!(out, RunOutcome::Completed { .. }), "{out:?}");

    let second = &provider.recorded_requests()[1];
    let tool_msg = second
        .turns
        .iter()
        .find_map(|m| match m {
            TurnMessage::Tool {
                content,
                attachments,
                ..
            } => Some((content.clone(), attachments.clone())),
            _ => None,
        })
        .expect("tool message");
    assert_eq!(tool_msg.0, "Captured 1 screenshot.");
    assert_eq!(tool_msg.1.len(), 1);
    assert_eq!(
        tool_msg.1[0].data,
        attachment("image/png", PNG).data,
        "hydrated for the provider"
    );
    assert!(tool_msg.1[0].blob_ref.is_some(), "stored by reference");
}

#[tokio::test]
async fn provider_deltas_arrive_between_call_and_result() {
    let provider = Arc::new(
        ReplayProvider::from_results([text_turn("Hello there.")]).with_stream_deltas(true),
    );
    let spec = AgentSpec::new("stream", provider);
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = events.clone();
    run_agent(
        &spec,
        "Say hello.",
        RunAgentOptions {
            on_event: Some(Arc::new(move |ev| {
                let tag = match ev {
                    RunEvent::ProviderCalled { .. } => "called".to_string(),
                    RunEvent::ProviderDelta {
                        delta: ProviderDelta::Text { text },
                        ..
                    } => format!("text:{text}"),
                    RunEvent::ProviderResult { .. } => "result".to_string(),
                    _ => return,
                };
                sink.lock().unwrap().push(tag);
            })),
            ..Default::default()
        },
    )
    .await
    .expect("run");
    assert_eq!(
        *events.lock().unwrap(),
        vec!["called", "text:Hello there.", "result"]
    );
}

#[tokio::test]
async fn inbox_goal_carries_attachments_and_history() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().expect("store"));
    let blobs = Arc::new(InMemoryBlobStore::default());
    let provider = Arc::new(ReplayProvider::from_results([text_turn("Seen.")]));
    let runtime = AgentRuntime::new(store)
        .with_blob_store(blobs)
        .with_poll_interval(Duration::from_secs(30));
    let agent = runtime.mount(AgentSpec::new("inbox", provider.clone()));
    let image = attachment("image/png", PNG);
    let data = image.data.clone().unwrap();
    agent
        .push_inbox(
            "api",
            "message",
            json!({ "goal": "Look at this.", "attachments": [image], "history": sample_history() }),
        )
        .expect("push");
    let report = agent.tick_once(None).await.expect("tick");
    assert!(report.woke);

    let req = &provider.recorded_requests()[0];
    assert_eq!(req.turns, sample_history());
    assert_eq!(
        req.state_attachments[0].data.as_deref(),
        Some(data.as_str())
    );
    assert!(
        req.state_attachments[0].blob_ref.is_some(),
        "the inbox kept a reference"
    );
}

// ── Provider wire format, against a local HTTP server ──────────────────────

struct Captured {
    head: String,
    body: Value,
}

/// Serve `responses` in order, one per connection, and record each request.
async fn serve(responses: Vec<(&'static str, String)>) -> (String, Arc<Mutex<Vec<Captured>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = format!("http://{}", listener.local_addr().unwrap());
    let captured = Arc::new(Mutex::new(Vec::new()));
    let log = captured.clone();
    tokio::spawn(async move {
        for (content_type, body) in responses {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let (head, body_start) = loop {
                let n = sock.read(&mut chunk).await.expect("read");
                buf.extend_from_slice(&chunk[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break (String::from_utf8_lossy(&buf[..i]).to_lowercase(), i + 4);
                }
            };
            let len: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .map(|v| v.trim().parse().unwrap())
                .unwrap_or(0);
            while buf.len() < body_start + len {
                let n = sock.read(&mut chunk).await.expect("read body");
                buf.extend_from_slice(&chunk[..n]);
            }
            let request: Value =
                serde_json::from_slice(&buf[body_start..body_start + len]).unwrap();
            log.lock().unwrap().push(Captured {
                head,
                body: request,
            });
            let header = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            // Small writes, so events and UTF-8 characters split across reads.
            for piece in body.as_bytes().chunks(7) {
                sock.write_all(piece).await.unwrap();
                sock.flush().await.unwrap();
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            let _ = sock.shutdown().await;
        }
    });
    (url, captured)
}

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|e| format!("data: {e}\r\n\r\n"))
        .collect()
}

fn media_request() -> PreparedRequest {
    let image = attachment("image/png", PNG);
    let mut pdf = attachment("application/pdf", b"%PDF-1.7 fake");
    pdf.name = Some("spec.pdf".into());
    PreparedRequest {
        turn: 2,
        system_stable: "You are careful.".into(),
        system_knowledge: String::new(),
        turns: vec![
            TurnMessage::User {
                content: "Compare these.".into(),
                attachments: vec![image.clone(), pdf],
            },
            TurnMessage::Assistant {
                content: String::new(),
                tool_calls: vec![ToolCall {
                    id: "t1".into(),
                    name: "screenshot".into(),
                    arguments: json!({}),
                }],
                replay_envelope: None,
            },
            TurnMessage::Tool {
                call_id: "t1".into(),
                tool_name: "screenshot".into(),
                content: "Captured.".into(),
                is_error: false,
                attachments: vec![image.clone()],
            },
        ],
        state_turn: "Goal: compare".into(),
        state_attachments: vec![image],
        tools: vec![],
        fingerprint: ds_kernel::PrefixFingerprint {
            system_stable_hash: String::new(),
            system_knowledge_hash: String::new(),
            turn_unit_hashes: vec![],
        },
        estimated_tokens: 0,
        kernel_text_tokens: 0,
        allow_tools: false,
    }
}

fn collect_deltas() -> (DeltaSink, Arc<Mutex<Vec<ProviderDelta>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    (Arc::new(move |d| sink.lock().unwrap().push(d)), seen)
}

#[tokio::test]
async fn openai_sends_images_and_streams_tool_calls() {
    let b64 = attachment("image/png", PNG).data.unwrap();
    let streamed = sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "Thinking…" } }] }),
        json!({ "choices": [{ "delta": { "reasoning": "More…" } }] }),
        json!({ "choices": [{ "delta": { "content": "Both show 登录 " } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_a", "function": { "name": "zoom", "arguments": "{\"lev" } }] } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": "el\":2}" } }] } }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 120, "completion_tokens": 9, "prompt_tokens_details": { "cached_tokens": 100 } } }),
    ]) + "data: [DONE]\n\n";
    let (url, captured) = serve(vec![
        (
            "application/json",
            json!({ "choices": [{ "message": { "content": "Same." } }], "usage": { "prompt_tokens": 5, "completion_tokens": 1 } }).to_string(),
        ),
        ("text/event-stream", streamed),
    ])
    .await;
    let provider = OpenAiProvider::new("sk-test", "gpt-test")
        .with_base_url(&url)
        .with_max_tokens(256)
        .with_extra_body(json!({ "temperature": 0.2 }))
        .with_header("x-trace", "t-1");

    let turn = provider.complete(media_request()).await.expect("complete");
    assert_eq!(turn.content, "Same.");
    {
        let log = captured.lock().unwrap();
        let req = &log[0];
        assert!(req.head.contains("authorization: bearer sk-test"));
        assert!(req.head.contains("x-trace: t-1"));
        let body = &req.body;
        assert_eq!(body["max_tokens"], 256);
        assert_eq!(body["temperature"], 0.2);
        assert!(body.get("stream").is_none());
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        let first_user = &msgs[1]["content"];
        assert_eq!(
            first_user[0],
            json!({ "type": "text", "text": "Compare these." })
        );
        assert_eq!(
            first_user[1]["image_url"]["url"],
            format!("data:image/png;base64,{b64}")
        );
        assert_eq!(first_user[2]["type"], "file");
        assert_eq!(first_user[2]["file"]["filename"], "spec.pdf");
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[3]["content"], "Captured.");
        // The tool's image follows the tool messages as a user message.
        assert_eq!(msgs[4]["role"], "user");
        assert!(
            msgs[4]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("call_id=t1")
        );
        assert_eq!(msgs[4]["content"][1]["type"], "image_url");
        // The goal's image goes with the state turn.
        assert_eq!(msgs[5]["content"][0]["text"], "Goal: compare");
        assert_eq!(msgs[5]["content"][1]["type"], "image_url");
    }

    let (sink, seen) = collect_deltas();
    let turn = provider
        .complete_streaming(media_request(), sink)
        .await
        .expect("stream");
    assert_eq!(turn.content, "Both show 登录 ");
    assert_eq!(turn.tool_calls.len(), 1);
    assert_eq!(turn.tool_calls[0].id, "call_a");
    assert_eq!(turn.tool_calls[0].name, "zoom");
    assert_eq!(turn.tool_calls[0].arguments, json!({ "level": 2 }));
    let usage = turn.usage.expect("usage");
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens
        ),
        (120, 9, 100)
    );
    let body = &captured.lock().unwrap()[1].body;
    assert_eq!(body["stream"], true);
    assert_eq!(body["stream_options"]["include_usage"], true);
    let seen = seen.lock().unwrap();
    assert_eq!(
        seen[0],
        ProviderDelta::Reasoning {
            text: "Thinking…".into()
        }
    );
    assert_eq!(
        seen[1],
        ProviderDelta::Reasoning {
            text: "More…".into()
        }
    );
    assert_eq!(
        seen[2],
        ProviderDelta::Text {
            text: "Both show 登录 ".into()
        }
    );
    assert_eq!(
        seen[3],
        ProviderDelta::ToolCall {
            index: 0,
            id: Some("call_a".into()),
            name: Some("zoom".into()),
            arguments: Some("{\"lev".into())
        }
    );
    assert_eq!(
        seen[4],
        ProviderDelta::ToolCall {
            index: 0,
            id: None,
            name: None,
            arguments: Some("el\":2}".into())
        }
    );
    assert_eq!(seen.len(), 5);
}

#[tokio::test]
async fn anthropic_sends_images_and_streams_blocks() {
    let b64 = attachment("image/png", PNG).data.unwrap();
    let streamed = sse(&[
        json!({ "type": "message_start", "message": { "usage": { "input_tokens": 50, "cache_read_input_tokens": 40, "cache_creation_input_tokens": 3 } } }),
        json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "" } }),
        json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "Look closer." } }),
        json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "signature_delta", "signature": "sig==" } }),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "text", "text": "" } }),
        json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "text_delta", "text": "Zooming in." } }),
        json!({ "type": "content_block_stop", "index": 1 }),
        json!({ "type": "content_block_start", "index": 2, "content_block": { "type": "tool_use", "id": "tu_1", "name": "zoom", "input": {} } }),
        json!({ "type": "content_block_delta", "index": 2, "delta": { "type": "input_json_delta", "partial_json": "{\"level\":" } }),
        json!({ "type": "content_block_delta", "index": 2, "delta": { "type": "input_json_delta", "partial_json": "3}" } }),
        json!({ "type": "content_block_stop", "index": 2 }),
        json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 17 } }),
        json!({ "type": "message_stop" }),
    ]);
    let (url, captured) = serve(vec![
        (
            "application/json",
            json!({ "content": [{ "type": "text", "text": "Same." }], "usage": { "input_tokens": 5, "output_tokens": 1 } }).to_string(),
        ),
        ("text/event-stream", streamed),
    ])
    .await;
    let provider = AnthropicProvider::new("ak-test", "claude-test")
        .with_base_url(&url)
        .with_max_tokens(1024);

    let turn = provider.complete(media_request()).await.expect("complete");
    assert_eq!(turn.content, "Same.");
    {
        let log = captured.lock().unwrap();
        let req = &log[0];
        assert!(req.head.contains("x-api-key: ak-test"));
        let body = &req.body;
        assert_eq!(body["max_tokens"], 1024);
        let msgs = body["messages"].as_array().unwrap();
        let first_user = &msgs[0]["content"];
        assert_eq!(first_user[1]["type"], "image");
        assert_eq!(first_user[1]["source"]["data"], b64);
        assert_eq!(first_user[2]["type"], "document");
        // The tool's image goes inside its tool_result.
        let result = &msgs[2]["content"][0];
        assert_eq!(result["type"], "tool_result");
        assert_eq!(result["content"][0]["text"], "Captured.");
        assert_eq!(result["content"][1]["type"], "image");
        assert_eq!(msgs[3]["content"][1]["type"], "image");
    }

    let (sink, seen) = collect_deltas();
    let turn = provider
        .complete_streaming(media_request(), sink)
        .await
        .expect("stream");
    assert_eq!(turn.content, "Zooming in.");
    assert_eq!(turn.tool_calls[0].id, "tu_1");
    assert_eq!(turn.tool_calls[0].arguments, json!({ "level": 3 }));
    let usage = turn.usage.expect("usage");
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            usage.cache_write_tokens
        ),
        (50, 17, 40, 3)
    );
    let envelope = turn.replay_envelope.expect("replay envelope");
    assert_eq!(
        envelope[0]["signature"], "sig==",
        "thinking keeps its signature for replay"
    );
    assert_eq!(envelope[2]["input"], json!({ "level": 3 }));
    assert_eq!(captured.lock().unwrap()[1].body["stream"], true);
    let seen = seen.lock().unwrap();
    assert_eq!(
        *seen,
        vec![
            ProviderDelta::Reasoning {
                text: "Look closer.".into()
            },
            ProviderDelta::Text {
                text: "Zooming in.".into()
            },
            ProviderDelta::ToolCall {
                index: 0,
                id: Some("tu_1".into()),
                name: Some("zoom".into()),
                arguments: None
            },
            ProviderDelta::ToolCall {
                index: 0,
                id: None,
                name: None,
                arguments: Some("{\"level\":".into())
            },
            ProviderDelta::ToolCall {
                index: 0,
                id: None,
                name: None,
                arguments: Some("3}".into())
            },
        ]
    );
}

#[tokio::test]
async fn a_provider_without_streaming_still_runs_with_on_event() {
    struct Plain;
    #[async_trait::async_trait]
    impl LlmProvider for Plain {
        async fn complete(&self, _req: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
            Ok(text_turn("plain"))
        }
    }
    let spec = AgentSpec::new("plain", Arc::new(Plain));
    let deltas = Arc::new(Mutex::new(0usize));
    let count = deltas.clone();
    let out = run_agent(
        &spec,
        "hi",
        RunAgentOptions {
            on_event: Some(Arc::new(move |ev| {
                if matches!(ev, RunEvent::ProviderDelta { .. }) {
                    *count.lock().unwrap() += 1;
                }
            })),
            ..Default::default()
        },
    )
    .await
    .expect("run");
    assert!(matches!(out, RunOutcome::Completed { ref output, .. } if output == "plain"));
    assert_eq!(*deltas.lock().unwrap(), 0);
}

#[tokio::test]
async fn openai_max_tokens_field_follows_the_endpoint() {
    assert_eq!(
        openai_max_tokens_param("https://api.openai.com/v1"),
        "max_completion_tokens"
    );
    assert_eq!(
        openai_max_tokens_param("https://api.deepseek.com/v1"),
        "max_tokens"
    );
    assert_eq!(
        openai_max_tokens_param("http://127.0.0.1:11434/v1"),
        "max_tokens"
    );

    let ok = json!({ "choices": [{ "message": { "content": "ok" } }] }).to_string();
    let (url, captured) = serve(vec![
        ("application/json", ok.clone()),
        ("application/json", ok),
    ])
    .await;
    let local = OpenAiProvider::new("k", "m")
        .with_base_url(&url)
        .with_max_tokens(50);
    local.complete(media_request()).await.expect("plain");
    let forced = OpenAiProvider::new("k", "m")
        .with_base_url(&url)
        .with_max_tokens(50)
        .with_max_completion_tokens(true);
    forced.complete(media_request()).await.expect("forced");
    let log = captured.lock().unwrap();
    assert_eq!(log[0].body["max_tokens"], 50);
    assert!(log[0].body.get("max_completion_tokens").is_none());
    assert_eq!(log[1].body["max_completion_tokens"], 50);
    assert!(log[1].body.get("max_tokens").is_none());
}

#[tokio::test]
async fn anthropic_caches_the_conversation_up_to_the_state_turn() {
    let ok = json!({ "content": [{ "type": "text", "text": "ok" }], "usage": {} }).to_string();
    let (url, captured) = serve(vec![
        ("application/json", ok.clone()),
        ("application/json", ok.clone()),
        ("application/json", ok),
    ])
    .await;
    let provider = AnthropicProvider::new("k", "m").with_base_url(&url);
    provider.complete(media_request()).await.expect("first");

    let mut thinking = media_request();
    thinking.turns = vec![
        TurnMessage::User {
            content: "q".into(),
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: "a".into(),
            tool_calls: vec![],
            replay_envelope: Some(json!([
                { "type": "text", "text": "a" },
                { "type": "thinking", "thinking": "t", "signature": "s" }
            ])),
        },
    ];
    thinking.state_attachments = vec![];
    provider.complete(thinking).await.expect("second");
    AnthropicProvider::new("k", "m")
        .with_base_url(&url)
        .with_prompt_cache(false)
        .complete(media_request())
        .await
        .expect("third");

    let log = captured.lock().unwrap();
    let msgs = log[0].body["messages"].as_array().unwrap();
    let marked: Vec<(usize, &Value)> = msgs
        .iter()
        .enumerate()
        .flat_map(|(i, m)| {
            m["content"]
                .as_array()
                .into_iter()
                .flatten()
                .map(move |b| (i, b))
        })
        .filter(|(_, b)| b.get("cache_control").is_some())
        .collect();
    assert_eq!(marked.len(), 1, "one breakpoint in the messages");
    assert_eq!(
        marked[0].0,
        msgs.len() - 2,
        "on the message before the state turn"
    );
    assert_eq!(marked[0].1["type"], "tool_result");
    assert_eq!(
        log[0].body["system"][0]["cache_control"],
        json!({ "type": "ephemeral" })
    );

    let assistant = &log[1].body["messages"][1]["content"];
    assert_eq!(
        assistant[0]["cache_control"],
        json!({ "type": "ephemeral" })
    );
    assert!(assistant[1].get("cache_control").is_none());

    assert!(!log[2].body.to_string().contains("cache_control"));
}

#[tokio::test]
async fn openai_responses_replays_reasoning_and_streams() {
    let b64 = attachment("image/png", PNG).data.unwrap();
    let output = json!([
        { "type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "enc" },
        { "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Taking one." }] },
        { "type": "function_call", "id": "fc_1", "call_id": "call_9", "name": "shot", "arguments": "{\"z\":1}" }
    ]);
    let plain_body =
        json!({ "output": output, "usage": { "input_tokens": 9, "output_tokens": 2 } }).to_string();
    let streamed = sse(&[
        json!({ "type": "response.output_text.delta", "delta": "Taking " }),
        json!({ "type": "response.output_text.delta", "delta": "one." }),
        json!({ "type": "response.output_item.added", "output_index": 2, "item": { "type": "function_call", "call_id": "call_9", "name": "shot" } }),
        json!({ "type": "response.function_call_arguments.delta", "output_index": 2, "delta": "{\"z\":1}" }),
        json!({ "type": "response.completed", "response": { "output": output, "usage": { "input_tokens": 9, "output_tokens": 2, "input_tokens_details": { "cached_tokens": 1 } } } }),
    ]);
    let (url, captured) = serve(vec![
        ("application/json", plain_body.clone()),
        ("text/event-stream", streamed),
        ("application/json", plain_body),
    ])
    .await;
    let provider = OpenAiResponsesProvider::new("k", "m")
        .with_base_url(&url)
        .with_reasoning(json!({ "effort": "low" }));

    let plain = provider.complete(media_request()).await.expect("plain");
    assert_eq!(plain.content, "Taking one.");
    assert_eq!(plain.tool_calls[0].id, "call_9");
    assert_eq!(plain.tool_calls[0].arguments, json!({ "z": 1 }));

    let (sink, seen) = collect_deltas();
    let streamed = provider
        .complete_streaming(media_request(), sink)
        .await
        .expect("stream");
    assert_eq!(streamed.content, "Taking one.");
    let usage = streamed.usage.expect("usage");
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens
        ),
        (9, 2, 1)
    );
    let calls: Vec<ProviderDelta> = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|d| matches!(d, ProviderDelta::ToolCall { .. }))
        .cloned()
        .collect();
    assert_eq!(
        calls,
        vec![
            ProviderDelta::ToolCall {
                index: 0,
                id: Some("call_9".into()),
                name: Some("shot".into()),
                arguments: None
            },
            ProviderDelta::ToolCall {
                index: 0,
                id: None,
                name: None,
                arguments: Some("{\"z\":1}".into())
            },
        ]
    );

    let mut next = media_request();
    next.turns = vec![
        TurnMessage::User {
            content: "go".into(),
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: plain.content.clone(),
            tool_calls: plain.tool_calls.clone(),
            replay_envelope: plain.replay_envelope.clone(),
        },
        TurnMessage::Tool {
            call_id: "call_9".into(),
            tool_name: "shot".into(),
            content: "ok".into(),
            is_error: false,
            attachments: vec![],
        },
    ];
    provider.complete(next).await.expect("replay");

    let log = captured.lock().unwrap();
    let body = &log[0].body;
    assert_eq!(body["store"], false);
    assert_eq!(body["instructions"], "You are careful.");
    assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
    let img = json!({ "type": "input_image", "image_url": format!("data:image/png;base64,{b64}") });
    assert_eq!(body["input"][0]["content"][1], img);
    assert_eq!(body["input"][0]["content"][2]["type"], "input_file");
    assert_eq!(
        body["input"][2],
        json!({ "type": "function_call_output", "call_id": "t1", "output": [{ "type": "input_text", "text": "Captured." }, img] })
    );
    let replayed = log[2].body["input"].as_array().unwrap()[1..4].to_vec();
    assert_eq!(
        replayed,
        vec![
            json!({ "type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "enc" }),
            json!({ "role": "assistant", "content": "Taking one." }),
            json!({ "type": "function_call", "call_id": "call_9", "name": "shot", "arguments": "{\"z\":1}" }),
        ]
    );
}

#[tokio::test]
async fn gemini_keeps_thought_signatures_and_replays_parts() {
    let b64 = attachment("image/png", PNG).data.unwrap();
    let streamed = sse(&[
        json!({ "candidates": [{ "content": { "role": "model", "parts": [{ "text": "Let me ", "thought": true }] } }] }),
        json!({ "candidates": [{ "content": { "role": "model", "parts": [{ "text": "check." }] } }] }),
        json!({
            "candidates": [{ "content": { "role": "model", "parts": [{ "functionCall": { "name": "shot", "args": { "n": 1 } }, "thoughtSignature": "TS1" }] } }],
            "usageMetadata": { "promptTokenCount": 12, "candidatesTokenCount": 4, "thoughtsTokenCount": 2, "cachedContentTokenCount": 3 }
        }),
    ]);
    let (url, captured) = serve(vec![
        ("text/event-stream", streamed.clone()),
        ("text/event-stream", streamed),
    ])
    .await;
    let provider = GeminiProvider::new("gk", "gemini-x")
        .with_base_url(&url)
        .with_thinking(json!({ "includeThoughts": true }));

    let mut first = media_request();
    first.turns = vec![TurnMessage::User {
        content: "hi".into(),
        attachments: vec![attachment("image/png", PNG)],
    }];
    first.state_attachments = vec![];
    let (sink, seen) = collect_deltas();
    let turn = provider
        .complete_streaming(first, sink)
        .await
        .expect("stream");
    assert_eq!(turn.content, "check.");
    assert_eq!(turn.tool_calls[0].id, "gemini-call-2-0");
    assert_eq!(turn.tool_calls[0].arguments, json!({ "n": 1 }));
    let envelope = turn.replay_envelope.clone().expect("envelope");
    assert_eq!(
        envelope,
        json!([
            { "text": "Let me ", "thought": true },
            { "text": "check." },
            { "functionCall": { "name": "shot", "args": { "n": 1 } }, "thoughtSignature": "TS1" }
        ])
    );
    let usage = turn.usage.clone().expect("usage");
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens
        ),
        (12, 6, 3)
    );
    let kinds: Vec<&str> = seen
        .lock()
        .unwrap()
        .iter()
        .map(|d| match d {
            ProviderDelta::Reasoning { .. } => "reasoning",
            ProviderDelta::Text { .. } => "text",
            ProviderDelta::ToolCall { .. } => "tool_call",
            _ => "other",
        })
        .collect();
    assert_eq!(kinds, vec!["reasoning", "text", "tool_call"]);

    let mut next = media_request();
    next.turns = vec![
        TurnMessage::User {
            content: "hi".into(),
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: turn.content.clone(),
            tool_calls: turn.tool_calls.clone(),
            replay_envelope: turn.replay_envelope.clone(),
        },
        TurnMessage::Tool {
            call_id: "gemini-call-2-0".into(),
            tool_name: "shot".into(),
            content: "done".into(),
            is_error: false,
            attachments: vec![attachment("image/png", PNG)],
        },
    ];
    next.state_attachments = vec![];
    let (sink, _) = collect_deltas();
    provider
        .complete_streaming(next, sink)
        .await
        .expect("replay");

    let log = captured.lock().unwrap();
    assert!(
        log[0]
            .head
            .contains("models/gemini-x:streamgeneratecontent?alt=sse"),
        "{}",
        log[0].head
    );
    assert!(log[0].head.contains("x-goog-api-key: gk"));
    let body = &log[0].body;
    assert_eq!(
        body["systemInstruction"],
        json!({ "parts": [{ "text": "You are careful." }] })
    );
    assert_eq!(
        body["generationConfig"],
        json!({ "thinkingConfig": { "includeThoughts": true } })
    );
    assert_eq!(body["contents"].as_array().unwrap().len(), 1);
    assert_eq!(
        body["contents"][0]["parts"][1],
        json!({ "inlineData": { "mimeType": "image/png", "data": b64 } })
    );
    let contents = &log[1].body["contents"];
    assert_eq!(contents[1], json!({ "role": "model", "parts": envelope }));
    assert_eq!(
        contents[2]["parts"].as_array().unwrap()[..2].to_vec(),
        vec![
            json!({ "functionResponse": { "name": "shot", "response": { "result": "done" } } }),
            json!({ "inlineData": { "mimeType": "image/png", "data": b64 } }),
        ]
    );
}

#[tokio::test]
async fn openai_keeps_reasoning_content_and_sends_it_back() {
    // DeepSeek, Kimi, GLM and Qwen want `reasoning_content` back on the assistant message.
    let streamed = sse(&[
        json!({ "choices": [{ "delta": { "reasoning_content": "need " } }] }),
        json!({ "choices": [{ "delta": { "reasoning_content": "a shot" } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "s1", "function": { "name": "shot", "arguments": "{}" } }] } }] }),
    ]) + "data: [DONE]\n\n";
    let only_reasoning = sse(&[
        json!({ "choices": [{ "delta": { "reasoning": "hmm" } }] }),
        json!({ "choices": [{ "delta": { "content": "x" } }] }),
    ]) + "data: [DONE]\n\n";
    let (url, captured) = serve(vec![
        (
            "application/json",
            json!({ "choices": [{ "message": { "content": "", "reasoning_content": "plan" } }] })
                .to_string(),
        ),
        ("text/event-stream", streamed),
        ("text/event-stream", only_reasoning),
        (
            "application/json",
            json!({ "choices": [{ "message": { "content": "ok" } }] }).to_string(),
        ),
    ])
    .await;
    let p = OpenAiProvider::new("k", "m").with_base_url(url);

    let plain = p.complete(media_request()).await.unwrap();
    assert_eq!(
        plain.replay_envelope,
        Some(json!({ "reasoning_content": "plan" }))
    );

    let (sink, _) = collect_deltas();
    let streamed = p.complete_streaming(media_request(), sink).await.unwrap();
    assert_eq!(
        streamed.replay_envelope,
        Some(json!({ "reasoning_content": "need a shot" }))
    );

    // `reasoning` (Ollama, OpenRouter) is shown, not replayed.
    let (sink, _) = collect_deltas();
    let other = p.complete_streaming(media_request(), sink).await.unwrap();
    assert_eq!(other.replay_envelope, None);

    let mut req = media_request();
    req.state_attachments.clear();
    req.turns = vec![
        TurnMessage::User {
            content: "q".into(),
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: String::new(),
            tool_calls: streamed.tool_calls.clone(),
            replay_envelope: streamed.replay_envelope.clone(),
        },
        TurnMessage::Tool {
            call_id: "s1".into(),
            tool_name: "shot".into(),
            content: "ok".into(),
            is_error: false,
            attachments: vec![],
        },
        TurnMessage::Assistant {
            content: "a".into(),
            tool_calls: vec![],
            replay_envelope: Some(json!([{ "type": "text", "text": "a" }])),
        },
    ];
    p.complete(req).await.unwrap();
    let log = captured.lock().unwrap();
    let assistants: Vec<&Value> = log[3].body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "assistant")
        .collect();
    assert_eq!(assistants[0]["reasoning_content"], "need a shot");
    assert_eq!(assistants[0]["tool_calls"][0]["id"], "s1");
    assert!(assistants[1].get("reasoning_content").is_none());
}

#[tokio::test]
async fn runtime_stream_keeps_suspension_scope_and_history() {
    let store = Arc::new(SqliteAgentStore::open_in_memory().unwrap());
    let runtime = AgentRuntime::new(store.clone()).with_tenant_id("ops");
    let model = Arc::new(ReplayProvider::from_results([
        call_turn("a", "deploy", json!({})),
        text_turn("Deployed."),
    ]));
    let spec = deferred_spec(model.clone())
        .with_archive()
        .with_max_turns(4);
    let mounted = runtime.mount(spec.clone());
    let mut stream = runtime.stream_with_options(
        &spec,
        "Deploy",
        RunAgentOptions {
            run_id: Some("deployment".into()),
            history: sample_history(),
            trigger_trust: "untrusted_external".into(),
            max_turns: Some(3),
            ..Default::default()
        },
    );
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(event);
    }
    assert!(matches!(events.last(), Some(RunEvent::Suspended { .. })));
    assert_eq!(stream.text().await.unwrap(), None);
    let parked = stream.into_outcome().await.unwrap();
    let RunOutcome::Suspended {
        spec: suspension,
        snapshot,
        ..
    } = &parked
    else {
        panic!("expected a suspension")
    };
    assert!(matches!(
        RunAgentOptions::continue_from(&parked),
        Err(SdkError::InvalidConversation)
    ));
    assert_eq!(snapshot.config.budget.max_turns, 3);
    assert_eq!(
        snapshot.config.host_metadata.as_ref().unwrap()["trigger_trust"],
        "untrusted_external"
    );
    assert_eq!(model.recorded_requests()[0].turns, sample_history());
    assert_eq!(mounted.list_archives(None, 1).unwrap(), ["deployment"]);
    assert!(
        mounted
            .list_archives(Some("deployment"), 1)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        runtime.list_archives("media", None, 0).unwrap_err().code(),
        "invalid_archive_limit"
    );
    assert!(runtime.list_archives("other", None, 20).unwrap().is_empty());
    assert!(
        !mounted
            .read_archive("deployment")
            .unwrap()
            .unwrap()
            .complete
    );
    assert!(
        AgentRuntime::new(store)
            .read_archive("media", "deployment")
            .unwrap()
            .is_none()
    );
    let resolution =
        ds_sdk::approval_resolution(&suspension.kind, &ds_sdk::ApprovalInput::new(true, "ops"))
            .unwrap();
    let result = runtime.resume(&spec, parked, resolution).await.unwrap();
    let RunOutcome::Completed {
        output,
        messages,
        tainted,
        ..
    } = result
    else {
        panic!("expected completion")
    };
    assert_eq!(output, "Deployed.");
    assert!(tainted);
    let history = sample_history();
    assert_eq!(messages[..2], [history[0].clone(), history[3].clone()]);
    assert_eq!(messages.len(), 4);
    assert!(matches!(&messages[2], TurnMessage::User { content, .. } if content == "Deploy"));
    assert!(
        matches!(&messages[3], TurnMessage::Assistant { content, .. } if content == "Deployed.")
    );
    let archive = runtime
        .read_archive("media", "deployment")
        .unwrap()
        .unwrap();
    assert!(archive.complete);
    assert_eq!(archive.tenant_id, "ops");
    assert_eq!(model.recorded_requests().len(), 2);
}

#[tokio::test]
async fn stream_result_survives_early_exit_direct_await_and_failure() {
    let model = Arc::new(ReplayProvider::from_results([
        text_turn("first"),
        text_turn("second"),
    ]));
    let spec = AgentSpec::new("stream", model.clone());
    let mut first = ds_sdk::stream_agent(&spec, "1", Default::default());
    assert!(matches!(
        first.next().await,
        Some(RunEvent::RunStarted { .. })
    ));
    assert_eq!(first.text().await.unwrap(), Some("first"));
    assert!(matches!(
        first.outcome().await,
        Ok(RunOutcome::Completed { .. })
    ));
    let mut second = ds_sdk::stream_agent(&spec, "2", Default::default());
    assert_eq!(second.text().await.unwrap(), Some("second"));
    let mut failed = ds_sdk::stream_agent(
        &spec,
        "3",
        RunAgentOptions {
            max_turns: Some(0),
            ..Default::default()
        },
    );
    assert!(failed.next().await.is_none());
    assert!(failed.outcome().await.is_err());
    assert!(failed.into_outcome().await.is_err());
    assert_eq!(model.recorded_requests().len(), 2);
}
