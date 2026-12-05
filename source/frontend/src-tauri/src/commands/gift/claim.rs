// @pipeline sign
//! Claiming a gift, and taking one back (research/scopes/25-gift-links.md).
//!
//! An opened link becomes a pending claim held here, in memory only: the page gets a claim id (a
//! hash of the link, so the same link opened twice is one claim, and the id reveals nothing). The
//! claim card reads the gift account's balance from the chain, never from the link. Claiming needs
//! the PIN and goes only to one of this wallet's own plain accounts; Node prepares the sweep, Rust
//! checks it field by field and signs it with the gift key (signing/gift.rs), Node broadcasts it once.
//! Taking back is the same sweep, with the key derived again from the root and main as destination.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use alloy_signer_local::PrivateKeySigner;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::lifecycle;
use super::refuse;
use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::secrets;
use crate::signing::gift::{GiftLink, Sweep, open_sealed, parse_link, sign_sweep};
use crate::signing::sign;
use crate::storage::Storage;
use crate::storage::gifts::{AttemptKind, AttemptState, GiftStatus, GiftView, NewAttempt};
use crate::wallet::store;

/// How long an opened link waits to be claimed before it must be opened again.
pub(crate) const CLAIM_TTL_MS: u64 = 30 * 60 * 1000;
const NODE_TIMEOUT: Duration = Duration::from_secs(30);

struct Pending {
    link: GiftLink,
    key: Option<Zeroizing<[u8; 32]>>,
    opened_ms: u64,
}

/// Opened gift links, by claim id. Managed in lib.rs.
#[derive(Default)]
pub(crate) struct Claims(Mutex<HashMap<String, Pending>>);

impl Claims {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.map().len()
    }

    fn key(&self, id: &str, now_ms: u64) -> Result<Zeroizing<[u8; 32]>, AppError> {
        self.meta(id, now_ms).map(|(key, _)| key)
    }

    fn meta(&self, id: &str, now_ms: u64) -> Result<(Zeroizing<[u8; 32]>, bool), AppError> {
        let mut map = self.map();
        map.retain(|_, p| p.opened_ms + CLAIM_TTL_MS >= now_ms);
        let pending = map
            .get(id)
            .ok_or_else(|| refuse("This gift link is no longer open here: open it again."))?;
        let key = pending
            .key
            .clone()
            .ok_or_else(|| refuse(crate::signing::gift::LinkError::CodeRequired))?;
        Ok((key, matches!(pending.link, GiftLink::Sealed { .. })))
    }

    /// The gift account of an open claim (known once its code, if any, was entered).
    pub(crate) fn address(&self, id: &str, now_ms: u64) -> Result<Address, AppError> {
        let key = self.key(id, now_ms)?;
        Ok(signer(&key)?.address())
    }

    /// The open claims (ids only), for a page that loads after a link arrived.
    pub(crate) fn open(&self, now_ms: u64) -> Vec<ClaimOpened> {
        let mut map = self.map();
        map.retain(|_, p| p.opened_ms + CLAIM_TTL_MS >= now_ms);
        map.iter()
            .map(|(id, p)| ClaimOpened {
                claim_id: id.clone(),
                needs_code: p.key.is_none(),
            })
            .collect()
    }

    fn remove(&self, id: &str) {
        self.map().remove(id);
    }
}

