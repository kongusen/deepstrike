//! DeepStrike v0.3.10 thin Rust SDK over `ds-kernel` + `ds-runtime`.

pub mod advanced;
mod archive;
pub mod attachments;
pub mod driver;
pub mod error;
pub mod events;
pub mod facade;
pub mod provider;
pub mod provider_error;
pub mod security;
mod stream;
pub mod subagents;
pub mod tool;
pub mod worker;

pub use archive::{list_archives, read_archive};
pub use attachments::{attachment, tool_result};
pub use driver::{
    CancelToken, ControlPoller, MemoryProposal, MemoryProposalDecision, MemoryProposalFn,
    PreparedRequestFn, RunOutcome, TaintGuard,
};
pub use ds_kernel;
pub use ds_kernel::{HostControlCommand, WaitMode};
pub use ds_runtime;
pub use ds_runtime::goals::{
    self, Cycle as GoalCycle, GoalReplay, Projection as GoalProjection, Usage as GoalUsage,
    replay_goal,
};
pub use ds_runtime::model::Recovery as ModelRecovery;
pub use ds_runtime::model_archive::{ArchivedEvent, RunArchive};
#[cfg(feature = "sqlite")]
pub use ds_store_sqlite;
pub use error::{SdkError, SdkError as DeepStrikeError};
pub use events::{EventCallback, RunEvent, RunLineage};
pub use facade::{
    AgentRuntime, AgentScheduleSpec, AgentSpec, ApprovalInput, CallApprovalOverride, MountedAgent,
    RunAgentOptions, approval_resolution, child_runs_resolution, resume_agent, run_agent,
};
#[cfg(feature = "sqlite")]
pub use facade::{LocalStorage, open_local_storage};
pub use provider::{
    AnthropicProvider, DeltaSink, GeminiProvider, LlmProvider, OpenAiProvider,
    OpenAiResponsesProvider, ProviderDelta, RecoveryPolicy, ReplayProvider, ReplayTurn,
};
pub use provider_error::{ProviderError, ProviderErrorKind, ProviderRetry};
pub use security::{RiskClassification, RiskClassifier, RiskClassifierInput, RuleRiskClassifier};
pub use stream::{RunStream, stream_agent};
pub use subagents::{
    ChildApprovalFn, ChildApprovalRequest, CostEstimatorFn, DelegationPolicy, SubagentContextMode,
    SubagentMemoryPolicy, SubagentPolicy,
};
pub use tool::{SideEffect, ToolBuilder, ToolContext, ToolDef, ToolError, TrustTier, fn_tool};
pub use worker::{
    BackgroundErrorFn, BackgroundErrorInfo, BackgroundPhase, DeliverFn, ShouldWakeFn, TickReport,
};
