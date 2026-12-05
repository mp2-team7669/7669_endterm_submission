//! Session memory (schema v4, docs/tasks/app-wiring-and-memory.md Phase 3): what the user mentioned
//! in the current chat, so "send her 5$" can mean the Alice of two messages ago.
//!
//! `recovery_session` (schema v1) holds the ONE current chat; `session_mentions` and `session_turns`
//! hang off it and are deleted with it (new chat, expiry). Stored: mention kinds and values (names,
//! addresses, ENS names, token symbols the user typed), intents and outcomes. Never stored: message
//! text, model text, tool output, amounts, secrets. Values are personal data: never logged.
use serde::{Deserialize, Serialize};

use super::{Storage, StorageError};

pub const MAX_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const MIN_RETENTION_MS: i64 = 60_000;
pub const MAX_MENTIONS_PER_CALL: usize = 32;
pub const MAX_INTENTS: usize = 8;
pub const MAX_WINDOW: i64 = 50;
const MAX_INDEX: i64 = 1_000_000;

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum SessionInputError {
    #[error("Use a session id of 1–80 letters, digits, hyphens or underscores.")]
    SessionId,
    #[error("Retention must be between one minute and 30 days.")]
    Retention,
    #[error("Unknown or expired session.")]
    Unknown,
    #[error("A mention is a person, address, ens or token with a value of 1–128 characters.")]
    Mention,
    #[error("A mention can only link to a person mentioned earlier in the same session.")]
    Link,
    #[error("Too many values in one call.")]
    TooMany,
    #[error("Turns and seqs are whole numbers from 0.")]
    Index,
    #[error("Intents are taxonomy names (lowercase letters and underscores).")]
    Intent,
    #[error("Unknown outcome.")]
    Outcome,
}

/// One mention to add (the user's own words only; never an amount).
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MentionInput {
    pub kind: String,
    pub value: String,
    /// The seq of a person mentioned earlier in this session that this address/ENS belongs to.
    pub linked_to: Option<f64>,
}

#[derive(Debug, Serialize, specta::Type, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionMention {
    pub seq: f64,
    pub turn: f64,
    pub kind: String,
    pub value: String,
    pub linked_to: Option<f64>,
    pub created_at: f64,
}

#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTurn {
    pub turn: f64,
    pub intents: Vec<String>,
    pub outcome: String,
    pub mention_seqs: Vec<f64>,
    pub created_at: f64,
}

/// The last N turns of the current session and the mentions they added, oldest first.
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecent {
    pub turns: Vec<SessionTurn>,
    /// Mentions added in those turns, plus any person an address in them links to.
    pub mentions: Vec<SessionMention>,
}

pub fn session_id(s: &str) -> Result<&str, SessionInputError> {
    let ok = (1..=80).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    ok.then_some(s).ok_or(SessionInputError::SessionId)
}

pub fn retention(ms: f64) -> Result<i64, SessionInputError> {
    let ok = ms.is_finite()
        && ms.fract() == 0.0
        && (MIN_RETENTION_MS as f64..=MAX_RETENTION_MS as f64).contains(&ms);
    ok.then_some(ms as i64).ok_or(SessionInputError::Retention)
}

pub fn index(n: f64) -> Result<i64, SessionInputError> {
    let ok = n.is_finite() && n.fract() == 0.0 && (0.0..=MAX_INDEX as f64).contains(&n);
    ok.then_some(n as i64).ok_or(SessionInputError::Index)
}

pub fn mention(m: &MentionInput) -> Result<(), SessionInputError> {
    let kind_ok = matches!(m.kind.as_str(), "person" | "address" | "ens" | "token");
    let len = m.value.trim().chars().count();
    let value_ok = (1..=128).contains(&len) && !m.value.chars().any(char::is_control);
    if !kind_ok || !value_ok {
        return Err(SessionInputError::Mention);
    }
    if let Some(l) = m.linked_to
        && (index(l).is_err() || !matches!(m.kind.as_str(), "address" | "ens"))
    {
        return Err(SessionInputError::Link);
    }
    Ok(())
}