fn signer(key: &[u8; 32]) -> Result<PrivateKeySigner, AppError> {
    PrivateKeySigner::from_bytes(&B256::from(*key))
        .map_err(|_| refuse("This gift link doesn't hold a valid key."))
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimOpened {
    pub claim_id: String,
    pub needs_code: bool,
}

/// Opens a gift link as a pending claim. Nothing is signed or sent.
pub(crate) fn open_claim(claims: &Claims, url: &str, now_ms: u64) -> Result<ClaimOpened, AppError> {
    let link = parse_link(url).map_err(refuse)?;
    let claim_id = hex::encode(&Sha256::digest(url.as_bytes())[..16]);
    let key = match &link {
        GiftLink::Plain(k) => Some(k.clone()),
        GiftLink::Sealed { .. } => None,
    };
    let needs_code = key.is_none();
    let mut map = claims.map();
    map.retain(|_, p| p.opened_ms + CLAIM_TTL_MS >= now_ms);
    map.entry(claim_id.clone())
        .and_modify(|p| p.opened_ms = now_ms)
        .or_insert(Pending {
            link,
            key,
            opened_ms: now_ms,
        });
    Ok(ClaimOpened {
        claim_id,
        needs_code,
    })
}

/// Opens a sealed claim with its code.
pub(crate) fn unlock_claim(
    claims: &Claims,
    id: &str,
    code: &str,
    now_ms: u64,
) -> Result<(), AppError> {
    let (salt, sealed) = {
        let map = claims.map();
        let p = map
            .get(id)
            .filter(|p| p.opened_ms + CLAIM_TTL_MS >= now_ms)
            .ok_or_else(|| refuse("This gift link is no longer open here: open it again."))?;
        match &p.link {
            GiftLink::Sealed { salt, sealed } => (*salt, sealed.clone()),
            GiftLink::Plain(_) => return Ok(()),
        }
    };
    // Argon2id takes about a second: not under the lock.
    let key = open_sealed(&salt, &sealed, code).map_err(refuse)?;
    if let Some(p) = claims.map().get_mut(id) {
        p.key = Some(key);
    }
    Ok(())
}

/// What the claim card shows: read from the chain and local gift ledgers.
#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaimView {
    pub address: String,
    pub balance_wei: String,
    pub empty: bool,
    pub own_gift: bool,
    /// Set when local history or on-chain nonce shows this gift is no longer claimable:
    /// `"claimed_by_you"` | `"claimed"` | `"taken_back"` | `"swept"`.
    pub resolved_status: Option<String>,
}

/// The broadcast's result.
#[derive(Debug, Serialize, specta::Type)]
pub struct ClaimDone {
    pub hash: String,
    pub status: String,
}

/// A gift account on chain (latest block): its balance and how many transactions it has sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ChainState {
    pub balance: U256,
    pub nonce: u64,
}

/// The chain's answer about one transaction (`internal.tx.reconcile`, reconcileTransfer): `confirmed` (with its
/// receipt status), `pending`, `conflict` (another transaction is confirmed at its nonce) or `not-found` (with
/// `pending_conflict` when another transaction waits at its nonce). Not found is never proof of failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Reconciled {
    pub state: String,
    pub receipt_status: Option<u8>,
    pub pending_conflict: bool,
}

/// The Node side of a sweep (the bridge's internal.gift.* and internal.tx.reconcile methods).
pub(crate) trait SweepNode: Sync {
    fn state(&self, account: Address) -> Result<ChainState, AppError>;
    fn prepare(&self, from: Address, to: Address) -> Result<Sweep, AppError>;
    fn broadcast(&self, from: Address, raw: &[u8]) -> Result<Value, AppError>;
    /// Where transaction `hash` (sent by `from` at `nonce`) stands.
    fn reconcile(&self, hash: B256, from: Address, nonce: u64) -> Result<Reconciled, AppError>;
    /// Who sent `hash` and at which nonce, or None when the node doesn't know it.
    fn tx_facts(&self, hash: B256) -> Result<Option<(Address, u64)>, AppError>;
}

fn wei(v: &Value, key: &str) -> Result<U256, AppError> {
    v.get(key)
        .and_then(Value::as_str)
        .and_then(|s| U256::from_str_radix(s, 10).ok())
        .ok_or_else(|| refuse("The bridge's answer is malformed."))
}

impl SweepNode for Backend {
    fn state(&self, account: Address) -> Result<ChainState, AppError> {
        let v = self.call_internal(
            "internal.gift.state",
            json!({ "address": account.to_checksum(None) }),
            NODE_TIMEOUT,
        )?;
        let nonce = v
            .get("nonce")
            .and_then(Value::as_u64)
            .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
        Ok(ChainState {
            balance: wei(&v, "balanceWei")?,
            nonce,
        })
    }

    fn prepare(&self, from: Address, to: Address) -> Result<Sweep, AppError> {
        let v = self.call_internal(
            "internal.gift.prepareSweep",
            json!({ "from": from.to_checksum(None), "to": to.to_checksum(None) }),
            NODE_TIMEOUT,
        )?;
        let unsigned = v
            .get("unsigned")
            .and_then(Value::as_str)
            .and_then(|h| hex::decode(h.strip_prefix("0x")?).ok())
            .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
        Ok(Sweep {
            unsigned,
            balance: wei(&v, "balanceWei")?,
        })
    }

