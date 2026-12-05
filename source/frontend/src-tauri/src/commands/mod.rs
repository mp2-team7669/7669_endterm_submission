//! Thin `#[tauri::command]` wrappers. Real logic lives in wallet/, signing/, llm/.
//! Every command needs `#[tauri::command]` + `#[specta::specta]` and an entry in bindings.rs.

pub mod backend;
pub mod batch;
pub mod buckets;
pub mod contacts;
pub mod documents;
pub mod downloads;
pub mod gift;
pub mod ledger;
pub mod llm;
pub(crate) mod network;
pub mod notifications;
pub mod payment_requests;
pub mod policy;
pub(crate) mod pool;
pub mod price_alerts;
pub mod reminders;
pub mod safety_preferences;
pub mod schedules;
pub mod session_memory;
pub mod signing;
pub mod stealth;
pub mod storage;
pub mod transactions;
pub mod wallet;
pub mod zkapi;
