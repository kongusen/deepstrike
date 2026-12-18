use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ds_kernel::{
    Attachment, PreparedRequest, ProviderTurnResult, TokenUsage, ToolCall, TurnMessage,
};
use ds_runtime::AgentStore;
use ds_runtime::model::{Attempt, Recovery, RecoveryMode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::SdkError;
use crate::provider_error::{
    ProviderError, ProviderErrorKind, ProviderRetry, http_error, protocol_error, stream_error,
    transport_error, with_retry,
};

/// A piece of a provider's output, reported while the response is still arriving.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[non_exhaustive]
pub enum ProviderDelta {
    /// Answer text.
    Text { text: String },
    /// Reasoning ("thinking") text, when the model exposes it.
    Reasoning { text: String },
    /// Part of a tool call. `index` is the call's position in the turn; the first delta of a call
    /// carries its `id` and `name`, later ones carry pieces of its JSON `arguments`.
    ToolCall {
        index: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments: Option<String>,
    },
}

/// Receives [`ProviderDelta`]s while a provider call streams.
pub type DeltaSink = Arc<dyn Fn(ProviderDelta) + Send + Sync>;

#[async_trait]
pub trait LlmProvider: Send + Sync {
    /// Complete decision history is opt-in and can include sensitive prompts and results.
    fn decision_store(&self) -> Option<Arc<dyn AgentStore>> {
        None
    }
    /// A host may explicitly opt in to retaining sensitive model I/O.
    fn decision_recorder(&self) -> Option<&DecisionRecorder> {
        None
    }

    /// Stable model identity for durable workflow memoization.
    fn model_id(&self) -> &str {
        ""
    }

    /// Opt in only when the remote service supports the corresponding guarantee.
    /// By default a lost response permits another request with estimated input usage.
    fn recovery_mode(&self) -> RecoveryMode {
        RecoveryMode::Resend
    }

    /// Send the same `attempt.idempotency_key` on every retry, including transport retries.
    /// Idempotent and lookup modes require this method. Reconciliation can
    /// use a plain provider when the host has another way to find the result.
    async fn complete_keyed(
        &self,
        request: PreparedRequest,
        attempt: &Attempt,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        if !matches!(attempt.mode, RecoveryMode::Reconcile | RecoveryMode::Resend) {
            return Err(SdkError::Other("model_keyed_dispatch_required".into()));
        }
        self.complete_once(request, on_delta).await
    }

    /// Disable provider-level retries during reconciliation. A custom provider
    /// with internal retries must supply an equivalent single-attempt method.
    async fn complete_once(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        match on_delta {
            Some(sink) => self.complete_streaming(request, sink).await,
            None => self.complete(request).await,
        }
    }

    /// Read a previous request's outcome without sending a new request. Use
    /// `Missing` only if the service can confirm that it never accepted this key.
    async fn lookup(&self, _attempt: &Attempt) -> Result<Recovery, SdkError> {
        Ok(Recovery::Pending)
    }

    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError>;

    /// [`complete`](Self::complete), reporting the output through `on_delta` as it arrives.
    /// The driver calls this when the run has an `on_event` callback. The default makes one
    /// non-streaming call and reports nothing, so a provider that cannot stream need not
    /// implement it. The returned turn is the whole turn either way.
    async fn complete_streaming(
        &self,
        request: PreparedRequest,
        on_delta: DeltaSink,
    ) -> Result<ProviderTurnResult, SdkError> {
        let _ = on_delta;
        self.complete(request).await
    }
}

pub type DecisionRecorder =
    dyn Fn(&ds_runtime::model::Decision) -> Result<(), SdkError> + Send + Sync;

/// The driver may deliver the same receipt after a crash. Key the sink by scope and verify its digest.
pub struct RecordingProvider {
    provider: Arc<dyn LlmProvider>,
    record: Option<Box<DecisionRecorder>>,
    archive: Option<Arc<dyn AgentStore>>,
}

impl RecordingProvider {
    pub fn new(
        provider: Arc<dyn LlmProvider>,
        record: impl Fn(&ds_runtime::model::Decision) -> Result<(), SdkError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            provider,
            record: Some(Box::new(record)),
            archive: None,
        }
    }

    /// Archive this agent's decisions and its direct child lifecycle events.
    /// To include a child's own prompts and replies, wrap its provider separately.
    pub fn persistent(provider: Arc<dyn LlmProvider>, store: Arc<dyn AgentStore>) -> Self {
        Self {
            provider,
            record: None,
            archive: Some(store),
        }
    }
}

#[async_trait]
impl LlmProvider for RecordingProvider {
    fn decision_store(&self) -> Option<Arc<dyn AgentStore>> {
        self.archive
            .clone()
            .or_else(|| self.provider.decision_store())
    }
    fn decision_recorder(&self) -> Option<&DecisionRecorder> {
        self.record
            .as_deref()
            .or_else(|| self.provider.decision_recorder())
    }
    fn model_id(&self) -> &str {
        self.provider.model_id()
    }
    fn recovery_mode(&self) -> RecoveryMode {
        self.provider.recovery_mode()
    }
    async fn complete_once(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        self.provider.complete_once(request, on_delta).await
    }
    async fn complete_keyed(
        &self,
        request: PreparedRequest,
        attempt: &Attempt,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        self.provider
            .complete_keyed(request, attempt, on_delta)
            .await
    }
    async fn lookup(&self, attempt: &Attempt) -> Result<Recovery, SdkError> {
        self.provider.lookup(attempt).await
    }
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        self.provider.complete(request).await
    }
    async fn complete_streaming(
        &self,
        request: PreparedRequest,
        on_delta: DeltaSink,
    ) -> Result<ProviderTurnResult, SdkError> {
        self.provider.complete_streaming(request, on_delta).await
    }
}

type ModelLookup = dyn Fn(Attempt) -> Pin<Box<dyn Future<Output = Result<Recovery, SdkError>> + Send>>
    + Send
    + Sync;

/// Explicit recovery policy for ordinary providers. Keep the provider and
/// policy stable on takeover. Reconciliation requires a nonempty model_id.
pub struct RecoveryProvider {
    provider: Arc<dyn LlmProvider>,
    mode: RecoveryMode,
    lookup: Option<Box<ModelLookup>>,
}

impl RecoveryProvider {
    pub fn reconcile(provider: Arc<dyn LlmProvider>) -> Self {
        Self {
            provider,
            mode: RecoveryMode::Reconcile,
            lookup: None,
        }
    }

    pub fn resend(provider: Arc<dyn LlmProvider>) -> Self {
        Self {
            provider,
            mode: RecoveryMode::Resend,
            lookup: None,
        }
    }

    pub fn with_lookup<F, Fut>(mut self, lookup: F) -> Self
    where
        F: Fn(Attempt) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Recovery, SdkError>> + Send + 'static,
    {
        self.lookup = Some(Box::new(move |attempt| Box::pin(lookup(attempt))));
        self
    }
}

#[async_trait]
impl LlmProvider for RecoveryProvider {
    fn decision_store(&self) -> Option<Arc<dyn AgentStore>> {
        self.provider.decision_store()
    }
    fn decision_recorder(&self) -> Option<&DecisionRecorder> {
        self.provider.decision_recorder()
    }
    fn model_id(&self) -> &str {
        self.provider.model_id()
    }
    fn recovery_mode(&self) -> RecoveryMode {
        self.mode
    }
    async fn complete_once(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        self.provider.complete_once(request, on_delta).await
    }
    async fn complete_keyed(
        &self,
        request: PreparedRequest,
        attempt: &Attempt,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        self.provider
            .complete_keyed(request, attempt, on_delta)
            .await
    }
    async fn lookup(&self, attempt: &Attempt) -> Result<Recovery, SdkError> {
        match &self.lookup {
            Some(lookup) => lookup(attempt.clone()).await,
            None => self.provider.lookup(attempt).await,
        }
    }
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        if self.mode == RecoveryMode::Reconcile {
            return self.provider.complete_once(request, None).await;
        }
        self.provider.complete(request).await
    }
    async fn complete_streaming(
        &self,
        request: PreparedRequest,
        on_delta: DeltaSink,
    ) -> Result<ProviderTurnResult, SdkError> {
        if self.mode == RecoveryMode::Reconcile {
            return self.provider.complete_once(request, Some(on_delta)).await;
        }
        self.provider.complete_streaming(request, on_delta).await
    }
}

