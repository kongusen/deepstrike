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
use ds_runtime::subagent::ExecutionAction;
use ds_runtime::{
    AckWakeupCmd, AcquireGroupSlotCmd, BeginToolEffectCmd, BeginToolEffectOutcome,
    ChildApprovalClaim, ChildRunAuthorityCmd, ClaimOutboxCmd, ClaimReadyWakeupCmd, ClaimWakeupCmd,
    CommitSuspensionCmd, CompleteRunCmd, CreateRunCmd, CreateRunGroupCmd, DEFAULT_TENANT_ID,
    DelegationBinding, EnqueueOutboxCmd, FinishToolEffectCmd, GroupSlotOutcome, LeaseToken,
    ListChildRunsCmd, MarkOutboxDeliveredCmd, MarkOutboxFailedCmd, MemorySlot, MissedPolicy,
    NackWakeupCmd, OutboxPolicy, OutboxPriority, PushInboxCmd, QuietHoursConfig, RenewLeaseCmd,
    RuntimeError, SaveRunCheckpointCmd, TimerKind, ToolEffectStatus, UpsertMemoryCmd,
    UpsertTimerCmd,
};
use ds_store_sqlite::SqliteAgentStore;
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
            trigger_trust: None,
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
                        max_coalesced_events: None,
                        max_coalesced_bytes: None,
                        max_coalesced_tokens: None,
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
        trigger_trust: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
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
            trigger_trust: None,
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
                trigger_trust: None,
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
                trigger_trust: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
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
                max_coalesced_events: None,
                max_coalesced_bytes: None,
                max_coalesced_tokens: None,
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
            trigger_trust: None,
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
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();

    // Drive real ds-kernel into Suspend(Approval)
    let cfg = RunConfig {
        goal_attachments: Vec::new(),
        history: Vec::new(),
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
        offload_results: false,
        approval_timeout_ms: None,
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
        host_metadata: None,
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
            owner_id: None,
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
            follow_up_inbox_events: Vec::new(),
            tainted: false,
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
            owner_id: None,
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
            follow_up_inbox_events: Vec::new(),
            tainted: false,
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
    let due_night = store
        .claim_due_outbox(ClaimOutboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a1".into(),
            now_ms: night_2300 + 200_000,
            limit: 10,
            claim_ttl_ms: 60_000,
        })
        .unwrap();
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
            max_unfinished: None,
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
            token_grant: None,
            delegation: None,
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r1".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_lease: None,
            parent_tainted: true,
            step_memo_key: Some("audit:a.ts".into()),
            input_digest: Some("sha-aaa".into()),
            now_ms: 200,
        })
        .unwrap();
    assert_eq!(
        adm,
        GroupSlotOutcome::Admitted {
            tainted: true,
            token_grant: None
        }
    );

    // Concurrency cap = 1 -> second concurrent run fails with QuotaExceeded
    let busy = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            token_grant: None,
            delegation: None,
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r2".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_lease: None,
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
            owner_id: None,
            tenant_id: "tenant-a".into(),
            run_id: "r1".into(),
            status: "completed".into(),
            output_json: json!({"verdict": "clean"}),
            tokens_used: 300,
            cost_used_usd: 0.01,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 300,
        })
        .unwrap();

    // Retry same step_memo_key + input_digest -> instant 0-cost MemoHit!
    let hit = store
        .acquire_group_slot(AcquireGroupSlotCmd {
            token_grant: None,
            delegation: None,
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r1-retry".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_lease: None,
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
            token_grant: None,
            delegation: None,
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r-deep".into(),
            agent_id: "worker".into(),
            parent_run_id: Some("r1".into()),
            spawn_depth: 3,
            parent_lease: None,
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
            token_grant: None,
            delegation: None,
            tenant_id: "tenant-a".into(),
            group_id: "grp-1".into(),
            run_id: "r2".into(),
            agent_id: "worker".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_lease: None,
            parent_tainted: false, // group taint MUST still propagate!
            step_memo_key: None,
            input_digest: None,
            now_ms: 330,
        })
        .unwrap();
    assert_eq!(
        adm2,
        GroupSlotOutcome::Admitted {
            tainted: true,
            token_grant: None
        }
    );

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
        blobs.read_range(
            "blob://../etc/0000000000000000000000000000000000000000000000000000000000000000",
            0,
            10
        ),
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
            lease: None,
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
            lease: None,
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
            lease: None,
            now_ms: 110,
        })
        .unwrap_err();
    assert!(matches!(rev_err, RuntimeError::RevisionConflict(_)));

    let mem_dir = tmp.path.join("memory");
    mirror_memory_doc_to_dir(&mem_dir, &doc1).unwrap();
    // Simulate human editing the mirrored file on disk
    let edited_path = mem_dir.join("preferences").join("format.md");
    let raw = fs::read_to_string(&edited_path).unwrap();
    fs::write(
        &edited_path,
        raw.replace("Prefer bullet lists.", "Prefer numbered lists."),
    )
    .unwrap();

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
    let loaded_skills = load_skills_from_dir(
        &store,
        DEFAULT_TENANT_ID,
        "*",
        &tmp.path.join("skills"),
        300,
    )
    .unwrap();
    assert_eq!(loaded_skills, 1);
    let catalog = store.list_skill_catalog(DEFAULT_TENANT_ID, "a1").unwrap();
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog[0].name, "triage");
    assert_eq!(catalog[0].allowed_tools, vec!["read_issue", "label_issue"]);
    assert_eq!(catalog[0].lease_turns, Some(6));
}

fn enqueue_simple(
    store: &SqliteAgentStore,
    tenant: &str,
    agent: &str,
    subject: &str,
    now_ms: u64,
) -> String {
    store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: tenant.into(),
            agent_id: agent.into(),
            run_id: None,
            channel: "email".into(),
            priority: OutboxPriority::High,
            dedupe_key: Some(format!("dk-{subject}")),
            batch_key: None,
            subject: subject.into(),
            body: "body".into(),
            metadata_json: None,
            policy: OutboxPolicy {
                quiet_hours: None,
                max_per_day: None,
                max_per_hour: None,
                dedupe_window_ms: 3_600_000,
                default_batch_key: "digest".into(),
            },
            now_ms,
        })
        .unwrap()
        .message_id
}

fn claim(store: &SqliteAgentStore, tenant: &str, agent: &str, now_ms: u64) -> Vec<String> {
    store
        .claim_due_outbox(ClaimOutboxCmd {
            tenant_id: tenant.into(),
            agent_id: agent.into(),
            now_ms,
            limit: 10,
            claim_ttl_ms: 60_000,
        })
        .unwrap()
        .into_iter()
        .map(|m| {
            assert_eq!(m.status, "sending");
            assert_eq!(m.not_before_ms, now_ms + 60_000);
            m.subject
        })
        .collect()
}

#[test]
fn outbox_claim_is_scoped_to_one_agent_and_exclusive_until_marked_or_expired() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    let t0 = 1_000_000u64;
    enqueue_simple(&store, "t1", "ops", "ops-1", t0);
    let sales_id = enqueue_simple(&store, "t1", "sales", "sales-1", t0);
    enqueue_simple(&store, "t2", "ops", "other-tenant-ops", t0);

    // Each agent only ever sees its own tenant's messages.
    assert_eq!(
        claim(&store, "t1", "ops", t0 + 10),
        vec!["ops-1".to_string()]
    );
    assert_eq!(
        claim(&store, "t1", "sales", t0 + 10),
        vec!["sales-1".to_string()]
    );
    assert_eq!(
        claim(&store, "t2", "ops", t0 + 10),
        vec!["other-tenant-ops".to_string()]
    );

    // A claimed message is not handed to a second deliverer while the claim holds.
    assert!(claim(&store, "t1", "sales", t0 + 20).is_empty());

    // In-flight messages still count for dedupe: the same dedupe key is suppressed.
    let dup = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: "t1".into(),
            agent_id: "sales".into(),
            run_id: None,
            channel: "email".into(),
            priority: OutboxPriority::High,
            dedupe_key: Some("dk-sales-1".into()),
            batch_key: None,
            subject: "sales-1 again".into(),
            body: "body".into(),
            metadata_json: None,
            policy: OutboxPolicy {
                quiet_hours: None,
                max_per_day: None,
                max_per_hour: None,
                dedupe_window_ms: 3_600_000,
                default_batch_key: "digest".into(),
            },
            now_ms: t0 + 30,
        })
        .unwrap();
    assert_eq!(dup.status, "suppressed");

    // A failed delivery goes back to `queued` and is claimable after its retry delay.
    store
        .mark_outbox_failed(MarkOutboxFailedCmd {
            tenant_id: "t1".into(),
            message_id: sales_id.clone(),
            retry_after_ms: 5_000,
            now_ms: t0 + 40,
        })
        .unwrap();
    assert!(claim(&store, "t1", "sales", t0 + 1_000).is_empty());
    assert_eq!(
        claim(&store, "t1", "sales", t0 + 5_040),
        vec!["sales-1".to_string()]
    );

    // A claim nobody marked (the deliverer crashed) expires and the message is claimable again.
    assert!(claim(&store, "t1", "ops", t0 + 30_000).is_empty());
    assert_eq!(
        claim(&store, "t1", "ops", t0 + 60_010),
        vec!["ops-1".to_string()]
    );

    // Once delivered it is never claimed again, even after the claim would have expired.
    store
        .mark_outbox_delivered(MarkOutboxDeliveredCmd {
            tenant_id: "t1".into(),
            message_id: sales_id.clone(),
            now_ms: t0 + 5_050,
        })
        .unwrap();
    assert!(claim(&store, "t1", "sales", t0 + 500_000).is_empty());
    store
        .mark_outbox_failed(MarkOutboxFailedCmd {
            tenant_id: "t1".into(),
            message_id: sales_id,
            retry_after_ms: 0,
            now_ms: t0 + 500_000,
        })
        .unwrap();
    assert!(
        claim(&store, "t1", "sales", t0 + 600_000).is_empty(),
        "a late failure report must not resurrect a sent message"
    );
}

