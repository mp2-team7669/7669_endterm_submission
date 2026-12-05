//! The vault calls a note makes (protocol v1 §8): a deposit, a mutual close, an escape and its finalize. Built here,
//! from the journal and zkAPI's own withdrawal plans, so the signing check (`signing/vault_check.rs`) compares the
//! transaction Node prepared with exactly these bytes. The withdrawal encoding is zkAPI's
//! (`zkapi-serverd::watcher::withdrawal_calldata`, vault revision 4): selector, the 16 public-input words, the bytes
//! offset (17 words), the proof length and the 256-byte proof; 836 bytes.

use alloy_primitives::{Address, B256, Bytes, LogData, U256, keccak256};
use alloy_sol_types::{SolCall, SolEvent, sol};
use base64::Engine;
use serde::Deserialize;
use zkapi_browser::WithdrawalPlan;
use zkapi_types::Felt252;

sol! {
    function deposit(bytes32 commitment, uint128 amount) external payable;
    function finalizeEscapeWithdrawal(uint32 noteId) external;
    event NoteDeposited(uint32 indexed noteId, bytes32 indexed commitment, uint128 amount, uint64 expiryTs);
    event MutualClose(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination);
    event EscapeWithdrawalInitiated(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination, uint64 challengeDeadline);
    event EscapeWithdrawalFinalized(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination);
}

pub const WEI_PER_GWEI: u128 = 1_000_000_000;
const TUPLE: &str = "(uint16,uint64,address,uint256,uint256,uint256,uint256,uint256,uint256,uint128,address,uint256,uint8,uint256,uint128,uint64)";
const PROOF_LEN: usize = 256;
pub const WITHDRAWAL_CALLDATA_LEN: usize = 4 + 16 * 32 + 32 + 32 + PROOF_LEN;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ExitError {
    #[error("the withdrawal plan is not one the vault accepts: {0}")]
    Plan(&'static str),
}

/// Which vault function a transaction calls; the signing check caps its gas by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultOp {
    Deposit,
    MutualClose,
    Escape,
    Finalize,
}

/// One vault call: exactly these bytes and this value, to the pinned vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultCall {
    pub op: VaultOp,
    pub data: Vec<u8>,
    pub value: U256,
}

fn selector(name: &str) -> [u8; 4] {
    let h = keccak256(format!("{name}({TUPLE},bytes)"));
    [h[0], h[1], h[2], h[3]]
}

/// A deposit of `amount_gwei` committing to `commitment` (zkAPI's registration commitment); pays amount·10⁹ wei.
pub fn deposit(commitment: &Felt252, amount_gwei: u128) -> VaultCall {
    let data = depositCall {
        commitment: B256::from(*commitment.as_bytes()),
        amount: amount_gwei,
    }
    .abi_encode();
    VaultCall {
        op: VaultOp::Deposit,
        data,
        value: U256::from(amount_gwei) * U256::from(WEI_PER_GWEI),
    }
}

/// `finalizeEscapeWithdrawal(noteId)`, after the challenge period.
pub fn finalize(note_id: u32) -> VaultCall {
    VaultCall {
        op: VaultOp::Finalize,
        data: finalizeEscapeWithdrawalCall { noteId: note_id }.abi_encode(),
        value: U256::ZERO,
    }
}

/// A mutual close (kind 1) or an escape (kind 0) from zkAPI's withdrawal plan; an ownership proof (kind 2) never.
pub fn withdrawal(plan: &WithdrawalPlan) -> Result<VaultCall, ExitError> {
    let i = &plan.public_inputs;
    if i.protocol_version != 2 {
        return Err(ExitError::Plan("another protocol version"));
    }
    if i.contract_address.as_bytes()[..12].iter().any(|b| *b != 0) {
        return Err(ExitError::Plan("the vault address exceeds 20 bytes"));
    }
    let (op, name) = match i.kind {
        0 if i.next_nullifier.is_zero() || i.next_nullifier == i.withdrawal_nullifier => {
            return Err(ExitError::Plan(
                "an escape needs a successor nullifier distinct from its own",
            ));
        }
        0 => (VaultOp::Escape, "initiateEscapeWithdrawal"),
        1 if !i.next_nullifier.is_zero() || i.conceded != 0 => {
            return Err(ExitError::Plan(
                "a mutual close has no successor nullifier and concedes nothing",
            ));
        }
        1 => (VaultOp::MutualClose, "mutualClose"),
        _ => return Err(ExitError::Plan("an ownership proof is never sent on chain")),
    };
    let proof = base64::engine::general_purpose::STANDARD
        .decode(&plan.proof.proof)
        .map_err(|_| ExitError::Plan("the proof is not base64"))?;
    if proof.len() != PROOF_LEN {
        return Err(ExitError::Plan(
            "a Groth16 proof is eight 32-byte coordinates",
        ));
    }
    let mut data = Vec::with_capacity(WITHDRAWAL_CALLDATA_LEN);
    data.extend_from_slice(&selector(name));
    for word in i.to_field_elements() {
        data.extend_from_slice(word.as_bytes());
    }
    data.extend_from_slice(Felt252::from_u64(17 * 32).as_bytes());
    data.extend_from_slice(Felt252::from_u64(PROOF_LEN as u64).as_bytes());
    data.extend_from_slice(&proof);
    Ok(VaultCall {
        op,
        data,
        value: U256::ZERO,
    })
}

