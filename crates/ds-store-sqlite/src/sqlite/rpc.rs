//! Atomic RPC receipts. The service authenticates the caller first. No host
//! callbacks or network I/O may run while SQLite holds the write lock.
use ds_runtime::rpc::{Binding, Input, ReceiptAction};
use ds_runtime::{AgentStore, RuntimeError, WakeupBatch};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::Mutex;
use time::OffsetDateTime;

use super::{SqliteAgentStore, SqliteConn, verify_lease_tx};

fn wall_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn invalid(msg: &str) -> RuntimeError {
    RuntimeError::InvalidInput(msg.into())
}

fn codec_error(e: serde_json::Error) -> RuntimeError {
    RuntimeError::Serialization(e.to_string())
}

impl SqliteAgentStore {
    pub fn rpc_once(&self, input: Input) -> Result<Value, RuntimeError> {
        let plan = input.plan();
        let (Some(binding), Some(key), Some(hash)) = (
            input.binding,
            plan.key_hash.as_deref(),
            plan.request_hash.as_deref(),
        ) else {
            return Err(invalid("expected a keyed RPC mutation for the same tenant"));
        };

        self.lock_conn()?.atomic(|conn| {
            let created_at = wall_ms();
            {
                let mut q = conn.prepare(
                    "SELECT request_hash, response_blob, created_at_ms FROM rpc_receipts WHERE key_hash = ?1",
                )?;
                q.bind_text(1, key)?;
                if q.step_row()? {
                    if q.col_text(0) != hash {
                        return Ok(json!({"error":"idempotency_conflict"}));
                    }
                    let result: Value = self.decode_json(&q, 1)?;
                    let issued = binding.body["now_ms"].as_u64();
                    match plan.replay(&result, issued, wall_ms(), q.col_i64(2)) {
                        ReceiptAction::ClaimReplayed => return Ok(json!({"error":"claim_replayed"})),
                        ReceiptAction::StaleLease => return Ok(json!({"error":"stale_lease"})),
                        ReceiptAction::Verify { now_ms } => {
                            let batch = WakeupBatch::deserialize(&result).map_err(codec_error)?;
                            if !claim_is_live(conn, &batch, now_ms)? {
                                return Ok(json!({"error":"stale_lease"}));
                            }
                        }
                        ReceiptAction::Replay => {}
                        _ => return Err(invalid("invalid RPC replay action")),
                    }
                    return Ok(json!({"result":result}));
                }
            }

            // Lend this connection synchronously. The ordinary AgentStore
            // implementations still enforce all lease and ownership checks.
            let result = dispatch(
                &SqliteAgentStore {
                    conn: Mutex::new(&mut *conn),
                    codec: self.codec.clone(),
                    timer_limits: self.timer_limits,
                },
                &input.method,
                &binding,
            )?;
            let stored = match plan.prepare(&result) {
                ReceiptAction::Store => Some(&result),
                ReceiptAction::Marker => Some(&Value::Bool(true)),
                ReceiptAction::Omit => None,
                _ => return Err(invalid("invalid RPC receipt action")),
            };
            if let Some(stored) = stored {
                let mut write = conn.prepare(
                    "INSERT INTO rpc_receipts(key_hash, request_hash, response_blob, created_at_ms)
                     VALUES(?1, ?2, ?3, ?4)",
                )?;
                write.bind_text(1, key)?;
                write.bind_text(2, hash)?;
                self.bind_encoded_json(&mut write, 3, Some(stored))?;
                write.bind_i64(4, created_at)?;
                write.step_done()?;
            }
            Ok(json!({"result":result}))
        })
    }
}

