//! What a run writes to its Store so that another process can continue it, and when it must be
//! written first. Drivers read the kernel, call the Store and drain children. They pass facts in
//! and write the returned command, so the marks inside a snapshot have one author.
//!
//! JSON callers keep the snapshot on their side: it can be large, and only its
//! `config.host_metadata` changes.

use ds_kernel::{KernelSnapshot, SuspensionKind};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::model::{self, Attempt, Receipt};
use crate::{
    CommitSuspensionCmd, LeaseToken, PushInboxCmd, RuntimeError, SaveRunCheckpointCmd, child_wait,
    host_plan,
};

const TRIGGER_TRUST: &str = "trigger_trust";
const UNTRUSTED: &str = "untrusted_external";
const ARCHIVED: &str = "decision_archive";
const MODEL_CURSOR: &str = "model_cursor";
const APPROVAL_CLAIM: &str = "approval_claim";
const DELEGATION_CURSOR: &str = "delegation_cursor";
const DELEGATION_PENDING: &str = "delegation_pending";
const DEFAULT_APPROVAL_CHANNEL: &str = "approval_ui";

/// The run a command belongs to, and the authority it is written under: a worker's lease or, for
/// a delegated run, the coordinator that owns it.
#[derive(Debug, Clone, Deserialize)]
pub struct Writer {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    #[serde(default)]
    pub lease: Option<LeaseToken>,
    #[serde(default)]
    pub owner_id: Option<String>,
}

/// Delegation state that has no Store row yet: the last notice the parent saw, and background
/// requests still waiting for their first execution permit.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Delegations {
    #[serde(default)]
    pub delegation_cursor: Option<u64>,
    #[serde(default)]
    pub delegation_pending: Vec<Value>,
}

/// Host facts the kernel does not keep, saved inside the snapshot for whoever continues the run.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Marks {
    #[serde(default)]
    pub trigger_trust: Option<String>,
    #[serde(default)]
    pub archived: bool,
    /// Digest of the last model response the run applied.
    #[serde(default)]
    pub model_cursor: Option<String>,
    #[serde(default)]
    pub delegations: Option<Delegations>,
}

/// The model request a checkpoint is saved for. It is one or the other, never both.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelMark {
    /// About to be sent, or prepared but not sent.
    Attempt(Box<Attempt>),
    /// Answered, but not yet applied to the kernel.
    Receipt(Box<Receipt>),
}

fn entries(metadata: &mut Option<Value>) -> Result<&mut Map<String, Value>, RuntimeError> {
    metadata
        .get_or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| RuntimeError::InvalidInput("invalid host_metadata".into()))
}

impl Delegations {
    pub(crate) fn mark(&self, metadata: &mut Option<Value>) -> Result<(), RuntimeError> {
        if let Some(cursor) = self.delegation_cursor {
            entries(metadata)?.insert(DELEGATION_CURSOR.into(), json!(cursor));
        }
        if self.delegation_pending.is_empty() {
            // A request from an earlier checkpoint has a row by now, or was cancelled.
            drop_pending(metadata);
        } else {
            entries(metadata)?.insert(DELEGATION_PENDING.into(), json!(self.delegation_pending));
        }
        Ok(())
    }
}

fn drop_pending(metadata: &mut Option<Value>) {
    if let Some(Value::Object(m)) = metadata {
        m.remove(DELEGATION_PENDING);
    }
}

