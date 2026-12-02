use crate::types::RuntimeError;

/// Pluggable codec hook for compressing or envelope-encrypting durable snapshots and blobs.
pub trait StorageCodec: Send + Sync {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError>;
    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError>;
}

/// Default identity codec (zero transformation).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopCodec;

impl StorageCodec for NoopCodec {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        Ok(plain.to_vec())
    }

    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        Ok(stored.to_vec())
    }
}
