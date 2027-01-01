//! # DeepStrike v0.3 Unified Durable Runtime Core (`ds-runtime`)
//!
//! Pure storage-agnostic Always-On core: `AgentStore` trait, `BlobStore` contract,
//! cron/outbox engines, codecs, markdown memory/skill sync, and deterministic `host_plan`.
//! Concrete SQLite persistence lives separately in `ds-store-sqlite`.

pub mod blob;
pub mod business;
pub mod child_wait;
pub mod codec;
pub mod cron;
pub mod delivery;
pub mod goals;
pub mod host_plan;
pub mod inbox;
pub mod markdown;
pub mod memory;
pub mod memory_search;
pub mod model;
pub mod model_archive;
pub mod outbox;
pub mod reconciliation;
pub mod resolution;
pub mod rpc;
pub mod run_save;
pub mod store;
pub mod subagent;
pub mod types;

pub use blob::{BlobPutResult, BlobRangePage, BlobStore, InMemoryBlobStore, LocalFsBlobStore};
pub use codec::{NoopCodec, StorageCodec};
pub use host_plan::{
    PartialOutboxPolicy, PlanApprovalInput, PlanWakeupInput, StepDigestInput, WakeupPlan,
    build_peer_reply_follow_up_event, build_suspension_follow_up_inbox_events, compute_step_digest,
    derive_wakeup_run_id, format_wakeup_goal, merge_outbox_policy, plan_approval_resolution,
    plan_wakeup, resolve_batch_trigger_trust, resolve_inbox_trigger_trust,
};
pub use store::AgentStore;
pub use types::*;
