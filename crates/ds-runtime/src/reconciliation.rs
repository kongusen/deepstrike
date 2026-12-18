//! External reconciliation is an observation, never permission to dispatch.
//! The host reads an external receipt. This module determines the exact
//! journal write, then checks it again against the row locked by the Store.
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::subagent::digest;
use crate::{
    BeginToolEffectCmd, FinishToolEffectCmd, RuntimeError, ToolEffectRecord, ToolEffectStatus,
};

/// Preserve the original Rust command while allowing old root journals to
/// recognize the host's previous argument encoding in the same transaction.
#[derive(Deserialize)]
pub struct EffectBegin {
    #[serde(flatten)]
    pub cmd: BeginToolEffectCmd,
    pub legacy_args_sha256: Option<String>,
}

/// Only a pre-migration root row can match an alternate digest, and only
/// for a read-only result. In particular, a failed row with no envelope would
/// authorize another tool dispatch and may never match this way.
#[derive(Deserialize)]
pub struct LegacyMatch {
    pub args_version: i64,
    pub stored_digest: String,
    pub legacy_args_sha256: Option<String>,
    pub owner_id: Option<String>,
    pub status: ToolEffectStatus,
    pub has_result: bool,
}

impl LegacyMatch {
    pub fn allowed(self) -> bool {
        self.args_version == 0
            && self.owner_id.is_none()
            && (self.status == ToolEffectStatus::Intent || self.has_result)
            && self.stored_digest.len() == 64
            && self.stored_digest.bytes().all(|b| b.is_ascii_hexdigit())
            && self.legacy_args_sha256.as_ref() == Some(&self.stored_digest)
    }
}

/// Stable across lease changes, retries and SDKs. The journal already makes
/// (tenant, run, call) unique and permanently binds its tool and arguments.
pub fn effect_key(tenant_id: &str, run_id: &str, call_id: &str) -> String {
    digest(json!(["tool-effect-v1", tenant_id, run_id, call_id]))
}

/// An explicit transport ambiguity must never become a failed receipt. Rust
/// tools return formatted errors, while other hosts can pass the code directly.
pub fn uncertain_error(
    call_id: &str,
    tool_name: &str,
    error: &str,
    code: Option<&str>,
) -> Option<ds_kernel::ToolResultEnvelope> {
    const UNKNOWN: &str = "effect_outcome_unknown";
    let unknown = match code {
        Some(code) => code == UNKNOWN,
        None => {
            serde_json::from_str::<serde_json::Value>(error).is_ok_and(|e| e["code"] == UNKNOWN)
        }
    };
    unknown.then(|| ds_kernel::ToolResultEnvelope::Inline {
        call_id: call_id.into(),
        content: format!("[EFFECT_OUTCOME_UNKNOWN] Tool '{tool_name}' could not confirm the external outcome. Verify the receipt before retrying."),
        is_error: true,
        error_kind: Some(ds_kernel::ToolErrorKind::Recoverable),
        attachments: vec![],
    })
}

#[derive(Clone, Debug, Serialize)]
pub struct EffectLookup {
    #[serde(flatten)]
    pub intent: ToolEffectRecord,
    pub idempotency_key: String,
}

fn external_key(intent: &ToolEffectRecord) -> String {
    intent
        .business_key_hash
        .clone()
        .unwrap_or_else(|| effect_key(&intent.tenant_id, &intent.run_id, &intent.call_id))
}

