use std::path::PathBuf;

use alloy_consensus::SignableTransaction;
use alloy_primitives::{Address, B256, U256};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_deposit::{Deposit, DepositError, ENTRYPOINT, deposit_gas_limit};
use crate::signing::pool_identity::PoolIdentity;
use crate::signing::pool_note::DepositNote;
use crate::signing::pool_pending::{self, PoolTransaction};
use crate::signing::pool_prover;
use crate::signing::pool_state::{ASP_PUBLIC_KEY, PoolState, RegistrationStatus};
use crate::signing::pool_tx::ReviewLimits;
use crate::signing::stealth;
use crate::{
    secrets, signing,
    storage::{Storage, StorageError},
    wallet::store,
};

use super::super::backend::Backend;
use super::{
    AccountDraft, PoolReviews, PoolTxKind, TIMEOUT, ensure_artifacts_dir, ensure_no_pending,
    find_stealth, refuse, send_tx,
};

pub(crate) struct DepositReview {
    from_stealth: Address,
    ephemeral: Vec<u8>,
    owner: Address,
    commitment: B256,
    principal: U256,
    value: U256,
    fee: U256,
    deposit: Deposit,
    tx: alloy_consensus::TxEip1559,
    limits: ReviewLimits,
    digest: B256,
    expires_at_ms: i64,
}

