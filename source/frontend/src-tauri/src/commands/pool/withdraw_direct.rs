//! A withdrawal the wallet's main account submits itself, with no relayer: PoolVault.transact pays
//! the processor named in the proof, and the processor must be msg.sender, so the main account is
//! both. There is no fee; the rest of the note stays in the pool as change. The user reviews the
//! recipient, amount, note and maximum network fee; the roots and Merkle paths are read again after
//! the PIN, because the ASP posts a new root every few minutes and a proof must use the latest one.
// @pipeline sign
use alloy_primitives::{Address, B256, U256};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_field::hash as poseidon_hash;
use crate::signing::pool_identity::PoolIdentity;
use crate::signing::pool_merkle::Path;
use crate::signing::pool_note::RecoveredNote;
use crate::signing::pool_pending::{self, PoolTransaction};
use crate::signing::pool_prover;
use crate::signing::pool_quote::{CheckedWithdrawal, WithdrawalPolicy};
use crate::signing::pool_ragequit::VAULT;
use crate::signing::pool_tx::ReviewLimits;
use crate::signing::pool_withdrawal::{
    DIRECT_WITHDRAW_GAS_CEILING, Paths, PreparedWithdrawal, WithdrawState, direct_withdraw_limits,
    direct_withdraw_tx, label_leaf, state_leaf,
};
use crate::{
    secrets, signing,
    signing::sign,
    storage::{Storage, StorageError},
    wallet::store,
};

use super::super::backend::Backend;
use super::withdraw::{
    ASP_DEPTH, KEYSTORE_DEPTH, STATE_DEPTH, build_note_state, load_withdrawal_state,
};
use super::{
    AccountDraft, PoolReviews, PoolTxKind, TIMEOUT, ensure_artifacts_dir, ensure_no_pending,
    fetch_merkle_path, recover_note_from_tx, refuse, send_tx, verified_asp_leaves,
};

pub(crate) struct DirectReview {
    tx_hash: B256,
    commitment: B256,
    nullifier: B256,
    note_value: U256,
    created_at: u64,
    recipient: Address,
    checked: CheckedWithdrawal,
    limits: ReviewLimits,
    max_fee_per_gas: u128,
    max_priority_fee_per_gas: u128,
    digest: B256,
    expires_at_ms: i64,
}

/// The main account's nonce, balance and fee suggestion at the latest verified block.
fn account_terms(backend: &Backend, main: Address) -> Result<(u64, U256, u128, u128), AppError> {
    let wire = backend.call_internal(
        "internal.pool.depositDraft",
        json!({ "sender": main }),
        TIMEOUT,
    )?;
    let draft: AccountDraft =
        serde_json::from_value(wire).map_err(|_| refuse("Invalid verified account draft."))?;
    let balance = U256::from_str_radix(&draft.balance, 10).map_err(refuse)?;
    let (max_fee, tip) = draft
        .fees
        .ok_or_else(|| refuse("Missing gas fee suggestion."))?
        .parse()?;
    Ok((draft.nonce, balance, max_fee, tip))
}

/// The main account's address, from the record (public; no PIN).
async fn main_account(storage: &Storage, wallet: String) -> Result<Address, AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let record = ensure_no_pending(dir, profile, &wallet)?;
            record
                .accounts
                .first()
                .and_then(|account| account.address.parse::<Address>().ok())
                .ok_or_else(|| refuse("The wallet's main account is missing."))
        })
        .await
}

/// Opens the wallet: its pool identity and main account, plus the signer when `sign` is set.
async fn open(
    storage: &Storage,
    wallet: String,
    pin: Zeroizing<String>,
    sign: bool,
) -> Result<
    (
        PoolIdentity,
        Address,
        Option<alloy_signer_local::PrivateKeySigner>,
    ),
    AppError,
> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let main = sign::address(&secret, 0).map_err(refuse)?;
            let identity = PoolIdentity::derive(&secret).map_err(refuse)?;
            let key = if sign {
                Some(sign::signer(&secret, 0).map_err(refuse)?)
            } else {
                None
            };
            Ok((identity, main, key))
        })
        .await
}

