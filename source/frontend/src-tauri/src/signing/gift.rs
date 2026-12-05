// @pipeline sign
//! Gift links (research/scopes/25-gift-links.md).
//!
//! A gift link carries the key of a one-time gift account (`sign::gift`), either as it is or sealed
//! under a 5-word code:
//!   paws://gift/v1/11155111.k.<key>                    32 bytes, base64url, no padding (43 chars)
//!   paws://gift/v1/11155111.c.<salt>.<nonce|sealed>    AES-256-GCM(Argon2id(code, salt), key)
//! Legacy `#` links (`paws://gift/v1#...`) are also accepted on parse, while newly generated links
//! use the path separator so Windows/Linux browsers and chat clients never strip the payload.
//! The link carries no amount, name or message: the claim reads the amount from the chain, so a link
//! can't misstate it or carry instructions. Parsing is exact; anything else is refused with fixed text
//! that never echoes the input. The key, the code and the link never leave Rust.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use alloy_signer_local::coins_bip39::{English, Wordlist};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;

use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, TxKind, U256};
use alloy_signer_local::PrivateKeySigner;

use super::policy_check::{self, Policy, PolicyError};
use super::{CHAIN_ID, Signed, decode, first_difference, sign};

pub(crate) const PREFIX: &str = "paws://gift/v1/";
pub(crate) const LEGACY_PREFIX: &str = "paws://gift/v1#";
/// Binds a sealed key to this link version and chain: a payload moved to another chain or version
/// fails the tag.
const AAD: &[u8] = b"paws/gift/v1|11155111";
/// Longest link we look at; a real one is under 150 characters.
const MAX_LINK: usize = 512;
const CODE_WORDS: usize = 5;
pub(crate) const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
/// nonce ‖ 32-byte key ‖ 16-byte tag.
const SEALED_LEN: usize = NONCE_LEN + 32 + 16;

/// Argon2id cost for the optional code, tuned to about 1 s on a laptop (kdf_timing test).
pub const KDF_MEMORY_KIB: u32 = 524_288;
pub const KDF_ITERATIONS: u32 = 5;
const KDF_PARALLELISM: u32 = 1;

pub enum GiftLink {
    Plain(Zeroizing<[u8; 32]>),
    Sealed {
        salt: [u8; SALT_LEN],
        sealed: Vec<u8>,
    },
}

impl std::fmt::Debug for GiftLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            GiftLink::Plain(_) => "GiftLink::Plain",
            GiftLink::Sealed { .. } => "GiftLink::Sealed",
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkError {
    Malformed,
    WrongChain,
    WrongCode,
    CodeRequired,
}

impl std::fmt::Display for LinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            LinkError::Malformed => "This isn't a PAWS gift link.",
            LinkError::WrongChain => "This gift link is for another network.",
            LinkError::WrongCode => "That code doesn't open this gift.",
            LinkError::CodeRequired => "This gift needs its code.",
        })
    }
}

impl std::error::Error for LinkError {}

fn decode_exact<const N: usize>(text: &str) -> Result<[u8; N], LinkError> {
    let bytes = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(text)
            .map_err(|_| LinkError::Malformed)?,
    );
    let out: [u8; N] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| LinkError::Malformed)?;
    // A non-canonical encoding (stray trailing bits) is a different string for the same bytes.
    if URL_SAFE_NO_PAD.encode(out) != text {
        return Err(LinkError::Malformed);
    }
    Ok(out)
}

pub fn parse_link(url: &str) -> Result<GiftLink, LinkError> {
    if url.len() > MAX_LINK {
        return Err(LinkError::Malformed);
    }
    let payload = url
        .strip_prefix(PREFIX)
        .or_else(|| url.strip_prefix(LEGACY_PREFIX))
        .ok_or(LinkError::Malformed)?;
    let parts: Vec<&str> = payload.split('.').collect();
    let chain = parts.first().ok_or(LinkError::Malformed)?;
    if chain.is_empty() || !chain.bytes().all(|b| b.is_ascii_digit()) {
        return Err(LinkError::Malformed);
    }
    if chain.parse::<u64>() != Ok(CHAIN_ID) {
        return Err(LinkError::WrongChain);
    }
    match parts.as_slice() {
        [_, "k", key] => Ok(GiftLink::Plain(Zeroizing::new(decode_exact::<32>(key)?))),
        [_, "c", salt, body] => Ok(GiftLink::Sealed {
            salt: decode_exact::<SALT_LEN>(salt)?,
            sealed: decode_exact::<SEALED_LEN>(body)?.to_vec(),
        }),
        _ => Err(LinkError::Malformed),
    }
}

