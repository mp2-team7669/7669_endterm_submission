// @pipeline price-alerts
//! The price-alert check (goal 261130-price-alerts), run by the native scheduler while PAWS is open and
//! local data is unlocked, at most every `CHECK_INTERVAL_MS` and only when an alert is active.
//!
//!   1. the price from the sidecar's feed (`internal.price.get`: the same public ticker the app polls,
//!      over Tor); with an INR alert, the USD→INR rate from the existing FX feed. A stale or missing
//!      price checks nothing.
//!   2. each active alert fires once (storage: status 'fired' + its notification, one transaction).
//!   3. catch-up: when an alert wasn't checked for `CATCH_UP_AFTER_MS` (the app was closed), the ETH
//!      chart since then (`internal.market.history`, 1W hourly: the same public request as Markets)
//!      is checked too: "While PAWS was closed, ETH fell to …". Older than a week isn't covered.
//!
//! Nothing here reaches a model; thresholds never leave this computer.
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

use crate::error::AppError;
use crate::notifications::{NotificationEvent, Producer, normalize};
use crate::scheduler::Bridge;
use crate::storage::Storage;
use crate::storage::price_alerts::PriceAlertView;

pub const CHECK_INTERVAL_MS: i64 = 30_000;
/// A gap longer than this since an alert's last check means the app was closed: check the chart too.
pub const CATCH_UP_AFTER_MS: i64 = 5 * 60_000;

/// When the last check ran, and whether one is running (it runs off the scheduler thread).
#[derive(Default)]
pub struct AlertTimer {
    last: Mutex<i64>,
    running: AtomicBool,
}

impl AlertTimer {
    pub fn due(&self, now: i64) -> bool {
        !self.running.load(Ordering::SeqCst)
            && now - *self.last.lock().unwrap_or_else(|e| e.into_inner()) >= CHECK_INTERVAL_MS
    }
    /// Runs `f` unless a check is already running; records the time either way it ran.
    pub fn run<T>(&self, now: i64, f: impl FnOnce() -> T) -> Option<T> {
        if self.running.swap(true, Ordering::SeqCst) {
            return None;
        }
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = now;
        let out = f();
        self.running.store(false, Ordering::SeqCst);
        Some(out)
    }
}

fn run<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

/// Today's price per token in USD (fresh only), and the USD→INR rate if asked for and known.
struct Snapshot {
    usd: Vec<(String, f64)>,
    inr: Option<f64>,
}

fn snapshot(v: &Value) -> Snapshot {
    let mut usd = Vec::new();
    for p in v
        .get("prices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let fresh = p.get("stale") == Some(&Value::Bool(false));
        let price = p
            .get("usd")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<f64>().ok());
        if let (true, Some(price), Some(sym)) =
            (fresh, price, p.get("symbol").and_then(Value::as_str))
            && price.is_finite()
            && price > 0.0
        {
            usd.push((sym.to_owned(), price));
        }
    }
    let inr = v
        .pointer("/fx/INR")
        .and_then(Value::as_f64)
        .filter(|r| r.is_finite() && *r > 0.0);
    Snapshot { usd, inr }
}

impl Snapshot {
    /// The token's price in the alert's currency now; None when there's no fresh price (or rate).
    fn price(&self, token: &str, currency: &str) -> Option<f64> {
        let sym = if token == "WETH" { "ETH" } else { token };
        let usd = self.usd.iter().find(|(s, _)| s == sym).map(|(_, p)| *p)?;
        match currency {
            "USD" => Some(usd),
            "INR" => self.inr.map(|r| usd * r),
            _ => None,
        }
    }
}

fn crossed(direction: &str, price: f64, threshold: f64) -> bool {
    match direction {
        "below" => price <= threshold,
        "above" => price >= threshold,
        _ => false,
    }
}

