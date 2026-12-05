//! Notification manager: the single entry point for notification records.
//!
//! Producers (the scheduler, the incoming-payment monitor, schedule commands, the Node bridge via
//! the `events` list on its replies, and observations of the app's send/swap calls) describe what
//! happened as a `NotificationEvent`. `normalize` validates it against the shared catalogue
//! (backend/src/notifications/catalogue.json, also used by TypeScript), renders the title and
//! message, cleans untrusted strings, refuses secrets and unknown metadata, and is the ONLY code
//! that can construct a `NewNotification` (its fields are private). Storage inserts it with
//! `ON CONFLICT(event_id) DO NOTHING`, so every producer is idempotent.
//!
//! Native delivery runs on the manager's own worker thread, from a delivery queue in the database
//! (`delivery_state`), so it never blocks a payment, the scheduler or a database write. It goes
//! through `native::NativeNotifier`: one implementation for every OS (the Tauri plugin).
//! Events produced while local data is locked wait in a small in-memory buffer and are saved at the
//! next unlock; if PAWS quits first they are lost (documented limitation).
//!
//! Notifications are informational only: nothing here signs, sends or changes a permission.
pub mod monitor;
pub mod native;
pub mod price_alerts;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, mpsc};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager};

use crate::storage::notifications::{DeliveryState, TxContext, TxKind};
use crate::storage::schedules::SEPOLIA;
use crate::storage::{Storage, StorageError};
use native::{NativeNotifier, NativePermission, TauriNotifier};

const CATALOGUE_JSON: &str = include_str!("../../../backend/src/notifications/catalogue.json");
/// Tauri event the webview can listen to (payload: `{ "unread": number }`).
pub const CHANGED_EVENT: &str = "notifications:changed";
/// kv key holding `NotificationPreferences` as JSON.
pub const PREFERENCES_KEY: &str = "notifications.preferences";
const MAX_BUFFER: usize = 200;
pub const MAX_DELIVERY_ATTEMPTS: i64 = 3;
/// Notifications older than this are not shown by the OS any more (e.g. after a long lock or a
/// restart); they stay in the list. Avoids a burst of stale banners.
pub const MAX_NATIVE_AGE_MS: i64 = 15 * 60 * 1000;
const RESOURCE_TYPES: [&str; 7] = [
    "transaction",
    "schedule",
    "occurrence",
    "authorization",
    "swap",
    "incoming_transfer",
    "price_alert",
];
/// The only metadata keys a notification may carry. Never secrets, never free-form error text.
const METADATA_KEYS: [&str; 16] = [
    "amount",
    "asset",
    "from",
    "to",
    "blockNumber",
    "status",
    "step",
    "scheduleId",
    "occurrenceId",
    "recurrence",
    "timezone",
    "confirmations",
    "tokenAddress",
    "unknownToken",
    "swapId",
    "logIndex",
];

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn hex0x(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

// ---- catalogue ---------------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Catalogue {
    #[cfg_attr(not(test), allow(dead_code))]
    pub version: u32,
    pub categories: Vec<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub priorities: Vec<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub producers: Vec<String>,
    pub events: BTreeMap<String, EventSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventSpec {
    pub category: String,
    pub priority: String,
    pub producer: String,
    pub title: String,
    pub message: String,
    #[serde(default)]
    pub params: Vec<String>,
    #[serde(default)]
    pub variants: BTreeMap<String, String>,
}

/// The shared catalogue (compiled in). Its validity is checked by tests on both sides.
pub fn catalogue() -> &'static Catalogue {
    static CATALOGUE: OnceLock<Catalogue> = OnceLock::new();
    // Compiled in and checked by tests on both sides. If it can't be read anyway, no event is
    // recognised (normalize refuses unknown types), instead of the app stopping.
    CATALOGUE.get_or_init(|| {
        serde_json::from_str(CATALOGUE_JSON).unwrap_or_else(|_| {
            eprintln!("[notifications] the compiled-in catalogue is invalid: no notifications");
            Catalogue::default()
        })
    })
}

// ---- events ------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Producer {
    Rust,
    Node,
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum NotificationError {
    #[error("unknown notification type")]
    UnknownType,
    #[error("this producer may not create that notification type")]
    Producer,
    #[error("invalid event id")]
    EventId,
    #[error("missing or unexpected parameter '{0}'")]
    Param(String),
    #[error("unknown variant")]
    Variant,
    #[error("invalid field '{0}'")]
    Field(&'static str),
    #[error("notifications may not carry secrets")]
    Secret,
    #[error("invalid metadata")]
    Metadata,
}

/// What happened, before validation. Build with `NotificationEvent::new(...)` and the helpers below.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NotificationEvent {
    pub event_type: String,
    pub event_id: String,
    pub params: BTreeMap<String, String>,
    pub variant: Option<String>,
    pub network_id: Option<String>,
    pub wallet_address: Option<[u8; 20]>,
    pub tx_hash: Option<[u8; 32]>,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub metadata: BTreeMap<String, Value>,
    pub created_at: i64,
}

impl NotificationEvent {
    pub fn new(event_type: &str, event_id: impl Into<String>, now: i64) -> Self {
        Self {
            event_type: event_type.to_owned(),
            event_id: event_id.into(),
            created_at: now,
            ..Self::default()
        }
    }
    pub fn param(mut self, key: &str, value: impl Into<String>) -> Self {
        self.params.insert(key.to_owned(), value.into());
        self
    }
    pub fn variant(mut self, variant: &str) -> Self {
        self.variant = Some(variant.to_owned());
        self
    }
    pub fn network(mut self, chain_id: &str) -> Self {
        self.network_id = Some(chain_id.to_owned());
        self
    }
    pub fn wallet(mut self, address: [u8; 20]) -> Self {
        self.wallet_address = Some(address);
        self
    }
    pub fn tx(mut self, hash: [u8; 32]) -> Self {
        self.tx_hash = Some(hash);
        self
    }
    pub fn resource(mut self, kind: &str, id: impl Into<String>) -> Self {
        self.resource_type = Some(kind.to_owned());
        self.resource_id = Some(id.into());
        self
    }
    pub fn meta(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.metadata.insert(key.to_owned(), value.into());
        self
    }

