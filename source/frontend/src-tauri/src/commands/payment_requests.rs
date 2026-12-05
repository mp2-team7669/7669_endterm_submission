// @pipeline payment-links
//! Payment requests for the webview: check a pasted or deep-linked request (`payment_request.rs`),
//! and hand over the link the OS delivered. Nothing here prepares, signs or broadcasts: paying goes
//! through the existing send flow (prepare → clear-signing review → PIN → `send.sign`).
use std::collections::VecDeque;
use std::sync::Mutex;

use alloy_primitives::Address;
use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::Zeroizing;

use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::payment_links::{self, CreatedPaymentRequest, OpenedPaymentRequest};
use crate::payment_request::{self, MAX_LINK_CHARS, VerifiedPaymentRequest};
use crate::storage::payment_links::{
    PaymentLinkError, PaymentRequestStatus, QueuedLink, ReplayRecord, ReplayState,
};
use crate::storage::{Storage, StorageError};

/// Tells the webview a link is waiting (no payload: it takes the link with
/// `payment_request_take_incoming`, so a cold start and a running app work the same way).
pub const INCOMING_EVENT: &str = "payment-request:incoming";

/// Links the OS delivered before local data was unlocked (the queue lives in the profile's database);
/// at most MAX_BUFFERED, oldest first, never overwritten.
#[derive(Default)]
pub struct IncomingLinks(Mutex<VecDeque<String>>, tokio::sync::Mutex<()>);
const MAX_BUFFERED: usize = 20;

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

/// Checks a request code (a `paws://pay/v1/…` link) and returns only checked values.
#[tauri::command]
#[specta::specta]
pub fn payment_request_verify(code: String) -> Result<VerifiedPaymentRequest, AppError> {
    payment_request::verify(&code).map_err(refuse)
}

/// The oldest waiting link, once: it is marked processed as it is handed over (the next call returns
/// the next one, or null). Same shape as before the queue, so the pay screen needs no change.
#[tauri::command]
#[specta::specta]
pub async fn payment_request_take_incoming(
    links: State<'_, IncomingLinks>,
    storage: State<'_, Storage>,
) -> Result<Option<String>, AppError> {
    flush(&storage, &links).await;
    match storage.take_payment_link(now_ms() as i64).await {
        Ok(link) => Ok(link),
        // Local data still locked: hand over the oldest buffered link instead.
        Err(StorageError::Locked) => Ok(links.0.lock().ok().and_then(|mut b| b.pop_front())),
        Err(e) => Err(refuse(e)),
    }
}

/// Every link waiting, oldest first (the queue survives restarts once local data is unlocked).
#[tauri::command]
#[specta::specta]
pub async fn payment_links_pending(
    links: State<'_, IncomingLinks>,
    storage: State<'_, Storage>,
) -> Result<Vec<QueuedLink>, AppError> {
    flush(&storage, &links).await;
    storage.pending_payment_links().await.map_err(refuse)
}

/// Marks a waiting link processed, or dismisses it. Idempotent: false when it wasn't waiting.
#[tauri::command]
#[specta::specta]
pub async fn payment_link_settle(
    storage: State<'_, Storage>,
    id: f64,
    dismissed: bool,
) -> Result<bool, AppError> {
    storage
        .settle_payment_link(id as i64, dismissed, now_ms() as i64)
        .await
        .map_err(refuse)
}

/// Opens a request (a v2 link with its five-word code, or a v1 link) and checks it in Rust. Records
/// that this profile verified it; prepares, signs and pays nothing.
#[tauri::command]
#[specta::specta]
pub async fn payment_request_open(
    storage: State<'_, Storage>,
    link: String,
    code: Option<String>,
) -> Result<OpenedPaymentRequest, AppError> {
    let code = code.map(Zeroizing::new);
    payment_links::open(
        &storage,
        &link,
        code.as_deref().map(String::as_str),
        now_ms(),
    )
    .await
}

