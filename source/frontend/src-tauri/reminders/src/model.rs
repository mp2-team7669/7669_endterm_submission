// @pipeline reminders
//! Reminder data and its deterministic validation. Everything that reaches the store passes through
//! here: text is data (never executed), recurrence rules come from a small whitelist, ids have fixed
//! shapes. A reminder carries text only: nothing here can describe a payment, a key or a command.
use serde::{Deserialize, Serialize};

pub const MAX_TITLE_CHARS: usize = 500;
pub const MAX_RRULE_LEN: usize = 200;
pub const MAX_SNOOZE_MINUTES: i64 = 7 * 24 * 60;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum MissedPolicy {
    /// Deliver every missed occurrence.
    AllMissed,
    /// Deliver only the most recent missed occurrence.
    LatestOnly,
    /// Deliver one notification that says how many were missed.
    NotifyOnce,
    /// Drop missed occurrences silently (they are recorded as skipped).
    Skip,
    /// Keep missed occurrences for `remind list --missed`; deliver nothing until the user retries.
    AskUser,
}

impl MissedPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AllMissed => "all_missed",
            Self::LatestOnly => "latest_only",
            Self::NotifyOnce => "notify_once",
            Self::Skip => "skip",
            Self::AskUser => "ask_user",
        }
    }
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "all_missed" => Ok(Self::AllMissed),
            "latest_only" => Ok(Self::LatestOnly),
            "notify_once" => Ok(Self::NotifyOnce),
            "skip" => Ok(Self::Skip),
            "ask_user" => Ok(Self::AskUser),
            _ => Err(format!("unknown missed-reminder policy '{}'", short(s))),
        }
    }
}

/// A trimmed, bounded, printable title. Rejects control characters and anything that looks like key
/// material (a 64-hex run): reminders must never become a place where secrets are stored.
pub fn validate_title(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("the reminder text is empty".into());
    }
    if t.chars().count() > MAX_TITLE_CHARS {
        return Err(format!(
            "the reminder text is longer than {MAX_TITLE_CHARS} characters"
        ));
    }
    if t.chars().any(|c| c.is_control()) {
        return Err("the reminder text contains control characters".into());
    }
    if looks_like_key(t) {
        return Err(
            "the reminder text looks like it contains a private key or secret; it was not saved"
                .into(),
        );
    }
    Ok(t.to_string())
}

fn looks_like_key(t: &str) -> bool {
    let mut run = 0usize;
    for c in t.chars() {
        if c.is_ascii_hexdigit() {
            run += 1;
            if run >= 64 {
                return true;
            }
        } else {
            run = 0;
        }
    }
    false
}

/// `YYYY-MM-DDTHH:MM[:SS]`, the wall-clock start in the reminder's own time zone.
pub fn validate_local(raw: &str) -> Result<chrono::NaiveDateTime, String> {
    chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M"))
        .map_err(|_| {
            format!(
                "'{}' is not a local date-time (YYYY-MM-DDTHH:MM)",
                short(raw)
            )
        })
}

/// Only the RFC 5545 parts reminders need, with bounded values. Anything else is refused, so a rule
/// can never smuggle in other text or produce an unbounded workload.
pub fn validate_rrule(raw: &str) -> Result<String, String> {
    let r = raw.trim().trim_start_matches("RRULE:");
    if r.is_empty() || r.len() > MAX_RRULE_LEN {
        return Err("the recurrence rule is empty or too long".into());
    }
    let mut freq = None;
    for part in r.split(';') {
        let (k, v) = part
            .split_once('=')
            .ok_or_else(|| format!("bad recurrence part '{}'", short(part)))?;
        match k {
            "FREQ" => {
                if !["MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"].contains(&v) {
                    return Err(format!("unsupported frequency '{}'", short(v)));
                }
                freq = Some(v);
            }
            "INTERVAL" => int_in(v, 1, 10_000)?,
            "COUNT" => int_in(v, 1, 10_000)?,
            "BYMONTH" => list(v, |x| int_in(x, 1, 12))?,
            "BYMONTHDAY" => list(v, |x| {
                int_in(x, -31, 31)?;
                if x == "0" {
                    Err("BYMONTHDAY 0 is invalid".into())
                } else {
                    Ok(())
                }
            })?,
            "BYDAY" => list(v, byday)?,
            "BYHOUR" => list(v, |x| int_in(x, 0, 23))?,
            "BYMINUTE" => list(v, |x| int_in(x, 0, 59))?,
            "UNTIL" => {
                chrono::NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%SZ")
                    .map_err(|_| "UNTIL must be YYYYMMDDTHHMMSSZ".to_string())?;
            }
            _ => return Err(format!("unsupported recurrence part '{}'", short(k))),
        }
    }
    if freq.is_none() {
        return Err("the recurrence rule has no FREQ".into());
    }
    Ok(r.to_string())
}