impl Marks {
    fn mark(&self, metadata: &mut Option<Value>) -> Result<(), RuntimeError> {
        if self.trigger_trust.as_deref() == Some(UNTRUSTED) {
            entries(metadata)?.insert(TRIGGER_TRUST.into(), json!(UNTRUSTED));
        }
        if self.archived {
            entries(metadata)?.insert(ARCHIVED.into(), json!(true));
        }
        if let Some(cursor) = &self.model_cursor {
            entries(metadata)?.insert(MODEL_CURSOR.into(), json!(cursor));
        }
        if let Some(delegations) = &self.delegations {
            delegations.mark(metadata)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenMode {
    Start,
    Resume,
    Checkpoint,
}

/// What a run may rely on when a driver picks it up.
#[derive(Debug, Clone, Serialize)]
pub struct Opened {
    /// An interrupted run is retried, so its model requests and responses are saved.
    pub durable: bool,
    /// The resumed approval is still to be consumed: save before anything else happens.
    pub claim_approval: bool,
    pub model_cursor: Option<String>,
    /// A response that was saved but not applied. Apply it instead of asking the model again.
    pub replay: Option<Receipt>,
    /// A request that may have been sent. Its response was never saved.
    pub pending: Option<Attempt>,
    /// Metadata to restore the kernel with. The request marks are taken out, so that a later
    /// checkpoint or suspension cannot carry a consumed one.
    pub host_metadata: Option<Value>,
}

pub fn open(
    mode: OpenMode,
    stored: bool,
    leased: bool,
    durable_child: bool,
    mut host_metadata: Option<Value>,
) -> Result<Opened, RuntimeError> {
    let durable = stored && (leased || durable_child);
    let mut opened = Opened {
        durable,
        claim_approval: false,
        model_cursor: None,
        replay: None,
        pending: None,
        host_metadata: None,
    };
    if mode != OpenMode::Start {
        if mode == OpenMode::Checkpoint {
            model::check_attempt(host_metadata.as_ref())?;
        }
        if let Some(Value::Object(m)) = &mut host_metadata {
            opened.model_cursor = m
                .get(MODEL_CURSOR)
                .and_then(Value::as_str)
                .map(str::to_owned);
            if mode == OpenMode::Checkpoint {
                let invalid = |e: serde_json::Error| RuntimeError::InvalidInput(e.to_string());
                opened.replay = m
                    .remove(model::RECEIPT)
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(invalid)?;
                opened.pending = m
                    .remove(model::ATTEMPT)
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(invalid)?;
            } else {
                opened.claim_approval = stored && leased && m.contains_key(APPROVAL_CLAIM);
            }
        }
    }
    opened.host_metadata = host_metadata;
    Ok(opened)
}

/// Whether to save a checkpoint before dispatching the effects of a step.
///
/// The runtime retries an interrupted run only if it is leased or a durable child. Saved, the
/// retry re-issues the same calls. Otherwise it would ask the model again, which names its calls
/// anew, and the tool-effect journal recognises a call only by its id.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Dispatch {
    pub stored: bool,
    pub leased: bool,
    pub durable_child: bool,
    pub durable_delegations: bool,
    /// The resumed approval has not been consumed yet, see [`Opened::claim_approval`].
    #[serde(default)]
    pub claim_approval: bool,
    /// The step is a model request. Nothing is lost before it is sent, and the send saves itself.
    #[serde(default)]
    pub provider_call: bool,
}

impl Dispatch {
    /// `calls` holds each tool name and whether the tool is irreversible.
    pub fn saves_first<'a>(self, mut calls: impl Iterator<Item = (&'a str, bool)>) -> bool {
        if !self.stored {
            return false;
        }
        if self.claim_approval || self.provider_call {
            return self.claim_approval;
        }
        // A durable child can change processes between any two effects. A leased parent must pin
        // the whole batch before the first child is admitted.
        self.durable_child
            || self.leased
                && calls.any(|(name, irreversible)| {
                    irreversible
                        || self.durable_delegations
                            && matches!(name, "spawn_agent" | "send_to_agent" | "wait_agents")
                })
    }
}

/// A checkpoint before its snapshot is attached.
#[derive(Debug, Clone, Deserialize)]
pub struct Checkpoint {
    pub writer: Writer,
    pub tainted: bool,
    #[serde(default)]
    pub marks: Marks,
    #[serde(default)]
    pub model: Option<ModelMark>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckpointFields {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub tainted: bool,
    pub lease: Option<LeaseToken>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub now_ms: u64,
}

impl Checkpoint {
    /// The command without its snapshot, and the metadata that snapshot must carry.
    pub fn plan(
        self,
        mut host_metadata: Option<Value>,
    ) -> Result<(CheckpointFields, Option<Value>), RuntimeError> {
        self.marks.mark(&mut host_metadata)?;
        if let Some(mark) = &self.model {
            let (key, value) = match mark {
                ModelMark::Attempt(attempt) => (model::ATTEMPT, json!(attempt)),
                ModelMark::Receipt(receipt) => (model::RECEIPT, json!(receipt)),
            };
            entries(&mut host_metadata)?.insert(key.into(), value);
        }
        let w = self.writer;
        Ok((
            CheckpointFields {
                tenant_id: w.tenant_id,
                run_id: w.run_id,
                agent_id: w.agent_id,
                tainted: self.tainted,
                lease: w.lease,
                owner_id: w.owner_id,
                now_ms: self.now_ms,
            },
            host_metadata,
        ))
    }