#[test]
fn tool_effect_journal_prevents_double_exec_and_replays_committed() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    let t0 = 1_700_000_000_000u64;

    // 1. Crash mid-flight after Intent -> retry sees InFlightUnknown (must NOT re-execute)
    let b1 = store
        .begin_tool_effect(BeginToolEffectCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "run:inbox:e1".into(),
            call_id: "call_deploy".into(),
            tool_name: "deploy_prod".into(),
            args_sha256: "abc".into(),
            side_effect: "write_irreversible".into(),
            lease: None,
            now_ms: t0,
        })
        .unwrap();
    assert_eq!(b1, BeginToolEffectOutcome::Proceed);

    let b2 = store
        .begin_tool_effect(BeginToolEffectCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "run:inbox:e1".into(),
            call_id: "call_deploy".into(),
            tool_name: "deploy_prod".into(),
            args_sha256: "abc".into(),
            side_effect: "write_irreversible".into(),
            lease: None,
            now_ms: t0 + 5_000,
        })
        .unwrap();
    assert_eq!(
        b2,
        BeginToolEffectOutcome::InFlightUnknown {
            tool_name: "deploy_prod".into(),
            started_at_ms: t0,
        }
    );

    // 2. Clean commit -> subsequent begin sees AlreadyCommitted with exact cached envelope
    let b3 = store
        .begin_tool_effect(BeginToolEffectCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "run:inbox:e2".into(),
            call_id: "call_notify".into(),
            tool_name: "send_email".into(),
            args_sha256: "def".into(),
            side_effect: "write_irreversible".into(),
            lease: None,
            now_ms: t0,
        })
        .unwrap();
    assert_eq!(b3, BeginToolEffectOutcome::Proceed);
    let env = json!({ "kind": "inline", "call_id": "call_notify", "content": "sent-ok", "is_error": false });
    store
        .finish_tool_effect(FinishToolEffectCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "run:inbox:e2".into(),
            call_id: "call_notify".into(),
            status: ToolEffectStatus::Committed,
            result_envelope_json: Some(env.clone()),
            lease: None,
            now_ms: t0 + 50,
        })
        .unwrap();
    let b4 = store
        .begin_tool_effect(BeginToolEffectCmd {
            owner_id: None,
            tenant_id: "default".into(),
            run_id: "run:inbox:e2".into(),
            call_id: "call_notify".into(),
            tool_name: "send_email".into(),
            args_sha256: "def".into(),
            side_effect: "write_irreversible".into(),
            lease: None,
            now_ms: t0 + 100,
        })
        .unwrap();
    assert_eq!(
        b4,
        BeginToolEffectOutcome::AlreadyCommitted {
            result_envelope_json: env
        }
    );
}

#[test]
fn business_call_binding_and_original_journal_are_atomic_across_connections() {
    use ds_runtime::{ListToolEffectsCmd, business};
    use ds_store_sqlite::sqlite_ffi::SqliteConn;
    let dir = TempDir::new("business-reservation");
    let path = dir.path.join("effects.sqlite");
    let open = || SqliteAgentStore::open(&path).unwrap();
    let base = BeginToolEffectCmd {
        owner_id: None,
        tenant_id: "shipping".into(),
        run_id: "run".into(),
        call_id: "send".into(),
        tool_name: "ship".into(),
        args_sha256: "a".repeat(64),
        side_effect: "write_irreversible".into(),
        lease: None,
        now_ms: 100,
    };
    let key = business::key(&base.tenant_id, "order:订单/12").unwrap();
    {
        let store = open();
        let db = SqliteConn::open(path.to_str().unwrap()).unwrap();
        db.execute_batch(
            "CREATE TRIGGER fail_intent BEFORE INSERT ON tool_effect_journal
                BEGIN SELECT RAISE(ABORT, 'intent crash'); END;",
        )
        .unwrap();
        let error = store
            .begin_business_effect(base.clone(), key.clone())
            .unwrap_err();
        assert!(error.to_string().contains("intent crash"));
        db.execute_batch("DROP TRIGGER fail_intent").unwrap();
        let mut q = db.prepare("SELECT 1 FROM tool_business_calls").unwrap();
        assert!(!q.step_row().unwrap());
    }
    let stores: Vec<_> = (0..8).map(|_| open()).collect();
    let barrier = std::sync::Barrier::new(stores.len());
    let calls: Vec<_> = (0..stores.len())
        .map(|i| BeginToolEffectCmd {
            run_id: format!("run{i}"),
            call_id: format!("call{i}"),
            ..base.clone()
        })
        .collect();
    let outcomes = thread::scope(|scope| {
        let tasks: Vec<_> = stores
            .iter()
            .zip(&calls)
            .map(|(store, cmd)| {
                let barrier = &barrier;
                let key = key.clone();
                scope.spawn(move || {
                    barrier.wait();
                    store.begin_business_effect(cmd.clone(), key).unwrap()
                })
            })
            .collect();
        tasks
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| **o == BeginToolEffectOutcome::Proceed)
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, BeginToolEffectOutcome::InFlightUnknown { .. }))
            .count(),
        7
    );
    drop(stores);
    let store = open();
    let journal = store
        .list_tool_effects(ListToolEffectsCmd {
            tenant_id: base.tenant_id.clone(),
            run_id: None,
            status: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(journal.len(), 1);
    let original = &journal[0];
    assert_eq!(original.business_key_hash.as_ref(), Some(&key));
    let env = json!({"kind":"async_pending","call_id":original.call_id,"external_job_id":"job","summary":"shipping"});
    store
        .finish_tool_effect(FinishToolEffectCmd {
            owner_id: None,
            tenant_id: base.tenant_id.clone(),
            run_id: original.run_id.clone(),
            call_id: original.call_id.clone(),
            status: ToolEffectStatus::Committed,
            result_envelope_json: Some(env.clone()),
            lease: None,
            now_ms: 101,
        })
        .unwrap();
    for cmd in calls {
        let mut expected = env.clone();
        expected["call_id"] = json!(cmd.call_id);
        assert_eq!(
            store
                .begin_business_effect(cmd.clone(), key.clone())
                .unwrap(),
            BeginToolEffectOutcome::AlreadyCommitted {
                result_envelope_json: expected
            }
        );
        assert!(store.begin_tool_effect(cmd).is_err());
    }
}

#[test]
fn claim_next_ready_wakeup_picks_highest_priority_unleased_agent() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    let t0 = 1_700_000_000_000u64;
    store
        .push_inbox(PushInboxCmd {
            tenant_id: "default".into(),
            agent_id: "ops".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 10,
            payload_json: json!({ "goal": "low prio" }),
            max_attempts: 5,
            available_at_ms: t0,
            now_ms: t0,
        })
        .unwrap();
    store
        .push_inbox(PushInboxCmd {
            tenant_id: "default".into(),
            agent_id: "sales".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 90,
            payload_json: json!({ "goal": "high prio" }),
            max_attempts: 5,
            available_at_ms: t0,
            now_ms: t0,
        })
        .unwrap();

    let agents = vec!["ops".into(), "sales".into()];
    let w1 = store
        .claim_next_ready_wakeup(ClaimReadyWakeupCmd {
            tenant_id: "default".into(),
            agent_ids: agents.clone(),
            worker_id: "sched-1".into(),
            lease_ms: 10_000,
            now_ms: t0,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .expect("sales first");
    assert_eq!(w1.primary.agent_id, "sales");

    // While sales is leased, next claim picks ops instead of stalling!
    let w2 = store
        .claim_next_ready_wakeup(ClaimReadyWakeupCmd {
            tenant_id: "default".into(),
            agent_ids: agents.clone(),
            worker_id: "sched-1".into(),
            lease_ms: 10_000,
            now_ms: t0 + 100,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .expect("ops second");
    assert_eq!(w2.primary.agent_id, "ops");

    assert!(
        store
            .claim_next_ready_wakeup(ClaimReadyWakeupCmd {
                tenant_id: "default".into(),
                agent_ids: agents,
                worker_id: "sched-1".into(),
                lease_ms: 10_000,
                now_ms: t0 + 200,
                max_coalesced_events: None,
                max_coalesced_bytes: None,
                max_coalesced_tokens: None,
            })
            .unwrap()
            .is_none()
    );
}

fn create_run_cmd(run_id: &str, now_ms: u64) -> CreateRunCmd {
    CreateRunCmd {
        tenant_id: DEFAULT_TENANT_ID.into(),
        run_id: run_id.into(),
        agent_id: "ops".into(),
        group_id: None,
        parent_run_id: None,
        spawn_depth: 0,
        thread_id: None,
        step_memo_key: None,
        input_digest: None,
        tainted: false,
        now_ms,
    }
}

/// A kernel that dispatched an irreversible call and has not received its result.
fn kernel_awaiting_charge(run_id: &str) -> (RunKernel, Vec<ds_kernel::EffectEnvelope>) {
    let cfg = RunConfig {
        goal_attachments: Vec::new(),
        history: Vec::new(),
        run_id: run_id.into(),
        goal: "Charge the customer once".into(),
        system_prompt: "You are a billing agent.".into(),
        directives: vec![],
        initial_knowledge: vec![],
        memory_index: vec![],
        memory_writes_enabled: false,
        skills: vec![],
        tools: vec![ToolSchema {
            name: "charge".into(),
            description: "Charge a card".into(),
            parameters: json!({"type": "object"}),
        }],
        offload_results: false,
        approval_timeout_ms: None,
        exposure_baseline: None,
        governance: GovernancePolicy::default(),
        repeat_fuse: Default::default(),
        budget: Default::default(),
        context: Default::default(),
        prompt_budget: Default::default(),
        host_metadata: None,
    };
    let (mut kernel, out1) = RunKernel::start(cfg, 1_000).unwrap();
    let out2 = kernel
        .step(
            KernelInput::ProviderTurn {
                effect_id: out1.effects[0].effect_id.clone(),
                turn: ProviderTurnResult {
                    content: String::new(),
                    tool_calls: vec![ToolCall {
                        id: "toolu_01charge".into(),
                        name: "charge".into(),
                        arguments: json!({"amount_cents": 500}),
                    }],
                    usage: None,
                    replay_envelope: None,
                },
            },
            1_010,
        )
        .unwrap();
    assert!(matches!(
        out2.effects[0].effect,
        KernelEffect::ExecuteTools { .. }
    ));
    (kernel, out2.effects)
}

#[test]
fn create_run_is_idempotent_so_a_retried_wakeup_can_start_again() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    store
        .create_run(create_run_cmd("run:inbox:evt-1", 1_000))
        .unwrap();
    store
        .create_run(create_run_cmd("run:inbox:evt-1", 2_000))
        .expect("the retry of a wakeup re-creates the same deterministic run id");
}

#[test]
fn run_checkpoint_round_trips_is_fenced_and_is_cleared_when_the_run_settles() {
    let store = SqliteAgentStore::open_in_memory()
        .unwrap()
        .with_codec(Arc::new(XorCodec(0x33)));
    store
        .push_inbox(PushInboxCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "ops".into(),
            source: "webhook".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({"goal": "charge"}),
            max_attempts: 5,
            available_at_ms: 1_000,
            now_ms: 1_000,
        })
        .unwrap();
    let claim = |worker: &str, now_ms: u64| {
        store
            .claim_next_wakeup(ClaimWakeupCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "ops".into(),
                worker_id: worker.into(),
                lease_ms: 30_000,
                now_ms,
                max_coalesced_events: None,
                max_coalesced_bytes: None,
                max_coalesced_tokens: None,
            })
            .unwrap()
            .expect("wakeup")
    };
    let first = claim("w1", 2_000);
    let run_id = "run:inbox:evt";
    store.create_run(create_run_cmd(run_id, 2_000)).unwrap();

    let (kernel, dispatched) = kernel_awaiting_charge(run_id);
    let save = |lease: &LeaseToken, now_ms: u64| {
        store.save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: run_id.into(),
            agent_id: "ops".into(),
            tainted: true,
            snapshot: kernel.snapshot(),
            lease: Some(lease.clone()),
            now_ms,
        })
    };
    save(&first.lease, 2_100).unwrap();

    let cp = store
        .load_run_checkpoint(DEFAULT_TENANT_ID, run_id)
        .unwrap()
        .expect("checkpoint");
    assert_eq!(cp.agent_id, "ops");
    assert!(cp.tainted);
    assert_eq!(cp.saved_at_ms, 2_100);
    assert_eq!(
        cp.snapshot,
        kernel.snapshot(),
        "decoded through the codec unchanged"
    );
    assert!(
        store
            .load_run_checkpoint("other-tenant", run_id)
            .unwrap()
            .is_none()
    );

    // Restored in another process, the kernel re-issues the very same call.
    let mut restored = RunKernel::restore(cp.snapshot).unwrap();
    assert_eq!(restored.outstanding_effects().unwrap().effects, dispatched);

    // Once another worker owns the agent, the old worker can no longer move the checkpoint.
    let second = claim("w2", 40_000);
    assert!(
        save(&first.lease, 40_100).is_err(),
        "a stale lease must be fenced off"
    );
    save(&second.lease, 40_200).unwrap();

    store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: run_id.into(),
            status: "completed".into(),
            output_json: json!({"output": "charged"}),
            tokens_used: 0,
            cost_used_usd: 0.0,
            lease: Some(second.lease.clone()),
            acked_inbox_ids: vec![second.primary.id.clone()],
            follow_up_inbox_events: vec![],
            now_ms: 40_300,
        })
        .unwrap();
    assert!(
        store
            .load_run_checkpoint(DEFAULT_TENANT_ID, run_id)
            .unwrap()
            .is_none()
    );

    // Suspending also clears it: a resumed run must not fall back to an older checkpoint.
    let (kernel_b, _) = kernel_awaiting_charge("run-b");
    store
        .save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-b".into(),
            agent_id: "ops".into(),
            tainted: false,
            snapshot: kernel_b.snapshot(),
            lease: None,
            now_ms: 50_000,
        })
        .unwrap();
    store
        .commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-b".into(),
            agent_id: "ops".into(),
            lease: None,
            suspension_id: "run-b-susp-1".into(),
            kind: ds_kernel::SuspensionKind::Approval { requests: vec![] },
            expires_at_ms: None,
            snapshot: kernel_b.snapshot(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: Vec::new(),
            tainted: false,
            now_ms: 50_100,
        })
        .unwrap();
    assert!(
        store
            .load_run_checkpoint(DEFAULT_TENANT_ID, "run-b")
            .unwrap()
            .is_none()
    );
}