/// One log of a receipt as Node returns it (JSON-RPC: hex strings).
#[derive(Debug, Clone, Deserialize)]
pub struct Log {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Bytes,
}

/// The vault's first event `E` among `logs`; logs from any other contract are ignored.
pub fn event<E: SolEvent>(logs: &[Log], vault: Address) -> Option<E> {
    logs.iter().filter(|l| l.address == vault).find_map(|l| {
        E::decode_log_data(&LogData::new_unchecked(l.topics.clone(), l.data.clone())).ok()
    })
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;
    use zkapi_types::WithdrawalPublicInputsV2C;
    use zkapi_types::wire::{Groth16ProofWire, ProofBackendWire};

    /// zkAPI's own selectors (zkapi-serverd watcher.rs, vault revision 4).
    #[test]
    fn selectors_are_zkapis() {
        assert_eq!(
            selector("initiateEscapeWithdrawal"),
            [0x8c, 0xd6, 0x7c, 0x60]
        );
        assert_eq!(selector("mutualClose"), [0xbc, 0xe1, 0x2a, 0x6c]);
    }

    fn plan(kind: u8, next: u64, conceded: u128) -> WithdrawalPlan {
        WithdrawalPlan {
            mode: "test".into(),
            public_inputs: WithdrawalPublicInputsV2C {
                protocol_version: 2,
                chain_id: 11_155_111,
                contract_address: Felt252::from_u64(0x433e),
                note_leaf: Felt252::from_u64(1),
                state_signing_key_x: Felt252::from_u64(2),
                state_signing_key_y: Felt252::from_u64(3),
                clearance_signing_key_x: Felt252::from_u64(4),
                clearance_signing_key_y: Felt252::from_u64(5),
                note_id: 7,
                deposit_amount: 1_000_000,
                expiry_ts: 1_900_000_000,
                final_balance: 999_000,
                destination: [0x11; 20],
                withdrawal_nullifier: Felt252::from_u64(9),
                kind,
                next_nullifier: Felt252::from_u64(next),
                conceded,
                valid_until: 1_800_000_000,
            },
            proof: Groth16ProofWire {
                backend: ProofBackendWire::Groth16Bn254,
                proof: base64::engine::general_purpose::STANDARD.encode([0xab; PROOF_LEN]),
            },
        }
    }

    #[test]
    fn encodes_a_mutual_close_and_an_escape_as_zkapi_does() {
        let close = withdrawal(&plan(1, 0, 0)).unwrap();
        assert_eq!(
            (close.op, close.value, close.data.len()),
            (VaultOp::MutualClose, U256::ZERO, WITHDRAWAL_CALLDATA_LEN)
        );
        assert_eq!(&close.data[..4], &[0xbc, 0xe1, 0x2a, 0x6c]);
        assert_eq!(
            U256::from_be_slice(&close.data[4 + 16 * 32..4 + 17 * 32]),
            U256::from(17 * 32),
            "the bytes offset"
        );
        assert_eq!(&close.data[4 + 18 * 32..], &[0xab; PROOF_LEN]);
        let escape = withdrawal(&plan(0, 10, 500)).unwrap();
        assert_eq!(
            (escape.op, &escape.data[..4]),
            (VaultOp::Escape, &[0x8c, 0xd6, 0x7c, 0x60][..])
        );
    }

    #[test]
    fn refuses_what_the_vault_never_takes() {
        for (p, why) in [
            (plan(2, 0, 0), "an ownership proof is never sent on chain"),
            (
                plan(0, 0, 0),
                "an escape needs a successor nullifier distinct from its own",
            ),
            (
                plan(0, 9, 0),
                "an escape needs a successor nullifier distinct from its own",
            ),
            (
                plan(1, 10, 0),
                "a mutual close has no successor nullifier and concedes nothing",
            ),
            (
                plan(1, 0, 5),
                "a mutual close has no successor nullifier and concedes nothing",
            ),
        ] {
            assert_eq!(withdrawal(&p), Err(ExitError::Plan(why)));
        }
    }

    #[test]
    fn a_deposit_pays_its_amount_in_wei_and_finds_its_event() {
        let commitment = Felt252::from_u64(0x1234);
        let call = deposit(&commitment, 1_000_000);
        assert_eq!(
            call.value,
            U256::from(1_000_000_000_000_000u128),
            "0.001 ETH"
        );
        let vault = Address::repeat_byte(0x43);
        let e = NoteDeposited {
            noteId: 5,
            commitment: B256::from(*commitment.as_bytes()),
            amount: 1_000_000,
            expiryTs: 99,
        };
        let data = e.encode_log_data();
        let log = |address| Log {
            address,
            topics: data.topics().to_vec(),
            data: data.data.clone(),
        };
        let found: NoteDeposited =
            event(&[log(Address::repeat_byte(1)), log(vault)], vault).unwrap();
        assert_eq!((found.noteId, found.amount), (5, 1_000_000));
        assert!(
            event::<NoteDeposited>(&[log(Address::repeat_byte(1))], vault).is_none(),
            "another contract's log"
        );
    }
}
