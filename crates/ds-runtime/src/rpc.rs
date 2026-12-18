//! Deterministic protocol for keyed database-service calls. Authentication
//! and the atomic lookup, mutation and receipt write belong to the host.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::subagent::digest;

#[derive(Debug, Deserialize)]
pub struct Input {
    pub method: String,
    pub binding: Option<Binding>,
}

#[derive(Debug, Deserialize)]
pub struct Binding {
    /// None is reserved for an authorized global scheduler poll.
    pub tenant_id: Option<String>,
    pub key: String,
    pub body: Value,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Policy {
    /// Reads, live dispatch permissions and unknown methods never use a receipt.
    Live,
    Receipt,
    /// A nonempty wakeup must still have the original live claim.
    Wakeup,
    /// A nonempty delivery claim can trigger an external send only once.
    Outbox,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Plan {
    pub policy: Policy,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub omit_empty: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_hash: Option<String>,
}

impl Input {
    pub fn plan(&self) -> Plan {
        use Policy::*;
        // An allowlist keeps new authorization checks live by default. In
        // particular, an old checkpoint acknowledgement cannot grant dispatch.
        let policy = match self.method.as_str() {
            "claimNextWakeup" | "claimNextReadyWakeup" => Wakeup,
            "claimDueOutbox" => Outbox,
            "pushInbox"
            | "ackWakeup"
            | "nackWakeup"
            | "upsertTimer"
            | "cancelTimer"
            | "cancelFollowup"
            | "pollDueTimers"
            | "createRunGroup"
            | "cancelRunGroup"
            | "createRun"
            | "commitSuspension"
            | "pollExpiredSuspensions"
            | "completeRun"
            | "finishToolEffect"
            | "enqueueOutbox"
            | "markOutboxDelivered"
            | "markOutboxFailed"
            | "upsertMemory"
            | "upsertSkill"
            | "appendAudit" => Receipt,
            _ => Live,
        };
        let mut plan = Plan {
            policy,
            key_hash: None,
            request_hash: None,
            omit_empty: false,
        };
        if let Some(b) = &self.binding
            && policy != Live
            && !b.key.trim().is_empty()
            && b.valid_for(&self.method)
        {
            plan.key_hash = Some(digest(json!(["rpc-v1", b.tenant_id, self.method, b.key])));
            plan.request_hash = Some(digest(b.body.clone()));
            plan.omit_empty = b.key.starts_with("ds-retry-v1:")
                && (matches!(policy, Wakeup | Outbox)
                    || matches!(
                        self.method.as_str(),
                        "pollDueTimers" | "pollExpiredSuspensions"
                    ));
        }
        plan
    }
}

impl Binding {
    fn valid_for(&self, method: &str) -> bool {
        let tenant = self.tenant_id.as_deref();
        self.body.is_object()
            && match tenant {
                None => matches!(method, "pollDueTimers" | "pollExpiredSuspensions"),
                Some(id) => !id.trim().is_empty(),
            }
            && [
                self.body.get("tenant_id"),
                self.body.get("tenantId"),
                self.body["lease"].get("tenant_id"),
                self.body["parent_lease"].get("tenant_id"),
                self.body["claim"].get("tenant_id"),
            ]
            .into_iter()
            .flatten()
            .all(|v| v.is_string() && v.as_str() == tenant)
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ReceiptAction {
    Omit,
    Marker,
    Store,
    Replay,
    ClaimReplayed,
    StaleLease,
    /// The store must check the live lease and all event claims under lock.
    Verify {
        now_ms: u64,
    },
}

#[derive(Deserialize)]
pub struct ReceiptCheck {
    pub plan: Plan,
    pub result: Value,
    pub replay: Option<ReplayClock>,
}

#[derive(Deserialize)]
pub struct ReplayClock {
    pub issued_ms: Option<u64>,
    pub wall_ms: i64,
    pub created_at_ms: i64,
}

impl ReceiptCheck {
    pub fn action(&self) -> ReceiptAction {
        match &self.replay {
            Some(t) => self
                .plan
                .replay(&self.result, t.issued_ms, t.wall_ms, t.created_at_ms),
            None => self.plan.prepare(&self.result),
        }
    }
}

impl Plan {
    /// Transport retries can re-poll an empty queue. One row per idle tick
    /// would grow without bound. Explicit host keys also pin empty results.
    fn retain(&self, result: &Value) -> bool {
        !self.omit_empty || !(result.is_null() || result.as_array().is_some_and(Vec::is_empty))
    }

    pub fn prepare(&self, result: &Value) -> ReceiptAction {
        use ReceiptAction::*;
        if self.policy == Policy::Live || !self.retain(result) {
            Omit
        } else if self.policy == Policy::Outbox && !result.as_array().is_some_and(Vec::is_empty) {
            Marker
        } else {
            Store
        }
    }

    pub fn replay(
        &self,
        result: &Value,
        issued_ms: Option<u64>,
        wall_ms: i64,
        created_at_ms: i64,
    ) -> ReceiptAction {
        use ReceiptAction::*;
        match self.policy {
            Policy::Live => StaleLease,
            Policy::Outbox if !result.as_array().is_some_and(Vec::is_empty) => ClaimReplayed,
            Policy::Wakeup if !result.is_null() => {
                // Compare elapsed time across hosts without assuming the
                // caller and the database use the same wall clock.
                let Some(now_ms) = wall_ms
                    .checked_sub(created_at_ms)
                    .and_then(|delta| u64::try_from(delta).ok())
                    .and_then(|delta| issued_ms?.checked_add(delta))
                else {
                    return StaleLease;
                };
                if result["lease"]["expires_at_ms"]
                    .as_u64()
                    .is_some_and(|end| now_ms < end)
                {
                    Verify { now_ms }
                } else {
                    StaleLease
                }
            }
            _ => Replay,
        }
    }
}
