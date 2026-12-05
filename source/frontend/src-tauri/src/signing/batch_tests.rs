// @pipeline sign
//! Gate 9 for batches: Rust signs only the batch it resolved and recomputed.
use std::collections::BTreeMap;

use alloy_consensus::{SignableTransaction, TxEip1559, TxEip7702};
use alloy_eips::eip7702::{Authorization, SignedAuthorization};
use alloy_primitives::{Address, TxKind, U256, address};

use super::batch_amounts::{Asset, Rule, Step};
use super::batch_decode::{BatchCall, DELEGATOR, encode};
use super::*;
use crate::secrets::{self, Secret};

const PHRASE: &str = "test test test test test test test test test test test junk";
/// The phrase's main account: it never batches (main never delegates).
const FIRST: Address = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
/// The phrase's second MetaMask account: Paws never batches from it either.
const SECOND: Address = address!("70997970C51812dc3A010C7d01b50e0d17dc79C8");
/// The phrase's agent account (m/44'/60'/20567'/0'/0', account_vectors.json): the one that batches.
const ALICE: Address = address!("B22b4ccA89521fF56015f9f887A1430C203fA80f");
const BOB: Address = address!("b0b0000000000000000000000000000000000002");
const EVE: Address = address!("e7e0000000000000000000000000000000000003");
const CAROL: Address = address!("ca401000000000000000000000000000000000a4");
const PROFILE: [u8; 32] = [9; 32];

fn profile() -> crate::secrets::Profile {
    crate::secrets::Profile::standalone(PROFILE)
}
const PIN: &str = "4829";
const NOW: u64 = 1_000_000;
const MILLI: u64 = 1_000_000_000_000_000; // 0.001 ETH in wei

fn key_file() -> KeyFile {
    let phrase = Secret::Mnemonic(zeroize::Zeroizing::new(PHRASE.to_string()));
    secrets::seal(&phrase, &FIRST.to_checksum(None), &profile(), PIN).unwrap()
}
fn wide_policy() -> policy_check::Policy {
    policy_check::Policy {
        max_per_tx_wei: U256::from(1_000 * MILLI),
        max_fee_per_tx_wei: U256::from(100 * MILLI),
        ..policy_check::Policy::default()
    }
}
fn eth_step(rule: Rule) -> Step {
    Step {
        asset: Asset::Eth,
        rule,
    }
}
/// The worked example: 0.1 ETH; Bob 0.01 ETH, then 70% of the rest to Eve. Gas 250,000 at 2 gwei =
/// a 0.0005 ETH fee reserve, so Eve gets 70% of 0.0895 = 0.06265 ETH.
fn payments() -> Vec<(Address, Step)> {
    vec![
        (BOB, eth_step(Rule::Fixed(U256::from(10 * MILLI)))),
        (EVE, eth_step(Rule::PercentBp(7000))),
    ]
}
fn balances() -> BTreeMap<Asset, U256> {
    BTreeMap::from([(Asset::Eth, U256::from(100 * MILLI))])
}
fn calls(amounts: &[(Address, u64)]) -> Vec<BatchCall> {
    amounts
        .iter()
        .map(|(to, wei)| BatchCall {
            to: *to,
            asset: Asset::Eth,
            amount: U256::from(*wei),
        })
        .collect()
}
fn worked_calls() -> Vec<BatchCall> {
    calls(&[(BOB, 10 * MILLI), (EVE, 62_650_000_000_000_000)])
}
fn plain(calls: &[BatchCall]) -> TxEip1559 {
    TxEip1559 {
        chain_id: CHAIN_ID,
        nonce: 7,
        gas_limit: 250_000,
        max_fee_per_gas: 2_000_000_000,
        max_priority_fee_per_gas: 1_000_000_000,
        to: TxKind::Call(ALICE),
        value: U256::ZERO,
        access_list: Default::default(),
        input: encode(calls).into(),
    }
}
fn upgrade(calls: &[BatchCall]) -> TxEip7702 {
    let auth = Authorization {
        chain_id: U256::from(CHAIN_ID),
        address: DELEGATOR,
        nonce: 8,
    };
    TxEip7702 {
        chain_id: CHAIN_ID,
        nonce: 7,
        gas_limit: 250_000,
        max_fee_per_gas: 2_000_000_000,
        max_priority_fee_per_gas: 1_000_000_000,
        to: ALICE,
        value: U256::ZERO,
        access_list: Default::default(),
        authorization_list: vec![SignedAuthorization::new_unchecked(
            auth,
            0,
            U256::ZERO,
            U256::ZERO,
        )],
        input: encode(calls).into(),
    }
}
fn approval(unsigned: Vec<u8>, digest: B256, payments: Vec<(Address, Step)>) -> BatchApproval {
    BatchApproval {
        unsigned,
        digest,
        from: ALICE,
        expires_at_ms: NOW + APPROVAL_TTL_MS,
        payments,
        balances: balances(),
        kind: BatchKind::Payments,
    }
}
fn plain_approval(calls: &[BatchCall]) -> BatchApproval {
    let tx = plain(calls);
    approval(tx.encoded_for_signing(), tx.signature_hash(), payments())
}
fn sign(a: &BatchApproval, policy: &policy_check::Policy) -> Result<Signed, SignError> {
    sign_batch(a, policy, NOW, &key_file(), &profile(), PIN)
}

#[test]
fn signs_the_worked_example_and_the_signed_bytes_pay_exactly_that() {
    let signed = sign(&plain_approval(&worked_calls()), &wide_policy()).unwrap();
    let back = decode::signed_batch(&signed.raw).unwrap();
    assert_eq!(back.sender, ALICE);
    assert_eq!(
        batch_decode::calls(back.tx.input(), ALICE).unwrap(),
        worked_calls()
    );
}

#[test]
fn one_wei_off_is_refused() {
    let off = calls(&[(BOB, 10 * MILLI), (EVE, 62_650_000_000_000_001)]);
    assert_eq!(
        sign(&plain_approval(&off), &wide_policy()).err(),
        Some(SignError::BatchMismatch(1))
    );
    let under = calls(&[(BOB, 10 * MILLI), (EVE, 62_649_999_999_999_999)]);
    assert_eq!(
        sign(&plain_approval(&under), &wide_policy()).err(),
        Some(SignError::BatchMismatch(1))
    );
}

#[test]
fn the_order_the_user_gave_is_the_order_paid() {
    let swapped = calls(&[(EVE, 62_650_000_000_000_000), (BOB, 10 * MILLI)]);
    assert_eq!(
        sign(&plain_approval(&swapped), &wide_policy()).err(),
        Some(SignError::BatchMismatch(0))
    );
}

#[test]
fn a_recipient_rust_did_not_resolve_is_refused() {
    let mut extra = worked_calls();
    extra.push(BatchCall {
        to: CAROL,
        asset: Asset::Eth,
        amount: U256::from(1),
    });
    assert!(matches!(
        sign(&plain_approval(&extra), &wide_policy()),
        Err(SignError::BatchMismatch(_))
    ));
    let replaced = calls(&[(BOB, 10 * MILLI), (CAROL, 62_650_000_000_000_000)]);
    assert_eq!(
        sign(&plain_approval(&replaced), &wide_policy()).err(),
        Some(SignError::BatchMismatch(1))
    );
}

#[test]
fn any_change_after_approval_breaks_the_digest() {
    let mut a = plain_approval(&worked_calls());
    a.unsigned = TxEip1559 {
        nonce: 8,
        ..plain(&worked_calls())
    }
    .encoded_for_signing();
    assert_eq!(
        sign(&a, &wide_policy()).err(),
        Some(SignError::DigestMismatch)
    );
}

#[test]
fn an_approval_older_than_two_minutes_is_refused() {
    let a = plain_approval(&worked_calls());
    assert_eq!(
        sign_batch(
            &a,
            &wide_policy(),
            NOW + APPROVAL_TTL_MS + 1,
            &key_file(),
            &profile(),
            PIN
        )
        .err(),
        Some(SignError::Expired)
    );
}

#[test]
fn the_limit_judges_the_batch_total_even_if_each_payment_is_under_it() {
    let three = vec![
        (BOB, eth_step(Rule::Fixed(U256::from(4 * MILLI)))),
        (EVE, eth_step(Rule::Fixed(U256::from(4 * MILLI)))),
        (CAROL, eth_step(Rule::Fixed(U256::from(4 * MILLI)))),
    ];
    let c = calls(&[(BOB, 4 * MILLI), (EVE, 4 * MILLI), (CAROL, 4 * MILLI)]);
    let tx = plain(&c);
    let a = approval(tx.encoded_for_signing(), tx.signature_hash(), three);
    let ten_milli = policy_check::Policy {
        max_per_tx_wei: U256::from(10 * MILLI),
        ..policy_check::Policy::default()
    };
    assert_eq!(
        sign(&a, &ten_milli).err().map(|e| e.to_string()).as_deref(),
        Some("This batch pays 0.012 ETH in all, over your limit of 0.01 ETH per transaction.")
    );
}

