use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use ds_kernel::{
    ApprovalDecision, GovernancePolicy, KernelEffect, KernelInput, PermissionAction,
    PermissionRule, ProviderTurnResult, RunConfig, RunKernel, RunPhase, SuspensionResolution,
    ToolCall, ToolSchema,
};
use ds_runtime::blob::{BlobStore, LocalFsBlobStore};
use ds_runtime::codec::StorageCodec;
use ds_runtime::markdown::{
    load_skills_from_dir, mirror_memory_doc_to_dir, sync_memory_dir_to_store,
};
use ds_runtime::store::AgentStore;
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, ClaimWakeupCmd, CommitSuspensionCmd, CompleteRunCmd,
    CreateRunGroupCmd, DEFAULT_TENANT_ID, EnqueueOutboxCmd, GroupSlotOutcome,
    MarkOutboxDeliveredCmd, MemorySlot, MissedPolicy, NackWakeupCmd, OutboxPolicy, OutboxPriority,
    PushInboxCmd, QuietHoursConfig, RenewLeaseCmd, RuntimeError, SqliteAgentStore, TimerKind,
    UpsertMemoryCmd, UpsertTimerCmd,
};
use pretty_assertions::assert_eq;
use serde_json::json;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self { path: dir }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct XorCodec(u8);

impl StorageCodec for XorCodec {
    fn encode(&self, plain: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        let mut out = Vec::with_capacity(plain.len() + 4);
        out.extend_from_slice(b"XOR1");
        out.extend(plain.iter().map(|b| b ^ self.0));
        Ok(out)
    }

    fn decode(&self, stored: &[u8]) -> Result<Vec<u8>, RuntimeError> {
        let body = stored
            .strip_prefix(b"XOR1")
            .ok_or_else(|| RuntimeError::Codec("missing XOR1 header".into()))?;
        Ok(body.iter().map(|b| b ^ self.0).collect())
    }
}

#[test]
fn concurrent_eight_workers_single_flight_and_fencing_rejection() {
    let tmp = TempDir::new("ds-runtime-8w");
    let db_path = tmp.path.join("agent.db");
    let seed = SqliteAgentStore::open(&db_path).unwrap();

    let total_events = 40;
    for i in 0..total_events {
        seed.push_inbox(PushInboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "agent-single-flight".into(),
            source: "webhook".into(),
            kind: "event".into(),
            dedupe_key: Some(format!("evt-{i}")),
            coalesce_key: None,
            priority: 50,
            payload_json: json!({ "idx": i }),
            max_attempts: 5,
            available_at_ms: 1_000,
            now_ms: 1_000 + i as u64,
        })
        .unwrap();
    }

    let active_owners = Arc::new(AtomicUsize::new(0));
    let max_concurrent_seen = Arc::new(AtomicUsize::new(0));
    let processed_ids = Arc::new(Mutex::new(Vec::<String>::new()));

    let mut handles = Vec::new();
    for w in 0..8 {
        let db = db_path.clone();
        let active = Arc::clone(&active_owners);
        let max_seen = Arc::clone(&max_concurrent_seen);
        let processed = Arc::clone(&processed_ids);
        handles.push(thread::spawn(move || {
            let store = SqliteAgentStore::open(&db).unwrap();
            let worker_id = format!("worker-{w}");
            let mut ts = 2_000u64;
            loop {
                ts += 1;
                let claimed = store
                    .claim_next_wakeup(ClaimWakeupCmd {
                        tenant_id: DEFAULT_TENANT_ID.into(),
                        agent_id: "agent-single-flight".into(),
                        worker_id: worker_id.clone(),
                        lease_ms: 30_000,
                        now_ms: ts,
                    })
                    .unwrap();

                let Some(batch) = claimed else {
                    let count = processed.lock().unwrap().len();
                    if count >= total_events {
                        break;
                    }
                    thread::sleep(Duration::from_millis(2));
                    continue;
                };

                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(cur, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(2));
                processed.lock().unwrap().push(batch.primary.id.clone());
                active.fetch_sub(1, Ordering::SeqCst);

                store
                    .ack_wakeup(AckWakeupCmd {
                        lease: batch.lease,
                        event_ids: vec![batch.primary.id],
                        release_lease: true,
                        now_ms: ts + 1,
                    })
                    .unwrap();
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    // Single-Flight invariant: NEVER more than 1 concurrent owner!
    assert_eq!(max_concurrent_seen.load(Ordering::SeqCst), 1);
    let ids = processed_ids.lock().unwrap();
    assert_eq!(ids.len(), total_events);
    let unique: BTreeSet<&String> = ids.iter().collect();
    assert_eq!(unique.len(), total_events);

    // Fencing test: stale worker holding expired generation MUST be rejected
    seed.push_inbox(PushInboxCmd {
        tenant_id: DEFAULT_TENANT_ID.into(),
        agent_id: "agent-fence".into(),
        source: "user".into(),
        kind: "msg".into(),
        dedupe_key: None,
        coalesce_key: None,
        priority: 50,
        payload_json: json!({"hi": 1}),
        max_attempts: 3,
        available_at_ms: 100,
        now_ms: 100,
    })
    .unwrap();

    let batch1 = seed
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "agent-fence".into(),
            worker_id: "zombie".into(),
            lease_ms: 500,
            now_ms: 1_000,
        })
        .unwrap()
        .unwrap();

    // Another worker claims after expiry -> generation bumps to 2
    let batch2 = seed
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "agent-fence".into(),
            worker_id: "healthy".into(),
            lease_ms: 10_000,
            now_ms: 2_000,
        })
        .unwrap()
        .unwrap();
    assert_eq!(batch2.lease.generation, batch1.lease.generation + 1);

    let err = seed
        .ack_wakeup(AckWakeupCmd {
            lease: batch1.lease.clone(),
            event_ids: vec![batch1.primary.id.clone()],
            release_lease: true,
            now_ms: 2_001,
        })
        .unwrap_err();
    assert!(matches!(err, RuntimeError::FencingRejected(_)));

    let renew_err = seed
        .renew_lease(RenewLeaseCmd {
            lease: batch1.lease,
            extend_ms: 5_000,
            now_ms: 2_001,
        })
        .unwrap_err();
    assert!(matches!(renew_err, RuntimeError::FencingRejected(_)));
}

