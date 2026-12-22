//! Durable, leased parent/child rendezvous. The inbox contains references only.
//! The authorized calls and their receipts live in the suspended parent snapshot.
//! Dispatch and ready each commit their successor and ack their own event atomically.

use std::collections::{BTreeMap, BTreeSet};

use ds_kernel::abi::StoredToolResult;
use ds_kernel::{SuspensionKind, SuspensionResolution, ToolCall, WaitMode};
use serde::Serialize;
use serde_json::{Value, json};

use crate::run_save::Delegations;
use crate::subagent::{delegation_id, digest};
use crate::{CommitSuspensionCmd, LoadedSuspension, PushInboxCmd, RuntimeError, WakeupBatch};

const MARKER: &str = "delegation_wait_v1";
const RECEIPT: &str = "delegation_receipt_v1";
pub const DISPATCH: &str = "subagent_dispatch";
pub const READY: &str = "subagent_ready";

/// A child batch may execute under an independent lease while the parent
/// agent handles an unrelated wakeup. Dispatch addresses are not model ids.
pub fn lane(tenant: &str, agent: &str) -> String {
    format!(
        "ds:child:{}",
        digest(json!(["child-lane-v1", tenant, agent]))
    )
}

pub fn internal(kind: &str) -> bool {
    matches!(kind, DISPATCH | READY)
}

pub fn managed(kind: &SuspensionKind) -> bool {
    matches!(kind, SuspensionKind::ChildRuns { metadata: Some(m), .. } if m.get(MARKER).is_some())
}

/// Called only by the authorized built-ins. Polling and fire-and-forget calls
/// keep their synchronous return contract. Never store prompts in inbox payloads.
pub fn pending(
    tenant_id: &str,
    run_id: &str,
    call_id: &str,
    name: &str,
    args: &Value,
    contracts: &Value,
) -> Option<(Vec<String>, Value)> {
    match name {
        "spawn_agent" => {
            args["agent_id"].as_str()?;
            args["prompt"].as_str()?;
        }
        "send_to_agent" => {
            args["child_run_id"].as_str()?;
            args["message"].as_str()?;
        }
        _ => {}
    }
    let ids = match name {
        "spawn_agent" | "send_to_agent" if args["run_in_background"] != true => {
            vec![delegation_id(tenant_id, run_id, call_id)]
        }
        "wait_agents" if !args["timeout_ms"].as_f64().is_some_and(|t| t <= 0.) => {
            let mut seen = BTreeSet::new();
            let ids: Vec<_> = args["run_ids"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| seen.insert(*id))
                .map(String::from)
                .collect();
            if ids.is_empty() {
                return None;
            }
            ids
        }
        _ => return None,
    };
    // A new registration must not grant an old, previously unknown target access.
    let contract = match name {
        "spawn_agent" => contracts[args["agent_id"].as_str().unwrap_or("")].clone(),
        "send_to_agent" => json!(digest(contracts.clone())),
        _ => Value::Null,
    };
    Some((
        ids,
        json!({MARKER: digest(json!([tenant_id, run_id, call_id, name, args, contract]))}),
    ))
}

fn event(
    tenant: &str,
    agent: &str,
    run: &str,
    suspension: &str,
    kind: &str,
    now: u64,
) -> PushInboxCmd {
    PushInboxCmd {
        tenant_id: tenant.into(),
        agent_id: if kind == DISPATCH {
            lane(tenant, agent)
        } else {
            agent.into()
        },
        source: "agent".into(),
        kind: kind.into(),
        trigger_trust: Some("trusted".into()),
        dedupe_key: Some(format!("{kind}:{suspension}")),
        coalesce_key: None,
        priority: 90,
        payload_json: json!({"run_id":run, "suspension_id":suspension}),
        max_attempts: 5,
        available_at_ms: now,
        now_ms: now,
    }
}

/// Wakes a worker to run the children of a parent that parked under a lease.
pub(crate) fn dispatch(
    tenant: &str,
    agent: &str,
    run: &str,
    suspension: &str,
    now: u64,
) -> PushInboxCmd {
    event(tenant, agent, run, suspension, DISPATCH, now)
}

#[derive(Debug, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Route {
    Skip,
    Dispatch { calls: Vec<ToolCall> },
    Ready,
}

fn invalid() -> RuntimeError {
    RuntimeError::InvalidInput("invalid_child_wait".into())
}

fn receipt(loaded: &LoadedSuspension) -> Option<&Value> {
    loaded.snapshot.config.host_metadata.as_ref()?.get(RECEIPT)
}