/// Normalize raw JSON/compatible provider tool calls (handles duplicate IDs, empty IDs, and stringified args).
pub fn normalize_provider_turn_json(raw: Value) -> ProviderTurnResult {
    let content = raw
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut seen = HashSet::new();
    let mut tool_calls = Vec::new();
    if let Some(arr) = raw.get("tool_calls").and_then(|v| v.as_array()) {
        for (idx, item) in arr.iter().enumerate() {
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let raw_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let mut id = if raw_id.is_empty() {
                format!("call_{idx}")
            } else {
                raw_id.to_string()
            };
            while seen.contains(&id) {
                id = format!("{id}_{idx}");
            }
            seen.insert(id.clone());

            let arguments = match item.get("arguments") {
                Some(Value::Object(map)) => Value::Object(map.clone()),
                Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
                    Ok(Value::Object(map)) => Value::Object(map),
                    _ => json!({}),
                },
                _ => json!({}),
            };
            tool_calls.push(ToolCall {
                id,
                name,
                arguments,
            });
        }
    }
    let usage = raw
        .get("usage")
        .and_then(|u| serde_json::from_value::<TokenUsage>(u.clone()).ok());
    let replay_envelope = raw.get("replay_envelope").cloned();

    ProviderTurnResult {
        content,
        tool_calls,
        usage,
        replay_envelope,
    }
}

/// Normalize an existing typed `ProviderTurnResult`.
pub fn normalize_provider_turn(turn: ProviderTurnResult) -> ProviderTurnResult {
    let mut seen = HashSet::new();
    let mut normalized = Vec::with_capacity(turn.tool_calls.len());
    for (idx, tc) in turn.tool_calls.into_iter().enumerate() {
        let mut id = if tc.id.is_empty() {
            format!("call_{idx}")
        } else {
            tc.id
        };
        while seen.contains(&id) {
            id = format!("{id}_{idx}");
        }
        seen.insert(id.clone());
        let arguments = match tc.arguments {
            Value::Object(m) => Value::Object(m),
            Value::String(s) => match serde_json::from_str::<Value>(&s) {
                Ok(Value::Object(m)) => Value::Object(m),
                _ => json!({}),
            },
            _ => json!({}),
        };
        normalized.push(ToolCall {
            id,
            name: tc.name,
            arguments,
        });
    }
    ProviderTurnResult {
        content: turn.content,
        tool_calls: normalized,
        usage: turn.usage,
        replay_envelope: turn.replay_envelope,
    }
}

type TurnHandler = Box<
    dyn FnMut(
            PreparedRequest,
        ) -> Pin<Box<dyn Future<Output = Result<ProviderTurnResult, SdkError>> + Send>>
        + Send,
>;

pub enum ReplayTurn {
    Static(ProviderTurnResult),
    Dynamic(TurnHandler),
}

impl ReplayTurn {
    pub fn from_fn<F>(mut f: F) -> Self
    where
        F: FnMut(PreparedRequest) -> Result<ProviderTurnResult, SdkError> + Send + 'static,
    {
        Self::Dynamic(Box::new(move |req| {
            let res = f(req);
            Box::pin(async move { res })
        }))
    }
}

pub struct ReplayProvider {
    queue: Mutex<VecDeque<ReplayTurn>>,
    recorded: Mutex<Vec<PreparedRequest>>,
    stream_deltas: bool,
}

impl ReplayProvider {
    pub fn new(turns: impl IntoIterator<Item = ReplayTurn>) -> Self {
        Self {
            queue: Mutex::new(turns.into_iter().collect()),
            recorded: Mutex::new(Vec::new()),
            stream_deltas: false,
        }
    }

    /// Report each scripted turn as deltas (its text, then its tool calls) when the driver streams.
    pub fn with_stream_deltas(mut self, stream_deltas: bool) -> Self {
        self.stream_deltas = stream_deltas;
        self
    }

    pub fn from_results(turns: impl IntoIterator<Item = ProviderTurnResult>) -> Self {
        Self::new(turns.into_iter().map(ReplayTurn::Static))
    }

    pub fn recorded_requests(&self) -> Vec<PreparedRequest> {
        self.recorded.lock().expect("lock").clone()
    }
}

#[async_trait]
impl LlmProvider for ReplayProvider {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        self.recorded.lock().expect("lock").push(request.clone());
        let next = self
            .queue
            .lock()
            .expect("lock")
            .pop_front()
            .ok_or_else(|| {
                SdkError::Provider(format!("ReplayProvider exhausted at turn {}", request.turn))
            })?;
        let raw = match next {
            ReplayTurn::Static(t) => t,
            ReplayTurn::Dynamic(mut f) => f(request).await?,
        };
        Ok(normalize_provider_turn(raw))
    }

    async fn complete_streaming(
        &self,
        request: PreparedRequest,
        on_delta: DeltaSink,
    ) -> Result<ProviderTurnResult, SdkError> {
        let turn = self.complete(request).await?;
        if self.stream_deltas {
            if !turn.content.is_empty() {
                on_delta(ProviderDelta::Text {
                    text: turn.content.clone(),
                });
            }
            for (index, tc) in turn.tool_calls.iter().enumerate() {
                on_delta(ProviderDelta::ToolCall {
                    index,
                    id: Some(tc.id.clone()),
                    name: Some(tc.name.clone()),
                    arguments: Some(tc.arguments.to_string()),
                });
            }
        }
        Ok(turn)
    }
}

// ── Shared HTTP plumbing ────────────────────────────────────────────────────

/// Settings every HTTP provider shares.
#[derive(Clone)]
struct HttpConfig {
    client: reqwest::Client,
    api_key: String,
    model: String,
    base_url: String,
    max_tokens: Option<u32>,
    extra_body: Map<String, Value>,
    headers: Vec<(String, String)>,
    retry: Option<ProviderRetry>,
    /// `provider` of the errors, such as `openai`.
    id: &'static str,
    /// The API's name in error messages, such as `OpenAI`.
    label: &'static str,
}

impl HttpConfig {
    fn new(
        api_key: String,
        model: String,
        base_url: &str,
        id: &'static str,
        label: &'static str,
    ) -> Self {
        Self {
            client: reqwest::Client::new(),
            api_key,
            model,
            base_url: base_url.to_string(),
            max_tokens: None,
            extra_body: Map::new(),
            headers: Vec::new(),
            retry: Some(ProviderRetry::default()),
            id,
            label,
        }
    }

    fn merge_extra_body(&mut self, extra: Value) {
        if let Value::Object(map) = extra {
            self.extra_body.extend(map);
        }
    }

    async fn post(
        &self,
        url: String,
        auth: &[(&str, String)],
        mut body: Value,
    ) -> Result<reqwest::Response, SdkError> {
        if let Value::Object(ref mut map) = body {
            map.extend(self.extra_body.clone());
        }
        let mut rb = self.client.post(url).json(&body);
        for (name, value) in auth {
            rb = rb.header(*name, value);
        }
        for (name, value) in &self.headers {
            rb = rb.header(name, value);
        }
        let resp = rb
            .send()
            .await
            .map_err(|e| transport_error(self.id, self.label, &e))?;
        if !resp.status().is_success() {
            return Err(http_error(self.id, self.label, resp).await.into());
        }
        Ok(resp)
    }

