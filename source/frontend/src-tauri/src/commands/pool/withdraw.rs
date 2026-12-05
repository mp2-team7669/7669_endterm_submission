use alloy_primitives::{Address, B256, U256, keccak256};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_field::hash as poseidon_hash;
use crate::signing::pool_identity::PoolIdentity;
use crate::signing::pool_merkle::Path;
use crate::signing::pool_pending::{self, RelayPending, RelaySubmission};
use crate::signing::pool_prover;
use crate::signing::pool_quote::{CheckedWithdrawal, WithdrawalPolicy, WithdrawalQuote};
use crate::signing::pool_state::PoolState;
use crate::signing::pool_withdrawal::{
    Paths, PreparedWithdrawal, WithdrawState, label_leaf, state_leaf,
};
use crate::{
    secrets,
    signing::sign,
    storage::{Storage, StorageError},
    wallet::store,
};

use super::super::backend::Backend;
use super::{
    PoolReviews, TIMEOUT, check_commitment_created_at, check_nullifier_spent_at,
    ensure_artifacts_dir, ensure_no_pending, fetch_merkle_path, recover_note_from_tx, refuse,
    verified_asp_leaves,
};

pub(super) const STATE_DEPTH: usize = 22;
pub(super) const KEYSTORE_DEPTH: usize = 18;
pub(super) const ASP_DEPTH: usize = 18;

pub(crate) struct WithdrawReview {
    tx_hash: B256,
    commitment: B256,
    nullifier: B256,
    note_value: U256,
    created_at: u64,
    recipient: Address,
    max_fee: U256,
    checked: CheckedWithdrawal,
    state: WithdrawState,
    paths: Paths,
    digest: B256,
    expires_at_ms: i64,
}

pub(super) fn load_withdrawal_state(
    backend: &Backend,
) -> Result<(PoolState, WithdrawState, U256), AppError> {
    let wire = backend.call_internal("internal.pool.withdrawalFullState", json!({}), TIMEOUT)?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(wire, now).map_err(refuse)?;
    if state.paused() {
        return Err(refuse("The Sepolia privacy pool is paused."));
    }
    let roots = state.withdrawal_roots().map_err(refuse)?;
    let max_fee = state.max_relay_fee().map_err(refuse)?;
    let w = WithdrawState {
        state_root: roots.state_root,
        keystore_root: roots.keystore_root,
        association_root: roots.association_root,
        created_at: 0,
        block_timestamp: state.block_timestamp(),
        spent: false,
    };
    Ok((state, w, max_fee))
}

pub(super) fn build_note_state(
    backend: &Backend,
    commitment: B256,
    nullifier: B256,
    receipt_created_at: u64,
    mut state: WithdrawState,
    tag: &str,
) -> Result<WithdrawState, AppError> {
    // Query commitment and nullifier on completely separate isolated bridge calls.
    let (onchain_created_at, c_block_ts) = check_commitment_created_at(backend, commitment, tag)?;
    if onchain_created_at == 0 || onchain_created_at != receipt_created_at {
        return Err(refuse(
            "The note commitment timestamp is unconfirmed or disagrees with the verified receipt.",
        ));
    }
    let (spent_at, n_block_ts) = check_nullifier_spent_at(backend, nullifier, tag)?;
    state.created_at = onchain_created_at;
    state.spent = spent_at != 0;
    state.block_timestamp = state.block_timestamp.max(c_block_ts).max(n_block_ts);
    if state.spent || state.created_at > state.block_timestamp {
        return Err(refuse("The pool note nullifier is already spent on chain."));
    }
    Ok(state)
}

pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    tx_hash: B256,
    target_commitment: Option<B256>,
    net_wei: U256,
    pin: Zeroizing<String>,
) -> Result<Value, AppError> {
    let wallet_open = wallet.clone();
    let (identity, main) = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet_open)?;
            let file = store::key_file(dir, &wallet_open).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let main = sign::address(&secret, 0).map_err(refuse)?;
            let identity = PoolIdentity::derive(&secret).map_err(refuse)?;
            Ok((identity, main))
        })
        .await?;

    let (commitment, note, receipt_ts) =
        recover_note_from_tx(backend, tx_hash, target_commitment, &identity)?;
    if net_wei.is_zero() || net_wei >= note.principal {
        return Err(refuse(
            "Partial withdrawal amount must be positive and strictly less than the input note value.",
        ));
    }
    let (nullifying, _) = identity.proof_keys();
    let nullifier = poseidon_hash(&[nullifying, commitment.as_slice()]).map_err(refuse)?;
    let _artifacts_dir = ensure_artifacts_dir(backend)?;

    let (pool_state, base_state, max_fee) = load_withdrawal_state(backend)?;
    let w_state = build_note_state(
        backend, commitment, nullifier, receipt_ts, base_state, "latest",
    )?;
    let block_num = pool_state.block_number();
    let reg = identity.registration().map_err(refuse)?;
    let paths = Paths {
        state: fetch_merkle_path::<STATE_DEPTH>(
            backend,
            "state",
            Some(block_num),
            state_leaf(commitment, w_state.created_at).map_err(refuse)?,
            w_state.state_root,
        )?,
        keystore: fetch_merkle_path::<KEYSTORE_DEPTH>(
            backend,
            "keystore",
            Some(block_num),
            reg.leaf,
            w_state.keystore_root,
        )?,
        association: Path::<ASP_DEPTH>::from_leaves(
            verified_asp_leaves(backend, block_num, w_state.association_root)?,
            label_leaf(note.label).map_err(refuse)?,
            w_state.association_root,
        )
        .map_err(|_| refuse("This note is not approved under the verified ASP root."))?,
    };

    let quote_wire = backend.call_internal(
        "internal.pool.withdrawalQuote",
        json!({ "recipient": main, "amount": net_wei.to_string() }),
        TIMEOUT,
    )?;
    let quote = WithdrawalQuote::from_response(&quote_wire).map_err(refuse)?;
    let policy = WithdrawalPolicy {
        recipient: main,
        net: net_wei,
        max_fee,
        note_value: note.principal,
        commitment,
        nullifier,
    };
    let now = u64::try_from(now_ms()).map_err(refuse)?;
    let checked = quote.validate_pinned(&policy, now).map_err(refuse)?;
    let (gross, net) = checked.receipt();
    let fee = gross - net;
    let change = checked.change();
    let digest = checked.digest();
    let quote_exp_i64 = i64::try_from(quote.expires_at_ms).map_err(refuse)?;
    let expires_at_ms = (now_ms() + 120_000).min(quote_exp_i64);

    let summary = json!({
        "kind": "withdrawal1x1",
        "owner": identity.owner(),
        "recipientMain": main,
        "commitment": commitment,
        "inputNoteWei": note.principal.to_string(),
        "netPayoutWei": net.to_string(),
        "relayFeeWei": fee.to_string(),
        "grossSpentWei": gross.to_string(),
        "expectedChangeWei": change.to_string(),
        "blockNumber": block_num,
        "quoteExpiresAtMs": quote.expires_at_ms,
        "digest": digest,
        "expiresAtMs": expires_at_ms,
    });
    reviews.withdrawals.lock().map_err(refuse)?.insert(
        wallet,
        WithdrawReview {
            tx_hash,
            commitment,
            nullifier,
            note_value: note.principal,
            created_at: w_state.created_at,
            recipient: main,
            max_fee,
            checked,
            state: w_state,
            paths,
            digest,
            expires_at_ms,
        },
    );
    Ok(summary)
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
        let mut pending = reviews.withdrawals.lock().map_err(refuse)?;
        if pending.get(&wallet).is_none_or(|r| r.digest != digest) {
            return Err(refuse("Review this exact withdrawal before approving it."));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this withdrawal again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The withdrawal approval or relay quote expired."));
    }
    let artifacts_dir = ensure_artifacts_dir(backend)?;
    let (pool_state, base_state, current_max_fee) = load_withdrawal_state(backend)?;
    if current_max_fee < review.checked.receipt().0 - review.checked.receipt().1 {
        return Err(refuse("The verified relayer fee limit lowered."));
    }
    let latest_state = build_note_state(
        backend,
        review.commitment,
        review.nullifier,
        review.created_at,
        base_state,
        "latest",
    )?;
    if latest_state.state_root != review.state.state_root
        || latest_state.keystore_root != review.state.keystore_root
        || latest_state.association_root != review.state.association_root
    {
        return Err(refuse(
            "Verified pool roots changed since review. Prepare a fresh withdrawal.",
        ));
    }
    let (identity, main, recovered_note, quote_expires_at_ms) = {
        let checked_recipient = review.recipient;
        let expected_commitment = review.commitment;
        let expected_tx = review.tx_hash;
        let expected_value = review.note_value;
        let wallet_open = wallet.clone();
        let (identity, main) = storage
            .wallet_files(false, move |dir, profile, _| {
                if now_ms() >= review.expires_at_ms {
                    return Err(refuse("The withdrawal approval expired."));
                }
                let profile = profile.ok_or(StorageError::Locked)?;
                ensure_no_pending(dir, profile, &wallet_open)?;
                let file = store::key_file(dir, &wallet_open).map_err(refuse)?;
                let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
                let main = sign::address(&secret, 0).map_err(refuse)?;
                if main != checked_recipient {
                    return Err(refuse(
                        "The resolved main account no longer matches the review.",
                    ));
                }
                let identity = PoolIdentity::derive(&secret).map_err(refuse)?;
                Ok((identity, main))
            })
            .await?;
        let (found_c, note, _) =
            recover_note_from_tx(backend, expected_tx, Some(expected_commitment), &identity)?;
        if found_c != expected_commitment || note.principal != expected_value {
            return Err(refuse("The recovered note no longer matches the review."));
        }
        let quote_exp = review
            .checked
            .fee_commitment()
            .get("expiration")
            .and_then(Value::as_u64)
            .ok_or_else(|| refuse("Missing quote expiration."))?;
        (identity, main, note, quote_exp)
    };
    let _ = (main, pool_state);

    let now_u64 = u64::try_from(now_ms()).map_err(refuse)?;
    let prepared = PreparedWithdrawal::new(
        &identity,
        &recovered_note,
        &review.checked,
        review.state,
        &review.paths,
        now_u64,
    )
    .map_err(refuse)?;
    let proof =
        pool_prover::prove_transact_1x1(&artifacts_dir, prepared.witness()).map_err(refuse)?;

    // Fresh release check before persisting/exposing any proof bytes.
    let (_, pre_release_base, _) = load_withdrawal_state(backend)?;
    let pre_release_state = build_note_state(
        backend,
        review.commitment,
        review.nullifier,
        review.created_at,
        pre_release_base,
        "latest",
    )?;
    let now_u64 = u64::try_from(now_ms()).map_err(refuse)?;
    let payload = prepared
        .relay_payload(&review.checked, pre_release_state, &proof, now_u64)
        .map_err(refuse)?;
    let p_hash = pool_pending::payload_hash(&payload).map_err(refuse)?;
    let signals = payload["proof"]["publicSignals"]
        .as_array()
        .ok_or_else(|| refuse("Missing public signals."))?;
    let change_commitment: B256 = signals[1]
        .as_str()
        .ok_or_else(|| refuse("Malformed change commitment signal."))?
        .parse::<U256>()
        .map_err(refuse)?
        .into();

    let (gross, net) = review.checked.receipt();
    let fee = gross - net;
    let submission = RelaySubmission {
        payload_hash: p_hash,
        commitment: review.commitment,
        nullifier: review.nullifier,
        change_commitment,
        state_root: review.state.state_root,
        keystore_root: review.state.keystore_root,
        association_root: review.state.association_root,
        recipient: review.recipient,
        gross_amount: gross,
        net_amount: net,
        fee_amount: fee,
        quote_expires_at_ms,
        relayer_tx_hash: None,
        payload,
    };
    let change_wei = review.checked.change();
    let _ = review.max_fee;

    // Persist Prepared in wallet store (never released before claim_relay)
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_relay_pending(dir, profile, &wallet, |slot| {
                pool_pending::save_relay(slot, submission)
            })
            .map_err(refuse)
        })
        .await?;

    Ok(json!({
        "status": "prepared",
        "payloadHash": p_hash,
        "changeCommitment": change_commitment,
        "netPayoutWei": net.to_string(),
        "relayFeeWei": fee.to_string(),
        "changeWei": change_wei.to_string(),
    }))
}

