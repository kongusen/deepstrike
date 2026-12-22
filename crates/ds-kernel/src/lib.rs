//! # DeepStrike v0.3 Microkernel (`ds-kernel`)
//!
//! Pure, deterministic, zero-I/O state machine for executing a single bounded Agent Run.

pub mod abi;
pub mod context;
pub mod governance;
pub mod risk_rules;
pub mod state_machine;
mod taint;
pub mod tool_gate;
pub mod voice;

pub use abi::{
    ApprovalDecision, ApprovalRequestItem, ArchiveBatch, Attachment, AuthorizedToolCall,
    BudgetConfig, BudgetUsage, CancelReason, ContextConfig, DEFAULT_ATTACHMENT_TOKENS,
    EffectEnvelope, EffectId, ExternalHandle, GovernanceConstraint, GovernancePolicy,
    GovernanceRateLimit, HostControlCommand, InitialKnowledgeItem, KERNEL_SNAPSHOT_SCHEMA_VERSION,
    KernelEffect, KernelFault, KernelInput, KernelObservation, KernelSnapshot, MemoryIndexEntry,
    PermissionAction, PermissionRule, PrefixFingerprint, PreparedRequest, PromptBudgetConfig,
    ProviderTurnResult, RepeatFuseConfig, ResourceOpRequest, ResourceOpResult, RunConfig, RunPhase,
    RunTerminal, SkillMetadata, StepOutput, SuspensionId, SuspensionKind, SuspensionResolution,
    SuspensionSpec, TerminationReason, TokenUsage, ToolCall, ToolErrorKind, ToolResultEnvelope,
    ToolSchema, TurnMessage, WaitMode, compiled_tokenizer_id,
};
pub use ds_tokenizer::count_tokens;
pub use state_machine::RunKernel;
pub use taint::TaintLatch;
