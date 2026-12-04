//! Attachments (images, PDFs) that travel with a goal, a history message or a tool result.

use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ds_kernel::{Attachment, PreparedRequest, RunConfig, TurnMessage, WaitMode};
use ds_runtime::BlobStore;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::SdkError;

/// Key that marks a tool's return value as content plus attachments (see [`tool_result`]).
pub const TOOL_RESULT_BRAND: &str = "__ds_tool_result";

/// Key that marks a tool's return value as pending on child run(s) (`SuspensionKind::ChildRuns`).
pub const CHILD_RUNS_PENDING_BRAND: &str = "__ds_child_runs_pending";

/// Build a branded tool return indicating execution delegated to child run(s) until resolved.
pub fn child_runs_pending(child_run_ids: Vec<String>, wait_mode: WaitMode) -> String {
    json!({
        CHILD_RUNS_PENDING_BRAND: true,
        "child_run_ids": child_run_ids,
        "wait_mode": wait_mode,
    })
    .to_string()
}

/// Build a branded tool return indicating execution delegated to child run(s) with durable
/// suspension metadata (e.g. `peer_dispatch` for Role Teams).
pub fn child_runs_pending_with_metadata(
    child_run_ids: Vec<String>,
    wait_mode: WaitMode,
    metadata: Value,
) -> String {
    json!({
        CHILD_RUNS_PENDING_BRAND: true,
        "child_run_ids": child_run_ids,
        "wait_mode": wait_mode,
        "metadata": metadata,
    })
    .to_string()
}

