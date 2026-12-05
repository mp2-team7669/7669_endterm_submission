// @pipeline reminders
//! When a reminder is due. A reminder stores a wall-clock start in an IANA time zone plus an optional
//! RFC 5545 rule. Calendar recurrences are evaluated in that zone (so "every Monday at 9" stays at 9
//! across daylight-saving changes); instants are UTC milliseconds. Fixed-millisecond arithmetic is only
//! used for interval rules (MINUTELY/HOURLY), where it is the meaning.
use chrono::{DateTime, LocalResult, NaiveDateTime, TimeZone, Utc};
use rrule::{RRule, RRuleSet, Unvalidated};

pub fn parse_tz(name: &str) -> Result<chrono_tz::Tz, String> {
    name.parse::<chrono_tz::Tz>()
        .map_err(|_| format!("'{}' is not an IANA time zone", crate::model::short(name)))
}

/// A wall-clock time in `tz` as an instant. In a DST gap (the clock skips the time) it moves forward to
/// the first valid minute; in a fold (the time happens twice) it takes the earlier one.
pub fn local_to_utc(tz: chrono_tz::Tz, local: NaiveDateTime) -> DateTime<Utc> {
    let mut probe = local;
    for _ in 0..180 {
        match tz.from_local_datetime(&probe) {
            LocalResult::Single(t) => return t.with_timezone(&Utc),
            LocalResult::Ambiguous(early, _) => return early.with_timezone(&Utc),
            LocalResult::None => probe += chrono::Duration::minutes(1),
        }
    }
    // No zone has a gap longer than 3 hours; fall back to reading the wall clock as UTC.
    Utc.from_utc_datetime(&local)
}

pub struct Schedule {
    start: DateTime<Utc>,
    rule: Option<RRuleSet>,
}

impl Schedule {
    pub fn new(timezone: &str, start_local: &str, rrule: Option<&str>) -> Result<Self, String> {
        let tz = parse_tz(timezone)?;
        let local = crate::model::validate_local(start_local)?;
        let start = local_to_utc(tz, local);
        let rule = match rrule {
            None => None,
            Some(r) => {
                let body = crate::model::validate_rrule(r)?;
                let parsed: RRule<Unvalidated> = body
                    .parse()
                    .map_err(|e| format!("bad recurrence rule: {e}"))?;
                let dtstart = start.with_timezone(&rrule::Tz::Tz(tz));
                Some(
                    parsed
                        .build(dtstart)
                        .map_err(|e| format!("bad recurrence rule: {e}"))?,
                )
            }
        };
        Ok(Self { start, rule })
    }

    pub fn is_recurring(&self) -> bool {
        self.rule.is_some()
    }

    pub fn start_ms(&self) -> i64 {
        self.start.timestamp_millis()
    }

    /// Occurrences with `after_excl < t <= until_incl`, oldest first, at most `limit`.
    pub fn between(&self, after_excl: i64, until_incl: i64, limit: u16) -> Vec<i64> {
        if until_incl <= after_excl {
            return vec![];
        }
        match &self.rule {
            None => {
                let s = self.start_ms();
                if s > after_excl && s <= until_incl {
                    vec![s]
                } else {
                    vec![]
                }
            }
            Some(set) => {
                let (Some(a), Some(b)) = (to_tz(after_excl + 1), to_tz(until_incl)) else {
                    return vec![];
                };
                set.clone()
                    .after(a)
                    .before(b)
                    .all(limit)
                    .dates
                    .iter()
                    .map(|d| d.timestamp_millis())
                    .collect()
            }
        }
    }

    /// The first occurrence strictly after `t`, if any (a COUNT/UNTIL rule or a past one-off may have none).
    pub fn next_after(&self, t: i64) -> Option<i64> {
        match &self.rule {
            None => (self.start_ms() > t).then(|| self.start_ms()),
            Some(set) => {
                let a = to_tz(t + 1)?;
                set.clone()
                    .after(a)
                    .all(1)
                    .dates
                    .first()
                    .map(|d| d.timestamp_millis())
            }
        }
    }
}