fn fetch_asp_public_key(backend: &Backend) -> Result<B256, AppError> {
    let wire = backend.call_internal("internal.pool.aspPublicKey", json!({}), TIMEOUT)?;
    let key: B256 = wire
        .get("publicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| refuse("Missing ASP public key."))?
        .parse()
        .map_err(|_| refuse("Malformed ASP public key."))?;
    if key != ASP_PUBLIC_KEY {
        return Err(refuse(
            "The upstream ASP public key does not match the wallet's pinned Sepolia ASP key.",
        ));
    }
    Ok(key)
}

fn verify_owner_registered(backend: &Backend, identity: &PoolIdentity) -> Result<(), AppError> {
    let reg = identity.registration().map_err(refuse)?;
    let query = reg.query();
    let wire = backend.call_internal(
        "internal.pool.registration",
        serde_json::to_value(&query).map_err(refuse)?,
        TIMEOUT,
    )?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(wire, now).map_err(refuse)?;
    if state.paused() {
        return Err(refuse("The Sepolia privacy pool is paused."));
    }
    if state.registration(&query).map_err(refuse)? != RegistrationStatus::Registered {
        return Err(refuse(
            "Register the wallet's pool account on Keystore before depositing.",
        ));
    }
    Ok(())
}

fn deposit_terms(
    backend: &Backend,
    sender: Address,
) -> Result<(PoolState, u64, U256, u128, u128), AppError> {
    let wire = backend.call_internal(
        "internal.pool.depositDraft",
        json!({ "sender": sender }),
        TIMEOUT,
    )?;
    let draft: AccountDraft =
        serde_json::from_value(wire).map_err(|_| refuse("Invalid verified pool deposit draft."))?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(draft.snapshot, now).map_err(refuse)?;
    if state.paused() {
        return Err(refuse("The Sepolia privacy pool is paused."));
    }
    let balance = U256::from_str_radix(&draft.balance, 10).map_err(refuse)?;
    let (max_fee, tip) = draft
        .fees
        .ok_or_else(|| refuse("Missing gas fee suggestion."))?
        .parse()?;
    Ok((state, draft.nonce, balance, max_fee, tip))
}

fn estimate_gas(backend: &Backend, from: Address, deposit: &Deposit) -> Result<u64, AppError> {
    let wire = backend.call_internal(
        "internal.pool.estimateDeposit",
        json!({
            "from": from,
            "data": deposit.calldata(),
            "value": format!("{:#x}", deposit.value()),
        }),
        TIMEOUT,
    )?;
    wire.get("gas")
        .and_then(Value::as_str)
        .and_then(|gas| gas.parse::<u64>().ok())
        .ok_or_else(|| refuse("Invalid deposit gas estimate."))
}

/// Wei as ETH text with up to six decimals (rounded down), for messages.
fn eth(wei: U256) -> String {
    let unit = U256::from(10u64).pow(U256::from(18));
    let micro = (wei % unit) / U256::from(1_000_000_000_000u64);
    let frac = format!("{micro:06}");
    let frac = frac.trim_end_matches('0');
    if frac.is_empty() {
        format!("{}", wei / unit)
    } else {
        format!("{}.{frac}", wei / unit)
    }
}

/// The largest principal whose deposit (principal plus the vetting fee, rounded down like the pool)
/// and maximum gas fee fit in `balance`.
fn largest_principal(balance: U256, gas_limit: u64, max_fee_per_gas: u128, fee_bps: u16) -> U256 {
    let gas = U256::from(gas_limit) * U256::from(max_fee_per_gas);
    balance.saturating_sub(gas) * U256::from(10_000) / U256::from(10_000 + u64::from(fee_bps))
}

/// Why the stealth address can't pay, with the largest amount it could deposit: the deposit sends
/// the amount plus the pool's vetting fee, and must hold the maximum gas fee on top.
fn short_of(
    balance: U256,
    principal: U256,
    value: U256,
    gas_estimate: u64,
    max_fee_per_gas: u128,
) -> AppError {
    let gas = deposit_gas_limit(gas_estimate)
        .map(|limit| U256::from(limit) * U256::from(max_fee_per_gas))
        .unwrap_or(U256::MAX);
    let largest = balance.saturating_sub(gas) * principal / value;
    refuse(format!(
        "This stealth address holds {} ETH. Depositing {} ETH sends {} ETH with the vetting fee and must keep up to {} ETH for gas, so the most it can deposit now is about {} ETH.",
        eth(balance),
        eth(principal),
        eth(value),
        eth(gas),
        eth(largest),
    ))
}

pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    from_stealth: Address,
    requested: Option<U256>,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    let wallet_open = wallet.clone();
    let ephemeral = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let record = ensure_no_pending(dir, profile, &wallet_open)?;
            Ok(find_stealth(&record, from_stealth)?.1)
        })
        .await?;
    let identity = super::session::identity(storage, wallet.clone(), pin).await?;

    super::require_asp_ready(backend, &super::withdrawal_state(backend)?)?;
    verify_owner_registered(backend, &identity)?;
    let artifacts_dir: PathBuf = ensure_artifacts_dir(backend)?;
    let asp_public_key = fetch_asp_public_key(backend)?;
    let (state, nonce, balance, max_fee, tip) = deposit_terms(backend, from_stealth)?;
    let config = state.asset_config().map_err(refuse)?;
    let owner = identity.owner();
    // One deposit for `principal`: a fresh note, its proof, and the provider's gas estimate for it.
    let build = |principal: U256| -> Result<(DepositNote, Deposit, u64), AppError> {
        let prepared = DepositNote::fresh(owner, principal).map_err(refuse)?;
        let (note_data, asp_ciphertext) = prepared
            .seal(identity.viewing_public_key(), asp_public_key)
            .map_err(refuse)?;
        let witness = prepared.witness(&note_data).map_err(refuse)?;
        let proof = pool_prover::prove_deposit(&artifacts_dir, &witness).map_err(refuse)?;
        let deposit =
            Deposit::new(proof, note_data, asp_ciphertext, &prepared, &config).map_err(refuse)?;
        let gas = estimate_gas(backend, from_stealth, &deposit)?;
        Ok((prepared, deposit, gas))
    };
    let fits = |gas: u64| -> Result<U256, AppError> {
        let gas_limit = deposit_gas_limit(gas).map_err(refuse)?;
        let largest = largest_principal(balance, gas_limit, max_fee, config.vetting_fee_bps);
        if largest < config.min_amount {
            return Err(refuse(format!(
                "This stealth address holds {} ETH. After the vetting fee and up to {} ETH of gas, the most it can deposit is {} ETH, below the pool's minimum of {} ETH.",
                eth(balance),
                eth(U256::from(gas_limit) * U256::from(max_fee)),
                eth(largest),
                eth(config.min_amount),
            )));
        }
        Ok(largest)
    };
    let (principal, prepared, deposit, gas_estimate) = match requested {
        Some(principal) => {
            let (prepared, deposit, gas) = build(principal)?;
            (principal, prepared, deposit, gas)
        }
        // The most the address can deposit: gas is known only once a proof exists, so a trial at the
        // minimum gives the estimate, then the deposit is built at what fits. A larger estimate for the
        // real deposit steps it down once more.
        None => {
            let (_, _, trial_gas) = build(config.min_amount)?;
            let mut principal = fits(trial_gas)?;
            let (mut prepared, mut deposit, mut gas) = build(principal)?;
            let refit = fits(gas)?;
            if refit < principal {
                principal = refit;
                (prepared, deposit, gas) = build(principal)?;
            }
            (principal, prepared, deposit, gas)
        }
    };
    let commitment = prepared.commitment();
    let value = deposit.value();
    let fee = value - principal;
    let (tx, limits) = deposit
        .draft(nonce, balance, max_fee, tip, gas_estimate)
        .map_err(|error| match error {
            DepositError::Gas => short_of(balance, principal, value, gas_estimate, max_fee),
            other => refuse(other),
        })?;
    super::allow_fee(storage, wallet.clone(), tx.gas_limit, tx.max_fee_per_gas).await?;
    let expires_at_ms = now_ms() + 120_000;
    let digest = tx.signature_hash();
    let summary = json!({
        "kind": "deposit",
        "owner": owner,
        "fromStealth": from_stealth,
        "target": ENTRYPOINT,
        "chainId": tx.chain_id,
        "nonce": tx.nonce,
        "blockNumber": state.block_number(),
        "commitment": commitment,
        "principalWei": principal.to_string(),
        "vettingFeeWei": fee.to_string(),
        "valueWei": value.to_string(),
        "gasLimit": tx.gas_limit,
        "maxFeeWei": limits.max_total_fee.to_string(),
        "digest": digest,
        "expiresAtMs": expires_at_ms,
    });
    reviews.deposits.lock().map_err(refuse)?.insert(
        wallet,
        DepositReview {
            from_stealth,
            ephemeral,
            owner,
            commitment,
            principal,
            value,
            fee,
            deposit,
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
        let mut pending = reviews.deposits.lock().map_err(refuse)?;
        if pending.get(&wallet).is_none_or(|r| r.digest != digest) {
            return Err(refuse(
                "Review this exact pool deposit before approving it.",
            ));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this pool deposit again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The deposit approval expired."));
    }
    let (state, nonce, balance, _, _) = deposit_terms(backend, review.from_stealth)?;
    let cfg = state.asset_config().map_err(refuse)?;
    let expected_fee = review.principal * U256::from(cfg.vetting_fee_bps) / U256::from(10_000);
    if nonce != review.tx.nonce
        || !cfg.enabled
        || review.principal < cfg.min_amount
        || expected_fee != review.fee
        || balance < review.value + review.limits.max_total_fee
    {
        return Err(refuse(
            "The verified deposit state changed. Request a fresh review.",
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
                return Err(refuse("The deposit approval expired."));
            }
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let local_owner = PoolIdentity::derive(&secret).map_err(refuse)?.owner();
            if local_owner != review.owner {
                return Err(refuse("The derived pool owner changed."));
            }
            let keys = stealth::Keys::derive(&secret).map_err(refuse)?;
            let signer = keys
                .spending_key(review.from_stealth, &review.ephemeral)
                .map_err(refuse)?;
            drop(secret);
            if review
                .deposit
                .review(&review.tx, &review.limits)
                .map_err(refuse)?
                != digest
            {
                return Err(refuse("The reviewed deposit transaction changed."));
            }
            let nonce = review.tx.nonce;
            let signed = signing::sign_checked_eip1559(review.tx, review.from_stealth, signer)
                .map_err(refuse)?;
            let hash = signed.hash;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::save(
                    slot,
                    PoolTransaction {
                        hash,
                        from: review.from_stealth,
                        to: ENTRYPOINT,
                        nonce,
                        raw: signed.raw.into(),
                    },
                )
            })
            .map_err(refuse)?;
            store::update_pool_notes(
                dir,
                profile,
                &wallet,
                &[store::PoolNoteRef {
                    tx: hash,
                    commitment: Some(review.commitment),
                }],
                None,
            )
            .map_err(refuse)?;
            Ok(json!({
                "hash": hash,
                "commitment": review.commitment,
                "fromStealth": review.from_stealth,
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
    send_tx(backend, storage, wallet, hash, retry, PoolTxKind::Deposit).await
}

#[cfg(test)]
mod shortfall_tests {
    use super::*;

    const ETH: u64 = 1_000_000_000_000_000_000;

    #[test]
    fn eth_text_keeps_six_decimals() {
        assert_eq!(eth(U256::from(7_100_000_000_000_000u64)), "0.0071");
        assert_eq!(eth(U256::from(ETH)), "1");
        assert_eq!(eth(U256::from(1u64)), "0");
    }

    #[test]
    fn the_largest_deposit_and_its_fee_and_gas_fit_the_balance_exactly() {
        let balance = U256::from(7_100_000_000_000_000u64);
        let (gas_limit, max_fee, bps) = (1_076_825u64, 3_000_000_000u128, 100u16);
        let p = largest_principal(balance, gas_limit, max_fee, bps);
        let value = p + p * U256::from(bps) / U256::from(10_000);
        let gas = U256::from(gas_limit) * U256::from(max_fee);
        assert!(value + gas <= balance);
        // nothing worth depositing is left over (the fee rounds down, so a few wei can remain)
        assert!(balance - value - gas < U256::from(10));
        assert_eq!(
            largest_principal(U256::from(1), gas_limit, max_fee, bps),
            U256::ZERO
        );
    }

    #[test]
    fn the_shortfall_names_the_largest_deposit_that_fits() {
        // 0.0071 ETH held, 0.005 ETH asked with a 1% fee, ~0.86M gas at 3 gwei.
        let message = short_of(
            U256::from(7_100_000_000_000_000u64),
            U256::from(5_000_000_000_000_000u64),
            U256::from(5_050_000_000_000_000u64),
            861_460,
            3_000_000_000,
        )
        .to_string();
        // gas reserve: (861,460 + 215,365) × 3 gwei = 0.003230475 ETH; (0.0071 − that) / 1.01 ≈ 0.003831
        assert!(message.contains("holds 0.0071 ETH"), "{message}");
        assert!(message.contains("up to 0.00323 ETH for gas"), "{message}");
        assert!(message.contains("about 0.003831 ETH"), "{message}");
    }
}