    fn broadcast(&self, from: Address, raw: &[u8]) -> Result<Value, AppError> {
        self.call_internal(
            "internal.gift.broadcast",
            json!({ "from": from.to_checksum(None), "raw": format!("0x{}", hex::encode(raw)) }),
            NODE_TIMEOUT,
        )
    }

    fn reconcile(&self, hash: B256, from: Address, nonce: u64) -> Result<Reconciled, AppError> {
        let v = self.call_internal(
            "internal.tx.reconcile",
            json!({ "hash": format!("{hash:#x}"), "from": from.to_checksum(None), "nonce": nonce.to_string(), "rpc": "selected" }),
            NODE_TIMEOUT,
        )?;
        let state = v
            .get("state")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "confirmed" | "pending" | "conflict" | "not-found"))
            .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
        Ok(Reconciled {
            state: state.to_owned(),
            receipt_status: v
                .get("receiptStatus")
                .and_then(Value::as_u64)
                .and_then(|n| u8::try_from(n).ok()),
            pending_conflict: v
                .get("pendingConflict")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    fn tx_facts(&self, hash: B256) -> Result<Option<(Address, u64)>, AppError> {
        let v = self.call_internal(
            "internal.gift.txFacts",
            json!({ "hash": format!("{hash:#x}") }),
            NODE_TIMEOUT,
        )?;
        if v.is_null() {
            return Ok(None);
        }
        let from: Address = v
            .get("from")
            .and_then(Value::as_str)
            .and_then(|f| f.parse().ok())
            .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
        let nonce = v
            .get("nonce")
            .and_then(Value::as_str)
            .and_then(|n| n.parse::<u64>().ok())
            .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
        Ok(Some((from, nonce)))
    }
}

pub(crate) fn claim_view(
    node: &dyn SweepNode,
    claims: &Claims,
    id: &str,
    now_ms: u64,
) -> Result<ClaimView, AppError> {
    let address = claims.address(id, now_ms)?;
    let state = node.state(address)?;
    Ok(ClaimView {
        address: address.to_checksum(None),
        balance_wei: state.balance.to_string(),
        empty: state.balance.is_zero(),
        own_gift: false,
        resolved_status: (state.nonce > 0).then(|| "swept".to_owned()),
    })
}

pub(crate) async fn claim_view_for_wallet(
    node: &dyn SweepNode,
    storage: &Storage,
    claims: &Claims,
    id: &str,
    wallet: Option<&str>,
    now_ms: u64,
) -> Result<ClaimView, AppError> {
    let address = claims.address(id, now_ms)?;
    let checksum = address.to_checksum(None);
    if let Some(wallet) = wallet.map(str::trim).filter(|w| !w.is_empty()) {
        let wallet = crate::commands::signing::wallet_name(wallet)?;
        if let Some(gift) = storage
            .gifts_list(wallet)
            .await?
            .into_iter()
            .find(|g| g.address == checksum)
        {
            lifecycle::reconcile_sent(node, storage, wallet, &gift)
                .await
                .ok();
            let status = storage
                .gift_by_address(wallet, address.0.0)
                .await?
                .map(|(_, s)| s)
                .unwrap_or(gift.status);
            let state = node.state(address).unwrap_or(ChainState {
                balance: U256::ZERO,
                nonce: 0,
            });
            let resolved_status = match status.as_str() {
                "taken_back" | "claimed" | "funding_failed" | "broadcast_unknown" => Some(status),
                "unknown" => Some("swept".to_owned()),
                _ => None,
            };
            return Ok(ClaimView {
                address: checksum,
                balance_wei: state.balance.to_string(),
                empty: state.balance.is_zero(),
                own_gift: true,
                resolved_status,
            });
        }
        lifecycle::settle_claims(node, storage, wallet, Some(address))
            .await
            .ok();
        if storage
            .wallet_claimed_gift(wallet, address.0.0)
            .await
            .unwrap_or(false)
        {
            return Ok(ClaimView {
                address: checksum,
                balance_wei: "0".to_owned(),
                empty: true,
                own_gift: false,
                resolved_status: Some("claimed_by_you".to_owned()),
            });
        }
        let attempts = storage
            .gift_attempts(wallet, address)
            .await
            .unwrap_or_default();
        if attempts
            .iter()
            .any(|a| a.kind == AttemptKind::Claim && a.state == AttemptState::Pending)
        {
            // Waiting for the chain: shown even offline (the balance is then unknown, shown as 0).
            let state = node.state(address).unwrap_or(ChainState {
                balance: U256::ZERO,
                nonce: 0,
            });
            return Ok(ClaimView {
                address: checksum,
                balance_wei: state.balance.to_string(),
                empty: state.balance.is_zero(),
                own_gift: false,
                resolved_status: Some("claim_pending".to_owned()),
            });
        }
    }
    claim_view(node, claims, id, now_ms)
}

/// Node prepares the sweep of `key`'s account to `to`; Rust checks and signs it against `policy`
/// (held to the per-transaction limit unless `to` is one of `own`, the wallet's accounts); Node broadcasts.
pub(crate) fn sweep(
    node: &dyn SweepNode,
    key: &PrivateKeySigner,
    to: Address,
    own: &[Address],
    policy: &crate::signing::policy_check::Policy,
) -> Result<(ClaimDone, U256, B256), AppError> {
    let from = key.address();
    let prepared = node.prepare(from, to)?;
    let signed = sign_sweep(&prepared, from, key, &[to], own, policy).map_err(refuse)?;
    let value = crate::signing::decode::unsigned_eip1559(&prepared.unsigned)
        .map_err(refuse)?
        .value;
    let done = node.broadcast(from, &signed.raw)?;
    let text = |k: &str| done.get(k).and_then(Value::as_str).map(str::to_owned);
    Ok((
        ClaimDone {
            hash: text("hash").ok_or_else(|| refuse("The bridge's answer is malformed."))?,
            status: text("status").unwrap_or_default(),
        },
        value,
        signed.hash,
    ))
}

/// [`sweep`] for a gift's claim or take-back, with its attempt recorded in `wallet`'s ledger before the signed bytes
/// leave Rust (a database failure stops the broadcast). The broadcast's answer never settles the attempt: only
/// reconciliation against the chain does. An error or an unclear answer leaves it `unknown`, never `failed`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn sweep_recorded(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    kind: AttemptKind,
    key: &PrivateKeySigner,
    to: Address,
    own: &[Address],
    policy: &crate::signing::policy_check::Policy,
    protected: Option<bool>,
) -> Result<ClaimDone, AppError> {
    let from = key.address();
    let prepared = node.prepare(from, to)?;
    let signed = sign_sweep(&prepared, from, key, &[to], own, policy).map_err(refuse)?;
    let tx = crate::signing::decode::unsigned_eip1559(&prepared.unsigned).map_err(refuse)?;
    let now = crate::scheduler::now_ms();
    storage
        .gift_attempt_insert(&NewAttempt {
            wallet,
            gift_address: from,
            kind,
            tx_hash: signed.hash.0,
            from: Some(from),
            nonce: Some(tx.nonce),
            to: Some(to),
            amount_wei: Some(tx.value.to_string()),
            protected,
            state: AttemptState::Pending,
            now_ms: now,
        })
        .await?;
    let sent = node.broadcast(from, &signed.raw);
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    match &sent {
        Ok(v) if text(v, "status").as_deref() != Some("unknown") => {}
        _ => {
            storage
                .gift_attempt_update(signed.hash.0, AttemptState::Unknown, None, now)
                .await?;
        }
    }
    let done = sent?;
    Ok(ClaimDone {
        hash: text(&done, "hash").ok_or_else(|| refuse("The bridge's answer is malformed."))?,
        status: text(&done, "status").unwrap_or_default(),
    })
}