    /// The JSON body of a non-streaming response.
    async fn read_json(&self, resp: reqwest::Response) -> Result<Value, SdkError> {
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| transport_error(self.id, self.label, &e))?;
        serde_json::from_slice(&bytes).map_err(|e| protocol_error(self.id, self.label, e).into())
    }

    fn sse(&self, resp: reqwest::Response) -> SseReader {
        SseReader {
            resp,
            bytes: Vec::new(),
            text: String::new(),
            done: false,
            id: self.id,
            label: self.label,
        }
    }
}

/// Reconciliation bypasses each HTTP provider's ordinary retry loop, including
/// streaming calls that fail before the first delta reaches the caller.
macro_rules! http_provider {
    ($provider:ident) => {
        #[async_trait]
        impl LlmProvider for $provider {
            fn model_id(&self) -> &str {
                &self.http.model
            }

            async fn complete_once(
                &self,
                request: PreparedRequest,
                on_delta: Option<DeltaSink>,
            ) -> Result<ProviderTurnResult, SdkError> {
                self.call(request, on_delta).await
            }

            async fn complete(
                &self,
                request: PreparedRequest,
            ) -> Result<ProviderTurnResult, SdkError> {
                with_retry(self.http.retry.as_ref(), None, |sink| {
                    self.call(request.clone(), sink)
                })
                .await
            }

            async fn complete_streaming(
                &self,
                request: PreparedRequest,
                on_delta: DeltaSink,
            ) -> Result<ProviderTurnResult, SdkError> {
                with_retry(self.http.retry.as_ref(), Some(on_delta), |sink| {
                    self.call(request.clone(), sink)
                })
                .await
            }
        }
    };
}

/// Builder methods shared by the HTTP providers.
macro_rules! http_builder_methods {
    () => {
        /// Send requests to another endpoint that speaks the same API.
        pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
            self.http.base_url = base_url.into().trim_end_matches('/').to_string();
            self
        }

        /// Use this HTTP client (proxies, timeouts, TLS settings).
        pub fn with_client(mut self, client: reqwest::Client) -> Self {
            self.http.client = client;
            self
        }

        /// Cap the tokens the model may generate per turn.
        pub fn with_max_tokens(mut self, max_tokens: u32) -> Self {
            self.http.max_tokens = Some(max_tokens);
            self
        }

        /// Merge these fields into every request body (for example `temperature`, `top_p`,
        /// or a vendor's own options). Later fields win; a non-object value is ignored.
        pub fn with_extra_body(mut self, extra: Value) -> Self {
            self.http.merge_extra_body(extra);
            self
        }

        /// Send this header with every request.
        pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
            self.http.headers.push((name.into(), value.into()));
            self
        }

        /// How failed calls are retried. By default rate limits (429), server errors (5xx) and
        /// network failures are retried twice with backoff, honoring `Retry-After`, as long as
        /// nothing of the reply has streamed.
        pub fn with_retry(mut self, retry: ProviderRetry) -> Self {
            self.http.retry = Some(retry);
            self
        }

        /// Make one attempt per call, never retrying.
        pub fn without_retry(mut self) -> Self {
            self.http.retry = None;
            self
        }
    };
}

struct SseEvent {
    data: String,
}

fn parse_sse_block(block: &str) -> Option<SseEvent> {
    let mut data: Vec<&str> = Vec::new();
    for line in block.split('\n') {
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.find(':') {
            Some(i) => (
                &line[..i],
                line[i + 1..].strip_prefix(' ').unwrap_or(&line[i + 1..]),
            ),
            None => (line, ""),
        };
        if field == "data" {
            data.push(value);
        }
    }
    (!data.is_empty()).then(|| SseEvent {
        data: data.join("\n"),
    })
}

/// Server-sent events of a streaming response.
struct SseReader {
    resp: reqwest::Response,
    bytes: Vec<u8>,
    text: String,
    done: bool,
    id: &'static str,
    label: &'static str,
}

impl SseReader {
    async fn next(&mut self) -> Result<Option<SseEvent>, SdkError> {
        loop {
            if let Some(cut) = self.text.find("\n\n") {
                let block: String = self.text.drain(..cut + 2).collect();
                if let Some(ev) = parse_sse_block(&block[..cut]) {
                    return Ok(Some(ev));
                }
                continue;
            }
            if self.done {
                if self.text.is_empty() {
                    return Ok(None);
                }
                let rest = std::mem::take(&mut self.text);
                return Ok(parse_sse_block(&rest));
            }
            let chunk = self
                .resp
                .chunk()
                .await
                .map_err(|e| transport_error(self.id, self.label, &e))?;
            match chunk {
                Some(chunk) => {
                    self.bytes.extend_from_slice(&chunk);
                    self.decode(false);
                }
                None => {
                    self.done = true;
                    self.decode(true);
                }
            }
        }
    }

    fn decode(&mut self, end: bool) {
        // Keep an incomplete UTF-8 sequence at the end for the next chunk.
        let valid = match std::str::from_utf8(&self.bytes) {
            Ok(_) => self.bytes.len(),
            Err(e) if !end && e.error_len().is_none() => e.valid_up_to(),
            Err(_) => self.bytes.len(),
        };
        let piece = String::from_utf8_lossy(&self.bytes[..valid]).into_owned();
        self.bytes.drain(..valid);
        self.text.push_str(&piece);
        if self.text.contains('\r') {
            // A trailing '\r' may be the first half of a "\r\n" split across chunks.
            let keep_cr = !end && self.text.ends_with('\r');
            let body = if keep_cr {
                &self.text[..self.text.len() - 1]
            } else {
                &self.text[..]
            };
            let mut normalized = body.replace("\r\n", "\n").replace('\r', "\n");
            if keep_cr {
                normalized.push('\r');
            }
            self.text = normalized;
        }
    }
}