#[test]
fn inbox_coalescing_caps_trigger_trust_migration_and_tenant_polls() {
    // 1) Coalescing caps by event count, byte length, and token count (preserving FIFO order).
    let store = SqliteAgentStore::open_in_memory().unwrap();
    for i in 0..6u64 {
        store
            .push_inbox(PushInboxCmd {
                tenant_id: DEFAULT_TENANT_ID.into(),
                agent_id: "a-cap".into(),
                source: "custom_webhook_v2".into(),
                kind: "event".into(),
                trigger_trust: None,
                dedupe_key: None,
                coalesce_key: Some("burst".into()),
                priority: 50,
                payload_json: json!({ "idx": i, "msg": "alpha beta gamma delta epsilon" }),
                max_attempts: 5,
                available_at_ms: 100,
                now_ms: 100 + i,
            })
            .unwrap();
    }

    // Zero caps are rejected.
    assert!(matches!(
        store.claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-cap".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 200,
            max_coalesced_events: Some(0),
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        }),
        Err(RuntimeError::InvalidInput(_))
    ));

    // Cap to 2 events: primary + 1 coalesced, 3 stay pending.
    let b1 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-cap".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 200,
            max_coalesced_events: Some(2),
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(
        b1.primary.trigger_trust.as_deref(),
        Some("untrusted_external")
    );
    assert_eq!(b1.coalesced_count, 2);
    assert_eq!(b1.primary.payload_json["idx"], 0);
    assert_eq!(b1.coalesced_items[0].payload_json["idx"], 1);
    let ack1: Vec<String> = std::iter::once(b1.primary.id.clone())
        .chain(b1.coalesced_items.iter().map(|c| c.id.clone()))
        .collect();
    store
        .ack_wakeup(AckWakeupCmd {
            lease: b1.lease,
            event_ids: ack1,
            release_lease: true,
            now_ms: 201,
        })
        .unwrap();

    // Byte cap smaller than primary still claims primary alone (never starves).
    let b2 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-cap".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 202,
            max_coalesced_events: None,
            max_coalesced_bytes: Some(10),
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(b2.coalesced_count, 1);
    assert_eq!(b2.primary.payload_json["idx"], 2);
    store
        .ack_wakeup(AckWakeupCmd {
            lease: b2.lease,
            event_ids: vec![b2.primary.id],
            release_lease: true,
            now_ms: 203,
        })
        .unwrap();

    // Token cap lets primary + 1 fit when cap covers two payloads, leaving idx=5.
    let single_tokens = ds_kernel::count_tokens(&b2.primary.payload_json.to_string()) as usize;
    let b3 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-cap".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 204,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: Some(single_tokens * 2 + 2),
        })
        .unwrap()
        .unwrap();
    assert_eq!(b3.primary.payload_json["idx"], 3);
    assert_eq!(b3.coalesced_count, 2);
    let ack3: Vec<String> = std::iter::once(b3.primary.id.clone())
        .chain(b3.coalesced_items.iter().map(|c| c.id.clone()))
        .collect();
    store
        .ack_wakeup(AckWakeupCmd {
            lease: b3.lease,
            event_ids: ack3,
            release_lease: true,
            now_ms: 205,
        })
        .unwrap();
    let b4 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-cap".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 206,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(b4.primary.payload_json["idx"], 5);
    assert_eq!(b4.coalesced_count, 1);

    // 2) Atomic commit_suspension follow_up_inbox_events + cross-tenant rejection.
    let (kernel_c, _) = kernel_awaiting_charge("run-follow");
    assert!(matches!(
        store.commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-follow".into(),
            agent_id: "pm".into(),
            lease: None,
            suspension_id: "susp-follow-bad".into(),
            kind: ds_kernel::SuspensionKind::ChildRuns {
                call_id: "c1".into(),
                child_run_ids: vec!["peer:rev:c1".into()],
                wait_mode: ds_kernel::WaitMode::All,
                metadata: None,
            },
            expires_at_ms: None,
            snapshot: kernel_c.snapshot(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![PushInboxCmd {
                tenant_id: "t2".into(),
                agent_id: "rev".into(),
                source: "agent".into(),
                kind: "peer_request".into(),
                trigger_trust: Some("trusted".into()),
                dedupe_key: None,
                coalesce_key: None,
                priority: 70,
                payload_json: json!({ "goal": "cross-tenant" }),
                max_attempts: 5,
                available_at_ms: 100,
                now_ms: 100,
            }],
            tainted: false,
            now_ms: 100,
        }),
        Err(RuntimeError::InvalidInput(_))
    ));
    assert!(
        store
            .load_suspension("t1", "susp-follow-bad")
            .unwrap()
            .is_none()
    );

    store
        .commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-follow".into(),
            agent_id: "pm".into(),
            lease: None,
            suspension_id: "susp-follow-ok".into(),
            kind: ds_kernel::SuspensionKind::ChildRuns {
                call_id: "c1".into(),
                child_run_ids: vec!["peer:rev:c1".into()],
                wait_mode: ds_kernel::WaitMode::All,
                metadata: None,
            },
            expires_at_ms: Some(5_000),
            snapshot: kernel_c.snapshot(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![PushInboxCmd {
                tenant_id: "t1".into(),
                agent_id: "rev".into(),
                source: "agent".into(),
                kind: "peer_request".into(),
                trigger_trust: Some("trusted".into()),
                dedupe_key: Some("peer-follow-1".into()),
                coalesce_key: None,
                priority: 70,
                payload_json: json!({ "goal": "check" }),
                max_attempts: 5,
                available_at_ms: 100,
                now_ms: 100,
            }],
            tainted: false,
            now_ms: 100,
        })
        .unwrap();
    let rev_b = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: "t1".into(),
            agent_id: "rev".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 200,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(rev_b.primary.kind, "peer_request");

    // 3) Tenant-scoped timer and suspension polls leave other tenants untouched.
    store
        .upsert_timer(ds_runtime::UpsertTimerCmd {
            tenant_id: "t1".into(),
            agent_id: "a".into(),
            kind: ds_runtime::TimerKind::Followup,
            name: "f-t1".into(),
            cron_expr: None,
            timezone: "UTC".into(),
            next_fire_at_ms: Some(1_000),
            missed_policy: ds_runtime::MissedPolicy::Coalesce,
            payload_json: json!({ "goal": "t1" }),
            created_by: "host".into(),
            now_ms: 100,
        })
        .unwrap();
    store
        .upsert_timer(ds_runtime::UpsertTimerCmd {
            tenant_id: "t2".into(),
            agent_id: "a".into(),
            kind: ds_runtime::TimerKind::Followup,
            name: "f-t2".into(),
            cron_expr: None,
            timezone: "UTC".into(),
            next_fire_at_ms: Some(1_000),
            missed_policy: ds_runtime::MissedPolicy::Coalesce,
            payload_json: json!({ "goal": "t2" }),
            created_by: "host".into(),
            now_ms: 100,
        })
        .unwrap();
    let fired_t1 = store.poll_due_timers_for_tenant("t1", 2_000).unwrap();
    assert_eq!(fired_t1.len(), 1);
    assert_eq!(fired_t1[0].name, "f-t1");
    assert_eq!(store.list_timers("t2", "a").unwrap().len(), 1);

    let (kernel_t2, _) = kernel_awaiting_charge("run-t2-exp");
    store
        .commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: "t2".into(),
            run_id: "run-t2-exp".into(),
            agent_id: "a2".into(),
            lease: None,
            suspension_id: "susp-t2-exp".into(),
            kind: ds_kernel::SuspensionKind::Approval { requests: vec![] },
            expires_at_ms: Some(5_000),
            snapshot: kernel_t2.snapshot(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![],
            tainted: false,
            now_ms: 100,
        })
        .unwrap();
    let exp_t1 = store
        .poll_expired_suspensions_for_tenant("t1", 6_000)
        .unwrap();
    assert_eq!(exp_t1.len(), 1);
    assert_eq!(exp_t1[0].suspension_id, "susp-follow-ok");
    let exp_t2 = store
        .poll_expired_suspensions_for_tenant("t2", 6_000)
        .unwrap();
    assert_eq!(exp_t2.len(), 1);
    assert_eq!(exp_t2[0].suspension_id, "susp-t2-exp");

    // 4) Legacy SQLite DB without trigger_trust column migrates cleanly via open().
    let tmp_legacy = TempDir::new("ds-legacy-inbox");
    let legacy_db = tmp_legacy.path.join("legacy.db");
    {
        let conn = ds_store_sqlite::SqliteAgentStore::open(&legacy_db).unwrap();
        drop(conn);
        // Simulate pre-0.3.1 table lacking trigger_trust by recreating inbox_events without it.
        let status = std::process::Command::new("sqlite3")
            .arg(&legacy_db)
            .arg(
                "DROP TABLE inbox_events; CREATE TABLE inbox_events (
                    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default',
                    agent_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
                    dedupe_key TEXT, coalesce_key TEXT, priority INTEGER NOT NULL DEFAULT 50,
                    payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
                    claim_generation INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL DEFAULT 5, available_at INTEGER NOT NULL,
                    created_at INTEGER NOT NULL, processed_at INTEGER, last_error TEXT
                ); INSERT INTO inbox_events VALUES('legacy-1','default','a','webhook','ev',NULL,NULL,50,'{\"goal\":\"hi\"}','pending',NULL,0,5,1,1,NULL,NULL);",
            )
            .status();
        if let Ok(st) = status {
            if st.success() {
                let reopened = SqliteAgentStore::open(&legacy_db).unwrap();
                let leg = reopened
                    .claim_next_wakeup(ClaimWakeupCmd {
                        tenant_id: "default".into(),
                        agent_id: "a".into(),
                        worker_id: "w".into(),
                        lease_ms: 10_000,
                        now_ms: 100,
                        max_coalesced_events: None,
                        max_coalesced_bytes: None,
                        max_coalesced_tokens: None,
                    })
                    .unwrap()
                    .unwrap();
                assert_eq!(leg.primary.id, "legacy-1");
                assert_eq!(leg.primary.trigger_trust, None);
            }
        }
    }

    // 5) claim_next_ready_wakeup rejects invalid 0 coalescing caps even when queue is empty,
    // and complete_run atomically inserts follow_up_inbox_events & rejects cross-tenant events.
    let err_zero = store
        .claim_next_ready_wakeup(ClaimReadyWakeupCmd {
            tenant_id: "t1".into(),
            agent_ids: vec!["nobody".into()],
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 100,
            max_coalesced_events: Some(0),
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap_err();
    assert!(matches!(err_zero, RuntimeError::InvalidInput(_)));

    let err_cross = store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-complete-cross".into(),
            status: "completed".into(),
            output_json: json!({"output": "ok"}),
            tokens_used: 0,
            cost_used_usd: 0.0,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![PushInboxCmd {
                tenant_id: "t2".into(),
                agent_id: "pm".into(),
                source: "agent".into(),
                kind: "suspension_resolved".into(),
                trigger_trust: Some("trusted".into()),
                dedupe_key: None,
                coalesce_key: None,
                priority: 90,
                payload_json: json!({"suspension_id": "s1"}),
                max_attempts: 5,
                available_at_ms: 200,
                now_ms: 200,
            }],
            now_ms: 200,
        })
        .unwrap_err();
    assert!(matches!(err_cross, RuntimeError::InvalidInput(_)));

    store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-complete-ok".into(),
            status: "completed".into(),
            output_json: json!({"output": "ok"}),
            tokens_used: 0,
            cost_used_usd: 0.0,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![PushInboxCmd {
                tenant_id: "t1".into(),
                agent_id: "pm-reply".into(),
                source: "agent".into(),
                kind: "suspension_resolved".into(),
                trigger_trust: Some("trusted".into()),
                dedupe_key: Some("child_res:susp-complete".into()),
                coalesce_key: None,
                priority: 90,
                payload_json: json!({
                    "suspension_id": "susp-complete",
                    "child_runs_result": { "call_id": "c1", "output": "ok", "is_error": false }
                }),
                max_attempts: 5,
                available_at_ms: 200,
                now_ms: 200,
            }],
            now_ms: 200,
        })
        .unwrap();
    let reply_claimed = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: "t1".into(),
            agent_id: "pm-reply".into(),
            worker_id: "w".into(),
            lease_ms: 10_000,
            now_ms: 200,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(reply_claimed.primary.kind, "suspension_resolved");
}