    /// Parses one event from the Node bridge's `events` list. Unknown fields are refused.
    pub fn from_node(v: &Value, now: i64) -> Result<Self, NotificationError> {
        let obj = v.as_object().ok_or(NotificationError::Field("event"))?;
        const KEYS: [&str; 10] = [
            "type",
            "eventId",
            "params",
            "variant",
            "networkId",
            "walletAddress",
            "txHash",
            "resourceType",
            "resourceId",
            "metadata",
        ];
        if obj.keys().any(|k| !KEYS.contains(&k.as_str())) {
            return Err(NotificationError::Field("event"));
        }
        let text = |k: &'static str| obj.get(k).and_then(Value::as_str).map(str::to_owned);
        let mut e = Self::new(
            &text("type").ok_or(NotificationError::Field("type"))?,
            text("eventId").ok_or(NotificationError::EventId)?,
            now,
        );
        if let Some(params) = obj.get("params") {
            for (k, v) in params
                .as_object()
                .ok_or(NotificationError::Field("params"))?
            {
                e.params.insert(
                    k.clone(),
                    v.as_str()
                        .ok_or(NotificationError::Param(k.clone()))?
                        .to_owned(),
                );
            }
        }
        e.variant = text("variant");
        e.network_id = text("networkId");
        if let Some(a) = text("walletAddress") {
            e.wallet_address =
                Some(parse_hex::<20>(&a).ok_or(NotificationError::Field("walletAddress"))?);
        }
        if let Some(h) = text("txHash") {
            e.tx_hash = Some(parse_hex::<32>(&h).ok_or(NotificationError::Field("txHash"))?);
        }
        e.resource_type = text("resourceType");
        e.resource_id = text("resourceId");
        if let Some(m) = obj.get("metadata") {
            for (k, v) in m.as_object().ok_or(NotificationError::Metadata)? {
                e.metadata.insert(k.clone(), v.clone());
            }
        }
        Ok(e)
    }
}

pub(crate) fn parse_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    hex::decode(s.strip_prefix("0x")?).ok()?.try_into().ok()
}

/// A validated, rendered notification. Only `normalize` can build one.
#[derive(Debug, Clone, PartialEq)]
pub struct NewNotification {
    id: String,
    event_id: String,
    event_type: String,
    category: String,
    priority: String,
    title: String,
    message: String,
    network_id: Option<String>,
    wallet_address: Option<[u8; 20]>,
    tx_hash: Option<[u8; 32]>,
    resource_type: Option<String>,
    resource_id: Option<String>,
    metadata: String,
    created_at: i64,
}

impl NewNotification {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn event_id(&self) -> &str {
        &self.event_id
    }
    pub fn event_type(&self) -> &str {
        &self.event_type
    }
    pub fn category(&self) -> &str {
        &self.category
    }
    pub fn priority(&self) -> &str {
        &self.priority
    }
    pub fn title(&self) -> &str {
        &self.title
    }
    pub fn message(&self) -> &str {
        &self.message
    }
    pub fn network_id(&self) -> Option<&str> {
        self.network_id.as_deref()
    }
    pub fn wallet_address(&self) -> Option<&[u8; 20]> {
        self.wallet_address.as_ref()
    }
    pub fn tx_hash(&self) -> Option<&[u8; 32]> {
        self.tx_hash.as_ref()
    }
    pub fn resource_type(&self) -> Option<&str> {
        self.resource_type.as_deref()
    }
    pub fn resource_id(&self) -> Option<&str> {
        self.resource_id.as_deref()
    }
    pub fn metadata(&self) -> &str {
        &self.metadata
    }
    pub fn created_at(&self) -> i64 {
        self.created_at
    }
}

/// Removes control, zero-width and bidi-override characters, collapses whitespace, caps length.
/// Blockchain data, token metadata and RPC text are untrusted.
pub fn sanitize_text(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    let mut pending_space = false;
    for c in s.chars() {
        // Invisible formatting characters are dropped (they can disguise text); controls and
        // whitespace become a single space.
        if matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
        {
            continue;
        }
        if c.is_whitespace() || c.is_control() {
            pending_space = count > 0;
            continue;
        }
        if pending_space {
            if count + 1 >= max_chars {
                break;
            }
            out.push(' ');
            count += 1;
            pending_space = false;
        }
        if count >= max_chars {
            break;
        }
        out.push(c);
        count += 1;
    }
    out
}

fn has_secret(s: &str) -> bool {
    s.to_ascii_lowercase().contains("ows_key_")
}

fn valid_id(s: &str) -> bool {
    (1..=200).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":._-".contains(&b))
}

fn valid_chain(s: &str) -> bool {
    crate::storage::transactions::chain_id(s).is_ok()
}

/// Validates and renders an event. The single constructor of `NewNotification`.
pub fn normalize(
    event: &NotificationEvent,
    producer: Producer,
) -> Result<NewNotification, NotificationError> {
    let spec = catalogue()
        .events
        .get(&event.event_type)
        .ok_or(NotificationError::UnknownType)?;
    let allowed = matches!(
        (spec.producer.as_str(), producer),
        ("both", _) | ("rust", Producer::Rust) | ("node", Producer::Node)
    );
    if !allowed {
        return Err(NotificationError::Producer);
    }
    if !valid_id(&event.event_id) {
        return Err(NotificationError::EventId);
    }
    if let Some(extra) = event.params.keys().find(|k| !spec.params.contains(k)) {
        return Err(NotificationError::Param(extra.clone()));
    }
    let mut message = match &event.variant {
        Some(v) => spec
            .variants
            .get(v)
            .ok_or(NotificationError::Variant)?
            .clone(),
        None => spec.message.clone(),
    };
    for name in &spec.params {
        let raw = event
            .params
            .get(name)
            .ok_or_else(|| NotificationError::Param(name.clone()))?;
        if has_secret(raw) {
            return Err(NotificationError::Secret);
        }
        let value = sanitize_text(raw, 64);
        if value.is_empty() {
            return Err(NotificationError::Param(name.clone()));
        }
        message = message.replace(&format!("{{{name}}}"), &value);
    }
    if let Some(n) = &event.network_id
        && !valid_chain(n)
    {
        return Err(NotificationError::Field("networkId"));
    }
    match (&event.resource_type, &event.resource_id) {
        (None, None) => {}
        (Some(kind), Some(id)) if RESOURCE_TYPES.contains(&kind.as_str()) && valid_id(id) => {}
        _ => return Err(NotificationError::Field("resource")),
    }
    let mut metadata = Map::new();
    for (key, value) in &event.metadata {
        if !METADATA_KEYS.contains(&key.as_str()) {
            return Err(NotificationError::Metadata);
        }
        let clean = match value {
            Value::String(s) if has_secret(s) => return Err(NotificationError::Secret),
            Value::String(s) => Value::String(sanitize_text(s, 120)),
            Value::Number(_) | Value::Bool(_) => value.clone(),
            Value::Null => continue,
            _ => return Err(NotificationError::Metadata),
        };
        metadata.insert(key.clone(), clean);
    }
    let metadata = serde_json::to_string(&metadata).map_err(|_| NotificationError::Metadata)?;
    if metadata.len() > 4096 || message.chars().count() > 500 {
        return Err(NotificationError::Metadata);
    }
    Ok(NewNotification {
        id: crate::storage::schedules::new_id().map_err(|_| NotificationError::Field("id"))?,
        event_id: event.event_id.clone(),
        event_type: event.event_type.clone(),
        category: spec.category.clone(),
        priority: spec.priority.clone(),
        title: spec.title.clone(),
        message,
        network_id: event.network_id.clone(),
        wallet_address: event.wallet_address,
        tx_hash: event.tx_hash,
        resource_type: event.resource_type.clone(),
        resource_id: event.resource_id.clone(),
        metadata,
        created_at: event.created_at.max(0),
    })
}