#[test]
fn inbox_dedupe_sleep_coalesce_and_dead_letter_queue() {
    let store = SqliteAgentStore::open_in_memory().unwrap();

    // 10 duplicate deliveries with same dedupe_key -> only 1 inserted
    let first = store
        .push_inbox(PushInboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            source: "github".into(),
            kind: "push".into(),
            dedupe_key: Some("gh-delivery-99".into()),
            coalesce_key: None,
            priority: 50,
            payload_json: json!({"n": 0}),
            max_attempts: 2,
            available_at_ms: 100,
            now_ms: 100,
        })
        .unwrap();
    assert!(!first.deduplicated);

    for _ in 0..9 {
        let dup = store
            .push_inbox(PushInboxCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "a1".into(),
                source: "github".into(),
                kind: "push".into(),
                dedupe_key: Some("gh-delivery-99".into()),
                coalesce_key: None,
                priority: 50,
                payload_json: json!({"n": 99}),
                max_attempts: 2,
                available_at_ms: 100,
                now_ms: 101,
            })
            .unwrap();
        assert!(dup.deduplicated);
        assert_eq!(dup.event_id, first.event_id);
    }

    // 20 sleep-period events sharing coalesce_key -> merged into 1 WakeupBatch (higher priority wins first)
    for i in 0..20 {
        store
            .push_inbox(PushInboxCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "a1".into(),
                source: "github".into(),
                kind: "pr_comment".into(),
                dedupe_key: None,
                coalesce_key: Some("pr:42".into()),
                priority: 80,
                payload_json: json!({ "comment": i }),
                max_attempts: 5,
                available_at_ms: 100,
                now_ms: 200 + i,
            })
            .unwrap();
    }

    let batch = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            worker_id: "w1".into(),
            lease_ms: 10_000,
            now_ms: 500,
        })
        .unwrap()
        .unwrap();
    assert_eq!(batch.primary.coalesce_key.as_deref(), Some("pr:42"));
    assert_eq!(batch.coalesced_count, 20);
    assert_eq!(batch.coalesced_items.len(), 19);

    let mut all_ids = vec![batch.primary.id.clone()];
    all_ids.extend(batch.coalesced_items.iter().map(|e| e.id.clone()));
    store
        .ack_wakeup(AckWakeupCmd {
            lease: batch.lease,
            event_ids: all_ids,
            release_lease: true,
            now_ms: 600,
        })
        .unwrap();

    // Remaining item is the deduplicated event (max_attempts = 2): nack twice -> moves to 'dead'
    let b1 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            worker_id: "w1".into(),
            lease_ms: 5_000,
            now_ms: 700,
        })
        .unwrap()
        .unwrap();
    store
        .nack_wakeup(NackWakeupCmd {
            lease: b1.lease,
            event_ids: vec![b1.primary.id],
            error: "transient 1".into(),
            retry_after_ms: 10,
            release_lease: true,
            now_ms: 705,
        })
        .unwrap();

    let b2 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            worker_id: "w1".into(),
            lease_ms: 5_000,
            now_ms: 800,
        })
        .unwrap()
        .unwrap();
    store
        .nack_wakeup(NackWakeupCmd {
            lease: b2.lease,
            event_ids: vec![b2.primary.id],
            error: "transient 2 (exhausted)".into(),
            retry_after_ms: 10,
            release_lease: true,
            now_ms: 805,
        })
        .unwrap();

    // Now nothing left claimable!
    assert!(
        store
            .claim_next_wakeup(ClaimWakeupCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "a1".into(),
                worker_id: "w1".into(),
                lease_ms: 5_000,
                now_ms: 10_000,
            })
            .unwrap()
            .is_none()
    );
}