#[test]
fn the_fee_cap_applies_to_all_batch_kinds() {
    let mut high = plain(&worked_calls());
    high.max_fee_per_gas = 250_000_000_000; // 250,000 × 250 gwei = 0.0625 ETH > 0.05 ETH default
    let a = approval(
        high.encoded_for_signing(),
        high.signature_hash(),
        payments(),
    );
    let def = policy_check::Policy::default();
    assert_eq!(
        sign(&a, &def).err(),
        Some(SignError::Policy(policy_check::PolicyError::FeeOverLimit {
            fee_eth: "0.0625".into(),
            limit_eth: "0.05".into(),
        }))
    );
    let mut undo_tx = revoke_tx(ALICE);
    undo_tx.max_fee_per_gas = 1_000_000_000_000; // 60,000 × 1,000 gwei = 0.06 ETH > 0.05 ETH default
    let undo_a = revoke_approval(&undo_tx, ALICE);
    assert!(matches!(
        sign(&undo_a, &def),
        Err(SignError::Policy(
            policy_check::PolicyError::FeeOverLimit { .. }
        ))
    ));
}

#[test]
fn a_percentage_of_the_rest_never_touches_the_fee_reserve() {
    let all = vec![(BOB, eth_step(Rule::PercentBp(10_000)))];
    let reserve = 250_000u64 * 2_000_000_000;
    let c = calls(&[(BOB, 100 * MILLI - reserve)]);
    let tx = plain(&c);
    assert!(
        sign(
            &approval(tx.encoded_for_signing(), tx.signature_hash(), all.clone()),
            &wide_policy()
        )
        .is_ok()
    );
    let greedy = calls(&[(BOB, 100 * MILLI - reserve + 1)]);
    let tx = plain(&greedy);
    assert_eq!(
        sign(
            &approval(tx.encoded_for_signing(), tx.signature_hash(), all),
            &wide_policy()
        )
        .err(),
        Some(SignError::BatchMismatch(0))
    );
}

#[test]
fn the_first_batch_signs_the_upgrade_and_the_payments_in_one_transaction() {
    let tx = upgrade(&worked_calls());
    let a = approval(tx.encoded_for_signing(), tx.signature_hash(), payments());
    let signed = sign(&a, &wide_policy()).unwrap();
    assert_eq!(signed.raw[0], 0x04);
    let back = decode::signed_batch(&signed.raw).unwrap();
    assert_eq!((back.sender, back.authority), (ALICE, Some(ALICE)));
    let batch_decode::BatchTx::Upgrade(t) = back.tx else {
        panic!("an upgrade")
    };
    assert_eq!(
        (
            t.authorization_list[0].address,
            t.authorization_list[0].nonce
        ),
        (DELEGATOR, 8)
    );
}

#[test]
fn a_batch_for_another_account_is_refused() {
    let mut a = plain_approval(&worked_calls());
    let other = address!("d00d00000000000000000000000000000000beef"); // not an account of this phrase
    a.from = other;
    a.unsigned = TxEip1559 {
        to: TxKind::Call(other),
        ..plain(&worked_calls())
    }
    .encoded_for_signing();
    a.digest = TxEip1559 {
        to: TxKind::Call(other),
        ..plain(&worked_calls())
    }
    .signature_hash();
    assert_eq!(sign(&a, &wide_policy()).err(), Some(SignError::NotAgent));
    // an undo is checked against the wallet's own accounts instead
    let tx = revoke_tx(other);
    assert_eq!(
        sign(&revoke_approval(&tx, other), &wide_policy()).err(),
        Some(SignError::SenderMismatch)
    );
}

#[test]
fn a_wrong_pin_signs_nothing() {
    let a = plain_approval(&worked_calls());
    assert!(matches!(
        sign_batch(&a, &wide_policy(), NOW, &key_file(), &profile(), "0000"),
        Err(SignError::Secret(_))
    ));
}

#[test]
fn only_the_agent_account_batches_main_and_metamask_accounts_never_do() {
    for from in [FIRST, SECOND] {
        for upgrading in [false, true] {
            let (unsigned, digest) = if upgrading {
                let tx = TxEip7702 {
                    to: from,
                    ..upgrade(&worked_calls())
                };
                (tx.encoded_for_signing(), tx.signature_hash())
            } else {
                let tx = TxEip1559 {
                    to: TxKind::Call(from),
                    ..plain(&worked_calls())
                };
                (tx.encoded_for_signing(), tx.signature_hash())
            };
            let a = BatchApproval {
                from,
                ..approval(unsigned, digest, payments())
            };
            assert_eq!(
                sign(&a, &wide_policy()).err(),
                Some(SignError::NotAgent),
                "{from} upgrading: {upgrading}"
            );
        }
    }
}

