//! The spending policy (wallet core gate 3), checked on the decoded transaction for every send,
//! whoever asked for it.
//!
//! The limits are the user's. They live per wallet in a policy file signed by the wallet's first
//! account (EIP-191), so changing them needs the PIN, and a file this wallet didn't sign is refused
//! rather than ignored. With no file, the defaults below apply.
use std::sync::LazyLock;

use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, Signature, TxKind, U256};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use serde::{Deserialize, Serialize};

use super::CHAIN_ID;

#[derive(Debug, Clone)]
pub(crate) struct SepoliaTokenMeta {
    pub symbol: String,
    pub decimals: u8,
    pub rate_usd_micros: u128,
}

#[derive(Deserialize)]
struct SepoliaTokenRow {
    symbol: String,
    address: Address,
    decimals: u8,
    verified: bool,
    #[serde(default)]
    rate_usd: f64,
}

#[derive(Deserialize)]
struct SepoliaTokenFile {
    tokens: Vec<SepoliaTokenRow>,
}

fn usd_to_micros(rate: f64) -> u128 {
    if rate.is_finite() && rate > 0.0 {
        (rate * 1_000_000.0).round() as u128
    } else {
        0
    }
}

static ETH_RATE_USD_MICROS: LazyLock<u128> = LazyLock::new(|| {
    serde_json::from_str::<SepoliaTokenFile>(include_str!(
        "../../../../backend/src/swap/sepolia.json"
    ))
    .ok()
    .and_then(|f| f.tokens.into_iter().find(|t| t.symbol == "ETH"))
    .map(|t| usd_to_micros(t.rate_usd))
    .filter(|&m| m > 0)
    .unwrap_or(3_000_000_000)
});

static SEPOLIA_ERC20_TOKENS: LazyLock<Vec<(Address, SepoliaTokenMeta)>> = LazyLock::new(|| {
    serde_json::from_str::<SepoliaTokenFile>(include_str!(
        "../../../../backend/src/swap/sepolia.json"
    ))
    .map(|f| {
        f.tokens
            .into_iter()
            .filter(|t| t.verified && t.address != Address::ZERO)
            .map(|t| {
                (
                    t.address,
                    SepoliaTokenMeta {
                        symbol: t.symbol,
                        decimals: t.decimals,
                        rate_usd_micros: usd_to_micros(t.rate_usd),
                    },
                )
            })
            .collect()
    })
    .unwrap_or_default()
});

pub(crate) fn sepolia_token_meta(addr: Address) -> Option<SepoliaTokenMeta> {
    SEPOLIA_ERC20_TOKENS
        .iter()
        .find(|(a, _)| *a == addr)
        .map(|(_, m)| m.clone())
}

/// Decodes a verified Sepolia ERC-20 `transfer(address,uint256)` call with 0 ETH value.
pub(crate) fn decode_verified_erc20_transfer(
    tx: &TxEip1559,
) -> Option<(SepoliaTokenMeta, Address, U256)> {
    let TxKind::Call(tok_addr) = tx.to else {
        return None;
    };
    if !tx.value.is_zero() {
        return None;
    }
    let meta = sepolia_token_meta(tok_addr)?;
    let input = tx.input.as_ref();
    if input.len() != 68 || input[..4] != [0xa9, 0x05, 0x9c, 0xbb] {
        return None;
    }
    if input[4..16].iter().any(|&b| b != 0) {
        return None;
    }
    let recip = Address::from_slice(&input[16..36]);
    if recip == Address::ZERO {
        return None;
    }
    let amount = U256::from_be_slice(&input[36..68]);
    if amount.is_zero() {
        return None;
    }
    Some((meta, recip, amount))
}

