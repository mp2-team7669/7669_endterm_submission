// @pipeline gift-links
//! Gift reliability (goal 261202-gift-reliability, G-01 to G-06): which gift index may be used next, restore recovery,
//! and statuses that follow the chain.
//!
//! - **Next index** ([`check_next`], [`vet_next`]): never below the wallet record's next index, the ledger's highest
//!   row + 1 or the recovery high-water mark; never an address any wallet's ledger holds or one with a balance or a
//!   nonce on chain. An RPC error refuses: an address the chain couldn't be asked about is never taken as unused.
//! - **Recovery** ([`recover`]): scans gift indices until [`SCAN_GAP`] in a row are unused, rebuilds the gifts it finds
//!   (funded, or unknown when already swept), and starts new gifts [`SKIP`] past the highest used one. Nothing is
//!   written unless the whole scan succeeded.
//! - **Reconciliation** ([`reconcile_attempts`], [`reconcile_sent`], [`settle_claims`]): attempts move only by asking
//!   the chain about their own hash (`internal.tx.reconcile`); a transaction the chain doesn't know stays `unknown`,
//!   never `failed`; statuses only move forward, and only a confirmed attempt decides claimed or taken back.
use std::collections::HashSet;
use std::sync::Arc;

use alloy_primitives::{Address, B256};
use zeroize::Zeroizing;

use super::claim::{ChainState, Reconciled, SweepNode};
use super::refuse;
use crate::error::AppError;
use crate::secrets::{self, Secret};
use crate::storage::Storage;
use crate::storage::gifts::{
    Attempt, AttemptKind, AttemptState, GiftStatus, GiftView, NewClaimedGift,
};
use crate::wallet::store::{self, NextGift};

/// New gifts start this far past the highest used index: a link shared while its funding was unclear, then dropped,
/// left nothing on chain; skipping covers up to this many of them.
pub(crate) const SKIP: u32 = 20;
/// Restore recovery stops after this many unused gift indices in a row. It must be larger than [`SKIP`]: a wallet's
/// gifts sit up to `SKIP` indices past the last used one (a first gift sits at `SKIP`), and a scan that stops after
/// `SKIP` unused indices would stop just short of them (found on anvil, goal 261202-gift-reliability).
pub(crate) const SCAN_GAP: u32 = 2 * SKIP;
const _: () = assert!(SCAN_GAP > SKIP);
/// How far a scan or a candidate search goes at most.
const LIMIT: u32 = 10_000;

/// Starts the message the app and the terminal read to ask for the PIN and run [`recover`].
pub(crate) const RECHECK: &str = "gift.recheck: Before this gift, PAWS checks the chain for gift accounts this wallet already used (enter your PIN). Nothing is sent.";

fn now() -> i64 {
    crate::scheduler::now_ms()
}

impl ChainState {
    fn used(&self) -> bool {
        !self.balance.is_zero() || self.nonce > 0
    }
}

/// The wallet's first account: recovery is kept per seed, so another seed under the same name is scanned again.
async fn main_account(storage: &Storage, wallet: &str) -> Result<Address, AppError> {
    let wallet = wallet.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let record = store::record(dir, profile, &wallet).map_err(refuse)?;
            record
                .accounts
                .first()
                .and_then(|a| a.address.parse().ok())
                .ok_or_else(|| refuse("This wallet has no account."))
        })
        .await
}

async fn record_next(storage: &Storage, wallet: &str) -> Result<NextGift, AppError> {
    let wallet = wallet.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            store::record(dir, profile, &wallet)
                .map_err(refuse)?
                .next_gift
                .ok_or_else(|| refuse(RECHECK))
        })
        .await
}

/// Opens the wallet's secret once with `pin` (a wrong PIN counts like any other).
pub(crate) async fn open_secret(
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
) -> Result<Secret, AppError> {
    let wallet = wallet.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            secrets::open(&file, profile, &pin).map_err(refuse)
        })
        .await
}

/// The lowest index the next gift may use: the ledger's next and the recovery high-water mark (None while recovery is
/// pending).
async fn floor(storage: &Storage, wallet: &str) -> Result<Option<u32>, AppError> {
    let main = main_account(storage, wallet).await?;
    let Some(high) = storage.gift_recovery_high_water(wallet, main).await? else {
        return Ok(None);
    };
    Ok(Some(high.max(storage.gift_ledger_next(wallet).await?)))
}