pub(crate) async fn submit(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    payload_hash: B256,
) -> Result<Value, AppError> {
    let w_claim = wallet.clone();
    // Atomic claim Prepared -> Released on encrypted wallet record BEFORE any network egress!
    let submission = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_relay_pending(dir, profile, &w_claim, |slot| {
                pool_pending::claim_relay(slot, payload_hash)
            })
            .map_err(refuse)
        })
        .await?;

    match backend.call_internal(
        "internal.pool.submitRelay",
        json!({ "payload": submission.payload }),
        TIMEOUT,
    ) {
        Ok(wire) => {
            let tx_hash: B256 = wire
                .get("txHash")
                .and_then(Value::as_str)
                .ok_or_else(|| refuse("Missing relayer transaction hash."))?
                .parse()
                .map_err(|_| refuse("Malformed relayer transaction hash."))?;
            storage
                .wallet_files(false, move |dir, profile, _| {
                    let profile = profile.ok_or(StorageError::Locked)?;
                    store::update_pool_relay_pending(dir, profile, &wallet, |slot| {
                        pool_pending::record_relay_tx_hash(slot, payload_hash, tx_hash)
                    })
                    .map_err(refuse)
                })
                .await?;
            Ok(json!({
                "status": "submitted",
                "payloadHash": payload_hash,
                "txHash": tx_hash,
                "changeCommitment": submission.change_commitment,
            }))
        }
        Err(error) => Ok(json!({
            "status": "uncertain",
            "payloadHash": payload_hash,
            "changeCommitment": submission.change_commitment,
            "detail": error.to_string(),
        })),
    }
}

