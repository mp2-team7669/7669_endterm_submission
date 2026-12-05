// @pipeline sign
//! A zkAPI vault transaction (ZKRoutstr protocol v1 §8: deposit, mutual close, escape, finalize), checked before the
//! one signing path signs it, the way `stealth::sign_register` checks a registration: Node prepared the envelope
//! (nonce, gas, fees); Rust built the call itself (`zkapi/exit.rs`), so the transaction must send exactly those bytes
//! and that value to the pinned vault on Sepolia, within a gas ceiling for that function and the wallet's own spending
//! and fee policy. Nothing else is signed as a vault call.

use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, TxKind};
use alloy_signer_local::PrivateKeySigner;

use super::policy_check::{self, Policy, PolicyError};
use super::{CHAIN_ID, Signed, decode, first_difference, sign};
use crate::zkapi::exit::{VaultCall, VaultOp};

#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error("The prepared vault transaction is malformed.")]
    Decode,
    #[error("That isn't exactly the vault call PAWS built.")]
    NotTheCall,
    #[error("The vault transaction would need unexpectedly much gas; nothing was signed.")]
    TooMuchGas,
    #[error("Vault transactions are signed by the account that pays or receives.")]
    WrongSender,
    #[error("The signed vault transaction doesn't match what was checked.")]
    Tampered,
    #[error(transparent)]
    Policy(#[from] PolicyError),
}

/// The most gas each vault function may be given. Sepolia prices state creation (EIP-8037): a deposit measured
/// 164,087 gas and a mutual close 405,465 (ZKRoutstr-API/protocol/README.md §8); about 2.5× headroom.
fn gas_ceiling(op: VaultOp) -> u64 {
    match op {
        VaultOp::Deposit => 400_000,
        VaultOp::MutualClose | VaultOp::Escape => 1_000_000,
        VaultOp::Finalize => 300_000,
    }
}

/// Exactly `call` to `vault` on Sepolia: its bytes, its value, no access list, under its gas ceiling and the wallet's
/// policy (the per-transaction ETH limit and fee limit).
pub fn check(
    unsigned: &[u8],
    vault: Address,
    call: &VaultCall,
    policy: &Policy,
) -> Result<TxEip1559, VaultError> {
    let tx = decode::unsigned_eip1559(unsigned).map_err(|_| VaultError::Decode)?;
    if tx.chain_id != CHAIN_ID
        || tx.to != TxKind::Call(vault)
        || tx.value != call.value
        || tx.input.as_ref() != call.data.as_slice()
        || !tx.access_list.0.is_empty()
    {
        return Err(VaultError::NotTheCall);
    }
    if tx.gas_limit > gas_ceiling(call.op) {
        return Err(VaultError::TooMuchGas);
    }
    policy_check::check_value(policy, &tx)?;
    Ok(tx)
}

/// Checks the vault transaction, signs it with `key` (which must be `from`), and decodes the signed bytes again:
/// every field must match and the recovered sender must be `from`.
pub fn sign_vault(
    unsigned: &[u8],
    vault: Address,
    call: &VaultCall,
    from: Address,
    key: &PrivateKeySigner,
    policy: &Policy,
) -> Result<Signed, VaultError> {
    if key.address() != from {
        return Err(VaultError::WrongSender);
    }
    let tx = check(unsigned, vault, call, policy)?;
    let raw = sign::sign_eip1559(tx.clone(), key).map_err(|_| VaultError::Tampered)?;
    let signed = decode::signed_eip1559(&raw).map_err(|_| VaultError::Tampered)?;
    if first_difference(&tx, &signed.tx).is_some() || signed.sender != from {
        return Err(VaultError::Tampered);
    }
    Ok(Signed {
        raw,
        hash: signed.hash,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_consensus::SignableTransaction;
    use alloy_primitives::{B256, Bytes, U256};
    use zkapi_types::Felt252;

    const VAULT: Address = Address::repeat_byte(0x43);

    fn key() -> PrivateKeySigner {
        PrivateKeySigner::from_bytes(&B256::repeat_byte(7)).unwrap()
    }
    fn deposit() -> VaultCall {
        crate::zkapi::exit::deposit(&Felt252::from_u64(0x1234), 1_000_000)
    }
    fn tx(call: &VaultCall) -> TxEip1559 {
        TxEip1559 {
            chain_id: CHAIN_ID,
            nonce: 3,
            gas_limit: 200_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(VAULT),
            value: call.value,
            access_list: Default::default(),
            input: Bytes::from(call.data.clone()),
        }
    }
    fn bytes(t: &TxEip1559) -> Vec<u8> {
        let mut out = Vec::new();
        t.encode_for_signing(&mut out);
        out
    }

    #[test]
    fn signs_exactly_the_deposit_paws_built() {
        let call = deposit();
        let signed = sign_vault(
            &bytes(&tx(&call)),
            VAULT,
            &call,
            key().address(),
            &key(),
            &Policy::default(),
        )
        .unwrap();
        let back = decode::signed_eip1559(&signed.raw).unwrap();
        assert_eq!(
            (back.sender, back.tx.value),
            (key().address(), U256::from(1_000_000_000_000_000u128))
        );
    }

    #[test]
    fn refuses_any_change_to_the_call() {
        let call = deposit();
        let p = Policy::default();
        type Change = Box<dyn Fn(&mut TxEip1559)>;
        let cases: [(&str, Change); 5] = [
            (
                "another contract",
                Box::new(|t| t.to = TxKind::Call(Address::repeat_byte(1))),
            ),
            ("another value", Box::new(|t| t.value += U256::from(1))),
            (
                "other calldata",
                Box::new(|t| {
                    t.input = Bytes::from(
                        crate::zkapi::exit::deposit(&Felt252::from_u64(9), 1_000_000).data,
                    )
                }),
            ),
            ("another chain", Box::new(|t| t.chain_id = 1)),
            ("a contract creation", Box::new(|t| t.to = TxKind::Create)),
        ];
        for (what, change) in cases {
            let mut t = tx(&call);
            change(&mut t);
            assert!(
                matches!(
                    check(&bytes(&t), VAULT, &call, &p),
                    Err(VaultError::NotTheCall)
                ),
                "{what}"
            );
        }
    }

    #[test]
    fn caps_gas_and_holds_the_wallets_policy() {
        let call = deposit();
        let mut t = tx(&call);
        t.gas_limit = 400_001;
        assert!(matches!(
            check(&bytes(&t), VAULT, &call, &Policy::default()),
            Err(VaultError::TooMuchGas)
        ));
        let strict = Policy {
            max_per_tx_wei: U256::from(1u64),
            ..Policy::default()
        };
        assert!(
            matches!(
                check(&bytes(&tx(&call)), VAULT, &call, &strict),
                Err(VaultError::Policy(_))
            ),
            "the deposit is over the limit"
        );
        let other = PrivateKeySigner::from_bytes(&B256::repeat_byte(8)).unwrap();
        assert!(matches!(
            sign_vault(
                &bytes(&tx(&call)),
                VAULT,
                &call,
                key().address(),
                &other,
                &Policy::default()
            ),
            Err(VaultError::WrongSender)
        ));
    }
}
