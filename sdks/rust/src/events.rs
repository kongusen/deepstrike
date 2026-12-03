use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::tool::SideEffect;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RunEvent {
    RunStarted {
        tenant_id: String,
        agent_id: String,
        run_id: String,
        ts_ms: u64,
    },
    ProviderCalled {
        run_id: String,
        turn: u32,
        ts_ms: u64,
    },
    ProviderResult {
        run_id: String,
        turn: u32,
        tool_call_count: usize,
        input_tokens: Option<u32>,
        output_tokens: Option<u32>,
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
}

pub type EventCallback = Arc<dyn Fn(RunEvent) + Send + Sync>;