pub(crate) async fn discard_relay(
    storage: &Storage,
    wallet: String,
    payload_hash: B256,
) -> Result<Value, AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_relay_pending(dir, profile, &wallet, |slot| {
                pool_pending::discard_relay(slot, payload_hash)
            })
            .map_err(refuse)?;
            Ok(json!({ "payloadHash": payload_hash, "status": "discarded" }))
        })
        .await
}

pub(crate) async fn reconcile_relay(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    relay: RelayPending,
) -> Result<Value, AppError> {
    let s = relay.submission();
    let hash = s.payload_hash;
    let now_u64 = u64::try_from(now_ms()).map_err(refuse)?;
    let quote_expired = now_u64 >= s.quote_expires_at_ms;
    if !relay.is_released() {
        return Ok(json!({
            "kind": "relay",
            "payloadHash": hash,
            "status": "prepared",
            "quoteExpired": quote_expired,
        }));
    }

    // Check optional receipt first, then authoritative finalized nullifier state.
    #[derive(Deserialize)]
    struct Receipt {
        hash: B256,
        success: bool,
    }
    let receipt_status = if let Some(tx_hash) = s.relayer_tx_hash {
        match backend.call_internal("internal.pool.receipt", json!({ "hash": tx_hash }), TIMEOUT) {
            Ok(wire) if !wire.is_null() => {
                let r: Receipt = serde_json::from_value(wire)
                    .map_err(|_| refuse("Invalid verified pool receipt."))?;
                if r.hash != tx_hash {
                    return Err(refuse("Receipt hash mismatch."));
                }
                Some(r.success)
            }
            _ => None,
        }
    } else {
        None
    };

    let (spent_at, _) = check_nullifier_spent_at(backend, s.nullifier, "finalized")?;
    if spent_at > 0 {
        let change_c = s.change_commitment;
        let tx_h = s.relayer_tx_hash;
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                store::update_pool_relay_pending(dir, profile, &wallet, |slot| {
                    pool_pending::reconcile_relay_clear(slot, hash, true)
                })
                .map_err(refuse)
            })
            .await?;
        return Ok(json!({
            "kind": "relay",
            "status": "settled",
            "payloadHash": hash,
            "txHash": tx_h,
            "spentAt": spent_at,
            "changeCommitment": change_c,
            "receiptSuccess": receipt_status,
        }));
    }

    // Nullifier unspent at finality. HTTP quote expiry or missing receipt does NOT clear!
    // Clear only if verified on-chain roots prove this released proof can no longer settle.
    let roots = backend.call_internal(
        "internal.pool.rootsKnown",
        json!({ "stateRoot": s.state_root, "keystoreRoot": s.keystore_root }),
        TIMEOUT,
    )?;
    let state_known = roots
        .get("stateRootKnown")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let ks_known = roots
        .get("keystoreRootKnown")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !state_known || !ks_known {
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                store::update_pool_relay_pending(dir, profile, &wallet, |slot| {
                    pool_pending::reconcile_relay_clear(slot, hash, true)
                })
                .map_err(refuse)
            })
            .await?;
        return Ok(json!({
            "kind": "relay",
            "status": "unsettleable",
            "reason": "proofRootUnknown",
            "payloadHash": hash,
        }));
    }

    Ok(json!({
        "kind": "relay",
        "status": "awaitingFinality",
        "payloadHash": hash,
        "txHash": s.relayer_tx_hash,
        "receiptSuccess": receipt_status,
        "quoteExpired": quote_expired,
    }))
}

#[allow(dead_code)]
fn _touch_keccak() {
    let _ = keccak256([]);
}