// ---- stable event identities (Rust producers) -------------------------------------------------

/// One lifecycle event of one transaction: `tx:<chain>:<hash>:<type>`.
pub fn tx_event(event_type: &str, chain_id: &str, hash: [u8; 32], now: i64) -> NotificationEvent {
    NotificationEvent::new(
        event_type,
        format!("tx:{chain_id}:{}:{event_type}", hex0x(&hash)),
        now,
    )
    .network(chain_id)
    .tx(hash)
    .resource("transaction", hex0x(&hash))
}

/// One lifecycle event of one scheduled occurrence: `schedule:<schedule>:<occurrence>:<type>`.
pub fn occurrence_event(
    event_type: &str,
    schedule_id: &str,
    occurrence_id: &str,
    now: i64,
) -> NotificationEvent {
    NotificationEvent::new(
        event_type,
        format!("schedule:{schedule_id}:{occurrence_id}:{event_type}"),
        now,
    )
    .network(SEPOLIA)
    .resource("occurrence", occurrence_id)
    .meta("scheduleId", schedule_id)
    .meta("occurrenceId", occurrence_id)
}

/// A schedule-level event. `instance` separates repeatable actions (each pause is its own event).
pub fn schedule_event(
    event_type: &str,
    schedule_id: &str,
    instance: Option<i64>,
    now: i64,
) -> NotificationEvent {
    let id = match instance {
        Some(i) => format!("schedule:{schedule_id}:{event_type}:{i}"),
        None => format!("schedule:{schedule_id}:{event_type}"),
    };
    NotificationEvent::new(event_type, id, now)
        .network(SEPOLIA)
        .resource("schedule", schedule_id)
        .meta("scheduleId", schedule_id)
}

/// Authorization granted/revoked: at most one of each per authorization.
pub fn authorization_event(
    event_type: &str,
    authorization_id: &str,
    schedule_id: &str,
    now: i64,
) -> NotificationEvent {
    NotificationEvent::new(
        event_type,
        format!("authorization:{authorization_id}:{event_type}"),
        now,
    )
    .network(SEPOLIA)
    .resource("authorization", authorization_id)
    .meta("scheduleId", schedule_id)
}

/// Exact decimal ETH from wei, without trailing zeros: 10^16 -> "0.01".
pub fn format_wei(wei: u128, decimals: u32) -> String {
    let base = 10u128.pow(decimals);
    let (whole, frac) = (wei / base, wei % base);
    if frac == 0 {
        return whole.to_string();
    }
    let frac = format!("{frac:0width$}", width = decimals as usize);
    format!("{whole}.{}", frac.trim_end_matches('0'))
}

// ---- preferences -------------------------------------------------------------------------------

/// Stored in the existing kv table. Category switches control native delivery and whether a new
/// notification starts unread; records are always kept. Security notifications always start
/// unread, whatever the switches say.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationPreferences {
    pub native_enabled: bool,
    pub transaction: bool,
    pub receive: bool,
    pub schedule: bool,
    pub swap: bool,
    pub security: bool,
    /// Price alerts (goal 261130-price-alerts). Missing in preferences saved before v10: on.
    #[serde(default = "on")]
    pub price: bool,
}

fn on() -> bool {
    true
}

impl Default for NotificationPreferences {
    fn default() -> Self {
        Self {
            native_enabled: true,
            transaction: true,
            receive: true,
            schedule: true,
            swap: true,
            security: true,
            price: true,
        }
    }
}

impl NotificationPreferences {
    pub fn category_enabled(&self, category: &str) -> bool {
        match category {
            "transaction" => self.transaction,
            "receive" => self.receive,
            "schedule" => self.schedule,
            "swap" => self.swap,
            "security" => self.security,
            "price" => self.price,
            _ => false,
        }
    }
}

// ---- observations of the app's own send/swap/wallet calls --------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwapStep {
    Approve,
    Swap,
}