    pub fn command(
        self,
        mut snapshot: KernelSnapshot,
    ) -> Result<SaveRunCheckpointCmd, RuntimeError> {
        let (f, metadata) = self.plan(snapshot.config.host_metadata.take())?;
        snapshot.config.host_metadata = metadata;
        Ok(SaveRunCheckpointCmd {
            owner_id: f.owner_id,
            tenant_id: f.tenant_id,
            run_id: f.run_id,
            agent_id: f.agent_id,
            tainted: f.tainted,
            snapshot,
            lease: f.lease,
            now_ms: f.now_ms,
        })
    }
}

/// Whether this suspension hands the run's children to the next lease instead of draining them.
/// A driver must know before it commits. Without a lease nobody would ever wake the run again.
pub fn hands_off(kind: &SuspensionKind, stored: bool, leased: bool) -> Result<bool, RuntimeError> {
    let managed = stored && child_wait::managed(kind);
    if managed && !leased {
        return Err(RuntimeError::InvalidInput("unleased_child_wait".into()));
    }
    Ok(managed)
}

/// A suspension before its snapshot is attached.
#[derive(Debug, Clone, Deserialize)]
pub struct Suspension {
    pub writer: Writer,
    pub stored: bool,
    pub suspension_id: String,
    pub kind: SuspensionKind,
    #[serde(default)]
    pub expires_at_ms: Option<u64>,
    #[serde(default)]
    pub acked_inbox_ids: Vec<String>,
    #[serde(default)]
    pub approval_channel: Option<String>,
    pub tainted: bool,
    #[serde(default)]
    pub marks: Marks,
    pub now_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SuspensionFields {
    pub tenant_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub lease: Option<LeaseToken>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    pub suspension_id: String,
    pub kind: SuspensionKind,
    pub expires_at_ms: Option<u64>,
    pub acked_inbox_ids: Vec<String>,
    pub approval_channel: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub follow_up_inbox_events: Vec<PushInboxCmd>,
    pub tainted: bool,
    pub now_ms: u64,
}

impl Suspension {
    /// The command without its snapshot, and the metadata that snapshot must carry.
    pub fn plan(
        self,
        mut host_metadata: Option<Value>,
    ) -> Result<(SuspensionFields, Option<Value>), RuntimeError> {
        let w = self.writer;
        let handoff = hands_off(&self.kind, self.stored, w.lease.is_some())?;
        self.marks.mark(&mut host_metadata)?;
        let follow_up_inbox_events = if handoff {
            vec![child_wait::dispatch(
                &w.tenant_id,
                &w.agent_id,
                &w.run_id,
                &self.suspension_id,
                self.now_ms,
            )]
        } else {
            // The children were drained. A request nobody admitted must not come back.
            drop_pending(&mut host_metadata);
            host_plan::build_suspension_follow_up_inbox_events(
                &w.tenant_id,
                &self.suspension_id,
                &self.kind,
                self.tainted,
                self.now_ms,
            )
        };
        Ok((
            SuspensionFields {
                tenant_id: w.tenant_id,
                run_id: w.run_id,
                agent_id: w.agent_id,
                lease: w.lease,
                owner_id: w.owner_id,
                suspension_id: self.suspension_id,
                kind: self.kind,
                expires_at_ms: self.expires_at_ms,
                acked_inbox_ids: self.acked_inbox_ids,
                approval_channel: self
                    .approval_channel
                    .unwrap_or_else(|| DEFAULT_APPROVAL_CHANNEL.into()),
                follow_up_inbox_events,
                tainted: self.tainted,
                now_ms: self.now_ms,
            },
            host_metadata,
        ))
    }

    pub fn command(
        self,
        mut snapshot: KernelSnapshot,
    ) -> Result<CommitSuspensionCmd, RuntimeError> {
        let (f, metadata) = self.plan(snapshot.config.host_metadata.take())?;
        snapshot.config.host_metadata = metadata;
        Ok(CommitSuspensionCmd {
            owner_id: f.owner_id,
            tenant_id: f.tenant_id,
            run_id: f.run_id,
            agent_id: f.agent_id,
            lease: f.lease,
            suspension_id: f.suspension_id,
            kind: f.kind,
            expires_at_ms: f.expires_at_ms,
            snapshot,
            acked_inbox_ids: f.acked_inbox_ids,
            approval_channel: Some(f.approval_channel),
            follow_up_inbox_events: f.follow_up_inbox_events,
            tainted: f.tainted,
            now_ms: f.now_ms,
        })
    }
}