#[test]
fn cron_72h_downtime_anti_snowstorm_and_followup_quotas() {
    let store = SqliteAgentStore::open_in_memory().unwrap();

    // Schedule hourly cron starting at t = 0 (2026-01-01T00:00:00Z = 1767225600000 ms)
    let t0 = 1_767_225_600_000u64;
    let rec = store
        .upsert_timer(UpsertTimerCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "cron-agent".into(),
            kind: TimerKind::Cron,
            name: "hourly-check".into(),
            cron_expr: Some("0 * * * *".into()),
            timezone: "Asia/Shanghai".into(),
            next_fire_at_ms: Some(t0),
            missed_policy: MissedPolicy::Coalesce,
            payload_json: json!({"goal": "check"}),
            created_by: "host".into(),
            now_ms: t0 - 1_000,
        })
        .unwrap();
    assert_eq!(rec.next_fire_at_ms, t0);

    // Simulate 72 hours of downtime -> wake up at t0 + 72h + 5m
    let after_72h = t0 + 72 * 3_600 * 1000 + 300_000;
    let fired = store.poll_due_timers(after_72h).unwrap();
    assert_eq!(fired.len(), 1);
    assert!(fired[0].inbox_event_id.is_some());
    // Next fire MUST jump strictly past after_72h (to hour 73), NEVER replaying 72 missed ticks!
    assert_eq!(fired[0].next_fire_at_ms, Some(t0 + 73 * 3_600 * 1000));

    // Polling again immediately produces 0 events
    assert!(store.poll_due_timers(after_72h + 1_000).unwrap().is_empty());

    // Enforce model followup quotas: min delay 60s and max 20 active followups
    let too_soon = store
        .upsert_timer(UpsertTimerCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "cron-agent".into(),
            kind: TimerKind::Followup,
            name: "too-soon".into(),
            cron_expr: None,
            timezone: "UTC".into(),
            next_fire_at_ms: Some(after_72h + 5_000),
            missed_policy: MissedPolicy::Coalesce,
            payload_json: json!({}),
            created_by: "model".into(),
            now_ms: after_72h,
        })
        .unwrap_err();
    assert!(matches!(too_soon, RuntimeError::QuotaExceeded(_)));

    for i in 0..20 {
        store
            .upsert_timer(UpsertTimerCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "cron-agent".into(),
                kind: TimerKind::Followup,
                name: format!("fu-{i}"),
                cron_expr: None,
                timezone: "UTC".into(),
                next_fire_at_ms: Some(after_72h + 120_000 + i * 1_000),
                missed_policy: MissedPolicy::Coalesce,
                payload_json: json!({"i": i}),
                created_by: "model".into(),
                now_ms: after_72h,
            })
            .unwrap();
    }
    let over_cap = store
        .upsert_timer(UpsertTimerCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "cron-agent".into(),
            kind: TimerKind::Followup,
            name: "fu-20".into(),
            cron_expr: None,
            timezone: "UTC".into(),
            next_fire_at_ms: Some(after_72h + 200_000),
            missed_policy: MissedPolicy::Coalesce,
            payload_json: json!({}),
            created_by: "model".into(),
            now_ms: after_72h,
        })
        .unwrap_err();
    assert!(matches!(over_cap, RuntimeError::QuotaExceeded(_)));
}