/// Extract `(child_run_ids, wait_mode, metadata)` if `raw` was built via [`child_runs_pending`].
pub(crate) fn parse_child_runs_pending(
    raw: &str,
) -> Option<(Vec<String>, WaitMode, Option<Value>)> {
    if !raw.starts_with('{') || !raw.contains(CHILD_RUNS_PENDING_BRAND) {
        return None;
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    if value.get(CHILD_RUNS_PENDING_BRAND) != Some(&Value::Bool(true)) {
        return None;
    }
    let child_run_ids: Vec<String> = serde_json::from_value(
        value
            .get("child_run_ids")
            .cloned()
            .unwrap_or_else(|| json!([])),
    )
    .ok()?;
    let wait_mode: WaitMode = serde_json::from_value(
        value
            .get("wait_mode")
            .cloned()
            .unwrap_or_else(|| json!("all")),
    )
    .unwrap_or(WaitMode::All);
    let metadata = value.get("metadata").filter(|v| !v.is_null()).cloned();
    Some((child_run_ids, wait_mode, metadata))
}

/// Build an attachment from its bytes.
pub fn attachment(media_type: impl Into<String>, bytes: &[u8]) -> Attachment {
    let digest = Sha256::digest(bytes);
    Attachment {
        media_type: media_type.into(),
        data: Some(STANDARD.encode(bytes)),
        blob_ref: None,
        sha256: Some(digest.iter().map(|b| format!("{b:02x}")).collect()),
        byte_len: Some(bytes.len() as u64),
        name: None,
        token_estimate: None,
    }
}

/// A tool's return value that carries attachments (for example a screenshot) next to its content.
/// Return it from a tool's function as its `Ok` string.
pub fn tool_result(content: impl Into<String>, attachments: Vec<Attachment>) -> String {
    json!({ TOOL_RESULT_BRAND: true, "content": content.into(), "attachments": attachments })
        .to_string()
}

/// The content and attachments of a [`tool_result`] string, if `raw` is one.
pub(crate) fn parse_tool_result(raw: &str) -> Option<(String, Vec<Attachment>)> {
    if !raw.starts_with('{') || !raw.contains(TOOL_RESULT_BRAND) {
        return None;
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    if value.get(TOOL_RESULT_BRAND) != Some(&Value::Bool(true)) {
        return None;
    }
    let content = match value.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    let attachments = serde_json::from_value(
        value
            .get("attachments")
            .cloned()
            .unwrap_or_else(|| json!([])),
    )
    .ok()?;
    Some((content, attachments))
}

/// Move inline attachment bytes into the blob store, so snapshots and journals stay small.
pub(crate) fn offload_attachments(
    attachments: Vec<Attachment>,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
) -> Result<Vec<Attachment>, SdkError> {
    let Some(bs) = blob_store else {
        return Ok(attachments);
    };
    attachments
        .into_iter()
        .map(|mut a| {
            if a.blob_ref.is_some() {
                return Ok(a);
            }
            let Some(data) = a.data.take() else {
                return Ok(a);
            };
            let bytes = STANDARD
                .decode(data.as_bytes())
                .map_err(|e| SdkError::Other(format!("attachment data is not base64: {e}")))?;
            let put = bs.put(tenant_id, &bytes)?;
            a.blob_ref = Some(put.blob_ref);
            a.sha256 = Some(put.sha256);
            a.byte_len = Some(put.byte_len);
            Ok(a)
        })
        .collect()
}

fn offload_history(
    history: Vec<TurnMessage>,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
) -> Result<Vec<TurnMessage>, SdkError> {
    history
        .into_iter()
        .map(|m| {
            Ok(match m {
                TurnMessage::User {
                    content,
                    attachments,
                } => TurnMessage::User {
                    content,
                    attachments: offload_attachments(attachments, tenant_id, blob_store)?,
                },
                TurnMessage::Tool {
                    call_id,
                    tool_name,
                    content,
                    is_error,
                    attachments,
                } => TurnMessage::Tool {
                    call_id,
                    tool_name,
                    content,
                    is_error,
                    attachments: offload_attachments(attachments, tenant_id, blob_store)?,
                },
                other => other,
            })
        })
        .collect()
}

/// [`offload_attachments`] for a run config's goal attachments and history.
pub(crate) fn offload_config_attachments(
    config: &mut RunConfig,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
) -> Result<(), SdkError> {
    if blob_store.is_none() {
        return Ok(());
    }
    config.goal_attachments = offload_attachments(
        std::mem::take(&mut config.goal_attachments),
        tenant_id,
        blob_store,
    )?;
    config.history = offload_history(std::mem::take(&mut config.history), tenant_id, blob_store)?;
    Ok(())
}

/// [`offload_attachments`] for an inbox payload (`{ "goal", "attachments"?, "history"? }`).
pub(crate) fn offload_payload_attachments(
    mut payload: Value,
    tenant_id: &str,
    blob_store: Option<&dyn BlobStore>,
) -> Result<Value, SdkError> {
    if blob_store.is_none() || payload.get("goal").and_then(Value::as_str).is_none() {
        return Ok(payload);
    }
    if let Some(raw) = payload.get("attachments").cloned().filter(|v| v.is_array()) {
        let list: Vec<Attachment> = serde_json::from_value(raw)?;
        payload["attachments"] =
            serde_json::to_value(offload_attachments(list, tenant_id, blob_store)?)?;
    }
    if let Some(raw) = payload.get("history").cloned().filter(|v| v.is_array()) {
        let list: Vec<TurnMessage> = serde_json::from_value(raw)?;
        payload["history"] = serde_json::to_value(offload_history(list, tenant_id, blob_store)?)?;
    }
    Ok(payload)
}

fn read_blob(
    bs: &dyn BlobStore,
    blob_ref: &str,
    byte_len: Option<u64>,
) -> Result<Vec<u8>, SdkError> {
    let mut out = Vec::new();
    let limit = byte_len.filter(|n| *n > 0).unwrap_or(8 * 1024 * 1024);
    loop {
        let page = bs.read_range(blob_ref, out.len() as u64, limit)?;
        let empty = page.content.is_empty();
        out.extend_from_slice(&page.content);
        if !page.has_more || empty {
            return Ok(out);
        }
    }
}

/// Resolve every `blob_ref` attachment of a provider request into `data`.
pub(crate) fn hydrate_request_attachments(
    mut request: PreparedRequest,
    blob_store: Option<&dyn BlobStore>,
) -> Result<PreparedRequest, SdkError> {
    let needs = |list: &[Attachment]| {
        list.iter()
            .any(|a| a.data.is_none() && a.blob_ref.is_some())
    };
    let any = needs(&request.state_attachments)
        || request.turns.iter().any(|m| match m {
            TurnMessage::User { attachments, .. } | TurnMessage::Tool { attachments, .. } => {
                needs(attachments)
            }
            TurnMessage::Assistant { .. } => false,
        });
    if !any {
        return Ok(request);
    }
    let bs = blob_store.ok_or_else(|| {
        SdkError::Other(
            "the request has attachments stored by blob_ref, but the run has no blob_store to read them from".into(),
        )
    })?;
    let mut cache: HashMap<String, String> = HashMap::new();
    let mut hydrate = |list: &mut Vec<Attachment>| -> Result<(), SdkError> {
        for a in list.iter_mut() {
            if a.data.is_some() {
                continue;
            }
            let Some(blob_ref) = a.blob_ref.clone() else {
                continue;
            };
            if !cache.contains_key(&blob_ref) {
                let bytes = read_blob(bs, &blob_ref, a.byte_len)?;
                cache.insert(blob_ref.clone(), STANDARD.encode(bytes));
            }
            a.data = cache.get(&blob_ref).cloned();
        }
        Ok(())
    };
    hydrate(&mut request.state_attachments)?;
    for m in request.turns.iter_mut() {
        match m {
            TurnMessage::User { attachments, .. } | TurnMessage::Tool { attachments, .. } => {
                hydrate(attachments)?
            }
            TurnMessage::Assistant { .. } => {}
        }
    }
    Ok(request)
}
