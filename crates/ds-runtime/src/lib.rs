//! # DeepStrike v0.3 Unified Durable Runtime (`ds-runtime`)
//!
//! Multi-tenant durable store (`AgentStore`), Always-On primitives (Event Inbox, Timers,
//! Logical Markdown Memory & Skills, Suspension Ledger, Start-Quiet Outbox),
//! `RunGroup` + `Step Memoization`, and content-addressed `BlobStore`.

pub mod blob;
pub mod codec;
pub mod cron;
pub mod markdown;
pub mod outbox;
pub mod store;
pub mod types;

pub use blob::{BlobPutResult, BlobRangePage, BlobStore, InMemoryBlobStore, LocalFsBlobStore};
pub use codec::{NoopCodec, StorageCodec};
pub use store::AgentStore;
pub use store::sqlite::SqliteAgentStore;
pub use types::*;