/// Public facts read from bridge replies to the webview. Never PINs or other request secrets.
#[derive(Debug, Clone, PartialEq)]
pub enum Observation {
    SendPrepared {
        id: String,
        chain: String,
        from: [u8; 20],
        to: [u8; 20],
        amount: String,
    },
    SendSigned {
        id: String,
        chain: String,
        hash: [u8; 32],
        nonce: String,
        from: [u8; 20],
    },
    SendBroadcast {
        hash: [u8; 32],
        status: String,
    },
    SwapPrepared {
        id: String,
        amount_in: String,
        token_in: String,
    },
    SwapSigned {
        id: String,
        step: SwapStep,
        chain: String,
        hash: [u8; 32],
        nonce: String,
        from: [u8; 20],
    },
    SwapResult {
        hash: [u8; 32],
        status: String,
    },
    WalletAccounts {
        wallet: String,
        addresses: Vec<[u8; 20]>,
    },
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn decimal_amount(a: &str) -> Option<String> {
    let ok = (1..=80).contains(&a.len())
        && a.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && a.bytes().filter(|b| *b == b'.').count() <= 1;
    ok.then(|| a.to_owned())
}

fn nonce_of(v: &Value) -> Option<String> {
    let n = v.get("nonce")?;
    let text = n
        .as_str()
        .map(str::to_owned)
        .or_else(|| n.as_u64().map(|x| x.to_string()))?;
    crate::storage::schedules::parse_wei(&text).map(|_| text)
}

/// Extracts what notifications need from one successful webview call. Pure.
pub fn observe(method: &str, params: &Value, result: &Value) -> Vec<Observation> {
    let mut out = Vec::new();
    match method {
        "send.prepare" => {
            if let (Some(id), Some(chain), Some(from), Some(to), Some(amount)) = (
                s(result, "id"),
                s(result, "chainId"),
                s(result, "from").and_then(parse_hex::<20>),
                s(result, "to").and_then(parse_hex::<20>),
                s(result, "amount").and_then(decimal_amount),
            ) {
                out.push(Observation::SendPrepared {
                    id: id.to_owned(),
                    chain: chain.to_owned(),
                    from,
                    to,
                    amount,
                });
            }
        }
        "send.sign" => {
            if let (Some(id), Some(chain), Some(hash), Some(nonce), Some(from)) = (
                s(params, "id"),
                s(result, "chainId"),
                s(result, "hash").and_then(parse_hex::<32>),
                nonce_of(result),
                s(result, "from").and_then(parse_hex::<20>),
            ) {
                out.push(Observation::SendSigned {
                    id: id.to_owned(),
                    chain: chain.to_owned(),
                    hash,
                    nonce,
                    from,
                });
            }
        }
        "send.broadcast" => {
            if let (Some(hash), Some(status)) = (
                s(result, "hash").and_then(parse_hex::<32>),
                s(result, "status"),
            ) {
                out.push(Observation::SendBroadcast {
                    hash,
                    status: status.to_owned(),
                });
            }
        }
        "swap.prepare" => {
            let quote = result.get("quote").unwrap_or(&Value::Null);
            let token_in = quote
                .get("tokenIn")
                .and_then(|t| s(t, "symbol"))
                .map(|t| sanitize_text(t, 16));
            if let (Some(id), Some(amount_in), Some(token_in)) = (
                s(result, "id"),
                s(quote, "amountIn").and_then(decimal_amount),
                token_in,
            ) {
                out.push(Observation::SwapPrepared {
                    id: id.to_owned(),
                    amount_in,
                    token_in,
                });
            }
        }
        "swap.sign" => {
            let step = match s(result, "step") {
                Some("approve") => Some(SwapStep::Approve),
                Some("swap") => Some(SwapStep::Swap),
                _ => None,
            };
            if let (Some(id), Some(step), Some(chain), Some(hash), Some(nonce), Some(from)) = (
                s(params, "id"),
                step,
                s(result, "chainId"),
                s(result, "hash").and_then(parse_hex::<32>),
                nonce_of(result),
                s(result, "from").and_then(parse_hex::<20>),
            ) {
                out.push(Observation::SwapSigned {
                    id: id.to_owned(),
                    step,
                    chain: chain.to_owned(),
                    hash,
                    nonce,
                    from,
                });
            }
        }
        "swap.broadcast" | "tx.state" => {
            if let (Some(hash), Some(status)) = (
                s(result, "hash").and_then(parse_hex::<32>),
                s(result, "status"),
            ) {
                out.push(Observation::SwapResult {
                    hash,
                    status: status.to_owned(),
                });
            }
        }
        "wallet.create"
        | "wallet.import"
        | "wallet.unlock"
        | "wallet.accounts"
        | "wallet.addAccount"
        | "wallet.renameAccount" => {
            let addresses: Vec<[u8; 20]> = result
                .get("accounts")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|x| s(x, "address").and_then(parse_hex::<20>))
                        .collect()
                })
                .unwrap_or_default();
            if let (Some(wallet), false) = (s(result, "name"), addresses.is_empty()) {
                out.push(Observation::WalletAccounts {
                    wallet: sanitize_text(wallet, 64),
                    addresses,
                });
            }
        }
        _ => {}
    }
    out
}

/// In-memory context between "prepare" and "sign" (keyed by the bridge's id). Bounded.
#[derive(Default)]
pub struct Memory {
    sends: HashMap<String, (String, [u8; 20], [u8; 20], String)>,
    swaps: HashMap<String, (String, String)>,
}

impl Memory {
    fn bound(&mut self) {
        if self.sends.len() > 256 {
            self.sends.clear();
        }
        if self.swaps.len() > 256 {
            self.swaps.clear();
        }
    }
}

/// Applies observations: saves transaction context and watched addresses, and turns broadcast
/// results into lifecycle events, plus whether any newly monitored wallet address was added.
async fn apply_observations(
    storage: &Storage,
    memory: &Mutex<Memory>,
    observations: Vec<Observation>,
    now: i64,
) -> Result<(Vec<NotificationEvent>, bool), StorageError> {
    let mut events = Vec::new();
    let mut account_added = false;
    for o in observations {
        match o {
            Observation::SendPrepared {
                id,
                chain,
                from,
                to,
                amount,
            } => {
                let mut m = lock(memory);
                m.bound();
                m.sends.insert(id, (chain, from, to, amount));
            }
            Observation::SendSigned {
                id,
                chain,
                hash,
                nonce,
                from,
            } => {
                let prepared = lock(memory).sends.remove(&id);
                let (recipient, amount) = match prepared {
                    Some((_, f, to, amount)) if f == from => (Some(to), Some(amount)),
                    _ => (None, None),
                };
                storage
                    .upsert_tx_context(
                        &TxContext {
                            chain_id: chain,
                            tx_hash: hash,
                            kind: TxKind::Send,
                            account: from,
                            recipient,
                            nonce,
                            amount,
                            asset: Some("ETH".into()),
                            resource_id: None,
                        },
                        now,
                    )
                    .await?;
            }
            Observation::SwapPrepared {
                id,
                amount_in,
                token_in,
            } => {
                let mut m = lock(memory);
                m.bound();
                m.swaps.insert(id, (amount_in, token_in));
            }
            Observation::SwapSigned {
                id,
                step,
                chain,
                hash,
                nonce,
                from,
            } => {
                let (amount, asset) = match lock(memory).swaps.get(&id) {
                    Some((a, t)) if step == SwapStep::Swap => (Some(a.clone()), Some(t.clone())),
                    _ => (None, None),
                };
                let kind = if step == SwapStep::Approve {
                    TxKind::SwapApprove
                } else {
                    TxKind::Swap
                };
                let resource_id = valid_id(&id).then_some(id);
                storage
                    .upsert_tx_context(
                        &TxContext {
                            chain_id: chain,
                            tx_hash: hash,
                            kind,
                            account: from,
                            recipient: None,
                            nonce,
                            amount,
                            asset,
                            resource_id,
                        },
                        now,
                    )
                    .await?;
            }
            Observation::SendBroadcast { hash, status } => {
                let chain = storage
                    .tx_context(hash)
                    .await?
                    .map(|c| c.chain_id)
                    .unwrap_or_else(|| SEPOLIA.to_owned());
                match status.as_str() {
                    "accepted" | "already-known" => {
                        events.push(tx_event("transaction.submitted", &chain, hash, now))
                    }
                    "rejected" => {
                        events.push(tx_event("transaction.failed", &chain, hash, now));
                        storage.settle_tx_context(&chain, hash, now).await?;
                    }
                    _ => {} // "unknown": not a failure; the transaction may still arrive
                }
            }
            Observation::SwapResult { hash, status } => {
                let Some(ctx) = storage.tx_context(hash).await? else {
                    continue;
                };
                let (submitted, failed) = match ctx.kind {
                    TxKind::SwapApprove => ("swap.approval.submitted", "swap.approval.failed"),
                    TxKind::Swap => ("swap.submitted", "swap.failed"),
                    TxKind::Send => continue,
                };
                let with = |e: NotificationEvent| match &ctx.resource_id {
                    Some(id) => e.resource("swap", id.clone()).meta("swapId", id.clone()),
                    None => e,
                };
                match status.as_str() {
                    "pending" | "success" | "reverted" => {
                        events.push(with(tx_event(submitted, &ctx.chain_id, hash, now)))
                    }
                    _ => continue, // "unknown": unclear, never a failure
                }
                if status == "success" && ctx.kind == TxKind::Swap {
                    events.push(with(tx_event("swap.included", &ctx.chain_id, hash, now)));
                }
                if status == "reverted" {
                    events.push(with(tx_event(failed, &ctx.chain_id, hash, now)));
                    storage.settle_tx_context(&ctx.chain_id, hash, now).await?;
                }
            }
            Observation::WalletAccounts { wallet, addresses } => {
                let label = (!wallet.is_empty()).then_some(wallet);
                for a in addresses {
                    if storage
                        .add_monitored_account(SEPOLIA, a, "wallet", label.as_deref(), now)
                        .await?
                    {
                        account_added = true;
                    }
                }
            }
        }
    }
    Ok((events, account_added))
}

