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
    Suppressed { reason: String },
    Queued { not_before_ms: u64 },
    Batched { batch_key: String, not_before_ms: u64 },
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