pub fn intents(list: &[String]) -> Result<String, SessionInputError> {
    let ok = list.len() <= MAX_INTENTS
        && list.iter().all(|i| {
            (1..=64).contains(&i.len()) && i.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        });
    if !ok {
        return Err(SessionInputError::Intent);
    }
    serde_json::to_string(list).map_err(|_| SessionInputError::Intent)
}

pub fn outcome(s: &str) -> Result<&str, SessionInputError> {
    matches!(
        s,
        "answer" | "clarify" | "blocked" | "draft" | "schedule_form" | "error"
    )
    .then_some(s)
    .ok_or(SessionInputError::Outcome)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Rust-side failures: storage errors, or a rejected input.
#[derive(Debug)]
pub enum SessionError {
    Storage(StorageError),
    Input(SessionInputError),
}

impl From<StorageError> for SessionError {
    fn from(e: StorageError) -> Self {
        Self::Storage(e)
    }
}

impl From<SessionInputError> for SessionError {
    fn from(e: SessionInputError) -> Self {
        Self::Input(e)
    }
}

/// Deletes an expired current session (and, by cascade, its memory). Used on unlock.
pub(crate) async fn clear_expired(conn: &mut sqlx::SqliteConnection) -> Result<u64, sqlx::Error> {
    let r = sqlx::query("DELETE FROM recovery_session WHERE expires_at <= ?")
        .bind(now_ms())
        .execute(conn)
        .await?;
    Ok(r.rows_affected())
}

fn db(_: sqlx::Error) -> StorageError {
    StorageError::Database
}

impl Storage {
    /// Deletes the current session if it has expired (cascades to its mentions and turns). Returns
    /// whether a row was deleted. TODO(storage-owner): meant for unlock and session_start; nothing
    /// calls it yet.
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "not wired to unlock / session_start yet")
    )]
    pub async fn delete_expired_sessions(&self) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        Ok(clear_expired(&mut session.db).await.map_err(db)? > 0)
    }

    /// Creates the current session, replacing any other (whose memory is deleted with it).
    /// Starting the same id again keeps its memory and only extends the expiry.
    pub async fn session_start(&self, id: &str, retention_ms: i64) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        sqlx::query("DELETE FROM recovery_session WHERE session_id <> ? OR expires_at <= ?")
            .bind(id)
            .bind(now)
            .execute(&mut session.db)
            .await
            .map_err(db)?;
        sqlx::query(
            "INSERT INTO recovery_session (singleton, session_id, created_at, updated_at, expires_at) \
             VALUES (1, ?, ?, ?, ?) \
             ON CONFLICT(singleton) DO UPDATE SET updated_at = max(excluded.updated_at, created_at), \
             expires_at = max(excluded.expires_at, created_at + 1)",
        )
        .bind(id)
        .bind(now)
        .bind(now)
        .bind(now + retention_ms)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Extends the session's expiry. False if it doesn't exist (or had expired, and was deleted).
    pub async fn session_touch(&self, id: &str, retention_ms: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        sqlx::query("DELETE FROM recovery_session WHERE expires_at <= ?")
            .bind(now)
            .execute(&mut session.db)
            .await
            .map_err(db)?;
        let r = sqlx::query(
            "UPDATE recovery_session SET updated_at = max(?, created_at), expires_at = max(?, created_at + 1) \
             WHERE session_id = ?",
        )
        .bind(now)
        .bind(now + retention_ms)
        .bind(id)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// Deletes the session and everything it remembered. False if there was none.
    pub async fn session_end(&self, id: &str) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let r = sqlx::query("DELETE FROM recovery_session WHERE session_id = ?")
            .bind(id)
            .execute(&mut session.db)
            .await
            .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// Adds mentions for `turn` and returns their seqs. All or none.
    pub async fn session_add_mentions(
        &self,
        id: &str,
        turn: i64,
        items: &[MentionInput],
    ) -> Result<Vec<i64>, SessionError> {
        if items.len() > MAX_MENTIONS_PER_CALL {
            return Err(SessionInputError::TooMany.into());
        }
        for m in items {
            mention(m)?;
        }
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = sqlx::Connection::begin(&mut session.db).await.map_err(db)?;
        let now = now_ms();
        let live: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM recovery_session WHERE session_id = ? AND expires_at > ?",
        )
        .bind(id)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        if live.is_none() {
            return Err(SessionInputError::Unknown.into());
        }
        let mut next: i64 = sqlx::query_scalar(
            "SELECT coalesce(max(seq) + 1, 0) FROM session_mentions WHERE session_id = ?",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        let mut seqs = Vec::with_capacity(items.len());
        for m in items {
            if let Some(l) = m.linked_to.map(|l| l as i64) {
                let person: Option<i64> = sqlx::query_scalar(
                    "SELECT 1 FROM session_mentions WHERE session_id = ? AND seq = ? AND kind = 'person'",
                )
                .bind(id)
                .bind(l)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
                if person.is_none() {
                    return Err(SessionInputError::Link.into());
                }
            }
            sqlx::query(
                "INSERT INTO session_mentions (session_id, seq, turn, kind, value, linked_to, created_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(next)
            .bind(turn)
            .bind(&m.kind)
            .bind(m.value.trim())
            .bind(m.linked_to.map(|l| l as i64))
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            seqs.push(next);
            next += 1;
        }
        tx.commit().await.map_err(db)?;
        Ok(seqs)
    }

    /// Records a turn: its intents, outcome and the mention seqs it added or used.
    pub async fn session_add_turn(
        &self,
        id: &str,
        turn: i64,
        intents_json: &str,
        outcome: &str,
        mention_seqs: &[i64],
    ) -> Result<(), SessionError> {
        if mention_seqs.len() > MAX_MENTIONS_PER_CALL {
            return Err(SessionInputError::TooMany.into());
        }
        if mention_seqs.iter().any(|s| !(0..=MAX_INDEX).contains(s)) {
            return Err(SessionInputError::Index.into());
        }
        let seqs = serde_json::to_string(mention_seqs).map_err(|_| SessionInputError::Index)?;
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        let r = sqlx::query(
            "INSERT INTO session_turns (session_id, turn, intents_json, outcome, mentions_json, created_at) \
             SELECT session_id, ?, ?, ?, ?, ? FROM recovery_session WHERE session_id = ? AND expires_at > ?",
        )
        .bind(turn)
        .bind(intents_json)
        .bind(outcome)
        .bind(&seqs)
        .bind(now)
        .bind(id)
        .bind(now)
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        if r.rows_affected() != 1 {
            return Err(SessionInputError::Unknown.into());
        }
        Ok(())
    }

    /// The last `window` turns of the session (oldest first) and the mentions added in them, plus
    /// persons that an address in them links to. An unknown or expired session has none.
    pub async fn session_recent(
        &self,
        id: &str,
        window: i64,
    ) -> Result<SessionRecent, SessionError> {
        if !(1..=MAX_WINDOW).contains(&window) {
            return Err(SessionInputError::Index.into());
        }
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let live: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM recovery_session WHERE session_id = ? AND expires_at > ?",
        )
        .bind(id)
        .bind(now_ms())
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)?;
        if live.is_none() {
            return Ok(SessionRecent {
                turns: vec![],
                mentions: vec![],
            });
        }
        let mut rows: Vec<(i64, String, String, String, i64)> = sqlx::query_as(
            "SELECT turn, intents_json, outcome, mentions_json, created_at FROM session_turns \
             WHERE session_id = ? ORDER BY turn DESC LIMIT ?",
        )
        .bind(id)
        .bind(window)
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        rows.reverse();
        let turns: Vec<SessionTurn> = rows
            .into_iter()
            .map(|(turn, intents, outcome, seqs, created)| SessionTurn {
                turn: turn as f64,
                intents: serde_json::from_str(&intents).unwrap_or_default(),
                outcome,
                mention_seqs: serde_json::from_str::<Vec<i64>>(&seqs)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|x| x as f64)
                    .collect(),
                created_at: created as f64,
            })
            .collect();
        let Some(first) = turns.first().map(|t| t.turn as i64) else {
            return Ok(SessionRecent {
                turns,
                mentions: vec![],
            });
        };
        let mentions: Vec<(i64, i64, String, String, Option<i64>, i64)> = sqlx::query_as(
            "SELECT seq, turn, kind, value, linked_to, created_at FROM session_mentions \
             WHERE session_id = ? AND (turn >= ? OR seq IN ( \
                 SELECT linked_to FROM session_mentions WHERE session_id = ? AND turn >= ? AND linked_to IS NOT NULL)) \
             ORDER BY seq",
        )
        .bind(id)
        .bind(first)
        .bind(id)
        .bind(first)
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        Ok(SessionRecent {
            turns,
            mentions: mentions
                .into_iter()
                .map(
                    |(seq, turn, kind, value, linked_to, created)| SessionMention {
                        seq: seq as f64,
                        turn: turn as f64,
                        kind,
                        value,
                        linked_to: linked_to.map(|l| l as f64),
                        created_at: created as f64,
                    },
                )
                .collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    const DAY: i64 = 86_400_000;

    fn m(kind: &str, value: &str, linked_to: Option<f64>) -> MentionInput {
        MentionInput {
            kind: kind.into(),
            value: value.into(),
            linked_to,
        }
    }

    #[test]
    fn validates_inputs() {
        assert_eq!(session_id("chat-0a1b_C"), Ok("chat-0a1b_C"));
        for bad in ["", "chat 1", "x' OR 1=1 --", &"a".repeat(81)] {
            assert_eq!(session_id(bad), Err(SessionInputError::SessionId), "{bad}");
        }
        assert_eq!(retention(86_400_000.0), Ok(DAY));
        for bad in [0.0, 59_999.0, 1.5e12, f64::NAN, 60_000.5] {
            assert_eq!(retention(bad), Err(SessionInputError::Retention), "{bad}");
        }
        assert!(mention(&m("person", "Alice", None)).is_ok());
        assert!(mention(&m("address", "0xabc", Some(0.0))).is_ok());
        assert_eq!(
            mention(&m("address", "0xabc", Some(-1.0))),
            Err(SessionInputError::Link)
        );
        assert_eq!(
            mention(&m("amount", "5", None)),
            Err(SessionInputError::Mention)
        );
        assert_eq!(
            mention(&m("person", " ", None)),
            Err(SessionInputError::Mention)
        );
        assert_eq!(
            mention(&m("person", &"a".repeat(129), None)),
            Err(SessionInputError::Mention)
        );
        assert_eq!(
            mention(&m("person", "Al\nice", None)),
            Err(SessionInputError::Mention)
        );
        assert_eq!(
            mention(&m("person", "Alice", Some(0.0))),
            Err(SessionInputError::Link)
        );
        assert_eq!(
            intents(&["send_crypto".into()]),
            Ok("[\"send_crypto\"]".into())
        );
        assert_eq!(
            intents(&["Send crypto".into()]),
            Err(SessionInputError::Intent)
        );
        assert_eq!(outcome("draft"), Ok("draft"));
        assert_eq!(outcome("signed"), Err(SessionInputError::Outcome));
        assert_eq!(index(-1.0), Err(SessionInputError::Index));
        assert_eq!(index(2.0), Ok(2));
    }

    #[test]
    fn remembers_links_windows_and_forgets() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            assert!(matches!(
                storage.session_start("s1", DAY).await,
                Err(StorageError::Locked)
            ));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();

            storage.session_start("s1", DAY).await.unwrap();
            let alice = storage
                .session_add_mentions("s1", 0, &[m("person", "Alice", None)])
                .await
                .unwrap();
            assert_eq!(alice, vec![0]);
            storage
                .session_add_turn("s1", 0, "[\"educational_query\"]", "answer", &alice)
                .await
                .unwrap();
            let addr = storage
                .session_add_mentions("s1", 1, &[m("address", "0xAbC", Some(0.0))])
                .await
                .unwrap();
            assert_eq!(addr, vec![1]);
            storage
                .session_add_turn("s1", 1, "[\"send_crypto\"]", "draft", &[0, 1])
                .await
                .unwrap();
            // A link must point at a person of this session
            assert!(matches!(
                storage
                    .session_add_mentions("s1", 2, &[m("address", "0xdef", Some(1.0))])
                    .await,
                Err(SessionError::Input(SessionInputError::Link))
            ));
            // The same turn twice is refused by the database
            assert!(
                storage
                    .session_add_turn("s1", 1, "[]", "answer", &[])
                    .await
                    .is_err()
            );

            let all = storage.session_recent("s1", 5).await.unwrap();
            assert_eq!(
                all.turns.iter().map(|t| t.turn).collect::<Vec<_>>(),
                vec![0.0, 1.0]
            );
            assert_eq!(all.turns[1].mention_seqs, vec![0.0, 1.0]);
            assert_eq!(all.mentions.len(), 2);
            // Window of 1: turn 1, its address, and the person it links to
            let last = storage.session_recent("s1", 1).await.unwrap();
            assert_eq!(last.turns.len(), 1);
            assert_eq!(
                last.mentions
                    .iter()
                    .map(|x| (x.seq, x.kind.as_str()))
                    .collect::<Vec<_>>(),
                vec![(0.0, "person"), (1.0, "address")]
            );
            assert!(storage.session_touch("s1", DAY).await.unwrap());

            // Another session replaces this one, and its memory goes with it
            storage.session_start("s2", DAY).await.unwrap();
            assert_eq!(
                storage.session_recent("s1", 5).await.unwrap().turns.len(),
                0
            );
            assert!(matches!(
                storage
                    .session_add_mentions("s1", 3, &[m("person", "Bob", None)])
                    .await,
                Err(SessionError::Input(SessionInputError::Unknown))
            ));
            // New chat: end deletes it
            storage
                .session_add_mentions("s2", 0, &[m("person", "Bob", None)])
                .await
                .unwrap();
            assert!(storage.session_end("s2").await.unwrap());
            assert!(!storage.session_end("s2").await.unwrap());

            // Expiry: an expired session is deleted (with its rows) by the cleanup and isn't read
            storage.session_start("s3", DAY).await.unwrap();
            storage
                .session_add_mentions("s3", 0, &[m("person", "Cy", None)])
                .await
                .unwrap();
            {
                let mut guard = storage.session.lock().await;
                let db = &mut guard.as_mut().unwrap().db;
                sqlx::query(
                    "UPDATE recovery_session SET created_at = 0, updated_at = 0, expires_at = 1",
                )
                .execute(&mut *db)
                .await
                .unwrap();
            }
            assert_eq!(
                storage.session_recent("s3", 5).await.unwrap().turns.len(),
                0
            );
            assert!(!storage.session_touch("s3", DAY).await.unwrap());
            storage.session_start("s3", DAY).await.unwrap();
            {
                let mut guard = storage.session.lock().await;
                let db = &mut guard.as_mut().unwrap().db;
                let n: i64 = sqlx::query_scalar("SELECT count(*) FROM session_mentions")
                    .fetch_one(&mut *db)
                    .await
                    .unwrap();
                assert_eq!(n, 0, "the expired session's mentions were deleted with it");
                sqlx::query(
                    "UPDATE recovery_session SET created_at = 0, updated_at = 0, expires_at = 1",
                )
                .execute(&mut *db)
                .await
                .unwrap();
            }
            assert!(storage.delete_expired_sessions().await.unwrap());
            assert!(!storage.delete_expired_sessions().await.unwrap());
        });
    }
}
