use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use crate::types::RuntimeError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobPutResult {
    pub blob_ref: String,
    pub sha256: String,
    pub byte_len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobRangePage {
    pub content: Vec<u8>,
    pub total_bytes: u64,
    pub has_more: bool,
}

/// Content-addressed blob storage decoupled from local filesystem paths.
/// All references follow `blob://<tenant_id>/<sha256>`.
pub trait BlobStore: Send + Sync {
    fn put(&self, tenant_id: &str, bytes: &[u8]) -> Result<BlobPutResult, RuntimeError>;
    fn read_range(
        &self,
        blob_ref: &str,
        offset: u64,
        limit: u64,
    ) -> Result<BlobRangePage, RuntimeError>;
    fn delete(&self, blob_ref: &str) -> Result<bool, RuntimeError>;
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn validate_segment(seg: &str, label: &str) -> Result<(), RuntimeError> {
    if seg.is_empty()
        || seg.contains('/')
        || seg.contains('\\')
        || seg.contains("..")
        || seg.chars().any(|c| c.is_control())
    {
        return Err(RuntimeError::InvalidInput(format!(
            "invalid {label} in blob_ref: '{seg}'"
        )));
    }
    Ok(())
}

pub fn parse_blob_ref(blob_ref: &str) -> Result<(&str, &str), RuntimeError> {
    let rest = blob_ref.strip_prefix("blob://").ok_or_else(|| {
        RuntimeError::InvalidInput(format!("blob_ref must start with 'blob://': {blob_ref}"))
    })?;
    let (tenant, sha) = rest
        .split_once('/')
        .ok_or_else(|| RuntimeError::InvalidInput(format!("malformed blob_ref '{blob_ref}'")))?;
    validate_segment(tenant, "tenant_id")?;
    validate_segment(sha, "sha256")?;
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(RuntimeError::InvalidInput(format!(
            "invalid sha256 in blob_ref: '{sha}'"
        )));
    }
    Ok((tenant, sha))
}

/// Atomic local-filesystem implementation (`<root>/<tenant>/<sha256>.blob`).
pub struct LocalFsBlobStore {
    root: PathBuf,
}

impl LocalFsBlobStore {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, RuntimeError> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    fn path_for(&self, tenant: &str, sha: &str) -> PathBuf {
        self.root.join(tenant).join(format!("{sha}.blob"))
    }
}

impl BlobStore for LocalFsBlobStore {
    fn put(&self, tenant_id: &str, bytes: &[u8]) -> Result<BlobPutResult, RuntimeError> {
        validate_segment(tenant_id, "tenant_id")?;
        let sha = sha256_hex(bytes);
        let dir = self.root.join(tenant_id);
        fs::create_dir_all(&dir)?;
        let target = dir.join(format!("{sha}.blob"));
        if !target.exists() {
            let tmp = dir.join(format!(".tmp-{}-{sha}", uuid::Uuid::new_v4()));
            {
                let mut f = File::create(&tmp)?;
                f.write_all(bytes)?;
                f.sync_all()?;
            }
            fs::rename(&tmp, &target)?;
        }
        Ok(BlobPutResult {
            blob_ref: format!("blob://{tenant_id}/{sha}"),
            sha256: sha,
            byte_len: bytes.len() as u64,
        })
    }

    fn read_range(
        &self,
        blob_ref: &str,
        offset: u64,
        limit: u64,
    ) -> Result<BlobRangePage, RuntimeError> {
        let (tenant, sha) = parse_blob_ref(blob_ref)?;
        let path = self.path_for(tenant, sha);
        if !path.exists() {
            return Err(RuntimeError::NotFound(format!(
                "blob not found: {blob_ref}"
            )));
        }
        let mut f = File::open(&path)?;
        let total_bytes = f.metadata()?.len();
        if offset >= total_bytes || limit == 0 {
            return Ok(BlobRangePage {
                content: Vec::new(),
                total_bytes,
                has_more: offset < total_bytes,
            });
        }
        f.seek(SeekFrom::Start(offset))?;
        let to_read = (total_bytes - offset).min(limit) as usize;
        let mut buf = vec![0u8; to_read];
        f.read_exact(&mut buf)?;
        let has_more = offset.saturating_add(to_read as u64) < total_bytes;
        Ok(BlobRangePage {
            content: buf,
            total_bytes,
            has_more,
        })
    }

    fn delete(&self, blob_ref: &str) -> Result<bool, RuntimeError> {
        let (tenant, sha) = parse_blob_ref(blob_ref)?;
        let path = self.path_for(tenant, sha);
        if !path.exists() {
            return Ok(false);
        }
        fs::remove_file(path)?;
        Ok(true)
    }
}

/// Thread-safe in-memory BlobStore for fast isolated unit tests.
#[derive(Default)]
pub struct InMemoryBlobStore {
    blobs: Mutex<HashMap<String, Vec<u8>>>,
}

impl BlobStore for InMemoryBlobStore {
    fn put(&self, tenant_id: &str, bytes: &[u8]) -> Result<BlobPutResult, RuntimeError> {
        validate_segment(tenant_id, "tenant_id")?;
        let sha = sha256_hex(bytes);
        let key = format!("blob://{tenant_id}/{sha}");
        let mut guard = self.blobs.lock().expect("blob mutex poisoned");
        guard.entry(key.clone()).or_insert_with(|| bytes.to_vec());
        Ok(BlobPutResult {
            blob_ref: key,
            sha256: sha,
            byte_len: bytes.len() as u64,
        })
    }

    fn read_range(
        &self,
        blob_ref: &str,
        offset: u64,
        limit: u64,
    ) -> Result<BlobRangePage, RuntimeError> {
        parse_blob_ref(blob_ref)?;
        let guard = self.blobs.lock().expect("blob mutex poisoned");
        let data = guard
            .get(blob_ref)
            .ok_or_else(|| RuntimeError::NotFound(format!("blob not found: {blob_ref}")))?;
        let total = data.len() as u64;
        if offset >= total || limit == 0 {
            return Ok(BlobRangePage {
                content: Vec::new(),
                total_bytes: total,
                has_more: offset < total,
            });
        }
        let start = offset as usize;
        let end = (offset.saturating_add(limit)).min(total) as usize;
        Ok(BlobRangePage {
            content: data[start..end].to_vec(),
            total_bytes: total,
            has_more: (end as u64) < total,
        })
    }

    fn delete(&self, blob_ref: &str) -> Result<bool, RuntimeError> {
        parse_blob_ref(blob_ref)?;
        let mut guard = self.blobs.lock().expect("blob mutex poisoned");
        Ok(guard.remove(blob_ref).is_some())
    }
}

pub fn ensure_parent_dir(path: &Path) -> Result<(), RuntimeError> {
    if let Some(p) = path.parent() {
        fs::create_dir_all(p)?;
    }
    Ok(())
}
