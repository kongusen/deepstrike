//! How provider failures are classified, and when the HTTP providers retry them.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ds_kernel::PreparedRequest;
use ds_sdk::{
    AnthropicProvider, DeltaSink, LlmProvider, OpenAiProvider, ProviderDelta, ProviderErrorKind,
    ProviderRetry, SdkError,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct Reply {
    status: u16,
    headers: &'static str,
    content_type: &'static str,
    body: String,
}

fn json_reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        headers: "",
        content_type: "application/json",
        body: body.to_string(),
    }
}

fn sse_reply(events: &[Value]) -> Reply {
    Reply {
        status: 200,
        headers: "",
        content_type: "text/event-stream",
        body: events.iter().map(|e| format!("data: {e}\n\n")).collect(),
    }
}

/// Serve `replies` in order, one per connection; the last one repeats. Returns the URL and a call count.
async fn serve(replies: Vec<Reply>) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let (head, body_start) = loop {
                let n = sock.read(&mut chunk).await.expect("read");
                if n == 0 {
                    break (String::new(), 0);
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break (String::from_utf8_lossy(&buf[..i]).to_lowercase(), i + 4);
                }
            };
            if head.is_empty() {
                continue;
            }
            let len: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .map(|v| v.trim().parse().unwrap())
                .unwrap_or(0);
            while buf.len() < body_start + len {
                let n = sock.read(&mut chunk).await.expect("read body");
                buf.extend_from_slice(&chunk[..n]);
            }
            let n = count.fetch_add(1, Ordering::SeqCst);
            let reply = &replies[n.min(replies.len() - 1)];
            let response = format!(
                "HTTP/1.1 {} X\r\ncontent-type: {}\r\ncontent-length: {}\r\n{}connection: close\r\n\r\n{}",
                reply.status,
                reply.content_type,
                reply.body.len(),
                reply.headers,
                reply.body
            );
            sock.write_all(response.as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        }
    });
    (url, calls)
}

