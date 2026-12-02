use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use async_trait::async_trait;
use ds_kernel::{PreparedRequest, ProviderTurnResult, TokenUsage, ToolCall, TurnMessage};
use serde_json::{Value, json};

use crate::error::SdkError;

#[async_trait]
pub trait LlmProvider: Send + Sync {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError>;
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
}

impl ReplayProvider {
    pub fn new(turns: impl IntoIterator<Item = ReplayTurn>) -> Self {
        Self {
            queue: Mutex::new(turns.into_iter().collect()),
            recorded: Mutex::new(Vec::new()),
        }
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
            .ok_or_else(|| SdkError::Provider(format!("ReplayProvider exhausted at turn {}", request.turn)))?;
        let raw = match next {
            ReplayTurn::Static(t) => t,
            ReplayTurn::Dynamic(mut f) => f(request).await?,
        };
        Ok(normalize_provider_turn(raw))
    }
}

pub struct OpenAiProvider {
    client: reqwest::Client,
    api_key: String,
    model: String,
    base_url: String,
}

impl OpenAiProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            client: reqwest::Client::new(),
            api_key: api_key.into(),
            model: model.into(),
            base_url: "https://api.openai.com/v1".to_string(),
        }
    }

    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = base_url.into().trim_end_matches('/').to_string();
        self
    }
}

#[async_trait]
impl LlmProvider for OpenAiProvider {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        let mut messages = Vec::new();
        let sys = [request.system_stable.as_str(), request.system_knowledge.as_str()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        if !sys.is_empty() {
            messages.push(json!({ "role": "system", "content": sys }));
        }
        for m in &request.turns {
            match m {
                TurnMessage::User { content } => messages.push(json!({ "role": "user", "content": content })),
                TurnMessage::Assistant {
                    content,
                    tool_calls,
                    ..
                } => {
                    let mut obj = json!({ "role": "assistant", "content": if content.is_empty() { Value::Null } else { json!(content) } });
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
                    messages.push(obj);
                }
                TurnMessage::Tool {
                    call_id, content, ..
                } => {
                    messages.push(json!({ "role": "tool", "tool_call_id": call_id, "content": content }));
                }
            }
        }
        messages.push(json!({ "role": "user", "content": request.state_turn }));

        let mut body = json!({ "model": self.model, "messages": messages });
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
            .client
            .post(format!("{}/chat/completions", self.base_url))
            .bearer_auth(&self.api_key)
            .json(&body)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(SdkError::Provider(format!(
                "OpenAI HTTP {}: {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            )));
        }
        let data: Value = resp.json().await?;
        let msg = data
            .pointer("/choices/0/message")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let tcs: Vec<Value> = msg
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|tc| {
                        json!({
                            "id": tc.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                            "name": tc.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or(""),
                            "arguments": tc.pointer("/function/arguments").cloned().unwrap_or_else(|| json!({}))
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let usage = data.get("usage").map(|u| {
            json!({
                "input_tokens": u.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                "output_tokens": u.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                "cache_read_tokens": u.pointer("/prompt_tokens_details/cached_tokens").and_then(|v| v.as_u64()).unwrap_or(0)
            })
        });
        Ok(normalize_provider_turn_json(json!({
            "content": msg.get("content").and_then(|v| v.as_str()).unwrap_or(""),
            "tool_calls": tcs,
            "usage": usage
        })))
    }
}

pub struct AnthropicProvider {
    client: reqwest::Client,
    api_key: String,
    model: String,
    max_tokens: u32,
    base_url: String,
}

impl AnthropicProvider {
    pub fn new(api_key: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            client: reqwest::Client::new(),
            api_key: api_key.into(),
            model: model.into(),
            max_tokens: 4096,
            base_url: "https://api.anthropic.com".to_string(),
        }
    }
}

#[async_trait]
impl LlmProvider for AnthropicProvider {
    async fn complete(&self, request: PreparedRequest) -> Result<ProviderTurnResult, SdkError> {
        let mut system = Vec::new();
        if !request.system_stable.is_empty() {
            system.push(json!({ "type": "text", "text": request.system_stable, "cache_control": { "type": "ephemeral" } }));
        }
        if !request.system_knowledge.is_empty() {
            system.push(json!({ "type": "text", "text": request.system_knowledge, "cache_control": { "type": "ephemeral" } }));
        }
        let mut messages = Vec::new();
        let mut pending_tools = Vec::new();
        let flush = |msgs: &mut Vec<Value>, pt: &mut Vec<Value>| {
            if !pt.is_empty() {
                msgs.push(json!({ "role": "user", "content": std::mem::take(pt) }));
            }
        };
        for m in &request.turns {
            match m {
                TurnMessage::User { content } => {
                    flush(&mut messages, &mut pending_tools);
                    messages.push(json!({ "role": "user", "content": content }));
                }
                TurnMessage::Assistant {
                    content,
                    tool_calls,
                    replay_envelope,
                } => {
                    flush(&mut messages, &mut pending_tools);
                    if let Some(env) = replay_envelope {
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
                    ..
                } => {
                    pending_tools.push(json!({
                        "type": "tool_result",
                        "tool_use_id": call_id,
                        "content": content,
                        "is_error": is_error
                    }));
                }
            }
        }
        flush(&mut messages, &mut pending_tools);
        messages.push(json!({ "role": "user", "content": request.state_turn }));

        let mut body = json!({
            "model": self.model,
            "max_tokens": self.max_tokens,
            "system": system,
            "messages": messages
        });
        if request.allow_tools && !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| json!({ "name": t.name, "description": t.description, "input_schema": t.parameters }))
                .collect();
            body["tools"] = json!(tools);
        }

        let resp = self
            .client
            .post(format!("{}/v1/messages", self.base_url))
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(SdkError::Provider(format!(
                "Anthropic HTTP {}: {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            )));
        }
        let data: Value = resp.json().await?;
        let mut texts = Vec::new();
        let mut tcs = Vec::new();
        if let Some(blocks) = data.get("content").and_then(|v| v.as_array()) {
            for b in blocks {
                match b.get("type").and_then(|v| v.as_str()) {
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(|v| v.as_str()) {
                            texts.push(t.to_string());
                        }
                    }
                    Some("tool_use") => {
                        tcs.push(json!({
                            "id": b.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                            "name": b.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                            "arguments": b.get("input").cloned().unwrap_or_else(|| json!({}))
                        }));
                    }
                    _ => {}
                }
            }
        }
        let usage = data.get("usage").map(|u| {
            json!({
                "input_tokens": u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                "output_tokens": u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                "cache_read_tokens": u.get("cache_read_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                "cache_write_tokens": u.get("cache_creation_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0)
            })
        });
        Ok(normalize_provider_turn_json(json!({
            "content": texts.join("\n"),
            "tool_calls": tcs,
            "usage": usage,
            "replay_envelope": data.get("content")
        })))
    }
}