/// The note's verified state and its three Merkle paths at the latest verified block.
fn note_paths(
    backend: &Backend,
    identity: &PoolIdentity,
    note: &RecoveredNote,
    commitment: B256,
    nullifier: B256,
    created_at: u64,
) -> Result<(WithdrawState, Paths), AppError> {
    let (pool_state, base, _) = load_withdrawal_state(backend)?;
    let state = build_note_state(backend, commitment, nullifier, created_at, base, "latest")?;
    let block = pool_state.block_number();
    let paths = Paths {
        state: fetch_merkle_path::<STATE_DEPTH>(
            backend,
            "state",
            Some(block),
            state_leaf(commitment, state.created_at).map_err(refuse)?,
            state.state_root,
        )?,
        keystore: fetch_merkle_path::<KEYSTORE_DEPTH>(
            backend,
            "keystore",
            Some(block),
            identity.registration().map_err(refuse)?.leaf,
            state.keystore_root,
        )?,
        association: Path::<ASP_DEPTH>::from_leaves(
            verified_asp_leaves(backend, block, state.association_root)?,
            label_leaf(note.label).map_err(refuse)?,
            state.association_root,
        )
        .map_err(|_| refuse("This note is not approved under the latest verified ASP root."))?,
    };
    Ok((state, paths))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    tx_hash: B256,
    target_commitment: Option<B256>,
    net_wei: U256,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    let main = main_account(storage, wallet.clone()).await?;
    let identity = super::session::identity(storage, wallet.clone(), pin).await?;
    let (commitment, note, receipt_ts) =
        recover_note_from_tx(backend, tx_hash, target_commitment, &identity)?;
    let (nullifying, _) = identity.proof_keys();
    let nullifier = poseidon_hash(&[nullifying, commitment.as_slice()]).map_err(refuse)?;
    // Checks the note is unspent and approved now, so the user isn't asked to approve a dead end.
    let (state, _) = note_paths(backend, &identity, &note, commitment, nullifier, receipt_ts)?;
    let now = u64::try_from(now_ms()).map_err(refuse)?;
    let checked = CheckedWithdrawal::direct(
        &WithdrawalPolicy {
            recipient: main,
            net: net_wei,
            max_fee: U256::ZERO,
            note_value: note.principal,
            commitment,
            nullifier,
        },
        now,
    )
    .map_err(refuse)?;
    let (nonce, balance, max_fee, tip) = account_terms(backend, main)?;
    let limits = direct_withdraw_limits(nonce, max_fee);
    super::allow_fee(storage, wallet.clone(), limits.max_gas, max_fee).await?;
    if balance < limits.max_total_fee {
        return Err(refuse(format!(
            "The main account needs {} wei for the withdrawal's maximum network fee and holds {balance}.",
            limits.max_total_fee
        )));
    }
    let digest = checked.digest();
    let expires_at_ms = now_ms() + 120_000;
    let summary = json!({
        "kind": "directWithdrawal",
        "recipientMain": main,
        "sender": main,
        "target": VAULT,
        "commitment": commitment,
        "inputNoteWei": note.principal.to_string(),
        "netPayoutWei": net_wei.to_string(),
        "relayFeeWei": "0",
        "expectedChangeWei": checked.change().to_string(),
        "nonce": nonce,
        "maxGas": DIRECT_WITHDRAW_GAS_CEILING,
        "maxNetworkFeeWei": limits.max_total_fee.to_string(),
        "digest": digest,
        "expiresAtMs": expires_at_ms,
    });
    reviews.direct_withdrawals.lock().map_err(refuse)?.insert(
        wallet,
        DirectReview {
            tx_hash,
            commitment,
            nullifier,
            note_value: note.principal,
            created_at: state.created_at,
            recipient: main,
            checked,
            limits,
            max_fee_per_gas: max_fee,
            max_priority_fee_per_gas: tip,
            digest,
            expires_at_ms,
        },
    );
    Ok(summary)
}

#[derive(Deserialize)]
struct GasEstimate {
    gas: String,
}