fn claim_is_live(
    conn: &SqliteConn,
    batch: &WakeupBatch,
    now_ms: u64,
) -> Result<bool, RuntimeError> {
    let lease = &batch.lease;
    match verify_lease_tx(conn, lease, now_ms) {
        Err(RuntimeError::FencingRejected(_)) => return Ok(false),
        other => other?,
    }
    for event in std::iter::once(&batch.primary).chain(&batch.coalesced_items) {
        let mut q = conn.prepare(
            "SELECT 1 FROM inbox_events WHERE id = ?1 AND tenant_id = ?2 AND agent_id = ?3
             AND status = 'claimed' AND claim_generation = ?4 AND batch_id = ?5",
        )?;
        q.bind_text(1, &event.id)?;
        q.bind_text(2, &lease.tenant_id)?;
        q.bind_text(3, &lease.agent_id)?;
        q.bind_i64(4, lease.generation as i64)?;
        q.bind_text(5, &batch.primary.id)?;
        if !q.step_row()? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn command<T: DeserializeOwned>(body: &Value) -> Result<T, RuntimeError> {
    T::deserialize(body).map_err(|e| invalid(&e.to_string()))
}

/// Mirrors the database service's positional arguments and the native store's
/// fenced command types. Live operations never pass through receipt dispatch.
fn dispatch(
    store: &dyn AgentStore,
    method: &str,
    binding: &Binding,
) -> Result<Value, RuntimeError> {
    let b = &binding.body;
    let tenant = binding.tenant_id.as_deref();
    let scope = || tenant.ok_or_else(|| invalid("missing tenant"));
    let now = || b["nowMs"].as_u64().ok_or_else(|| invalid("missing nowMs"));
    let text = |key: &str| {
        b[key]
            .as_str()
            .ok_or_else(|| invalid(&format!("missing {key}")))
    };
    fn reply<T: serde::Serialize>(value: Result<T, RuntimeError>) -> Result<Value, RuntimeError> {
        serde_json::to_value(value?).map_err(codec_error)
    }
    match method {
        "pushInbox" => reply(store.push_inbox(command(b)?)),
        "claimNextWakeup" => reply(store.claim_next_wakeup(command(b)?)),
        "claimNextReadyWakeup" => reply(store.claim_next_ready_wakeup(command(b)?)),
        "ackWakeup" => reply(store.ack_wakeup(command(b)?)),
        "nackWakeup" => reply(store.nack_wakeup(command(b)?)),
        "upsertTimer" => reply(store.upsert_timer(command(b)?)),
        "cancelTimer" => {
            reply(store.cancel_timer(scope()?, text("agentId")?, text("name")?, now()?))
        }
        "cancelFollowup" => {
            reply(store.cancel_followup(scope()?, text("agentId")?, text("name")?, now()?))
        }
        "pollDueTimers" => reply(match tenant {
            Some(t) => store.poll_due_timers_for_tenant(t, now()?),
            None => store.poll_due_timers(now()?),
        }),
        "createRunGroup" => reply(store.create_run_group(command(b)?)),
        "cancelRunGroup" => {
            reply(store.cancel_run_group(scope()?, text("groupId")?, text("reason")?, now()?))
        }
        "createRun" => reply(store.create_run(command(b)?)),
        "commitSuspension" => reply(store.commit_suspension(command(b)?)),
        "pollExpiredSuspensions" => reply(match tenant {
            Some(t) => store.poll_expired_suspensions_for_tenant(t, now()?),
            None => store.poll_expired_suspensions(now()?),
        }),
        "completeRun" => reply(store.complete_run(command(b)?)),
        "finishToolEffect" => reply(store.finish_tool_effect(command(b)?)),
        "enqueueOutbox" => reply(store.enqueue_outbox(command(b)?)),
        "claimDueOutbox" => reply(store.claim_due_outbox(command(b)?)),
        "markOutboxDelivered" => reply(store.mark_outbox_delivered_fenced(command(b)?)),
        "markOutboxFailed" => reply(store.mark_outbox_failed_fenced(command(b)?)),
        "upsertMemory" => reply(store.upsert_memory_fenced(command(b)?)),
        "upsertSkill" => reply(store.upsert_skill(command(b)?)),
        "appendAudit" => reply(store.append_audit(command(b)?)),
        _ => Err(invalid("unsupported receipt method")),
    }
}