/// 0.01 ETH: the transfer limit the CLI and the agent's decider already use (paws.security.json).
pub const DEFAULT_MAX_PER_TX_WEI: u128 = 10_000_000_000_000_000;
/// 0.05 ETH (the ceiling, MAX_FEE_CAP_WEI): the worst-case gas fee (gas limit × max fee per gas)
/// allowed on any transaction until the user sets a lower one. The largest transactions (a Privacy
/// Pools deposit or withdrawal, a high-gas stealth registration) may use 1,500,000 gas; at 0.05 they
/// still go through at ~33 gwei per gas (a Sepolia base fee near 16 gwei), so a fee spike doesn't
/// stop a feature. Users can lower it in Settings.
pub const DEFAULT_MAX_FEE_PER_TX_WEI: u128 = MAX_FEE_CAP_WEI;
/// 1 ETH: the most any policy may allow per transaction, whatever the PIN signs (SG-02).
pub const MAX_PER_TX_CAP_WEI: u128 = 1_000_000_000_000_000_000;
/// 0.05 ETH: the most any policy may allow as one transaction's worst-case fee.
pub const MAX_FEE_CAP_WEI: u128 = 50_000_000_000_000_000;
const VERSION_V1: u8 = 1;
const VERSION_V2: u8 = 2;
const VERSION: u8 = 3;

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum PolicyError {
    #[error("This send is over your limit of {limit_eth} ETH per transaction.")]
    OverLimit { limit_eth: String },
    #[error(
        "This transaction's worst-case fee ({fee_eth} ETH) is over your limit of {limit_eth} ETH per transaction."
    )]
    FeeOverLimit { fee_eth: String, limit_eth: String },
    #[error(
        "This batch pays {total_eth} ETH in all, over your limit of {limit_eth} ETH per transaction."
    )]
    BatchOverLimit {
        total_eth: String,
        limit_eth: String,
    },
    #[error("Your policy doesn't allow this network.")]
    ChainNotAllowed,
    #[error("Only plain ETH sends can be signed here.")]
    NotAPlainSend,
    #[error("The spending policy file isn't signed by this wallet. It was not used.")]
    BadSignature,
    #[error("The spending policy file is damaged or not supported.")]
    Corrupt,
    #[error("A limit must be a whole number of wei above zero, and only Sepolia is supported.")]
    InvalidLimits,
    #[error("A limit can be at most 1 ETH per transaction and 0.05 ETH in fees.")]
    AboveCap,
    #[error(
        "The spending policy file is missing or older than the last limit you set. Set your limit again."
    )]
    RolledBack,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub max_per_tx_wei: U256,
    pub max_fee_per_tx_wei: U256,
    pub chains: Vec<u64>,
}

impl Default for Policy {
    fn default() -> Self {
        Policy {
            max_per_tx_wei: U256::from(DEFAULT_MAX_PER_TX_WEI),
            max_fee_per_tx_wei: U256::from(DEFAULT_MAX_FEE_PER_TX_WEI),
            chains: vec![CHAIN_ID],
        }
    }
}

/// The policy as stored, with the wallet's signature over `message()`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PolicyFile {
    pub version: u8,
    pub wallet: String,
    pub max_per_tx_wei: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_fee_per_tx_wei: Option<String>,
    pub chains: Vec<u64>,
    /// v3: this policy's place in the wallet's sequence (the wallet record keeps the latest, SG-03).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub signature: String,
}

/// What the wallet signs: plain words with the spend limit and the fee cap, and for v3 the sequence number.
fn message(version: u8, wallet: &str, p: &Policy, seq: Option<u64>) -> String {
    let chains: Vec<String> = p.chains.iter().map(|c| format!("eip155:{c}")).collect();
    let mut text = format!(
        "PAWS spending policy v{version}\nWallet: {wallet}\nMost per transaction (wei): {}\nMost fee per transaction (wei): {}\nNetworks: {}",
        p.max_per_tx_wei,
        p.max_fee_per_tx_wei,
        chains.join(", ")
    );
    if let Some(seq) = seq {
        text.push_str(&format!("\nSequence: {seq}"));
    }
    text
}

fn validate(p: &Policy) -> Result<(), PolicyError> {
    if p.max_per_tx_wei.is_zero()
        || p.max_fee_per_tx_wei.is_zero()
        || p.chains.is_empty()
        || p.chains.iter().any(|c| *c != CHAIN_ID)
    {
        return Err(PolicyError::InvalidLimits);
    }
    if p.max_per_tx_wei > U256::from(MAX_PER_TX_CAP_WEI)
        || p.max_fee_per_tx_wei > U256::from(MAX_FEE_CAP_WEI)
    {
        return Err(PolicyError::AboveCap);
    }
    Ok(())
}

