// @pipeline price-alerts
//! `price_alerts` (schema v10, goal 261130-price-alerts): alerts the user created by pressing Create on a
//! chat card. Rust checks every value again here (the webview's word is not enough), keeps at most
//! `MAX_ACTIVE` active alerts, and fires an alert once, in the same transaction as its notification.
use serde::Serialize;
use sqlx::Connection;

use super::notifications::insert_notification_conn;
use super::{Storage, StorageError, random};
use crate::notifications::NewNotification;

/// The most active alerts one profile keeps.
pub const MAX_ACTIVE: i64 = 20;
pub const TOKENS: [&str; 5] = ["ETH", "WETH", "USDC", "USDT", "DAI"];

/// One alert as the webview and the chat see it. Times are Unix ms.
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PriceAlertView {
    pub id: String,
    pub token: String,
    /// "below" | "above".
    pub direction: String,
    /// Exact decimal text in `currency`.
    pub threshold: String,
    /// "USD" | "INR".
    pub currency: String,
    /// "active" | "fired".
    pub status: String,
    pub created_at: f64,
    pub last_checked_at: Option<f64>,
    pub fired_at: Option<f64>,
    pub fired_price: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum PriceAlertError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("Price alerts are for ETH, WETH, USDC, USDT or DAI.")]
    Token,
    #[error("An alert is either below or above a price.")]
    Direction,
    #[error("Use a price above 0 with at most 12 digits before the point and 8 after.")]
    Threshold,
    #[error("Price alerts are in USD or INR.")]
    Currency,
    #[error("You already have 20 active price alerts. Delete one first.")]
    TooMany,
}

/// A positive decimal: 1–12 integer digits (no leading zero unless it is "0"), optionally "." and 1–8 more.
pub fn valid_threshold(s: &str) -> bool {
    let (int, frac) = match s.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (s, None),
    };
    let digits = |x: &str| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit());
    let int_ok = digits(int) && int.len() <= 12 && (int == "0" || !int.starts_with('0'));
    let frac_ok = frac.is_none_or(|f| digits(f) && f.len() <= 8);
    int_ok && frac_ok && s.bytes().any(|b| (b'1'..=b'9').contains(&b))
}

/// Checks a new alert's values (token, direction, threshold, currency).
pub fn validate(
    token: &str,
    direction: &str,
    threshold: &str,
    currency: &str,
) -> Result<(), PriceAlertError> {
    if !TOKENS.contains(&token) {
        return Err(PriceAlertError::Token);
    }
    if direction != "below" && direction != "above" {
        return Err(PriceAlertError::Direction);
    }
    if !valid_threshold(threshold) {
        return Err(PriceAlertError::Threshold);
    }
    if currency != "USD" && currency != "INR" {
        return Err(PriceAlertError::Currency);
    }
    Ok(())
}

type Row = (
    String,
    String,
    String,
    String,
    String,
    String,
    i64,
    Option<i64>,
    Option<i64>,
    Option<String>,
);
const COLUMNS: &str = "id, token, direction, threshold, currency, status, created_at, last_checked_at, fired_at, fired_price";

fn view(r: Row) -> PriceAlertView {
    let (
        id,
        token,
        direction,
        threshold,
        currency,
        status,
        created_at,
        last,
        fired_at,
        fired_price,
    ) = r;
    PriceAlertView {
        id,
        token,
        direction,
        threshold,
        currency,
        status,
        created_at: created_at as f64,
        last_checked_at: last.map(|t| t as f64),
        fired_at: fired_at.map(|t| t as f64),
        fired_price,
    }
}

fn db<T>(_: T) -> StorageError {
    StorageError::Database
}