#[test]
fn atomic_commit_suspension_with_real_ds_kernel_and_codec_roundtrip() {
    let tmp = TempDir::new("ds-runtime-susp");
    let db_path = tmp.path.join("agent.db");
    let store = SqliteAgentStore::open(&db_path)
        .unwrap()
        .with_codec(Arc::new(XorCodec(0x5A)));

    store
        .push_inbox(PushInboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "ops-agent".into(),
            source: "webhook".into(),
            kind: "deploy_req".into(),
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({"env": "prod"}),
            max_attempts: 3,
            available_at_ms: 1_000,
            now_ms: 1_000,
        })
        .unwrap();

    let batch = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "ops-agent".into(),
            worker_id: "w1".into(),
            lease_ms: 30_000,
            now_ms: 2_000,
        })
        .unwrap()
        .unwrap();

    // Drive real ds-kernel into Suspend(Approval)
    let cfg = RunConfig {
        run_id: "run-ops-1".into(),
        goal: "Deploy prod safely".into(),
        system_prompt: "You are an ops agent.".into(),
        directives: vec![],
        initial_knowledge: vec![],
        memory_index: vec![],
        memory_writes_enabled: false,
        skills: vec![],
        tools: vec![ToolSchema {
            name: "deploy_prod".into(),
            description: "Deploy".into(),
            parameters: json!({"type": "object"}),
        }],
        exposure_baseline: None,
        governance: GovernancePolicy {
            default_action: PermissionAction::Allow,
            rules: vec![PermissionRule {
                tool_pattern: "deploy_prod".into(),
                action: PermissionAction::Defer,
            }],
            ..Default::default()
        },
        repeat_fuse: Default::default(),
        budget: Default::default(),
        context: Default::default(),
        prompt_budget: Default::default(),
    };

    let (mut kernel, out1) = RunKernel::start(cfg, 2_000).unwrap();
    let eff_p1 = out1.effects[0].effect_id.clone();
    let out2 = kernel
        .step(
            KernelInput::ProviderTurn {
                effect_id: eff_p1,
                turn: ProviderTurnResult {
                    content: "Deploying now".into(),
                    tool_calls: vec![ToolCall {
                        id: "c_dep".into(),
                        name: "deploy_prod".into(),
                        arguments: json!({"version": "v0.3.0"}),
                    }],
                    usage: None,
                    replay_envelope: None,
                },
            },
            2_100,
        )
        .unwrap();
    assert_eq!(out2.phase, RunPhase::Suspended);
    let susp_spec = match &out2.effects[0].effect {
        KernelEffect::Suspend(s) => s.clone(),
        other => panic!("expected Suspend, got {other:?}"),
    };

    // Stale fencing commit MUST fail & rollback cleanly (no outbox row inserted!)
    let mut stale_lease = batch.lease.clone();
    stale_lease.generation = 999;
    let err = store
        .commit_suspension(CommitSuspensionCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-ops-1".into(),
            agent_id: "ops-agent".into(),
            lease: Some(stale_lease),
            suspension_id: susp_spec.suspension_id.0.clone(),
            kind: susp_spec.kind.clone(),
            expires_at_ms: Some(10_000),
            snapshot: kernel.snapshot(),
            acked_inbox_ids: vec![batch.primary.id.clone()],
            approval_channel: Some("slack".into()),
            now_ms: 2_200,
        })
        .unwrap_err();
    assert!(matches!(err, RuntimeError::FencingRejected(_)));
    assert!(
        store
            .list_outbox(DEFAULT_TENANT_ID, "ops-agent")
            .unwrap()
            .is_empty()
    );

    // Valid lease commit succeeds atomically
    store
        .commit_suspension(CommitSuspensionCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-ops-1".into(),
            agent_id: "ops-agent".into(),
            lease: Some(batch.lease),
            suspension_id: susp_spec.suspension_id.0.clone(),
            kind: susp_spec.kind,
            expires_at_ms: Some(10_000),
            snapshot: kernel.snapshot(),
            acked_inbox_ids: vec![batch.primary.id],
            approval_channel: Some("slack".into()),
            now_ms: 2_200,
        })
        .unwrap();

    // Verify approval notification queued in Outbox + codec-decoded suspension loads cleanly
    let outbox = store.list_outbox(DEFAULT_TENANT_ID, "ops-agent").unwrap();
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].priority, OutboxPriority::Critical);
    assert_eq!(outbox[0].channel, "slack");

    let loaded = store
        .load_suspension(DEFAULT_TENANT_ID, &susp_spec.suspension_id.0)
        .unwrap()
        .unwrap();
    let mut restored = RunKernel::restore(loaded.snapshot).unwrap();
    let out3 = restored
        .step(
            KernelInput::SuspensionResolved {
                suspension_id: susp_spec.suspension_id,
                resolution: SuspensionResolution::Approval {
                    decisions: vec![ApprovalDecision {
                        call_id: "c_dep".into(),
                        approved: true,
                        responder: "alice".into(),
                        reason: Some("ship it".into()),
                    }],
                    abort_turn_on_deny: false,
                },
            },
            8_000,
        )
        .unwrap();
    assert_eq!(out3.phase, RunPhase::AwaitingHost);
    assert!(matches!(
        &out3.effects[0].effect,
        KernelEffect::ExecuteTools { calls } if calls[0].call.name == "deploy_prod"
    ));

    // Also test suspension timeout watcher
    let expired = store.poll_expired_suspensions(10_500).unwrap();
    assert_eq!(expired.len(), 1);
    assert!(store.poll_expired_suspensions(11_000).unwrap().is_empty());
}

