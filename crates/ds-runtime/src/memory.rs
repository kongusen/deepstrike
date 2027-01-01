//! Model proposals and the write checks shared by the SQLite and PostgreSQL stores.
//! The host runs approval callbacks. The store observes the current row under lock.

use serde::{Deserialize, Serialize};

use ds_kernel::MemoryIndexEntry;

use crate::{MemorySlot, RuntimeError, UpsertMemoryCmd};

/// Keep the old command usable by applications. Delegated drivers additionally
/// prove ownership, independently of the lease stored on their child run.
#[derive(Debug, Deserialize)]
pub struct Write {
    #[serde(flatten)]
    pub cmd: UpsertMemoryCmd,
    pub owner_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Decision {
    pub accepted: bool,
    pub persist: Option<bool>,
    pub record_id: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ProposalPlan {
    pub accepted: bool,
    pub persist: bool,
    pub record_id: String,
    pub message: String,
}

pub fn proposal(tainted: bool, decision: Option<Decision>) -> ProposalPlan {
    let d = decision.unwrap_or_else(|| Decision {
        accepted: !tainted,
        persist: None,
        record_id: None,
        message: tainted.then(|| "memory writes are blocked for tainted runs".into()),
    });
    // An external receipt defaults to no local write. A handler may explicitly
    // request both. Rejection always wins, even when persist is set.
    let persist = d.accepted && d.persist.unwrap_or(d.record_id.is_none());
    ProposalPlan {
        accepted: d.accepted,
        persist,
        record_id: d.record_id.unwrap_or_default(),
        message: d.message.unwrap_or_else(|| {
            if persist {
                "memory persisted"
            } else if d.accepted {
                "memory proposal accepted"
            } else {
                "memory proposal rejected"
            }
            .into()
        }),
    }
}

/// Index ids of shared documents carry this prefix, because shared and local ids often collide.
pub const SHARED_ID_PREFIX: &str = "shared:";

/// Where a `memory_read` by id may look. The model never names the shared agent.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum ReadScope {
    Local { id: String },
    Shared { id: String },
    Denied,
}

/// A run can open a shared document only if its own index listed it.
pub fn read_scope(record_id: &str, index: &[MemoryIndexEntry]) -> ReadScope {
    match record_id.strip_prefix(SHARED_ID_PREFIX) {
        None => ReadScope::Local {
            id: record_id.into(),
        },
        Some(id) if index.iter().any(|entry| entry.id == record_id) => {
            ReadScope::Shared { id: id.into() }
        }
        Some(_) => ReadScope::Denied,
    }
}

#[derive(Debug, Deserialize)]
pub struct WriteCheck {
    pub model: bool,
    pub slot: MemorySlot,
    pub pinned: bool,
    pub current_pinned: bool,
    pub current_updated_by: Option<String>,
    pub current_revision: Option<u64>,
    pub expected_revision: Option<u64>,
}

impl WriteCheck {
    pub fn validate(self) -> Result<(), RuntimeError> {
        if self.model {
            if !matches!(self.slot, MemorySlot::Preferences | MemorySlot::ActiveTasks) {
                return Err(RuntimeError::ReadOnlySlot(format!(
                    "slot '{}' is read-only to the model",
                    self.slot.as_str()
                )));
            }
            if self.pinned {
                return Err(RuntimeError::ReadOnlySlot(
                    "model cannot set pinned=true on memory documents".into(),
                ));
            }
            if self.current_pinned {
                return Err(RuntimeError::ReadOnlySlot(
                    "model cannot overwrite pinned memory documents".into(),
                ));
            }
            if self.current_updated_by.as_deref() == Some("system") {
                return Err(RuntimeError::ReadOnlySlot(
                    "model cannot overwrite system memory documents".into(),
                ));
            }
        }
        if let Some(expected) = self.expected_revision {
            match self.current_revision {
                Some(cur) if cur != expected => {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "expected revision {expected}, found {cur}"
                    )));
                }
                None if expected != 0 => {
                    return Err(RuntimeError::RevisionConflict(format!(
                        "expected revision {expected}, document does not exist"
                    )));
                }
                _ => {}
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request<'a> {
    Proposal {
        tainted: bool,
        decision: Option<Decision>,
    },
    Write(WriteCheck),
    Read {
        record_id: String,
        #[serde(default)]
        memory_index: Vec<MemoryIndexEntry>,
    },
    Rank {
        query: String,
        top_k: usize,
        #[serde(borrow)]
        documents: Vec<crate::memory_search::SearchDoc<'a>>,
    },
    SearchView {
        query: String,
        hits: Vec<crate::memory_search::Hit>,
    },
}

pub fn plan_json(input: &str) -> Result<String, serde_json::Error> {
    use serde_json::json;
    match serde_json::from_str(input)? {
        Request::Proposal { tainted, decision } => {
            serde_json::to_string(&proposal(tainted, decision))
        }
        Request::Read {
            record_id,
            memory_index,
        } => serde_json::to_string(&read_scope(&record_id, &memory_index)),
        Request::Rank {
            query,
            top_k,
            documents,
        } => serde_json::to_string(&crate::memory_search::rank(&documents, &query, top_k)),
        Request::SearchView { query, hits } => {
            serde_json::to_string(&crate::memory_search::model_view(hits, &query))
        }
        Request::Write(check) => {
            let result = match check.validate() {
                Ok(()) => json!({}),
                Err(RuntimeError::ReadOnlySlot(detail)) => json!({"read_only": detail}),
                Err(RuntimeError::RevisionConflict(detail)) => json!({"conflict": detail}),
                Err(other) => return Err(serde::de::Error::custom(other)),
            };
            serde_json::to_string(&result)
        }
    }
}

#[test]
fn memory_plans_match_shared_cases() {
    use serde_json::Value;
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/memory_plan_cases.json")).unwrap();
    for case in cases {
        let output = plan_json(&case["input"].to_string()).unwrap();
        let actual: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(actual, case["expected"], "{}", case["name"]);
    }
}