/// "$1,500" / "₹1,30,000" / "$1,490.25": grouped the way each currency is written.
pub fn money(currency: &str, value: f64, decimals: usize) -> String {
    let fixed = format!("{value:.decimals$}");
    let (int, frac) = fixed
        .split_once('.')
        .map_or((fixed.as_str(), None), |(i, f)| (i, Some(f)));
    let digits: Vec<char> = int.chars().collect();
    let mut groups: Vec<String> = Vec::new();
    let mut end = digits.len();
    let mut first = true;
    while end > 0 {
        let size = if first || currency != "INR" { 3 } else { 2 };
        let start = end.saturating_sub(size);
        groups.push(digits[start..end].iter().collect());
        end = start;
        first = false;
    }
    groups.reverse();
    let sign = if currency == "INR" { "₹" } else { "$" };
    match frac {
        Some(f) => format!("{sign}{}.{f}", groups.join(",")),
        None => format!("{sign}{}", groups.join(",")),
    }
}

fn level(a: &PriceAlertView) -> String {
    let v: f64 = a.threshold.parse().unwrap_or(0.0);
    money(&a.currency, v, if v.fract() == 0.0 { 0 } else { 2 })
}

fn fire(
    storage: &Storage,
    a: &PriceAlertView,
    price: f64,
    closed: bool,
    now: i64,
) -> Result<bool, AppError> {
    let variant = if closed {
        format!("{}_closed", a.direction)
    } else {
        a.direction.clone()
    };
    let event = NotificationEvent::new(
        "price.alert.triggered",
        format!("price-alert:{}", a.id),
        now,
    )
    .param("asset", a.token.clone())
    .param("level", level(a))
    .param("price", money(&a.currency, price, 2))
    .variant(&variant)
    .resource("price_alert", a.id.clone());
    let n = normalize(&event, Producer::Rust).map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(run(storage.fire_price_alert(
        &a.id,
        &format!("{price:.2}"),
        now,
        &n,
    ))?)
}