// ---- the manager -------------------------------------------------------------------------------

pub enum Job {
    /// An event from native code (boxed: it is much larger than the other variants).
    Event(Box<NotificationEvent>),
    /// The `events` list from one Node bridge reply.
    NodeEvents(Vec<Value>),
    Observe(Vec<Observation>),
    /// Something may have been recorded elsewhere (e.g. inside a scheduler transaction).
    Deliver,
}

#[derive(Default, Clone)]
struct Status {
    native_permission: Option<NativePermission>,
    last_error: Option<String>,
}

#[derive(Default)]
pub struct NotificationManager {
    sender: Mutex<Option<mpsc::Sender<Job>>>,
    buffer: Mutex<VecDeque<NewNotification>>,
    memory: Mutex<Memory>,
    status: Mutex<Status>,
}

impl NotificationManager {
    /// Queues a job for the worker. Never blocks the caller.
    pub fn submit(&self, job: Job) {
        if let Some(tx) = lock(&self.sender).as_ref() {
            let _ = tx.send(job);
        }
    }

    /// A sender the Node bridge reader can use for the `events` on replies.
    pub fn node_sink(&self) -> Option<mpsc::Sender<Job>> {
        lock(&self.sender).clone()
    }

    pub fn buffered(&self) -> usize {
        lock(&self.buffer).len()
    }

    pub fn native_permission(&self) -> Option<NativePermission> {
        lock(&self.status).native_permission
    }

    /// What the OS answered when the app asked for permission itself (`request_notification_permission`).
    pub fn note_permission(&self, permission: NativePermission) {
        lock(&self.status).native_permission = Some(permission);
    }

    pub fn last_error(&self) -> Option<String> {
        lock(&self.status).last_error.clone()
    }

    /// Validates and saves one event. While local data is locked it waits in the buffer.
    pub async fn record(
        &self,
        storage: &Storage,
        event: &NotificationEvent,
        producer: Producer,
    ) -> Result<bool, NotificationError> {
        let n = normalize(event, producer)?;
        Ok(self.store(storage, n).await)
    }

    async fn store(&self, storage: &Storage, n: NewNotification) -> bool {
        match storage.insert_notification(&n).await {
            Ok(inserted) => inserted,
            Err(StorageError::Locked) => {
                let mut b = lock(&self.buffer);
                if !b.iter().any(|x| x.event_id == n.event_id) {
                    if b.len() >= MAX_BUFFER {
                        b.pop_front();
                    }
                    b.push_back(n);
                }
                false
            }
            Err(e) => {
                lock(&self.status).last_error = Some(e.to_string());
                false
            }
        }
    }

    /// Saves what was buffered while locked. Returns how many were new.
    pub async fn flush_buffer(&self, storage: &Storage) -> usize {
        let items: Vec<NewNotification> = lock(&self.buffer).drain(..).collect();
        let mut inserted = 0;
        for n in items {
            match storage.insert_notification(&n).await {
                Ok(true) => inserted += 1,
                Ok(false) => {}
                Err(_) => lock(&self.buffer).push_back(n), // still locked: keep for later
            }
        }
        inserted
    }

    /// Processes one job. Returns whether anything may have changed.
    #[cfg(test)]
    pub async fn process(&self, storage: &Storage, job: Job, now: i64) -> bool {
        self.process_job(storage, job, now).await.0
    }

    async fn process_job(&self, storage: &Storage, job: Job, now: i64) -> (bool, bool) {
        match job {
            Job::Event(e) => match self.record(storage, &e, Producer::Rust).await {
                Ok(changed) => (changed, false),
                Err(err) => {
                    lock(&self.status).last_error = Some(format!("{}: {err}", e.event_type));
                    (false, false)
                }
            },
            Job::NodeEvents(values) => {
                let mut changed = false;
                for v in values {
                    let parsed = NotificationEvent::from_node(&v, now)
                        .and_then(|e| normalize(&e, Producer::Node));
                    match parsed {
                        Ok(n) => changed |= self.store(storage, n).await,
                        Err(err) => {
                            lock(&self.status).last_error =
                                Some(format!("Node event refused: {err}"))
                        }
                    }
                }
                (changed, false)
            }
            Job::Observe(obs) => match apply_observations(storage, &self.memory, obs, now).await {
                Ok((events, account_added)) => {
                    let mut changed = false;
                    for e in events {
                        changed |= self
                            .record(storage, &e, Producer::Rust)
                            .await
                            .unwrap_or(false);
                    }
                    (changed, account_added)
                }
                Err(StorageError::Locked) => (false, false),
                Err(e) => {
                    lock(&self.status).last_error = Some(e.to_string());
                    (false, false)
                }
            },
            Job::Deliver => (true, false),
        }
    }

