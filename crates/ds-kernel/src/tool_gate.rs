//! Host-side tool dispatch decisions, shared by every SDK.
//!
//! The kernel authorizes calls by name. Only the host knows what a tool does (its trust tier and
//! side effect), so the host passes those facts in and gets back what to do with each call. These
//! are pure functions: SDKs run the tool, the classifier and the journal, and decide nothing.
//!
//! Every unknown fails closed. A missing or unrecognized side effect counts as irreversible, a
//! missing or unrecognized trust tier as untrusted, and any verdict but `allow` as a deferral.

use serde::{Deserialize, Serialize};

use crate::abi::{ToolErrorKind, ToolResultEnvelope};

/// What the host knows about a registered tool.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ToolFacts {
    #[serde(default)]
    pub trust_tier: Option<String>,
    #[serde(default)]
    pub side_effect: Option<String>,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub taint_guard_exempt: bool,
}

impl ToolFacts {
    /// The result is untrusted content, so it taints the run (INV-11).
    pub fn taints(&self) -> bool {
        !matches!(
            self.trust_tier.as_deref(),
            Some("host_trusted" | "sandboxed")
        )
    }

    pub fn irreversible(&self) -> bool {
        !matches!(
            self.side_effect.as_deref(),
            Some("read_only" | "write_reversible")
        )
    }
}