#[test]
fn outbox_start_quiet_five_gates_digest_and_comms_history_feedback() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    // Quiet hours: 22:00 -> 08:00 UTC+8
    let policy = OutboxPolicy {
        quiet_hours: Some(QuietHoursConfig {
            start_hour: 22,
            start_minute: 0,
            end_hour: 8,
            end_minute: 0,
            utc_offset_minutes: 8 * 60,
        }),
        max_per_day: Some(2),
        max_per_hour: Some(1),
        dedupe_window_ms: 3_600_000,
        default_batch_key: "daily-digest".into(),
    };

    // 2026-12-01 23:00:00 +08:00 = 2026-12-01 15:00:00 UTC = 1796137200000 ms
    let night_2300 = 1_796_137_200_000u64;
    let morning_0800 = night_2300 + 9 * 3_600 * 1000;

    // 1) Normal message during quiet hours -> queued, shifted to 08:00 next morning
    let r1 = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            run_id: Some("r1".into()),
            channel: "slack".into(),
            priority: OutboxPriority::Normal,
            dedupe_key: Some("ci-fail-1".into()),
            batch_key: None,
            subject: "CI failed".into(),
            body: "Build #10 failed".into(),
            metadata_json: None,
            policy: policy.clone(),
            now_ms: night_2300,
        })
        .unwrap();
    assert_eq!(r1.status, "queued");
    assert_eq!(r1.not_before_ms, morning_0800);

    // 2) Duplicate dedupe_key inside window -> suppressed
    let r2 = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            run_id: Some("r2".into()),
            channel: "slack".into(),
            priority: OutboxPriority::Normal,
            dedupe_key: Some("ci-fail-1".into()),
            batch_key: None,
            subject: "CI failed again".into(),
            body: "Build #10 failed".into(),
            metadata_json: None,
            policy: policy.clone(),
            now_ms: night_2300 + 60_000,
        })
        .unwrap();
    assert_eq!(r2.status, "suppressed");
    assert_eq!(r2.suppression_reason.as_deref(), Some("dedupe_window"));

    // 3) Second non-duplicate normal message within 1 hour -> hits hourly quota (1) -> batched!
    let r3 = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            run_id: Some("r3".into()),
            channel: "slack".into(),
            priority: OutboxPriority::Normal,
            dedupe_key: Some("pr-2".into()),
            batch_key: None,
            subject: "PR updated".into(),
            body: "PR #2 ready".into(),
            metadata_json: None,
            policy: policy.clone(),
            now_ms: night_2300 + 120_000,
        })
        .unwrap();
    assert_eq!(r3.status, "batched");
    assert_eq!(r3.not_before_ms, morning_0800);

    // 4) Critical alert during quiet hours -> bypasses Quiet Hours & quotas immediately!
    let r4 = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            run_id: Some("r4".into()),
            channel: "pager".into(),
            priority: OutboxPriority::Critical,
            dedupe_key: Some("prod-down".into()),
            batch_key: None,
            subject: "Prod DB unreachable".into(),
            body: "Immediate action required".into(),
            metadata_json: None,
            policy,
            now_ms: night_2300 + 180_000,
        })
        .unwrap();
    assert_eq!(r4.status, "queued");
    assert_eq!(r4.not_before_ms, night_2300 + 180_000);

    // Only critical message is due at night
    let due_night = store.poll_due_outbox(night_2300 + 200_000, 10).unwrap();
    assert_eq!(due_night.len(), 1);
    assert_eq!(due_night[0].id, r4.message_id);

    // Deliver critical message -> atomically writes to `comms_history` memory slot!
    store
        .mark_outbox_delivered(MarkOutboxDeliveredCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            message_id: r4.message_id,
            now_ms: night_2300 + 201_000,
        })
        .unwrap();

    let comms = store
        .list_memory_documents(DEFAULT_TENANT_ID, "a1", Some(MemorySlot::CommsHistory))
        .unwrap();
    assert_eq!(comms.len(), 1);
    assert!(comms[0].body_markdown.contains("Prod DB unreachable"));
}

