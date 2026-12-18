//! Deterministic projection of a single trusted, ordered goal ledger.
//! Hosts verify contracts, evidence, permissions and signatures before appending.
//! This module has no clock, storage or executor and is also compiled for WASM.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalReplay {
    pub schema: u32,
    pub goal_id: String,
    pub owner: String,
    pub criteria: Vec<String>,
    pub policy: Policy,
    pub events: Vec<Event>,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub require_approval: bool,
    pub budget: Option<u64>,
    pub deadline: Option<u64>,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Event {
    pub id: String,
    pub goal_id: String,
    pub version: u64,
    pub at: u64,
    pub action: Action,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Started {
        criterion: String,
        charge: u64,
    },
    Checked {
        criterion: String,
        charge: u64,
        verdict: Verdict,
        sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
    },
    /// Resources an attempt consumed, settled apart from its verdict. Whatever
    /// happens to the attempt afterwards (park, stop, revocation, a failed
    /// check), consumption already recorded stays in the cumulative usage.
    Metered {
        charge: u64,
        usage: Usage,
    },
    Abandoned {
        criterion: String,
        charge: u64,
    },
    Invalidated {
        criterion: String,
        sha256: String,
    },
    Approved {
        actor: String,
    },
    Revised {
        actor: String,
        policy: Policy,
    },
    Observed {
        actor: String,
        #[serde(rename = "newRound")]
        new_round: bool,
    },
    Blocked,
    Cancelled,
    Tick,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Pass,
    Fail,
    Unknown,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Waiting,
    Blocked,
    AwaitingApproval,
    Accepted,
    Cancelled,
    Expired,
    BudgetExhausted,
}

/// Actual host-reported usage. Admission still charges one attempt at start.
#[derive(Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Usage {
    pub tokens: u64,
    pub tool_calls: u64,
    pub duration_ms: u64,
    pub cost_micros: u64,
}

impl Usage {
    fn add(&mut self, other: &Usage) -> Result<(), &'static str> {
        fn sum(a: u64, b: u64) -> Result<u64, &'static str> {
            a.checked_add(b)
                .filter(|n| *n <= MAX_SAFE)
                .ok_or("usage_overflow")
        }
        self.tokens = sum(self.tokens, other.tokens)?;
        self.tool_calls = sum(self.tool_calls, other.tool_calls)?;
        self.duration_ms = sum(self.duration_ms, other.duration_ms)?;
        self.cost_micros = sum(self.cost_micros, other.cost_micros)?;
        Ok(())
    }
}

/// The fencing version advances on every change. These coordinates distinguish
/// an amended contract from another delivery or a fresh observation of it.
#[derive(Debug, Deserialize, Serialize)]
pub struct Cycle {
    pub revision: u64,
    pub round: u64,
    pub observation: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    pub goal_id: String,
    pub version: u64,
    pub status: Status,
    pub used: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cycle: Option<Cycle>,
    pub remaining: Vec<String>,
    pub passed: BTreeMap<String, String>,
    pub in_flight: BTreeMap<String, u64>,
    pub duplicates: usize,
    pub late: usize,
}

fn valid_policy(policy: &Policy) -> bool {
    policy.budget.unwrap_or_default() <= MAX_SAFE && policy.deadline.unwrap_or_default() <= MAX_SAFE
}

/// The physical charge fences retries, including a second worker taking over
/// the same logical attempt. The host must commit starts before external work.
pub fn replay_goal(log: &GoalReplay) -> Result<Projection, &'static str> {
    fold_goal(log, None)
}

/// Continue a trusted database checkpoint with *newly admitted* events only.
/// The store fences late results, enforces unique sequence numbers and keeps
/// the original log for independent full replay. Never accept a client seed.
pub fn advance_goal(log: &GoalReplay, checkpoint: Projection) -> Result<Projection, &'static str> {
    if checkpoint.goal_id != log.goal_id || checkpoint.version == 0 || checkpoint.used > MAX_SAFE {
        return Err("invalid_checkpoint");
    }
    fold_goal(log, Some(checkpoint))
}