fn int_in(v: &str, lo: i64, hi: i64) -> Result<(), String> {
    match v.parse::<i64>() {
        Ok(n) if (lo..=hi).contains(&n) => Ok(()),
        _ => Err(format!(
            "value '{}' must be a whole number from {lo} to {hi}",
            short(v)
        )),
    }
}

fn list(v: &str, f: impl Fn(&str) -> Result<(), String>) -> Result<(), String> {
    if v.is_empty() || v.split(',').count() > 31 {
        return Err("bad recurrence list".into());
    }
    v.split(',').try_for_each(f)
}

fn byday(x: &str) -> Result<(), String> {
    let day = x.trim_start_matches(|c: char| c == '-' || c == '+' || c.is_ascii_digit());
    let ord = &x[..x.len() - day.len()];
    if !["MO", "TU", "WE", "TH", "FR", "SA", "SU"].contains(&day) {
        return Err(format!("bad weekday '{}'", short(x)));
    }
    if !ord.is_empty() {
        let n: i64 = ord
            .parse()
            .map_err(|_| format!("bad weekday ordinal '{}'", short(x)))?;
        if n == 0 || !(-5..=5).contains(&n) {
            return Err(format!("bad weekday ordinal '{}'", short(x)));
        }
    }
    Ok(())
}

/// Reminder ids are UUID v4 strings; occurrence ids are `<uuid>:<ms>` or `<uuid>:snooze:<ms>`.
pub fn validate_id(raw: &str) -> Result<String, String> {
    uuid::Uuid::parse_str(raw)
        .map(|u| u.to_string())
        .map_err(|_| format!("'{}' is not a reminder id", short(raw)))
}

pub fn validate_occurrence_id(raw: &str) -> Result<String, String> {
    let (rid, rest) = raw
        .split_once(':')
        .ok_or_else(|| format!("'{}' is not an occurrence id", short(raw)))?;
    validate_id(rid)?;
    let ms = rest.strip_prefix("snooze:").unwrap_or(rest);
    if ms.is_empty() || ms.len() > 16 || !ms.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("'{}' is not an occurrence id", short(raw)));
    }
    Ok(raw.to_string())
}

pub fn validate_profile(raw: &str) -> Result<String, String> {
    if !raw.is_empty()
        && raw.len() <= 32
        && raw
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        Ok(raw.to_string())
    } else {
        Err("the profile name must be 1-32 characters of a-z, 0-9, '-' or '_'".into())
    }
}

/// For error messages: never echo more than a short, printable prefix of input.
pub fn short(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(40).collect()
}

/// Notification body text: printable, single line, bounded.
pub fn notification_text(title: &str, note: Option<&str>) -> String {
    let mut t: String = title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(200)
        .collect();
    if let Some(n) = note {
        t.push_str(" (");
        t.push_str(
            &n.chars()
                .filter(|c| !c.is_control())
                .take(40)
                .collect::<String>(),
        );
        t.push(')');
    }
    t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_trimmed_bounded_and_secret_free() {
        assert_eq!(validate_title("  drink water ").unwrap(), "drink water");
        assert!(validate_title("   ").is_err());
        assert!(validate_title(&"a".repeat(501)).is_err());
        assert!(validate_title("bad\u{0007}bell").is_err());
        assert!(validate_title(&format!("key {}", "ab".repeat(32))).is_err());
        assert!(
            validate_title("call Rahul at 6 PM; $(rm -rf ~)").is_ok(),
            "shell-like text is just data"
        );
    }

    #[test]
    fn recurrence_whitelist() {
        assert!(validate_rrule("FREQ=WEEKLY;BYDAY=MO").is_ok());
        assert!(validate_rrule("RRULE:FREQ=MONTHLY;BYMONTHDAY=1").is_ok());
        assert!(validate_rrule("FREQ=MONTHLY;BYDAY=-1FR").is_ok());
        assert!(validate_rrule("FREQ=MINUTELY;INTERVAL=30").is_ok());
        assert!(validate_rrule("FREQ=SECONDLY").is_err());
        assert!(validate_rrule("FREQ=DAILY;X-CMD=rm").is_err());
        assert!(validate_rrule("FREQ=DAILY;INTERVAL=0").is_err());
        assert!(validate_rrule("FREQ=MONTHLY;BYMONTHDAY=0").is_err());
        assert!(validate_rrule("BYDAY=MO").is_err());
        assert!(validate_rrule(&format!("FREQ=DAILY;BYHOUR={}", "1,".repeat(120))).is_err());
    }

    #[test]
    fn ids_and_profiles() {
        let id = uuid::Uuid::new_v4().to_string();
        assert!(validate_id(&id).is_ok());
        assert!(validate_id("../../etc/passwd").is_err());
        assert!(validate_occurrence_id(&format!("{id}:1765000000000")).is_ok());
        assert!(validate_occurrence_id(&format!("{id}:snooze:1765000000000")).is_ok());
        assert!(validate_occurrence_id(&format!("{id}:x")).is_err());
        assert!(validate_profile("default").is_ok());
        assert!(validate_profile("../x").is_err());
        assert!(validate_profile("A").is_err());
    }
}