/// One authorized call, without its arguments: no decision here depends on them.
#[derive(Debug, Clone, Deserialize)]
pub struct GateCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub requires_risk_check: bool,
    #[serde(default)]
    pub human_approved: bool,
    /// `None` when the host has no tool of that name.
    #[serde(default)]
    pub tool: Option<ToolFacts>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GateBatch {
    /// The run is tainted when the batch starts.
    pub tainted: bool,
    /// The host switched the taint guard off.
    #[serde(default)]
    pub guard_off: bool,
    /// The host has a risk classifier.
    #[serde(default)]
    pub classifier: bool,
    /// The host has a store, so irreversible effects are journaled.
    #[serde(default)]
    pub store: bool,
    pub calls: Vec<GateCall>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum GateAction {
    /// Do not run the tool; `result` answers the call.
    Settle {
        result: ToolResultEnvelope,
    },
    /// Ask the risk classifier, then pass its answer to [`classified`].
    Classify,
    Execute,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CallGate {
    #[serde(flatten)]
    pub action: GateAction,
    /// Answer with this instead of running the tool if the run is found tainted later, while the
    /// host was waiting for a permit or for the journal.
    pub if_tainted: Option<ToolResultEnvelope>,
    /// Running the tool taints the run, whether it succeeds or fails.
    pub taints: bool,
    pub irreversible: bool,
    /// Record the intent before running the tool and its receipt afterwards.
    pub journal: bool,
}

/// Decide a whole batch at once. A run tainted at batch start taints every call, and an untrusted
/// call taints the calls batched with it, whose results would share a context with its output.
pub fn plan_batch(batch: &GateBatch) -> Vec<CallGate> {
    let taints = |c: &GateCall| c.tool.as_ref().is_some_and(ToolFacts::taints);
    let untrusted = batch.calls.iter().filter(|c| taints(c)).count();
    batch
        .calls
        .iter()
        .map(|call| {
            let Some(tool) = &call.tool else {
                return CallGate {
                    action: GateAction::Settle {
                        result: recoverable(
                            &call.id,
                            format!("Tool '{}' is not registered in ToolRegistry", call.name),
                        ),
                    },
                    if_tainted: None,
                    taints: false,
                    irreversible: false,
                    journal: false,
                };
            };
            let if_tainted = (!batch.guard_off)
                .then(|| taint_deferral(call, tool))
                .flatten();
            let tainted = batch.tainted || untrusted > usize::from(tool.taints());
            let action = match &if_tainted {
                Some(result) if tainted => GateAction::Settle {
                    result: result.clone(),
                },
                _ if !call.requires_risk_check => GateAction::Execute,
                _ if batch.classifier => GateAction::Classify,
                _ => GateAction::Settle {
                    result: deferred(
                        &call.id,
                        "auto_or_defer policy requires a risk classifier (fail-closed)".into(),
                        Some("missing_classifier".into()),
                    ),
                },
            };
            CallGate {
                action,
                if_tainted,
                taints: tool.taints(),
                irreversible: tool.irreversible(),
                journal: batch.store && tool.irreversible(),
            }
        })
        .collect()
}

/// The guard is a floor under every governance verdict, `auto_or_defer` included: a classifier may
/// tighten it but never loosen it. Only the kernel-marked dispatch of a call a human approved
/// passes; a later call reusing that id does not.
fn taint_deferral(call: &GateCall, tool: &ToolFacts) -> Option<ToolResultEnvelope> {
    if tool.taint_guard_exempt || call.human_approved {
        return None;
    }
    let (what, hint) = if tool.irreversible() {
        ("has an irreversible effect", "tainted_irreversible_write")
    } else if tool.sensitive {
        ("reads sensitive data", "tainted_sensitive_read")
    } else {
        return None;
    };
    Some(deferred(
        &call.id,
        format!(
            "Tool '{}' {what} and this run has processed untrusted content; human approval required",
            call.name
        ),
        Some(hint.into()),
    ))
}

/// What came back from the host's risk classifier.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Classified {
    Verdict {
        #[serde(default)]
        decision: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        risk_hint: Option<String>,
    },
    Timeout,
    Error {
        message: String,
    },
}

/// `None` lets the call run; otherwise the deferral that answers it.
pub fn classified(call_id: &str, answer: Classified) -> Option<ToolResultEnvelope> {
    let (reason, hint) = match answer {
        Classified::Verdict {
            decision: Some(decision),
            ..
        } if decision == "allow" => return None,
        Classified::Verdict {
            reason, risk_hint, ..
        } => (
            reason.unwrap_or_else(|| "deferred by risk classifier".into()),
            risk_hint,
        ),
        Classified::Timeout => (
            "risk classifier timeout (fail-closed)".into(),
            Some("classifier_timeout".into()),
        ),
        Classified::Error { message } => (
            format!("risk classifier error (fail-closed): {message}"),
            Some("classifier_error".into()),
        ),
    };
    Some(deferred(call_id, reason, hint))
}

/// The tool overran its limit. A journaled effect may still have happened.
pub fn timed_out(
    call_id: &str,
    tool_name: &str,
    timeout_ms: u64,
    journal: bool,
) -> ToolResultEnvelope {
    recoverable(
        call_id,
        if journal {
            format!(
                "[EFFECT_OUTCOME_UNKNOWN] Tool '{tool_name}' timed out after {timeout_ms}ms; irreversible outcome is unknown."
            )
        } else {
            format!("Tool '{tool_name}' timed out after {timeout_ms}ms")
        },
    )
}

/// The journal holds an intent without a receipt: an earlier attempt may have had its effect.
pub fn in_flight(call_id: &str, tool_name: &str, started_at_ms: u64) -> ToolResultEnvelope {
    recoverable(
        call_id,
        format!(
            "[EFFECT_OUTCOME_UNKNOWN] Tool '{tool_name}' (call_id={call_id}, started_at_ms={started_at_ms}) was already started in an earlier attempt that crashed or timed out before recording completion. Do not retry irreversible actions without verifying external state first."
        ),
    )
}

fn recoverable(call_id: &str, content: String) -> ToolResultEnvelope {
    ToolResultEnvelope::Inline {
        call_id: call_id.into(),
        content,
        is_error: true,
        error_kind: Some(ToolErrorKind::Recoverable),
        attachments: Vec::new(),
    }
}

fn deferred(call_id: &str, reason: String, risk_hint: Option<String>) -> ToolResultEnvelope {
    ToolResultEnvelope::DeferRequested {
        call_id: call_id.into(),
        reason,
        risk_hint,
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Batch(GateBatch),
    Classified {
        call_id: String,
        #[serde(flatten)]
        answer: Classified,
    },
    TimedOut {
        call_id: String,
        tool_name: String,
        timeout_ms: u64,
        journal: bool,
    },
    InFlight {
        call_id: String,
        tool_name: String,
        started_at_ms: u64,
    },
}

/// The JSON entry point the language bindings expose.
pub fn plan_json(input: &str) -> Result<String, serde_json::Error> {
    match serde_json::from_str(input)? {
        Request::Batch(batch) => serde_json::to_string(&plan_batch(&batch)),
        Request::Classified { call_id, answer } => {
            serde_json::to_string(&classified(&call_id, answer))
        }
        Request::TimedOut {
            call_id,
            tool_name,
            timeout_ms,
            journal,
        } => serde_json::to_string(&timed_out(&call_id, &tool_name, timeout_ms, journal)),
        Request::InFlight {
            call_id,
            tool_name,
            started_at_ms,
        } => serde_json::to_string(&in_flight(&call_id, &tool_name, started_at_ms)),
    }
}
