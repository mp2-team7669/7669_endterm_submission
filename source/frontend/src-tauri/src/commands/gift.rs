// @pipeline sign
//! Gift links (research/scopes/25-gift-links.md), the app side.
//!
//! Creating a gift is an ordinary send to the wallet's next gift account, signed with one PIN through
//! the normal send path (`commands::signing::sign_prepared_send` with `gift`). In that same approval
//! Rust derives the gift key, builds the link (sealed under a 5-word code if asked), moves the wallet
//! on to its next gift account, and parks the link here until the page asks to share it. Sharing
//! writes the link to the clipboard from Rust and shows the code in a native dialog: the page sees
//! neither, only the gift's address.
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use alloy_primitives::{Address, B256};
use serde::Serialize;
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::secrets::{self, Secret};
use crate::signing::{gift as link, sign};
use crate::storage::Storage;
use crate::storage::gifts::{AttemptKind, AttemptState, ClaimedGiftView, GiftView, NewAttempt};
use crate::wallet::store;
use tauri::State;

use crate::commands::backend::Backend;

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

/// A gift just signed: its account, and the link (and code) that open it. Never printed.
pub(crate) struct Issued {
    pub(crate) index: u32,
    pub(crate) address: Address,
    pub(crate) link: Zeroizing<String>,
    pub(crate) code: Option<Zeroizing<String>>,
}

impl std::fmt::Debug for Issued {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Issued")
            .field("index", &self.index)
            .field("address", &self.address)
            .finish_non_exhaustive()
    }
}

fn next_gift(dir: &Path, profile: &[u8; 32], wallet: &str) -> Option<Address> {
    store::record(dir, profile, wallet)
        .ok()?
        .next_gift?
        .address
        .parse()
        .ok()
}

/// True when `to` is the wallet's next gift account.
pub(crate) fn is_next_gift(dir: &Path, profile: &[u8; 32], wallet: &str, to: Address) -> bool {
    next_gift(dir, profile, wallet) == Some(to)
}

/// Refuses a gift whose send isn't to the wallet's next gift account.
pub(crate) fn check_next_gift(
    dir: &Path,
    profile: &[u8; 32],
    wallet: &str,
    to: Address,
) -> Result<(), AppError> {
    if is_next_gift(dir, profile, wallet, to) {
        Ok(())
    } else {
        Err(refuse("This send isn't to your next gift account."))
    }
}

/// After the funding send is signed: uses the next gift account (derived again from `secret`; it
/// must be `to`), and builds its link, sealed under a new code when `protect`.
pub(crate) fn issue(
    dir: &Path,
    profile: &[u8; 32],
    wallet: &str,
    secret: &Secret,
    to: Address,
    protect: bool,
) -> Result<Issued, AppError> {
    check_next_gift(dir, profile, wallet, to)?;
    let used = store::advance_gift(dir, profile, wallet, secret).map_err(refuse)?;
    build(secret, used.index, to, protect)
        .map_err(|_| refuse("This send isn't to your next gift account."))
}

/// Gift `index`'s link again (for "Copy link again"): its key is derived from the root and must be
/// `address`, the account the ledger recorded. A protected gift gets a new code.
pub(crate) fn reissue(
    secret: &Secret,
    index: u32,
    address: Address,
    protect: bool,
) -> Result<Issued, AppError> {
    build(secret, index, address, protect)
}

fn build(secret: &Secret, index: u32, to: Address, protect: bool) -> Result<Issued, AppError> {
    let key = sign::gift(secret, index).map_err(refuse)?;
    if key.address() != to {
        return Err(refuse("This gift doesn't belong to this wallet."));
    }
    let bytes = Zeroizing::new(key.to_bytes().0);
    let (link, code) = if protect {
        let code = link::new_code();
        (
            link::sealed_link(&bytes, &code).map_err(refuse)?,
            Some(code),
        )
    } else {
        (link::plain_link(&bytes), None)
    };
    Ok(Issued {
        index,
        address: to,
        link,
        code,
    })
}