fn bound(batch: &WakeupBatch, loaded: &LoadedSuspension) -> bool {
    let e = &batch.primary;
    let expected = event(
        &loaded.tenant_id,
        &loaded.agent_id,
        &loaded.run_id,
        &loaded.suspension_id,
        if receipt(loaded).is_some() {
            READY
        } else {
            DISPATCH
        },
        0,
    );
    e.kind == expected.kind
        && e.source == expected.source
        && e.agent_id == expected.agent_id
        && e.tenant_id == expected.tenant_id
        && e.payload_json == expected.payload_json
        && e.dedupe_key == expected.dedupe_key
        && batch.coalesced_items.is_empty()
        && batch.lease.tenant_id == e.tenant_id
        && batch.lease.agent_id == e.agent_id
        && loaded.run_id == loaded.snapshot.run_id
        && managed(&loaded.kind)
        && loaded
            .snapshot
            .turn_settlement
            .as_ref()
            .and_then(|s| s.active_suspension.as_ref())
            .is_some_and(|spec| {
                spec.suspension_id.0 == loaded.suspension_id && spec.kind == loaded.kind
            })
}

fn calls(
    loaded: &LoadedSuspension,
    contracts: Option<&Value>,
) -> Result<Vec<ToolCall>, RuntimeError> {
    let turn = loaded
        .snapshot
        .turn_settlement
        .as_ref()
        .ok_or_else(invalid)?;
    let mut pending_ids = BTreeMap::new();
    for kind in std::iter::once(&loaded.kind)
        .chain(&turn.queued_suspensions)
        .filter(|k| managed(k))
    {
        let SuspensionKind::ChildRuns {
            call_id,
            child_run_ids,
            metadata: Some(m),
            wait_mode: WaitMode::All,
        } = kind
        else {
            return Err(invalid());
        };
        if turn.settled.contains_key(call_id)
            || pending_ids.insert(call_id, (child_run_ids, m)).is_some()
        {
            return Err(invalid());
        }
    }
    let mut calls = Vec::new();
    for call in &turn.assistant_turn.tool_calls {
        let Some((ids, meta)) = pending_ids.remove(&call.id) else {
            continue;
        };
        if let Some(contracts) = contracts {
            let expected = pending(
                &loaded.tenant_id,
                &loaded.run_id,
                &call.id,
                &call.name,
                &call.arguments,
                contracts,
            )
            .ok_or_else(invalid)?;
            if &expected.0 != ids || &expected.1 != meta {
                return Err(RuntimeError::InvalidInput("child_contract_changed".into()));
            }
        }
        calls.push(call.clone());
    }
    if !pending_ids.is_empty() || calls.is_empty() {
        return Err(invalid());
    }
    Ok(calls)
}

pub fn route(
    batch: &WakeupBatch,
    loaded: Option<&LoadedSuspension>,
    contracts: &Value,
    now_ms: u64,
) -> Result<Route, RuntimeError> {
    let Some(loaded) = loaded.filter(|s| bound(batch, s)) else {
        return Ok(Route::Skip);
    };
    if batch.primary.kind == READY {
        return Ok(Route::Ready);
    }
    let mut calls = calls(loaded, Some(contracts))?;
    // Recovery spends only the remainder of the original observation window.
    for call in &mut calls {
        if call.name == "wait_agents" {
            if let Some(t) = call.arguments["timeout_ms"].as_f64() {
                call.arguments["timeout_ms"] = json!(
                    (t as u64).saturating_sub(now_ms.saturating_sub(batch.primary.created_at_ms))
                );
            }
        }
    }
    Ok(Route::Dispatch { calls })
}

pub fn finish(
    mut loaded: LoadedSuspension,
    batch: &WakeupBatch,
    outputs: BTreeMap<String, String>,
    delegations: &Delegations,
    tainted: bool,
    now_ms: u64,
) -> Result<CommitSuspensionCmd, RuntimeError> {
    if !bound(batch, &loaded) || batch.primary.kind != DISPATCH {
        return Err(invalid());
    }
    let calls = calls(&loaded, None)?;
    if calls.len() != outputs.len() || calls.iter().any(|c| !outputs.contains_key(&c.id)) {
        return Err(invalid());
    }
    delegations.mark(&mut loaded.snapshot.config.host_metadata)?;
    loaded
        .snapshot
        .config
        .host_metadata
        .get_or_insert_with(|| json!({}))[RECEIPT] =
        json!({"suspension_id":loaded.suspension_id,"outputs":outputs});
    let ready = event(
        &loaded.tenant_id,
        &loaded.agent_id,
        &loaded.run_id,
        &loaded.suspension_id,
        READY,
        now_ms,
    );
    Ok(CommitSuspensionCmd {
        owner_id: None,
        tenant_id: loaded.tenant_id,
        agent_id: loaded.agent_id,
        run_id: loaded.run_id,
        lease: Some(batch.lease.clone()),
        suspension_id: loaded.suspension_id,
        kind: loaded.kind,
        expires_at_ms: loaded.expires_at_ms,
        snapshot: loaded.snapshot,
        acked_inbox_ids: vec![batch.primary.id.clone()],
        approval_channel: None,
        follow_up_inbox_events: vec![ready],
        tainted: loaded.tainted || tainted,
        now_ms,
    })
}

