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

    #[error("{0}")]
    Other(String),
}

impl SdkError {
    /// The [`ProviderError`](crate::ProviderError) of a failed model call, if this is one.
    pub fn provider_error(&self) -> Option<&crate::provider_error::ProviderError> {
        match self {
            SdkError::ProviderCall(err) => Some(err),
            _ => None,
        }
    }
}