/// The wallet's next gift account, checked without the PIN: refused with [`RECHECK`] while recovery is pending, when
/// the record is behind the ledger or the high-water mark, or when the address is already known or used on chain.
/// An RPC error refuses too.
pub(crate) async fn check_next(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
) -> Result<NextGift, AppError> {
    let Some(floor) = floor(storage, wallet).await? else {
        return Err(refuse(RECHECK));
    };
    let next = record_next(storage, wallet).await?;
    let address: Address = next.address.parse().map_err(refuse)?;
    if next.index < floor || storage.gift_address_known(address).await? {
        return Err(refuse(RECHECK));
    }
    let state = node.state(address).map_err(|_| {
        refuse("The gift account couldn't be checked on chain: try again when online.")
    })?;
    if state.used() {
        return Err(refuse(RECHECK));
    }
    Ok(next)
}

/// Moves the record's next gift account forward (with the PIN) until [`check_next`] accepts it. Recovery must be done.
pub(crate) async fn vet_next(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    pin: &Zeroizing<String>,
) -> Result<NextGift, AppError> {
    let secret = Arc::new(open_secret(storage, wallet, pin.clone()).await?);
    vet_next_with_secret(node, storage, wallet, &secret).await
}

/// Same as [`vet_next`], reusing an already-opened [`Secret`] without running Argon2id again.
pub(crate) async fn vet_next_with_secret(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    secret: &Arc<Secret>,
) -> Result<NextGift, AppError> {
    let Some(floor) = floor(storage, wallet).await? else {
        return Err(refuse(RECHECK));
    };
    let mut from = record_next(storage, wallet)
        .await
        .map(|n| n.index)
        .unwrap_or(0)
        .max(floor);
    // Check the expected next index first (1 derivation instead of 40) before falling back to SCAN_GAP chunks.
    let mut batch = 1u32;
    while from < LIMIT {
        let start = from;
        let count = batch.min(LIMIT - start);
        let chunk = store::gift_addresses(secret, start, count).map_err(refuse)?;
        for g in chunk {
            let address: Address = g.address.parse().map_err(refuse)?;
            let used = storage.gift_address_known(address).await?
                || node
                    .state(address)
                    .map_err(|_| {
                        refuse(
                            "The gift account couldn't be checked on chain: try again when online.",
                        )
                    })?
                    .used();
            if !used {
                let index = g.index;
                let wallet = wallet.to_owned();
                let secret = Arc::clone(secret);
                return storage
                    .wallet_files(false, move |dir, profile, _| {
                        let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
                        store::set_next_gift(dir, profile, &wallet, &secret, index).map_err(refuse)
                    })
                    .await;
            }
        }
        from = start.saturating_add(count);
        batch = SCAN_GAP;
    }
    Err(refuse("No unused gift account was found."))
}

/// What a recovery found.
#[derive(Debug, Clone, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GiftRecovered {
    /// New gifts start at this index or later.
    pub high_water: u32,
    /// Gifts rebuilt from the chain (none when the ledger already had them).
    pub rebuilt: u32,
    /// The next gift account after recovery.
    pub next_address: String,
}

/// Restore recovery (needs the PIN: gift paths are hardened). Scans gift indices from 0 until [`SCAN_GAP`] in a row
/// are unused (on chain and in the ledger), and at least past the ledger's rows; any RPC error stops it with nothing
/// written. Then rebuilds the gifts the ledger lacks, records the high-water mark (highest used + 1 + [`SKIP`]) and
/// moves the record's next gift there, checked. Running it again changes nothing it already knows.
pub(crate) async fn recover(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
) -> Result<GiftRecovered, AppError> {
    let secret = Arc::new(open_secret(storage, wallet, pin).await?);
    let main = main_account(storage, wallet).await?;
    let ledger: HashSet<u32> = storage
        .gifts_list(wallet)
        .await?
        .iter()
        .map(|g| g.index)
        .collect();
    let ledger_next = storage.gift_ledger_next(wallet).await?;
    let mut found: Vec<(u32, Address, ChainState)> = Vec::new();
    let mut highest: Option<u32> = None;
    let (mut index, mut gap) = (0u32, 0u32);
    while gap < SCAN_GAP || index < ledger_next {
        if index >= LIMIT {
            return Err(refuse(
                "The gift scan went too far without finishing: nothing was changed.",
            ));
        }
        let chunk = store::gift_addresses(&secret, index, SCAN_GAP).map_err(refuse)?;
        for g in chunk {
            if gap >= SCAN_GAP && index >= ledger_next {
                break;
            }
            let address: Address = g.address.parse().map_err(refuse)?;
            let state = node.state(address).map_err(|_| {
                refuse("The gift accounts couldn't all be checked on chain: nothing was changed. Try again when online.")
            })?;
            let local = ledger.contains(&g.index);
            if local || state.used() {
                highest = Some(g.index);
                gap = 0;
            } else {
                gap += 1;
            }
            if !local && state.used() {
                found.push((g.index, address, state));
            }
            index = g.index + 1;
        }
    }
    // The whole scan succeeded: now write.
    let mut rebuilt = 0;
    for (index, address, state) in found {
        let (status, amount) = if state.nonce > 0 {
            (GiftStatus::Unknown, None)
        } else {
            (GiftStatus::Funded, Some(state.balance.to_string()))
        };
        if storage
            .gift_recovered_insert(wallet, index, address, status, amount.as_deref(), now())
            .await?
        {
            rebuilt += 1;
        }
    }
    let high_water = highest
        .map_or(0, |h| h.saturating_add(1))
        .saturating_add(SKIP)
        .max(ledger_next);
    storage
        .gift_recovery_done(wallet, main, high_water, now())
        .await?;
    let next = vet_next_with_secret(node, storage, wallet, &secret).await?;
    Ok(GiftRecovered {
        high_water,
        rebuilt,
        next_address: next.address,
    })
}

