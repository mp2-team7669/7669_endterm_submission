// @pipeline sign
//! Lane B grants: ERC-7710 delegations from the agent account, built and signed only here, from a
//! schedule's resolved terms (never from caveats or typed data handed in). MetaMask delegation
//! framework v1.3.0, pinned by address and code hash (research/scopes/21-lane-b-plan.md).
//!
//! A grant lets one session key make exactly one payment (this payee, this amount) per period, or
//! once inside a date window, until it expires, while the agent's nonce at the DelegationManager is
//! unchanged. The kill-switch lets main bump that nonce, which freezes every grant.
use alloy_primitives::{Address, B256, Bytes, U256, address, b256};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::{Eip712Domain, SolCall, SolStruct, eip712_domain, sol};

use super::CHAIN_ID;
use super::batch_amounts::Asset;
use super::sign::KeyError;

pub const DELEGATION_MANAGER: Address = address!("db9B1e94B5b69Df7e401DDbedE43491141047dB3");
pub const NONCE_ENFORCER: Address = address!("DE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f");
pub const EXACT_EXECUTION_ENFORCER: Address = address!("146713078D39eCC1F5338309c28405ccf85Abfbb");
pub const NATIVE_PERIOD_ENFORCER: Address = address!("9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9");
pub const ERC20_PERIOD_ENFORCER: Address = address!("474e3Ae7E169e940607cC624Da8A15Eb120139aB");
pub const TIMESTAMP_ENFORCER: Address = address!("1046bb45C8d673d4ea75321280DB34899413c069");
pub const REDEEMER_ENFORCER: Address = address!("E144b0b2618071B4E56f746313528a669c7E65c5");
pub const LIMITED_CALLS_ENFORCER: Address = address!("04658B29F6b82ed55274221a06Fc97D318E25416");

/// Every contract a grant relies on, with keccak256 of its runtime code on Sepolia (two providers
/// agreed, 2026-11-28). Checked before granting or redeeming.
pub const PINS: [(&str, Address, B256); 9] = [
    (
        "DelegationManager",
        DELEGATION_MANAGER,
        b256!("49c7f94924ffb53300b7e8ee613814d5ba587fd886177f1e72b3203bf17da673"),
    ),
    (
        "EIP7702StatelessDeleGator",
        super::batch_decode::DELEGATOR,
        b256!("9270f73d98e7ed6978677bf0550038289efd510e67e700d024502d62510fc1e4"),
    ),
    (
        "NonceEnforcer",
        NONCE_ENFORCER,
        b256!("7bbb80e3cd46e4a1cee4c2cbf712f6de0aa06f9bce616c39e1358210ee023ad8"),
    ),
    (
        "ExactExecutionEnforcer",
        EXACT_EXECUTION_ENFORCER,
        b256!("d695eefffb5a4da6d7db7dbae12d3a85dff43d9b274b1217ad1498d73539dc5e"),
    ),
    (
        "NativeTokenPeriodTransferEnforcer",
        NATIVE_PERIOD_ENFORCER,
        b256!("a7154b218ef65120a6573b9785074631478a2c08e0a9efd9a8f6e103fc84bb0f"),
    ),
    (
        "ERC20PeriodTransferEnforcer",
        ERC20_PERIOD_ENFORCER,
        b256!("d9a721435a13aaa562f7e6c7f7d062170a725ffdb7dd7c1e30798194ee9e186c"),
    ),
    (
        "TimestampEnforcer",
        TIMESTAMP_ENFORCER,
        b256!("1da353833766081398664c131a50988f6f7190d6a1a974f497607b974705900c"),
    ),
    (
        "RedeemerEnforcer",
        REDEEMER_ENFORCER,
        b256!("0acea3889e6bab48774ee99ed9ada1b91875bde5a15976330063e91998e84228"),
    ),
    (
        "LimitedCallsEnforcer",
        LIMITED_CALLS_ENFORCER,
        b256!("3a07a1b31d8f8f29cde4260f88fc5011e003e4bdbd519c8274fc7092d2356468"),
    ),
];

