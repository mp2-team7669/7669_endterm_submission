//! Funds the pool account's registration gas from one of the wallet's stealth addresses, so the
//! main account never pays it and the two stay unlinked on chain. Public: this stealth address sent
//! ETH to the pool account, which its later deposit shows anyway. The amount is exactly what the
//! remaining registration steps can cost, less what the pool account already holds.
// @pipeline sign
use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, TxKind, U256};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::gift::{NEW_ACCOUNT_TRANSFER_GAS, TRANSFER_GAS};
use crate::signing::pool_pending::{self, PoolTransaction};
use crate::signing::pool_registration::{Step, max_fee};
use crate::signing::pool_state::RegistrationStatus;
use crate::signing::{self, stealth};
use crate::storage::{Storage, StorageError};
use crate::wallet::store;
use crate::{secrets, signing::pool_state::PoolState};

use super::super::backend::Backend;
use super::{AccountDraft, PoolReviews, TIMEOUT, ensure_no_pending, find_stealth, refuse, session};

/// The gas limit for sending ETH to an account with this verified nonce and balance.
fn transfer_gas(recipient_nonce: u64, recipient_balance: U256) -> u64 {
    if recipient_nonce == 0 && recipient_balance.is_zero() {
        NEW_ACCOUNT_TRANSFER_GAS
    } else {
        TRANSFER_GAS
    }
}

pub(crate) struct FundReview {
    from: Address,
    ephemeral: Vec<u8>,
    owner: Address,
    tx: TxEip1559,
    digest: B256,
    expires_at_ms: i64,
}

/// What the remaining registration steps can cost at most.
pub(crate) fn registration_need(status: &RegistrationStatus) -> Option<U256> {
    match status {
        RegistrationStatus::AuthPolicyMissing => {
            Some(max_fee(Step::AuthPolicy) + max_fee(Step::ViewingKey))
        }
        RegistrationStatus::ViewingKeyMissing => Some(max_fee(Step::ViewingKey)),
        _ => None,
    }
}

/// The amount to send: the remaining need less what the pool account holds; None when it's covered.
pub(crate) fn shortfall(need: U256, held: U256) -> Option<U256> {
    (need > held).then(|| need - held)
}

fn account(backend: &Backend, sender: Address) -> Result<(u64, U256, u128, u128), AppError> {
    let wire = backend.call_internal(
        "internal.pool.depositDraft",
        json!({ "sender": sender }),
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

pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    from: Address,
) -> Result<Value, AppError> {
    let name = wallet.clone();
    let ephemeral = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let record = ensure_no_pending(dir, profile, &name)?;
            Ok(find_stealth(&record, from)?.1)
        })
        .await?;
    let identity = session::identity(storage, wallet.clone(), None).await?;
    let query = identity.registration_query().map_err(refuse)?;
    let wire = backend.call_internal(
        "internal.pool.registration",
        serde_json::to_value(&query).map_err(refuse)?,
        TIMEOUT,
    )?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(wire, now).map_err(refuse)?;
    let need = registration_need(&state.registration(&query).map_err(refuse)?)
        .ok_or_else(|| refuse("The pool account is already registered."))?;
    let (owner_nonce, held, _, _) = account(backend, query.address)?;
    let value = shortfall(need, held)
        .ok_or_else(|| refuse("The pool account already holds enough for registration."))?;

    let (nonce, balance, max_fee_per_gas, tip) = account(backend, from)?;
    let gas_limit = transfer_gas(owner_nonce, held);
    let max_fee = U256::from(gas_limit) * U256::from(max_fee_per_gas);
    if balance < value + max_fee {
        return Err(refuse(format!(
            "This stealth address holds {balance} wei; funding needs {value} wei plus up to {max_fee} wei of gas."
        )));
    }
    let tx = TxEip1559 {
        chain_id: signing::CHAIN_ID,
        nonce,
        gas_limit,
        max_fee_per_gas,
        max_priority_fee_per_gas: tip,
        to: TxKind::Call(query.address),
        value,
        ..Default::default()
    };
    super::allow_fee(storage, wallet.clone(), tx.gas_limit, tx.max_fee_per_gas).await?;
    let digest = tx.signature_hash();
    let expires_at_ms = now_ms() + 120_000;
    let summary = json!({
        "kind": "funding",
        "fromStealth": from,
        "owner": query.address,
        "valueWei": value.to_string(),
        "maxFeeWei": max_fee.to_string(),
        "nonce": nonce,
        "digest": digest,
        "expiresAtMs": expires_at_ms,
    });
    reviews.fundings.lock().map_err(refuse)?.insert(
        wallet,
        FundReview {
            from,
            ephemeral,
            owner: query.address,
            tx,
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
        let mut pending = reviews.fundings.lock().map_err(refuse)?;
        if pending.get(&wallet).is_none_or(|r| r.digest != digest) {
            return Err(refuse("Review this exact funding before approving it."));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this funding again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The funding approval expired."));
    }
    let (nonce, balance, _, _) = account(backend, review.from)?;
    if nonce != review.tx.nonce
        || balance
            < review.tx.value
                + U256::from(review.tx.gas_limit) * U256::from(review.tx.max_fee_per_gas)
    {
        return Err(refuse(
            "The stealth address's state changed. Request a fresh review.",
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
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let owner = crate::signing::pool_identity::PoolIdentity::derive(&secret)
                .map_err(refuse)?
                .owner();
            if owner != review.owner || review.tx.to != TxKind::Call(owner) {
                return Err(refuse("The pool account no longer matches the review."));
            }
            let signer = stealth::Keys::derive(&secret)
                .map_err(refuse)?
                .spending_key(review.from, &review.ephemeral)
                .map_err(refuse)?;
            drop(secret);
            if review.tx.signature_hash() != digest {
                return Err(refuse("The reviewed funding transaction changed."));
            }
            let nonce = review.tx.nonce;
            let signed =
                signing::sign_checked_eip1559(review.tx, review.from, signer).map_err(refuse)?;
            let hash = signed.hash;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::save(
                    slot,
                    PoolTransaction {
                        hash,
                        from: review.from,
                        to: owner,
                        nonce,
                        raw: signed.raw.into(),
                    },
                )
            })
            .map_err(refuse)?;
            Ok(json!({ "hash": hash, "status": "signed" }))
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn funding_covers_the_remaining_steps_less_what_is_held() {
        let both = registration_need(&RegistrationStatus::AuthPolicyMissing).unwrap();
        assert_eq!(both, U256::from(2_850_000_000_000_000u64)); // 0.00225 + 0.0006 ETH
        assert_eq!(
            registration_need(&RegistrationStatus::ViewingKeyMissing),
            Some(U256::from(600_000_000_000_000u64))
        );
        assert_eq!(registration_need(&RegistrationStatus::Registered), None);
        assert_eq!(
            shortfall(both, U256::from(850_000_000_000_000u64)),
            Some(U256::from(2_000_000_000_000_000u64))
        );
        assert_eq!(shortfall(both, both), None);
    }

    #[test]
    fn a_never_used_pool_account_gets_the_new_account_gas() {
        assert_eq!(transfer_gas(0, U256::ZERO), NEW_ACCOUNT_TRANSFER_GAS);
        assert_eq!(transfer_gas(0, U256::from(1)), TRANSFER_GAS);
        assert_eq!(transfer_gas(3, U256::ZERO), TRANSFER_GAS);
    }
}
