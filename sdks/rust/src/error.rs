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

    #[error("{0}")]
    Other(String),
}