/// The pinned contracts' addresses, for the backend to report their code hashes.
pub fn pinned_addresses() -> Vec<String> {
    PINS.iter().map(|(_, a, _)| a.to_checksum(None)).collect()
}

/// Checks the backend's report on the delegation framework (verified reads): the DelegationManager
/// isn't paused, and every pinned contract runs exactly the pinned code. The text is shown to the user.
pub fn check_framework(report: &serde_json::Value) -> Result<(), String> {
    for (name, address, hash) in PINS {
        let reported = report
            .get("codeHashes")
            .and_then(|h| h.get(address.to_checksum(None)))
            .and_then(serde_json::Value::as_str)
            .and_then(|h| h.parse::<B256>().ok());
        if reported != Some(hash) {
            return Err(format!(
                "{name} at {address} doesn't run the pinned code, so no grant is used. Nothing was sent."
            ));
        }
    }
    if report.get("paused").and_then(serde_json::Value::as_bool) != Some(false) {
        return Err(
            "Scheduled payments are paused by the delegation framework (MetaMask's DelegationManager). Nothing was sent."
                .into(),
        );
    }
    Ok(())
}

/// A root grant (no parent delegation).
pub const ROOT_AUTHORITY: B256 = B256::repeat_byte(0xff);
/// The shortest period a grant may have (5 minutes, for a live demo on Sepolia).
pub const MIN_PERIOD_S: u64 = 300;

sol! {
    /// What is signed (EIP-712); a caveat's `args` and the signature are not part of it.
    #[derive(Debug, PartialEq, Eq)]
    struct Caveat { address enforcer; bytes terms; }
    #[derive(Debug, PartialEq, Eq)]
    struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; }
    function incrementNonce(address delegationManager);
    function transfer(address to, uint256 amount) returns (bool);
    /// As the DelegationManager decodes it: with each caveat's args and the signature.
    struct FullCaveat { address enforcer; bytes terms; bytes args; }
    struct SignedDelegation { address delegate; address delegator; bytes32 authority; FullCaveat[] caveats; uint256 salt; bytes signature; }
    function redeemDelegations(bytes[] permissionContexts, bytes32[] modes, bytes[] executionCallDatas);
    function disableDelegation(SignedDelegation delegation);
}

/// ERC-7579 mode: single call, revert on failure (the only mode our enforcers accept).
pub const SINGLE_DEFAULT_MODE: B256 = B256::ZERO;

/// A signed grant as stored (schema v7 `schedule_grants.delegation`, `kill_switches.delegation`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredDelegation {
    pub delegate: Address,
    pub delegator: Address,
    pub authority: B256,
    pub caveats: Vec<StoredCaveat>,
    pub salt: U256,
    pub signature: Bytes,
}
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredCaveat {
    pub enforcer: Address,
    pub terms: Bytes,
}