#[test]
fn p0_and_p1_store_invariants_enforced() {
    let store = SqliteAgentStore::open_in_memory().unwrap();

    // P0-1: Fencing generation is monotonic across release_lease (never resets to 1).
    let b0 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: "t1".into(),
            agent_id: "a-gen".into(),
            worker_id: "w1".into(),
            lease_ms: 5_000,
            now_ms: 100,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap();
    assert!(b0.is_none()); // Empty queue claimed -> released (gen 1 consumed)
    store
        .push_inbox(PushInboxCmd {
            tenant_id: "t1".into(),
            agent_id: "a-gen".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: Some("trusted".into()),
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({ "goal": "g1" }),
            max_attempts: 3,
            available_at_ms: 100,
            now_ms: 100,
        })
        .unwrap();
    let b1 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: "t1".into(),
            agent_id: "a-gen".into(),
            worker_id: "w1".into(),
            lease_ms: 5_000,
            now_ms: 110,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(b1.lease.generation, 2);
    store
        .ack_wakeup(AckWakeupCmd {
            lease: b1.lease.clone(),
            event_ids: vec![b1.primary.id.clone()],
            release_lease: true,
            now_ms: 120,
        })
        .unwrap();
    // Stale lease is rejected even after release.
    let stale_err = store
        .ack_wakeup(AckWakeupCmd {
            lease: b1.lease.clone(),
            event_ids: vec![],
            release_lease: false,
            now_ms: 121,
        })
        .unwrap_err();
    assert!(matches!(stale_err, RuntimeError::FencingRejected(_)));

    store
        .push_inbox(PushInboxCmd {
            tenant_id: "t1".into(),
            agent_id: "a-gen".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: Some("trusted".into()),
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({ "goal": "g2" }),
            max_attempts: 3,
            available_at_ms: 120,
            now_ms: 120,
        })
        .unwrap();
    let b2 = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: "t1".into(),
            agent_id: "a-gen".into(),
            worker_id: "w2".into(),
            lease_ms: 5_000,
            now_ms: 130,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(b2.lease.generation, 3);

    // P0-2 & P0-3: Effect identity mismatch & terminal state protection.
    assert_eq!(
        store
            .begin_tool_effect(BeginToolEffectCmd {
                owner_id: None,
                tenant_id: "t1".into(),
                run_id: "run-eff".into(),
                call_id: "c1".into(),
                tool_name: "charge".into(),
                args_sha256: "sha-1".into(),
                side_effect: "write_irreversible".into(),
                lease: None,
                now_ms: 200,
            })
            .unwrap(),
        BeginToolEffectOutcome::Proceed
    );
    let mismatch = store
        .begin_tool_effect(BeginToolEffectCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-eff".into(),
            call_id: "c1".into(),
            tool_name: "charge".into(),
            args_sha256: "sha-DIFFERENT".into(),
            side_effect: "write_irreversible".into(),
            lease: None,
            now_ms: 201,
        })
        .unwrap_err();
    assert!(matches!(mismatch, RuntimeError::InvalidInput(_)));
    let revert_err = store
        .finish_tool_effect(FinishToolEffectCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-eff".into(),
            call_id: "c1".into(),
            status: ToolEffectStatus::Intent,
            result_envelope_json: None,
            lease: None,
            now_ms: 202,
        })
        .unwrap_err();
    assert!(matches!(revert_err, RuntimeError::InvalidInput(_)));
    store
        .finish_tool_effect(FinishToolEffectCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-eff".into(),
            call_id: "c1".into(),
            status: ToolEffectStatus::Committed,
            result_envelope_json: Some(
                json!({"kind":"inline","call_id":"c1","content":"ok","is_error":false}),
            ),
            lease: None,
            now_ms: 203,
        })
        .unwrap();
    let overwrite_err = store
        .finish_tool_effect(FinishToolEffectCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "run-eff".into(),
            call_id: "c1".into(),
            status: ToolEffectStatus::Failed,
            result_envelope_json: Some(
                json!({"kind":"inline","call_id":"c1","content":"bad","is_error":true}),
            ),
            lease: None,
            now_ms: 204,
        })
        .unwrap_err();
    assert!(matches!(overwrite_err, RuntimeError::RevisionConflict(_)));

    // P0-5: Cancelled run preserved on complete_run, negative cost rejected, and checkpoint clears suspension.
    store
        .create_run_group(CreateRunGroupCmd {
            tenant_id: "t1".into(),
            group_id: "grp-c".into(),
            root_agent_id: "a1".into(),
            max_total_runs: Some(5),
            max_concurrent: 2,
            max_unfinished: None,
            max_spawn_depth: 2,
            max_total_tokens: Some(1000),
            max_total_cost_usd: Some(10.0),
            tainted: false,
            now_ms: 300,
        })
        .unwrap();
    store
        .acquire_group_slot(AcquireGroupSlotCmd {
            token_grant: None,
            delegation: None,
            tenant_id: "t1".into(),
            group_id: "grp-c".into(),
            run_id: "r-canc".into(),
            agent_id: "a1".into(),
            parent_run_id: None,
            spawn_depth: 1,
            parent_lease: None,
            parent_tainted: false,
            step_memo_key: None,
            input_digest: None,
            now_ms: 301,
        })
        .unwrap();
    assert_eq!(
        store
            .cancel_run_group("t1", "grp-c", "user_stop", 302)
            .unwrap(),
        1
    );
    let neg_cost = store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "r-canc".into(),
            status: "completed".into(),
            output_json: json!({}),
            tokens_used: 10,
            cost_used_usd: -0.5,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 303,
        })
        .unwrap_err();
    assert!(matches!(neg_cost, RuntimeError::InvalidInput(_)));
    store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: "t1".into(),
            run_id: "r-canc".into(),
            status: "completed".into(),
            output_json: json!({"output":"late"}),
            tokens_used: 100,
            cost_used_usd: 1.5,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 304,
        })
        .unwrap();
    let grp_after = store.get_run_group("t1", "grp-c").unwrap().unwrap();
    assert_eq!(grp_after.status, "cancelled");
    assert_eq!(grp_after.runs_active, 0);

    // P1-1: mark_outbox_delivered is idempotent (only 1 comms_history line, attempts=1).
    let enq = store
        .enqueue_outbox(EnqueueOutboxCmd {
            tenant_id: "t1".into(),
            agent_id: "a-out".into(),
            run_id: None,
            channel: "email".into(),
            priority: OutboxPriority::Normal,
            dedupe_key: Some("dk-1".into()),
            batch_key: None,
            subject: "Alert".into(),
            body: "Body".into(),
            metadata_json: None,
            policy: OutboxPolicy::default(),
            now_ms: 400,
        })
        .unwrap();
    let _claimed = store
        .claim_due_outbox(ClaimOutboxCmd {
            tenant_id: "t1".into(),
            agent_id: "a-out".into(),
            now_ms: 401,
            limit: 10,
            claim_ttl_ms: 60_000,
        })
        .unwrap();
    store
        .mark_outbox_delivered(MarkOutboxDeliveredCmd {
            tenant_id: "t1".into(),
            message_id: enq.message_id.clone(),
            now_ms: 402,
        })
        .unwrap();
    store
        .mark_outbox_delivered(MarkOutboxDeliveredCmd {
            tenant_id: "t1".into(),
            message_id: enq.message_id.clone(),
            now_ms: 403,
        })
        .unwrap();
    let ob = store.list_outbox("t1", "a-out").unwrap();
    assert_eq!(ob[0].attempts, 1);
    let comms = store
        .list_memory_documents("t1", "a-out", Some(MemorySlot::CommsHistory))
        .unwrap();
    assert_eq!(comms.len(), 1);
    assert_eq!(comms[0].revision, 1);

    // P1-2: model cannot set pinned=true, and stale lease is fenced.
    let pin_err = store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: "t1".into(),
            agent_id: "a-out".into(),
            slot: MemorySlot::Preferences,
            name: "p".into(),
            summary: "s".into(),
            body_markdown: "b".into(),
            pinned: true,
            source_run_id: None,
            updated_by: "model".into(),
            expected_revision: None,
            lease: None,
            now_ms: 410,
        })
        .unwrap_err();
    assert!(matches!(pin_err, RuntimeError::ReadOnlySlot(_)));
    let lease_err = store
        .upsert_memory(UpsertMemoryCmd {
            tenant_id: "t1".into(),
            agent_id: "a-out".into(),
            slot: MemorySlot::Preferences,
            name: "p".into(),
            summary: "s".into(),
            body_markdown: "b".into(),
            pinned: false,
            source_run_id: None,
            updated_by: "model".into(),
            expected_revision: None,
            lease: Some(LeaseToken {
                tenant_id: "t1".into(),
                agent_id: "a-out".into(),
                worker_id: "stale".into(),
                generation: 99,
                expires_at_ms: 999_999,
            }),
            now_ms: 411,
        })
        .unwrap_err();
    assert!(matches!(lease_err, RuntimeError::FencingRejected(_)));
}