/// Claims an open gift into `to`, which must be one of `wallet`'s own plain accounts (never the
/// agent). The PIN must open the wallet. On success the claim is gone; on any error it stays.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn claim(
    node: &dyn SweepNode,
    storage: &Storage,
    claims: &Claims,
    id: &str,
    wallet: &str,
    to: Address,
    pin: Zeroizing<String>,
    now_ms: u64,
) -> Result<ClaimDone, AppError> {
    let wallet = crate::commands::signing::wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let (key, protected) = claims.meta(id, now_ms)?;
    let signer = signer(&key)?;
    if storage
        .wallet_owns_gift(&wallet, signer.address().0.0)
        .await?
    {
        return Err(refuse(
            "You created this gift from this wallet. Open Sent gifts → Take back instead.",
        ));
    }
    lifecycle::settle_claims(node, storage, &wallet, Some(signer.address())).await?;
    if storage
        .wallet_claimed_gift(&wallet, signer.address().0.0)
        .await?
    {
        return Err(refuse(
            "You already claimed this gift. Open My gifts → Claimed gifts to view it.",
        ));
    }
    let (attempts, conflict) =
        lifecycle::reconcile_attempts(node, storage, &wallet, signer.address()).await?;
    lifecycle::may_sweep(&attempts, conflict)?;
    let check_wallet = wallet.clone();
    let (own, policy): (Vec<Address>, crate::signing::policy_check::Policy) = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &check_wallet).map_err(refuse)?;
            secrets::open(&file, profile, &pin).map_err(refuse)?;
            let policy = crate::commands::signing::wallet_policy(dir, profile, &check_wallet)?;
            let record = store::record(dir, profile, &check_wallet).map_err(refuse)?;
            let own = record
                .accounts
                .iter()
                .filter_map(|a| a.address.parse().ok())
                .collect();
            Ok((own, policy))
        })
        .await?;
    if !own.contains(&to) {
        return Err(refuse(
            "A gift can only be claimed into one of your own accounts.",
        ));
    }
    let what =
        json!({ "purpose": "gift_claim", "wallet": wallet, "from": signer.address(), "to": to });
    let swept = sweep_recorded(
        node,
        storage,
        &wallet,
        AttemptKind::Claim,
        &signer,
        to,
        &own,
        &policy,
        Some(protected),
    )
    .await;
    storage
        .ledger_signing(what, &swept, |done| json!({ "txHash": done.hash }))
        .await;
    let done = swept?;
    // Recorded as claimed only once the chain confirms it (settle_claims); the link can be opened again meanwhile.
    claims.remove(id);
    Ok(done)
}