pub(crate) async fn approve(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    digest: B256,
    pin: Zeroizing<String>,
) -> Result<Value, AppError> {
    let review = {
        let mut pending = reviews.direct_withdrawals.lock().map_err(refuse)?;
        if pending.get(&wallet).is_none_or(|r| r.digest != digest) {
            return Err(refuse("Review this exact withdrawal before approving it."));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this withdrawal again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The withdrawal approval expired."));
    }
    let (identity, main, key) = open(storage, wallet.clone(), pin, true).await?;
    let key = key.ok_or_else(|| refuse("The main account key is unavailable."))?;
    if main != review.recipient {
        return Err(refuse("The main account no longer matches the review."));
    }
    let (commitment, note, _) =
        recover_note_from_tx(backend, review.tx_hash, Some(review.commitment), &identity)?;
    if commitment != review.commitment || note.principal != review.note_value {
        return Err(refuse("The recovered note no longer matches the review."));
    }

    let (state, paths) = note_paths(
        backend,
        &identity,
        &note,
        review.commitment,
        review.nullifier,
        review.created_at,
    )?;
    let artifacts_dir = ensure_artifacts_dir(backend)?;
    let now = u64::try_from(now_ms()).map_err(refuse)?;
    let prepared = PreparedWithdrawal::new(&identity, &note, &review.checked, state, &paths, now)
        .map_err(refuse)?;
    let proof =
        pool_prover::prove_transact_1x1(&artifacts_dir, prepared.witness()).map_err(refuse)?;

    // The roots must still be the latest ones when the proof leaves the wallet.
    let (_, base, _) = load_withdrawal_state(backend)?;
    let latest = build_note_state(
        backend,
        review.commitment,
        review.nullifier,
        review.created_at,
        base,
        "latest",
    )?;
    let now = u64::try_from(now_ms()).map_err(refuse)?;
    let calldata = prepared
        .transact_calldata(&review.checked, latest, &proof, now)
        .map_err(|_| {
            refuse("The pool roots changed while proving. Approve the withdrawal again.")
        })?;

    let (nonce, balance, _, _) = account_terms(backend, main)?;
    if nonce != review.limits.nonce {
        return Err(refuse(
            "The main account's nonce changed. Request a fresh review.",
        ));
    }
    let estimate: GasEstimate = serde_json::from_value(backend.call_internal(
        "internal.pool.estimateWithdraw",
        json!({ "from": main, "data": calldata }),
        TIMEOUT,
    )?)
    .map_err(|_| refuse("Invalid withdrawal gas estimate."))?;
    let gas = estimate
        .gas
        .parse::<u64>()
        .map_err(|_| refuse("Invalid withdrawal gas estimate."))?;
    let tx = direct_withdraw_tx(
        calldata,
        &review.limits,
        gas,
        review.max_fee_per_gas,
        review.max_priority_fee_per_gas,
    )
    .map_err(refuse)?;
    if balance < U256::from(tx.gas_limit) * U256::from(tx.max_fee_per_gas) {
        return Err(refuse(
            "The main account can't cover the withdrawal's network fee.",
        ));
    }
    super::allow_fee(storage, wallet.clone(), tx.gas_limit, tx.max_fee_per_gas).await?;
    let gas_limit = tx.gas_limit;
    let signed = signing::sign_checked_eip1559(tx, main, key).map_err(refuse)?;
    let hash = signed.hash;
    let raw = signed.raw;
    let has_change = !review.checked.change().is_zero();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet)?;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::save(
                    slot,
                    PoolTransaction {
                        hash,
                        from: main,
                        to: VAULT,
                        nonce,
                        raw: raw.into(),
                    },
                )
            })
            .map_err(refuse)?;
            if has_change {
                store::update_pool_notes(
                    dir,
                    profile,
                    &wallet,
                    &[store::PoolNoteRef {
                        tx: hash,
                        commitment: None,
                    }],
                    None,
                )
                .map_err(refuse)?;
            }
            Ok(())
        })
        .await?;
    Ok(json!({
        "hash": hash,
        "status": "signed",
        "gasLimit": gas_limit,
        "netPayoutWei": review.checked.receipt().1.to_string(),
        "changeWei": review.checked.change().to_string(),
    }))
}

pub(crate) async fn submit(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    hash: B256,
    retry: bool,
) -> Result<Value, AppError> {
    send_tx(backend, storage, wallet, hash, retry, PoolTxKind::Withdraw).await
}