#[test]
fn upgrade_from_v0_3_0_sqlite_schema_and_data_preserves_state() {
    let tmp = TempDir::new("ds-upgrade-030-031");
    let db_path = tmp.path.join("v030.db");
    let (k_030, _) = kernel_awaiting_charge("run-v030-susp");
    let snap_030 = k_030.snapshot();
    let mut snap_val = serde_json::to_value(&snap_030).unwrap();
    // Strip 0.3.1 optional fields to simulate exact 0.3.0 snapshot payload.
    snap_val
        .get_mut("config")
        .and_then(|c| c.as_object_mut())
        .map(|m| {
            m.remove("host_metadata");
            m.remove("goal_attachments");
            m.remove("history");
        });
    let snap_bytes = serde_json::to_vec(&snap_val).unwrap();
    let blob_hex: String = snap_bytes.iter().map(|b| format!("{b:02x}")).collect();

    let v030_sql = format!(
        "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
         INSERT INTO schema_migrations VALUES (1, 1000);
         CREATE TABLE agent_leases (tenant_id TEXT NOT NULL DEFAULT 'default', agent_id TEXT NOT NULL, worker_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, lease_expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, agent_id));
         INSERT INTO agent_leases VALUES ('default', 'a-up', 'w-old', 4, 0, 1000);
         CREATE TABLE inbox_events (
            id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default',
            agent_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
            dedupe_key TEXT, coalesce_key TEXT, priority INTEGER NOT NULL DEFAULT 50,
            payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
            claim_generation INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5, available_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL, processed_at INTEGER, last_error TEXT
         );
         INSERT INTO inbox_events VALUES ('e-030-hook', 'default', 'a-up', 'custom_hook', 'event', NULL, NULL, 50, '{{\"goal\":\"hello\"}}', 'pending', NULL, 0, 5, 1, 1, NULL, NULL);
         CREATE TABLE timers (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', agent_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, cron_expr TEXT, timezone TEXT NOT NULL DEFAULT 'UTC', next_fire_at INTEGER NOT NULL, missed_policy TEXT NOT NULL DEFAULT 'coalesce', payload_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (tenant_id, agent_id, name));
         CREATE TABLE run_groups (tenant_id TEXT NOT NULL DEFAULT 'default', group_id TEXT NOT NULL, root_agent_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', max_total_runs INTEGER, max_concurrent INTEGER NOT NULL DEFAULT 8, max_spawn_depth INTEGER NOT NULL DEFAULT 3, max_total_tokens INTEGER, max_total_cost_usd REAL, runs_started INTEGER NOT NULL DEFAULT 0, runs_active INTEGER NOT NULL DEFAULT 0, tokens_used INTEGER NOT NULL DEFAULT 0, cost_used_usd REAL NOT NULL DEFAULT 0.0, tainted INTEGER NOT NULL DEFAULT 0, cancel_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, group_id));
         CREATE TABLE runs_and_suspensions (tenant_id TEXT NOT NULL DEFAULT 'default', run_id TEXT NOT NULL, agent_id TEXT NOT NULL, group_id TEXT, parent_run_id TEXT, spawn_depth INTEGER NOT NULL DEFAULT 0, thread_id TEXT, step_memo_key TEXT, input_digest TEXT, status TEXT NOT NULL, suspension_id TEXT UNIQUE, suspension_kind TEXT, suspension_meta_json TEXT, suspension_expires_at INTEGER, snapshot_schema_ver INTEGER, snapshot_blob BLOB, output_json TEXT, tainted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, run_id));
         INSERT INTO run_groups (tenant_id, group_id, root_agent_id, max_total_tokens, runs_started, runs_active, tokens_used, created_at, updated_at)
           VALUES ('default', 'group-030', 'a-up', 10, 2, 1, 7, 1000, 1000);
         INSERT INTO runs_and_suspensions VALUES ('default', 'run-v030-susp', 'a-up', 'group-030', NULL, 0, NULL, NULL, NULL, 'suspended', 'susp-030', 'external_tool', '{{\"kind\":\"external_tool\",\"call_id\":\"c1\",\"tool_name\":\"ext\",\"external_job_id\":\"j1\",\"summary\":\"wait\"}}', 999999, 1, X'{blob_hex}', NULL, 0, 1000, 1000);
         CREATE TABLE outbox_messages (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', agent_id TEXT NOT NULL, run_id TEXT, channel TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal', dedupe_key TEXT, batch_key TEXT, subject TEXT NOT NULL, body TEXT NOT NULL, metadata_json TEXT, status TEXT NOT NULL DEFAULT 'queued', suppression_reason TEXT, not_before INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, sent_at INTEGER);
         CREATE TABLE memory_documents (tenant_id TEXT NOT NULL DEFAULT 'default', agent_id TEXT NOT NULL, id TEXT NOT NULL, slot TEXT NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL, body_markdown TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0, source_run_id TEXT, updated_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER, PRIMARY KEY (tenant_id, agent_id, id), UNIQUE (tenant_id, agent_id, slot, name));
         CREATE TABLE skill_documents (tenant_id TEXT NOT NULL DEFAULT 'default', scope_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, when_to_use TEXT, allowed_tools_json TEXT NOT NULL DEFAULT '[]', lease_turns INTEGER NOT NULL DEFAULT 3, body_markdown TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, scope_id, name));
         CREATE TABLE audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL DEFAULT 'default', agent_id TEXT NOT NULL, run_id TEXT, group_id TEXT, ts INTEGER NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL);
         CREATE TABLE tool_effect_journal (tenant_id TEXT NOT NULL DEFAULT 'default', run_id TEXT NOT NULL, call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_sha256 TEXT NOT NULL, side_effect TEXT NOT NULL, status TEXT NOT NULL, result_envelope_json TEXT, claim_generation INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, run_id, call_id));
         INSERT INTO tool_effect_journal VALUES ('default', 'run-v030', 'c-fail-null', 'charge', 'h1', 'write_irreversible', 'failed', NULL, 4, 1000, 1000);
         INSERT INTO tool_effect_journal VALUES ('default', 'run-v030', 'c-committed', 'charge', 'h2', 'write_irreversible', 'committed', '{{\"kind\":\"inline\",\"call_id\":\"c-committed\",\"content\":\"ok\",\"is_error\":false}}', 4, 1000, 1000);"
    );
    let st = std::process::Command::new("sqlite3")
        .arg(&db_path)
        .arg(&v030_sql)
        .status()
        .expect("sqlite3 CLI must be available for upgrade test");
    assert!(st.success(), "seed v0.3.0 DB");

    let store = SqliteAgentStore::open(&db_path).unwrap();
    // 1) Monotonic generation continues above 4 -> 5.
    let batch = store
        .claim_next_wakeup(ClaimWakeupCmd {
            tenant_id: DEFAULT_TENANT_ID.into(),
            agent_id: "a-up".into(),
            worker_id: "w-new".into(),
            lease_ms: 10_000,
            now_ms: 2_000,
            max_coalesced_events: None,
            max_coalesced_bytes: None,
            max_coalesced_tokens: None,
        })
        .unwrap()
        .unwrap();
    assert_eq!(batch.lease.generation, 5);
    assert_eq!(batch.primary.id, "e-030-hook");
    // Unknown source without explicit trust resolves fail-closed to untrusted_external.
    assert_eq!(
        ds_runtime::host_plan::resolve_batch_trigger_trust(&batch).unwrap(),
        "untrusted_external"
    );

    // 2) Legacy 0.3.0 suspension snapshot restores cleanly into RunKernel::restore.
    let susp = store
        .load_suspension(DEFAULT_TENANT_ID, "susp-030")
        .unwrap()
        .unwrap();
    let _restored = RunKernel::restore(susp.snapshot).unwrap();
    // This parked legacy step has no delegated parent and therefore resumes
    // outside the coordinator. It keeps its execution permit.
    let group = store
        .get_run_group(DEFAULT_TENANT_ID, "group-030")
        .unwrap()
        .unwrap();
    assert_eq!(
        (group.runs_active, group.tokens_used, group.tokens_reserved),
        (1, 7, 0)
    );
    assert_eq!((group.max_unfinished, group.runs_executing), (None, 1));

    // 3) Legacy 0.3.0 failed(NULL) journal row still allows retry; committed row replays & resists overwrite.
    assert_eq!(
        store
            .begin_tool_effect(BeginToolEffectCmd {
                owner_id: None,
                tenant_id: DEFAULT_TENANT_ID.into(),
                run_id: "run-v030".into(),
                call_id: "c-fail-null".into(),
                tool_name: "charge".into(),
                args_sha256: "h1".into(),
                side_effect: "write_irreversible".into(),
                lease: None,
                now_ms: 2_001,
            })
            .unwrap(),
        BeginToolEffectOutcome::Proceed
    );
    assert!(matches!(
        store
            .begin_tool_effect(BeginToolEffectCmd {
                owner_id: None,
                tenant_id: DEFAULT_TENANT_ID.into(),
                run_id: "run-v030".into(),
                call_id: "c-committed".into(),
                tool_name: "charge".into(),
                args_sha256: "h2".into(),
                side_effect: "write_irreversible".into(),
                lease: None,
                now_ms: 2_002,
            })
            .unwrap(),
        BeginToolEffectOutcome::AlreadyCommitted { .. }
    ));

    // 4) Migrated run_checkpoints table works cleanly & clears suspended status.
    store
        .save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-v030-susp".into(),
            agent_id: "a-up".into(),
            tainted: true,
            snapshot: snap_030,
            lease: Some(batch.lease),
            now_ms: 2_003,
        })
        .unwrap();
    assert!(
        store
            .load_suspension(DEFAULT_TENANT_ID, "susp-030")
            .unwrap()
            .is_none()
    );
}