/// Signs `policy` as the wallet's `seq`th with its first account (the caller opened it with the PIN).
pub fn sign(
    wallet: &str,
    policy: &Policy,
    seq: u64,
    owner: &PrivateKeySigner,
) -> Result<PolicyFile, PolicyError> {
    validate(policy)?;
    let sig = owner
        .sign_message_sync(message(VERSION, wallet, policy, Some(seq)).as_bytes())
        .map_err(|_| PolicyError::Corrupt)?;
    Ok(PolicyFile {
        version: VERSION,
        wallet: wallet.to_string(),
        max_per_tx_wei: policy.max_per_tx_wei.to_string(),
        max_fee_per_tx_wei: Some(policy.max_fee_per_tx_wei.to_string()),
        chains: policy.chains.clone(),
        seq: Some(seq),
        signature: hex::encode(sig.as_bytes()),
    })
}

/// The policy in `file`, if `owner` (the wallet's first account) signed it for this wallet as its latest
/// (`latest`: the sequence number the wallet record keeps, 0 before any v3 policy). A v1 file is not read: its
/// limits never apply, the defaults do (SG-03). A v2 file holds only until the first v3 one is set.
pub fn load(
    file: &PolicyFile,
    wallet: &str,
    owner: Address,
    latest: u64,
) -> Result<Policy, PolicyError> {
    if file.wallet != wallet {
        return Err(PolicyError::Corrupt);
    }
    if file.version == VERSION_V1 && latest == 0 {
        return Ok(Policy::default());
    }
    let max_per_tx_wei = file
        .max_per_tx_wei
        .parse()
        .map_err(|_| PolicyError::Corrupt)?;
    let fee: U256 = file
        .max_fee_per_tx_wei
        .as_deref()
        .ok_or(PolicyError::Corrupt)?
        .parse()
        .map_err(|_| PolicyError::Corrupt)?;
    let policy = Policy {
        max_per_tx_wei,
        max_fee_per_tx_wei: fee,
        chains: file.chains.clone(),
    };
    let msg = match (file.version, file.seq) {
        (VERSION_V2, None) if latest == 0 => message(VERSION_V2, wallet, &policy, None),
        (VERSION, Some(seq)) if seq == latest && seq > 0 => {
            message(VERSION, wallet, &policy, Some(seq))
        }
        (VERSION_V1 | VERSION_V2 | VERSION, _) => return Err(PolicyError::RolledBack),
        _ => return Err(PolicyError::Corrupt),
    };
    validate(&policy).map_err(|e| {
        if e == PolicyError::AboveCap {
            e
        } else {
            PolicyError::Corrupt
        }
    })?;
    let bytes = hex::decode(&file.signature).map_err(|_| PolicyError::Corrupt)?;
    let sig = Signature::try_from(bytes.as_slice()).map_err(|_| PolicyError::Corrupt)?;
    let signer = sig
        .recover_address_from_msg(msg)
        .map_err(|_| PolicyError::BadSignature)?;
    if signer != owner {
        return Err(PolicyError::BadSignature);
    }
    Ok(policy)
}