#[test]
fn a_private_key_wallet_batches_from_its_agent_account() {
    // anvil's first test key (public); its agent comes from the HKDF root (account_vectors.json)
    let key = Secret::PrivateKey(zeroize::Zeroizing::new(
        <[u8; 32]>::try_from(
            hex::decode("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
                .unwrap(),
        )
        .unwrap(),
    ));
    let file = secrets::seal(&key, &FIRST.to_checksum(None), &profile(), PIN).unwrap();
    let agent = address!("e69BBaf9c4eC2299B8101ffd36d46536275F3378");
    let tx = TxEip7702 {
        to: agent,
        ..upgrade(&worked_calls())
    };
    let a = BatchApproval {
        from: agent,
        ..approval(tx.encoded_for_signing(), tx.signature_hash(), payments())
    };
    let signed = sign_batch(&a, &wide_policy(), NOW, &file, &profile(), PIN).unwrap();
    let back = decode::signed_batch(&signed.raw).unwrap();
    assert_eq!((back.sender, back.authority), (agent, Some(agent)));
    // and its main (the imported key) never batches
    let main = BatchApproval {
        from: FIRST,
        ..approval(
            TxEip7702 {
                to: FIRST,
                ..upgrade(&worked_calls())
            }
            .encoded_for_signing(),
            TxEip7702 {
                to: FIRST,
                ..upgrade(&worked_calls())
            }
            .signature_hash(),
            payments(),
        )
    };
    assert_eq!(
        sign_batch(&main, &wide_policy(), NOW, &file, &profile(), PIN).err(),
        Some(SignError::NotAgent)
    );
}

/// Undoing the upgrade: a type 4 call to itself, no ETH, no data, one authorization to address zero.
fn revoke_tx(from: Address) -> TxEip7702 {
    let auth = Authorization {
        chain_id: U256::from(CHAIN_ID),
        address: Address::ZERO,
        nonce: 8,
    };
    TxEip7702 {
        to: from,
        gas_limit: 60_000,
        input: Default::default(),
        authorization_list: vec![SignedAuthorization::new_unchecked(
            auth,
            0,
            U256::ZERO,
            U256::ZERO,
        )],
        ..upgrade(&[])
    }
}
fn revoke_approval(tx: &TxEip7702, from: Address) -> BatchApproval {
    BatchApproval {
        from,
        kind: BatchKind::Undo,
        ..approval(tx.encoded_for_signing(), tx.signature_hash(), Vec::new())
    }
}

#[test]
fn undoing_the_upgrade_signs_an_authorization_to_no_contract_from_any_account() {
    for from in [ALICE, FIRST] {
        let tx = revoke_tx(from);
        let signed = sign(&revoke_approval(&tx, from), &wide_policy()).unwrap();
        let back = decode::signed_batch(&signed.raw).unwrap();
        assert_eq!((back.sender, back.authority), (from, Some(from)));
        let batch_decode::BatchTx::Upgrade(t) = back.tx else {
            panic!("type 4")
        };
        assert_eq!(t.authorization_list[0].address, Address::ZERO);
        assert!(t.input.is_empty() && t.value.is_zero());
    }
}

#[test]
fn undoing_the_upgrade_signs_nothing_else() {
    let bad = |change: fn(&mut TxEip7702)| {
        let mut tx = revoke_tx(ALICE);
        change(&mut tx);
        sign(&revoke_approval(&tx, ALICE), &wide_policy()).err()
    };
    let refused = Some(SignError::Batch(batch_decode::BatchError::BadRevoke));
    assert_eq!(bad(|t| t.input = vec![1u8].into()), refused, "data");
    assert_eq!(bad(|t| t.value = U256::from(1)), refused, "ETH");
    assert_eq!(bad(|t| t.to = BOB), refused, "another target");
    assert_eq!(bad(|t| t.gas_limit = 100_001), refused, "gas");
    assert_eq!(
        bad(|t| t.authorization_list = upgrade(&[]).authorization_list),
        refused,
        "an authorization to the delegator"
    );
    // a revoke approval carrying payments, and a batch approval given revoke bytes
    let tx = revoke_tx(ALICE);
    let with_payments = BatchApproval {
        payments: payments(),
        ..revoke_approval(&tx, ALICE)
    };
    assert_eq!(sign(&with_payments, &wide_policy()).err(), refused);
    let as_batch = BatchApproval {
        kind: BatchKind::Payments,
        ..revoke_approval(&tx, ALICE)
    };
    assert!(sign(&as_batch, &wide_policy()).is_err());
}

// ---- Lane B: the agent's own calls (revoke grants, freeze), exactly the bytes Rust built ------------

mod agent_calls {
    use super::*;
    use crate::signing::grant::{self, GrantError, GrantTerms, Schedule, StoredDelegation};
    use alloy_sol_types::{SolCall, SolValue};

    const SESSION: Address = address!("5e55000000000000000000000000000000000005");

    fn agent_key() -> alloy_signer_local::PrivateKeySigner {
        let phrase = Secret::Mnemonic(zeroize::Zeroizing::new(PHRASE.to_string()));
        sign::agent(&phrase).unwrap()
    }
    /// A period grant (the largest kind: six caveats), signed by the agent.
    fn period_grant(salt: u64) -> StoredDelegation {
        let d = grant::grant(&GrantTerms {
            agent: ALICE,
            session: SESSION,
            payee: BOB,
            asset: Asset::Eth,
            amount: U256::from(MILLI),
            schedule: Schedule::Period {
                duration_s: 300,
                start: 1_800_000_000,
                expiry: 1_800_086_400,
                max_uses: Some(400),
            },
            nonce: U256::ZERO,
            salt: U256::from(salt),
        })
        .unwrap();
        StoredDelegation::new(&d, grant::sign(&d, &agent_key()).unwrap())
    }
    /// The executions inside an `execute(BATCH_MODE, ...)` self-call.
    fn executions(data: &[u8]) -> Vec<(Address, U256, Vec<u8>)> {
        let call = batch_decode::executeCall::abi_decode(data).unwrap();
        assert_eq!(call.mode, batch_decode::BATCH_MODE);
        Vec::<batch_decode::Execution>::abi_decode(&call.executionCalldata)
            .unwrap()
            .into_iter()
            .map(|e| (e.target, e.value, e.callData.to_vec()))
            .collect()
    }

    #[test]
    fn disabling_calls_the_manager_once_per_grant_with_the_stored_grant() {
        let grants = [period_grant(1), period_grant(2)];
        let data = grant::disable_calldata(ALICE, &grants).unwrap();
        let calls = executions(&data);
        assert_eq!(calls.len(), 2);
        for ((target, value, call), g) in calls.iter().zip(&grants) {
            assert_eq!((*target, *value), (grant::DELEGATION_MANAGER, U256::ZERO));
            let decoded = grant::disableDelegationCall::abi_decode(call).unwrap();
            assert_eq!(decoded.delegation.signature, g.signature);
            assert_eq!(decoded.delegation.salt, g.salt);
            assert_eq!(decoded.delegation.delegator, ALICE);
        }
    }

    #[test]
    fn disabling_refuses_nothing_another_delegator_and_more_than_one_transaction_carries() {
        assert_eq!(
            grant::disable_calldata(ALICE, &[]),
            Err(GrantError::NothingToRevoke)
        );
        assert_eq!(
            grant::disable_calldata(BOB, &[period_grant(1)]),
            Err(GrantError::NotAgent)
        );
        // a schedule's most grants (MAX_GRANTS), of the largest kind, always fit
        let max = crate::commands::schedules::MAX_GRANTS as u64;
        let fits: Vec<_> = (0..max).map(period_grant).collect();
        let data = grant::disable_calldata(ALICE, &fits).unwrap();
        assert!(data.len() <= grant::MAX_CALL_DATA, "{} bytes", data.len());
        let too_many: Vec<_> = (0..max + 6).map(period_grant).collect();
        assert_eq!(
            grant::disable_calldata(ALICE, &too_many),
            Err(GrantError::TooLarge)
        );
    }

    #[test]
    fn freezing_is_one_call_bumping_the_agents_nonce_at_the_manager() {
        let calls = executions(&grant::freeze_calldata());
        assert_eq!(calls.len(), 1);
        let (target, value, call) = &calls[0];
        assert_eq!((*target, *value), (grant::NONCE_ENFORCER, U256::ZERO));
        assert_eq!(
            grant::incrementNonceCall::abi_decode(call)
                .unwrap()
                .delegationManager,
            grant::DELEGATION_MANAGER
        );
    }

    fn calls_tx(data: &[u8]) -> TxEip1559 {
        TxEip1559 {
            input: data.to_vec().into(),
            ..plain(&[])
        }
    }
    fn calls_approval(tx: &TxEip1559, data: &[u8]) -> BatchApproval {
        BatchApproval {
            kind: BatchKind::Calls(data.to_vec()),
            ..approval(tx.encoded_for_signing(), tx.signature_hash(), Vec::new())
        }
    }

    #[test]
    fn the_agent_signs_exactly_the_calls_rust_built() {
        let data = grant::freeze_calldata();
        let tx = calls_tx(&data);
        let signed = sign(&calls_approval(&tx, &data), &wide_policy()).unwrap();
        let back = decode::signed_batch(&signed.raw).unwrap();
        assert_eq!(back.sender, ALICE);
        let batch_decode::BatchTx::Plain(t) = back.tx else {
            panic!("a plain self-call")
        };
        assert_eq!(t.input.as_ref(), data.as_slice());
    }

    #[test]
    fn anything_else_is_refused() {
        let data = grant::freeze_calldata();
        let refused = Some(SignError::Batch(batch_decode::BatchError::BadCalls));
        let bad = |change: &dyn Fn(&mut TxEip1559)| {
            let mut tx = calls_tx(&data);
            change(&mut tx);
            sign(&calls_approval(&tx, &data), &wide_policy()).err()
        };
        let other = grant::disable_calldata(ALICE, &[period_grant(1)]).unwrap();
        assert_eq!(
            bad(&|t| t.input = other.clone().into()),
            refused,
            "other calls"
        );
        assert_eq!(bad(&|t| t.input = Default::default()), refused, "no calls");
        assert_eq!(
            bad(&|t| t.gas_limit = batch_decode::MAX_TX_GAS + 1),
            refused,
            "more gas than a transaction may use"
        );
        assert_eq!(
            bad(&|t| t.access_list = vec![Default::default()].into()),
            refused,
            "an access list"
        );
        assert!(
            bad(&|t| t.to = TxKind::Call(BOB)).is_some(),
            "not a self-call"
        );
        assert!(bad(&|t| t.value = U256::from(1)).is_some(), "ETH");
        // an upgrade (type 4) carrying the same calls, and calls with payments attached
        let up = TxEip7702 {
            input: data.clone().into(),
            ..upgrade(&[])
        };
        let as_upgrade = BatchApproval {
            kind: BatchKind::Calls(data.clone()),
            ..approval(up.encoded_for_signing(), up.signature_hash(), Vec::new())
        };
        assert_eq!(sign(&as_upgrade, &wide_policy()).err(), refused);
        let tx = calls_tx(&data);
        let with_payments = BatchApproval {
            payments: payments(),
            ..calls_approval(&tx, &data)
        };
        assert_eq!(sign(&with_payments, &wide_policy()).err(), refused);
        // main's address as the sender: only the agent signs the agent's calls
        let from_main = BatchApproval {
            from: FIRST,
            ..calls_approval(
                &TxEip1559 {
                    to: TxKind::Call(FIRST),
                    ..tx.clone()
                },
                &data,
            )
        };
        assert_eq!(
            sign(&from_main, &wide_policy()).err(),
            Some(SignError::NotAgent)
        );
    }
}

// ---- Anvil: batches land, all or nothing, through the real delegator ---------------------------

/// MetaMask's delegator, byte for byte as deployed on Sepolia (two providers agreed, 2026-11-27).
const DELEGATOR_CODE: &str = include_str!("fixtures/eip7702_delegator_v1_3_0.hex");

struct BatchAnvil(std::process::Child);

impl Drop for BatchAnvil {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

fn batch_anvil() -> (BatchAnvil, impl Fn(&[&str]) -> String) {
    use std::process::{Command, Stdio};
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let rpc = format!("http://127.0.0.1:{port}");
    let node = BatchAnvil(
        Command::new("anvil")
            .args([
                "--chain-id",
                "11155111",
                "--hardfork",
                "prague",
                "--port",
                &port.to_string(),
                "--silent",
            ])
            .stdout(Stdio::null())
            .spawn()
            .expect("anvil on PATH"),
    );
    let cast_rpc = rpc.clone();
    let cast = move |args: &[&str]| -> String {
        let out = Command::new("cast")
            .args(args)
            .args(["--rpc-url", &cast_rpc])
            .output()
            .expect("cast on PATH");
        assert!(
            out.status.success(),
            "cast {}: {}",
            args[0],
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    for _ in 0..50 {
        if Command::new("cast")
            .args(["chain-id", "--rpc-url", &rpc])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    cast(&[
        "rpc",
        "anvil_setCode",
        &DELEGATOR.to_string(),
        DELEGATOR_CODE.trim(),
    ]);
    (node, cast)
}

/// Needs `anvil` and `cast` (Foundry). Run: cargo test signing::batch_tests::anvil -- --ignored
#[test]
#[ignore = "needs anvil and cast on PATH"]
fn anvil_runs_the_first_batch_with_the_upgrade_then_a_plain_batch_an_atomic_failure_and_the_undo() {
    let (_node, cast) = batch_anvil();
    // the agent account starts empty on Anvil: fund it (10 ETH)
    cast(&[
        "rpc",
        "anvil_setBalance",
        &ALICE.to_string(),
        "0x8ac7230489e80000",
    ]);
    const REJECTS: Address = address!("5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e");
    cast(&["rpc", "anvil_setCode", &REJECTS.to_string(), "0x5f5ffd"]); // PUSH0 PUSH0 REVERT: refuses any ETH

    let balance = |a: Address| -> U256 { cast(&["balance", &a.to_string()]).parse().unwrap() };
    let policy = policy_check::Policy {
        max_per_tx_wei: U256::MAX,
        max_fee_per_tx_wei: U256::MAX,
        chains: vec![CHAIN_ID],
    };
    // Builds, signs and publishes one batch; returns the receipt status.
    let run = |payments: Vec<(Address, Step)>, upgrade: bool| -> String {
        let nonce: u64 = cast(&["nonce", &ALICE.to_string()]).parse().unwrap();
        let balances = BTreeMap::from([(Asset::Eth, balance(ALICE))]);
        let (gas_limit, max_fee) = (400_000u64, 50_000_000_000u128);
        let reserve = U256::from(gas_limit) * U256::from(max_fee);
        let rules: Vec<_> = payments.iter().map(|(_, s)| *s).collect();
        let amounts = batch_amounts::compute(&balances, reserve, &rules)
            .unwrap()
            .amounts;
        let calls: Vec<_> = payments
            .iter()
            .zip(&amounts)
            .map(|((to, s), a)| BatchCall {
                to: *to,
                asset: s.asset,
                amount: *a,
            })
            .collect();
        let (unsigned, digest) = if upgrade {
            let tx = TxEip7702 {
                nonce,
                gas_limit,
                max_fee_per_gas: max_fee,
                ..upgrade_tx_for(&calls, nonce)
            };
            (tx.encoded_for_signing(), tx.signature_hash())
        } else {
            let tx = TxEip1559 {
                nonce,
                gas_limit,
                max_fee_per_gas: max_fee,
                ..plain(&calls)
            };
            (tx.encoded_for_signing(), tx.signature_hash())
        };
        let a = BatchApproval {
            unsigned,
            digest,
            from: ALICE,
            expires_at_ms: NOW + APPROVAL_TTL_MS,
            payments,
            balances,
            kind: BatchKind::Payments,
        };
        let signed = sign_batch(&a, &policy, NOW, &key_file(), &profile(), PIN).unwrap();
        cast(&["publish", &format!("0x{}", hex::encode(&signed.raw))]);
        cast(&["receipt", &format!("{:#x}", signed.hash), "status"])
    };

    // 1. The first batch: the upgrade and two payments, the second 70% of what's left after the first.
    let (bob0, eve0) = (balance(BOB), balance(EVE));
    let before = balance(ALICE);
    let status = run(
        vec![
            (BOB, eth_step(Rule::Fixed(U256::from(10 * MILLI)))),
            (EVE, eth_step(Rule::PercentBp(7000))),
        ],
        true,
    );
    assert_eq!(status, "1 (success)");
    assert_eq!(
        cast(&["code", &ALICE.to_string()]),
        format!("0xef0100{}", hex::encode(DELEGATOR))
    );
    assert_eq!(balance(BOB) - bob0, U256::from(10 * MILLI));
    let reserve = U256::from(400_000u64) * U256::from(50_000_000_000u64);
    assert_eq!(
        balance(EVE) - eve0,
        (before - reserve - U256::from(10 * MILLI)) * U256::from(7000) / U256::from(10_000)
    );

    // 2. Already delegated: a plain self-call.
    let carol0 = balance(CAROL);
    assert_eq!(
        run(
            vec![(CAROL, eth_step(Rule::Fixed(U256::from(MILLI))))],
            false
        ),
        "1 (success)"
    );
    assert_eq!(balance(CAROL) - carol0, U256::from(MILLI));

    // 3. All or nothing: the second payment fails, so the first isn't paid either.
    let bob1 = balance(BOB);
    let status = run(
        vec![
            (BOB, eth_step(Rule::Fixed(U256::from(MILLI)))),
            (REJECTS, eth_step(Rule::Fixed(U256::from(MILLI)))),
        ],
        false,
    );
    assert_eq!(status, "0 (failed)");
    assert_eq!(balance(BOB), bob1);

    // 4. Undoing the upgrade: the account has no code again, and the next transfer to it is plain.
    let nonce: u64 = cast(&["nonce", &ALICE.to_string()]).parse().unwrap();
    let mut tx = revoke_tx(ALICE);
    tx.nonce = nonce;
    tx.max_fee_per_gas = 50_000_000_000;
    tx.authorization_list = vec![SignedAuthorization::new_unchecked(
        Authorization {
            chain_id: U256::from(CHAIN_ID),
            address: Address::ZERO,
            nonce: nonce + 1,
        },
        0,
        U256::ZERO,
        U256::ZERO,
    )];
    let signed = sign_batch(
        &revoke_approval(&tx, ALICE),
        &policy,
        NOW,
        &key_file(),
        &profile(),
        PIN,
    )
    .unwrap();
    cast(&["publish", &format!("0x{}", hex::encode(&signed.raw))]);
    assert_eq!(
        cast(&["receipt", &format!("{:#x}", signed.hash), "status"]),
        "1 (success)"
    );
    assert_eq!(cast(&["code", &ALICE.to_string()]), "0x");
}

/// The first batch's transaction for `calls` at `nonce` (authorization for the next nonce, unsigned).
fn upgrade_tx_for(calls: &[BatchCall], nonce: u64) -> TxEip7702 {
    let auth = Authorization {
        chain_id: U256::from(CHAIN_ID),
        address: DELEGATOR,
        nonce: nonce + 1,
    };
    TxEip7702 {
        nonce,
        authorization_list: vec![SignedAuthorization::new_unchecked(
            auth,
            0,
            U256::ZERO,
            U256::ZERO,
        )],
        ..upgrade(calls)
    }
}

// ---- Stealth batches: the payments, then exactly the announcements Rust generated ---------------

mod stealth_batches {
    use super::*;
    use crate::signing::batch_decode::{
        Announcement, BATCH_MODE, Execution, announce_execution, executeCall,
    };
    use crate::signing::stealth::{Keys, generate};
    use alloy_primitives::B256;
    use alloy_primitives::Bytes;
    use alloy_sol_types::{SolCall, SolValue};

    /// Two stealth payments of 0.002 ETH to Bob's meta-address (Bob = the private-key vector).
    fn bob_announcements() -> Vec<Announcement> {
        let bob = Keys::derive(&Secret::PrivateKey(
            crate::signing::sign::parse_private_key(
                "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
            )
            .unwrap(),
        ))
        .unwrap()
        .meta();
        (0..2)
            .map(|_| {
                let g = generate(&bob).unwrap();
                Announcement {
                    stealth: g.address,
                    ephemeral: g.ephemeral,
                    view_tag: g.view_tag,
                }
            })
            .collect()
    }

    fn input(pays: &[Announcement], anns: &[Announcement]) -> Vec<u8> {
        let mut ex: Vec<Execution> = pays
            .iter()
            .map(|a| Execution {
                target: a.stealth,
                value: U256::from(2 * MILLI),
                callData: Bytes::new(),
            })
            .collect();
        ex.extend(anns.iter().map(announce_execution));
        executeCall {
            mode: BATCH_MODE,
            executionCalldata: ex.abi_encode().into(),
        }
        .abi_encode()
    }

    fn stealth_approval(data: Vec<u8>, expected: Vec<Announcement>) -> BatchApproval {
        let mut tx = plain(&[]);
        tx.input = data.into();
        let payments = expected
            .iter()
            .map(|a| (a.stealth, eth_step(Rule::Fixed(U256::from(2 * MILLI)))))
            .collect();
        let mut a = approval(tx.encoded_for_signing(), tx.signature_hash(), payments);
        a.kind = BatchKind::Stealth(expected);
        a
    }

    #[test]
    fn signs_exactly_the_announced_stealth_payments() {
        let anns = bob_announcements();
        let a = stealth_approval(input(&anns, &anns), anns.clone());
        let signed = sign(&a, &wide_policy()).unwrap();
        let back = decode::signed_batch(&signed.raw).unwrap();
        let (pays, announced) = batch_decode::stealth_calls(back.tx.input(), ALICE).unwrap();
        assert_eq!(announced, anns);
        assert_eq!(
            pays.iter().map(|p| p.to).collect::<Vec<_>>(),
            anns.iter().map(|a| a.stealth).collect::<Vec<_>>()
        );
    }

    /// Node (or anything between) changes what is announced: refused before the PIN opens anything.
    #[test]
    fn announcements_other_than_rusts_are_refused() {
        let anns = bob_announcements();
        let mut swapped = anns.clone();
        swapped.swap(0, 1);
        let mut other_key = anns.clone();
        other_key[0].ephemeral = bob_announcements()[0].ephemeral;
        let mut other_tag = anns.clone();
        other_tag[1].view_tag ^= 1;
        for tampered in [swapped, other_key, other_tag] {
            let a = stealth_approval(input(&anns, &tampered), anns.clone());
            assert!(matches!(
                sign(&a, &wide_policy()),
                Err(SignError::Batch(batch_decode::BatchError::BadAnnouncement(
                    _
                )))
            ));
        }
        // the payments go elsewhere while the announcements are Rust's
        let mut elsewhere = anns.clone();
        elsewhere[0].stealth = EVE;
        let a = stealth_approval(input(&elsewhere, &anns), anns.clone());
        assert!(sign(&a, &wide_policy()).is_err());
        // no announcements at all: the payee would never find the payment
        let a = stealth_approval(input(&anns, &[]), anns.clone());
        assert!(sign(&a, &wide_policy()).is_err());
    }

    /// A plain batch can't carry announcements, and a stealth batch is still held to the policy.
    #[test]
    fn plain_batches_never_announce_and_the_policy_still_applies() {
        let anns = bob_announcements();
        let mut a = stealth_approval(input(&anns, &anns), anns.clone());
        a.kind = BatchKind::Payments;
        assert!(sign(&a, &wide_policy()).is_err());
        let tight = policy_check::Policy {
            max_per_tx_wei: U256::from(3 * MILLI),
            ..policy_check::Policy::default()
        };
        let a = stealth_approval(input(&anns, &anns), anns);
        assert!(matches!(sign(&a, &tight), Err(SignError::Policy(_))));
    }

    const ANNOUNCER_CODE: &str = include_str!("fixtures/erc5564_announcer.hex");
    const REGISTRY_CODE: &str = include_str!("fixtures/erc6538_registry.hex");

    /// The whole stealth path on Anvil, with the real Sepolia bytecode of the Announcer, the Registry and
    /// MetaMask's delegator at their real addresses: Bob's main registers his meta-address; Alice's agent
    /// pays two fresh stealth addresses of Bob's in one batch (the upgrade included) with their
    /// announcements; Bob finds exactly those two among the Announcer's logs with his viewing key; Bob
    /// spends one directly to Carol with the key that derives it.
    #[test]
    #[ignore = "needs anvil and cast on PATH"]
    fn anvil_register_pay_scan_and_spend() {
        use crate::signing::gift::{Sweep, sign_sweep};
        use crate::signing::stealth::{
            REGISTRY, Viewer, register_check, registerKeysCall, sign_register,
        };
        use std::process::{Command, Stdio};

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let rpc = format!("http://127.0.0.1:{port}");
        struct Anvil(std::process::Child);
        impl Drop for Anvil {
            fn drop(&mut self) {
                self.0.kill().ok();
                self.0.wait().ok();
            }
        }
        let _node = Anvil(
            Command::new("anvil")
                .args([
                    "--chain-id",
                    "11155111",
                    "--hardfork",
                    "prague",
                    "--port",
                    &port.to_string(),
                    "--silent",
                ])
                .stdout(Stdio::null())
                .spawn()
                .expect("anvil on PATH"),
        );
        let cast = |args: &[&str]| -> String {
            let out = Command::new("cast")
                .args(args)
                .args(["--rpc-url", &rpc])
                .output()
                .expect("cast on PATH");
            assert!(
                out.status.success(),
                "cast {}: {}",
                args[0],
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        for _ in 0..50 {
            if Command::new("cast")
                .args(["chain-id", "--rpc-url", &rpc])
                .output()
                .is_ok_and(|o| o.status.success())
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        for (at, code) in [
            (DELEGATOR, DELEGATOR_CODE),
            (crate::signing::batch_decode::ANNOUNCER, ANNOUNCER_CODE),
            (REGISTRY, REGISTRY_CODE),
        ] {
            cast(&["rpc", "anvil_setCode", &at.to_string(), code.trim()]);
        }
        let ten_eth = "0x8ac7230489e80000";
        let balance = |a: Address| -> U256 { cast(&["balance", &a.to_string()]).parse().unwrap() };
        let nonce = |a: Address| -> u64 { cast(&["nonce", &a.to_string()]).parse().unwrap() };
        let publish = |raw: &[u8], hash: B256| -> String {
            cast(&["publish", &format!("0x{}", hex::encode(raw))]);
            cast(&["receipt", &format!("{hash:#x}"), "status"])
        };

        // Bob: the private-key wallet (its main is the key itself).
        let bob = Secret::PrivateKey(
            crate::signing::sign::parse_private_key(
                "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
            )
            .unwrap(),
        );
        let bob_main = crate::signing::sign::signer(&bob, 0).unwrap();
        let bob_keys = Keys::derive(&bob).unwrap();
        let bob_meta = bob_keys.meta();
        cast(&[
            "rpc",
            "anvil_setBalance",
            &bob_main.address().to_string(),
            ten_eth,
        ]);
        cast(&["rpc", "anvil_setBalance", &ALICE.to_string(), ten_eth]);

        // 1. Bob's main registers his meta-address: exactly registerKeys(1, meta), checked and signed by Rust.
        let reg = TxEip1559 {
            chain_id: CHAIN_ID,
            nonce: nonce(bob_main.address()),
            gas_limit: 150_000,
            max_fee_per_gas: 10_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(REGISTRY),
            value: U256::ZERO,
            access_list: Default::default(),
            input: registerKeysCall {
                schemeId: U256::from(1),
                stealthMetaAddress: bob_meta.to_bytes().to_vec().into(),
            }
            .abi_encode()
            .into(),
        };
        assert!(
            register_check(
                &reg.encoded_for_signing(),
                &bob_meta,
                &policy_check::Policy::default()
            )
            .is_ok()
        );
        let signed = sign_register(
            &reg.encoded_for_signing(),
            &bob_meta,
            bob_main.address(),
            &bob_main,
            &policy_check::Policy::default(),
        )
        .unwrap();
        assert_eq!(publish(&signed.raw, signed.hash), "1 (success)");
        let on_chain = cast(&[
            "call",
            &REGISTRY.to_string(),
            "stealthMetaAddressOf(address,uint256)(bytes)",
            &bob_main.address().to_string(),
            "1",
        ]);
        let read = crate::signing::stealth::MetaAddress::from_bytes(
            &hex::decode(on_chain.trim_start_matches("0x")).unwrap(),
        )
        .unwrap();
        assert_eq!(read, bob_meta);

        // 2. Alice's agent pays two fresh stealth addresses of Bob's, read from the registry, in one batch.
        let anns: Vec<Announcement> = (0..2)
            .map(|_| {
                let g = generate(&read).unwrap();
                Announcement {
                    stealth: g.address,
                    ephemeral: g.ephemeral,
                    view_tag: g.view_tag,
                }
            })
            .collect();
        let n = nonce(ALICE);
        let tx = TxEip7702 {
            nonce: n,
            gas_limit: 400_000,
            max_fee_per_gas: 50_000_000_000,
            input: input(&anns, &anns).into(),
            ..upgrade_tx_for(&[], n)
        };
        let payments = anns
            .iter()
            .map(|a| (a.stealth, eth_step(Rule::Fixed(U256::from(2 * MILLI)))))
            .collect();
        let a = BatchApproval {
            unsigned: tx.encoded_for_signing(),
            digest: tx.signature_hash(),
            from: ALICE,
            expires_at_ms: NOW + APPROVAL_TTL_MS,
            payments,
            balances: BTreeMap::from([(Asset::Eth, balance(ALICE))]),
            kind: BatchKind::Stealth(anns.clone()),
        };
        let policy = policy_check::Policy {
            max_per_tx_wei: U256::MAX,
            max_fee_per_tx_wei: U256::MAX,
            chains: vec![CHAIN_ID],
        };
        let signed = sign_batch(&a, &policy, NOW, &key_file(), &profile(), PIN).unwrap();
        assert_eq!(publish(&signed.raw, signed.hash), "1 (success)");
        for x in &anns {
            assert_eq!(balance(x.stealth), U256::from(2 * MILLI));
        }

        // 3. Bob scans every announcement (nothing in the filter is his) and finds exactly his two.
        let logs: serde_json::Value = serde_json::from_str(&cast(&[
            "logs",
            "--json",
            "--from-block",
            "0",
            "--address",
            &crate::signing::batch_decode::ANNOUNCER.to_string(),
            "Announcement(uint256 indexed,address indexed,address indexed,bytes,bytes)",
        ]))
        .unwrap();
        let viewer = Viewer::new(&*bob_keys.viewing_bytes(), &bob_meta).unwrap();
        let mut found = Vec::new();
        for log in logs.as_array().unwrap() {
            let topics = log["topics"].as_array().unwrap();
            let stealth = Address::from_slice(
                &hex::decode(topics[2].as_str().unwrap().trim_start_matches("0x")).unwrap()[12..],
            );
            let data = hex::decode(log["data"].as_str().unwrap().trim_start_matches("0x")).unwrap();
            let (eph, meta) = <(Bytes, Bytes)>::abi_decode_params(&data).unwrap();
            if viewer.recognises(stealth, &eph, meta[0]) {
                found.push((stealth, eph));
            }
        }
        assert_eq!(
            found.iter().map(|f| f.0).collect::<Vec<_>>(),
            anns.iter().map(|a| a.stealth).collect::<Vec<_>>()
        );
        // Alice's own viewing key finds none of them
        let alice_keys = Keys::derive(&Secret::Mnemonic(zeroize::Zeroizing::new(
            PHRASE.to_string(),
        )))
        .unwrap();
        let alice_viewer = Viewer::new(&*alice_keys.viewing_bytes(), &alice_keys.meta()).unwrap();
        assert!(found.iter().all(|(s, e)| !alice_viewer.recognises(*s, e, 0)
            && (0..=255).all(|t| !alice_viewer.recognises(*s, e, t))));

        // 4. Bob spends the first directly to Carol, with the key that derives exactly that address.
        let (from, eph) = &found[0];
        let key = bob_keys.spending_key(*from, eph).unwrap();
        let held = balance(*from);
        let max_fee: u128 = 10_000_000_000;
        let value = held - U256::from(21_000u64) * U256::from(max_fee);
        let sweep_tx = TxEip1559 {
            chain_id: CHAIN_ID,
            nonce: 0,
            gas_limit: 21_000,
            max_fee_per_gas: max_fee,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(CAROL),
            value,
            access_list: Default::default(),
            input: Default::default(),
        };
        let carol0 = balance(CAROL);
        let signed = sign_sweep(
            &Sweep {
                unsigned: sweep_tx.encoded_for_signing(),
                balance: held,
            },
            *from,
            &key,
            &[CAROL],
            &[CAROL],
            &policy_check::Policy::default(),
        )
        .unwrap();
        assert_eq!(publish(&signed.raw, signed.hash), "1 (success)");
        assert_eq!(balance(CAROL) - carol0, value);
    }
}

mod atomic_swaps {
    use super::atomic_swap::{Terms, WETH, check_terms};
    use super::batch_decode::{BATCH_MODE, BatchError, Execution, executeCall};
    use super::swap_check::{
        ExactInputParams, ExactInputSingleParams, ROUTER_SELF, approveCall, exactInputCall,
        exactInputSingleCall, multicallCall, strict, swapExactTokensForETHCall,
        swapExactTokensForTokensCall, unwrapWETH9Call,
    };
    use super::*;
    use alloy_primitives::{Bytes, aliases::U24};
    use alloy_sol_types::{SolCall, SolValue};
    use review::{context::LocalContext, model::ReviewKind};

    // Listed in backend/src/swap/sepolia.json.
    const USDC: Address = address!("1c7D4B196Cb0C7B01d743fbc6116a902379C7238");
    const DAI: Address = address!("FF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357");
    const LINK: Address = address!("779877A7B0D9E8603169DdbD7836e478b4624789");
    /// Uniswap V3 SwapRouter02, Uniswap V2 Router02, and PancakeSwap V3 (not an atomic venue yet).
    const ROUTER: Address = address!("3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E");
    const V2_ROUTER: Address = address!("eE567Fe1712Faf6149d80dA1E6934E354124CfE3");
    const PANCAKE: Address = address!("1b81D678ffb9C0263b24A97847620C99d213eB14");
    const DAI_UNIT: u64 = 1_000_000_000_000_000_000;

    fn terms(token_out: Address) -> Terms {
        Terms {
            token_in: USDC,
            token_out,
            amount_in: U256::from(2_000_000),
            min_out: U256::from(MILLI),
        }
    }

    fn dai_terms(token_out: Address) -> Terms {
        Terms {
            token_in: DAI,
            token_out,
            amount_in: U256::from(2 * DAI_UNIT),
            min_out: U256::from(1_000_000),
        }
    }

    fn allowance_on(token: Address, spender: Address, amount: U256) -> Execution {
        Execution {
            target: token,
            value: U256::ZERO,
            callData: approveCall { spender, amount }.abi_encode().into(),
        }
    }

    fn allowance(spender: Address, amount: U256) -> Execution {
        allowance_on(USDC, spender, amount)
    }

    /// approve exactly, `call` on `router`, clear.
    fn around(terms: Terms, router: Address, call: Bytes) -> Vec<Execution> {
        vec![
            allowance_on(terms.token_in, router, terms.amount_in),
            Execution {
                target: router,
                value: U256::ZERO,
                callData: call,
            },
            allowance_on(terms.token_in, router, U256::ZERO),
        ]
    }

    fn packed(path: &[Address], fees: &[u32]) -> Bytes {
        let mut out = path[0].to_vec();
        for (fee, token) in fees.iter().zip(&path[1..]) {
            out.extend_from_slice(&fee.to_be_bytes()[1..]);
            out.extend_from_slice(token.as_slice());
        }
        out.into()
    }

    /// SwapRouter02 `multicall(deadline, [exactInput, unwrapWETH9 for ETH])` over `path`.
    fn v3_multi(terms: Terms, path: &[Address], fees: &[u32], to: Address, deadline: u64) -> Bytes {
        let native = terms.token_out == Address::ZERO;
        let mut calls: Vec<Bytes> = vec![
            exactInputCall {
                params: ExactInputParams {
                    path: packed(path, fees),
                    recipient: if native { ROUTER_SELF } else { to },
                    amountIn: terms.amount_in,
                    amountOutMinimum: terms.min_out,
                },
            }
            .abi_encode()
            .into(),
        ];
        if native {
            calls.push(
                unwrapWETH9Call {
                    amountMinimum: terms.min_out,
                    recipient: to,
                }
                .abi_encode()
                .into(),
            );
        }
        multicallCall {
            deadline: U256::from(deadline),
            data: calls,
        }
        .abi_encode()
        .into()
    }

    /// Router02 `swapExactTokensForTokens`, or `swapExactTokensForETH` for ETH output.
    fn v2(terms: Terms, path: &[Address], to: Address, deadline: u64) -> Bytes {
        let (path, deadline) = (path.to_vec(), U256::from(deadline));
        if terms.token_out == Address::ZERO {
            swapExactTokensForETHCall {
                amountIn: terms.amount_in,
                amountOutMin: terms.min_out,
                path,
                to,
                deadline,
            }
            .abi_encode()
            .into()
        } else {
            swapExactTokensForTokensCall {
                amountIn: terms.amount_in,
                amountOutMin: terms.min_out,
                path,
                to,
                deadline,
            }
            .abi_encode()
            .into()
        }
    }

    fn executions(terms: Terms, output_to: Address, deadline: u64) -> Vec<Execution> {
        let native = terms.token_out == Address::ZERO;
        let inner = exactInputSingleCall {
            params: ExactInputSingleParams {
                tokenIn: terms.token_in,
                tokenOut: if native { WETH } else { terms.token_out },
                fee: U24::from(500),
                recipient: if native { ROUTER_SELF } else { output_to },
                amountIn: terms.amount_in,
                amountOutMinimum: terms.min_out,
                sqrtPriceLimitX96: Default::default(),
            },
        };
        let mut calls = vec![inner.abi_encode().into()];
        if native {
            calls.push(
                unwrapWETH9Call {
                    amountMinimum: terms.min_out,
                    recipient: output_to,
                }
                .abi_encode()
                .into(),
            );
        }
        let call = multicallCall {
            deadline: U256::from(deadline),
            data: calls,
        }
        .abi_encode()
        .into();
        around(terms, ROUTER, call)
    }

    fn calldata(executions: Vec<Execution>) -> Bytes {
        executeCall {
            mode: BATCH_MODE,
            executionCalldata: executions.abi_encode().into(),
        }
        .abi_encode()
        .into()
    }

    fn swap_approval(
        terms: Terms,
        executions: Vec<Execution>,
        upgrade_agent: bool,
    ) -> BatchApproval {
        swap_approval_at_nonce(terms, executions, upgrade_agent, 7)
    }

    fn swap_approval_at_nonce(
        terms: Terms,
        executions: Vec<Execution>,
        upgrade_agent: bool,
        nonce: u64,
    ) -> BatchApproval {
        let data = calldata(executions);
        let (unsigned, digest) = if upgrade_agent {
            let mut tx = upgrade_tx_for(&worked_calls(), nonce);
            tx.input = data;
            (tx.encoded_for_signing(), tx.signature_hash())
        } else {
            let mut tx = plain(&worked_calls());
            tx.nonce = nonce;
            tx.input = data;
            (tx.encoded_for_signing(), tx.signature_hash())
        };
        let mut a = approval(unsigned, digest, vec![]);
        a.kind = BatchKind::Swap(terms);
        a
    }

    #[test]
    fn atomic_swap_signs_only_the_reviewed_swap_and_zero_allowance_cleanup() {
        let terms = terms(WETH);
        let mut calls = executions(terms, ALICE, NOW / 1000 + 120);
        let signed = sign(&swap_approval(terms, calls.clone(), false), &wide_policy()).unwrap();
        assert_eq!(decode::signed_batch(&signed.raw).unwrap().sender, ALICE);
        calls[2] = allowance(ROUTER, U256::from(1));
        assert_eq!(
            sign(&swap_approval(terms, calls.clone(), false), &wide_policy()).err(),
            Some(SignError::Batch(BatchError::BadSwap)),
        );
        calls.pop();
        assert_eq!(
            sign(&swap_approval(terms, calls, false), &wide_policy()).err(),
            Some(SignError::Batch(BatchError::BadSwap)),
        );
    }

    #[test]
    fn atomic_swap_eth_output_review_discloses_delegation_that_can_survive_a_revert() {
        let terms = terms(Address::ZERO);
        let now = crate::scheduler::now_ms() as u64;
        let calls = executions(terms, ALICE, now / 1000 + 120);
        let mut prepared = swap_approval(terms, calls, true);
        prepared.expires_at_ms = now + 60_000;
        let review =
            review::review_batch_tx(&prepared, &wide_policy(), &LocalContext::default(), None)
                .unwrap();
        assert!(review.signable);
        assert_eq!(review.kind, ReviewKind::Swap);
        assert!(review.sentence.text.contains("at least 0.001 ETH"));
        assert!(review.os_prompt.contains("delegate your agent account"));
        assert!(
            review
                .context
                .notes
                .iter()
                .any(|n| n.contains("can remain if the swap reverts"))
        );
        let signed =
            sign_batch(&prepared, &wide_policy(), now, &key_file(), &profile(), PIN).unwrap();
        let decoded = decode::signed_batch(&signed.raw).unwrap();
        assert_eq!(decoded.sender, ALICE);
        assert_eq!(decoded.authority, Some(ALICE));
    }

    #[test]
    fn atomic_swap_rejects_changed_terms_or_router_calls_with_a_matching_digest() {
        let terms = terms(Address::ZERO);
        let deadline = NOW / 1000 + 120;
        let calls = executions(terms, ALICE, deadline);
        let mut wrong_approval = calls.clone();
        wrong_approval[0] = allowance(BOB, terms.amount_in);
        let mut wrong_router = calls.clone();
        wrong_router[1].target = BOB;
        let mut wrong_unwrap = calls.clone();
        let mut router = strict::<multicallCall>(&wrong_unwrap[1].callData).unwrap();
        router.data[1] = unwrapWETH9Call {
            amountMinimum: terms.min_out - U256::from(1),
            recipient: ALICE,
        }
        .abi_encode()
        .into();
        wrong_unwrap[1].callData = router.abi_encode().into();
        for wrong in [
            wrong_approval,
            wrong_router,
            wrong_unwrap,
            executions(terms, BOB, deadline),
            executions(
                Terms {
                    min_out: terms.min_out - U256::from(1),
                    ..terms
                },
                ALICE,
                deadline,
            ),
            executions(
                Terms {
                    amount_in: terms.amount_in + U256::from(1),
                    ..terms
                },
                ALICE,
                deadline,
            ),
        ] {
            assert_eq!(
                sign(&swap_approval(terms, wrong, false), &wide_policy()).err(),
                Some(SignError::Batch(BatchError::BadSwap)),
            );
        }
        assert_eq!(
            sign(
                &swap_approval(terms, executions(terms, ALICE, NOW / 1000), false),
                &wide_policy()
            )
            .err(),
            Some(SignError::Batch(BatchError::SwapDeadline)),
        );
        let over_limit = Terms {
            amount_in: U256::from(10_000_000_001u64),
            ..terms
        };
        assert_eq!(
            sign(
                &swap_approval(over_limit, executions(over_limit, ALICE, deadline), false),
                &wide_policy()
            )
            .err(),
            Some(SignError::Batch(BatchError::SwapAmountLimit)),
        );
    }
    fn signs(terms: Terms, calls: Vec<Execution>) -> Result<Signed, SignError> {
        sign(&swap_approval(terms, calls, false), &wide_policy())
    }

    #[test]
    fn atomic_swap_signs_any_listed_pair_on_v2_and_two_hop_v3() {
        let deadline = NOW / 1000 + 120;
        let dai_usdc = dai_terms(USDC);
        let dai_eth = dai_terms(Address::ZERO);
        for (terms, calls) in [
            (
                dai_usdc,
                around(
                    dai_usdc,
                    V2_ROUTER,
                    v2(dai_usdc, &[DAI, USDC], ALICE, deadline),
                ),
            ),
            (
                dai_eth,
                around(
                    dai_eth,
                    V2_ROUTER,
                    v2(dai_eth, &[DAI, WETH], ALICE, deadline),
                ),
            ),
            (
                dai_usdc,
                around(
                    dai_usdc,
                    ROUTER,
                    v3_multi(dai_usdc, &[DAI, WETH, USDC], &[3000, 500], ALICE, deadline),
                ),
            ),
            (
                dai_eth,
                around(
                    dai_eth,
                    ROUTER,
                    v3_multi(dai_eth, &[DAI, USDC, WETH], &[500, 3000], ALICE, deadline),
                ),
            ),
        ] {
            let signed = signs(terms, calls).unwrap();
            assert_eq!(decode::signed_batch(&signed.raw).unwrap().sender, ALICE);
        }
    }

    #[test]
    fn atomic_swap_refuses_routes_that_differ_from_the_request() {
        let deadline = NOW / 1000 + 120;
        let t = dai_terms(USDC);
        let multi = |path: &[Address], fees: &[u32]| {
            around(t, ROUTER, v3_multi(t, path, fees, ALICE, deadline))
        };
        let unlisted = address!("0000000000000000000000000000000000000bad");
        let mut extra = multi(&[DAI, WETH, USDC], &[3000, 500]);
        extra.push(allowance_on(DAI, ROUTER, U256::ZERO));
        let mut reordered = multi(&[DAI, WETH, USDC], &[3000, 500]);
        reordered.swap(0, 2);
        let mut approves_output = multi(&[DAI, WETH, USDC], &[3000, 500]);
        approves_output[0] = allowance_on(USDC, ROUTER, t.amount_in);
        let single_fee = |fee: u32| {
            let call = exactInputSingleCall {
                params: ExactInputSingleParams {
                    tokenIn: DAI,
                    tokenOut: USDC,
                    fee: U24::from(fee),
                    recipient: ALICE,
                    amountIn: t.amount_in,
                    amountOutMinimum: t.min_out,
                    sqrtPriceLimitX96: Default::default(),
                },
            };
            let call = multicallCall {
                deadline: U256::from(deadline),
                data: vec![call.abi_encode().into()],
            };
            around(t, ROUTER, call.abi_encode().into())
        };
        let cases: Vec<(&str, Vec<Execution>)> = vec![
            (
                "route starts at another token",
                multi(&[USDC, WETH, USDC], &[500, 500]),
            ),
            (
                "route ends at another token",
                multi(&[DAI, WETH, LINK], &[3000, 3000]),
            ),
            (
                "unlisted intermediate",
                multi(&[DAI, unlisted, USDC], &[3000, 500]),
            ),
            (
                "three hops",
                multi(&[DAI, WETH, LINK, USDC], &[3000, 3000, 3000]),
            ),
            ("repeated token", multi(&[DAI, DAI, USDC], &[3000, 500])),
            (
                "hop fee not allowed",
                multi(&[DAI, WETH, USDC], &[100, 500]),
            ),
            ("single fee not allowed", single_fee(2500)),
            (
                "router not an atomic venue",
                around(
                    t,
                    PANCAKE,
                    v3_multi(t, &[DAI, USDC], &[500], ALICE, deadline),
                ),
            ),
            (
                "v2 to someone else",
                around(t, V2_ROUTER, v2(t, &[DAI, USDC], BOB, deadline)),
            ),
            (
                "v2 sells more",
                around(
                    t,
                    V2_ROUTER,
                    v2(
                        Terms {
                            amount_in: t.amount_in + U256::from(1),
                            ..t
                        },
                        &[DAI, USDC],
                        ALICE,
                        deadline,
                    ),
                ),
            ),
            (
                "v2 accepts less",
                around(
                    t,
                    V2_ROUTER,
                    v2(
                        Terms {
                            min_out: t.min_out - U256::from(1),
                            ..t
                        },
                        &[DAI, USDC],
                        ALICE,
                        deadline,
                    ),
                ),
            ),
            (
                "v2 tokens call for an ETH output",
                around(
                    dai_terms(Address::ZERO),
                    V2_ROUTER,
                    v2(t, &[DAI, WETH], ALICE, deadline),
                ),
            ),
            ("extra call", extra),
            ("reordered calls", reordered),
            ("approves the output token", approves_output),
        ];
        for (case, calls) in cases {
            let terms = if case == "v2 tokens call for an ETH output" {
                dai_terms(Address::ZERO)
            } else {
                t
            };
            assert_eq!(
                signs(terms, calls).err(),
                Some(SignError::Batch(BatchError::BadSwap)),
                "{case}"
            );
        }
        assert_eq!(
            signs(
                t,
                around(t, V2_ROUTER, v2(t, &[DAI, USDC], ALICE, NOW / 1000))
            )
            .err(),
            Some(SignError::Batch(BatchError::SwapDeadline)),
        );
    }

    #[test]
    fn atomic_swap_terms_need_two_listed_tokens_and_at_most_10000_dollars() {
        let ok = dai_terms(USDC);
        check_terms(&ok).unwrap();
        for (case, terms, error) in [
            (
                "ETH input",
                Terms {
                    token_in: Address::ZERO,
                    ..ok
                },
                BatchError::BadSwap,
            ),
            (
                "unlisted input",
                Terms {
                    token_in: address!("0000000000000000000000000000000000000bad"),
                    ..ok
                },
                BatchError::BadSwap,
            ),
            (
                "unlisted output",
                Terms {
                    token_out: address!("0000000000000000000000000000000000000bad"),
                    ..ok
                },
                BatchError::BadSwap,
            ),
            (
                "same token",
                Terms {
                    token_out: DAI,
                    ..ok
                },
                BatchError::BadSwap,
            ),
            (
                "WETH to ETH",
                Terms {
                    token_in: WETH,
                    token_out: Address::ZERO,
                    ..ok
                },
                BatchError::BadSwap,
            ),
            (
                "nothing sold",
                Terms {
                    amount_in: U256::ZERO,
                    ..ok
                },
                BatchError::SwapAmountLimit,
            ),
            (
                "over $10,000",
                Terms {
                    amount_in: U256::from(10_001u64) * U256::from(DAI_UNIT),
                    ..ok
                },
                BatchError::SwapAmountLimit,
            ),
        ] {
            assert_eq!(check_terms(&terms), Err(error), "{case}");
        }
        check_terms(&Terms {
            amount_in: U256::from(10_000u64) * U256::from(DAI_UNIT),
            ..ok
        })
        .unwrap();
    }

    #[test]
    fn atomic_swap_terms_stop_at_each_tokens_reviewed_raw_ceiling() {
        let pins: serde_json::Value =
            serde_json::from_str(include_str!("../../../../backend/src/swap/atomicPins.json"))
                .unwrap();
        let tokens = pins["tokens"].as_array().unwrap();
        assert!(tokens.len() >= 12, "every listed ERC-20 is pinned");
        for pin in tokens {
            let token: Address = pin["address"].as_str().unwrap().parse().unwrap();
            let max = U256::from_str_radix(pin["maxRaw"].as_str().unwrap(), 10).unwrap();
            let out = if token == USDC { DAI } else { USDC };
            let at = |amount_in| Terms {
                token_in: token,
                token_out: out,
                amount_in,
                min_out: U256::from(1u8),
            };
            let name = pin["name"].as_str().unwrap();
            check_terms(&at(max)).unwrap_or_else(|e| panic!("{name} at its ceiling: {e}"));
            assert_eq!(
                check_terms(&at(max + U256::from(1u8))),
                Err(BatchError::SwapAmountLimit),
                "{name} above its ceiling"
            );
        }
    }

    #[test]
    fn atomic_swap_policy_caps_the_input_token_not_usdc() {
        let t = dai_terms(USDC);
        let calls = around(t, V2_ROUTER, v2(t, &[DAI, USDC], ALICE, NOW / 1000 + 120));
        // 0.0001 ETH at the list's $3,000 is $0.30: 2 DAI is over it, whatever USDC would allow
        let tight = policy_check::Policy {
            max_per_tx_wei: U256::from(MILLI / 10),
            ..wide_policy()
        };
        assert!(matches!(
            sign(&swap_approval(t, calls, false), &tight),
            Err(SignError::Policy(_))
        ));
    }

    #[test]
    fn atomic_swap_review_names_the_tokens_venue_and_route() {
        let t = dai_terms(Address::ZERO);
        let now = crate::scheduler::now_ms() as u64;
        let calls = around(
            t,
            ROUTER,
            v3_multi(t, &[DAI, USDC, WETH], &[500, 3000], ALICE, now / 1000 + 120),
        );
        let mut prepared = swap_approval(t, calls, false);
        prepared.expires_at_ms = now + 60_000;
        let review =
            review::review_batch_tx(&prepared, &wide_policy(), &LocalContext::default(), None)
                .unwrap();
        assert!(review.signable);
        assert!(
            review
                .sentence
                .text
                .contains("Swap up to 2 DAI for at least"),
            "{}",
            review.sentence.text
        );
        assert!(review.sentence.text.contains(" ETH"));
        let field = |label: &str| {
            review
                .details
                .fields
                .iter()
                .find(|f| f.label == label)
                .map(|f| f.value.clone())
        };
        assert_eq!(field("Route").as_deref(), Some("DAI → USDC → WETH"));
        assert_eq!(field("Allowance after swap").as_deref(), Some("0 DAI"));
    }

    /// Runs the real Sepolia delegator against local token and router fixtures, with no remote RPC.
    #[test]
    #[ignore = "needs anvil and cast on PATH"]
    fn anvil_atomic_swap_reverts_then_settles_weth_and_native_eth_with_zero_allowance() {
        let (_node, cast) = batch_anvil();
        let agent = ALICE.to_string();
        let usdc = USDC.to_string();
        let weth = WETH.to_string();
        let router = ROUTER.to_string();
        let token_code = include_str!("fixtures/atomic_swap_token.hex").trim();
        let router_code = include_str!("fixtures/atomic_swap_router.hex").trim();
        for (addr, code) in [
            (&usdc, token_code),
            (&weth, token_code),
            (&router, router_code),
        ] {
            cast(&["rpc", "anvil_setCode", addr, code]);
        }
        for addr in [&agent, &weth] {
            cast(&["rpc", "anvil_setBalance", addr, "0x8ac7230489e80000"]);
        }
        cast(&[
            "send",
            "--unlocked",
            "--from",
            &FIRST.to_string(),
            &usdc,
            "mint(address,uint256)",
            &agent,
            "10000000",
        ]);

        let call_uint = |args: &[&str]| -> U256 {
            let raw = cast(args);
            raw.split_whitespace().next().unwrap().parse().unwrap()
        };
        let token_balance =
            |token: &str| call_uint(&["call", token, "balanceOf(address)(uint256)", &agent]);
        let allowance = || {
            call_uint(&[
                "call",
                &usdc,
                "allowance(address,address)(uint256)",
                &agent,
                &router,
            ])
        };
        let run = |terms: Terms, upgrade: bool| -> serde_json::Value {
            let nonce = cast(&["nonce", &agent]).parse().unwrap();
            let now = crate::scheduler::now_ms() as u64;
            let calls = executions(terms, ALICE, now / 1000 + 120);
            let mut approval = swap_approval_at_nonce(terms, calls, upgrade, nonce);
            approval.expires_at_ms = now + APPROVAL_TTL_MS;
            let signed =
                sign_batch(&approval, &wide_policy(), now, &key_file(), &profile(), PIN).unwrap();
            cast(&["publish", &format!("0x{}", hex::encode(&signed.raw))]);
            serde_json::from_str(&cast(&[
                "rpc",
                "eth_getTransactionReceipt",
                &format!("{:#x}", signed.hash),
            ]))
            .unwrap()
        };

        let failed = run(
            Terms {
                min_out: U256::from(MILLI + 1),
                ..terms(WETH)
            },
            true,
        );
        assert_eq!(failed["status"], "0x0");
        assert_eq!(token_balance(&usdc), U256::from(10_000_000));
        assert_eq!(token_balance(&weth), U256::ZERO);
        assert_eq!(allowance(), U256::ZERO);
        assert_eq!(
            cast(&["code", &agent]),
            format!("0xef0100{}", hex::encode(DELEGATOR))
        );

        let weth_trade = run(terms(WETH), false);
        assert_eq!(weth_trade["status"], "0x1");
        assert_eq!(token_balance(&usdc), U256::from(8_000_001));
        assert_eq!(token_balance(&weth), U256::from(MILLI));
        assert_eq!(allowance(), U256::ZERO);

        let native_before = call_uint(&["balance", &agent]);
        let native_trade = run(terms(Address::ZERO), false);
        assert_eq!(native_trade["status"], "0x1");
        assert_eq!(token_balance(&usdc), U256::from(6_000_002));
        assert_eq!(token_balance(&weth), U256::from(MILLI));
        assert_eq!(allowance(), U256::ZERO);
        let gas_used: U256 = native_trade["gasUsed"].as_str().unwrap().parse().unwrap();
        let price: U256 = native_trade["effectiveGasPrice"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            call_uint(&["balance", &agent]) + gas_used * price,
            native_before + U256::from(MILLI)
        );
    }
}

/// SG-07: a batch's token legs count against the limit too, in ETH at the list's rates: 100 USDC
/// (about 0.033 ETH) and 0.004 ETH is over a 0.01 ETH limit, though the ETH alone is under it.
#[test]
fn token_legs_count_against_the_limit() {
    let usdc: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
        .parse()
        .expect("a valid address literal");
    let hundred_usdc = U256::from(100_000_000u64);
    let pays = vec![
        (BOB, eth_step(Rule::Fixed(U256::from(4 * MILLI)))),
        (
            EVE,
            Step {
                asset: Asset::Token(usdc),
                rule: Rule::Fixed(hundred_usdc),
            },
        ),
    ];
    let c = vec![
        BatchCall {
            to: BOB,
            asset: Asset::Eth,
            amount: U256::from(4 * MILLI),
        },
        BatchCall {
            to: EVE,
            asset: Asset::Token(usdc),
            amount: hundred_usdc,
        },
    ];
    let tx = plain(&c);
    let a = BatchApproval {
        balances: BTreeMap::from([
            (Asset::Eth, U256::from(100 * MILLI)),
            (Asset::Token(usdc), U256::from(500_000_000u64)),
        ]),
        ..approval(tx.encoded_for_signing(), tx.signature_hash(), pays)
    };
    let ten_milli = policy_check::Policy {
        max_per_tx_wei: U256::from(10 * MILLI),
        ..policy_check::Policy::default()
    };
    assert!(matches!(
        sign(&a, &ten_milli),
        Err(SignError::Policy(
            policy_check::PolicyError::BatchOverLimit { .. }
        ))
    ));
    assert!(sign(&a, &wide_policy()).is_ok());
}