/// Recovery when it is pending, else moving the next gift account past anything used: what the app and the terminal
/// run when [`check_next`] answers [`RECHECK`].
pub(crate) async fn recheck(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
) -> Result<GiftRecovered, AppError> {
    let main = main_account(storage, wallet).await?;
    match storage.gift_recovery_high_water(wallet, main).await? {
        None => recover(node, storage, wallet, pin).await,
        Some(high_water) => {
            let next = vet_next(node, storage, wallet, &pin).await?;
            Ok(GiftRecovered {
                high_water,
                rebuilt: 0,
                next_address: next.address,
            })
        }
    }
}

// ---- reconciliation --------------------------------------------------------------------------------

/// An attempt's state from the chain's answer about its own hash. `not-found` is never failure.
pub(crate) fn attempt_state(r: &Reconciled) -> AttemptState {
    match r.state.as_str() {
        "confirmed" if r.receipt_status == Some(0) => AttemptState::Failed,
        "confirmed" => AttemptState::Confirmed,
        // Another transaction from that account is confirmed at this nonce: this one can never land.
        "conflict" => AttemptState::Failed,
        "pending" => AttemptState::Pending,
        _ => AttemptState::Unknown,
    }
}

/// The attempts on one gift account after asking the chain about each unsettled one, and whether one of them has
/// another transaction waiting at its nonce. A failed lookup leaves the attempt as it was.
pub(crate) async fn reconcile_attempts(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    gift_address: Address,
) -> Result<(Vec<Attempt>, bool), AppError> {
    let mut conflict = false;
    for a in storage.gift_attempts(wallet, gift_address).await? {
        if a.state.is_final() {
            continue;
        }
        let hash = B256::from(a.tx_hash);
        let facts = match (a.from, a.nonce) {
            (Some(from), Some(nonce)) => Some((from, nonce)),
            _ => node.tx_facts(hash).ok().flatten(),
        };
        let Some((from, nonce)) = facts else {
            continue;
        };
        let Ok(r) = node.reconcile(hash, from, nonce) else {
            continue;
        };
        conflict |= r.pending_conflict;
        let state = attempt_state(&r);
        if state != a.state || a.from.is_none() {
            storage
                .gift_attempt_update(a.tx_hash, state, Some((from, nonce)), now())
                .await?;
        }
    }
    Ok((storage.gift_attempts(wallet, gift_address).await?, conflict))
}

fn sweeps(attempts: &[Attempt]) -> impl Iterator<Item = &Attempt> {
    attempts.iter().filter(|a| a.kind != AttemptKind::Fund)
}