impl StoredDelegation {
    pub fn new(d: &Delegation, signature: Bytes) -> Self {
        Self {
            delegate: d.delegate,
            delegator: d.delegator,
            authority: d.authority,
            caveats: d
                .caveats
                .iter()
                .map(|c| StoredCaveat {
                    enforcer: c.enforcer,
                    terms: c.terms.clone(),
                })
                .collect(),
            salt: d.salt,
            signature,
        }
    }
    pub fn delegation(&self) -> Delegation {
        Delegation {
            delegate: self.delegate,
            delegator: self.delegator,
            authority: self.authority,
            caveats: self
                .caveats
                .iter()
                .map(|c| Caveat {
                    enforcer: c.enforcer,
                    terms: c.terms.clone(),
                })
                .collect(),
            salt: self.salt,
        }
    }
    /// The one call the grant allows: its exact-execution caveat (target, value, calldata). None if
    /// it has no such caveat, which a grant from `grant()` or `kill_switch()` always has.
    pub fn execution(&self) -> Option<(Address, U256, Bytes)> {
        let terms = &self
            .caveats
            .iter()
            .find(|c| c.enforcer == EXACT_EXECUTION_ENFORCER)?
            .terms;
        if terms.len() < 52 {
            return None;
        }
        Some((
            Address::from_slice(&terms[..20]),
            U256::from_be_slice(&terms[20..52]),
            Bytes::copy_from_slice(&terms[52..]),
        ))
    }
    /// `redeemDelegations` calldata for the grant's own exact call (empty args on every caveat), the
    /// only redemption the session key (or main, for the kill-switch) signs.
    pub fn redemption_calldata(&self) -> Option<Vec<u8>> {
        let (target, value, data) = self.execution()?;
        let full = self.signed();
        let context = alloy_sol_types::SolValue::abi_encode(&vec![full]);
        Some(
            redeemDelegationsCall {
                permissionContexts: vec![context.into()],
                modes: vec![SINGLE_DEFAULT_MODE],
                executionCallDatas: vec![single(target, value, &data).into()],
            }
            .abi_encode(),
        )
    }
    /// As the DelegationManager decodes it: every caveat with empty args, and the signature.
    fn signed(&self) -> SignedDelegation {
        SignedDelegation {
            delegate: self.delegate,
            delegator: self.delegator,
            authority: self.authority,
            caveats: self
                .caveats
                .iter()
                .map(|c| FullCaveat {
                    enforcer: c.enforcer,
                    terms: c.terms.clone(),
                    args: Bytes::new(),
                })
                .collect(),
            salt: self.salt,
            signature: self.signature.clone(),
        }
    }
}

/// Most calldata one revoke or freeze transaction may carry: nodes refuse transactions over 128 KiB.
/// A schedule's grants (at most commands/schedules.rs MAX_GRANTS) always fit.
pub const MAX_CALL_DATA: usize = 120_000;

/// The agent's own calls as one self-call on its delegator (`execute`, batch mode, all or nothing):
/// what revoking or freezing signs, sent by the agent so the DelegationManager and the NonceEnforcer
/// see the agent as the caller.
fn agent_calls(calls: Vec<(Address, Vec<u8>)>) -> Vec<u8> {
    use super::batch_decode::{BATCH_MODE, Execution, executeCall};
    let executions: Vec<Execution> = calls
        .into_iter()
        .map(|(target, data)| Execution {
            target,
            value: U256::ZERO,
            callData: data.into(),
        })
        .collect();
    executeCall {
        mode: BATCH_MODE,
        executionCalldata: alloy_sol_types::SolValue::abi_encode(&executions).into(),
    }
    .abi_encode()
}

/// Disables `grants` on chain: `disableDelegation` for each, sent by `agent`, their delegator. Built
/// only from grants Rust stored; refused when there are none, one isn't the agent's, or the
/// transaction would be too large to send.
pub fn disable_calldata(
    agent: Address,
    grants: &[StoredDelegation],
) -> Result<Vec<u8>, GrantError> {
    if grants.is_empty() {
        return Err(GrantError::NothingToRevoke);
    }
    if grants.iter().any(|g| g.delegator != agent) {
        return Err(GrantError::NotAgent);
    }
    let data = agent_calls(
        grants
            .iter()
            .map(|g| {
                (
                    DELEGATION_MANAGER,
                    disableDelegationCall {
                        delegation: g.signed(),
                    }
                    .abi_encode(),
                )
            })
            .collect(),
    );
    if data.len() > MAX_CALL_DATA {
        return Err(GrantError::TooLarge);
    }
    Ok(data)
}

/// Freezes every grant: the agent bumps its own nonce at the DelegationManager (each grant carries
/// the nonce it was signed under, so none can be redeemed afterwards).
pub fn freeze_calldata() -> Vec<u8> {
    agent_calls(vec![(
        NONCE_ENFORCER,
        incrementNonceCall {
            delegationManager: DELEGATION_MANAGER,
        }
        .abi_encode(),
    )])
}

