use serde::{Deserialize, Serialize};
use time::{Duration, OffsetDateTime, UtcOffset};

use crate::types::{OutboxPolicy, OutboxPriority, QuietHoursConfig};

/// Returns `None` if `now_ms` is outside quiet hours, or `Some(allowed_at_ms)` if inside.
pub fn next_allowed_time_ms(now_ms: u64, qh: &QuietHoursConfig) -> Option<u64> {
    let offset = UtcOffset::from_whole_seconds(qh.utc_offset_minutes * 60).ok()?;
    let dt = OffsetDateTime::from_unix_timestamp_nanos((now_ms as i128) * 1_000_000)
        .ok()?
        .to_offset(offset);

    let now_mins = (dt.hour() as u16) * 60 + (dt.minute() as u16);
    let start_mins = (qh.start_hour as u16) * 60 + (qh.start_minute as u16);
    let end_mins = (qh.end_hour as u16) * 60 + (qh.end_minute as u16);

    if start_mins == end_mins {
        return None;
    }

    let in_quiet = if start_mins < end_mins {
        now_mins >= start_mins && now_mins < end_mins
    } else {
        // Overnight window e.g. 22:00 -> 08:00
        now_mins >= start_mins || now_mins < end_mins
    };

    if !in_quiet {
        return None;
    }

    let mut end_dt = dt
        .replace_hour(qh.end_hour)
        .ok()?
        .replace_minute(qh.end_minute)
        .ok()?
        .replace_second(0)
        .ok()?
        .replace_nanosecond(0)
        .ok()?;
    if start_mins > end_mins && now_mins >= start_mins {
        end_dt += Duration::days(1);
    }
    Some((end_dt.unix_timestamp() as u64) * 1000)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboxGateDecision {
    Suppressed {
        reason: String,
    },
    Queued {
        not_before_ms: u64,
    },
    Batched {
        batch_key: String,
        not_before_ms: u64,
    },
}

/// Evaluate the 5 Start-Quiet Outbox gates deterministically:
/// 1. Dedupe window -> `suppressed(dedupe_window)`
/// 2. Critical bypasses quiet hours and rate budgets -> `queued(now)`
/// 3. Quiet hours -> shifts `not_before_ms` to quiet end
/// 4. Hourly/Daily Start-Quiet budget -> downgrades overflow to `batched(default_batch_key)`
pub fn evaluate_outbox_decision(
    priority: OutboxPriority,
    now_ms: u64,
    policy: &OutboxPolicy,
    is_duplicate_in_window: bool,
    sent_or_queued_last_hour: u32,
    sent_or_queued_last_day: u32,
    explicit_batch_key: Option<&str>,
) -> OutboxGateDecision {
    if is_duplicate_in_window {
        return OutboxGateDecision::Suppressed {
            reason: "dedupe_window".into(),
        };
    }

    if priority == OutboxPriority::Critical {
        return OutboxGateDecision::Queued {
            not_before_ms: now_ms,
        };
    }

    let not_before_ms = policy
        .quiet_hours
        .as_ref()
        .and_then(|qh| next_allowed_time_ms(now_ms, qh))
        .unwrap_or(now_ms);

    let over_hour = policy
        .max_per_hour
        .is_some_and(|cap| sent_or_queued_last_hour >= cap);
    let over_day = policy
        .max_per_day
        .is_some_and(|cap| sent_or_queued_last_day >= cap);

    if over_hour || over_day {
        return OutboxGateDecision::Batched {
            batch_key: explicit_batch_key
                .unwrap_or(&policy.default_batch_key)
                .to_string(),
            not_before_ms,
        };
    }

    OutboxGateDecision::Queued { not_before_ms }
}

/// What a store needs to decide how to enqueue one outbox message: the message's priority and
/// batch key, the policy, and the counts the store read from its own tables.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxDecisionInput {
    pub priority: OutboxPriority,
    pub now_ms: u64,
    pub policy: OutboxPolicy,
    /// A message with the same dedupe key is queued, sending, batched or sent within
    /// `policy.dedupe_window_ms`.
    #[serde(default)]
    pub is_duplicate_in_window: bool,
    /// Non-critical messages queued, sending or sent in the last hour.
    #[serde(default)]
    pub sent_or_queued_last_hour: u32,
    /// Non-critical messages queued, sending or sent in the last 24 hours.
    #[serde(default)]
    pub sent_or_queued_last_day: u32,
    #[serde(default)]
    pub batch_key: Option<String>,
}

/// The row a store writes for an enqueued outbox message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxDecision {
    /// `queued`, `batched` or `suppressed`.
    pub status: String,
    pub suppression_reason: Option<String>,
    pub batch_key: Option<String>,
    pub not_before_ms: u64,
}

/// [`evaluate_outbox_decision`] mapped to the stored status, batch key and `not_before`, so every
/// store writes the same row for the same input.
pub fn decide_outbox(input: &OutboxDecisionInput) -> OutboxDecision {
    match evaluate_outbox_decision(
        input.priority,
        input.now_ms,
        &input.policy,
        input.is_duplicate_in_window,
        input.sent_or_queued_last_hour,
        input.sent_or_queued_last_day,
        input.batch_key.as_deref(),
    ) {
        OutboxGateDecision::Suppressed { reason } => OutboxDecision {
            status: "suppressed".into(),
            suppression_reason: Some(reason),
            batch_key: input.batch_key.clone(),
            not_before_ms: input.now_ms,
        },
        OutboxGateDecision::Queued { not_before_ms } => OutboxDecision {
            status: "queued".into(),
            suppression_reason: None,
            batch_key: input.batch_key.clone(),
            not_before_ms,
        },
        OutboxGateDecision::Batched {
            batch_key,
            not_before_ms,
        } => OutboxDecision {
            status: "batched".into(),
            suppression_reason: None,
            batch_key: Some(batch_key),
            not_before_ms,
        },
    }
}