/// Creates a v2 request: a one-time receiving address, signed with the PIN, sealed under a new
/// five-word code. `amount` is decimal ETH; `validitySecs` defaults to 24 h, at most 7 days.
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn payment_request_create(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    address: String,
    amount: String,
    validity_secs: Option<u32>,
    payer: Option<String>,
    pin: String,
) -> Result<CreatedPaymentRequest, AppError> {
    let pin = Zeroizing::new(pin);
    let requester: Address = address
        .parse()
        .map_err(|_| refuse(payment_request::RequestError::BadRecipient))?;
    let payer = payer
        .map(|p| p.parse::<Address>())
        .transpose()
        .map_err(|_| refuse(payment_request::RequestError::BadRecipient))?;
    let amount_wei = payment_request::parse_eth(&amount).map_err(refuse)?;
    let req = payment_links::NewRequest {
        wallet,
        requester,
        amount_wei,
        validity_secs: validity_secs.map(u64::from),
        payer,
    };
    payment_links::create(&backend, &storage, req, pin, now_ms()).await
}

/// Every request this profile made, newest first, each with its status from the chain.
#[tauri::command]
#[specta::specta]
pub async fn payment_requests_list(
    storage: State<'_, Storage>,
) -> Result<Vec<PaymentRequestStatus>, AppError> {
    let now = now_ms() / 1000;
    let mut out = Vec::new();
    for r in storage.payment_requests().await.map_err(refuse)? {
        out.push(
            storage
                .payment_request_status(r.fields.request_id, now)
                .await
                .map_err(refuse)?,
        );
    }
    Ok(out)
}

/// One request's status: paid only when confirmed transfers to its own address add up to the amount.
#[tauri::command]
#[specta::specta]
pub async fn payment_request_status(
    storage: State<'_, Storage>,
    request_id: String,
) -> Result<PaymentRequestStatus, AppError> {
    storage
        .payment_request_status(request_id_of(&request_id)?, now_ms() / 1000)
        .await
        .map_err(refuse)
}

/// Stops showing a request as payable. Money that still arrives is still counted.
#[tauri::command]
#[specta::specta]
pub async fn payment_request_cancel(
    storage: State<'_, Storage>,
    request_id: String,
) -> Result<bool, AppError> {
    storage
        .cancel_payment_request(request_id_of(&request_id)?, (now_ms() / 1000) as i64)
        .await
        .map_err(refuse)
}

/// The payer's progress with a request (prepared, submitted, confirmed, failed, dismissed): forward
/// only, so a paid request can't be prepared again. Returns the record before.
#[tauri::command]
#[specta::specta]
pub async fn payment_replay_advance(
    storage: State<'_, Storage>,
    requester: String,
    request_id: String,
    state: ReplayState,
    tx_hash: Option<String>,
) -> Result<Option<ReplayRecord>, AppError> {
    let requester: Address = requester
        .parse()
        .map_err(|_| refuse(payment_request::RequestError::BadRecipient))?;
    let tx: Option<[u8; 32]> = tx_hash
        .map(|h| {
            hex::decode(h.trim_start_matches("0x"))
                .ok()
                .and_then(|b| b.try_into().ok())
        })
        .map(|h| h.ok_or_else(|| refuse("'txHash' must be a 32-byte hash.")))
        .transpose()?;
    storage
        .advance_replay(
            requester,
            request_id_of(&request_id)?,
            state,
            tx,
            now_ms() as i64,
        )
        .await
        .map_err(refuse)
}

pub(crate) fn request_id_of(hex_id: &str) -> Result<[u8; 16], AppError> {
    hex::decode(hex_id)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| refuse(payment_request::RequestError::Malformed))
}

fn now_ms() -> u64 {
    crate::scheduler::now_ms() as u64
}