fn child_slot(
    parent_lease: Option<LeaseToken>,
    owner_id: Option<&str>,
    now_ms: u64,
) -> AcquireGroupSlotCmd {
    AcquireGroupSlotCmd {
        token_grant: None,
        delegation: owner_id.map(|id| DelegationBinding {
            owner_id: id.into(),
            request: json!({"goal": "private-request"}),
        }),
        tenant_id: "t".into(),
        group_id: "g".into(),
        run_id: "child".into(),
        agent_id: "worker".into(),
        parent_run_id: Some("parent".into()),
        spawn_depth: 1,
        parent_lease,
        parent_tainted: false,
        step_memo_key: None,
        input_digest: owner_id.map(|_| "digest".into()),
        now_ms,
    }
}

#[test]
fn token_grants_are_reserved_once_across_connections_and_released_at_settlement() {
    let tmp = TempDir::new("ds-grants");
    let path = tmp.path.join("grants.db");
    let store = SqliteAgentStore::open(&path).unwrap();
    let config = CreateRunGroupCmd {
        tenant_id: "t".into(),
        group_id: "g".into(),
        root_agent_id: "root".into(),
        max_total_runs: None,
        max_concurrent: 4,
        max_unfinished: None,
        max_spawn_depth: 2,
        max_total_tokens: Some(10),
        max_total_cost_usd: None,
        tainted: false,
        now_ms: 1,
    };
    assert!(matches!(
        store.create_run_group(CreateRunGroupCmd {
            max_total_tokens: Some(u64::MAX),
            ..config.clone()
        }),
        Err(RuntimeError::InvalidInput(_))
    ));
    store.create_run_group(config).unwrap();
    let slot = |id: &str, grant| AcquireGroupSlotCmd {
        run_id: id.into(),
        parent_run_id: Some(format!("parent-{id}")),
        token_grant: grant,
        ..child_slot(None, Some("owner"), 2)
    };
    let balance = || {
        let g = store.get_run_group("t", "g").unwrap().unwrap();
        (
            g.tokens_reserved,
            g.tokens_used,
            g.runs_active,
            g.runs_started,
        )
    };
    // Both parents observe ten available tokens before racing to reserve six.
    let gate = Arc::new(std::sync::Barrier::new(2));
    let handles = ["a", "b"].map(|id| {
        let other = SqliteAgentStore::open(&path).unwrap();
        let gate = gate.clone();
        thread::spawn(move || {
            let group = other.get_run_group("t", "g").unwrap().unwrap();
            gate.wait();
            assert_eq!(group.tokens_reserved, 0);
            (id, other.acquire_group_slot(slot(id, Some(6))))
        })
    });
    let results = handles.map(|h| h.join().unwrap());
    let mut winners = Vec::new();
    for (id, result) in results {
        match result {
            Ok(GroupSlotOutcome::Admitted {
                token_grant: Some(6),
                ..
            }) => winners.push(id),
            Err(RuntimeError::QuotaExceeded(reason)) if reason == "max_total_tokens_exceeded" => (),
            other => panic!("unexpected admission: {other:?}"),
        }
    }
    assert_eq!(winners.len(), 1);
    assert_eq!(balance(), (6, 0, 1, 1));
    store.acquire_group_slot(slot("c", Some(4))).unwrap();
    assert!(matches!(
        store.acquire_group_slot(slot("unreserved", None)),
        Err(RuntimeError::QuotaExceeded(_))
    ));
    assert_eq!(balance(), (10, 0, 2, 2));
    let finish = |id: &str, tokens_used| CompleteRunCmd {
        owner_id: Some("owner".into()),
        tenant_id: "t".into(),
        run_id: id.into(),
        status: "completed".into(),
        output_json: json!({"output": "ok"}),
        tokens_used,
        cost_used_usd: 0.,
        lease: None,
        acked_inbox_ids: vec![],
        follow_up_inbox_events: vec![],
        now_ms: 3,
    };
    assert!(matches!(
        store.complete_run(finish(winners[0], u64::MAX)),
        Err(RuntimeError::InvalidInput(_))
    ));
    assert_eq!(balance(), (10, 0, 2, 2));
    store.complete_run(finish(winners[0], 2)).unwrap();
    store.complete_run(finish(winners[0], 9)).unwrap();
    assert_eq!(balance(), (4, 2, 1, 2));
    assert!(matches!(
        store.acquire_group_slot(slot("large", Some(5))),
        Err(RuntimeError::QuotaExceeded(_))
    ));
    store.acquire_group_slot(slot("d", Some(4))).unwrap();
    assert_eq!(balance(), (8, 2, 2, 3));
    store.cancel_run_group("t", "g", "stop", 3).unwrap();
    assert_eq!(balance(), (0, 2, 0, 3));
    // A late charge after cancellation must neither recreate the grant nor
    // truncate actual provider usage to the original four-token allowance.
    store.complete_run(finish("c", 9)).unwrap();
    store.complete_run(finish("c", 9)).unwrap();
    assert_eq!(balance(), (0, 11, 0, 3));
}

fn admit_child(
    store: &SqliteAgentStore,
    parent_lease: Option<LeaseToken>,
    owner_id: Option<&str>,
) -> (CommitSuspensionCmd, ChildRunAuthorityCmd) {
    store
        .create_run_group(CreateRunGroupCmd {
            tenant_id: "t".into(),
            group_id: "g".into(),
            root_agent_id: "parent".into(),
            max_total_runs: None,
            max_concurrent: 1,
            max_unfinished: None,
            max_spawn_depth: 1,
            max_total_tokens: None,
            max_total_cost_usd: None,
            tainted: true,
            now_ms: 1,
        })
        .unwrap();
    store
        .acquire_group_slot(child_slot(parent_lease, owner_id, 2))
        .unwrap();
    let requests = vec![ds_kernel::ApprovalRequestItem {
        call_id: "c1".into(),
        tool_name: "charge".into(),
        arguments_json: json!({"amount": 1}),
        policy_reason: "confirm".into(),
        risk_hint: None,
    }];
    let suspension = CommitSuspensionCmd {
        owner_id: owner_id.map(str::to_owned),
        tenant_id: "t".into(),
        run_id: "child".into(),
        agent_id: "worker".into(),
        lease: None,
        suspension_id: "first".into(),
        kind: ds_kernel::SuspensionKind::Approval {
            requests: requests.clone(),
        },
        expires_at_ms: Some(10),
        snapshot: kernel_awaiting_charge("child").0.snapshot(),
        acked_inbox_ids: vec![],
        approval_channel: None,
        follow_up_inbox_events: vec![],
        tainted: false,
        now_ms: 3,
    };
    let claim = ChildRunAuthorityCmd {
        owner_id: owner_id.map(str::to_owned),
        execution: None,
        resume: None,
        tenant_id: "t".into(),
        group_id: "g".into(),
        run_id: "child".into(),
        now_ms: 4,
        claim: Some(ChildApprovalClaim {
            suspension_id: "first".into(),
            requests,
        }),
    };
    (suspension, claim)
}

fn push_parent_event(first: &SqliteAgentStore) {
    first
        .push_inbox(PushInboxCmd {
            tenant_id: "t".into(),
            agent_id: "parent".into(),
            source: "user".into(),
            kind: "event".into(),
            trigger_trust: None,
            dedupe_key: None,
            coalesce_key: None,
            priority: 50,
            payload_json: json!({}),
            max_attempts: 5,
            available_at_ms: 1,
            now_ms: 1,
        })
        .unwrap();
}

fn parent_wake() -> ClaimWakeupCmd {
    ClaimWakeupCmd {
        tenant_id: "t".into(),
        agent_id: "parent".into(),
        worker_id: "w".into(),
        lease_ms: 4,
        now_ms: 1,
        max_coalesced_events: None,
        max_coalesced_bytes: None,
        max_coalesced_tokens: None,
    }
}