fn fold_goal(log: &GoalReplay, checkpoint: Option<Projection>) -> Result<Projection, &'static str> {
    use Action::*;
    use Status::{Accepted, AwaitingApproval, BudgetExhausted, Expired, Waiting};
    let criteria: HashSet<_> = log.criteria.iter().collect();
    if log.schema != 1
        || log.goal_id.trim().is_empty()
        || log.owner.trim().is_empty()
        || criteria.is_empty()
        || criteria.len() != log.criteria.len()
        || criteria.iter().any(|id| id.trim().is_empty())
        || !valid_policy(&log.policy)
    {
        return Err("invalid_contract");
    }
    let mut policy = &log.policy;
    let mut seen = HashMap::new();
    let mut starts = HashMap::new();
    let mut settled = HashSet::new();
    let mut state = checkpoint.unwrap_or_else(|| Projection {
        goal_id: log.goal_id.clone(),
        version: 1,
        status: Waiting,
        used: 0,
        usage: None,
        cycle: None,
        remaining: Vec::new(),
        passed: BTreeMap::new(),
        in_flight: BTreeMap::new(),
        duplicates: 0,
        late: 0,
    });
    for (criterion, charge) in &state.in_flight {
        starts.insert(*charge, (state.version, criterion.clone()));
    }
    for event in &log.events {
        if event.goal_id != log.goal_id || event.id.trim().is_empty() || event.at > MAX_SAFE {
            return Err("invalid_event");
        }
        if let Some(old) = seen.insert(&event.id, event) {
            if old != event {
                return Err("event_conflict");
            }
            state.duplicates += 1;
            continue;
        }
        if event.version == 0 || event.version > state.version {
            return Err("invalid_version");
        }
        let stale = event.version < state.version;
        if stale
            && !matches!(
                event.action,
                Checked { .. } | Metered { .. } | Approved { .. }
            )
        {
            return Err("stale_version");
        }
        if !matches!(state.status, Accepted | Status::Cancelled | Expired)
            && policy.deadline.is_some_and(|d| event.at >= d)
        {
            state.status = Expired;
            state.in_flight.clear();
        }
        let closed = matches!(state.status, Accepted | Status::Cancelled | Expired);
        match &event.action {
            Tick => continue,
            Checked {
                criterion,
                charge,
                verdict,
                sha256,
                usage,
            } => {
                if starts.get(charge) != Some(&(event.version, criterion.clone()))
                    || !settled.insert(*charge)
                {
                    return Err("invalid_result");
                }
                if sha256.len() != 64
                    || !sha256
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                {
                    return Err("invalid_digest");
                }
                // Late work can consume resources without changing acceptance.
                if let Some(delta) = usage {
                    state.usage.get_or_insert_default().add(delta)?;
                }
                if stale || closed || state.in_flight.get(criterion) != Some(charge) {
                    state.late += 1;
                    continue;
                }
                state.in_flight.remove(criterion);
                if *verdict == Verdict::Pass {
                    state.passed.insert(criterion.clone(), sha256.clone());
                    if state.passed.len() == criteria.len() {
                        state.status = if policy.require_approval {
                            AwaitingApproval
                        } else {
                            Accepted
                        };
                    }
                }
            }
            // Consumption never changes progress, so it is admitted in any status
            // and under any earlier version, but only for a charge that was started.
            Metered { charge, usage } => {
                if *charge == 0 || *charge > state.used {
                    return Err("invalid_meter");
                }
                state.usage.get_or_insert_default().add(usage)?;
            }
            Approved { .. } if stale || closed => state.late += 1,
            Revised { actor, .. } | Observed { actor, .. } => {
                if matches!(state.status, Status::Cancelled | Expired)
                    || actor != &log.owner
                    || policy.deadline.is_some_and(|d| event.at >= d)
                {
                    return Err("invalid_revision");
                }
                if let Revised {
                    policy: replacement,
                    ..
                } = &event.action
                {
                    if !valid_policy(replacement) {
                        return Err("invalid_revision");
                    }
                    policy = replacement;
                    if let Some(cycle) = state.cycle.as_mut() {
                        cycle.revision += 1;
                        cycle.round = 1;
                        cycle.observation = 1;
                    }
                } else {
                    if state.status == Status::Blocked
                        || policy.budget.is_some_and(|b| state.used >= b)
                    {
                        return Err("invalid_observation");
                    }
                    let cycle = state.cycle.get_or_insert(Cycle {
                        revision: state.version,
                        round: 1,
                        observation: 1,
                    });
                    if matches!(
                        event.action,
                        Observed {
                            new_round: true,
                            ..
                        }
                    ) {
                        cycle.round += 1;
                        cycle.observation = 1;
                    } else {
                        cycle.observation += 1;
                    }
                }
                state.version += 1;
                state.passed.clear();
                state.in_flight.clear();
                state.status = if policy.deadline.is_some_and(|d| event.at >= d) {
                    Expired
                } else {
                    Waiting
                };
            }
            _ if closed => return Err("closed_goal"),
            Cancelled => {
                state.status = Status::Cancelled;
                state.in_flight.clear();
            }
            _ if state.status == Status::Blocked => return Err("blocked_goal"),
            Started { criterion, charge } => {
                if !criteria.contains(criterion)
                    || state.passed.contains_key(criterion)
                    || *charge != state.used + 1
                    || policy.budget.is_some_and(|b| *charge > b)
                {
                    return Err("invalid_start");
                }
                state.used = *charge;
                starts.insert(*charge, (event.version, criterion.clone()));
                state.in_flight.insert(criterion.clone(), *charge);
            }
            Abandoned { criterion, charge } => {
                if state.in_flight.remove(criterion) != Some(*charge) {
                    return Err("invalid_abandon");
                }
            }
            Invalidated { criterion, sha256 } => {
                if state.passed.get(criterion) != Some(sha256) {
                    return Err("invalid_invalidation");
                }
                state.passed.remove(criterion);
                state.status = Waiting;
            }
            Approved { actor } => {
                if actor != &log.owner || state.status != AwaitingApproval {
                    return Err("invalid_approval");
                }
                state.status = Accepted;
            }
            Blocked => {
                if !matches!(state.status, Waiting | BudgetExhausted) {
                    return Err("invalid_block");
                }
                // The host alone knows which failures need a new contract.
                state.status = Status::Blocked;
                state.in_flight.clear();
            }
        }
    }
    state.remaining = log
        .criteria
        .iter()
        .filter(|id| !state.passed.contains_key(*id))
        .cloned()
        .collect();
    if matches!(state.status, Waiting | Status::Blocked)
        && state.in_flight.is_empty()
        && policy.budget.is_some_and(|b| state.used >= b)
    {
        state.status = BudgetExhausted;
    }
    Ok(state)
}

/// Identical error codes at every FFI boundary, independent of serde diagnostics.
pub fn replay_goal_json(input: &str) -> Result<String, &'static str> {
    let log = serde_json::from_str(input).map_err(|_| "invalid_input")?;
    serde_json::to_string(&replay_goal(&log)?).map_err(|_| "serialization_failed")
}
