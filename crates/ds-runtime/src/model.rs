//! Portable model decisions. One compact receipt may travel with a live
//! checkpoint. Full request capture belongs to an explicit host recorder.
//! Replaying a decision does no I/O and never grants permission to run a tool.
use crate::{RuntimeError, subagent::digest};
use ds_kernel::{GovernancePolicy, PreparedRequest, ProviderTurnResult, RunConfig, ToolSchema};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;

mod attempt;
pub use attempt::{
    ATTEMPT, Attempt, AttemptState, Dispatch, Recovery, RecoveryMode, check_attempt,
};

pub const RECEIPT: &str = "model_decision";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Scope {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub effect_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Receipt {
    pub version: u8,
    pub scope: Scope,
    pub turn: u32,
    pub model_id: String,
    pub recorded_at_ms: u64,
    pub previous_digest: Option<String>,
    pub request_digest: String,
    /// Present on v2 receipts. Retain the key, send count and original
    /// estimate so the billed response can be audited after checkpoint GC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<Attempt>,
    pub response: ProviderTurnResult,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Decision {
    /// The kernel request before resolving content-addressed attachment refs.
    pub request: PreparedRequest,
    pub receipt: Receipt,
}

fn invalid() -> RuntimeError {
    RuntimeError::InvalidInput("model_decision_mismatch".into())
}

impl Scope {
    fn valid(&self) -> bool {
        [
            &self.tenant_id,
            &self.agent_id,
            &self.run_id,
            &self.effect_id,
        ]
        .iter()
        .all(|id| !id.trim().is_empty())
    }
}

/// The request is reconstructed from a frozen snapshot. Before using a proposal
/// to run a tool, also check the current worker's policy and the referenced
/// declarations. No registry is needed just to recover a final answer.
pub(crate) fn check_worker_contract(
    saved: &RunConfig,
    governance: &GovernancePolicy,
    tools: &[ToolSchema],
) -> Result<(), RuntimeError> {
    check_attempt(saved.host_metadata.as_ref())?;
    if saved
        .host_metadata
        .as_ref()
        .is_some_and(|m| m.get(ATTEMPT).is_some())
    {
        // A pending response can still propose any of the declared tools.
        let schemas = |tools: &[ToolSchema]| {
            let mut ordered = tools.iter().collect::<Vec<_>>();
            ordered.sort_by_key(|t| &t.name);
            digest(json!(ordered))
        };
        if &saved.governance != governance || schemas(&saved.tools) != schemas(tools) {
            return Err(RuntimeError::InvalidInput("model_contract_changed".into()));
        }
    }
    let Some(value) = saved.host_metadata.as_ref().and_then(|m| m.get(RECEIPT)) else {
        return Ok(());
    };
    let receipt: Receipt = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
    let calls = &receipt.response.tool_calls;
    if !calls.is_empty()
        && (&saved.governance != governance
            || calls.iter().any(|call| {
                let original = saved.tools.iter().find(|t| t.name == call.name);
                let current = tools.iter().find(|t| t.name == call.name);
                original != current && digest(json!(original)) != digest(json!(current))
            }))
    {
        return Err(RuntimeError::InvalidInput("model_contract_changed".into()));
    }
    Ok(())
}

impl Receipt {
    fn checksum(&self) -> String {
        let original = digest(json!([
            "model-decision-v1",
            self.scope,
            self.turn,
            self.model_id,
            self.recorded_at_ms,
            self.previous_digest,
            self.request_digest,
            self.response
        ]));
        match &self.attempt {
            None => original,
            Some(attempt) => digest(json!(["model-decision-v2", original, attempt])),
        }
    }

    pub fn record(
        scope: Scope,
        request: &PreparedRequest,
        response: ProviderTurnResult,
        model_id: String,
        recorded_at_ms: u64,
        previous_digest: Option<String>,
    ) -> Result<Self, RuntimeError> {
        Self::record_attempt(
            scope,
            request,
            response,
            model_id,
            recorded_at_ms,
            previous_digest,
            None,
        )
    }

    /// Seal the adjusted usage together with the recorded response. A replay
    /// returns that exact response, without charging retries a second time.
    pub fn record_attempt(
        scope: Scope,
        request: &PreparedRequest,
        mut response: ProviderTurnResult,
        model_id: String,
        recorded_at_ms: u64,
        previous_digest: Option<String>,
        attempt: Option<&Attempt>,
    ) -> Result<Self, RuntimeError> {
        if request.turn == 0 || !scope.valid() {
            return Err(invalid());
        }
        if let Some(attempt) = attempt {
            attempt.account(
                &scope,
                request,
                &model_id,
                previous_digest.as_deref(),
                &mut response,
            )?;
        }
        let mut receipt = Self {
            version: if attempt.is_some() { 2 } else { 1 },
            attempt: attempt.cloned(),
            scope,
            turn: request.turn,
            model_id,
            recorded_at_ms,
            previous_digest,
            request_digest: digest(json!(request)),
            response,
            digest: String::new(),
        };
        receipt.digest = receipt.checksum();
        Ok(receipt)
    }

    /// Compare the freshly rendered request, including tools, notices,
    /// attachment references, context and the kernel's replay envelopes.
    pub fn replay(
        &self,
        scope: &Scope,
        request: &PreparedRequest,
        previous_digest: Option<&str>,
    ) -> Result<ProviderTurnResult, RuntimeError> {
        if self.version != (if self.attempt.is_some() { 2 } else { 1 })
            || request.turn == 0
            || !scope.valid()
            || self.previous_digest.as_deref() != previous_digest
            || &self.scope != scope
            || request.turn != self.turn
            || self.request_digest != digest(json!(request))
            || self.digest != self.checksum()
        {
            return Err(invalid());
        }
        if let Some(attempt) = &self.attempt {
            Attempt::prepare(
                scope.clone(),
                request,
                self.model_id.clone(),
                self.previous_digest.clone(),
                attempt.mode,
                Some(attempt),
            )?;
            if attempt.state != AttemptState::Sent
                || self.response.usage.as_ref().map_or(0, |u| u.input_tokens)
                    < attempt.retry_tokens()?
            {
                return Err(invalid());
            }
        }
        Ok(self.response.clone())
    }
}

/// Verify a complete run or a contiguous prefix. An explicit length lets the
/// auditor distinguish a valid prefix from a truncated export.
pub fn replay_model_decisions(
    tenant_id: &str,
    agent_id: &str,
    run_id: &str,
    decisions: &[Decision],
    expected_turns: usize,
) -> Result<Vec<ProviderTurnResult>, RuntimeError> {
    if decisions.is_empty() || decisions.len() != expected_turns {
        return Err(invalid());
    }
    let mut seen = BTreeSet::new();
    decisions
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let scope = &d.receipt.scope;
            if scope.tenant_id != tenant_id
                || scope.agent_id != agent_id
                || scope.run_id != run_id
                || d.request.turn as usize != i + 1
                || !seen.insert(&scope.effect_id)
            {
                return Err(invalid());
            }
            let previous = i
                .checked_sub(1)
                .map(|j| decisions[j].receipt.digest.as_str());
            d.receipt.replay(scope, &d.request, previous)
        })
        .collect()
}