fn system_text(req: &PreparedRequest) -> String {
    [req.system_stable.as_str(), req.system_knowledge.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn attachment_data(a: &Attachment) -> Result<&str, SdkError> {
    a.data.as_deref().ok_or_else(|| {
        SdkError::Provider(format!(
            "attachment {} has no data: resolve blob_ref before calling the provider",
            a.blob_ref
                .as_deref()
                .or(a.name.as_deref())
                .unwrap_or(&a.media_type)
        ))
    })
}

fn data_url(a: &Attachment) -> Result<String, SdkError> {
    Ok(format!(
        "data:{};base64,{}",
        a.media_type,
        attachment_data(a)?
    ))
}

fn is_image(a: &Attachment) -> bool {
    a.media_type.starts_with("image/")
}

fn is_pdf(a: &Attachment) -> bool {
    a.media_type == "application/pdf"
}

fn unsupported_note(a: &Attachment, provider: &str) -> String {
    let label = match &a.name {
        Some(name) => format!("{name} ({})", a.media_type),
        None => a.media_type.clone(),
    };
    format!(
        "[attachment {label} not sent: {provider} does not accept {}]",
        a.media_type
    )
}

fn json_object_or_empty(raw: &str) -> Value {
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => Value::Object(map),
        _ => json!({}),
    }
}

fn u64_at(v: &Value, pointer: &str) -> u64 {
    v.pointer(pointer).and_then(Value::as_u64).unwrap_or(0)
}

// ── OpenAI Chat Completions (and compatible endpoints) ──────────────────────

fn openai_part(a: &Attachment) -> Result<Value, SdkError> {
    Ok(if is_image(a) {
        json!({ "type": "image_url", "image_url": { "url": data_url(a)? } })
    } else if is_pdf(a) {
        json!({
            "type": "file",
            "file": { "filename": a.name.as_deref().unwrap_or("document.pdf"), "file_data": data_url(a)? }
        })
    } else {
        json!({ "type": "text", "text": unsupported_note(a, "Chat Completions") })
    })
}

fn openai_user_content(text: &str, attachments: &[Attachment]) -> Result<Value, SdkError> {
    if attachments.is_empty() {
        return Ok(json!(text));
    }
    let mut parts = Vec::with_capacity(attachments.len() + 1);
    if !text.is_empty() {
        parts.push(json!({ "type": "text", "text": text }));
    }
    for a in attachments {
        parts.push(openai_part(a)?);
    }
    Ok(Value::Array(parts))
}

/// DeepSeek, Kimi, GLM and Qwen return a thinking model's reasoning as `reasoning_content`, and
/// expect it back on the assistant message: DeepSeek rejects a tool-calling request without it
/// (HTTP 400). The OpenAI provider keeps it as the turn's replay envelope `{"reasoning_content"}`.
fn with_openai_reasoning(mut turn: Value, reasoning: &str) -> Value {
    if !reasoning.is_empty() {
        turn["replay_envelope"] = json!({ "reasoning_content": reasoning });
    }
    turn
}

fn openai_messages(req: &PreparedRequest) -> Result<Vec<Value>, SdkError> {
    let mut messages = Vec::new();
    let sys = system_text(req);
    if !sys.is_empty() {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    // A tool message carries text only: its attachments follow the turn's tool messages
    // as one user message.
    let mut tool_parts: Vec<Value> = Vec::new();
    let flush = |messages: &mut Vec<Value>, parts: &mut Vec<Value>| {
        if !parts.is_empty() {
            messages.push(json!({ "role": "user", "content": std::mem::take(parts) }));
        }
    };
    for m in &req.turns {
        match m {
            TurnMessage::User {
                content,
                attachments,
            } => {
                flush(&mut messages, &mut tool_parts);
                messages.push(
                    json!({ "role": "user", "content": openai_user_content(content, attachments)? }),
                );
            }
            TurnMessage::Assistant {
                content,
                tool_calls,
                replay_envelope,
            } => {
                flush(&mut messages, &mut tool_parts);
                let mut obj = json!({
                    "role": "assistant",
                    "content": if content.is_empty() { Value::Null } else { json!(content) }
                });
                if !tool_calls.is_empty() {
                    let tcs: Vec<Value> = tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": { "name": tc.name, "arguments": tc.arguments.to_string() }
                            })
                        })
                        .collect();
                    obj["tool_calls"] = json!(tcs);
                }
                if let Some(reasoning) = replay_envelope
                    .as_ref()
                    .filter(|e| e.is_object())
                    .and_then(|e| e.get("reasoning_content"))
                    .filter(|r| r.is_string())
                {
                    obj["reasoning_content"] = reasoning.clone();
                }
                messages.push(obj);
            }
            TurnMessage::Tool {
                call_id,
                tool_name,
                content,
                attachments,
                ..
            } => {
                messages
                    .push(json!({ "role": "tool", "tool_call_id": call_id, "content": content }));
                if !attachments.is_empty() {
                    tool_parts.push(json!({
                        "type": "text",
                        "text": format!("Attachments returned by tool {tool_name} (call_id={call_id}):")
                    }));
                    for a in attachments {
                        tool_parts.push(openai_part(a)?);
                    }
                }
            }
        }
    }
    flush(&mut messages, &mut tool_parts);
    messages.push(json!({
        "role": "user",
        "content": openai_user_content(&req.state_turn, &req.state_attachments)?
    }));
    Ok(messages)
}

fn openai_usage(u: &Value) -> Value {
    json!({
        "input_tokens": u64_at(u, "/prompt_tokens"),
        "output_tokens": u64_at(u, "/completion_tokens"),
        "cache_read_tokens": u64_at(u, "/prompt_tokens_details/cached_tokens")
    })
}

/// The field that caps the reply's length on a Chat Completions endpoint. OpenAI itself takes
/// `max_completion_tokens` (its reasoning models reject `max_tokens`); most compatible endpoints
/// know only `max_tokens`.
pub fn openai_max_tokens_param(base_url: &str) -> &'static str {
    let rest = base_url.split_once("://").map_or(base_url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    if host.eq_ignore_ascii_case("api.openai.com") {
        "max_completion_tokens"
    } else {
        "max_tokens"
    }
}

/// OpenAI Chat Completions, or any endpoint that speaks it (DeepSeek, Kimi, Qwen, GLM, Ollama, ...).
pub struct OpenAiProvider {
    http: HttpConfig,
    max_tokens_param: Option<&'static str>,
}

impl OpenAiProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            http: HttpConfig::new(
                api_key.into(),
                model.into(),
                "https://api.openai.com/v1",
                "openai",
                "OpenAI",
            ),
            max_tokens_param: None,
        }
    }

    http_builder_methods!();

    /// Send `with_max_tokens` as `max_completion_tokens` (`true`) or `max_tokens` (`false`).
    /// Default: `max_completion_tokens` for api.openai.com, `max_tokens` for other endpoints.
    pub fn with_max_completion_tokens(mut self, yes: bool) -> Self {
        self.max_tokens_param = Some(if yes {
            "max_completion_tokens"
        } else {
            "max_tokens"
        });
        self
    }

    async fn call(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        let mut body = json!({ "model": self.http.model, "messages": openai_messages(&request)? });
        if let Some(max) = self.http.max_tokens {
            let field = self
                .max_tokens_param
                .unwrap_or_else(|| openai_max_tokens_param(&self.http.base_url));
            body[field] = json!(max);
        }
        if on_delta.is_some() {
            body["stream"] = json!(true);
            body["stream_options"] = json!({ "include_usage": true });
        }
        if request.allow_tools && !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": { "name": t.name, "description": t.description, "parameters": t.parameters }
                    })
                })
                .collect();
            body["tools"] = json!(tools);
        }
        let resp = self
            .http
            .post(
                format!("{}/chat/completions", self.http.base_url),
                &[("authorization", format!("Bearer {}", self.http.api_key))],
                body,
            )
            .await?;

        let Some(on_delta) = on_delta else {
            let data = self.http.read_json(resp).await?;
            let msg = data
                .pointer("/choices/0/message")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let tcs: Vec<Value> = msg
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|tc| {
                            json!({
                                "id": tc.get("id").and_then(Value::as_str).unwrap_or(""),
                                "name": tc.pointer("/function/name").and_then(Value::as_str).unwrap_or(""),
                                "arguments": tc.pointer("/function/arguments").cloned().unwrap_or_else(|| json!({}))
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let reasoning = msg
                .get("reasoning_content")
                .and_then(Value::as_str)
                .unwrap_or("");
            return Ok(normalize_provider_turn_json(with_openai_reasoning(
                json!({
                    "content": msg.get("content").and_then(Value::as_str).unwrap_or(""),
                    "tool_calls": tcs,
                    "usage": data.get("usage").filter(|u| u.is_object()).map(openai_usage)
                }),
                reasoning,
            )));
        };

        let mut content = String::new();
        let mut reasoning_content = String::new();
        let mut usage: Option<Value> = None;
        // Per tool call index: (id, name, arguments so far).
        let mut calls: Vec<(Option<String>, Option<String>, String)> = Vec::new();
        let mut sse = self.http.sse(resp);
        while let Some(ev) = sse.next().await? {
            if ev.data == "[DONE]" {
                break;
            }
            let chunk: Value = serde_json::from_str(&ev.data)?;
            if let Some(err) = chunk.get("error").filter(|e| !e.is_null()) {
                return Err(stream_error("openai", "OpenAI", err).into());
            }
            if let Some(u) = chunk.get("usage").filter(|u| u.is_object()) {
                usage = Some(u.clone());
            }
            let Some(delta) = chunk.pointer("/choices/0/delta") else {
                continue;
            };
            if let Some(text) = delta.get("reasoning_content").and_then(Value::as_str) {
                reasoning_content.push_str(text);
            }
            if let Some(text) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
            {
                on_delta(ProviderDelta::Reasoning {
                    text: text.to_string(),
                });
            }
            if let Some(text) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
            {
                content.push_str(text);
                on_delta(ProviderDelta::Text {
                    text: text.to_string(),
                });
            }
            for tc in delta
                .get("tool_calls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let index = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if calls.len() <= index {
                    calls.resize(index + 1, (None, None, String::new()));
                }
                let id = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let name = tc
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let arguments = tc
                    .pointer("/function/arguments")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let slot = &mut calls[index];
                if id.is_some() {
                    slot.0 = id.clone();
                }
                if slot.1.is_none() {
                    slot.1 = name.clone();
                }
                if let Some(ref args) = arguments {
                    slot.2.push_str(args);
                }
                on_delta(ProviderDelta::ToolCall {
                    index,
                    id,
                    name,
                    arguments,
                });
            }
        }
        let tcs: Vec<Value> = calls
            .into_iter()
            .filter_map(|(id, name, args)| {
                name.map(|name| {
                    json!({ "id": id.unwrap_or_default(), "name": name, "arguments": json_object_or_empty(&args) })
                })
            })
            .collect();
        Ok(normalize_provider_turn_json(with_openai_reasoning(
            json!({
                "content": content,
                "tool_calls": tcs,
                "usage": usage.as_ref().map(openai_usage)
            }),
            &reasoning_content,
        )))
    }
}

