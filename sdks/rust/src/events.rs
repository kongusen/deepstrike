use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::provider::ProviderDelta;
use crate::tool::SideEffect;

/// Lineage metadata attached to child run events (`RunEvent::ChildEvent`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunLineage {
    pub group_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_call_id: Option<String>,
    pub depth: u32,
    pub agent_id: String,
}

/// What a run reports through `on_event`. New kinds of event may be added in minor releases,
/// so a `match` on it needs a `_` arm.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[non_exhaustive]
pub enum RunEvent {
    RunStarted {
        tenant_id: String,
        agent_id: String,
        run_id: String,
        ts_ms: u64,
    },
    ProviderReplayed {
        run_id: String,
        turn: u32,
        effect_id: String,
        digest: String,
        ts_ms: u64,
    },
    ProviderCalled {
        run_id: String,
        turn: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempts: Option<u32>,
        /// Estimated input charged for all ambiguous earlier sends of this turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        estimated_retry_tokens: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effect_id: Option<String>,
        ts_ms: u64,
    },
    /// A piece of the provider's output while it streams. Sent only when the run has an
    /// `on_event` callback and the provider streams (see `LlmProvider::complete_streaming`).
    ProviderDelta {
        run_id: String,
        turn: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effect_id: Option<String>,
        delta: ProviderDelta,
        ts_ms: u64,
    },
    ProviderResult {
        run_id: String,
        turn: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effect_id: Option<String>,
        tool_call_count: usize,
        input_tokens: Option<u32>,
        output_tokens: Option<u32>,
        /// Prompt tokens served from the provider's cache, when it reports them.
        #[serde(default)]
        cache_read_tokens: Option<u32>,
        /// Prompt tokens written to the provider's cache, when it reports them.
        #[serde(default)]
        cache_write_tokens: Option<u32>,
        ts_ms: u64,
    },
    ToolStart {
        run_id: String,
        call_id: String,
        tool_name: String,
        side_effect: SideEffect,
        ts_ms: u64,
    },
    ToolEnd {
        run_id: String,
        call_id: String,
        tool_name: String,
        is_error: bool,
        duration_ms: u64,
        effect_outcome: Option<String>,
        ts_ms: u64,
    },
    ResourceOpStart {
        run_id: String,
        call_id: String,
        op: String,
        ts_ms: u64,
    },
    ResourceOpEnd {
        run_id: String,
        call_id: String,
        op: String,
        is_error: bool,
        duration_ms: u64,
        ts_ms: u64,
    },
    Suspended {
        run_id: String,
        suspension_id: String,
        kind: String,
        ts_ms: u64,
    },
    KernelObservation {
        run_id: String,
        observation: Value,
        ts_ms: u64,
    },
    RunFinished {
        run_id: String,
        status: String,
        reason: Option<String>,
        ts_ms: u64,
    },
    ChildEvent {
        lineage: RunLineage,
        event: Box<RunEvent>,
    },
}

pub type EventCallback = Arc<dyn Fn(RunEvent) + Send + Sync>;
