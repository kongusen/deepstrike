use thiserror::Error;

#[derive(Debug, Error)]
#[non_exhaustive]
pub enum SdkError {
    #[error("kernel fault: {0}")]
    Kernel(#[from] ds_kernel::KernelFault),

    #[error("runtime error: {0}")]
    Runtime(#[from] ds_runtime::RuntimeError),

    #[error("decision archive error: {0}")]
    DecisionArchive(#[source] std::sync::Arc<ds_runtime::RuntimeError>),

    #[error("child_settlement_failed: {run_id}: {source}")]
    ChildSettlement {
        run_id: String,
        #[source]
        source: ds_runtime::RuntimeError,
    },

    #[error("child_authority_lost: {0}")]
    ChildAuthority(#[source] ds_runtime::RuntimeError),

    #[error("stale_child_approval")]
    StaleChildApproval,

    #[error("child_approval_expired")]
    ChildApprovalExpired,

    #[error("cancelled")]
    ChildCancelled,

    #[error("group_cancelled")]
    ChildGroupCancelled,

    #[error("provider error: {0}")]
    Provider(String),

    /// A model call failed: what went wrong, and whether it may succeed if sent again.
    #[error("provider error: {0}")]
    ProviderCall(crate::provider_error::ProviderError),

    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),

    /// The worker could not renew its lease mid-run; the run stopped before its next effect.
    #[error("lease lost: {0}")]
    LeaseLost(String),

    /// A durable_flow step suspended awaiting human approval or external continuation.
    #[error("durable_flow step '{step_key}' suspended on '{suspension_id}'")]
    Suspended {
        run_id: String,
        suspension_id: String,
        suspension_kind: ds_kernel::SuspensionKind,
        step_key: String,
        snapshot: Box<ds_kernel::KernelSnapshot>,
    },

    #[error("invalid_conversation: continue from a completed outcome or resume the pending run")]
    InvalidConversation,

    #[error("invalid_recovery: keep the custom provider's recovery mode")]
    InvalidRecovery,

    #[error("invalid_archive_limit: use an archive page size from 1 to 1000")]
    InvalidArchiveLimit,

    #[error("snapshot belongs to another run")]
    SnapshotRunMismatch,

    #[error("not_an_approval: expected an approval suspension, got '{0}'")]
    NotAnApproval(String),

    #[error("{0}")]
    Other(String),
}

impl SdkError {
    /// Stable host error category. Detailed provider errors remain available via provider_error().
    pub fn code(&self) -> &'static str {
        match self {
            Self::Kernel(_) => "kernel_fault",
            Self::Runtime(ds_runtime::RuntimeError::FencingRejected(_)) | Self::LeaseLost(_) => {
                "lease_lost"
            }
            Self::Runtime(_) => "runtime_error",
            Self::DecisionArchive(error)
                if matches!(error.as_ref(),
                    ds_runtime::RuntimeError::InvalidInput(message) if message.starts_with("decision_store_required:")
                ) =>
            {
                "decision_store_required"
            }
            Self::DecisionArchive(_) => "decision_archive_error",
            Self::ChildSettlement { .. } => "child_settlement_failed",
            Self::ChildAuthority(_) => "child_authority_lost",
            Self::StaleChildApproval => "stale_child_approval",
            Self::ChildApprovalExpired => "child_approval_expired",
            Self::ChildCancelled => "cancelled",
            Self::ChildGroupCancelled => "group_cancelled",
            Self::Provider(_) | Self::ProviderCall(_) => "provider_error",
            Self::Http(_) => "http_error",
            Self::Serialization(_) => "serialization_error",
            Self::Suspended { .. } => "suspended",
            Self::InvalidConversation => "invalid_conversation",
            Self::InvalidRecovery => "invalid_recovery",
            Self::InvalidArchiveLimit => "invalid_archive_limit",
            Self::SnapshotRunMismatch => "snapshot_run_mismatch",
            Self::NotAnApproval(_) => "not_an_approval",
            Self::Other(_) => "sdk_error",
        }
    }

    /// The [`ProviderError`](crate::ProviderError) of a failed model call, if this is one.
    pub fn provider_error(&self) -> Option<&crate::provider_error::ProviderError> {
        match self {
            SdkError::ProviderCall(err) => Some(err),
            _ => None,
        }
    }
}