http_provider!(OpenAiProvider);

// ── Anthropic Messages ──────────────────────────────────────────────────────

fn anthropic_block(a: &Attachment) -> Result<Value, SdkError> {
    Ok(if is_image(a) || is_pdf(a) {
        json!({
            "type": if is_image(a) { "image" } else { "document" },
            "source": { "type": "base64", "media_type": a.media_type, "data": attachment_data(a)? }
        })
    } else {
        json!({ "type": "text", "text": unsupported_note(a, "Anthropic") })
    })
}

fn anthropic_content(text: &str, attachments: &[Attachment]) -> Result<Value, SdkError> {
    if attachments.is_empty() {
        return Ok(json!(text));
    }
    let mut blocks = Vec::with_capacity(attachments.len() + 1);
    if !text.is_empty() {
        blocks.push(json!({ "type": "text", "text": text }));
    }
    for a in attachments {
        blocks.push(anthropic_block(a)?);
    }
    Ok(Value::Array(blocks))
}

fn anthropic_messages(req: &PreparedRequest) -> Result<Vec<Value>, SdkError> {
    let mut messages = Vec::new();
    let mut pending_tools = Vec::new();
    let flush = |msgs: &mut Vec<Value>, pt: &mut Vec<Value>| {
        if !pt.is_empty() {
            msgs.push(json!({ "role": "user", "content": std::mem::take(pt) }));
        }
    };
    for m in &req.turns {
        match m {
            TurnMessage::User {
                content,
                attachments,
            } => {
                flush(&mut messages, &mut pending_tools);
                messages.push(
                    json!({ "role": "user", "content": anthropic_content(content, attachments)? }),
                );
            }
            TurnMessage::Assistant {
                content,
                tool_calls,
                replay_envelope,
            } => {
                flush(&mut messages, &mut pending_tools);
                if let Some(env @ Value::Array(_)) = replay_envelope {
                    messages.push(json!({ "role": "assistant", "content": env }));
                } else {
                    let mut blocks = Vec::new();
                    if !content.is_empty() {
                        blocks.push(json!({ "type": "text", "text": content }));
                    }
                    for tc in tool_calls {
                        blocks.push(json!({ "type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments }));
                    }
                    if blocks.is_empty() {
                        blocks.push(json!({ "type": "text", "text": "" }));
                    }
                    messages.push(json!({ "role": "assistant", "content": blocks }));
                }
            }
            TurnMessage::Tool {
                call_id,
                content,
                is_error,
                attachments,
                ..
            } => {
                pending_tools.push(json!({
                    "type": "tool_result",
                    "tool_use_id": call_id,
                    "content": anthropic_content(content, attachments)?,
                    "is_error": is_error
                }));
            }
        }
    }
    flush(&mut messages, &mut pending_tools);
    messages.push(json!({
        "role": "user",
        "content": anthropic_content(&req.state_turn, &req.state_attachments)?
    }));
    Ok(messages)
}

fn anthropic_turn(blocks: Vec<Value>, usage: Option<&Value>) -> ProviderTurnResult {
    let mut texts = Vec::new();
    let mut tcs = Vec::new();
    for b in &blocks {
        match b.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = b
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty())
                {
                    texts.push(t.to_string());
                }
            }
            Some("tool_use") => {
                tcs.push(json!({
                    "id": b.get("id").and_then(Value::as_str).unwrap_or(""),
                    "name": b.get("name").and_then(Value::as_str).unwrap_or(""),
                    "arguments": b.get("input").cloned().unwrap_or_else(|| json!({}))
                }));
            }
            _ => {}
        }
    }
    let usage = usage.map(|u| {
        json!({
            "input_tokens": u64_at(u, "/input_tokens"),
            "output_tokens": u64_at(u, "/output_tokens"),
            "cache_read_tokens": u64_at(u, "/cache_read_input_tokens"),
            "cache_write_tokens": u64_at(u, "/cache_creation_input_tokens")
        })
    });
    normalize_provider_turn_json(json!({
        "content": texts.join("\n"),
        "tool_calls": tcs,
        "usage": usage,
        "replay_envelope": blocks
    }))
}

/// Marks the end of the conversation before the state turn as a prompt-cache breakpoint, so each
/// call reads the earlier turns from the cache and writes only the new ones. Thinking blocks and
/// empty text cannot carry one; the messages stay unchanged when no block can.
fn mark_conversation_cache_breakpoint(messages: &mut [Value]) {
    let Some(at) = messages.len().checked_sub(2) else {
        return;
    };
    let target = &mut messages[at];
    if let Some(text) = target.get("content").and_then(Value::as_str) {
        let text = text.to_string();
        target["content"] = json!([{ "type": "text", "text": text }]);
    }
    let Some(blocks) = target.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for block in blocks.iter_mut().rev() {
        let cacheable = match block.get("type").and_then(Value::as_str) {
            Some("text") => block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.is_empty()),
            Some("tool_use" | "tool_result" | "image" | "document") => true,
            _ => false,
        };
        if cacheable {
            block["cache_control"] = json!({ "type": "ephemeral" });
            return;
        }
    }
}

pub struct AnthropicProvider {
    http: HttpConfig,
    prompt_cache: bool,
}

