//! Decisions for delivery workers and model follow-ups. Stores supply the current
//! row under a write lock and apply each decision before releasing that lock.
use crate::{
    DEFAULT_OUTBOX_CLAIM_TTL_MS, OutboxMessageRecord, RuntimeError, TimerKind, TimerLimits,
};
use serde::{Deserialize, Serialize};

const MAX_EXACT_MS: u64 = (1 << 53) - 1;

/// While sending, not_before_ms is the exclusive claim deadline. A timeout
/// reclaim strictly increases it. A failure followed by an immediate retry
/// can reuse the deadline, but always advances attempts in the same transaction.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Claim {
    pub id: String,
    pub tenant_id: String,
    pub agent_id: String,
    pub attempts: u32,
    pub not_before_ms: u64,
}

#[derive(Debug, Deserialize)]
pub struct Message {
    #[serde(flatten)]
    pub claim: Claim,
    pub status: String,
}

impl From<&OutboxMessageRecord> for Message {
    fn from(msg: &OutboxMessageRecord) -> Self {
        Self {
            claim: Claim {
                id: msg.id.clone(),
                tenant_id: msg.tenant_id.clone(),
                agent_id: msg.agent_id.clone(),
                attempts: msg.attempts,
                not_before_ms: msg.not_before_ms,
            },
            status: msg.status.clone(),
        }
    }
}

/// Existing manual acknowledgements remain usable without a claim. Workers
/// must pass the claim captured before entering the delivery callback.
#[derive(Debug, Deserialize)]
pub struct Receipt<T> {
    #[serde(flatten)]
    pub cmd: T,
    pub claim: Option<Claim>,
}

pub fn claim_deadline(now_ms: u64, ttl_ms: u64) -> Result<u64, RuntimeError> {
    if ttl_ms == 0 {
        return Err(RuntimeError::InvalidInput(
            "claim_ttl_ms must be > 0".into(),
        ));
    }
    // This value must remain exact through both SQL BIGINT and JavaScript.
    now_ms
        .checked_add(ttl_ms)
        .filter(|t| *t <= MAX_EXACT_MS)
        .ok_or_else(|| RuntimeError::InvalidInput("outbox claim deadline is out of range".into()))
}

impl Message {
    pub fn prepare(self, tenant: &str, agent: &str, now_ms: u64) -> Option<Claim> {
        (self.status == "sending"
            && self.claim.tenant_id == tenant
            && self.claim.agent_id == agent
            && now_ms < self.claim.not_before_ms)
            .then_some(self.claim)
    }