pub(crate) fn eth(wei: U256) -> String {
    let s = alloy_primitives::utils::format_ether(wei);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// The network and the transaction's worst-case gas fee (`gas_limit × max_fee_per_gas`).
pub fn check_fee(
    policy: &Policy,
    chain_id: u64,
    gas_limit: u64,
    max_fee_per_gas: u128,
) -> Result<(), PolicyError> {
    if !policy.chains.contains(&chain_id) {
        return Err(PolicyError::ChainNotAllowed);
    }
    let fee = U256::from(gas_limit) * U256::from(max_fee_per_gas);
    if fee > policy.max_fee_per_tx_wei {
        return Err(PolicyError::FeeOverLimit {
            fee_eth: eth(fee),
            limit_eth: eth(policy.max_fee_per_tx_wei),
        });
    }
    Ok(())
}

/// Checks a plain ETH send or verified Sepolia ERC-20 `transfer(address,uint256)` against the policy.
pub fn check(policy: &Policy, tx: &TxEip1559) -> Result<(), PolicyError> {
    if !policy.chains.contains(&tx.chain_id) {
        return Err(PolicyError::ChainNotAllowed);
    }
    if let Some((meta, _recip, amount)) = decode_verified_erc20_transfer(tx) {
        check_fee(policy, tx.chain_id, tx.gas_limit, tx.max_fee_per_gas)?;
        return check_erc20_amount(policy, &meta, amount);
    }
    if !tx.input.is_empty() || !matches!(tx.to, TxKind::Call(_)) {
        return Err(PolicyError::NotAPlainSend);
    }
    check_value(policy, tx)
}

/// A token amount a swap pays, against the per-transaction limit at the token list's rate, like an ERC-20 send.
/// A token PAWS has no rate for is refused rather than let through.
pub fn check_token_amount(
    policy: &Policy,
    token: Address,
    amount: U256,
) -> Result<(), PolicyError> {
    let meta = sepolia_token_meta(token).ok_or(PolicyError::OverLimit {
        limit_eth: eth(policy.max_per_tx_wei),
    })?;
    check_erc20_amount(policy, &meta, amount)
}

pub(crate) fn check_erc20_amount(
    policy: &Policy,
    meta: &SepoliaTokenMeta,
    amount: U256,
) -> Result<(), PolicyError> {
    if meta.rate_usd_micros == 0 {
        return Err(PolicyError::OverLimit {
            limit_eth: eth(policy.max_per_tx_wei),
        });
    }
    let token_scale = U256::from(10u128).pow(U256::from(meta.decimals));
    let eth_scale = U256::from(10u128).pow(U256::from(18u8));
    let tx_usd_scaled = amount
        .saturating_mul(U256::from(meta.rate_usd_micros))
        .saturating_mul(eth_scale);
    let limit_usd_scaled = policy
        .max_per_tx_wei
        .saturating_mul(U256::from(*ETH_RATE_USD_MICROS))
        .saturating_mul(token_scale);
    if tx_usd_scaled > limit_usd_scaled {
        return Err(PolicyError::OverLimit {
            limit_eth: eth(policy.max_per_tx_wei),
        });
    }
    Ok(())
}

/// A listed token amount in wei of ETH at the list's rates (SG-07: a batch's token legs count
/// against the same limit as its ETH). None for a token with no rate.
pub(crate) fn erc20_eth_equivalent(meta: &SepoliaTokenMeta, amount: U256) -> Option<U256> {
    if meta.rate_usd_micros == 0 {
        return None;
    }
    let token_scale = U256::from(10u128).pow(U256::from(meta.decimals));
    let eth_scale = U256::from(10u128).pow(U256::from(18u8));
    Some(
        amount
            .saturating_mul(U256::from(meta.rate_usd_micros))
            .saturating_mul(eth_scale)
            / token_scale.saturating_mul(U256::from(*ETH_RATE_USD_MICROS)),
    )
}

/// A batch: the network, and the total ETH its payments send against the per-transaction limit.
/// (One transaction, so one limit: the payments together, never each on its own.)
pub fn check_batch(policy: &Policy, chain_id: u64, eth_total: U256) -> Result<(), PolicyError> {
    if !policy.chains.contains(&chain_id) {
        return Err(PolicyError::ChainNotAllowed);
    }
    if eth_total > policy.max_per_tx_wei {
        return Err(PolicyError::BatchOverLimit {
            total_eth: eth(eth_total),
            limit_eth: eth(policy.max_per_tx_wei),
        });
    }
    Ok(())
}

/// The network and one payment's ETH amount (a scheduled payment made by redeeming a grant, whose
/// transaction itself carries no ETH).
pub fn check_amount(policy: &Policy, chain_id: u64, amount: U256) -> Result<(), PolicyError> {
    if !policy.chains.contains(&chain_id) {
        return Err(PolicyError::ChainNotAllowed);
    }
    if amount > policy.max_per_tx_wei {
        return Err(PolicyError::OverLimit {
            limit_eth: eth(policy.max_per_tx_wei),
        });
    }
    Ok(())
}

/// The network, the worst-case fee, and the ETH this transaction pays (a send's amount, or the ETH put into a swap).
pub fn check_value(policy: &Policy, tx: &TxEip1559) -> Result<(), PolicyError> {
    check_fee(policy, tx.chain_id, tx.gas_limit, tx.max_fee_per_gas)?;
    if tx.value > policy.max_per_tx_wei {
        return Err(PolicyError::OverLimit {
            limit_eth: eth(policy.max_per_tx_wei),
        });
    }
    Ok(())
}