/// The `paws://pay/…` URLs among what the OS delivered, in order, each cut to just over the size
/// limit (so an oversized one is still refused as oversized). Gift links are never taken here.
fn pay_urls(urls: impl IntoIterator<Item = String>) -> Vec<String> {
    urls.into_iter()
        .filter(|u| u.starts_with("paws://pay/"))
        .map(|url| url.chars().take(MAX_LINK_CHARS + 1).collect())
        .collect()
}

/// Moves buffered links into the profile's queue once local data is unlocked; a full queue drops the
/// newest and says so. Nothing is ever overwritten.
async fn flush(storage: &Storage, links: &IncomingLinks) {
    // One flush at a time (the OS delivery and an IPC call may both start one), so links keep their order.
    let _one = links.1.lock().await;
    loop {
        let Some(next) = links.0.lock().ok().and_then(|b| b.front().cloned()) else {
            return;
        };
        match storage.enqueue_payment_link(&next, now_ms() as i64).await {
            Ok(_) | Err(PaymentLinkError::QueueFull) => {
                if let Ok(mut b) = links.0.lock() {
                    b.pop_front();
                }
            }
            Err(_) => return, // locked: keep them buffered
        }
    }
}

/// Every well-shaped `paws://pay/…` URL the OS delivered joins the queue (buffered in memory until
/// local data is unlocked), oldest first, duplicates dropped; malformed ones are refused unread. Then
/// the window comes forward and the webview is told. A link is only stored: it pays nothing.
pub fn receive<R: tauri::Runtime>(app: &AppHandle<R>, urls: impl IntoIterator<Item = String>) {
    let kept: Vec<String> = pay_urls(urls)
        .into_iter()
        .filter(|u| payment_links::check_shape(u).is_ok())
        .collect();
    if kept.is_empty() {
        return;
    }
    if let Ok(mut buffer) = app.state::<IncomingLinks>().0.lock() {
        for link in kept {
            if !buffer.contains(&link) && buffer.len() < MAX_BUFFERED {
                buffer.push_back(link);
            }
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        flush(&app.state::<Storage>(), &app.state::<IncomingLinks>()).await;
        // Desktop only: a phone has no minimized window to bring back.
        #[cfg(desktop)]
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = app.emit(INCOMING_EVENT, ());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_reports_fixed_messages_without_echoing_input() {
        let err = payment_request_verify("paws://pay/v1/<script>".into())
            .unwrap_err()
            .to_string();
        assert!(!err.contains("script"));
    }

    use serde_json::{Value, json};

    /// A v2-shaped link (version 2, suite 1, the right length): enough for the queue, which checks only
    /// the envelope's shape; opening it needs its code.
    fn v2_link(n: u8) -> String {
        use base64::Engine;
        let mut bytes = vec![n; 261];
        bytes[0] = 2;
        bytes[1] = 1;
        format!(
            "paws://pay/v2/{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        )
    }

    /// The deep-link path from `receive` (what `crate::handle_os_links` calls for every OS delivery) on a
    /// mock app with real storage, and the queue read back through IPC as the webview would.
    #[test]
    fn os_links_queue_in_order_survive_locking_and_never_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_builder()
            .manage(Storage::new(dir.path().join("profiles")))
            .manage(IncomingLinks::default())
            .manage(crate::commands::backend::Backend::default())
            .manage(crate::scheduler::Scheduler::default())
            .manage(crate::notifications::NotificationManager::default())
            .manage(crate::commands::documents::Documents::default())
            .invoke_handler(tauri::generate_handler![
                crate::commands::storage::create_storage_profile,
                crate::commands::storage::unlock_storage,
                crate::commands::storage::lock_storage,
                payment_request_take_incoming,
                payment_links_pending,
                payment_link_settle,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let invoke = |command: &str, body: Value| {
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: command.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: if cfg!(any(windows, target_os = "android")) {
                        "https://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.into(),
                },
            )
            .map(|body| body.deserialize::<Value>().unwrap())
        };
        // `crate::handle_os_links` hands every OS argument to `receive` after taking out gift links.
        let deliver = |urls: Vec<String>| receive(app.handle(), urls);
        let pending = || -> Vec<String> {
            invoke("payment_links_pending", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .map(|q| q["link"].as_str().unwrap().to_owned())
                .collect()
        };
        let password = json!({"id": "alice", "password": "test-only long device password"});

        // Cold start: links arrive before local data is unlocked. Both kept, in order; the duplicate,
        // a malformed link, an oversized one and a non-PAWS argument are not.
        deliver(vec![
            "/Applications/PAWS.app".into(),
            v2_link(10),
            v2_link(11),
            v2_link(10),
            "paws://pay/v2/AAAA".into(),
            format!("paws://pay/v2/{}", "A".repeat(600)),
            "https://example.com".into(),
        ]);
        invoke("create_storage_profile", password.clone()).unwrap();
        invoke("lock_storage", json!({})).unwrap();
        // Locked: the app's take still hands over the oldest buffered link, once.
        assert_eq!(
            invoke("payment_request_take_incoming", json!({})).unwrap(),
            json!(v2_link(10))
        );
        invoke("unlock_storage", password.clone()).unwrap();
        assert_eq!(
            pending(),
            vec![v2_link(11)],
            "the buffered link moved into the queue on unlock"
        );

        // A running app: a second link doesn't replace the first; the same link twice is one entry.
        deliver(vec![v2_link(12)]);
        deliver(vec![v2_link(13), v2_link(12)]);
        assert_eq!(pending(), vec![v2_link(11), v2_link(12), v2_link(13)]);

        // Settling one leaves the others; doing it twice is harmless.
        let first = invoke("payment_links_pending", json!({})).unwrap()[0]["id"].clone();
        assert_eq!(
            invoke(
                "payment_link_settle",
                json!({"id": first, "dismissed": true})
            )
            .unwrap(),
            json!(true)
        );
        assert_eq!(
            invoke(
                "payment_link_settle",
                json!({"id": first, "dismissed": true})
            )
            .unwrap(),
            json!(false)
        );

        // Many at once: the queue holds 20; the rest are refused, never swapped for older ones.
        deliver((20..45).map(v2_link).collect());
        let after = pending();
        assert_eq!(
            after.len(),
            crate::storage::payment_links::MAX_PENDING_LINKS as usize
        );
        assert_eq!(
            &after[..2],
            &[v2_link(12), v2_link(13)],
            "older links stay first"
        );

        // A restart (lock, unlock): every waiting link is still there; take hands them over oldest first.
        invoke("lock_storage", json!({})).unwrap();
        invoke("unlock_storage", password).unwrap();
        assert_eq!(pending(), after);
        assert_eq!(
            invoke("payment_request_take_incoming", json!({})).unwrap(),
            json!(v2_link(12))
        );
        assert_eq!(pending()[0], v2_link(13));
    }

    #[test]
    fn every_pay_url_is_kept_in_order_and_gift_links_never() {
        assert!(
            pay_urls([
                "paws://gift/v1/11155111.k.secret".to_owned(),
                "paws://gift/v1#11155111.k.secret".to_owned()
            ])
            .is_empty()
        );
        assert_eq!(
            pay_urls([
                "paws://pay/v1/abcd".to_owned(),
                "paws://gift/v1/11155111.k.secret".to_owned(),
                "paws://pay/v2/efgh".to_owned(),
            ]),
            vec![
                "paws://pay/v1/abcd".to_owned(),
                "paws://pay/v2/efgh".to_owned()
            ],
            "two links in one delivery: both kept, nothing overwritten"
        );
        assert_eq!(
            pay_urls([format!("paws://pay/v2/{}", "A".repeat(600))])[0].len(),
            MAX_LINK_CHARS + 1
        );
    }
}