impl AnthropicProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            http: HttpConfig::new(
                api_key.into(),
                model.into(),
                "https://api.anthropic.com",
                "anthropic",
                "Anthropic",
            ),
            prompt_cache: true,
        }
    }

    http_builder_methods!();

    /// Prompt caching (on by default): breakpoints after the stable system prompt, after the
    /// knowledge section, and after the conversation so far. `false` sends no `cache_control`.
    pub fn with_prompt_cache(mut self, enabled: bool) -> Self {
        self.prompt_cache = enabled;
        self
    }

    async fn call(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        let mut system = Vec::new();
        for text in [&request.system_stable, &request.system_knowledge] {
            if !text.is_empty() {
                let mut block = json!({ "type": "text", "text": text });
                if self.prompt_cache {
                    block["cache_control"] = json!({ "type": "ephemeral" });
                }
                system.push(block);
            }
        }
        let mut messages = anthropic_messages(&request)?;
        if self.prompt_cache {
            mark_conversation_cache_breakpoint(&mut messages);
        }
        let mut body = json!({
            "model": self.http.model,
            "max_tokens": self.http.max_tokens.unwrap_or(4096),
            "system": system,
            "messages": messages
        });
        if on_delta.is_some() {
            body["stream"] = json!(true);
        }
        if request.allow_tools && !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| json!({ "name": t.name, "description": t.description, "input_schema": t.parameters }))
                .collect();
            body["tools"] = json!(tools);
        }
        let resp = self
            .http
            .post(
                format!("{}/v1/messages", self.http.base_url),
                &[
                    ("x-api-key", self.http.api_key.clone()),
                    ("anthropic-version", "2023-06-01".to_string()),
                ],
                body,
            )
            .await?;

        let Some(on_delta) = on_delta else {
            let data = self.http.read_json(resp).await?;
            let blocks = data
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            return Ok(anthropic_turn(blocks, data.get("usage")));
        };

        let mut blocks: Vec<Option<Value>> = Vec::new();
        let mut tool_json: HashMap<usize, String> = HashMap::new();
        let mut tool_ordinal: HashMap<usize, usize> = HashMap::new();
        let mut usage = Map::new();
        let mut sse = self.http.sse(resp);
        while let Some(ev) = sse.next().await? {
            let data: Value = serde_json::from_str(&ev.data)?;
            let index = data.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
            match data.get("type").and_then(Value::as_str) {
                Some("message_start") => {
                    if let Some(Value::Object(u)) = data.pointer("/message/usage") {
                        usage.extend(u.clone());
                    }
                }
                Some("content_block_start") => {
                    let block = data
                        .get("content_block")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                        let ordinal = tool_ordinal.len();
                        tool_ordinal.insert(index, ordinal);
                        tool_json.insert(index, String::new());
                        on_delta(ProviderDelta::ToolCall {
                            index: ordinal,
                            id: Some(
                                block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                            ),
                            name: Some(
                                block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                            ),
                            arguments: None,
                        });
                    }
                    if blocks.len() <= index {
                        blocks.resize(index + 1, None);
                    }
                    blocks[index] = Some(block);
                }
                Some("content_block_delta") => {
                    let (Some(Some(block)), Some(d)) = (blocks.get_mut(index), data.get("delta"))
                    else {
                        continue;
                    };
                    let piece =
                        |key: &str| d.get(key).and_then(Value::as_str).unwrap_or("").to_string();
                    let append = |block: &mut Value, key: &str, more: &str| {
                        let joined = format!(
                            "{}{more}",
                            block.get(key).and_then(Value::as_str).unwrap_or("")
                        );
                        block[key] = json!(joined);
                    };
                    match d.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            let text = piece("text");
                            append(block, "text", &text);
                            on_delta(ProviderDelta::Text { text });
                        }
                        Some("input_json_delta") => {
                            let partial = piece("partial_json");
                            tool_json.entry(index).or_default().push_str(&partial);
                            on_delta(ProviderDelta::ToolCall {
                                index: tool_ordinal.get(&index).copied().unwrap_or(0),
                                id: None,
                                name: None,
                                arguments: Some(partial),
                            });
                        }
                        Some("thinking_delta") => {
                            let text = piece("thinking");
                            append(block, "thinking", &text);
                            on_delta(ProviderDelta::Reasoning { text });
                        }
                        Some("signature_delta") => {
                            append(block, "signature", &piece("signature"));
                        }
                        _ => {}
                    }
                }
                Some("content_block_stop") => {
                    if let Some(Some(block)) = blocks.get_mut(index) {
                        if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                            let raw = tool_json.get(&index).map(String::as_str).unwrap_or("");
                            block["input"] = json_object_or_empty(raw);
                        }
                    }
                }
                Some("message_delta") => {
                    if let Some(Value::Object(u)) = data.get("usage") {
                        usage.extend(u.clone());
                    }
                }
                Some("error") => {
                    return Err(stream_error(
                        "anthropic",
                        "Anthropic",
                        data.get("error").unwrap_or(&Value::Null),
                    )
                    .into());
                }
                _ => {}
            }
        }
        let usage = (!usage.is_empty()).then_some(Value::Object(usage));
        Ok(anthropic_turn(
            blocks.into_iter().flatten().collect(),
            usage.as_ref(),
        ))
    }
}

http_provider!(AnthropicProvider);

// ── OpenAI Responses ────────────────────────────────────────────────────────

fn responses_part(a: &Attachment) -> Result<Value, SdkError> {
    Ok(if is_image(a) {
        json!({ "type": "input_image", "image_url": data_url(a)? })
    } else if is_pdf(a) {
        json!({
            "type": "input_file",
            "filename": a.name.clone().unwrap_or_else(|| "document.pdf".into()),
            "file_data": data_url(a)?
        })
    } else {
        json!({ "type": "input_text", "text": unsupported_note(a, "the Responses API") })
    })
}

fn responses_content(text: &str, attachments: &[Attachment]) -> Result<Value, SdkError> {
    if attachments.is_empty() {
        return Ok(json!(text));
    }
    let mut parts = Vec::with_capacity(attachments.len() + 1);
    if !text.is_empty() {
        parts.push(json!({ "type": "input_text", "text": text }));
    }
    for a in attachments {
        parts.push(responses_part(a)?);
    }
    Ok(Value::Array(parts))
}

/// Output items of an earlier response, made fit to send back as input with `store: false`.
fn replay_response_items(items: &[Value], out: &mut Vec<Value>) {
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            Some("reasoning") => {
                // Without encrypted content the server would look the item up, and nothing is stored.
                if let Some(enc) = item.get("encrypted_content").filter(|v| !v.is_null()) {
                    out.push(json!({
                        "type": "reasoning",
                        "id": item.get("id").cloned().unwrap_or(Value::Null),
                        "summary": item.get("summary").cloned().unwrap_or_else(|| json!([])),
                        "encrypted_content": enc
                    }));
                }
            }
            Some("function_call") => out.push(json!({
                "type": "function_call",
                "call_id": item.get("call_id").cloned().unwrap_or(Value::Null),
                "name": item.get("name").cloned().unwrap_or(Value::Null),
                "arguments": item.get("arguments").and_then(Value::as_str).unwrap_or("{}")
            })),
            Some("message") => {
                let text: String = item
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|parts| {
                        parts
                            .iter()
                            .filter(|p| {
                                p.get("type").and_then(Value::as_str) == Some("output_text")
                            })
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default();
                if !text.is_empty() {
                    out.push(json!({ "role": "assistant", "content": text }));
                }
            }
            _ => {}
        }
    }
}

fn responses_input(req: &PreparedRequest) -> Result<Vec<Value>, SdkError> {
    let mut input = Vec::new();
    for m in &req.turns {
        match m {
            TurnMessage::User {
                content,
                attachments,
            } => {
                input.push(
                    json!({ "role": "user", "content": responses_content(content, attachments)? }),
                );
            }
            TurnMessage::Assistant {
                content,
                tool_calls,
                replay_envelope,
            } => {
                if let Some(Value::Array(items)) = replay_envelope {
                    replay_response_items(items, &mut input);
                } else {
                    if !content.is_empty() {
                        input.push(json!({ "role": "assistant", "content": content }));
                    }
                    for tc in tool_calls {
                        input.push(json!({
                            "type": "function_call",
                            "call_id": tc.id,
                            "name": tc.name,
                            "arguments": tc.arguments.to_string()
                        }));
                    }
                }
            }
            TurnMessage::Tool {
                call_id,
                content,
                attachments,
                ..
            } => {
                let output = if attachments.is_empty() {
                    json!(content)
                } else {
                    let mut parts = vec![json!({ "type": "input_text", "text": content })];
                    for a in attachments {
                        parts.push(responses_part(a)?);
                    }
                    Value::Array(parts)
                };
                input.push(
                    json!({ "type": "function_call_output", "call_id": call_id, "output": output }),
                );
            }
        }
    }
    input.push(json!({
        "role": "user",
        "content": responses_content(&req.state_turn, &req.state_attachments)?
    }));
    Ok(input)
}