#[test]
fn effect_receipts_are_bound_to_the_original_worker_attempt_even_after_restart() {
    let tmp = TempDir::new("ds-effect-lease");
    let path = tmp.path.join("effects.db");
    let first = SqliteAgentStore::open(&path).unwrap();
    push_parent_event(&first);
    let lease = first
        .claim_next_wakeup(parent_wake())
        .unwrap()
        .unwrap()
        .lease;
    let begin = BeginToolEffectCmd {
        tenant_id: "t".into(),
        run_id: "r".into(),
        call_id: "pay".into(),
        tool_name: "charge".into(),
        args_sha256: "h".into(),
        side_effect: "write_irreversible".into(),
        owner_id: None,
        lease: Some(lease.clone()),
        now_ms: 2,
    };
    assert!(matches!(
        first.begin_tool_effect(BeginToolEffectCmd {
            tenant_id: "another".into(),
            ..begin.clone()
        }),
        Err(RuntimeError::FencingRejected(_))
    ));
    assert_eq!(
        first.begin_tool_effect(begin.clone()).unwrap(),
        BeginToolEffectOutcome::Proceed
    );
    drop(first);

    let store = SqliteAgentStore::open(&path).unwrap();
    let renewed = store
        .renew_lease(RenewLeaseCmd {
            lease,
            extend_ms: 10,
            now_ms: 3,
        })
        .unwrap();
    let receipt = FinishToolEffectCmd {
        tenant_id: "t".into(),
        run_id: "r".into(),
        call_id: "pay".into(),
        status: ToolEffectStatus::Committed,
        result_envelope_json: Some(json!({
            "kind": "inline", "call_id": "pay", "content": "paid", "is_error": false
        })),
        owner_id: None,
        lease: Some(renewed.clone()),
        now_ms: 6,
    };
    // A renewal can still settle the first attempt. A confirmed failure
    // without a receipt can then be retried, binding a fresh claim.
    store
        .finish_tool_effect(FinishToolEffectCmd {
            status: ToolEffectStatus::Failed,
            result_envelope_json: None,
            ..receipt.clone()
        })
        .unwrap();
    let now_ms = renewed.expires_at_ms;
    let next = store
        .claim_next_wakeup(ClaimWakeupCmd {
            now_ms,
            ..parent_wake()
        })
        .unwrap()
        .unwrap();
    assert!(next.lease.generation > renewed.generation);
    let retry = BeginToolEffectCmd {
        lease: Some(next.lease.clone()),
        now_ms,
        ..begin
    };
    assert_eq!(
        store.begin_tool_effect(retry.clone()).unwrap(),
        BeginToolEffectOutcome::Proceed
    );
    let then = next.lease.expires_at_ms;
    let later = store
        .claim_next_wakeup(ClaimWakeupCmd {
            now_ms: then,
            ..parent_wake()
        })
        .unwrap()
        .unwrap();
    let active = BeginToolEffectCmd {
        lease: Some(later.lease.clone()),
        now_ms: then,
        ..retry
    };
    assert!(matches!(
        store.begin_tool_effect(active.clone()).unwrap(),
        BeginToolEffectOutcome::InFlightUnknown { .. }
    ));
    assert!(matches!(
        store.finish_tool_effect(FinishToolEffectCmd {
            lease: Some(later.lease),
            now_ms: then,
            ..receipt.clone()
        }),
        Err(RuntimeError::FencingRejected(_))
    ));
    store
        .finish_tool_effect(FinishToolEffectCmd {
            lease: None,
            now_ms: then,
            ..receipt.clone()
        })
        .unwrap();
    assert_eq!(
        store.begin_tool_effect(active).unwrap(),
        BeginToolEffectOutcome::AlreadyCommitted {
            result_envelope_json: receipt.result_envelope_json.unwrap()
        }
    );
}

#[test]
fn parent_lease_is_fenced_after_a_restart_without_giving_children_release_rights() {
    let tmp = TempDir::new("ds-parent-lease");
    let path = tmp.path.join("child.db");
    let first = SqliteAgentStore::open(&path).unwrap();
    push_parent_event(&first);
    let wake = parent_wake();
    let batch = first.claim_next_wakeup(wake.clone()).unwrap().unwrap();
    let (suspension, mut claim) = admit_child(&first, Some(batch.lease.clone()), None);
    assert!(matches!(
        first.commit_suspension(CommitSuspensionCmd {
            lease: Some(batch.lease.clone()),
            ..suspension.clone()
        }),
        Err(RuntimeError::InvalidInput(_))
    ));
    first.commit_suspension(suspension).unwrap();
    drop(first);

    let reopened = SqliteAgentStore::open(&path).unwrap();
    let renewed = reopened
        .renew_lease(RenewLeaseCmd {
            lease: batch.lease.clone(),
            extend_ms: 4,
            now_ms: 3,
        })
        .unwrap();
    assert!(renewed.expires_at_ms > batch.lease.expires_at_ms);
    claim.now_ms = batch.lease.expires_at_ms;
    assert_eq!(
        reopened.child_run_authority(claim.clone()).unwrap().status,
        "running"
    );

    claim.now_ms = renewed.expires_at_ms;
    claim.claim = None;
    assert!(matches!(
        reopened.child_run_authority(claim.clone()),
        Err(RuntimeError::FencingRejected(_))
    ));
    let next = reopened
        .claim_next_wakeup(ClaimWakeupCmd {
            now_ms: renewed.expires_at_ms,
            ..wake
        })
        .unwrap()
        .unwrap();
    // Even if the same worker reacquires the lease, its old child cannot act.
    assert!(next.lease.generation > batch.lease.generation);
    assert!(matches!(
        reopened.child_run_authority(claim),
        Err(RuntimeError::FencingRejected(_))
    ));
    let done = CompleteRunCmd {
        owner_id: None,
        tenant_id: "t".into(),
        run_id: "child".into(),
        status: "completed".into(),
        output_json: json!({}),
        tokens_used: 1,
        cost_used_usd: 0.25,
        lease: None,
        acked_inbox_ids: vec![],
        follow_up_inbox_events: vec![],
        now_ms: renewed.expires_at_ms,
    };
    assert!(matches!(
        reopened.complete_run(done),
        Err(RuntimeError::FencingRejected(_))
    ));
    assert_eq!(
        reopened
            .get_run_group("t", "g")
            .unwrap()
            .unwrap()
            .tokens_used,
        0
    );
}

#[test]
fn delegated_claim_survives_process_takeover_without_reviving_the_old_owner() {
    const DB: &str = "DS_TEST_TAKEOVER_SQLITE_DB";
    let open = |path: &PathBuf| {
        SqliteAgentStore::open(path)
            .unwrap()
            .with_codec(Arc::new(XorCodec(0x5a)))
    };
    let resume = json!({"resolution":{"kind":"approval", "decisions":[
        {"call_id":"c1", "approved":true, "responder":"private-responder"}
    ]}});
    let output = json!({"output":"ok", "history":[{"role":"user","content":"private-history"}]});
    let done = |owner: &str| CompleteRunCmd {
        owner_id: Some(owner.into()),
        tenant_id: "t".into(),
        run_id: "child".into(),
        status: "completed".into(),
        output_json: output.clone(),
        tokens_used: 7,
        cost_used_usd: 0.25,
        lease: None,
        acked_inbox_ids: vec![],
        follow_up_inbox_events: vec![],
        now_ms: 6,
    };
    if let Some(path) = std::env::var_os(DB) {
        // A fresh process knows the parent identity, but has neither the old
        // driver's token nor any in-memory suspension or approval decisions.
        let path = PathBuf::from(path);
        let second = open(&path);
        let next = second
            .claim_next_wakeup(ClaimWakeupCmd {
                worker_id: "successor".into(),
                now_ms: 5,
                ..parent_wake()
            })
            .unwrap()
            .unwrap();
        let slot = child_slot(Some(next.lease), Some("new-owner"), 5);
        // A failed decode must roll back the transfer. This generation must
        // still be able to claim with the correct codec.
        let wrong_codec = SqliteAgentStore::open(&path).unwrap();
        assert!(matches!(
            wrong_codec.acquire_group_slot(slot.clone()),
            Err(RuntimeError::Serialization(_))
        ));
        let GroupSlotOutcome::Recovered { child } = second.acquire_group_slot(slot).unwrap() else {
            panic!("expected a takeover");
        };
        assert_eq!(child.status, "running");
        assert_eq!(child.request["goal"], "private-request");
        assert_eq!(child.resume, Some(resume));
        assert_eq!(child.suspension.unwrap().suspension_id, "first");
        second.complete_run(done("new-owner")).unwrap();
        return;
    }

    let tmp = TempDir::new("ds-takeover");
    let path = tmp.path.join("child.db");
    let first = open(&path);
    push_parent_event(&first);
    let batch = first.claim_next_wakeup(parent_wake()).unwrap().unwrap();
    assert_eq!(batch.lease.expires_at_ms, 5);
    let (suspension, mut claim) = admit_child(&first, Some(batch.lease), Some("old-owner"));
    first.commit_suspension(suspension).unwrap();
    assert_eq!(
        first.child_run_authority(claim.clone()).unwrap().status,
        "stale"
    );
    assert!(first.load_suspension("t", "first").unwrap().is_some());
    claim.resume = Some(resume);
    assert_eq!(first.child_run_authority(claim).unwrap().status, "running");
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "delegated_claim_survives_process_takeover_without_reviving_the_old_owner",
        ])
        .env(DB, &path)
        .output()
        .unwrap();
    assert!(child.status.success(), "{child:?}");
    assert!(matches!(
        first.complete_run(done("old-owner")),
        Err(RuntimeError::FencingRejected(reason)) if reason == "stale_child_owner"
    ));
    let children = first
        .list_child_runs(ListChildRunsCmd {
            tenant_id: "t".into(),
            group_id: "g".into(),
            parent_run_id: "parent".into(),
        })
        .unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0].output_json, Some(output));
    assert!(children[0].resume.is_none());
    assert!(children[0].suspension.is_none());
    let group = first.get_run_group("t", "g").unwrap().unwrap();
    assert_eq!(
        (group.runs_started, group.runs_active, group.tokens_used),
        (1, 0, 7)
    );
    drop(first);
    let data = fs::read(path).unwrap();
    assert!(!data.windows(b"private-".len()).any(|s| s == b"private-"));
}