fn request() -> PreparedRequest {
    PreparedRequest {
        turn: 1,
        system_stable: String::new(),
        system_knowledge: String::new(),
        turns: vec![],
        state_turn: "go".into(),
        state_attachments: vec![],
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

fn fast() -> ProviderRetry {
    ProviderRetry {
        max_retries: 2,
        base_delay: Duration::from_millis(1),
        max_delay: Duration::from_secs(1),
    }
}

fn ok() -> Value {
    json!({ "choices": [{ "message": { "content": "hi" } }], "usage": { "prompt_tokens": 1, "completion_tokens": 1 } })
}

#[tokio::test]
async fn a_429_is_retried_after_its_retry_after_then_succeeds() {
    let mut limited = json_reply(
        429,
        json!({ "error": { "code": "rate_limit_exceeded", "message": "slow down" } }),
    );
    limited.headers = "retry-after: 0\r\n";
    let (url, calls) = serve(vec![limited, json_reply(200, ok())]).await;
    let p = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast());
    let turn = p.complete(request()).await.expect("retried");
    assert_eq!(turn.content, "hi");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn server_errors_are_retried_then_returned_as_a_provider_error() {
    let (url, calls) = serve(vec![json_reply(
        529,
        json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } }),
    )])
    .await;
    let p = AnthropicProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast());
    let err = p.complete(request()).await.expect_err("keeps failing");
    let e = err.provider_error().expect("a ProviderError");
    assert_eq!(e.provider, "anthropic");
    assert_eq!(e.kind, ProviderErrorKind::ModelUnavailable);
    assert!(e.retryable);
    assert_eq!(e.http_status, Some(529));
    assert_eq!(e.provider_code.as_deref(), Some("overloaded_error"));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn a_rejected_request_is_not_retried() {
    let (url, calls) = serve(vec![json_reply(
        400,
        json!({ "error": { "type": "invalid_request_error", "message": "bad schema" } }),
    )])
    .await;
    let err = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast())
        .complete(request())
        .await
        .unwrap_err();
    let e = err.provider_error().unwrap();
    assert_eq!(
        (e.kind, e.retryable),
        (ProviderErrorKind::InvalidRequest, false)
    );
    assert!(e.message.starts_with("OpenAI HTTP 400: "), "{}", e.message);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn without_retry_makes_one_attempt_and_a_long_retry_after_is_not_waited_out() {
    let mut busy = json_reply(503, json!({ "error": { "message": "busy" } }));
    busy.headers = "retry-after: 120\r\n";
    let (url, calls) = serve(vec![busy]).await;
    let off = OpenAiProvider::new("k", "m")
        .with_base_url(url.clone())
        .without_retry();
    assert!(off.complete(request()).await.is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let started = Instant::now();
    let err = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast())
        .complete(request())
        .await
        .unwrap_err();
    assert_eq!(
        err.provider_error().unwrap().retry_after,
        Some(Duration::from_secs(120))
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "returned at once, so the caller can reschedule"
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

fn collect() -> (DeltaSink, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let on_delta: DeltaSink = Arc::new(move |d| {
        if let ProviderDelta::Text { text } = d {
            sink.lock().unwrap().push(text);
        }
    });
    (on_delta, seen)
}

#[tokio::test]
async fn a_stream_failing_before_output_is_retried_and_after_output_is_not() {
    let overloaded = json!({ "error": { "type": "overloaded_error", "message": "Overloaded" } });
    let (url, calls) = serve(vec![
        sse_reply(&[overloaded.clone()]),
        sse_reply(&[
            json!({ "choices": [{ "delta": { "content": "Hi" } }] }),
            json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1 } }),
        ]),
        sse_reply(&[
            json!({ "choices": [{ "delta": { "content": "par" } }] }),
            overloaded,
        ]),
    ])
    .await;
    let p = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast());
    let (sink, seen) = collect();
    let turn = p
        .complete_streaming(request(), sink)
        .await
        .expect("retried");
    assert_eq!(turn.content, "Hi");
    assert_eq!(*seen.lock().unwrap(), vec!["Hi".to_string()]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    let (sink, later) = collect();
    let err = p.complete_streaming(request(), sink).await.unwrap_err();
    let e = err.provider_error().unwrap();
    assert_eq!(e.kind, ProviderErrorKind::ModelUnavailable);
    assert!(e.retryable, "retryable, but the output already streamed");
    assert_eq!(*later.lock().unwrap(), vec!["par".to_string()]);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn connection_refused_is_a_retried_transport_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener); // nothing listens on the port now
    let retry = ProviderRetry {
        max_retries: 1,
        ..fast()
    };
    let err = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(retry)
        .complete(request())
        .await
        .unwrap_err();
    let e = err.provider_error().unwrap();
    assert_eq!((e.kind, e.retryable), (ProviderErrorKind::Transport, true));
    assert!(matches!(err, SdkError::ProviderCall(_)));
}

#[tokio::test]
async fn reconciliation_disables_built_in_http_retries_before_any_delta() {
    let (url, calls) = serve(vec![json_reply(
        503,
        json!({"error":{"message":"lost reply"}}),
    )])
    .await;
    let plain = OpenAiProvider::new("k", "m")
        .with_base_url(url)
        .with_retry(fast());
    let provider = Arc::new(plain);
    let spec = ds_sdk::AgentSpec::new("review", provider.clone())
        .with_recovery(ds_sdk::RecoveryPolicy::Reconcile);
    assert!(spec.run("check").await.is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let attempt = ds_sdk::advanced::ModelAttempt::prepare(
        ds_runtime::model::Scope {
            tenant_id: "t".into(),
            agent_id: "a".into(),
            run_id: "r".into(),
            effect_id: "e".into(),
        },
        &request(),
        "m".into(),
        None,
        ds_sdk::advanced::RecoveryMode::Reconcile,
        None,
    )
    .unwrap();
    let ds_runtime::model::Dispatch::Send { attempt, .. } =
        attempt.dispatch(None, 0, None).unwrap()
    else {
        panic!("expected send")
    };
    assert!(
        provider
            .complete_keyed(
                request(),
                &attempt,
                Some(Arc::new(|_| panic!("unexpected delta")))
            )
            .await
            .is_err()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