fn responses_turn(data: &Value) -> ProviderTurnResult {
    let output = data
        .get("output")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut content = String::new();
    let mut tool_calls = Vec::new();
    for item in &output {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                for part in item.get("content").and_then(Value::as_array).into_iter().flatten() {
                    if part.get("type").and_then(Value::as_str) == Some("output_text") {
                        content.push_str(part.get("text").and_then(Value::as_str).unwrap_or(""));
                    }
                }
            }
            Some("function_call") => tool_calls.push(json!({
                "id": item.get("call_id").and_then(Value::as_str).unwrap_or(""),
                "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                "arguments": json_object_or_empty(item.get("arguments").and_then(Value::as_str).unwrap_or("{}"))
            })),
            _ => {}
        }
    }
    let usage = data.get("usage").filter(|u| u.is_object()).map(|u| {
        json!({
            "input_tokens": u64_at(u, "/input_tokens"),
            "output_tokens": u64_at(u, "/output_tokens"),
            "cache_read_tokens": u64_at(u, "/input_tokens_details/cached_tokens")
        })
    });
    normalize_provider_turn_json(json!({
        "content": content,
        "tool_calls": tool_calls,
        "usage": usage,
        "replay_envelope": output
    }))
}

/// OpenAI Responses API. Requests are stateless (`store: false`). With
/// [`with_reasoning`](Self::with_reasoning), the model's encrypted reasoning is requested and sent
/// back on later turns, so a reasoning model keeps its chain of thought across tool calls.
pub struct OpenAiResponsesProvider {
    http: HttpConfig,
    reasoning: Option<Value>,
}

impl OpenAiResponsesProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            http: HttpConfig::new(
                api_key.into(),
                model.into(),
                "https://api.openai.com/v1",
                "openai_responses",
                "OpenAI Responses",
            ),
            reasoning: None,
        }
    }

    http_builder_methods!();

    /// The `reasoning` request field, for example `{"effort": "medium", "summary": "auto"}`.
    pub fn with_reasoning(mut self, reasoning: Value) -> Self {
        self.reasoning = Some(reasoning);
        self
    }

    async fn call(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        let mut body = json!({ "model": self.http.model, "input": responses_input(&request)?, "store": false });
        let instructions = system_text(&request);
        if !instructions.is_empty() {
            body["instructions"] = json!(instructions);
        }
        if let Some(max) = self.http.max_tokens {
            body["max_output_tokens"] = json!(max);
        }
        if let Some(reasoning) = &self.reasoning {
            body["reasoning"] = reasoning.clone();
            body["include"] = json!(["reasoning.encrypted_content"]);
        }
        if request.allow_tools && !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.parameters,
                        "strict": false
                    })
                })
                .collect();
            body["tools"] = json!(tools);
        }
        if on_delta.is_some() {
            body["stream"] = json!(true);
        }
        let resp = self
            .http
            .post(
                format!("{}/responses", self.http.base_url),
                &[("authorization", format!("Bearer {}", self.http.api_key))],
                body,
            )
            .await?;
        let Some(on_delta) = on_delta else {
            return Ok(responses_turn(&self.http.read_json(resp).await?));
        };

        let mut tool_index: HashMap<u64, usize> = HashMap::new();
        let mut last: Option<Value> = None;
        let mut sse = self.http.sse(resp);
        while let Some(ev) = sse.next().await? {
            if ev.data == "[DONE]" {
                break;
            }
            let data: Value = serde_json::from_str(&ev.data)
                .map_err(|e| protocol_error("openai_responses", "OpenAI Responses", e))?;
            let text = |key: &str| {
                data.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            match data.get("type").and_then(Value::as_str) {
                Some("response.output_text.delta") => on_delta(ProviderDelta::Text {
                    text: text("delta"),
                }),
                Some("response.reasoning_summary_text.delta" | "response.reasoning_text.delta") => {
                    on_delta(ProviderDelta::Reasoning {
                        text: text("delta"),
                    })
                }
                Some("response.output_item.added") => {
                    let item = data.get("item").cloned().unwrap_or(Value::Null);
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        let index = tool_index.len();
                        tool_index.insert(
                            data.get("output_index")
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            index,
                        );
                        on_delta(ProviderDelta::ToolCall {
                            index,
                            id: item
                                .get("call_id")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            name: item.get("name").and_then(Value::as_str).map(str::to_string),
                            arguments: None,
                        });
                    }
                }
                Some("response.function_call_arguments.delta") => {
                    let at = data
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    on_delta(ProviderDelta::ToolCall {
                        index: tool_index.get(&at).copied().unwrap_or(0),
                        id: None,
                        name: None,
                        arguments: Some(text("delta")),
                    });
                }
                Some("response.completed" | "response.incomplete") => {
                    last = data.get("response").cloned();
                }
                Some("response.failed") => {
                    let response = data.get("response").cloned().unwrap_or(Value::Null);
                    let err = response.get("error").cloned().unwrap_or(Value::Null);
                    let mut failure = stream_error("openai_responses", "OpenAI Responses", &err);
                    failure.message = format!(
                        "OpenAI Responses failed: {}",
                        err.get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown error")
                    );
                    return Err(failure.into());
                }
                Some("error") => {
                    return Err(stream_error("openai_responses", "OpenAI Responses", &data).into());
                }
                _ => {}
            }
        }
        let Some(done) = last else {
            return Err(ProviderError::new(
                "openai_responses",
                ProviderErrorKind::Transport,
                true,
                "OpenAI Responses stream ended without a completed response",
            )
            .into());
        };
        Ok(responses_turn(&done))
    }
}

http_provider!(OpenAiResponsesProvider);

// ── Google Gemini ───────────────────────────────────────────────────────────

/// Prefix of call ids made up for Gemini function calls that come without an id.
pub const GEMINI_CALL_PREFIX: &str = "gemini-call-";

fn gemini_inline(a: &Attachment) -> Result<Value, SdkError> {
    Ok(json!({ "inlineData": { "mimeType": a.media_type, "data": attachment_data(a)? } }))
}

fn gemini_parts(text: &str, attachments: &[Attachment]) -> Result<Vec<Value>, SdkError> {
    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(json!({ "text": text }));
    }
    for a in attachments {
        parts.push(if is_image(a) || is_pdf(a) {
            gemini_inline(a)?
        } else {
            json!({ "text": unsupported_note(a, "Gemini") })
        });
    }
    if parts.is_empty() {
        parts.push(json!({ "text": "" }));
    }
    Ok(parts)
}

fn gemini_contents(req: &PreparedRequest) -> Result<Vec<Value>, SdkError> {
    let mut contents: Vec<(&'static str, Vec<Value>)> = Vec::new();
    // Gemini expects turns to alternate: merge consecutive turns of one role.
    let mut push = |role: &'static str, parts: Vec<Value>| match contents.last_mut() {
        Some((last, existing)) if *last == role => existing.extend(parts),
        _ => contents.push((role, parts)),
    };
    for m in &req.turns {
        match m {
            TurnMessage::User {
                content,
                attachments,
            } => push("user", gemini_parts(content, attachments)?),
            TurnMessage::Assistant {
                content,
                tool_calls,
                replay_envelope,
            } => {
                if let Some(Value::Array(parts)) = replay_envelope {
                    push("model", parts.clone());
                } else {
                    let mut parts = Vec::new();
                    if !content.is_empty() {
                        parts.push(json!({ "text": content }));
                    }
                    for tc in tool_calls {
                        let mut call = json!({ "name": tc.name, "args": tc.arguments });
                        if !tc.id.starts_with(GEMINI_CALL_PREFIX) {
                            call["id"] = json!(tc.id);
                        }
                        parts.push(json!({ "functionCall": call }));
                    }
                    if parts.is_empty() {
                        parts.push(json!({ "text": "" }));
                    }
                    push("model", parts);
                }
            }
            TurnMessage::Tool {
                call_id,
                tool_name,
                content,
                is_error,
                attachments,
            } => {
                let mut response = json!({
                    "name": tool_name,
                    "response": if *is_error { json!({ "error": content }) } else { json!({ "result": content }) }
                });
                if !call_id.starts_with(GEMINI_CALL_PREFIX) {
                    response["id"] = json!(call_id);
                }
                let mut parts = vec![json!({ "functionResponse": response })];
                for a in attachments.iter().filter(|a| is_image(a) || is_pdf(a)) {
                    parts.push(gemini_inline(a)?);
                }
                push("user", parts);
            }
        }
    }
    push(
        "user",
        gemini_parts(&req.state_turn, &req.state_attachments)?,
    );
    Ok(contents
        .into_iter()
        .map(|(role, parts)| json!({ "role": role, "parts": parts }))
        .collect())
}