#[test]
fn run_group_budgets_taint_cascade_cancel_step_memo_and_multitenant_isolation() {
    let store = SqliteAgentStore::open_in_memory().unwrap();

    store
        .create_run_group(CreateRunGroupCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            root_agent_id: "root".into(),
            max_total_runs: Some(5),
            max_concurrent: 1,
            max_spawn_depth: 2,
            max_total_tokens: Some(1_000),
            max_total_cost_usd: None,
            tainted: false,
            now_ms: 100,
        })
        .unwrap();

    // Tenant B cannot see Tenant A's group
    assert!(store.get_run_group("tenant-b", "grp-1").unwrap().is_none());

    // Acquire slot 1 with parent_tainted = true -> taints RunGroup monotonically
    let adm = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r1".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_tainted: true,
            step_memo_key: Some("audit:a.ts".into()),
            input_digest: Some("sha-aaa".into()),
            now_ms: 200,
        })
        .unwrap();
    assert_eq!(adm, GroupSlotOutcome::Admitted { tainted: true });

    // Concurrency cap = 1 -> second concurrent run fails with QuotaExceeded
    let busy = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r2".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_tainted: false,
            step_memo_key: Some("audit:b.ts".into()),
            input_digest: Some("sha-bbb".into()),
            now_ms: 210,
        })
        .unwrap_err();
    assert!(matches!(busy, RuntimeError::QuotaExceeded(_)));

    // Complete r1 -> decrements runs_active, records Step Memo
    store
        .complete_run(CompleteRunCmd {
            tenant_id: "tenant-a".into(),
            run_id: "r1".into(),
            status: "completed".into(),
            output_json: json!({"verdict": "clean"}),
            tokens_used: 300,
            cost_used_usd: 0.01,
            lease: None,
            acked_inbox_ids: vec![],
            now_ms: 300,
        })
        .unwrap();

    // Retry same step_memo_key + input_digest -> instant 0-cost MemoHit!
    let hit = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r1-retry".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_tainted: false,
            step_memo_key: Some("audit:a.ts".into()),
            input_digest: Some("sha-aaa".into()),
            now_ms: 310,
        })
        .unwrap();
    assert_eq!(
        hit,
        GroupSlotOutcome::MemoHit {
            output_json: json!({"verdict": "clean"})
        }
    );

    // Depth check
    let deep = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r-deep".into(),
            agent_id: "worker".into(),
            parent_run_id: Some("r1".into()),
            spawn_depth: 3,
            parent_tainted: false,
            step_memo_key: None,
            input_digest: None,
            now_ms: 320,
        })
        .unwrap_err();
    assert!(matches!(deep, RuntimeError::QuotaExceeded(_)));

    // Start r2 and cascade-cancel the group
    let adm2 = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r2".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_tainted: false, // group taint MUST still propagate!
            step_memo_key: None,
            input_digest: None,
            now_ms: 330,
        })
        .unwrap();
    assert_eq!(adm2, GroupSlotOutcome::Admitted { tainted: true });

    let cancelled = store
        .cancel_run_group("tenant-a", "grp-1", "abort", 400)
        .unwrap();
    assert_eq!(cancelled, 1);
    let grp = store.get_run_group("tenant-a", "grp-1").unwrap().unwrap();
    assert_eq!(grp.status, "cancelled");
    assert_eq!(grp.tokens_used, 300);
}

