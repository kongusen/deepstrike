//! Bind host-supplied business operations to exactly one journal entry per
//! tenant. Other run/call IDs remain bound to the same entry even after
//! partial failure, a host change, or removal of the key callback.
use crate::{
    BeginToolEffectCmd, BeginToolEffectOutcome, RuntimeError, ToolEffectRecord, ToolEffectStatus,
    subagent::digest,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub fn key(tenant_id: &str, business_key: &str) -> Result<String, RuntimeError> {
    if tenant_id.trim().is_empty() || business_key.trim().is_empty() || business_key.contains('\0')
    {
        return Err(RuntimeError::InvalidInput("invalid_business_key".into()));
    }
    // Include neither the tool nor the arguments: changing them must cause
    // a conflict, never a second dispatch under a fresh key.
    Ok(digest(json!([
        "tool-business-key-v1",
        tenant_id,
        business_key
    ])))
}

#[derive(Deserialize)]
pub struct Begin {
    #[serde(flatten)]
    pub cmd: BeginToolEffectCmd,
    pub business_key_hash: String,
}

/// Read by the store under both the calling ID and business key locks.
#[derive(Deserialize)]
pub struct Check {
    pub cmd: BeginToolEffectCmd,
    pub business_key_hash: String,
    pub bound_hash: Option<String>,
    pub has_call: bool,
    pub origin: Option<ToolEffectRecord>,
}

#[derive(Serialize)]
pub struct Plan {
    /// Insert a new origin (true), an alias (false), or keep the existing binding.
    pub insert_origin: Option<bool>,
    /// None requires the normal fenced insert of the first intent, atomically.
    pub replay: Option<BeginToolEffectOutcome>,
}

fn invalid() -> RuntimeError {
    RuntimeError::InvalidInput("business_key_conflict".into())
}

impl Check {
    pub fn plan(self) -> Result<Plan, RuntimeError> {
        let cmd = self.cmd;
        let hash = &self.business_key_hash;
        if cmd.side_effect != "write_irreversible" {
            return Err(RuntimeError::InvalidInput(
                "business_key_requires_write_irreversible".into(),
            ));
        }
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || self.bound_hash.as_ref().is_some_and(|v| v != hash)
            || (self.has_call && self.bound_hash.is_none())
        {
            return Err(invalid());
        }
        let Some(origin) = self.origin else {
            if self.bound_hash.is_some() || self.has_call {
                return Err(invalid());
            }
            return Ok(Plan {
                insert_origin: Some(true),
                replay: None,
            });
        };
        if origin.business_key_hash.as_ref() != Some(hash)
            || origin.tenant_id != cmd.tenant_id
            || (origin.run_id == cmd.run_id && origin.call_id == cmd.call_id) != self.has_call
            || origin.tool_name != cmd.tool_name
            || origin.args_sha256 != cmd.args_sha256
            || origin.side_effect != cmd.side_effect
        {
            return Err(invalid());
        }
        let replay = match (origin.status, origin.result_envelope_json) {
            (ToolEffectStatus::Intent, None) => BeginToolEffectOutcome::InFlightUnknown {
                tool_name: origin.tool_name,
                started_at_ms: origin.created_at_ms,
            },
            (ToolEffectStatus::Committed | ToolEffectStatus::Failed, Some(mut result)) => {
                if result["call_id"].as_str() != Some(&origin.call_id)
                    || !matches!(
                        result["kind"].as_str(),
                        Some("inline" | "external" | "async_pending")
                    )
                {
                    return Err(invalid());
                }
                // Only rebind the returned kernel result. The original
                // journal, claim and external evidence are immutable.
                result["call_id"] = cmd.call_id.into();
                result
                    .as_object_mut()
                    .ok_or_else(invalid)?
                    .remove("ds_reconciliation");
                BeginToolEffectOutcome::AlreadyCommitted {
                    result_envelope_json: result,
                }
            }
            _ => return Err(invalid()),
        };
        Ok(Plan {
            insert_origin: self.bound_hash.is_none().then_some(false),
            replay: Some(replay),
        })
    }
}