/// Merge streamed parts: adjacent text parts of one kind join, keeping any thought signature.
fn merge_gemini_parts(parts: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for p in parts {
        let is_text = |v: &Value| {
            v.get("text").is_some_and(Value::is_string) && v.get("functionCall").is_none()
        };
        let thought = |v: &Value| v.get("thought").and_then(Value::as_bool).unwrap_or(false);
        let signed = |v: &Value| v.get("thoughtSignature").is_some_and(|s| !s.is_null());
        if let Some(last) = out.last_mut() {
            if is_text(&p)
                && is_text(last)
                && thought(last) == thought(&p)
                && !(signed(last) && signed(&p))
            {
                let joined = format!(
                    "{}{}",
                    last["text"].as_str().unwrap_or(""),
                    p["text"].as_str().unwrap_or("")
                );
                last["text"] = json!(joined);
                if signed(&p) {
                    last["thoughtSignature"] = p["thoughtSignature"].clone();
                }
                continue;
            }
        }
        out.push(p);
    }
    out
}

fn gemini_turn(parts: Vec<Value>, data: &Value, turn: u32) -> Result<ProviderTurnResult, SdkError> {
    let no_candidates = data
        .get("candidates")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty);
    if let Some(reason) = data
        .pointer("/promptFeedback/blockReason")
        .and_then(Value::as_str)
    {
        if no_candidates {
            return Err(ProviderError::new(
                "gemini",
                ProviderErrorKind::InvalidRequest,
                false,
                format!("Gemini blocked the prompt: {reason}"),
            )
            .with_provider_code(reason)
            .into());
        }
    }
    let mut content = String::new();
    let mut tool_calls = Vec::new();
    for p in &parts {
        if let Some(text) = p.get("text").and_then(Value::as_str) {
            if !p.get("thought").and_then(Value::as_bool).unwrap_or(false) {
                content.push_str(text);
            }
        }
        if let Some(fc) = p.get("functionCall") {
            let id = fc
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{GEMINI_CALL_PREFIX}{turn}-{}", tool_calls.len()));
            tool_calls.push(json!({
                "id": id,
                "name": fc.get("name").and_then(Value::as_str).unwrap_or(""),
                "arguments": fc.get("args").cloned().unwrap_or_else(|| json!({}))
            }));
        }
    }
    let usage = data.get("usageMetadata").filter(|u| u.is_object()).map(|u| {
        json!({
            "input_tokens": u64_at(u, "/promptTokenCount"),
            "output_tokens": u64_at(u, "/candidatesTokenCount") + u64_at(u, "/thoughtsTokenCount"),
            "cache_read_tokens": u64_at(u, "/cachedContentTokenCount")
        })
    });
    Ok(normalize_provider_turn_json(json!({
        "content": content,
        "tool_calls": tool_calls,
        "usage": usage,
        "replay_envelope": parts
    })))
}

fn percent_encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Google Gemini (Generative Language API). The model's parts, thought signatures included, are
/// sent back verbatim on later turns, as Gemini requires for multi-step tool use.
pub struct GeminiProvider {
    http: HttpConfig,
    thinking: Option<Value>,
}

impl GeminiProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            http: HttpConfig::new(
                api_key.into(),
                model.into(),
                "https://generativelanguage.googleapis.com/v1beta",
                "gemini",
                "Gemini",
            ),
            thinking: None,
        }
    }

    http_builder_methods!();

    /// `thinkingConfig`, for example `{"thinkingBudget": 1024, "includeThoughts": true}`.
    pub fn with_thinking(mut self, thinking: Value) -> Self {
        self.thinking = Some(thinking);
        self
    }

    async fn call(
        &self,
        request: PreparedRequest,
        on_delta: Option<DeltaSink>,
    ) -> Result<ProviderTurnResult, SdkError> {
        let mut body = json!({ "contents": gemini_contents(&request)? });
        let sys = system_text(&request);
        if !sys.is_empty() {
            body["systemInstruction"] = json!({ "parts": [{ "text": sys }] });
        }
        let mut generation = Map::new();
        if let Some(max) = self.http.max_tokens {
            generation.insert("maxOutputTokens".into(), json!(max));
        }
        if let Some(thinking) = &self.thinking {
            generation.insert("thinkingConfig".into(), thinking.clone());
        }
        if !generation.is_empty() {
            body["generationConfig"] = Value::Object(generation);
        }
        if request.allow_tools && !request.tools.is_empty() {
            let decls: Vec<Value> = request
                .tools
                .iter()
                .map(|t| json!({ "name": t.name, "description": t.description, "parametersJsonSchema": t.parameters }))
                .collect();
            body["tools"] = json!([{ "functionDeclarations": decls }]);
        }
        let model = percent_encode_path_segment(&self.http.model);
        let url = if on_delta.is_some() {
            format!(
                "{}/models/{model}:streamGenerateContent?alt=sse",
                self.http.base_url
            )
        } else {
            format!("{}/models/{model}:generateContent", self.http.base_url)
        };
        let resp = self
            .http
            .post(url, &[("x-goog-api-key", self.http.api_key.clone())], body)
            .await?;
        let Some(on_delta) = on_delta else {
            let data = self.http.read_json(resp).await?;
            let parts = data
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            return gemini_turn(merge_gemini_parts(parts), &data, request.turn);
        };

        let mut parts = Vec::new();
        let mut last = Map::new();
        let mut calls = 0usize;
        let mut sse = self.http.sse(resp);
        while let Some(ev) = sse.next().await? {
            let chunk: Value = serde_json::from_str(&ev.data)
                .map_err(|e| protocol_error("gemini", "Gemini", e))?;
            if let Some(err) = chunk.get("error").filter(|e| !e.is_null()) {
                return Err(stream_error("gemini", "Gemini", err).into());
            }
            if let Value::Object(map) = &chunk {
                for (k, v) in map {
                    if k != "usageMetadata" || !v.is_null() {
                        last.insert(k.clone(), v.clone());
                    }
                }
            }
            for p in chunk
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
            {
                if let Some(text) = p
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty())
                {
                    let text = text.to_string();
                    if p.get("thought").and_then(Value::as_bool).unwrap_or(false) {
                        on_delta(ProviderDelta::Reasoning { text });
                    } else {
                        on_delta(ProviderDelta::Text { text });
                    }
                }
                if let Some(fc) = p.get("functionCall") {
                    let index = calls;
                    calls += 1;
                    on_delta(ProviderDelta::ToolCall {
                        index,
                        id: Some(
                            fc.get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    format!("{GEMINI_CALL_PREFIX}{}-{index}", request.turn)
                                }),
                        ),
                        name: fc.get("name").and_then(Value::as_str).map(str::to_string),
                        arguments: Some(
                            fc.get("args")
                                .cloned()
                                .unwrap_or_else(|| json!({}))
                                .to_string(),
                        ),
                    });
                }
                parts.push(p);
            }
        }
        gemini_turn(
            merge_gemini_parts(parts),
            &Value::Object(last),
            request.turn,
        )
    }
}

http_provider!(GeminiProvider);
