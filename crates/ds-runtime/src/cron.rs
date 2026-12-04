use time::{Duration, OffsetDateTime, UtcOffset};

use crate::types::RuntimeError;

#[derive(Debug, Clone)]
struct CronField {
    allowed: Vec<bool>, // indexed by value; size = max + 1
    is_wildcard: bool,
}

impl CronField {
    fn parse(spec: &str, min: u8, max: u8, map_seven_to_zero: bool) -> Result<Self, RuntimeError> {
        let trimmed = spec.trim();
        if trimmed.is_empty() {
            return Err(RuntimeError::InvalidInput("empty cron field".into()));
        }
        let mut allowed = vec![false; (max as usize) + 1];
        let is_wildcard = trimmed == "*";

        for part in trimmed.split(',') {
            let part = part.trim();
            let (range_part, step) = if let Some((l, r)) = part.split_once('/') {
                let s: u8 = r
                    .parse()
                    .map_err(|_| RuntimeError::InvalidInput(format!("invalid cron step '{r}'")))?;
                if s == 0 {
                    return Err(RuntimeError::InvalidInput("cron step must be > 0".into()));
                }
                (l, s)
            } else {
                (part, 1u8)
            };

            let (start, end) = if range_part == "*" {
                (min, max)
            } else if let Some((a, b)) = range_part.split_once('-') {
                let sa = parse_num(a, min, max, map_seven_to_zero)?;
                let sb = parse_num(b, min, max, map_seven_to_zero)?;
                if sa > sb {
                    return Err(RuntimeError::InvalidInput(format!(
                        "invalid cron range '{range_part}'"
                    )));
                }
                (sa, sb)
            } else {
                let v = parse_num(range_part, min, max, map_seven_to_zero)?;
                let e = if part.contains('/') { max } else { v };
                (v, e)
            };

            let mut v = start;
            while v <= end {
                let idx = if map_seven_to_zero && v == 7 { 0 } else { v };
                if let Some(slot) = allowed.get_mut(idx as usize) {
                    *slot = true;
                }
                match v.checked_add(step) {
                    Some(next) => v = next,
                    None => break,
                }
            }
        }

        if !allowed.iter().any(|&x| x) {
            return Err(RuntimeError::InvalidInput(format!(
                "cron field '{spec}' matched no values"
            )));
        }
        Ok(Self {
            allowed,
            is_wildcard,
        })
    }

    fn matches(&self, val: u8) -> bool {
        self.allowed.get(val as usize).copied().unwrap_or(false)
    }
}

fn parse_num(s: &str, min: u8, max: u8, allow_seven: bool) -> Result<u8, RuntimeError> {
    let v: u8 = s
        .trim()
        .parse()
        .map_err(|_| RuntimeError::InvalidInput(format!("invalid cron number '{s}'")))?;
    let eff_max = if allow_seven { max.max(7) } else { max };
    if v < min || v > eff_max {
        return Err(RuntimeError::InvalidInput(format!(
            "cron value {v} out of bounds [{min}, {eff_max}]"
        )));
    }
    Ok(if allow_seven && v == 7 { 0 } else { v })
}