/// The signed funding of a reserved gift: the row moves to `funding_pending` and the funding's attempt is recorded
/// (hash, sender and nonce, all known here), then its account is watched. Before the send is handed to Node: if this
/// fails, nothing is broadcast. Only reconciliation against the chain says whether it was funded (G-03).
pub(crate) async fn record_funded(
    storage: &Storage,
    wallet: &str,
    issued: &Issued,
    funding: &crate::signing::Signed,
    from: Address,
    tx: &alloy_consensus::TxEip1559,
) -> Result<(), AppError> {
    let now = crate::scheduler::now_ms();
    let amount = tx.value.to_string();
    storage
        .gift_mark_funding(
            wallet,
            issued.index,
            &amount,
            issued.code.is_some(),
            funding.hash.0,
            now,
        )
        .await?;
    storage
        .gift_attempt_insert(&NewAttempt {
            wallet,
            gift_address: issued.address,
            kind: AttemptKind::Fund,
            tx_hash: funding.hash.0,
            from: Some(from),
            nonce: Some(tx.nonce),
            to: Some(issued.address),
            amount_wei: Some(amount),
            protected: Some(issued.code.is_some()),
            state: AttemptState::Pending,
            now_ms: now,
        })
        .await?;
    storage
        .add_monitored_account(SEPOLIA, issued.address.0.0, "wallet", Some("Gift"), now)
        .await?;
    Ok(())
}

const SEPOLIA: &str = "eip155:11155111";

// ---- Links waiting to be shared ----------------------------------------------------------------

/// How long a signed gift's link waits for the page to share it.
pub(crate) const SHARE_TTL_MS: u64 = 5 * 60 * 1000;

type Parked = HashMap<B256, (Issued, u64)>;

fn parked() -> &'static Mutex<Parked> {
    static PARKED: OnceLock<Mutex<Parked>> = OnceLock::new();
    PARKED.get_or_init(Mutex::default)
}

/// Keeps `issued` under the funding send's approval digest until `take` (or expiry).
pub(crate) fn park(digest: B256, issued: Issued, now_ms: u64) {
    let mut map = parked().lock().unwrap_or_else(|p| p.into_inner());
    map.retain(|_, (_, expires)| *expires >= now_ms);
    map.insert(digest, (issued, now_ms + SHARE_TTL_MS));
}

/// The parked link for `digest`, once.
pub(crate) fn take(digest: B256, now_ms: u64) -> Option<Issued> {
    let mut map = parked().lock().unwrap_or_else(|p| p.into_inner());
    let (issued, expires) = map.remove(&digest)?;
    (expires >= now_ms).then_some(issued)
}

// ---- Sharing -----------------------------------------------------------------------------------

/// Where a link goes: the clipboard (written so clipboard history and cloud sync skip it) and a
/// native dialog for the code. `gift_share.rs` has the real one.
pub(crate) trait Share: Send + Sync + 'static {
    fn write_secret(&self, text: &str) -> Result<(), AppError>;
    fn read(&self) -> Option<Zeroizing<String>>;
    fn clear(&self);
    fn show_code(&self, code: &str);
}

/// How long a shared link stays on the clipboard.
pub(crate) const CLEAR_AFTER: Duration = Duration::from_secs(60);

/// What the page learns about a shared gift: never the link or the code.
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GiftShared {
    pub address: String,
    pub protected: bool,
    pub clears_in_seconds: u32,
}

/// Copies the link, shows the code (if any), and clears the clipboard after `clear_after` if it
/// still holds the link.
pub(crate) fn deliver(
    share: Arc<dyn Share>,
    issued: Issued,
    clear_after: Duration,
) -> Result<GiftShared, AppError> {
    share.write_secret(&issued.link)?;
    if let Some(code) = &issued.code {
        share.show_code(code);
    }
    let shared = GiftShared {
        address: issued.address.to_checksum(None),
        protected: issued.code.is_some(),
        clears_in_seconds: clear_after.as_secs() as u32,
    };
    let link = issued.link;
    std::thread::spawn(move || {
        std::thread::sleep(clear_after);
        if share.read().as_deref() == Some(&*link) {
            share.clear();
        }
    });
    Ok(shared)
}

pub(crate) mod claim;
pub(crate) use claim::*;
pub(crate) mod lifecycle;
pub(crate) use lifecycle::GiftRecovered;

// ---- Commands ----------------------------------------------------------------------------------