/// When the grant may pay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Schedule {
    /// One payment per fixed window of `duration_s` from `start`, until `expiry` (daily, weekly, every N
    /// minutes).
    Period {
        duration_s: u64,
        start: u64,
        expiry: u64,
        /// At most this many payments in all (the schedule's count or total limit), if any.
        max_uses: Option<u64>,
    },
    /// Exactly one payment between `after` and `before` (one month of a monthly schedule).
    Window { after: u64, before: u64 },
}

/// One payment's terms, as the wallet core resolved them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantTerms {
    pub agent: Address,
    pub session: Address,
    pub payee: Address,
    pub asset: Asset,
    pub amount: U256,
    pub schedule: Schedule,
    /// The agent's current nonce at the DelegationManager (NonceEnforcer).
    pub nonce: U256,
    pub salt: U256,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum GrantError {
    #[error("A grant can't pay that address.")]
    BadPayee,
    #[error("A grant must pay more than zero.")]
    ZeroAmount,
    #[error("A grant's period must be at least {MIN_PERIOD_S} seconds.")]
    PeriodTooShort,
    #[error("A grant's dates don't make sense (it must start before it ends).")]
    BadDates,
    #[error("Grants come only from the wallet's agent account.")]
    NotAgent,
    #[error(
        "Nothing to revoke on chain: cancel the schedule first, or its grants are already disabled, frozen or expired."
    )]
    NothingToRevoke,
    #[error("Too many grants to revoke in one transaction.")]
    TooLarge,
    #[error(transparent)]
    Key(#[from] KeyError),
}

fn domain() -> Eip712Domain {
    eip712_domain! {
        name: "DelegationManager",
        version: "1",
        chain_id: CHAIN_ID,
        verifying_contract: DELEGATION_MANAGER,
    }
}

fn caveat(enforcer: Address, terms: Vec<u8>) -> Caveat {
    Caveat {
        enforcer,
        terms: terms.into(),
    }
}
fn word(v: U256) -> [u8; 32] {
    v.to_be_bytes()
}
/// ExecutionLib.encodeSingle: target ‖ value ‖ calldata.
pub(crate) fn single(target: Address, value: U256, data: &[u8]) -> Vec<u8> {
    [target.as_slice(), &word(value), data].concat()
}
fn window(after: u64, before: u64) -> Vec<u8> {
    [
        (after as u128).to_be_bytes(),
        (before as u128).to_be_bytes(),
    ]
    .concat()
}

/// The grant for `t`, caveats in a fixed order. Every grant pins the exact call (payee and amount),
/// bounds time, names the session key as the only redeemer and carries the agent's nonce.
pub fn grant(t: &GrantTerms) -> Result<Delegation, GrantError> {
    if t.payee == Address::ZERO || t.payee == t.agent || t.payee == t.session {
        return Err(GrantError::BadPayee);
    }
    if t.amount.is_zero() {
        return Err(GrantError::ZeroAmount);
    }
    let exact = match t.asset {
        Asset::Eth => single(t.payee, t.amount, &[]),
        Asset::Token(token) => single(
            token,
            U256::ZERO,
            &transferCall {
                to: t.payee,
                amount: t.amount,
            }
            .abi_encode(),
        ),
    };
    let mut caveats = vec![caveat(EXACT_EXECUTION_ENFORCER, exact)];
    match t.schedule {
        Schedule::Period {
            duration_s,
            start,
            expiry,
            max_uses,
        } => {
            if duration_s < MIN_PERIOD_S {
                return Err(GrantError::PeriodTooShort);
            }
            if start == 0 || expiry <= start {
                return Err(GrantError::BadDates);
            }
            let period = [
                word(t.amount),
                word(U256::from(duration_s)),
                word(U256::from(start)),
            ]
            .concat();
            caveats.push(match t.asset {
                Asset::Eth => caveat(NATIVE_PERIOD_ENFORCER, period),
                Asset::Token(token) => {
                    caveat(ERC20_PERIOD_ENFORCER, [token.as_slice(), &period].concat())
                }
            });
            caveats.push(caveat(TIMESTAMP_ENFORCER, window(0, expiry)));
            if let Some(uses) = max_uses {
                if uses == 0 {
                    return Err(GrantError::BadDates);
                }
                caveats.push(caveat(
                    LIMITED_CALLS_ENFORCER,
                    word(U256::from(uses)).to_vec(),
                ));
            }
        }
        Schedule::Window { after, before } => {
            if after == 0 || before <= after {
                return Err(GrantError::BadDates);
            }
            caveats.push(caveat(TIMESTAMP_ENFORCER, window(after, before)));
            caveats.push(caveat(LIMITED_CALLS_ENFORCER, word(U256::from(1)).to_vec()));
        }
    }
    caveats.push(caveat(REDEEMER_ENFORCER, t.session.to_vec()));
    caveats.push(caveat(NONCE_ENFORCER, word(t.nonce).to_vec()));
    Ok(Delegation {
        delegate: t.session,
        delegator: t.agent,
        authority: ROOT_AUTHORITY,
        caveats,
        salt: t.salt,
    })
}