/// Refreshes the sent gifts that aren't settled from the chain (lifecycle::reconcile_sent) (`nonce > 0` means claimed on-chain, even
/// when EIP-1559 fee dust remains on the gift address). Chain read failures fail open so local
/// gift history still loads offline.
pub(crate) async fn sync_sent_gifts(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
) -> Result<Vec<GiftView>, AppError> {
    for gift in storage.gifts_list(wallet).await? {
        // A failed chain read leaves the gift as it was: the list still loads offline.
        lifecycle::reconcile_sent(node, storage, wallet, &gift)
            .await
            .ok();
    }
    Ok(storage.gifts_list(wallet).await?)
}

/// Takes gift `index` back into the wallet's main account: its key is derived again from the root
/// (PIN) and must be the ledger's address.
pub(crate) async fn take_back(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    index: u32,
    pin: Zeroizing<String>,
) -> Result<ClaimDone, AppError> {
    let wallet = crate::commands::signing::wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let gift = storage
        .gifts_list(&wallet)
        .await?
        .into_iter()
        .find(|g| g.index == index)
        .ok_or_else(|| refuse("This wallet has no such gift."))?;
    let address: Address = gift.address.parse().map_err(refuse)?;
    lifecycle::reconcile_sent(node, storage, &wallet, &gift).await?;
    let status = storage
        .gift_by_address(&wallet, address.0.0)
        .await?
        .map(|(_, s)| s)
        .unwrap_or(gift.status);
    if GiftStatus::parse(&status).is_some_and(GiftStatus::is_final) {
        return Err(refuse(format!(
            "This gift is {}: there is nothing to take back.",
            status.replace('_', " ")
        )));
    }
    let (attempts, conflict) =
        lifecycle::reconcile_attempts(node, storage, &wallet, address).await?;
    lifecycle::may_sweep(&attempts, conflict)?;
    let name = wallet.clone();
    let (key, main, policy) = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &name).map_err(refuse)?;
            let policy = crate::commands::signing::wallet_policy(dir, profile, &name)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let key = sign::gift(&secret, index).map_err(refuse)?;
            if key.address() != address {
                return Err(refuse("This gift doesn't belong to this wallet."));
            }
            Ok((key, sign::address(&secret, 0).map_err(refuse)?, policy))
        })
        .await?;
    let what =
        json!({ "purpose": "gift_take_back", "wallet": wallet, "from": address, "to": main });
    let swept = sweep_recorded(
        node,
        storage,
        &wallet,
        AttemptKind::TakeBack,
        &key,
        main,
        &[main],
        &policy,
        gift.protected,
    )
    .await;
    storage
        .ledger_signing(what, &swept, |done| json!({ "txHash": done.hash }))
        .await;
    // Taken back only once the chain confirms it (lifecycle::reconcile_sent); a claim that lands first wins.
    swept
}