pub fn plain_link(key: &[u8; 32]) -> Zeroizing<String> {
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(key));
    Zeroizing::new(format!("{PREFIX}{CHAIN_ID}.k.{}", encoded.as_str()))
}

/// Five random words from the BIP-39 English list (about 55 bits).
pub fn new_code() -> Zeroizing<String> {
    let words: Vec<&str> = (0..CODE_WORDS)
        .map(|_| {
            // 2048 divides 2^32, so the low 11 bits are uniform.
            let i = (OsRng.next_u32() & 0x7ff) as usize;
            English::get(i).expect("index below 2048")
        })
        .collect();
    Zeroizing::new(words.join(" "))
}

/// Lowercase words separated by single spaces, whatever spacing or capitals were typed.
pub fn normalise_code(input: &str) -> Zeroizing<String> {
    let lower = Zeroizing::new(input.to_lowercase());
    Zeroizing::new(lower.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub(crate) fn code_key(
    code: &str,
    salt: &[u8; SALT_LEN],
) -> Result<Zeroizing<[u8; 32]>, LinkError> {
    let params = Params::new(KDF_MEMORY_KIB, KDF_ITERATIONS, KDF_PARALLELISM, Some(32))
        .map_err(|_| LinkError::Malformed)?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(normalise_code(code).as_bytes(), salt, key.as_mut())
        .map_err(|_| LinkError::WrongCode)?;
    Ok(key)
}

pub fn sealed_link(key: &[u8; 32], code: &str) -> Result<Zeroizing<String>, LinkError> {
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let kek = code_key(code, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(kek.as_ref()).map_err(|_| LinkError::Malformed)?;
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: key, aad: AAD })
        .map_err(|_| LinkError::Malformed)?;
    let mut body = nonce.to_vec();
    body.extend_from_slice(&ct);
    Ok(Zeroizing::new(format!(
        "{PREFIX}{CHAIN_ID}.c.{}.{}",
        URL_SAFE_NO_PAD.encode(salt),
        URL_SAFE_NO_PAD.encode(body)
    )))
}

pub(crate) fn open_with_aad(
    salt: &[u8; SALT_LEN],
    sealed: &[u8],
    code: &str,
    aad: &[u8],
) -> Result<Zeroizing<[u8; 32]>, LinkError> {
    if sealed.len() != SEALED_LEN {
        return Err(LinkError::Malformed);
    }
    let (nonce, ct) = sealed.split_at(NONCE_LEN);
    let kek = code_key(code, salt)?;
    let cipher = Aes256Gcm::new_from_slice(kek.as_ref()).map_err(|_| LinkError::Malformed)?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad })
            .map_err(|_| LinkError::WrongCode)?,
    );
    let key: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| LinkError::WrongCode)?;
    Ok(Zeroizing::new(key))
}

pub fn open_sealed(
    salt: &[u8; SALT_LEN],
    sealed: &[u8],
    code: &str,
) -> Result<Zeroizing<[u8; 32]>, LinkError> {
    open_with_aad(salt, sealed, code, AAD)
}

// ---- Sweeping a one-time account (a gift now, a stealth address later) --------------------------