#[test]
fn blob_store_range_read_and_markdown_memory_skill_sync() {
    let tmp = TempDir::new("ds-runtime-fs");
    let blobs = LocalFsBlobStore::new(tmp.path.join("blobs")).unwrap();

    let payload = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let put = blobs.put("tenant-x", payload).unwrap();
    assert!(put.blob_ref.starts_with("blob://tenant-x/"));

    let p1 = blobs.read_range(&put.blob_ref, 10, 8).unwrap();
    assert_eq!(p1.content, b"abcdefgh");
    assert!(p1.has_more);
    assert_eq!(p1.total_bytes, payload.len() as u64);

    let p2 = blobs.read_range(&put.blob_ref, 30, 20).unwrap();
    assert_eq!(p2.content, b"uvwxyz");
    assert!(!p2.has_more);

    // Path traversal blocked
    assert!(matches!(
        blobs.read_range("blob://../etc/0000000000000000000000000000000000000000000000000000000000000000", 0, 10),
        Err(RuntimeError::InvalidInput(_))
    ));

    // Memory guards + optimistic revision + bidirectional Markdown sync
    let store = SqliteAgentStore::open_in_memory().unwrap();
    let ro = store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            slot: MemorySlot::Instructions,
            name: "core".into(),
            summary: "Core rule".into(),
            body_markdown: "Stay helpful.".into(),
            pinned: true,
            source_run_id: None,
            updated_by: "model".into(),
            expected_revision: None,
            now_ms: 100,
        })
        .unwrap_err();
    assert!(matches!(ro, RuntimeError::ReadOnlySlot(_)));

    let doc1 = store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            slot: MemorySlot::Preferences,
            name: "format".into(),
            summary: "Use bullet lists".into(),
            body_markdown: "Prefer bullet lists.".into(),
            pinned: false,
            source_run_id: Some("r1".into()),
            updated_by: "model".into(),
            expected_revision: Some(0),
            now_ms: 100,
        })
        .unwrap();
    assert_eq!(doc1.revision, 1);

    // Optimistic revision conflict rejected
    let rev_err = store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            slot: MemorySlot::Preferences,
            name: "format".into(),
            summary: "Overwrite".into(),
            body_markdown: "Bad".into(),
            pinned: false,
            source_run_id: None,
            updated_by: "human".into(),
            expected_revision: Some(99),
            now_ms: 110,
        })
        .unwrap_err();
    assert!(matches!(rev_err, RuntimeError::RevisionConflict(_)));

    let mem_dir = tmp.path.join("memory");
    mirror_memory_doc_to_dir(&mem_dir, &doc1).unwrap();
    // Simulate human editing the mirrored file on disk
    let edited_path = mem_dir.join("preferences").join("format.md");
    let raw = fs::read_to_string(&edited_path).unwrap();
    fs::write(&edited_path, raw.replace("Prefer bullet lists.", "Prefer numbered lists.")).unwrap();

    let synced = sync_memory_dir_to_store(&store, DEFAULT_TENANT_ID, "a1", &mem_dir, 200).unwrap();
    assert_eq!(synced, 1);
    let updated = store
        .get_memory(DEFAULT_TENANT_ID, "a1", &doc1.id)
        .unwrap()
        .unwrap();
    assert_eq!(updated.revision, 2);
    assert!(updated.body_markdown.contains("Prefer numbered lists."));

    // Skill directory loader
    let skills_dir = tmp.path.join("skills").join("triage");
    fs::create_dir_all(&skills_dir).unwrap();
    fs::write(
        skills_dir.join("SKILL.md"),
        "---\nname: triage\ndescription: \"Triage incoming bugs\"\nallowed_tools: [\"read_issue\", \"label_issue\"]\nlease_turns: 6\n---\n\n1. Check repro steps.\n",
    )
    .unwrap();
    let loaded_skills =
        load_skills_from_dir(&store, DEFAULT_TENANT_ID, "*", &tmp.path.join("skills"), 300)
            .unwrap();
    assert_eq!(loaded_skills, 1);
    let catalog = store.list_skill_catalog(DEFAULT_TENANT_ID, "a1").unwrap();
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog[0].name, "triage");
    assert_eq!(catalog[0].allowed_tools, vec!["read_issue", "label_issue"]);
    assert_eq!(catalog[0].lease_turns, Some(6));
}
