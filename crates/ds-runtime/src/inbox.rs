//! Inbox batching rules. The store supplies ready events in FIFO order. A
//! retry uses the persisted membership because the primary owns the checkpoint.

use crate::{InboxEventRecord, RuntimeError, WakeupBatch, child_wait};

/// Validate the full envelope before callbacks, dispatch or model execution.
/// Only the dispatch worker accepts an alternate inbox address.
pub fn valid_batch(
    batch: &WakeupBatch,
    tenant_id: &str,
    agent_id: &str,
    dispatch_lane: Option<&str>,
) -> bool {
    let lease = &batch.lease;
    if lease.tenant_id != tenant_id
        || (lease.agent_id != agent_id && Some(lease.agent_id.as_str()) != dispatch_lane)
        || batch.coalesced_count != 1 + batch.coalesced_items.len()
    {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    std::iter::once(&batch.primary)
        .chain(&batch.coalesced_items)
        .all(|event| {
            event.tenant_id == tenant_id
                && event.agent_id == lease.agent_id
                && event.status == "claimed"
                && !event.id.is_empty()
                && seen.insert(&event.id)
                && (batch.coalesced_items.is_empty()
                    || (compatible(&batch.primary, event) && !independent(event)))
        })
}

fn compatible(primary: &InboxEventRecord, event: &InboxEventRecord) -> bool {
    event.tenant_id == primary.tenant_id
        && event.agent_id == primary.agent_id
        && event.kind == primary.kind
        && event.coalesce_key == primary.coalesce_key
        && event.max_attempts == primary.max_attempts
}

fn independent(event: &InboxEventRecord) -> bool {
    child_wait::internal(&event.kind)
        || matches!(event.kind.as_str(), "suspension_resolved" | "peer_request")
        || [
            "attachments",
            "history",
            "group_id",
            "parent_run_id",
            "spawn_depth",
            "reply_to_agent_id",
        ]
        .iter()
        .any(|field| !event.payload_json[*field].is_null())
}

pub struct CoalescingBudget<'a> {
    primary: &'a InboxEventRecord,
    bytes: usize,
    tokens: usize,
}

impl<'a> CoalescingBudget<'a> {
    pub fn new(
        primary: &'a InboxEventRecord,
        max_bytes: usize,
        max_tokens: usize,
    ) -> Result<Option<Self>, RuntimeError> {
        let mut budget = Self {
            primary,
            bytes: max_bytes,
            tokens: max_tokens,
        };
        if primary.coalesce_key.is_none() || !budget.admit(primary)? {
            return Ok(None);
        }
        Ok(Some(budget))
    }

    /// The first incompatible event ends the prefix, so later events cannot
    /// jump the queue. Different attempt limits could split a retry in two.
    pub fn admit(&mut self, event: &InboxEventRecord) -> Result<bool, RuntimeError> {
        if !compatible(self.primary, event) || event.attempts != 0 || independent(event) {
            return Ok(false);
        }
        let payload = serde_json::to_string(&event.payload_json)
            .map_err(|e| RuntimeError::Serialization(e.to_string()))?;
        if payload.len() > self.bytes {
            return Ok(false);
        }
        let tokens = ds_kernel::count_tokens(&payload) as usize;
        if tokens > self.tokens {
            return Ok(false);
        }
        self.bytes -= payload.len();
        self.tokens -= tokens;
        Ok(true)
    }
}

#[derive(serde::Deserialize)]
pub struct CoalescingInput {
    pub primary: InboxEventRecord,
    pub candidates: Vec<InboxEventRecord>,
    pub max_bytes: usize,
    pub max_tokens: usize,
}

impl CoalescingInput {
    pub fn coalesced_len(&self) -> Result<usize, RuntimeError> {
        let Some(mut budget) =
            CoalescingBudget::new(&self.primary, self.max_bytes, self.max_tokens)?
        else {
            return Ok(0);
        };
        for (index, item) in self.candidates.iter().enumerate() {
            if !budget.admit(item)? {
                return Ok(index);
            }
        }
        Ok(self.candidates.len())
    }
}