pub fn lookup(intent: &ToolEffectRecord) -> Result<EffectLookup, RuntimeError> {
    check_intent(intent)?;
    Ok(EffectLookup {
        intent: intent.clone(),
        idempotency_key: external_key(intent),
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
pub enum ExternalReceipt {
    /// There is no conclusive evidence yet. Never turn absence into failure.
    Pending,
    Committed {
        idempotency_key: String,
        receipt_id: String,
        content: String,
    },
    Failed {
        idempotency_key: String,
        receipt_id: String,
        content: String,
    },
}

fn invalid(message: &str) -> RuntimeError {
    RuntimeError::InvalidInput(message.into())
}

fn command(
    row: &ToolEffectRecord,
    status: ToolEffectStatus,
    receipt_id: &str,
    content: &str,
    now_ms: u64,
) -> Result<FinishToolEffectCmd, RuntimeError> {
    if receipt_id.trim().is_empty() || receipt_id.contains('\0') {
        return Err(invalid("missing external receipt id"));
    }
    let failed = status == ToolEffectStatus::Failed;
    // The receipt reference is retained for audit in the existing journal.
    // Only the inline result fields survive deserialization by the kernel.
    let mut env = json!({
        "kind": "inline", "call_id": row.call_id, "content": content, "is_error": failed,
        "ds_reconciliation": {
            "idempotency_key": external_key(row),
            "receipt_id": receipt_id,
            "intent_digest": digest(json!([
                "intent-v1", row.tenant_id, row.run_id, row.call_id, row.tool_name,
                row.args_sha256, row.side_effect, row.created_at_ms
            ]))
        }
    });
    if failed {
        env["error_kind"] = "recoverable".into();
    }
    Ok(FinishToolEffectCmd {
        owner_id: None,
        tenant_id: row.tenant_id.clone(),
        run_id: row.run_id.clone(),
        call_id: row.call_id.clone(),
        status,
        result_envelope_json: Some(env),
        lease: None,
        now_ms,
    })
}

fn check_intent(intent: &ToolEffectRecord) -> Result<(), RuntimeError> {
    if intent.status != ToolEffectStatus::Intent
        || intent.side_effect != "write_irreversible"
        || intent.result_envelope_json.is_some()
    {
        return Err(invalid("expected an unresolved irreversible tool intent"));
    }
    Ok(())
}

pub fn plan(
    intent: &ToolEffectRecord,
    receipt: ExternalReceipt,
    now_ms: u64,
) -> Result<Option<FinishToolEffectCmd>, RuntimeError> {
    check_intent(intent)?;
    let (status, key, id, content) = match receipt {
        ExternalReceipt::Pending => return Ok(None),
        ExternalReceipt::Committed {
            idempotency_key,
            receipt_id,
            content,
        } => (
            ToolEffectStatus::Committed,
            idempotency_key,
            receipt_id,
            content,
        ),
        ExternalReceipt::Failed {
            idempotency_key,
            receipt_id,
            content,
        } => (
            ToolEffectStatus::Failed,
            idempotency_key,
            receipt_id,
            content,
        ),
    };
    if key != external_key(intent) {
        return Err(invalid("external receipt key mismatch"));
    }
    command(intent, status, &id, &content, now_ms).map(Some)
}

/// The Store calls this under the journal lock for a marked envelope.
/// False acknowledges an identical receipt without changing the write time.
pub fn can_commit(
    stored: &ToolEffectRecord,
    cmd: &FinishToolEffectCmd,
) -> Result<bool, RuntimeError> {
    let env = cmd
        .result_envelope_json
        .as_ref()
        .ok_or_else(|| invalid("missing reconciliation envelope"))?;
    let id = env["ds_reconciliation"]["receipt_id"]
        .as_str()
        .ok_or_else(|| invalid("missing external receipt id"))?;
    let content = env["content"]
        .as_str()
        .ok_or_else(|| invalid("missing external receipt content"))?;
    if stored.side_effect != "write_irreversible"
        || cmd.status == ToolEffectStatus::Intent
        || command(stored, cmd.status, id, content, cmd.now_ms)? != *cmd
    {
        return Err(invalid("reconciliation intent mismatch"));
    }
    if stored.status == ToolEffectStatus::Intent && stored.result_envelope_json.is_none() {
        return Ok(true);
    }
    if stored.status == cmd.status && stored.result_envelope_json == cmd.result_envelope_json {
        return Ok(false);
    }
    Err(RuntimeError::RevisionConflict(
        "conflicting external receipt".into(),
    ))
}