    /// False denotes an idempotent no-op. Reject stale callbacks even when
    /// the new deliverer has not yet committed its own receipt.
    pub fn settle(
        &self,
        claim: Option<&Claim>,
        failed: bool,
        now_ms: u64,
    ) -> Result<bool, RuntimeError> {
        if let Some(expected) = claim {
            if self.status == "sent"
                && !failed
                && expected.attempts.checked_add(1) == Some(self.claim.attempts)
                && self.claim
                    == (Claim {
                        attempts: self.claim.attempts,
                        ..expected.clone()
                    })
            {
                return Ok(false);
            }
            if self.status != "sending"
                || expected != &self.claim
                || now_ms >= expected.not_before_ms
            {
                return Err(RuntimeError::FencingRejected("stale outbox claim".into()));
            }
        }
        match self.status.as_str() {
            "queued" | "sending" => Ok(true),
            "sent" => Ok(false),
            _ if failed => Ok(false),
            status => Err(RuntimeError::InvalidInput(format!(
                "outbox message '{}' cannot be marked delivered from status '{}'",
                self.claim.id, status
            ))),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct TimerOwner {
    pub kind: TimerKind,
    pub created_by: String,
}

impl TimerOwner {
    pub fn model_can_edit(&self) -> bool {
        self.kind == TimerKind::Followup && self.created_by == "model"
    }
}

/// Validate before doing any arithmetic in a host language. The tool supplies
/// seconds, while both stores and all SDKs must agree on the exact millisecond.
pub fn followup_time(now_ms: u64, delay_seconds: &serde_json::Value) -> Result<u64, RuntimeError> {
    let seconds = delay_seconds
        .as_f64()
        .filter(|s| *s >= 0.0 && s.fract() == 0.0)
        .ok_or_else(|| {
            RuntimeError::InvalidInput("delay_seconds must be a non-negative integer".into())
        })?;
    // All accepted second counts are exactly representable in a JSON number.
    (seconds as u64)
        .checked_mul(1_000)
        .and_then(|delay| now_ms.checked_add(delay))
        .filter(|t| *t <= MAX_EXACT_MS)
        .ok_or_else(|| RuntimeError::InvalidInput("followup timestamp is out of range".into()))
}

#[derive(Debug, Deserialize)]
pub struct Followup {
    pub current: Option<TimerOwner>,
    pub kind: TimerKind,
    pub next_fire_at_ms: Option<u64>,
    pub now_ms: u64,
    pub active: u32,
    pub limits: TimerLimits,
}

impl Followup {
    pub fn validate(self) -> Result<(), RuntimeError> {
        if self.kind != TimerKind::Followup || self.current.is_some_and(|t| !t.model_can_edit()) {
            return Err(RuntimeError::InvalidInput(
                "model can only manage its own follow-up timers".into(),
            ));
        }
        let target = self.next_fire_at_ms.ok_or_else(|| {
            RuntimeError::InvalidInput("followup timer requires next_fire_at_ms".into())
        })?;
        if target > MAX_EXACT_MS {
            return Err(RuntimeError::InvalidInput(
                "followup timestamp is out of range".into(),
            ));
        }
        let delay = target.saturating_sub(self.now_ms);
        if delay < self.limits.min_followup_delay_ms {
            return Err(RuntimeError::QuotaExceeded(format!(
                "followup delay {delay}ms < minimum {}ms",
                self.limits.min_followup_delay_ms
            )));
        }
        if self.active >= self.limits.max_active_followups {
            return Err(RuntimeError::QuotaExceeded(format!(
                "active followups ({}) reached limit {}",
                self.active, self.limits.max_active_followups
            )));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Claim {
        now_ms: u64,
        claim_ttl_ms: Option<u64>,
    },
    Prepare {
        message: Message,
        tenant_id: String,
        agent_id: String,
        now_ms: u64,
    },
    Settle {
        message: Message,
        claim: Option<Claim>,
        failed: bool,
        now_ms: u64,
    },
    FollowupTime {
        now_ms: u64,
        #[serde(default)]
        delay_seconds: serde_json::Value,
    },
    Followup(Followup),
    CancelFollowup(TimerOwner),
}

pub fn plan_json(input: &str) -> Result<String, serde_json::Error> {
    use serde_json::json;
    let output = match serde_json::from_str(input)? {
        Request::Claim {
            now_ms,
            claim_ttl_ms,
        } => claim_deadline(now_ms, claim_ttl_ms.unwrap_or(DEFAULT_OUTBOX_CLAIM_TTL_MS))
            .map(|until| json!({"until":until})),
        Request::Prepare {
            message,
            tenant_id,
            agent_id,
            now_ms,
        } => Ok(json!(message.prepare(&tenant_id, &agent_id, now_ms))),
        Request::Settle {
            message,
            claim,
            failed,
            now_ms,
        } => message
            .settle(claim.as_ref(), failed, now_ms)
            .map(|apply| json!({"apply":apply})),
        Request::FollowupTime {
            now_ms,
            delay_seconds,
        } => followup_time(now_ms, &delay_seconds).map(|time| json!({"next_fire_at_ms": time})),
        Request::Followup(check) => check.validate().map(|_| json!({})),
        Request::CancelFollowup(owner) => Ok(json!(owner.model_can_edit())),
    };
    serde_json::to_string(&match output {
        Ok(value) => value,
        Err(RuntimeError::InvalidInput(detail)) => json!({"invalid":detail}),
        Err(RuntimeError::QuotaExceeded(detail)) => json!({"quota":detail}),
        Err(RuntimeError::FencingRejected(detail)) => json!({"fencing":detail}),
        Err(other) => return Err(serde::de::Error::custom(other)),
    })
}

#[test]
fn delivery_plans_match_shared_cases() {
    use serde_json::Value;
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/delivery_plan_cases.json")).unwrap();
    for case in cases {
        let output = plan_json(&case["input"].to_string()).unwrap();
        let actual: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(actual, case["expected"], "{}", case["name"]);
    }
}