#[test]
fn execution_is_exclusive_across_resume_and_reacquisition() {
    let tmp = TempDir::new("ds-execution");
    let path = tmp.path.join("permits.db");
    let first = SqliteAgentStore::open(&path).unwrap();
    let second = SqliteAgentStore::open(&path).unwrap();
    first
        .create_run(CreateRunCmd {
            tenant_id: "t".into(),
            group_id: Some("g".into()),
            ..create_run_cmd("run:inbox:root", 1)
        })
        .unwrap();
    let (suspension, claim) = admit_child(&first, None, None);
    let counts = || {
        let g = first.get_run_group("t", "g").unwrap().unwrap();
        (g.runs_started, g.runs_active, g.runs_executing)
    };
    assert_eq!(counts(), (1, 1, 1));
    // A root can report usage without owning any of its children's permits.
    first
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: "t".into(),
            run_id: "run:inbox:root".into(),
            status: "completed".into(),
            output_json: json!(null),
            tokens_used: 3,
            cost_used_usd: 0.0,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 3,
        })
        .unwrap();
    assert_eq!(counts(), (1, 1, 1));
    assert_eq!(
        first.get_run_group("t", "g").unwrap().unwrap().tokens_used,
        3
    );
    first.commit_suspension(suspension).unwrap();
    assert_eq!(counts(), (1, 1, 0));
    second
        .acquire_group_slot(AcquireGroupSlotCmd {
            run_id: "other".into(),
            ..child_slot(None, None, 3)
        })
        .unwrap();
    assert_eq!(counts(), (2, 2, 1));
    assert_eq!(
        first.child_run_authority(claim.clone()).unwrap().status,
        "busy"
    );
    assert!(first.load_suspension("t", "first").unwrap().is_some());

    let permit = |execution| ChildRunAuthorityCmd {
        run_id: "other".into(),
        execution,
        claim: None,
        ..claim.clone()
    };
    for _ in 0..2 {
        let yielded = second
            .child_run_authority(permit(Some(ExecutionAction::Yield)))
            .unwrap();
        assert_eq!(yielded.status, "waiting");
    }
    assert_eq!(counts(), (2, 2, 0));
    assert_eq!(
        first.child_run_authority(permit(None)).unwrap().status,
        "waiting"
    );
    assert!(
        first
            .begin_tool_effect(BeginToolEffectCmd {
                owner_id: None,
                tenant_id: "t".into(),
                run_id: "other".into(),
                call_id: "write".into(),
                tool_name: "charge".into(),
                args_sha256: "h".into(),
                side_effect: "write_irreversible".into(),
                lease: None,
                now_ms: 4,
            })
            .is_err()
    );

    // Two different rows race for the same execution permit. A rejected
    // claimant must retain the exact approval and be retryable.
    let barrier = std::sync::Barrier::new(2);
    let mut results = thread::scope(|scope| {
        let other = scope.spawn(|| {
            barrier.wait();
            second
                .child_run_authority(permit(Some(ExecutionAction::Acquire)))
                .unwrap()
                .status
        });
        barrier.wait();
        [
            first.child_run_authority(claim.clone()).unwrap().status,
            other.join().unwrap(),
        ]
    });
    assert_eq!(counts(), (2, 2, 1));
    if results[0] == "busy" {
        assert!(first.load_suspension("t", "first").unwrap().is_some());
        second
            .child_run_authority(permit(Some(ExecutionAction::Yield)))
            .unwrap();
        assert_eq!(
            first.child_run_authority(claim.clone()).unwrap().status,
            "running"
        );
    }
    results.sort();
    assert_eq!(results, ["busy", "running"]);
    assert!(first.load_suspension("t", "first").unwrap().is_none());
    assert_eq!(counts(), (2, 2, 1));
    assert_eq!(second.cancel_run_group("t", "g", "stop", 5).unwrap(), 2);
    assert_eq!(counts(), (2, 0, 0));
    assert_eq!(
        first
            .child_run_authority(permit(Some(ExecutionAction::Acquire)))
            .unwrap()
            .status,
        "cancelled"
    );
}

#[test]
fn child_approval_and_cancelled_usage_are_single_use_across_store_connections() {
    let tmp = TempDir::new("ds-child-authority");
    let path = tmp.path.join("child.db");
    let first = SqliteAgentStore::open(&path).unwrap();
    let second = SqliteAgentStore::open(&path).unwrap();
    let (suspension, claim) = admit_child(&first, None, None);
    first.commit_suspension(suspension.clone()).unwrap();
    let mut forged = claim.clone();
    forged.claim.as_mut().unwrap().requests[0].arguments_json = json!({"amount": 2});
    assert_eq!(second.child_run_authority(forged).unwrap().status, "stale");
    let other = second
        .child_run_authority(ChildRunAuthorityCmd {
            owner_id: None,
            resume: None,
            tenant_id: "other".into(),
            ..claim.clone()
        })
        .unwrap();
    assert_eq!(other.status, "stale");
    assert!(!other.tainted);

    // Two independent SQLite writers try to spend the approval at the same time.
    let barrier = std::sync::Barrier::new(2);
    let attempt = |store: &SqliteAgentStore| {
        barrier.wait();
        let result = store.child_run_authority(claim.clone()).unwrap();
        assert!(result.tainted);
        result.status
    };
    let mut outcomes = thread::scope(|scope| {
        let other = scope.spawn(|| attempt(&second));
        [attempt(&first), other.join().unwrap()]
    });
    outcomes.sort();
    assert_eq!(outcomes, ["running", "stale"]);
    assert!(first.load_suspension("t", "first").unwrap().is_none());
    assert!(second.commit_suspension(suspension.clone()).is_err());

    // A later suspension invalidates the first claim and stays expired after polling.
    first
        .commit_suspension(CommitSuspensionCmd {
            suspension_id: "second".into(),
            ..suspension
        })
        .unwrap();
    assert_eq!(
        second.child_run_authority(claim.clone()).unwrap().status,
        "stale"
    );
    let mut expired = claim.clone();
    expired.claim.as_mut().unwrap().suspension_id = "second".into();
    expired.now_ms = 10;
    assert_eq!(first.poll_expired_suspensions(10).unwrap().len(), 1);
    assert_eq!(
        second.child_run_authority(expired.clone()).unwrap().status,
        "expired"
    );
    assert_eq!(first.cancel_run_group("t", "g", "stop", 11).unwrap(), 1);
    assert_eq!(
        second.child_run_authority(expired).unwrap().status,
        "cancelled"
    );
    assert!(
        second
            .begin_tool_effect(BeginToolEffectCmd {
                owner_id: None,
                tenant_id: "t".into(),
                run_id: "child".into(),
                call_id: "c1".into(),
                tool_name: "charge".into(),
                args_sha256: "h".into(),
                side_effect: "write_irreversible".into(),
                lease: None,
                now_ms: 12,
            })
            .is_err()
    );
    let done = CompleteRunCmd {
        owner_id: None,
        tenant_id: "t".into(),
        run_id: "child".into(),
        status: "completed".into(),
        output_json: json!({"late":true}),
        tokens_used: 9,
        cost_used_usd: 0.25,
        lease: None,
        acked_inbox_ids: vec![],
        follow_up_inbox_events: vec![],
        now_ms: 13,
    };
    second.complete_run(done.clone()).unwrap();
    first.complete_run(done).unwrap();
    let reopened = SqliteAgentStore::open(&path).unwrap();
    let group = reopened.get_run_group("t", "g").unwrap().unwrap();
    assert_eq!(
        (group.runs_active, group.tokens_used, group.cost_used_usd),
        (0, 9, 0.25)
    );
    let result = reopened
        .child_run_authority(ChildRunAuthorityCmd {
            claim: None,
            ..claim
        })
        .unwrap();
    assert_eq!(result.status, "cancelled");
}

#[test]
fn inv11_and_inv14_monotonic_taint_and_terminal_stability() {
    let store = SqliteAgentStore::open_in_memory().unwrap();
    let (k1, _) = kernel_awaiting_charge("run-inv11-14");
    let snap = k1.snapshot();

    // INV-11: taint starts true on checkpoint and cannot be cleared back to false.
    store
        .save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            tainted: true,
            snapshot: snap.clone(),
            lease: None,
            now_ms: 100,
        })
        .unwrap();
    store
        .save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            tainted: false,
            snapshot: snap.clone(),
            lease: None,
            now_ms: 101,
        })
        .unwrap();
    assert!(
        store
            .load_run_checkpoint(DEFAULT_TENANT_ID, "run-inv11-14")
            .unwrap()
            .unwrap()
            .tainted
    );

    // Monotonic taint carries onto suspension and cannot be cleared by subsequent suspension save.
    store
        .commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            lease: None,
            suspension_id: "susp-inv11-a".into(),
            kind: ds_kernel::SuspensionKind::Approval { requests: vec![] },
            expires_at_ms: None,
            snapshot: snap.clone(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![],
            tainted: true,
            now_ms: 102,
        })
        .unwrap();
    store
        .commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            lease: None,
            suspension_id: "susp-inv11-b".into(),
            kind: ds_kernel::SuspensionKind::Approval { requests: vec![] },
            expires_at_ms: None,
            snapshot: snap.clone(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![],
            tainted: false,
            now_ms: 103,
        })
        .unwrap();
    assert!(
        store
            .load_suspension(DEFAULT_TENANT_ID, "susp-inv11-b")
            .unwrap()
            .unwrap()
            .tainted
    );

    // INV-14: complete_run settles terminal state; later complete_run/commit_suspension/checkpoint cannot alter it.
    store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            status: "completed".into(),
            output_json: json!({ "ok": 1 }),
            tokens_used: 10,
            cost_used_usd: 0.0,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 104,
        })
        .unwrap();

    // Idempotent/conflicting second complete_run leaves row unchanged (no panic/overwrite).
    store
        .complete_run(CompleteRunCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            status: "failed".into(),
            output_json: json!({ "overwritten": true }),
            tokens_used: 99,
            cost_used_usd: 1.0,
            lease: None,
            acked_inbox_ids: vec![],
            follow_up_inbox_events: vec![],
            now_ms: 105,
        })
        .unwrap();

    // Suspended row cannot be resurrected and terminal run cannot accept new suspension or checkpoint.
    assert!(
        store
            .load_suspension(DEFAULT_TENANT_ID, "susp-inv11-b")
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        store.commit_suspension(CommitSuspensionCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            lease: None,
            suspension_id: "susp-inv11-c".into(),
            kind: ds_kernel::SuspensionKind::Approval { requests: vec![] },
            expires_at_ms: None,
            snapshot: snap.clone(),
            acked_inbox_ids: vec![],
            approval_channel: None,
            follow_up_inbox_events: vec![],
            tainted: true,
            now_ms: 106,
        }),
        Err(RuntimeError::RevisionConflict(_))
    ));
    assert!(matches!(
        store.save_run_checkpoint(SaveRunCheckpointCmd {
            owner_id: None,
            tenant_id: DEFAULT_TENANT_ID.into(),
            run_id: "run-inv11-14".into(),
            agent_id: "a-inv".into(),
            tainted: true,
            snapshot: snap,
            lease: None,
            now_ms: 107,
        }),
        Err(RuntimeError::RevisionConflict(_))
    ));
}
