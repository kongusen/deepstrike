//! Portable pre-dispatch state. `Prepared` can be sent without a recovery lookup.
//! `Sent` is committed immediately before crossing the provider boundary, so a
//! crash between the commit and transmission is conservatively treated as sent.
use super::{Scope, digest, invalid};
use crate::RuntimeError;
use ds_kernel::{PreparedRequest, ProviderTurnResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const ATTEMPT: &str = "model_attempt";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryMode {
    /// Keep legacy behavior, charging estimated input for every ambiguous send.
    #[default]
    Resend,
    /// The provider guarantees submissions with the same key coalesce.
    Idempotent,
    /// A definitive keyed absence permits a second submission.
    Lookup,
    /// Only a confirmed response permits progress after an ambiguous send.
    Reconcile,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Prepared,
    Sent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attempt {
    pub version: u8,
    pub scope: Scope,
    pub turn: u32,
    pub model_id: String,
    pub previous_digest: Option<String>,
    pub request_digest: String,
    pub idempotency_key: String,
    pub mode: RecoveryMode,
    pub state: AttemptState,
    pub attempts: u32,
    pub estimated_tokens: u32,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
pub enum Recovery {
    Pending,
    Missing {
        idempotency_key: String,
    },
    Completed {
        idempotency_key: String,
        response: ProviderTurnResult,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Dispatch {
    Send {
        attempt: Attempt,
        estimated_retry_tokens: u32,
    },
    Lookup,
    Recovered {
        response: ProviderTurnResult,
    },
}

fn mismatch() -> RuntimeError {
    RuntimeError::InvalidInput("model_attempt_mismatch".into())
}

fn exceeded() -> RuntimeError {
    RuntimeError::InvalidInput("model_retry_budget_exceeded".into())
}

/// A durable checkpoint has either an outstanding request or a response.
pub fn check_attempt(metadata: Option<&Value>) -> Result<(), RuntimeError> {
    let Some(m) = metadata else { return Ok(()) };
    if let Some(value) = m.get(ATTEMPT) {
        if m.get(super::RECEIPT).is_some() {
            return Err(mismatch());
        }
        let attempt: Attempt = serde_json::from_value(value.clone()).map_err(|_| mismatch())?;
        attempt.validate()?;
    }
    if m.get(super::RECEIPT).is_some_and(|r| !r.is_object()) {
        return Err(invalid());
    }
    Ok(())
}

impl Attempt {
    fn key(&self) -> String {
        digest(json!([
            "model-request-v1",
            self.scope,
            self.turn,
            self.model_id,
            self.previous_digest,
            self.request_digest
        ]))
    }

    fn checksum(&self) -> String {
        digest(json!([
            "model-attempt-v1",
            self.idempotency_key,
            self.mode,
            self.state,
            self.attempts,
            self.estimated_tokens
        ]))
    }

    fn validate(&self) -> Result<(), RuntimeError> {
        if self.version != 1
            || !self.scope.valid()
            || self.turn == 0
            || (self.mode != RecoveryMode::Resend && self.model_id.trim().is_empty())
            || (self.state == AttemptState::Prepared) != (self.attempts == 0)
            || self.key() != self.idempotency_key
            || self.checksum() != self.digest
        {
            return Err(mismatch());
        }
        Ok(())
    }

    /// Rebuild the same request from the kernel and compare all saved bindings.
    /// The request key is stable while the state checksum advances on each send.
    pub fn prepare(
        scope: Scope,
        request: &PreparedRequest,
        model_id: String,
        previous_digest: Option<String>,
        mode: RecoveryMode,
        saved: Option<&Attempt>,
    ) -> Result<Self, RuntimeError> {
        let mut attempt = Self {
            version: 1,
            scope,
            turn: request.turn,
            model_id,
            previous_digest,
            request_digest: digest(json!(request)),
            idempotency_key: String::new(),
            mode,
            state: saved.map_or(AttemptState::Prepared, |a| a.state),
            attempts: saved.map_or(0, |a| a.attempts),
            estimated_tokens: request.estimated_tokens,
            digest: String::new(),
        };
        attempt.idempotency_key = attempt.key();
        attempt.digest = attempt.checksum();
        if saved.is_some_and(|original| original != &attempt) {
            return Err(mismatch());
        }
        attempt.validate()?;
        Ok(attempt)
    }

    /// Estimated prompt tokens for all previous ambiguous sends. The live
    /// checkpoint still contains the pre-turn budget, so these are applied
    /// exactly once to the final response, never to a partially updated total.
    pub fn retry_tokens(&self) -> Result<u32, RuntimeError> {
        if self.mode == RecoveryMode::Resend {
            self.estimated_tokens
                .checked_mul(self.attempts.saturating_sub(1))
                .ok_or_else(exceeded)
        } else {
            Ok(0)
        }
    }

    pub fn dispatch(
        &self,
        max_tokens: Option<u64>,
        total_tokens: u64,
        recovery: Option<Recovery>,
    ) -> Result<Dispatch, RuntimeError> {
        use Dispatch::*;
        self.validate()?;
        if self.state == AttemptState::Sent
            && matches!(self.mode, RecoveryMode::Lookup | RecoveryMode::Reconcile)
        {
            let pending = || RuntimeError::InvalidInput("model_request_pending".into());
            match recovery {
                None => return Ok(Lookup),
                Some(Recovery::Pending) => return Err(pending()),
                Some(Recovery::Missing { idempotency_key })
                    if idempotency_key == self.idempotency_key =>
                {
                    if self.mode == RecoveryMode::Reconcile {
                        return Err(pending());
                    }
                }
                Some(Recovery::Completed {
                    idempotency_key,
                    response,
                }) if idempotency_key == self.idempotency_key => return Ok(Recovered { response }),
                _ => return Err(mismatch()),
            }
        } else if recovery.is_some() {
            return Err(mismatch());
        }
        let mut attempt = self.clone();
        attempt.state = AttemptState::Sent;
        attempt.attempts = self.attempts.checked_add(1).ok_or_else(exceeded)?;
        attempt.digest = attempt.checksum();
        let estimated_retry_tokens = attempt.retry_tokens()?;
        if self.state == AttemptState::Sent
            && self.mode == RecoveryMode::Resend
            && let Some(max) = max_tokens
        {
            let cost = u64::from(estimated_retry_tokens) + u64::from(self.estimated_tokens);
            if total_tokens.checked_add(cost).is_none_or(|sum| sum > max) {
                return Err(exceeded());
            }
        }
        Ok(Send {
            attempt,
            estimated_retry_tokens,
        })
    }

    pub(super) fn account(
        &self,
        scope: &Scope,
        request: &PreparedRequest,
        model_id: &str,
        previous_digest: Option<&str>,
        response: &mut ProviderTurnResult,
    ) -> Result<(), RuntimeError> {
        self.validate()?;
        if self.state != AttemptState::Sent
            || &self.scope != scope
            || self.model_id != model_id
            || self.previous_digest.as_deref() != previous_digest
            || self.turn != request.turn
            || self.estimated_tokens != request.estimated_tokens
            || self.request_digest != digest(json!(request))
        {
            return Err(mismatch());
        }
        let retry = self.retry_tokens()?;
        if retry > 0 {
            let usage = response.usage.get_or_insert_default();
            usage.input_tokens = usage.input_tokens.checked_add(retry).ok_or_else(exceeded)?;
        }
        Ok(())
    }
}