/// The kill-switch: `holder` (main, or a panic key) may make the agent call exactly
/// `NonceEnforcer.incrementNonce(DelegationManager)`, which freezes every grant. It carries no nonce
/// caveat, so it stays valid after it is used.
pub fn kill_switch(agent: Address, holder: Address, salt: U256) -> Delegation {
    let bump = incrementNonceCall {
        delegationManager: DELEGATION_MANAGER,
    }
    .abi_encode();
    Delegation {
        delegate: holder,
        delegator: agent,
        authority: ROOT_AUTHORITY,
        caveats: vec![caveat(
            EXACT_EXECUTION_ENFORCER,
            single(NONCE_ENFORCER, U256::ZERO, &bump),
        )],
        salt,
    }
}

/// The delegation's hash (the DelegationManager's key for disabling it and the enforcers' state).
pub fn delegation_hash(d: &Delegation) -> B256 {
    d.eip712_hash_struct()
}

/// What the agent signs: the EIP-712 hash under the pinned DelegationManager's domain.
pub fn signing_hash(d: &Delegation) -> B256 {
    d.eip712_signing_hash(&domain())
}

/// The agent's signature (65 bytes, r ‖ s ‖ v with v = 27 or 28), checked by the DelegationManager
/// through the delegator's `isValidSignature` (or ECDSA if the agent has no code yet).
pub fn sign(d: &Delegation, agent: &PrivateKeySigner) -> Result<Bytes, GrantError> {
    if d.delegator != agent.address() {
        return Err(GrantError::NotAgent);
    }
    let sig = agent
        .sign_hash_sync(&signing_hash(d))
        .map_err(|_| KeyError::Signing)?;
    Ok(Bytes::from(sig.as_bytes().to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::Secret;
    use crate::signing::sign as keys;

    fn vectors() -> serde_json::Value {
        serde_json::from_str(include_str!("grant_vectors.json")).unwrap()
    }
    fn agent_key() -> PrivateKeySigner {
        let phrase = Secret::Mnemonic(
            keys::parse_phrase("test test test test test test test test test test test junk")
                .unwrap(),
        );
        keys::agent(&phrase).unwrap()
    }
    fn hex_bytes(v: &serde_json::Value) -> Vec<u8> {
        hex::decode(v.as_str().unwrap().trim_start_matches("0x")).unwrap()
    }
    fn u(v: &serde_json::Value) -> u64 {
        v.as_u64().unwrap()
    }
    fn terms_of(case: &serde_json::Value, v: &serde_json::Value) -> GrantTerms {
        let t = &case["terms"];
        let schedule = if let Some(p) = t["schedule"].get("period") {
            Schedule::Period {
                duration_s: u(&p["duration"]),
                start: u(&p["start"]),
                expiry: u(&p["expiry"]),
                max_uses: None,
            }
        } else {
            let w = &t["schedule"]["window"];
            Schedule::Window {
                after: u(&w["after"]),
                before: u(&w["before"]),
            }
        };
        GrantTerms {
            agent: v["agent"].as_str().unwrap().parse().unwrap(),
            session: v["session"].as_str().unwrap().parse().unwrap(),
            payee: t["payee"].as_str().unwrap().parse().unwrap(),
            asset: match t["asset"].as_str().unwrap() {
                "ETH" => Asset::Eth,
                a => Asset::Token(a.parse().unwrap()),
            },
            amount: t["amount"].as_str().unwrap().parse().unwrap(),
            schedule,
            nonce: t["nonce"].as_str().unwrap().parse().unwrap(),
            salt: t["salt"].as_str().unwrap().parse().unwrap(),
        }
    }

    /// The caveat bytes, both hashes and the signature match viem's, computed independently
    /// (grant_vectors.json).
    #[test]
    fn builds_hashes_and_signs_exactly_like_viem() {
        let v = vectors();
        let key = agent_key();
        assert_eq!(
            key.address(),
            v["agent"].as_str().unwrap().parse::<Address>().unwrap()
        );
        for case in v["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let d = if name == "kill_switch" {
                kill_switch(
                    key.address(),
                    case["terms"]["holder"].as_str().unwrap().parse().unwrap(),
                    case["terms"]["salt"].as_str().unwrap().parse().unwrap(),
                )
            } else {
                grant(&terms_of(case, &v)).unwrap()
            };
            let want: Vec<(Address, Vec<u8>)> = case["caveats"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    (
                        c["enforcer"].as_str().unwrap().parse().unwrap(),
                        hex_bytes(&c["terms"]),
                    )
                })
                .collect();
            let got: Vec<(Address, Vec<u8>)> = d
                .caveats
                .iter()
                .map(|c| (c.enforcer, c.terms.to_vec()))
                .collect();
            assert_eq!(got, want, "{name}: caveats");
            assert_eq!(
                delegation_hash(&d).to_vec(),
                hex_bytes(&case["delegationHash"]),
                "{name}"
            );
            assert_eq!(
                signing_hash(&d).to_vec(),
                hex_bytes(&case["signingHash"]),
                "{name}"
            );
            let signature = sign(&d, &key).unwrap();
            assert_eq!(signature.to_vec(), hex_bytes(&case["signature"]), "{name}");
            // what the session key (or main) sends: byte for byte what viem encodes
            let stored = StoredDelegation::new(&d, signature);
            assert_eq!(
                stored.redemption_calldata().unwrap(),
                hex_bytes(&case["redemption"]),
                "{name}: redemption"
            );
            // stored as JSON and read back unchanged
            let json = serde_json::to_string(&stored).unwrap();
            let back: StoredDelegation = serde_json::from_str(&json).unwrap();
            assert_eq!(back, stored);
            assert_eq!(back.delegation(), d);
        }
    }

    fn eth_terms() -> GrantTerms {
        let v = vectors();
        terms_of(&v["cases"][0], &v)
    }

    #[test]
    fn every_grant_pins_the_call_bounds_time_names_the_redeemer_and_carries_the_nonce() {
        for d in [
            grant(&eth_terms()).unwrap(),
            grant(&terms_of(&vectors()["cases"][1], &vectors())).unwrap(),
        ] {
            let enforcers: Vec<Address> = d.caveats.iter().map(|c| c.enforcer).collect();
            assert_eq!(enforcers[0], EXACT_EXECUTION_ENFORCER);
            assert!(enforcers.contains(&TIMESTAMP_ENFORCER));
            assert_eq!(enforcers[enforcers.len() - 2], REDEEMER_ENFORCER);
            assert_eq!(enforcers[enforcers.len() - 1], NONCE_ENFORCER);
            assert_eq!(d.authority, ROOT_AUTHORITY);
        }
    }

    #[test]
    fn refuses_a_grant_that_could_pay_the_wrong_party_nothing_or_too_often() {
        let t = eth_terms();
        for payee in [Address::ZERO, t.agent, t.session] {
            assert_eq!(
                grant(&GrantTerms { payee, ..t.clone() }),
                Err(GrantError::BadPayee)
            );
        }
        assert_eq!(
            grant(&GrantTerms {
                amount: U256::ZERO,
                ..t.clone()
            }),
            Err(GrantError::ZeroAmount)
        );
        assert_eq!(
            grant(&GrantTerms {
                schedule: Schedule::Period {
                    duration_s: 299,
                    start: 1,
                    expiry: 2,
                    max_uses: None,
                },
                ..t.clone()
            }),
            Err(GrantError::PeriodTooShort)
        );
        for schedule in [
            Schedule::Period {
                duration_s: 300,
                start: 10,
                expiry: 10,
                max_uses: None,
            },
            Schedule::Period {
                duration_s: 300,
                start: 0,
                expiry: 10,
                max_uses: None,
            },
            Schedule::Period {
                duration_s: 300,
                start: 1,
                expiry: 10,
                max_uses: Some(0),
            },
            Schedule::Window {
                after: 10,
                before: 10,
            },
            Schedule::Window {
                after: 0,
                before: 10,
            },
        ] {
            assert_eq!(
                grant(&GrantTerms {
                    schedule,
                    ..t.clone()
                }),
                Err(GrantError::BadDates),
                "{schedule:?}"
            );
        }
    }

    #[test]
    fn only_the_agent_signs_its_grants() {
        let key = agent_key();
        let other = GrantTerms {
            agent: address!("70997970C51812dc3A010C7d01b50e0d17dc79C8"),
            ..eth_terms()
        };
        assert_eq!(
            sign(&grant(&other).unwrap(), &key),
            Err(GrantError::NotAgent)
        );
    }

    #[test]
    fn the_framework_must_be_unpaused_and_run_the_pinned_code() {
        let mut report = serde_json::json!({ "paused": false, "codeHashes": {} });
        for (_, address, hash) in PINS {
            report["codeHashes"][address.to_checksum(None)] = serde_json::json!(hash.to_string());
        }
        assert_eq!(check_framework(&report), Ok(()));
        let mut paused = report.clone();
        paused["paused"] = serde_json::json!(true);
        assert!(check_framework(&paused).unwrap_err().contains("paused"));
        let mut changed = report.clone();
        changed["codeHashes"][DELEGATION_MANAGER.to_checksum(None)] =
            serde_json::json!(B256::ZERO.to_string());
        assert!(
            check_framework(&changed)
                .unwrap_err()
                .contains("DelegationManager")
        );
        let mut missing = report;
        missing["codeHashes"]
            .as_object_mut()
            .unwrap()
            .remove(&NONCE_ENFORCER.to_checksum(None));
        assert!(
            check_framework(&missing)
                .unwrap_err()
                .contains("NonceEnforcer")
        );
        assert!(check_framework(&serde_json::json!({})).is_err());
    }

    #[test]
    fn the_kill_switch_allows_only_the_nonce_bump() {
        let d = kill_switch(
            agent_key().address(),
            address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266"),
            U256::from(2),
        );
        assert_eq!(d.caveats.len(), 1);
        assert_eq!(d.caveats[0].enforcer, EXACT_EXECUTION_ENFORCER);
        let terms = d.caveats[0].terms.to_vec();
        assert_eq!(&terms[..20], NONCE_ENFORCER.as_slice());
        assert_eq!(&terms[20..52], &[0u8; 32]);
        assert_eq!(
            &terms[52..],
            incrementNonceCall {
                delegationManager: DELEGATION_MANAGER
            }
            .abi_encode()
            .as_slice()
        );
    }
}