/// The app's `Share` (gift_share.rs), managed in lib.rs.
pub(crate) struct GiftShare(pub(crate) Arc<dyn Share>);

async fn share_now(share: Arc<dyn Share>, issued: Issued) -> Result<GiftShared, AppError> {
    tauri::async_runtime::spawn_blocking(move || deliver(share, issued, CLEAR_AFTER))
        .await
        .map_err(|_| refuse("The gift link couldn't be shared."))?
}

/// Shares the link of the gift just signed under `digest` (the funding send's approval digest).
#[tauri::command]
#[specta::specta]
pub async fn gift_share(
    share: State<'_, GiftShare>,
    digest: String,
) -> Result<GiftShared, AppError> {
    let digest: B256 = digest
        .parse()
        .map_err(|_| refuse("'digest' must be a 32-byte hex hash."))?;
    let issued = take(digest, crate::scheduler::now_ms() as u64).ok_or_else(|| {
        refuse("This gift's link is no longer waiting here: use Copy link again.")
    })?;
    share_now(share.0.clone(), issued).await
}

/// The wallet's sent gifts, newest first, syncing still-funded entries against the chain.
/// Restore recovery when it is pending, else moving the next gift account past anything already used: what the page
/// runs (with the PIN) when the next gift address answers `gift.recheck`.
#[tauri::command]
#[specta::specta]
pub async fn gift_recover(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    pin: String,
) -> Result<GiftRecovered, AppError> {
    let wallet = crate::commands::signing::wallet_name(&wallet)?.to_owned();
    lifecycle::recheck(backend.inner(), &storage, &wallet, Zeroizing::new(pin)).await
}

#[tauri::command]
#[specta::specta]
pub async fn gifts_list(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
) -> Result<Vec<GiftView>, AppError> {
    let wallet = crate::commands::signing::wallet_name(&wallet)?;
    claim::sync_sent_gifts(backend.inner(), &storage, wallet).await
}

/// Gifts claimed by this wallet, newest first (open claims reconciled first; a failed chain read still lists).
#[tauri::command]
#[specta::specta]
pub async fn claimed_gifts_list(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
) -> Result<Vec<ClaimedGiftView>, AppError> {
    let wallet = crate::commands::signing::wallet_name(&wallet)?;
    lifecycle::settle_claims(backend.inner(), &storage, wallet, None)
        .await
        .ok();
    Ok(storage.claimed_gifts_list(wallet).await?)
}

/// The wallet's next gift account, checked (lifecycle::check_next): refused with `gift.recheck` while restore recovery
/// is pending or the account is already used.
pub(crate) async fn next_gift_address(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
) -> Result<String, AppError> {
    let wallet = crate::commands::signing::wallet_name(wallet)?.to_owned();
    Ok(lifecycle::check_next(node, storage, &wallet).await?.address)
}

/// The address of this wallet's next one-time gift account (stored in the unlocked profile record, checked).
#[tauri::command]
#[specta::specta]
pub async fn gift_next_address(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
) -> Result<String, AppError> {
    next_gift_address(backend.inner(), &storage, &wallet).await
}

/// Re-issues gift `index`'s link from the root key (checked against the ledger's address).
/// A protected gift gets a new 5-word code.
pub(crate) async fn reissue_for_wallet(
    storage: &Storage,
    wallet: &str,
    index: u32,
    pin: Zeroizing<String>,
) -> Result<Issued, AppError> {
    let wallet = crate::commands::signing::wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let gift = storage
        .gifts_list(&wallet)
        .await?
        .into_iter()
        .find(|g| g.index == index)
        .ok_or_else(|| refuse("This wallet has no such gift."))?;
    let address: Address = gift.address.parse().map_err(refuse)?;
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            // A gift rebuilt by recovery doesn't know if it had a code: re-share it protected, the safer default.
            reissue(&secret, index, address, gift.protected.unwrap_or(true))
        })
        .await
}

/// Copies gift `index`'s link again: the PIN opens the wallet, its key is derived from the root and
/// checked against the ledger's address. A protected gift gets a new code.
#[tauri::command]
#[specta::specta]
pub async fn gift_share_again(
    share: State<'_, GiftShare>,
    storage: State<'_, Storage>,
    wallet: String,
    index: u32,
    pin: String,
) -> Result<GiftShared, AppError> {
    let issued = reissue_for_wallet(&storage, &wallet, index, Zeroizing::new(pin)).await?;
    share_now(share.0.clone(), issued).await
}

