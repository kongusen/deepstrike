//! Provider failures in one shape, and the retry the HTTP providers do before any output streamed.

use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ds_kernel::ProviderTurnResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::SdkError;
use crate::provider::{DeltaSink, ProviderDelta};

/// What went wrong in a failed model call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ProviderErrorKind {
    /// No response, or the response stopped mid-way.
    Transport,
    Auth,
    RateLimit,
    /// The request is larger than the model's context window.
    ContextOverflow,
    InvalidRequest,
    Modality,
    /// The model is overloaded, down or unknown.
    ModelUnavailable,
    /// The reply did not have the expected shape.
    Protocol,
    Unknown,
}

/// A failed model call. `kind` says what went wrong; `retryable` says whether the same request
/// may succeed later. The built-in HTTP providers return it as [`SdkError::ProviderCall`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProviderError {
    pub provider: String,
    pub kind: ProviderErrorKind,
    pub retryable: bool,
    pub message: String,
    pub http_status: Option<u16>,
    /// The vendor's error code or type, such as `rate_limit_exceeded` or `overloaded_error`.
    pub provider_code: Option<String>,
    /// How long the vendor asked to wait before trying again (`Retry-After`).
    pub retry_after: Option<Duration>,
}

impl ProviderError {
    pub fn new(
        provider: impl Into<String>,
        kind: ProviderErrorKind,
        retryable: bool,
        message: impl Into<String>,
    ) -> Self {
        Self {
            provider: provider.into(),
            kind,
            retryable,
            message: message.into(),
            http_status: None,
            provider_code: None,
            retry_after: None,
        }
    }

    /// An error whose kind and retryability follow from its HTTP status and vendor code, by the
    /// rules the built-in providers use: 429, 5xx (but 501) and network failures may be retried.
    pub fn classify(
        provider: impl Into<String>,
        http_status: Option<u16>,
        provider_code: Option<&str>,
        message: impl Into<String>,
    ) -> Self {
        let message = message.into();
        let (kind, retryable) = classify(http_status, provider_code, &message);
        Self {
            http_status,
            provider_code: provider_code.map(str::to_string),
            ..Self::new(provider, kind, retryable, message)
        }
    }

    pub fn with_http_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    pub fn with_provider_code(mut self, code: impl Into<String>) -> Self {
        self.provider_code = Some(code.into());
        self
    }