/// One check. Ok(true) when an alert fired (new notifications to deliver). Never runs with no alert.
pub fn pass(storage: &Storage, bridge: &dyn Bridge, now: i64) -> Result<bool, AppError> {
    let alerts = run(storage.active_price_alerts())?;
    if alerts.is_empty() {
        return Ok(false);
    }
    let currencies: Vec<&str> = if alerts.iter().any(|a| a.currency == "INR") {
        vec!["INR"]
    } else {
        vec![]
    };
    let snap = snapshot(&bridge.call("internal.price.get", json!({ "currencies": currencies }))?);
    // The chart, only when some alert wasn't checked for a while (the app was closed).
    let since = |a: &PriceAlertView| a.last_checked_at.unwrap_or(a.created_at) as i64;
    let need_chart = alerts
        .iter()
        .any(|a| now - since(a) >= CATCH_UP_AFTER_MS && matches!(a.token.as_str(), "ETH" | "WETH"));
    let chart: Vec<(i64, f64)> = if need_chart {
        bridge
            .call(
                "internal.market.history",
                json!({ "symbol": "ETH", "range": "1W" }),
            )
            .ok()
            .and_then(|v| v.get("points").and_then(Value::as_array).cloned())
            .into_iter()
            .flatten()
            .filter_map(|p| Some((p.get(0)?.as_i64()?, p.get(1)?.as_f64()?)))
            .filter(|(_, c)| c.is_finite() && *c > 0.0)
            .collect()
    } else {
        Vec::new()
    };
    let mut fired = false;
    for a in &alerts {
        let threshold: f64 = match a.threshold.parse() {
            Ok(t) => t,
            Err(_) => continue,
        };
        let Some(now_price) = snap.price(&a.token, &a.currency) else {
            continue; // no fresh price: check nothing, and don't move last_checked_at for it
        };
        if crossed(&a.direction, now_price, threshold) {
            fired |= fire(storage, a, now_price, false, now)?;
            continue;
        }
        if now - since(a) < CATCH_UP_AFTER_MS || !matches!(a.token.as_str(), "ETH" | "WETH") {
            continue;
        }
        // shortcut: the chart is in USD; an INR alert converts it at today's rate, not the rate then.
        let rate = if a.currency == "INR" {
            snap.inr
        } else {
            Some(1.0)
        };
        let Some(rate) = rate else { continue };
        let gap = chart
            .iter()
            .filter(|(t, _)| *t > since(a) && *t <= now)
            .map(|(_, c)| c * rate);
        let extreme = if a.direction == "below" {
            gap.fold(f64::INFINITY, f64::min)
        } else {
            gap.fold(f64::NEG_INFINITY, f64::max)
        };
        if extreme.is_finite() && crossed(&a.direction, extreme, threshold) {
            fired |= fire(storage, a, extreme, true, now)?;
        }
    }
    // Marked checked only when every alert could be compared (an INR alert needs the rate).
    if !snap.usd.is_empty() && (currencies.is_empty() || snap.inr.is_some()) {
        run(storage.mark_price_alerts_checked(now))?;
    }
    Ok(fired)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;
    use zeroize::Zeroizing;

    const T0: i64 = 1_800_000_000_000;
    const MIN: i64 = 60_000;

    /// A scripted bridge: the ticker (ETH price, stale or not), the INR rate and the ETH chart.
    struct FakeBridge {
        eth: Option<&'static str>,
        stale: bool,
        inr: Option<f64>,
        chart: Vec<(i64, f64)>,
        calls: StdMutex<Vec<String>>,
    }
    impl Bridge for FakeBridge {
        fn call(&self, method: &str, _params: Value) -> Result<Value, AppError> {
            self.calls.lock().unwrap().push(method.to_owned());
            match method {
                "internal.price.get" => Ok(json!({
                    "prices": [
                        { "symbol": "ETH", "usd": self.eth, "stale": self.stale },
                        { "symbol": "USDC", "usd": "1", "stale": false }
                    ],
                    "fx": self.inr.map(|r| json!({ "INR": r })),
                })),
                "internal.market.history" => Ok(
                    json!({ "points": self.chart.iter().map(|(t, c)| json!([t, c])).collect::<Vec<_>>() }),
                ),
                _ => Err(AppError::Internal("unexpected".into())),
            }
        }
    }
    fn bridge(eth: Option<&'static str>) -> FakeBridge {
        FakeBridge {
            eth,
            stale: false,
            inr: None,
            chart: vec![],
            calls: StdMutex::new(vec![]),
        }
    }

    fn storage() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let s = Storage::new(dir.path().join("profiles"));
        run(s.create_profile("a".into(), Zeroizing::new("correct horse battery".into()))).unwrap();
        (dir, s)
    }

    fn messages(s: &Storage) -> Vec<String> {
        run(s.list_notifications(&Default::default()))
            .unwrap()
            .into_iter()
            .map(|n| n.message)
            .collect()
    }

    #[test]
    fn no_active_alert_makes_no_request() {
        let (_d, s) = storage();
        let b = bridge(Some("1400"));
        assert!(!pass(&s, &b, T0).unwrap());
        assert!(b.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn fires_below_and_above_once_and_leaves_the_rest() {
        let (_d, s) = storage();
        let below = run(s.create_price_alert("ETH", "below", "1500", "USD", T0)).unwrap();
        run(s.create_price_alert("ETH", "above", "2000", "USD", T0)).unwrap();
        run(s.create_price_alert("WETH", "below", "1500", "USD", T0)).unwrap();
        assert!(pass(&s, &bridge(Some("1490.5")), T0 + MIN).unwrap());
        let left = run(s.active_price_alerts()).unwrap();
        assert_eq!(left.len(), 1, "the above-2000 alert stays");
        assert_eq!(left[0].direction, "above");
        let m = messages(&s);
        assert_eq!(m.len(), 2);
        assert!(
            m.contains(&"ETH fell to $1,490.50, below your alert at $1,500.".to_owned()),
            "{m:?}"
        );
        assert!(
            m.contains(&"WETH fell to $1,490.50, below your alert at $1,500.".to_owned()),
            "{m:?}"
        );
        assert!(
            !pass(&s, &bridge(Some("1400")), T0 + 2 * MIN).unwrap(),
            "fired alerts never fire again"
        );
        assert!(!run(s.delete_price_alert(&below.id, T0)).unwrap());
    }

    #[test]
    fn a_stale_or_missing_price_checks_nothing() {
        let (_d, s) = storage();
        run(s.create_price_alert("ETH", "below", "1500", "USD", T0)).unwrap();
        let mut b = bridge(Some("1000"));
        b.stale = true;
        assert!(!pass(&s, &b, T0 + MIN).unwrap());
        assert!(!pass(&s, &bridge(None), T0 + MIN).unwrap());
        assert_eq!(run(s.active_price_alerts()).unwrap().len(), 1);
        assert!(messages(&s).is_empty());
    }

    #[test]
    fn inr_alerts_use_the_rate_and_wait_without_one() {
        let (_d, s) = storage();
        run(s.create_price_alert("ETH", "above", "180000", "INR", T0)).unwrap();
        assert!(
            !pass(&s, &bridge(Some("2200")), T0 + MIN).unwrap(),
            "no rate: nothing"
        );
        let mut b = bridge(Some("2200"));
        b.inr = Some(84.0); // 2200 × 84 = 184,800
        assert!(pass(&s, &b, T0 + 2 * MIN).unwrap());
        assert_eq!(
            messages(&s),
            vec!["ETH rose to ₹1,84,800.00, above your alert at ₹1,80,000.".to_owned()]
        );
        assert!(
            b.calls
                .lock()
                .unwrap()
                .iter()
                .all(|c| c == "internal.price.get"),
            "no chart: checked a minute ago"
        );
    }

    #[test]
    fn catch_up_after_the_app_was_closed() {
        let (_d, s) = storage();
        run(s.create_price_alert("ETH", "below", "1500", "USD", T0)).unwrap();
        run(s.mark_price_alerts_checked(T0)).unwrap();
        let mut b = bridge(Some("1600")); // back above now
        let reopened = T0 + 6 * 60 * MIN;
        b.chart = vec![
            (T0 - MIN, 1400.0),
            (T0 + 60 * MIN, 1700.0),
            (T0 + 120 * MIN, 1462.0),
            (reopened, 1600.0),
        ];
        assert!(pass(&s, &b, reopened).unwrap());
        assert_eq!(
            messages(&s),
            vec![
                "While PAWS was closed, ETH fell to $1,462.00, below your alert at $1,500."
                    .to_owned()
            ],
            "only the gap counts (1400 was before)"
        );
    }

    #[test]
    fn a_short_gap_does_not_read_the_chart() {
        let (_d, s) = storage();
        run(s.create_price_alert("ETH", "below", "1500", "USD", T0)).unwrap();
        run(s.mark_price_alerts_checked(T0)).unwrap();
        let mut b = bridge(Some("1600"));
        b.chart = vec![(T0 + MIN, 1400.0)];
        assert!(!pass(&s, &b, T0 + 2 * MIN).unwrap());
        assert!(
            !b.calls
                .lock()
                .unwrap()
                .iter()
                .any(|c| c == "internal.market.history")
        );
    }

    #[test]
    fn money_is_grouped_per_currency() {
        assert_eq!(money("USD", 1500.0, 0), "$1,500");
        assert_eq!(money("USD", 1234567.891, 2), "$1,234,567.89");
        assert_eq!(money("INR", 130000.0, 0), "₹1,30,000");
        assert_eq!(money("INR", 12345678.0, 0), "₹1,23,45,678");
        assert_eq!(money("USD", 0.99, 2), "$0.99");
    }

    #[test]
    fn the_timer_runs_one_check_at_a_time() {
        let t = AlertTimer::default();
        assert!(t.due(T0));
        assert_eq!(t.run(T0, || 1), Some(1));
        assert!(!t.due(T0 + 1_000));
        assert!(t.due(T0 + CHECK_INTERVAL_MS));
    }
}
