use thiserror::Error;

#[derive(Debug, Error)]
pub enum SdkError {
    #[error("kernel fault: {0}")]
    Kernel(#[from] ds_kernel::KernelFault),

    #[error("runtime error: {0}")]
    Runtime(#[from] ds_runtime::RuntimeError),

    #[error("provider error: {0}")]
    Provider(String),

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