pub fn parse_timezone_offset_minutes(tz: &str) -> Result<i32, RuntimeError> {
    let t = tz.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("UTC") || t.eq_ignore_ascii_case("Z") {
        return Ok(0);
    }
    if t == "Asia/Shanghai" || t == "Asia/Singapore" || t == "Asia/Hong_Kong" || t == "Asia/Taipei"
    {
        return Ok(8 * 60);
    }
    if t == "Asia/Tokyo" || t == "Asia/Seoul" {
        return Ok(9 * 60);
    }
    if t == "Europe/London" {
        return Ok(0);
    }
    if t == "Europe/Berlin" || t == "Europe/Paris" {
        return Ok(60);
    }
    if t == "America/New_York" {
        return Ok(-5 * 60);
    }
    if t == "America/Los_Angeles" {
        return Ok(-8 * 60);
    }
    // Support fixed offsets like "+08:00" or "-05:30"
    if (t.starts_with('+') || t.starts_with('-')) && t.len() == 6 && t.as_bytes()[3] == b':' {
        let sign = if t.starts_with('-') { -1 } else { 1 };
        let h: i32 = t[1..3]
            .parse()
            .map_err(|_| RuntimeError::InvalidInput(format!("invalid timezone '{tz}'")))?;
        let m: i32 = t[4..6]
            .parse()
            .map_err(|_| RuntimeError::InvalidInput(format!("invalid timezone '{tz}'")))?;
        if h > 23 || m > 59 {
            return Err(RuntimeError::InvalidInput(format!(
                "invalid timezone '{tz}'"
            )));
        }
        return Ok(sign * (h * 60 + m));
    }
    Err(RuntimeError::InvalidInput(format!(
        "unsupported timezone '{tz}' (use 'UTC', common IANA zone, or '+HH:MM')"
    )))
}

#[derive(Debug, Clone)]
pub struct CronSchedule {
    minute: CronField,
    hour: CronField,
    dom: CronField,
    month: CronField,
    dow: CronField,
}

impl CronSchedule {
    pub fn parse(expr: &str) -> Result<Self, RuntimeError> {
        let parts: Vec<&str> = expr.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(RuntimeError::InvalidInput(format!(
                "cron expression must have 5 fields, got '{}'",
                expr
            )));
        }
        Ok(Self {
            minute: CronField::parse(parts[0], 0, 59, false)?,
            hour: CronField::parse(parts[1], 0, 23, false)?,
            dom: CronField::parse(parts[2], 1, 31, false)?,
            month: CronField::parse(parts[3], 1, 12, false)?,
            dow: CronField::parse(parts[4], 0, 6, true)?,
        })
    }

    fn day_matches(&self, dom: u8, dow: u8) -> bool {
        match (self.dom.is_wildcard, self.dow.is_wildcard) {
            (true, true) => true,
            (false, true) => self.dom.matches(dom),
            (true, false) => self.dow.matches(dow),
            (false, false) => self.dom.matches(dom) || self.dow.matches(dow),
        }
    }
}

/// Compute the strictly next fire timestamp (UTC ms) > `after_ms`.
pub fn next_fire_after(expr: &str, tz: &str, after_ms: u64) -> Result<u64, RuntimeError> {
    let sched = CronSchedule::parse(expr)?;
    let offset_mins = parse_timezone_offset_minutes(tz)?;
    let offset = UtcOffset::from_whole_seconds(offset_mins * 60)
        .map_err(|e| RuntimeError::InvalidInput(e.to_string()))?;

    // Advance to the next whole minute strictly greater than `after_ms`.
    let next_minute_secs = ((after_ms / 60_000) + 1) * 60;
    let mut dt = OffsetDateTime::from_unix_timestamp(next_minute_secs as i64)
        .map_err(|e| RuntimeError::InvalidInput(e.to_string()))?
        .to_offset(offset);

    // Search up to 4 years (~2.1M minutes, skipping non-matching days/hours directly).
    for _ in 0..200_000 {
        let m = dt.month() as u8;
        if !sched.month.matches(m) {
            dt = dt.replace_hour(0).unwrap().replace_minute(0).unwrap() + Duration::days(1);
            continue;
        }
        let dom = dt.day();
        let dow = dt.weekday().number_days_from_sunday();
        if !sched.day_matches(dom, dow) {
            dt = dt.replace_hour(0).unwrap().replace_minute(0).unwrap() + Duration::days(1);
            continue;
        }
        if !sched.hour.matches(dt.hour()) {
            dt = dt.replace_minute(0).unwrap() + Duration::hours(1);
            continue;
        }
        if !sched.minute.matches(dt.minute()) {
            dt += Duration::minutes(1);
            continue;
        }
        return Ok((dt.unix_timestamp() as u64) * 1000);
    }

    Err(RuntimeError::InvalidInput(format!(
        "cron expression '{expr}' did not match within search horizon"
    )))
}