    /// Attempts native delivery of pending notifications. Never deletes a record.
    pub async fn deliver(
        &self,
        storage: &Storage,
        notifier: &dyn NativeNotifier,
        now: i64,
    ) -> Result<usize, StorageError> {
        let prefs = storage.notification_preferences().await?;
        let pending = storage.pending_deliveries(25).await?;
        let mut permission: Option<NativePermission> = None;
        let mut shown = 0;
        for p in pending {
            let (state, error, attempted) = if !prefs.native_enabled {
                (
                    DeliveryState::Skipped,
                    Some("native notifications are turned off"),
                    false,
                )
            } else if p.category != "security" && !prefs.category_enabled(&p.category) {
                (
                    DeliveryState::Skipped,
                    Some("this category is turned off"),
                    false,
                )
            } else if now - p.created_at > MAX_NATIVE_AGE_MS {
                (DeliveryState::Skipped, Some("too old to show"), false)
            } else {
                let perm = *permission.get_or_insert_with(|| match notifier.permission() {
                    // A phone asks only from the app's own screen (`request_notification_permission`): Android shows
                    // the prompt only over a visible activity, and this worker also runs while PAWS is in the
                    // background, where the request fails and every waiting notification was marked failed for good.
                    NativePermission::Prompt if !cfg!(mobile) => notifier.request_permission(),
                    other => other,
                });
                lock(&self.status).native_permission = Some(perm);
                match perm {
                    NativePermission::Granted => match notifier.show(&p.title, &p.message) {
                        Ok(()) => {
                            shown += 1;
                            (DeliveryState::Delivered, None, true)
                        }
                        Err(_) if p.attempts + 1 >= MAX_DELIVERY_ATTEMPTS => (
                            DeliveryState::Failed,
                            Some("the OS did not accept the notification"),
                            true,
                        ),
                        Err(_) => (
                            DeliveryState::Pending,
                            Some("the OS did not accept the notification; will retry"),
                            true,
                        ),
                    },
                    NativePermission::Denied => (
                        DeliveryState::Failed,
                        Some("notification permission denied"),
                        false,
                    ),
                    // A phone that hasn't asked yet keeps it until the user answers in the app, then shows it (or
                    // skips it once too old). On a computer the request above already ran and got no answer.
                    NativePermission::Prompt if cfg!(mobile) => (
                        DeliveryState::Pending,
                        Some("waiting for notification permission"),
                        false,
                    ),
                    NativePermission::Prompt | NativePermission::Unavailable => (
                        DeliveryState::Failed,
                        Some("native notifications are unavailable"),
                        false,
                    ),
                }
            };
            storage
                .set_delivery_result(&p.id, state, error, attempted, now)
                .await?;
        }
        Ok(shown)
    }
}

