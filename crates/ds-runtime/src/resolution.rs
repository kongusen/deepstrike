//! Bind a host decision to a pending suspension and its subsequent retry.
use std::collections::BTreeMap;

use ds_kernel::{RunPhase, SuspensionKind, SuspensionResolution};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::host_plan::PlanApprovalInput;
use crate::subagent::{ApprovalInput, CallOverride};
use crate::{LoadedSuspension, PushInboxCmd, RunCheckpoint, RuntimeError, WakeupBatch};

fn invalid(message: &str) -> RuntimeError {
    RuntimeError::InvalidInput(message.into())
}

#[derive(Deserialize)]
pub struct ApprovalScope {
    pub tenant_id: String,
    pub agent_id: String,
    pub suspension_id: String,
}

/// Extend the wire format while keeping the public PlanApprovalInput Rust API.
#[derive(Deserialize)]
pub struct ApprovalCommand {
    #[serde(flatten)]
    pub input: PlanApprovalInput,
    pub scope: Option<ApprovalScope>,
    pub per_call: Option<BTreeMap<String, CallOverride>>,
}

pub(crate) fn validate_snapshot(s: &LoadedSuspension) -> Result<(), RuntimeError> {
    let snapshot = &s.snapshot;
    let Some(turn) = &snapshot.turn_settlement else {
        return Err(invalid("suspension does not match the active snapshot"));
    };
    if snapshot.run_id != s.run_id
        || snapshot.config.run_id != s.run_id
        || snapshot.phase != RunPhase::Suspended
        || !turn
            .active_suspension
            .as_ref()
            .is_some_and(|spec| spec.suspension_id.0 == s.suspension_id && spec.kind == s.kind)
    {
        return Err(invalid("suspension does not match the active snapshot"));
    }
    turn.validate_calls()
        .map_err(|err| invalid(&err.to_string()))
}

/// Read from the suspension row under the same lock as the first checkpoint.
/// A poller can latch expiry between planning the wakeup and committing it.
#[derive(Deserialize)]
pub struct PendingApproval {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub suspension_id: String,
    pub kind: SuspensionKind,
    pub expires_at_ms: Option<u64>,
}

fn request_digest(tenant: &str, agent: &str, run: &str, id: &str, kind: &SuspensionKind) -> String {
    crate::subagent::digest(json!(["approval-v1", tenant, agent, run, id, kind]))
}

pub(crate) fn approval_digest(s: &LoadedSuspension) -> String {
    request_digest(
        &s.tenant_id,
        &s.agent_id,
        &s.run_id,
        &s.suspension_id,
        &s.kind,
    )
}

impl PendingApproval {
    pub fn can_commit(&self, claim: &str, now_ms: u64) -> bool {
        matches!(self.kind, SuspensionKind::Approval { .. })
            && self.expires_at_ms.is_none_or(|end| now_ms < end)
            && claim
                == request_digest(
                    &self.tenant_id,
                    &self.agent_id,
                    &self.run_id,
                    &self.suspension_id,
                    &self.kind,
                )
    }
}

/// Validate a host result before consuming a parked lease. The kernel also
/// checks call ids when advancing, which is too late to preserve a bad claim.
pub(crate) fn validate_result(
    s: &LoadedSuspension,
    result: &SuspensionResolution,
    now_ms: u64,
    require_all: bool,
) -> Result<(), RuntimeError> {
    if crate::child_wait::managed(&s.kind) {
        return Err(invalid("invalid_child_wait"));
    }
    let expired = s.expires_at_ms.is_some_and(|end| now_ms >= end);
    if matches!(result, SuspensionResolution::TimedOut { .. }) {
        return if expired {
            Ok(())
        } else {
            Err(invalid("premature suspension timeout"))
        };
    }
    if expired {
        return Err(invalid("suspension expired"));
    }
    match (&s.kind, result) {
        (
            SuspensionKind::Approval { requests },
            SuspensionResolution::Approval { decisions, .. },
        ) => crate::subagent::validate_decisions(requests, decisions, require_all)
            .map_err(RuntimeError::InvalidInput),
        (
            SuspensionKind::ExternalTool { call_id, .. },
            SuspensionResolution::ExternalToolResult { result },
        ) if result.call_id() == call_id => Ok(()),
        (
            SuspensionKind::ChildRuns { call_id, .. },
            SuspensionResolution::ChildRunsResult {
                call_id: actual, ..
            },
        ) if actual == call_id => Ok(()),
        _ => Err(invalid("result does not match the pending suspension")),
    }
}

