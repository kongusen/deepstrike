//! DeepStrike v0.3.5 thin Rust SDK over `ds-kernel` + `ds-runtime`.

mod archive;
pub mod attachments;
pub mod driver;
pub mod error;
pub mod events;
pub mod facade;
pub mod provider;
pub mod provider_error;
pub mod security;
pub mod subagents;
pub mod tool;
pub mod worker;

pub use archive::replay_stored_decisions;
pub use attachments::{
    CHILD_RUNS_PENDING_BRAND, TOOL_RESULT_BRAND, attachment, child_runs_pending,
    child_runs_pending_with_metadata, tool_result,
};
pub use driver::{
    CancelToken, ControlPoller, DriveMode, DriveRunContext, LeaseGuard, MemoryProposal,
    MemoryProposalDecision, MemoryProposalFn, NowFn, PreparedRequestFn, RunOutcome, TaintGuard,
    default_now_fn, drive_run,
};
pub use ds_kernel;
pub use ds_kernel::{HostControlCommand, WaitMode, count_tokens};
pub use ds_runtime;
pub use ds_runtime::goals::{
    self, Cycle as GoalCycle, GoalReplay, Projection as GoalProjection, Usage as GoalUsage,
    replay_goal,
};
pub use ds_runtime::model::{
    Attempt as ModelAttempt, AttemptState as ModelAttemptState, Decision as ModelDecision,
    Receipt as ModelReceipt, Recovery as ModelRecovery, RecoveryMode, replay_model_decisions,
};
pub use ds_runtime::model_archive::{DecisionEvent, DecisionTrace};
pub use ds_runtime::reconciliation::{EffectLookup, ExternalReceipt};
#[cfg(feature = "sqlite")]
pub use ds_store_sqlite;
pub use error::SdkError;
pub use events::{EventCallback, RunEvent, RunLineage};
pub use facade::{
    AgentRuntime, AgentScheduleSpec, AgentSpec, ApprovalInput, CallApprovalOverride, MountedAgent,
    ResolveToolEffect, RunAgentOptions, approval_resolution, build_approval_decisions,
    child_runs_resolution, list_unresolved_tool_effects, reconcile_tool_effect,
    resolve_tool_effect, resume_agent, run_agent,
};
#[cfg(feature = "sqlite")]
pub use facade::{LocalStorage, open_local_storage};
pub use provider::{
    AnthropicProvider, DeltaSink, GEMINI_CALL_PREFIX, GeminiProvider, LlmProvider, OpenAiProvider,
    OpenAiResponsesProvider, ProviderDelta, ReplayProvider, ReplayTurn, normalize_provider_turn,
    normalize_provider_turn_json, openai_max_tokens_param,
};
pub use provider::{DecisionRecorder, RecordingProvider, RecoveryProvider};
pub use provider_error::{ProviderError, ProviderErrorKind, ProviderRetry};
pub use security::{
    RiskClassification, RiskClassifier, RiskClassifierInput, RuleRiskClassifier, build_isolated_env,
};
pub use subagents::{
    ChildApprovalFn, ChildApprovalRequest, CostEstimatorFn, DelegationPolicy, SubagentContextMode,
    SubagentCoordinator, SubagentCoordinatorOptions, SubagentMemoryPolicy, SubagentPolicy,
    create_subagent_tools,
};
pub use tool::{
    SideEffect, ToolContext, ToolDef, ToolError, ToolRegistry, TrustTier, create_always_on_tools,
    fn_tool, format_tool_output_with_attachments, format_tool_output_with_blob,
};
pub use worker::{
    AlwaysOnWorker, AlwaysOnWorkerOptions, BackgroundErrorFn, BackgroundErrorInfo, BackgroundPhase,
    DeliverFn, DurableFlowContext, DurableStepOutput, ShouldWakeFn, TickReport, durable_flow,
};
