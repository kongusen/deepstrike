use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ds_kernel::{Attachment, ExternalHandle, ToolErrorKind, ToolResultEnvelope, ToolSchema};
use ds_runtime::{
    AgentStore, BlobStore, EnqueueOutboxCmd, MissedPolicy, OutboxPolicy, OutboxPriority, TimerKind,
    UpsertTimerCmd,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustTier {
    HostTrusted,
    Sandboxed,
    McpExternal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SideEffect {
    ReadOnly,
    WriteReversible,
    WriteIrreversible,
}

/// An error a tool returns to tell the model what went wrong in a form it can act on: `code` is a
/// stable machine-readable reason, `hint` a short next step ("call list_files first"). It converts
/// into the tool's `Err(String)` as `{"message","code","hint"}`, the same JSON the TypeScript and
/// Python SDKs send:
///
/// ```
/// use ds_sdk::ToolError;
/// let err: String = ToolError::new("card declined").with_code("card_declined").with_hint("ask for another card").into();
/// assert_eq!(err, r#"{"message":"card declined","code":"card_declined","hint":"ask for another card"}"#);
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError {
    pub message: String,
    pub code: String,
    pub hint: Option<String>,
}

impl ToolError {
    /// An error with code `internal`.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: "internal".into(),
            hint: None,
        }
    }

    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = code.into();
        self
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }
}

impl std::fmt::Display for ToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let quote = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());
        write!(
            f,
            "{{\"message\":{},\"code\":{}",
            quote(&self.message),
            quote(&self.code)
        )?;
        if let Some(hint) = &self.hint {
            write!(f, ",\"hint\":{}", quote(hint))?;
        }
        f.write_str("}")
    }
}

impl std::error::Error for ToolError {}

impl From<ToolError> for String {
    fn from(err: ToolError) -> String {
        err.to_string()
    }
}

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub run_id: String,
    pub call_id: String,
    /// Send this key with irreversible requests and retain it with the receipt.
    pub idempotency_key: Option<String>,
    /// The run's taint when the call started.
    pub tainted: bool,
    /// The run's live taint flag; set it through [`ToolContext::mark_tainted`].
    pub taint: Option<Arc<std::sync::atomic::AtomicBool>>,
}