/// Starts the manager's worker thread: records jobs, flushes the locked-storage buffer after an
/// unlock, attempts native delivery and tells the webview something changed.
pub fn start(app: AppHandle) {
    let (tx, rx) = mpsc::channel::<Job>();
    *lock(&app.state::<NotificationManager>().sender) = Some(tx);
    let notifier: Arc<dyn NativeNotifier> = Arc::new(TauriNotifier::new(app.clone()));
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("paws-notifications".into())
        .spawn(move || {
            fn run<F: std::future::Future>(f: F) -> F::Output {
                tauri::async_runtime::block_on(f)
            }
            loop {
                let first = match rx.recv_timeout(Duration::from_secs(30)) {
                    Ok(job) => Some(job),
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                };
                let manager = app.state::<NotificationManager>();
                let storage = app.state::<Storage>();
                let now = crate::scheduler::now_ms();
                let mut changed = false;
                let mut account_added = false;
                for job in first.into_iter().chain(rx.try_iter()) {
                    let (c, a) = run(manager.process_job(&storage, job, now));
                    changed |= c;
                    account_added |= a;
                }
                if account_added {
                    app.state::<monitor::Monitor>().note_account_added();
                    app.state::<crate::scheduler::Scheduler>().wake();
                }
                if manager.buffered() > 0 {
                    changed |= run(manager.flush_buffer(&storage)) > 0;
                }
                if let Err(e) = run(manager.deliver(&storage, notifier.as_ref(), now))
                    && !matches!(e, StorageError::Locked)
                {
                    lock(&manager.status).last_error = Some(e.to_string());
                }
                if changed && let Ok(unread) = run(storage.unread_count(None)) {
                    let _ = app.emit(CHANGED_EVENT, json!({ "unread": unread }));
                }
            }
        });
    if spawned.is_err() {
        lock(&handle.state::<NotificationManager>().status).last_error =
            Some("The notification worker could not start.".into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    const T0: i64 = 1_800_000_000_000;
    const HASH: [u8; 32] = [0x11; 32];
    const A: [u8; 20] = [0xaa; 20];

    async fn unlocked() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        storage
            .create_profile(
                "notes".into(),
                Zeroizing::new("test-only long password".into()),
            )
            .await
            .unwrap();
        (dir, storage)
    }

    /// Records what the "OS" was asked to show.
    #[derive(Default)]
    struct FakeNotifier {
        permission: Mutex<Option<NativePermission>>,
        fail: Mutex<bool>,
        shown: Mutex<Vec<(String, String)>>,
    }

    impl NativeNotifier for FakeNotifier {
        fn permission(&self) -> NativePermission {
            lock(&self.permission).unwrap_or(NativePermission::Granted)
        }
        fn request_permission(&self) -> NativePermission {
            lock(&self.permission)
                .map(|p| {
                    if p == NativePermission::Prompt {
                        NativePermission::Granted
                    } else {
                        p
                    }
                })
                .unwrap_or(NativePermission::Granted)
        }
        fn show(&self, title: &str, body: &str) -> Result<(), String> {
            if *lock(&self.fail) {
                return Err("toast service unavailable".into());
            }
            lock(&self.shown).push((title.into(), body.into()));
            Ok(())
        }
    }

    fn sample(event_type: &str) -> NotificationEvent {
        let spec = &catalogue().events[event_type];
        let mut e = NotificationEvent::new(event_type, format!("test:{event_type}"), T0);
        for p in &spec.params {
            e = e.param(p, "1");
        }
        e
    }

    #[test]
    fn the_shared_catalogue_is_valid_and_every_template_renders() {
        let c = catalogue();
        assert_eq!(c.version, 1);
        assert!(c.events.len() >= 26);
        for (name, spec) in &c.events {
            assert!(c.categories.contains(&spec.category), "{name}");
            assert!(c.priorities.contains(&spec.priority), "{name}");
            assert!(c.producers.contains(&spec.producer), "{name}");
            let producer = if spec.producer == "node" {
                Producer::Node
            } else {
                Producer::Rust
            };
            let n = normalize(&sample(name), producer).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert!(
                !n.message().contains('{'),
                "{name}: unrendered placeholder in {:?}",
                n.message()
            );
            for v in spec.variants.keys() {
                assert!(
                    normalize(&sample(name).variant(v), producer).is_ok(),
                    "{name}/{v}"
                );
            }
        }
        // The examples from the specification
        let sent = tx_event("transaction.confirmed", SEPOLIA, HASH, T0)
            .param("amount", "0.01")
            .param("asset", "ETH");
        assert_eq!(
            normalize(&sent, Producer::Rust).unwrap().message(),
            "You successfully sent 0.01 ETH."
        );
        let created = schedule_event("schedule.created", "s1", None, T0)
            .param("schedule", "Daily")
            .param("amount", "0.01")
            .param("asset", "ETH")
            .param("when", "9 AM");
        assert_eq!(
            normalize(&created, Producer::Rust).unwrap().message(),
            "Daily payment of 0.01 ETH scheduled for 9 AM."
        );
        let revoked = authorization_event("schedule.authorization.revoked", "a1", "s1", T0);
        let n = normalize(&revoked, Producer::Rust).unwrap();
        assert_eq!(
            (n.category(), n.message()),
            ("security", "Scheduled signing authorization revoked.")
        );
    }

    #[test]
    fn producers_params_variants_and_secrets_are_enforced() {
        // Node can never claim a transaction succeeded, nor create schedule events.
        assert_eq!(
            normalize(&sample("transaction.confirmed"), Producer::Node),
            Err(NotificationError::Producer)
        );
        assert_eq!(
            normalize(&sample("schedule.payment.confirmed"), Producer::Node),
            Err(NotificationError::Producer)
        );
        assert!(normalize(&sample("transaction.insufficient_balance"), Producer::Node).is_ok());
        assert_eq!(
            normalize(&sample("transaction.insufficient_balance"), Producer::Rust),
            Err(NotificationError::Producer)
        );
        assert!(normalize(&sample("security.unauthorized_access"), Producer::Rust).is_ok()); // "both"
        assert_eq!(
            normalize(
                &NotificationEvent::new("no.such.event", "x", T0),
                Producer::Rust
            ),
            Err(NotificationError::UnknownType)
        );
        assert!(matches!(
            normalize(
                &sample("transaction.confirmed").param("pin", "1234"),
                Producer::Rust
            ),
            Err(NotificationError::Param(_))
        ));
        assert!(matches!(
            normalize(
                &NotificationEvent::new("transaction.confirmed", "x", T0).param("amount", "1"),
                Producer::Rust
            ),
            Err(NotificationError::Param(_))
        ));
        assert_eq!(
            normalize(&sample("schedule.paused").variant("nope"), Producer::Rust),
            Err(NotificationError::Variant)
        );
        assert_eq!(
            normalize(
                &NotificationEvent::new("schedule.paused", "bad id!", T0),
                Producer::Rust
            ),
            Err(NotificationError::EventId)
        );
        let token = "ows_key_00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"; // gitleaks:allow (fake key: the test checks it is refused)
        assert_eq!(
            normalize(
                &sample("transaction.confirmed").param("amount", token),
                Producer::Rust
            ),
            Err(NotificationError::Secret)
        );
        assert_eq!(
            normalize(
                &sample("schedule.paused").meta("amount", token),
                Producer::Rust
            ),
            Err(NotificationError::Secret)
        );
        assert_eq!(
            normalize(
                &sample("schedule.paused").meta("privateKey", "0x12"),
                Producer::Rust
            ),
            Err(NotificationError::Metadata)
        );
        assert_eq!(
            normalize(
                &sample("schedule.paused").meta("amount", json!({"nested": 1})),
                Producer::Rust
            ),
            Err(NotificationError::Metadata)
        );
        assert!(matches!(
            normalize(
                &sample("schedule.paused").network("mainnet"),
                Producer::Rust
            ),
            Err(NotificationError::Field(_))
        ));
    }

    #[test]
    fn untrusted_strings_are_cleaned_and_amounts_are_exact() {
        assert_eq!(
            sanitize_text("  Free\u{202E}USDC\u{200B}\n claim\tnow ", 64),
            "FreeUSDC claim now"
        );
        assert_eq!(sanitize_text(&"x".repeat(100), 10).len(), 10);
        let e = tx_event("transaction.received", SEPOLIA, HASH, T0)
            .param("amount", "5")
            .param("asset", "U\u{202E}SDC\u{0007}");
        assert_eq!(
            normalize(&e, Producer::Rust).unwrap().message(),
            "You received 5 USDC."
        );
        assert_eq!(format_wei(10_000_000_000_000_000, 18), "0.01");
        assert_eq!(format_wei(1_000_000_000_000_000_000, 18), "1");
        assert_eq!(format_wei(1, 18), "0.000000000000000001");
        assert_eq!(format_wei(1_500_000, 6), "1.5");
    }

    #[test]
    fn node_events_are_parsed_strictly() {
        let ok = json!({ "type": "swap.insufficient_balance", "eventId": "insufficient:swap:eip155:11155111:0xaa:abc", "networkId": SEPOLIA, "walletAddress": hex0x(&A) });
        let e = NotificationEvent::from_node(&ok, T0).unwrap();
        assert_eq!(e.wallet_address, Some(A));
        assert!(normalize(&e, Producer::Node).is_ok());
        let extra = json!({ "type": "swap.insufficient_balance", "eventId": "x", "pin": "1234" });
        assert!(NotificationEvent::from_node(&extra, T0).is_err());
        let forged = json!({ "type": "transaction.confirmed", "eventId": "x", "params": { "amount": "100", "asset": "ETH" } });
        assert_eq!(
            normalize(
                &NotificationEvent::from_node(&forged, T0).unwrap(),
                Producer::Node
            ),
            Err(NotificationError::Producer)
        );
    }

    #[test]
    fn observations_take_public_facts_and_never_request_secrets() {
        let unlock = observe(
            "wallet.unlock",
            &json!({ "name": "w", "passphrase": "4821" }),
            &json!({ "name": "w", "kind": "mnemonic", "accounts": [{ "index": 0, "address": hex0x(&A) }] }),
        );
        assert_eq!(
            unlock,
            vec![Observation::WalletAccounts {
                wallet: "w".into(),
                addresses: vec![A]
            }]
        );
        assert!(!format!("{unlock:?}").contains("4821"));
        let prepared = observe(
            "send.prepare",
            &json!({}),
            &json!({ "id": "s1", "chainId": SEPOLIA, "from": hex0x(&A), "to": hex0x(&[0xbb; 20]), "amount": "0.01" }),
        );
        assert!(
            matches!(&prepared[0], Observation::SendPrepared { amount, .. } if amount == "0.01")
        );
        assert!(observe("send.prepare", &json!({}), &json!({ "id": "s1", "chainId": SEPOLIA, "from": hex0x(&A), "to": hex0x(&A), "amount": "1e18" })).is_empty());
        assert!(observe("wallet.list", &json!({}), &json!([])).is_empty());
    }

    #[test]
    fn manager_dedupes_buffers_while_locked_and_delivers_through_one_interface() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            let manager = NotificationManager::default();
            // Locked: kept in memory, saved after unlock.
            let e = sample("schedule.paused");
            assert!(!manager.record(&storage, &e, Producer::Rust).await.unwrap());
            assert!(!manager.record(&storage, &e, Producer::Rust).await.unwrap());
            assert_eq!(manager.buffered(), 1, "duplicate events are buffered once");
            storage
                .create_profile(
                    "notes".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert_eq!(manager.flush_buffer(&storage).await, 1);
            assert_eq!(storage.unread_count(None).await.unwrap(), 1);
            assert!(
                !manager.record(&storage, &e, Producer::Rust).await.unwrap(),
                "already stored: not again"
            );

            // Native delivery: one call path for every OS; failures never remove records.
            let fake = FakeNotifier::default();
            assert_eq!(
                manager.deliver(&storage, &fake, T0 + 1_000).await.unwrap(),
                1
            );
            assert_eq!(lock(&fake.shown)[0].0, "Schedule paused");
            assert_eq!(
                manager.deliver(&storage, &fake, T0 + 2_000).await.unwrap(),
                0,
                "delivered once"
            );

            *lock(&fake.fail) = true;
            manager
                .record(&storage, &sample("schedule.resumed"), Producer::Rust)
                .await
                .unwrap();
            for i in 0..3 {
                manager
                    .deliver(&storage, &fake, T0 + 3_000 + i)
                    .await
                    .unwrap();
            }
            let c = storage.delivery_counts().await.unwrap();
            assert_eq!(
                (c.delivered, c.failed, c.pending),
                (1, 1, 0),
                "retried, then failed"
            );

            *lock(&fake.fail) = false;
            *lock(&fake.permission) = Some(NativePermission::Denied);
            manager
                .record(&storage, &sample("swap.submitted"), Producer::Rust)
                .await
                .unwrap();
            manager.deliver(&storage, &fake, T0 + 4_000).await.unwrap();
            assert_eq!(manager.native_permission(), Some(NativePermission::Denied));
            *lock(&fake.permission) = None;
            let prefs = NotificationPreferences {
                native_enabled: false,
                ..Default::default()
            };
            storage.set_notification_preferences(&prefs).await.unwrap();
            manager
                .record(&storage, &sample("swap.failed"), Producer::Rust)
                .await
                .unwrap();
            manager.deliver(&storage, &fake, T0 + 5_000).await.unwrap();
            storage
                .set_notification_preferences(&NotificationPreferences::default())
                .await
                .unwrap();
            manager
                .record(
                    &storage,
                    &NotificationEvent::new("schedule.payment.missed", "late", T0),
                    Producer::Rust,
                )
                .await
                .unwrap();
            manager
                .deliver(&storage, &fake, T0 + MAX_NATIVE_AGE_MS + 1)
                .await
                .unwrap(); // too old to show
            let c = storage.delivery_counts().await.unwrap();
            assert_eq!((c.delivered, c.failed, c.skipped, c.pending), (1, 2, 2, 0));
            let all = storage
                .list_notifications(&Default::default())
                .await
                .unwrap();
            assert_eq!(all.len(), 5, "no record is ever lost to native delivery");
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn send_and_swap_observations_become_lifecycle_events() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let manager = NotificationManager::default();
            let to = [0xbb; 20];
            let run = |obs: Vec<Observation>| manager.process(&storage, Job::Observe(obs), T0);
            run(vec![Observation::SendPrepared {
                id: "s1".into(),
                chain: SEPOLIA.into(),
                from: A,
                to,
                amount: "0.01".into(),
            }])
            .await;
            run(vec![Observation::SendSigned {
                id: "s1".into(),
                chain: SEPOLIA.into(),
                hash: HASH,
                nonce: "7".into(),
                from: A,
            }])
            .await;
            let ctx = storage.tx_context(HASH).await.unwrap().unwrap();
            assert_eq!(
                (ctx.amount.as_deref(), ctx.recipient),
                (Some("0.01"), Some(to))
            );
            // An unclear broadcast is not a failure: nothing.
            run(vec![Observation::SendBroadcast {
                hash: HASH,
                status: "unknown".into(),
            }])
            .await;
            assert_eq!(storage.unread_count(None).await.unwrap(), 0);
            run(vec![Observation::SendBroadcast {
                hash: HASH,
                status: "accepted".into(),
            }])
            .await;
            run(vec![Observation::SendBroadcast {
                hash: HASH,
                status: "already-known".into(),
            }])
            .await;
            let list = storage
                .list_notifications(&Default::default())
                .await
                .unwrap();
            assert_eq!(
                list.iter()
                    .map(|n| n.event_type.as_str())
                    .collect::<Vec<_>>(),
                ["transaction.submitted"]
            );

            // Approval and swap are separate transactions with separate notifications.
            let (approve, swap) = ([0x21; 32], [0x22; 32]);
            run(vec![Observation::SwapPrepared {
                id: "q1".into(),
                amount_in: "10".into(),
                token_in: "USDC".into(),
            }])
            .await;
            run(vec![Observation::SwapSigned {
                id: "q1".into(),
                step: SwapStep::Approve,
                chain: SEPOLIA.into(),
                hash: approve,
                nonce: "8".into(),
                from: A,
            }])
            .await;
            run(vec![Observation::SwapResult {
                hash: approve,
                status: "success".into(),
            }])
            .await;
            run(vec![Observation::SwapSigned {
                id: "q1".into(),
                step: SwapStep::Swap,
                chain: SEPOLIA.into(),
                hash: swap,
                nonce: "9".into(),
                from: A,
            }])
            .await;
            run(vec![Observation::SwapResult {
                hash: swap,
                status: "reverted".into(),
            }])
            .await;
            let types: Vec<String> = storage
                .list_notifications(&Default::default())
                .await
                .unwrap()
                .into_iter()
                .map(|n| n.event_type)
                .collect();
            assert!(types.contains(&"swap.approval.submitted".to_string()));
            assert!(
                !types.contains(&"swap.approval.confirmed".to_string()),
                "confirmation needs depth, not one block"
            );
            assert!(
                types.contains(&"swap.submitted".to_string())
                    && types.contains(&"swap.failed".to_string())
            );
            assert!(
                !types.contains(&"swap.confirmed".to_string())
                    && !types.contains(&"swap.included".to_string()),
                "a reverted swap is never a success"
            );
            assert_eq!(
                storage.open_swap_contexts(10).await.unwrap().len(),
                1,
                "the approval still waits for depth"
            );
            let (changed, added) = manager
                .process_job(
                    &storage,
                    Job::Observe(vec![Observation::WalletAccounts {
                        wallet: "main".into(),
                        addresses: vec![A],
                    }]),
                    T0,
                )
                .await;
            assert!(!changed);
            assert!(added);
            let (_, added_again) = manager
                .process_job(
                    &storage,
                    Job::Observe(vec![Observation::WalletAccounts {
                        wallet: "main".into(),
                        addresses: vec![A],
                    }]),
                    T0,
                )
                .await;
            assert!(!added_again);
            storage.lock().await.unwrap();
        });
    }
}
