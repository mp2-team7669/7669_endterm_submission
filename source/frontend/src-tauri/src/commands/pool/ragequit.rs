use std::path::PathBuf;

use alloy_consensus::SignableTransaction;
use alloy_primitives::{Address, B256, U256};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_field::hash as poseidon_hash;
use crate::signing::pool_identity::{PoolIdentity, owner_signer};
use crate::signing::pool_pending::{self, PoolTransaction};
use crate::signing::pool_prover;
use crate::signing::pool_ragequit::{PreparedRagequit, Ragequit, VAULT};
use crate::signing::pool_state::PoolState;
use crate::signing::pool_tx::ReviewLimits;
use crate::{
    secrets, signing,
    storage::{Storage, StorageError},
    wallet::store,
};

use super::super::backend::Backend;
use super::{
    AccountDraft, PoolReviews, PoolTxKind, TIMEOUT, check_commitment_created_at,
    check_nullifier_spent_at, ensure_artifacts_dir, ensure_no_pending, fetch_merkle_path,
    recover_note_from_tx, refuse, send_tx,
};

const KEYSTORE_DEPTH: usize = 18;

pub(crate) struct RagequitReview {
    owner: Address,
    commitment: B256,
    principal: U256,
    ragequit: Ragequit,
    tx: alloy_consensus::TxEip1559,
    limits: ReviewLimits,
    digest: B256,
    expires_at_ms: i64,
}

fn ragequit_terms(
    backend: &Backend,
    owner: Address,
) -> Result<(PoolState, B256, u64, U256, u128, u128), AppError> {
    let wire = backend.call_internal(
        "internal.pool.ragequitDraft",
        json!({ "sender": owner }),
        TIMEOUT,
    )?;
    let draft: AccountDraft = serde_json::from_value(wire)
        .map_err(|_| refuse("Invalid verified pool ragequit draft."))?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(draft.snapshot, now).map_err(refuse)?;
    if state.paused() {
        return Err(refuse("The Sepolia privacy pool is paused."));
    }
    let keystore_root = state.require_ragequit_pinned().map_err(refuse)?;
    let balance = U256::from_str_radix(&draft.balance, 10).map_err(refuse)?;
    let (max_fee, tip) = draft
        .fees
        .ok_or_else(|| refuse("Missing gas fee suggestion."))?
        .parse()?;
    Ok((state, keystore_root, draft.nonce, balance, max_fee, tip))
}

pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    tx_hash: B256,
    target_commitment: Option<B256>,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    super::no_pending(storage, wallet.clone()).await?;
    let identity = super::session::identity(storage, wallet.clone(), pin).await?;

    let owner = identity.owner();
    let (commitment, note, receipt_ts) =
        recover_note_from_tx(backend, tx_hash, target_commitment, &identity)?;
    let (nullifying, _) = identity.proof_keys();
    let nullifier = poseidon_hash(&[nullifying, commitment.as_slice()]).map_err(refuse)?;

    let artifacts_dir: PathBuf = ensure_artifacts_dir(backend)?;
    let (state, keystore_root, nonce, balance, max_fee, tip) = ragequit_terms(backend, owner)?;

    // Check note state with commitment and nullifier completely isolated; no ASP/relayer contact!
    let (created_at, _) = check_commitment_created_at(backend, commitment, "latest")?;
    if created_at == 0 || created_at != receipt_ts {
        return Err(refuse(
            "The note commitment timestamp could not be verified on chain.",
        ));
    }
    let (spent_at, _) = check_nullifier_spent_at(backend, nullifier, "latest")?;
    if spent_at != 0 {
        return Err(refuse("This note has already been spent or exited."));
    }

    let reg = identity.registration().map_err(refuse)?;
    let keystore_path = fetch_merkle_path::<KEYSTORE_DEPTH>(
        backend,
        "keystore",
        Some(state.block_number()),
        reg.leaf,
        keystore_root,
    )?;

    let prepared = PreparedRagequit::new(
        &identity,
        &note,
        created_at,
        false,
        keystore_root,
        &keystore_path,
    )
    .map_err(refuse)?;
    let proof = pool_prover::prove_ragequit(&artifacts_dir, prepared.witness()).map_err(refuse)?;
    let ragequit = prepared.build(proof).map_err(refuse)?;
    let (tx, limits) = ragequit
        .draft(nonce, balance, max_fee, tip)
        .map_err(refuse)?;
    super::allow_fee(storage, wallet.clone(), tx.gas_limit, tx.max_fee_per_gas).await?;
    let expires_at_ms = now_ms() + 120_000;
    let digest = tx.signature_hash();

    let summary = json!({
        "kind": "ragequit",
        "owner": owner,
        "target": VAULT,
        "chainId": tx.chain_id,
        "nonce": tx.nonce,
        "commitment": commitment,
        "principalWei": note.principal.to_string(),
        "valueWei": "0",
        "maxFeeWei": limits.max_total_fee.to_string(),
        "blockNumber": state.block_number(),
        "digest": digest,
        "expiresAtMs": expires_at_ms,
    });
    reviews.ragequits.lock().map_err(refuse)?.insert(
        wallet,
        RagequitReview {
            owner,
            commitment,
            principal: note.principal,
            ragequit,
            tx,
            limits,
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
        let mut pending = reviews.ragequits.lock().map_err(refuse)?;
        if pending.get(&wallet).is_none_or(|r| r.digest != digest) {
            return Err(refuse(
                "Review this exact pool ragequit before approving it.",
            ));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this pool ragequit again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The ragequit approval expired."));
    }
    let (_, _, nonce, balance, _, _) = ragequit_terms(backend, review.owner)?;
    if nonce != review.tx.nonce || balance < review.limits.max_total_fee {
        return Err(refuse(
            "The verified ragequit account state changed. Request a fresh review.",
        ));
    }
    super::allow_fee(
        storage,
        wallet.clone(),
        review.tx.gas_limit,
        review.tx.max_fee_per_gas,
    )
    .await?;

    storage
        .wallet_files(false, move |dir, profile, _| {
            if now_ms() >= review.expires_at_ms {
                return Err(refuse("The ragequit approval expired."));
            }
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let local_owner = PoolIdentity::derive(&secret).map_err(refuse)?.owner();
            if local_owner != review.owner
                || review
                    .ragequit
                    .review(&review.tx, &review.limits)
                    .map_err(refuse)?
                    != digest
            {
                return Err(refuse(
                    "The signing account or exact reviewed ragequit changed.",
                ));
            }
            let key = owner_signer(&secret).map_err(refuse)?;
            drop(secret);
            let nonce = review.tx.nonce;
            let signed =
                signing::sign_checked_eip1559(review.tx, review.owner, key).map_err(refuse)?;
            let hash = signed.hash;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::save(
                    slot,
                    PoolTransaction {
                        hash,
                        from: review.owner,
                        to: VAULT,
                        nonce,
                        raw: signed.raw.into(),
                    },
                )
            })
            .map_err(refuse)?;
            Ok(json!({
                "hash": hash,
                "commitment": review.commitment,
                "principalWei": review.principal.to_string(),
                "status": "signed",
            }))
        })
        .await
}

pub(crate) async fn submit(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    hash: B256,
    retry: bool,
) -> Result<Value, AppError> {
    send_tx(backend, storage, wallet, hash, retry, PoolTxKind::Ragequit).await
}