impl ApprovalCommand {
    pub fn plan(self) -> Result<PushInboxCmd, RuntimeError> {
        let PlanApprovalInput {
            suspension: s,
            approved,
            responder,
            reason,
            call_id,
            abort_turn_on_deny,
            now_ms,
        } = self.input;
        if let Some(scope) = self.scope {
            if scope.agent_id != s.agent_id {
                return Err(invalid(&format!(
                    "Suspension '{}' belongs to agent '{}', not '{}'",
                    s.suspension_id, s.agent_id, scope.agent_id
                )));
            }
            if scope.tenant_id != s.tenant_id || scope.suspension_id != s.suspension_id {
                return Err(invalid("approval scope mismatch"));
            }
        }
        let SuspensionKind::Approval { requests } = &s.kind else {
            return Err(invalid(&format!(
                "Suspension '{}' is not an approval",
                s.suspension_id
            )));
        };
        validate_snapshot(&s)?;
        if s.expires_at_ms.is_some_and(|end| now_ms >= end) {
            return Err(invalid("approval expired"));
        }
        if call_id.is_some() && self.per_call.is_some() {
            return Err(invalid("cannot combine call_id and per_call"));
        }
        let mut decisions = ApprovalInput {
            approved,
            responder,
            reason,
            per_call: self.per_call,
            abort_turn_on_deny,
        }
        .decisions(requests)
        .map_err(RuntimeError::InvalidInput)?;
        if let Some(id) = call_id {
            decisions.retain(|d| d.call_id == id);
            if decisions.is_empty() {
                return Err(invalid(&format!(
                    "call not pending in this suspension: {id}"
                )));
            }
        }
        let digest = approval_digest(&s);
        Ok(PushInboxCmd {
            tenant_id: s.tenant_id,
            agent_id: s.agent_id,
            source: "approval".into(),
            kind: "suspension_resolved".into(),
            trigger_trust: Some("trusted".into()),
            dedupe_key: Some(format!("resolve:{}", s.suspension_id)),
            coalesce_key: None,
            priority: 90,
            payload_json: json!({
                "suspension_id": s.suspension_id, "run_id": s.run_id,
                "approval_digest": digest, "decisions": decisions, "abort_turn_on_deny": abort_turn_on_deny,
            }),
            max_attempts: 5,
            available_at_ms: now_ms,
            now_ms,
        })
    }
}

/// Control messages must not absorb an ordinary event or inherit its trust.
pub(crate) fn validate_event(batch: &WakeupBatch, trusted: bool) -> Result<(), RuntimeError> {
    let e = &batch.primary;
    let p = &e.payload_json;
    if !batch.coalesced_items.is_empty()
        || p["suspension_id"]
            .as_str()
            .is_none_or(|id| id.trim().is_empty())
        || p.get("run_id")
            .is_some_and(|rid| rid.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err(invalid("invalid suspension_resolved identity or batch"));
    }
    let timeout = p["timed_out"] == true;
    let approval = p.get("decisions").is_some();
    let external = p.get("external_tool_result").is_some();
    let child = p.get("child_runs_result").is_some();
    if [timeout, approval, external, child]
        .into_iter()
        .filter(|&b| b)
        .count()
        != 1
    {
        return Err(invalid("expected one suspension resolution"));
    }
    let source = e.source.as_str();
    if approval
        && (!trusted
            || !matches!(source, "approval" | "host" | "system")
            || !p["run_id"].is_string())
        || timeout && (!trusted || source != "timer" || !p["run_id"].is_string())
        || child && !matches!(source, "agent" | "host" | "system")
    {
        return Err(invalid("unauthorized suspension resolution"));
    }
    Ok(())
}

/// Avoid consuming another event's checkpoint even when its run id is known.
/// Pre-upgrade snapshots have no marker and retain their original retry path.
pub(crate) fn validate_checkpoint(
    batch: &WakeupBatch,
    cp: &RunCheckpoint,
) -> Result<(), RuntimeError> {
    let e = &batch.primary;
    let marker = cp
        .snapshot
        .config
        .host_metadata
        .as_ref()
        .and_then(|m| m.get("wakeup_event"));
    if cp.tenant_id != e.tenant_id
        || cp.agent_id != e.agent_id
        || cp.snapshot.run_id != cp.run_id
        || cp.snapshot.config.run_id != cp.run_id
        || marker.is_some_and(|m| *m != event_marker(batch))
    {
        return Err(invalid("checkpoint does not belong to this wakeup"));
    }
    Ok(())
}

pub(crate) fn event_marker(batch: &WakeupBatch) -> Value {
    let e = &batch.primary;
    let mut marker = json!({"id": e.id, "kind": e.kind, "source":e.source});
    if e.kind == "suspension_resolved" {
        marker["suspension_id"] = e.payload_json["suspension_id"].clone();
    }
    marker
}