/// A `paws://gift/…` link from the OS (lib.rs, deep links): opened as a pending claim; the page is
/// told its claim id (`gift://opened`) or a fixed refusal (`gift://refused`). Never signs anything.
pub(crate) fn accept_link(app: &tauri::AppHandle, url: &str) {
    use tauri::{Emitter, Manager};
    let claims = app.state::<Claims>();
    let event = match open_claim(&claims, url, crate::scheduler::now_ms() as u64) {
        Ok(opened) => app.emit("gift://opened", opened),
        Err(e) => app.emit("gift://refused", e.to_string()),
    };
    event.ok();
}

/// At most this many links from one OS hand-off, each at most this long.
const MAX_OS_LINKS: usize = 4;
const MAX_OS_LINK_LEN: usize = 2048;

/// The `paws://gift/…` links among what the OS handed over (a second launch's argv, or open-url
/// events). Anything else is ignored; a link's own format is checked when it is opened.
pub(crate) fn deep_link_urls(args: &[String]) -> Vec<&str> {
    args.iter()
        .map(|a| a.trim())
        .filter(|a| a.starts_with("paws://gift/") && a.len() <= MAX_OS_LINK_LEN)
        .take(MAX_OS_LINKS)
        .collect()
}

/// "Claim from clipboard": Rust reads the link, so it never passes through the page.
#[tauri::command]
#[specta::specta]
pub async fn gift_claim_from_clipboard(
    share: State<'_, GiftShare>,
    claims: State<'_, Claims>,
) -> Result<ClaimOpened, AppError> {
    let text = share
        .0
        .read()
        .ok_or_else(|| refuse("There's no gift link on the clipboard."))?;
    open_claim(&claims, text.trim(), crate::scheduler::now_ms() as u64)
}

/// Opens a manually pasted gift link without keeping or echoing the input.
#[tauri::command]
#[specta::specta]
pub async fn gift_claim_link(
    claims: State<'_, Claims>,
    link: String,
) -> Result<ClaimOpened, AppError> {
    let link = Zeroizing::new(link);
    open_claim(&claims, link.trim(), crate::scheduler::now_ms() as u64)
}

/// The gift links opened so far (a link can arrive before the page listens for `gift://opened`).
#[tauri::command]
#[specta::specta]
pub async fn gift_open_claims(claims: State<'_, Claims>) -> Result<Vec<ClaimOpened>, AppError> {
    Ok(claims.open(crate::scheduler::now_ms() as u64))
}

#[tauri::command]
#[specta::specta]
pub async fn gift_unlock_claim(
    claims: State<'_, Claims>,
    claim_id: String,
    code: String,
) -> Result<(), AppError> {
    let code = Zeroizing::new(code);
    let claims = claims.inner();
    unlock_claim(claims, &claim_id, &code, crate::scheduler::now_ms() as u64)
}

#[tauri::command]
#[specta::specta]
pub async fn gift_claim_view(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    claims: State<'_, Claims>,
    claim_id: String,
    wallet: Option<String>,
) -> Result<ClaimView, AppError> {
    claim_view_for_wallet(
        backend.inner(),
        &storage,
        &claims,
        &claim_id,
        wallet.as_deref(),
        crate::scheduler::now_ms() as u64,
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn gift_claim(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    claims: State<'_, Claims>,
    claim_id: String,
    wallet: String,
    to: String,
    pin: String,
) -> Result<ClaimDone, AppError> {
    let to: Address = to.parse().map_err(|_| refuse("'to' is not an address."))?;
    claim(
        backend.inner(),
        &storage,
        &claims,
        &claim_id,
        &wallet,
        to,
        Zeroizing::new(pin),
        crate::scheduler::now_ms() as u64,
    )
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn gift_take_back(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    index: u32,
    pin: String,
) -> Result<ClaimDone, AppError> {
    take_back(
        backend.inner(),
        &storage,
        &wallet,
        index,
        Zeroizing::new(pin),
    )
    .await
}

#[cfg(test)]
mod tests;