/// The sender's status for a gift, from its attempts and the chain (None: nothing to change yet). Only a confirmed
/// take-back is a take-back; a sweep by anyone else is a claim, except on a recovered gift whose sweep nobody here
/// recorded (then unknown: plain JSON-RPC can't say who swept it).
pub(crate) fn sent_status(
    attempts: &[Attempt],
    chain: &ChainState,
    recovered: bool,
) -> Option<GiftStatus> {
    let take_backs: Vec<&Attempt> = sweeps(attempts)
        .filter(|a| a.kind == AttemptKind::TakeBack)
        .collect();
    if take_backs
        .iter()
        .any(|a| a.state == AttemptState::Confirmed)
    {
        return Some(GiftStatus::TakenBack);
    }
    if take_backs
        .iter()
        .any(|a| matches!(a.state, AttemptState::Pending | AttemptState::Unknown))
    {
        return None; // ours may still land: wait for it
    }
    if chain.nonce > 0 {
        return Some(if recovered && take_backs.is_empty() {
            GiftStatus::Unknown
        } else {
            GiftStatus::Claimed
        });
    }
    if !chain.balance.is_zero() {
        return Some(GiftStatus::Funded);
    }
    let fund = attempts
        .iter()
        .rev()
        .find(|a| a.kind == AttemptKind::Fund)?;
    match fund.state {
        AttemptState::Confirmed => Some(GiftStatus::Funded),
        AttemptState::Failed => Some(GiftStatus::FundingFailed),
        AttemptState::Unknown => Some(GiftStatus::BroadcastUnknown),
        AttemptState::Pending => None,
    }
}

/// Reconciles one sent gift and moves its status forward. A failed chain read leaves it as it was.
pub(crate) async fn reconcile_sent(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    gift: &GiftView,
) -> Result<(), AppError> {
    let Some(status) = GiftStatus::parse(&gift.status) else {
        return Ok(());
    };
    if status.is_final() || status == GiftStatus::Reserved && gift.fund_tx_hash.is_none() {
        return Ok(());
    }
    let address: Address = gift.address.parse().map_err(refuse)?;
    let (attempts, _) = reconcile_attempts(node, storage, wallet, address).await?;
    let Ok(chain) = node.state(address) else {
        return Ok(());
    };
    if let Some(next) = sent_status(&attempts, &chain, gift.recovered)
        && next.may_follow(status)
    {
        storage.gift_set_status(wallet, gift.index, next).await?;
    }
    Ok(())
}

/// The recipient's side: reconciles `wallet`'s open claims and records each confirmed one in `claimed_gifts`.
pub(crate) async fn settle_claims(
    node: &dyn SweepNode,
    storage: &Storage,
    wallet: &str,
    only: Option<Address>,
) -> Result<(), AppError> {
    let mut accounts = storage
        .gift_open_attempt_accounts(wallet, AttemptKind::Claim)
        .await?;
    if let Some(a) = only {
        accounts.retain(|x| *x == a);
        if accounts.is_empty() {
            accounts.push(a);
        }
    }
    for gift_address in accounts {
        let (attempts, _) = reconcile_attempts(node, storage, wallet, gift_address).await?;
        for a in attempts
            .iter()
            .filter(|a| a.kind == AttemptKind::Claim && a.state == AttemptState::Confirmed)
        {
            let (Some(to), Some(amount)) = (a.to, a.amount_wei.clone()) else {
                continue;
            };
            storage
                .claimed_gift_insert(&NewClaimedGift {
                    wallet: wallet.to_owned(),
                    gift_address: gift_address.0.0,
                    to_address: to.0.0,
                    amount_wei: amount,
                    protected: a.protected.unwrap_or(false),
                    claim_tx_hash: a.tx_hash,
                    claimed_at: now(),
                })
                .await?;
        }
    }
    Ok(())
}

/// The retry rule (G-04 to G-06): a new sweep of a gift account only when no earlier sweep of it is confirmed, pending,
/// or unknown with another transaction waiting at its nonce. A sweep that is unknown with nothing waiting (the chain
/// doesn't know it) may be sent again: every sweep spends the account's confirmed nonce, so at most one can confirm.
pub(crate) fn may_sweep(attempts: &[Attempt], pending_conflict: bool) -> Result<(), AppError> {
    for a in sweeps(attempts) {
        let what = if a.kind == AttemptKind::Claim {
            "claim"
        } else {
            "take-back"
        };
        match a.state {
            AttemptState::Confirmed => {
                return Err(refuse(format!(
                    "This gift's earlier {what} went through: there is nothing left to sweep."
                )));
            }
            AttemptState::Pending => {
                return Err(refuse(format!(
                    "An earlier {what} of this gift is still pending: wait for it before trying again."
                )));
            }
            AttemptState::Unknown if pending_conflict => {
                return Err(refuse(format!(
                    "An earlier {what} of this gift may still land: wait for it before trying again."
                )));
            }
            AttemptState::Unknown | AttemptState::Failed => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