/// What Node prepared: the unsigned sweep and the balance it read in the same block.
pub struct Sweep {
    pub unsigned: Vec<u8>,
    pub balance: U256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SweepError {
    Decode,
    WrongChain,
    NotYourAccount,
    HasData,
    WrongGas,
    TooSmall,
    ValueMismatch,
    WrongSender,
    Tampered,
    Policy(PolicyError),
}

impl From<PolicyError> for SweepError {
    fn from(e: PolicyError) -> Self {
        SweepError::Policy(e)
    }
}

impl std::fmt::Display for SweepError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SweepError::Decode => f.write_str("The prepared claim is malformed."),
            SweepError::WrongChain => f.write_str("The prepared claim is for another network."),
            SweepError::NotYourAccount => {
                f.write_str("A gift can only be claimed into one of your own accounts.")
            }
            SweepError::HasData => {
                f.write_str("The prepared claim carries data; a claim is a plain transfer.")
            }
            SweepError::WrongGas => f.write_str("The prepared claim has an unexpected gas limit."),
            SweepError::TooSmall => f.write_str("This gift is too small to cover the network fee."),
            SweepError::ValueMismatch => {
                f.write_str("The prepared claim doesn't move the whole gift.")
            }
            SweepError::WrongSender => f.write_str("This key doesn't belong to the gift account."),
            SweepError::Tampered => f.write_str("The signed claim doesn't match what was checked."),
            SweepError::Policy(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for SweepError {}

/// Gas for a plain ETH transfer into an account that already exists.
pub(crate) const TRANSFER_GAS: u64 = 21_000;
/// Gas for a plain transfer into an account that has never held anything. Measured on Sepolia
/// (2026-12-04): such transfers use 204,600 gas (providers estimate 207,391); at 21,000 they run out
/// of gas and only burn the fee. Unused gas isn't charged. Node picks it from the destination's state
/// (tx/sweep.ts); either limit is accepted here, and the fee reserved follows it.
pub(crate) const NEW_ACCOUNT_TRANSFER_GAS: u64 = 210_000;

/// Checks the unsigned sweep: Sepolia, to one of `allowed_to`, no data, 21,000 or new-account gas, within the policy's
/// fee cap, and a value that leaves exactly the maximum fee behind. A sweep to anyone but the wallet's
/// own accounts (`own`) spends money, so it is held to the per-transaction limit like any send (audit M-7).
pub fn sweep_check(
    sweep: &Sweep,
    allowed_to: &[Address],
    own: &[Address],
    policy: &Policy,
) -> Result<TxEip1559, SweepError> {
    let tx = decode::unsigned_eip1559(&sweep.unsigned).map_err(|_| SweepError::Decode)?;
    if tx.chain_id != CHAIN_ID {
        return Err(SweepError::WrongChain);
    }
    match tx.to {
        TxKind::Call(to) if allowed_to.contains(&to) => {}
        _ => return Err(SweepError::NotYourAccount),
    }
    if !tx.input.is_empty() || !tx.access_list.0.is_empty() {
        return Err(SweepError::HasData);
    }
    if tx.gas_limit != TRANSFER_GAS && tx.gas_limit != NEW_ACCOUNT_TRANSFER_GAS {
        return Err(SweepError::WrongGas);
    }
    policy_check::check_fee(policy, tx.chain_id, tx.gas_limit, tx.max_fee_per_gas)?;
    let fee = U256::from(tx.max_fee_per_gas) * U256::from(tx.gas_limit);
    if sweep.balance <= fee {
        return Err(SweepError::TooSmall);
    }
    if tx.value.checked_add(fee) != Some(sweep.balance) {
        return Err(SweepError::ValueMismatch);
    }
    if !matches!(tx.to, TxKind::Call(to) if own.contains(&to)) {
        policy_check::check_amount(policy, tx.chain_id, tx.value)?;
    }
    Ok(tx)
}

/// Checks the sweep, signs it with the one-time account's key, then decodes the signed bytes again:
/// every field must match and the recovered sender must be `account`.
pub fn sign_sweep(
    sweep: &Sweep,
    account: Address,
    key: &PrivateKeySigner,
    allowed_to: &[Address],
    own: &[Address],
    policy: &Policy,
) -> Result<Signed, SweepError> {
    if key.address() != account {
        return Err(SweepError::WrongSender);
    }
    let tx = sweep_check(sweep, allowed_to, own, policy)?;
    let raw = sign::sign_eip1559(tx.clone(), key).map_err(|_| SweepError::Tampered)?;
    let signed = decode::signed_eip1559(&raw).map_err(|_| SweepError::Tampered)?;
    if first_difference(&tx, &signed.tx).is_some() || signed.sender != account {
        return Err(SweepError::Tampered);
    }
    Ok(Signed {
        raw,
        hash: signed.hash,
    })
}

#[cfg(test)]
mod tests;