    pub fn with_retry_after(mut self, wait: Duration) -> Self {
        self.retry_after = Some(wait);
        self
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ProviderError {}

impl From<ProviderError> for SdkError {
    fn from(err: ProviderError) -> Self {
        SdkError::ProviderCall(err)
    }
}

/// Retry of a failed model call: only retryable errors, and only before any output streamed.
///
/// Each retry waits `base_delay * 2^n` with jitter, or the vendor's `Retry-After`. When
/// `Retry-After` asks for longer than `max_delay`, the error is returned at once, so the caller
/// can reschedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderRetry {
    /// Retries after the first attempt.
    pub max_retries: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
}

impl Default for ProviderRetry {
    fn default() -> Self {
        Self {
            max_retries: 2,
            base_delay: Duration::from_millis(500),
            max_delay: Duration::from_secs(30),
        }
    }
}

fn code_kind(code: &str) -> Option<ProviderErrorKind> {
    use ProviderErrorKind::*;
    Some(match code {
        // Anthropic error types
        "overloaded_error" | "api_error" => ModelUnavailable,
        "rate_limit_error" => RateLimit,
        "authentication_error" | "permission_error" => Auth,
        "not_found_error" => ModelUnavailable,
        "invalid_request_error" => InvalidRequest,
        "request_too_large" => ContextOverflow,
        // OpenAI codes
        "server_error" => ModelUnavailable,
        "rate_limit_exceeded" | "insufficient_quota" => RateLimit,
        "invalid_api_key" => Auth,
        "model_not_found" => ModelUnavailable,
        "context_length_exceeded" | "string_above_max_length" | "prompt_too_long" => {
            ContextOverflow
        }
        // Google RPC statuses
        "unavailable" | "internal" => ModelUnavailable,
        "resource_exhausted" => RateLimit,
        "unauthenticated" | "permission_denied" => Auth,
        "not_found" => ModelUnavailable,
        "invalid_argument" | "failed_precondition" => InvalidRequest,
        "deadline_exceeded" => Transport,
        _ => return None,
    })
}

const NOT_RETRYABLE_CODES: &[&str] = &[
    "insufficient_quota",
    "model_not_found",
    "not_found_error",
    "not_found",
];

const CONTEXT_OVERFLOW_TEXT: &[&str] = &[
    "prompt is too long",
    "maximum context length",
    "context length exceeded",
    "context window",
    "too many input tokens",
];

fn classify(status: Option<u16>, code: Option<&str>, message: &str) -> (ProviderErrorKind, bool) {
    use ProviderErrorKind::*;
    let code = code.map(str::to_ascii_lowercase);
    let mut kind = code.as_deref().and_then(code_kind);
    let lowered = message.to_ascii_lowercase();
    if status == Some(413) || CONTEXT_OVERFLOW_TEXT.iter().any(|t| lowered.contains(t)) {
        kind = Some(ContextOverflow);
    } else {
        match status {
            Some(401 | 403) => kind = Some(Auth),
            Some(429) => kind = Some(RateLimit),
            Some(408) => kind = Some(Transport),
            Some(s) if s >= 500 => kind = kind.or(Some(ModelUnavailable)),
            Some(404) => kind = kind.or(Some(ModelUnavailable)),
            Some(400 | 422) => kind = kind.or(Some(InvalidRequest)),
            Some(409) => kind = kind.or(Some(Transport)),
            _ => {}
        }
    }
    let kind = kind.unwrap_or(Unknown);
    let mut retryable = matches!(kind, Transport | RateLimit | ModelUnavailable);
    if matches!(status, Some(404 | 501))
        || code
            .as_deref()
            .is_some_and(|c| NOT_RETRYABLE_CODES.contains(&c))
    {
        retryable = false;
    }
    (kind, retryable)
}

/// The code and message in a vendor's error body: `{error: {code|status|type, message}}` or the
/// bare object.
fn error_body(body: &Value) -> (Option<String>, Option<String>, Option<u16>) {
    let inner = body.get("error").filter(|e| e.is_object()).unwrap_or(body);
    let text = |key: &str| {
        inner
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let code = text("code")
        .or_else(|| text("status"))
        .or_else(|| text("type"))
        .filter(|c| c != "error");
    let status = inner
        .get("code")
        .and_then(Value::as_u64)
        .filter(|s| (100..=599).contains(s))
        .map(|s| s as u16);
    (code, text("message"), status)
}

fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if let Some(ms) = header("retry-after-ms").and_then(|v| v.trim().parse::<f64>().ok()) {
        if ms > 0.0 {
            return Some(Duration::from_secs_f64(ms / 1000.0));
        }
    }
    let raw = header("retry-after")?.trim();
    if let Ok(secs) = raw.parse::<f64>() {
        return Some(Duration::from_secs_f64(secs.max(0.0)));
    }
    let at = httpdate_to_unix(raw)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    Some(Duration::from_secs(at.saturating_sub(now)))
}

/// `Sun, 06 Nov 1994 08:49:37 GMT` as Unix seconds.
fn httpdate_to_unix(raw: &str) -> Option<u64> {
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() != 6 || parts[5] != "GMT" {
        return None;
    }
    let day: u64 = parts[1].parse().ok()?;
    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|m| *m == parts[2])? as u64
        + 1;
    let year: i64 = parts[3].parse().ok()?;
    let hms: Vec<u64> = parts[4].split(':').filter_map(|p| p.parse().ok()).collect();
    if hms.len() != 3 {
        return None;
    }
    // Days from civil (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    let secs = days * 86_400 + (hms[0] * 3600 + hms[1] * 60 + hms[2]) as i64;
    u64::try_from(secs).ok()
}

/// The error for a response whose status is not 2xx.
pub(crate) async fn http_error(
    provider: &str,
    label: &str,
    resp: reqwest::Response,
) -> ProviderError {
    let status = resp.status().as_u16();
    let wait = retry_after(resp.headers());
    let text = resp.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let (code, message, _) = error_body(&body);
    let (kind, retryable) = classify(
        Some(status),
        code.as_deref(),
        message.as_deref().unwrap_or(&text),
    );
    ProviderError {
        provider: provider.to_string(),
        kind,
        retryable,
        message: format!("{label} HTTP {status}: {text}"),
        http_status: Some(status),
        provider_code: code,
        retry_after: wait,
    }
}