impl ToolContext {
    /// Report that this call's result carries untrusted content. The run is tainted from here on
    /// (taint is monotonic), as it is after any `mcp_external` tool.
    pub fn mark_tainted(&self) {
        if let Some(ref t) = self.taint {
            t.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

pub type ToolExecFn = Arc<
    dyn Fn(Value, ToolContext) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;

pub type BusinessKey = Arc<dyn Fn(&Value) -> String + Send + Sync>;

#[derive(Clone)]
pub struct ToolDef {
    pub schema: ToolSchema,
    pub trust_tier: TrustTier,
    pub side_effect: SideEffect,
    pub business_key: Option<BusinessKey>,
    pub timeout: Option<Duration>,
    /// Reads secrets or other sensitive data; the taint guard gates it in tainted runs.
    pub sensitive: bool,
    /// Exempt from the taint guard: the tool carries taint forward or only reaches the owner.
    pub taint_guard_exempt: bool,
    pub exec: ToolExecFn,
}

impl ToolDef {
    /// Bind an irreversible write to one operation across calls and runs in a tenant.
    ///
    /// # Panics
    ///
    /// Panics unless the tool is [`SideEffect::WriteIrreversible`]: other tools have no journal
    /// entry for the key to bind.
    pub fn with_business_key(
        mut self,
        key: impl Fn(&Value) -> String + Send + Sync + 'static,
    ) -> Self {
        assert!(
            self.side_effect == SideEffect::WriteIrreversible,
            "business_key_requires_write_irreversible: {}",
            self.schema.name
        );
        self.business_key = Some(Arc::new(key));
        self
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// Mark the tool as reading sensitive data (see [`ToolDef::sensitive`]).
    pub fn sensitive(mut self) -> Self {
        self.sensitive = true;
        self
    }

    /// Exempt the tool from the taint guard (see [`ToolDef::taint_guard_exempt`]).
    pub fn taint_guard_exempt(mut self) -> Self {
        self.taint_guard_exempt = true;
        self
    }
}

/// Build a host-trusted tool.
///
/// The side effect defaults to [`SideEffect::WriteIrreversible`], the strictest value: the taint
/// guard then holds the call for approval in a tainted run, and an interrupted call is never
/// retried blindly. Declare [`SideEffect::ReadOnly`] for tools that only read.
pub struct ToolBuilder {
    name: String,
    description: String,
    parameters: Value,
    trust_tier: TrustTier,
    side_effect: SideEffect,
}

impl ToolBuilder {
    pub fn new(name: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            parameters: json!({"type":"object","properties":{}}),
            trust_tier: TrustTier::HostTrusted,
            side_effect: SideEffect::WriteIrreversible,
        }
    }

    pub fn parameters(mut self, parameters: Value) -> Self {
        self.parameters = parameters;
        self
    }

    pub fn trust_tier(mut self, tier: TrustTier) -> Self {
        self.trust_tier = tier;
        self
    }

    pub fn side_effect(mut self, effect: SideEffect) -> Self {
        self.side_effect = effect;
        self
    }

    pub fn execute<F, Fut>(self, func: F) -> ToolDef
    where
        F: Fn(Value, ToolContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<String, String>> + Send + 'static,
    {
        fn_tool(
            self.name,
            self.description,
            self.parameters,
            self.trust_tier,
            self.side_effect,
            func,
        )
    }
}

pub fn fn_tool<F, Fut>(
    name: impl Into<String>,
    description: impl Into<String>,
    parameters: Value,
    trust_tier: TrustTier,
    side_effect: SideEffect,
    func: F,
) -> ToolDef
where
    F: Fn(Value, ToolContext) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<String, String>> + Send + 'static,
{
    ToolDef {
        schema: ToolSchema {
            name: name.into(),
            description: description.into(),
            parameters,
        },
        trust_tier,
        side_effect,
        business_key: None,
        timeout: None,
        sensitive: false,
        taint_guard_exempt: false,
        exec: Arc::new(move |args, ctx| Box::pin(func(args, ctx))),
    }
}

#[derive(Clone, Default)]
pub struct ToolRegistry {
    map: BTreeMap<String, ToolDef>,
}

impl ToolRegistry {
    pub fn new(tools: impl IntoIterator<Item = ToolDef>) -> Self {
        let mut reg = Self::default();
        for t in tools {
            reg.register(t);
        }
        reg
    }

    pub fn register(&mut self, tool: ToolDef) -> &mut Self {
        self.map.insert(tool.schema.name.clone(), tool);
        self
    }

    pub fn get(&self, name: &str) -> Option<&ToolDef> {
        self.map.get(name)
    }

    pub fn schemas(&self) -> Vec<ToolSchema> {
        self.map.values().map(|t| t.schema.clone()).collect()
    }
}

pub fn format_tool_output_with_blob(
    call_id: &str,
    content: String,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
    inline_limit_bytes: usize,
) -> ToolResultEnvelope {
    format_tool_output_with_attachments(
        call_id,
        content,
        Vec::new(),
        tenant_id,
        blob_store,
        inline_limit_bytes,
    )
}

/// [`format_tool_output_with_blob`] for a result that carries attachments (images, PDFs).
/// Offload the attachments' bytes first (the driver does) so the envelope stays small.
pub fn format_tool_output_with_attachments(
    call_id: &str,
    content: String,
    attachments: Vec<Attachment>,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
    inline_limit_bytes: usize,
) -> ToolResultEnvelope {
    let bytes = content.as_bytes();
    if let Some(bs) = blob_store
        && bytes.len() > inline_limit_bytes
    {
        if let Ok(put) = bs.put(tenant_id, bytes) {
            let preview_end = bytes.len().min(512);
            let preview = String::from_utf8_lossy(&bytes[..preview_end]).to_string();
            return ToolResultEnvelope::External {
                attachments,
                call_id: call_id.to_string(),
                handle: ExternalHandle {
                    blob_ref: put.blob_ref,
                    sha256: put.sha256,
                    byte_len: put.byte_len,
                    preview,
                },
                is_error: false,
            };
        }
    }
    ToolResultEnvelope::Inline {
        attachments,
        call_id: call_id.to_string(),
        content,
        is_error: false,
        error_kind: None,
    }
}

pub fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn create_always_on_tools(
    store: Arc<dyn AgentStore>,
    tenant_id: String,
    agent_id: String,
    run_id: String,
    outbox_policy: OutboxPolicy,
    now_fn: Arc<dyn Fn() -> u64 + Send + Sync>,
) -> Vec<ToolDef> {
    let s1 = store.clone();
    let t1 = tenant_id.clone();
    let a1 = agent_id.clone();
    let c1 = now_fn.clone();
    let schedule_followup = fn_tool(
        "schedule_followup",
        "Schedule a one-shot follow-up wake-up timer for yourself.",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "delay_seconds": { "type": "integer", "minimum": 60 },
                "reason": { "type": "string" }
            },
            "required": ["name", "delay_seconds", "reason"]
        }),
        TrustTier::HostTrusted,
        SideEffect::WriteReversible,
        move |args, _ctx| {
            let s = s1.clone();
            let tid = t1.clone();
            let aid = a1.clone();
            let now = c1();
            async move {
                let name = args
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let next_fire = ds_runtime::delivery::followup_time(now, &args["delay_seconds"])
                    .map_err(|e| e.to_string())?;
                let reason = args
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let rec = s
                    .upsert_timer(UpsertTimerCmd {
                        tenant_id: tid,
                        agent_id: aid,
                        kind: TimerKind::Followup,
                        name,
                        cron_expr: None,
                        timezone: "UTC".into(),
                        next_fire_at_ms: Some(next_fire),
                        missed_policy: MissedPolicy::Coalesce,
                        payload_json: json!({ "reason": reason }),
                        created_by: "model".into(),
                        now_ms: now,
                    })
                    .map_err(|e| e.to_string())?;
                serde_json::to_string(&rec).map_err(|e| e.to_string())
            }
        },
    );

    let s2 = store.clone();
    let t2 = tenant_id.clone();
    let a2 = agent_id.clone();
    let c2 = now_fn.clone();
    let cancel_followup = fn_tool(
        "cancel_followup",
        "Cancel an active follow-up timer by name.",
        json!({
            "type": "object",
            "properties": { "name": { "type": "string" } },
            "required": ["name"]
        }),
        TrustTier::HostTrusted,
        SideEffect::WriteReversible,
        move |args, _ctx| {
            let s = s2.clone();
            let tid = t2.clone();
            let aid = a2.clone();
            let now = c2();
            async move {
                let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let ok = s
                    .cancel_followup(&tid, &aid, name, now)
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "cancelled": ok }).to_string())
            }
        },
    );

    let s3 = store.clone();
    let t3 = tenant_id.clone();
    let a3 = agent_id.clone();
    let list_followups = fn_tool(
        "list_followups",
        "List active follow-up and scheduled timers.",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        move |_args, _ctx| {
            let s = s3.clone();
            let tid = t3.clone();
            let aid = a3.clone();
            async move {
                let timers = s.list_timers(&tid, &aid).map_err(|e| e.to_string())?;
                serde_json::to_string(&timers).map_err(|e| e.to_string())
            }
        },
    );

    let notify_user = fn_tool(
        "notify_user",
        "Queue an outbound notification via the Outbox (subject to Quiet Hours, dedupe, and rate caps).",
        json!({
            "type": "object",
            "properties": {
                "channel": { "type": "string" },
                "priority": { "type": "string", "enum": ["low", "normal", "high", "critical"] },
                "subject": { "type": "string" },
                "body": { "type": "string" },
                "dedupe_key": { "type": "string" }
            },
            "required": ["channel", "subject", "body"]
        }),
        TrustTier::HostTrusted,
        SideEffect::WriteIrreversible,
        move |args, _ctx| {
            let s = store.clone();
            let tid = tenant_id.clone();
            let aid = agent_id.clone();
            let rid = run_id.clone();
            let pol = outbox_policy.clone();
            let now = now_fn();
            async move {
                let priority = match args.get("priority").and_then(|v| v.as_str()) {
                    Some("low") => OutboxPriority::Low,
                    Some("high") => OutboxPriority::High,
                    Some("critical") => OutboxPriority::Critical,
                    _ => OutboxPriority::Normal,
                };
                let res = s
                    .enqueue_outbox(EnqueueOutboxCmd {
                        tenant_id: tid,
                        agent_id: aid,
                        run_id: Some(rid),
                        channel: args
                            .get("channel")
                            .and_then(|v| v.as_str())
                            .unwrap_or("default")
                            .to_string(),
                        priority,
                        dedupe_key: args
                            .get("dedupe_key")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned),
                        batch_key: None,
                        subject: args
                            .get("subject")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        body: args
                            .get("body")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        metadata_json: None,
                        policy: pol,
                        now_ms: now,
                    })
                    .map_err(|e| e.to_string())?;
                serde_json::to_string(&res).map_err(|e| e.to_string())
            }
        },
    )
    // Reaches only the owner, through Outbox policy; it is how a tainted run escalates.
    .taint_guard_exempt();

    vec![
        schedule_followup,
        cancel_followup,
        list_followups,
        notify_user,
    ]
}

pub fn soft_recoverable_error(call_id: &str, message: impl Into<String>) -> ToolResultEnvelope {
    ToolResultEnvelope::Inline {
        attachments: Vec::new(),
        call_id: call_id.to_string(),
        content: message.into(),
        is_error: true,
        error_kind: Some(ToolErrorKind::Recoverable),
    }
}