/// Resolve the active call through the kernel and settle only its authorized
/// siblings. Leave approvals, peers and external tools in the suspension queue.
pub(crate) fn resolve(
    batch: &WakeupBatch,
    loaded: &mut LoadedSuspension,
) -> Result<SuspensionResolution, RuntimeError> {
    if !bound(batch, loaded) || batch.primary.kind != READY {
        return Err(invalid());
    }
    let calls = calls(loaded, None)?;
    loaded
        .snapshot
        .config
        .host_metadata
        .get_or_insert_with(|| json!({}))["delegation_ready_event"] =
        json!({"id":batch.primary.id, "suspension_id":loaded.suspension_id});
    let receipt = loaded
        .snapshot
        .config
        .host_metadata
        .as_mut()
        .and_then(Value::as_object_mut)
        .and_then(|m| m.remove(RECEIPT))
        .ok_or_else(invalid)?;
    if receipt["suspension_id"] != loaded.suspension_id {
        return Err(invalid());
    }
    let SuspensionKind::ChildRuns { call_id, .. } = &loaded.kind else {
        return Err(invalid());
    };
    let turn = loaded
        .snapshot
        .turn_settlement
        .as_mut()
        .ok_or_else(invalid)?;
    let mut active = None;
    for call in calls {
        let output = receipt["outputs"][&call.id]
            .as_str()
            .ok_or_else(invalid)?
            .to_owned();
        if &call.id == call_id {
            active = Some(SuspensionResolution::ChildRunsResult {
                call_id: call.id,
                output,
                is_error: false,
            });
        } else {
            turn.settled.insert(
                call.id.clone(),
                StoredToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    content: output,
                    is_error: false,
                    external_handle: None,
                    attachments: vec![],
                },
            );
        }
    }
    turn.queued_suspensions.retain(|s| !managed(s));
    active.ok_or_else(invalid)
}

/// A checkpoint consumes the suspension. Only the same claimed ready event
/// may retry it, never an earlier duplicate carrying a later run's id.
pub fn checkpoint_ready(batch: &WakeupBatch, cp: &crate::RunCheckpoint) -> bool {
    let e = &batch.primary;
    let Some(marker) = cp
        .snapshot
        .config
        .host_metadata
        .as_ref()
        .and_then(|m| m.get("delegation_ready_event"))
    else {
        return false;
    };
    e.kind == READY
        && e.tenant_id == cp.tenant_id
        && e.agent_id == cp.agent_id
        && e.payload_json["run_id"] == cp.run_id
        && marker["id"] == e.id
        && marker["suspension_id"] == e.payload_json["suspension_id"]
        && batch.coalesced_items.is_empty()
}

/// The encoded parent can contain a recipe that raced admission. Reuse the
/// Store row if it won. Otherwise validate the original delegation before any
/// child starts, including the privileges of the currently registered agent.
pub fn queued(
    tenant: &str,
    parent: &str,
    item: &crate::subagent::DelegationPlan,
    existing_digest: Option<&str>,
    contract: Option<&Value>,
) -> Result<bool, RuntimeError> {
    let conflict = || RuntimeError::RevisionConflict("delegation_conflict".into());
    if let Some(saved) = existing_digest {
        return if saved == item.input_digest {
            Ok(false)
        } else {
            Err(conflict())
        };
    }
    let mut input = item.request.clone();
    if input["background"] != true {
        return Err(invalid());
    }
    let contract = contract
        .filter(|c| input["contract_digest"] == crate::subagent::contract_digest(c))
        .ok_or_else(|| RuntimeError::InvalidInput("child_contract_changed".into()))?;
    input["tenant_id"] = json!(tenant);
    input["parent_run_id"] = json!(parent);
    input["contract"] = contract.clone();
    let expected = serde_json::from_value::<crate::subagent::Delegation>(input)
        .map_err(|_| invalid())?
        .plan();
    if expected.run_id != item.run_id || expected.input_digest != item.input_digest {
        return Err(conflict());
    }
    Ok(true)
}