/// The error for an error event inside a stream that had started with status 200.
pub(crate) fn stream_error(provider: &str, label: &str, err: &Value) -> ProviderError {
    let (code, message, status) = error_body(err);
    let shown = message.clone().unwrap_or_else(|| err.to_string());
    let (kind, retryable) = classify(status, code.as_deref(), &shown);
    ProviderError {
        provider: provider.to_string(),
        kind,
        retryable,
        message: format!("{label} stream error: {shown}"),
        http_status: status,
        provider_code: code,
        retry_after: None,
    }
}

/// The error for a request that got no response, or whose response stopped mid-way.
pub(crate) fn transport_error(provider: &str, label: &str, err: &reqwest::Error) -> ProviderError {
    let mut reason = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(s) = source {
        reason.push_str(": ");
        reason.push_str(&s.to_string());
        source = s.source();
    }
    ProviderError::new(
        provider,
        ProviderErrorKind::Transport,
        true,
        format!("{label} request failed: {reason}"),
    )
}

/// The error for a reply that is not the JSON the API promises.
pub(crate) fn protocol_error(provider: &str, label: &str, err: impl fmt::Display) -> ProviderError {
    ProviderError::new(
        provider,
        ProviderErrorKind::Protocol,
        false,
        format!("{label} returned invalid JSON: {err}"),
    )
}

fn jitter() -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    f64::from(nanos % 1000) / 1000.0
}

/// Runs `attempt`, and retries it while it fails with a retryable [`ProviderError`] and nothing
/// has streamed yet (no `on_delta` call). `retry: None` makes one attempt.
pub(crate) async fn with_retry<F, Fut>(
    retry: Option<&ProviderRetry>,
    on_delta: Option<DeltaSink>,
    mut attempt: F,
) -> Result<ProviderTurnResult, SdkError>
where
    F: FnMut(Option<DeltaSink>) -> Fut,
    Fut: Future<Output = Result<ProviderTurnResult, SdkError>>,
{
    let mut n = 0u32;
    loop {
        let streamed = Arc::new(AtomicBool::new(false));
        let sink = on_delta.clone().map(|inner| {
            let streamed = streamed.clone();
            Arc::new(move |d: ProviderDelta| {
                streamed.store(true, Ordering::SeqCst);
                inner(d)
            }) as DeltaSink
        });
        match attempt(sink).await {
            Err(SdkError::ProviderCall(err)) => {
                let Some(cfg) = retry else {
                    return Err(err.into());
                };
                if n >= cfg.max_retries || streamed.load(Ordering::SeqCst) || !err.retryable {
                    return Err(err.into());
                }
                let backoff = cfg
                    .base_delay
                    .saturating_mul(2u32.saturating_pow(n))
                    .min(cfg.max_delay)
                    .mul_f64(0.5 + jitter() / 2.0);
                let wait = err.retry_after.unwrap_or(backoff);
                if wait > cfg.max_delay {
                    return Err(err.into());
                }
                tokio::time::sleep(wait).await;
                n += 1;
            }
            other => return other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_like_the_other_sdks() {
        let c = |status: Option<u16>, code: Option<&str>, msg: &str| {
            let e = ProviderError::classify("p", status, code, msg);
            (e.kind, e.retryable)
        };
        use ProviderErrorKind::*;
        assert_eq!(c(Some(429), None, ""), (RateLimit, true));
        assert_eq!(
            c(Some(429), Some("insufficient_quota"), ""),
            (RateLimit, false)
        );
        assert_eq!(c(Some(503), None, ""), (ModelUnavailable, true));
        assert_eq!(
            c(Some(529), Some("overloaded_error"), ""),
            (ModelUnavailable, true)
        );
        assert_eq!(c(Some(404), None, ""), (ModelUnavailable, false));
        assert_eq!(c(Some(401), None, ""), (Auth, false));
        assert_eq!(c(Some(413), None, ""), (ContextOverflow, false));
        assert_eq!(
            c(
                Some(400),
                Some("invalid_request_error"),
                "prompt is too long: 210000 tokens"
            ),
            (ContextOverflow, false)
        );
        assert_eq!(
            c(Some(400), Some("INVALID_ARGUMENT"), "bad"),
            (InvalidRequest, false)
        );
        assert_eq!(
            c(None, Some("overloaded_error"), "Overloaded"),
            (ModelUnavailable, true)
        );
        assert_eq!(c(None, None, "odd"), (Unknown, false));
    }

    #[test]
    fn reads_http_dates() {
        assert_eq!(
            httpdate_to_unix("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(httpdate_to_unix("not a date"), None);
    }
}