fn to_tz(ms: i64) -> Option<DateTime<rrule::Tz>> {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|d| d.with_timezone(&rrule::Tz::UTC))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(s: &str, tz: &str) -> i64 {
        local_to_utc(
            parse_tz(tz).unwrap(),
            crate::model::validate_local(s).unwrap(),
        )
        .timestamp_millis()
    }

    #[test]
    fn weekly_stays_at_local_nine_across_dst() {
        // Europe/London leaves summer time on 2026-10-25.
        let s = Schedule::new(
            "Europe/London",
            "2026-10-19T09:00",
            Some("FREQ=WEEKLY;BYDAY=MO"),
        )
        .unwrap();
        let first = s
            .next_after(ms("2026-10-19T08:00", "Europe/London"))
            .unwrap();
        let second = s.next_after(first).unwrap();
        assert_eq!(first, ms("2026-10-19T09:00", "Europe/London"));
        assert_eq!(second, ms("2026-10-26T09:00", "Europe/London"));
        assert_eq!(
            second - first,
            (7 * 24 + 1) * 3_600_000,
            "the week across the change is 169 hours"
        );
    }

    #[test]
    fn dst_gap_moves_forward_and_fold_takes_the_earlier_time() {
        // America/New_York: 2026-03-08 02:00-03:00 does not exist; 2026-11-01 01:00-02:00 happens twice.
        assert_eq!(
            ms("2026-03-08T02:30", "America/New_York"),
            ms("2026-03-08T03:00", "America/New_York")
        );
        let fold = ms("2026-11-01T01:30", "America/New_York");
        assert_eq!(
            fold,
            Utc.with_ymd_and_hms(2026, 11, 1, 5, 30, 0)
                .unwrap()
                .timestamp_millis()
        );
    }

    #[test]
    fn monthly_on_the_31st_skips_short_months() {
        let s = Schedule::new(
            "UTC",
            "2026-01-31T10:00",
            Some("FREQ=MONTHLY;BYMONTHDAY=31"),
        )
        .unwrap();
        let got = s.between(
            ms("2026-01-01T00:00", "UTC"),
            ms("2026-06-30T00:00", "UTC"),
            10,
        );
        let months: Vec<u32> = got
            .iter()
            .map(|t| chrono::Datelike::month(&Utc.timestamp_millis_opt(*t).unwrap()))
            .collect();
        assert_eq!(
            months,
            vec![1, 3, 5],
            "February, April and June have no 31st"
        );
    }

    #[test]
    fn yearly_weekday_and_interval_rules() {
        let y = Schedule::new("Asia/Kolkata", "2026-12-05T18:00", Some("FREQ=YEARLY")).unwrap();
        assert_eq!(
            y.next_after(ms("2026-12-05T18:00", "Asia/Kolkata"))
                .unwrap(),
            ms("2027-12-05T18:00", "Asia/Kolkata")
        );
        let wd = Schedule::new(
            "UTC",
            "2026-12-04T10:00",
            Some("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"),
        )
        .unwrap();
        let next = wd.next_after(ms("2026-12-04T10:00", "UTC")).unwrap(); // Friday -> Monday
        assert_eq!(next, ms("2026-12-07T10:00", "UTC"));
        let every30 =
            Schedule::new("UTC", "2026-12-01T08:00", Some("FREQ=MINUTELY;INTERVAL=30")).unwrap();
        assert_eq!(
            every30
                .between(
                    ms("2026-12-01T08:00", "UTC"),
                    ms("2026-12-01T10:00", "UTC"),
                    10
                )
                .len(),
            4
        );
    }

    #[test]
    fn one_off_and_finished_rules() {
        let once = Schedule::new("UTC", "2026-12-05T18:00", None).unwrap();
        assert_eq!(once.next_after(0), Some(once.start_ms()));
        assert_eq!(once.next_after(once.start_ms()), None);
        let count = Schedule::new("UTC", "2026-12-01T08:00", Some("FREQ=DAILY;COUNT=2")).unwrap();
        let a = count.next_after(0).unwrap();
        let b = count.next_after(a).unwrap();
        assert_eq!(count.next_after(b), None);
    }

    #[test]
    fn bad_inputs_are_refused() {
        assert!(Schedule::new("Mars/Olympus", "2026-12-05T18:00", None).is_err());
        assert!(Schedule::new("UTC", "5 December", None).is_err());
        assert!(Schedule::new("UTC", "2026-12-05T18:00", Some("FREQ=DAILY;FOO=1")).is_err());
    }
}