impl Storage {
    /// Saves a new active alert after checking every value and the cap.
    pub async fn create_price_alert(
        &self,
        token: &str,
        direction: &str,
        threshold: &str,
        currency: &str,
        now: i64,
    ) -> Result<PriceAlertView, PriceAlertError> {
        validate(token, direction, threshold, currency)?;
        let id = hex::encode(random::<16>()?);
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let active: i64 =
            sqlx::query_scalar("SELECT count(*) FROM price_alerts WHERE status = 'active'")
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
        if active >= MAX_ACTIVE {
            return Err(PriceAlertError::TooMany);
        }
        sqlx::query(
            "INSERT INTO price_alerts (id, token, direction, threshold, currency, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
        )
        .bind(&id)
        .bind(token)
        .bind(direction)
        .bind(threshold)
        .bind(currency)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let row: Row = sqlx::query_as(&format!("SELECT {COLUMNS} FROM price_alerts WHERE id = ?"))
            .bind(&id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(view(row))
    }

    /// Active alerts, oldest first (the order the chat numbers them in).
    pub async fn active_price_alerts(&self) -> Result<Vec<PriceAlertView>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "SELECT {COLUMNS} FROM price_alerts WHERE status = 'active' ORDER BY created_at, id"
        ))
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        Ok(rows.into_iter().map(view).collect())
    }

    /// Moves an active alert to a new level (and direction). None if it isn't active.
    pub async fn update_price_alert(
        &self,
        id: &str,
        direction: &str,
        threshold: &str,
        now: i64,
    ) -> Result<Option<PriceAlertView>, PriceAlertError> {
        validate("ETH", direction, threshold, "USD")?; // token and currency don't change
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let n = sqlx::query(
            "UPDATE price_alerts SET direction = ?, threshold = ?, updated_at = max(updated_at, ?) \
             WHERE id = ? AND status = 'active'",
        )
        .bind(direction)
        .bind(threshold)
        .bind(now)
        .bind(id)
        .execute(&mut session.db)
        .await
        .map_err(db)?
        .rows_affected();
        if n == 0 {
            return Ok(None);
        }
        let row: Row = sqlx::query_as(&format!("SELECT {COLUMNS} FROM price_alerts WHERE id = ?"))
            .bind(id)
            .fetch_one(&mut session.db)
            .await
            .map_err(db)?;
        Ok(Some(view(row)))
    }

    /// Deletes an active alert (kept as 'deleted'). False if it isn't active.
    pub async fn delete_price_alert(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let n = sqlx::query(
            "UPDATE price_alerts SET status = 'deleted', updated_at = max(updated_at, ?) WHERE id = ? AND status = 'active'",
        )
        .bind(now)
        .bind(id)
        .execute(&mut session.db)
        .await
        .map_err(db)?
        .rows_affected();
        Ok(n == 1)
    }

    /// Records that every active alert was compared with the price at `now`.
    pub async fn mark_price_alerts_checked(&self, now: i64) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "UPDATE price_alerts SET last_checked_at = max(coalesce(last_checked_at, created_at), ?) WHERE status = 'active'",
        )
        .bind(now)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Fires an active alert once, with its notification, in one transaction. False if it was no
    /// longer active (already fired, moved away or deleted): nothing is written then.
    pub async fn fire_price_alert(
        &self,
        id: &str,
        fired_price: &str,
        now: i64,
        notification: &NewNotification,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let n = sqlx::query(
            "UPDATE price_alerts SET status = 'fired', fired_at = max(created_at, ?), fired_price = ?, \
             updated_at = max(updated_at, ?) WHERE id = ? AND status = 'active'",
        )
        .bind(now)
        .bind(fired_price)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?
        .rows_affected();
        if n == 0 {
            return Ok(false);
        }
        insert_notification_conn(&mut tx, notification).await?;
        tx.commit().await.map_err(db)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notifications::{NotificationEvent, Producer, normalize};
    use zeroize::Zeroizing;

    const T0: i64 = 1_800_000_000_000;

    fn unlocked() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        tauri::async_runtime::block_on(
            storage.create_profile("a".into(), Zeroizing::new("correct horse battery".into())),
        )
        .unwrap();
        (dir, storage)
    }

    fn note(id: &str) -> NewNotification {
        normalize(
            &NotificationEvent::new(
                "price.alert.triggered",
                format!("price-alert:{id}"),
                T0 + 10,
            )
            .param("asset", "ETH")
            .param("level", "$1,500")
            .param("price", "$1,490.00")
            .variant("below")
            .resource("price_alert", id),
            Producer::Rust,
        )
        .unwrap()
    }

    #[test]
    fn thresholds_are_positive_exact_decimals() {
        for ok in ["1500", "0.99", "130000", "2100.5", "999999999999.12345678"] {
            assert!(valid_threshold(ok), "{ok}");
        }
        for bad in [
            "",
            "0",
            "0.0",
            "01500",
            "1.",
            ".5",
            "1e5",
            "-1",
            "1,500",
            "1.123456789",
            "1000000000000",
        ] {
            assert!(!valid_threshold(bad), "{bad}");
        }
    }

    #[test]
    fn create_list_move_delete_and_every_value_is_checked() {
        let (_d, s) = unlocked();
        tauri::async_runtime::block_on(async {
            let a = s
                .create_price_alert("ETH", "below", "1500", "USD", T0)
                .await
                .unwrap();
            assert_eq!(
                (a.status.as_str(), a.threshold.as_str(), a.id.len()),
                ("active", "1500", 32)
            );
            let b = s
                .create_price_alert("ETH", "above", "180000", "INR", T0 + 1)
                .await
                .unwrap();
            let listed: Vec<String> = s
                .active_price_alerts()
                .await
                .unwrap()
                .into_iter()
                .map(|v| v.id)
                .collect();
            assert_eq!(listed, vec![a.id.clone(), b.id.clone()], "oldest first");
            for (t, d, p, c) in [
                ("BTC", "below", "1", "USD"),
                ("ETH", "near", "1", "USD"),
                ("ETH", "below", "0", "USD"),
                ("ETH", "below", "1", "EUR"),
            ] {
                assert!(
                    s.create_price_alert(t, d, p, c, T0).await.is_err(),
                    "{t} {d} {p} {c}"
                );
            }
            let moved = s
                .update_price_alert(&a.id, "below", "1400", T0 + 2)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(moved.threshold, "1400");
            assert!(
                s.update_price_alert(&a.id, "sideways", "1400", T0 + 2)
                    .await
                    .is_err()
            );
            assert!(s.delete_price_alert(&a.id, T0 + 3).await.unwrap());
            assert!(
                !s.delete_price_alert(&a.id, T0 + 4).await.unwrap(),
                "only once"
            );
            assert!(
                s.update_price_alert(&a.id, "below", "1300", T0 + 4)
                    .await
                    .unwrap()
                    .is_none(),
                "a deleted alert can't be moved"
            );
            assert_eq!(s.active_price_alerts().await.unwrap().len(), 1);
        });
    }

    #[test]
    fn at_most_twenty_active() {
        let (_d, s) = unlocked();
        tauri::async_runtime::block_on(async {
            for i in 0..MAX_ACTIVE {
                s.create_price_alert("ETH", "below", &format!("{}", 1000 + i), "USD", T0 + i)
                    .await
                    .unwrap();
            }
            assert!(matches!(
                s.create_price_alert("ETH", "below", "1", "USD", T0 + 99)
                    .await,
                Err(PriceAlertError::TooMany)
            ));
        });
    }

    #[test]
    fn fires_once_with_its_notification_and_a_fired_alert_stays_put() {
        let (_d, s) = unlocked();
        tauri::async_runtime::block_on(async {
            let a = s
                .create_price_alert("ETH", "below", "1500", "USD", T0)
                .await
                .unwrap();
            assert!(
                s.fire_price_alert(&a.id, "1490", T0 + 10, &note(&a.id))
                    .await
                    .unwrap()
            );
            assert!(
                !s.fire_price_alert(&a.id, "1480", T0 + 20, &note(&a.id))
                    .await
                    .unwrap(),
                "once"
            );
            assert!(s.active_price_alerts().await.unwrap().is_empty());
            assert!(
                !s.delete_price_alert(&a.id, T0 + 30).await.unwrap(),
                "a fired alert isn't active"
            );
            let unread = s.unread_count(None).await.unwrap();
            assert_eq!(unread, 1, "exactly one notification");
        });
    }

    #[test]
    fn locked_storage_refuses() {
        let dir = tempfile::tempdir().unwrap();
        let s = Storage::new(dir.path().join("profiles"));
        tauri::async_runtime::block_on(async {
            assert!(matches!(
                s.active_price_alerts().await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                s.create_price_alert("ETH", "below", "1500", "USD", T0)
                    .await,
                Err(PriceAlertError::Storage(StorageError::Locked))
            ));
        });
    }
}
