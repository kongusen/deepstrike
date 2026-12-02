//! DeepStrike v0.3.0 thin Rust SDK over `ds-kernel` + `ds-runtime`.

pub mod driver;
pub mod error;
pub mod facade;
pub mod provider;
pub mod security;
pub mod tool;
pub mod worker;

pub use driver::{DriveMode, DriveRunContext, NowFn, RunOutcome, drive_run};
pub use ds_kernel;
pub use ds_runtime;
pub use error::SdkError;
pub use facade::{
    AgentRuntime, AgentSpec, LocalStorage, MountedAgent, RunAgentOptions, open_local_storage,
    run_agent,
};
pub use provider::{
    AnthropicProvider, LlmProvider, OpenAiProvider, ReplayProvider, ReplayTurn,
    normalize_provider_turn, normalize_provider_turn_json,
};
pub use security::{
    RiskClassification, RiskClassifier, RiskClassifierInput, RuleRiskClassifier,
    build_isolated_env,
};
pub use tool::{
    SideEffect, ToolContext, ToolDef, ToolRegistry, TrustTier, create_always_on_tools, fn_tool,
    format_tool_output_with_blob,
};
pub use worker::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, DeliverFn, DurableFlowContext, DurableStepOutput,
    ShouldWakeFn, TickReport, durable_flow,
};
