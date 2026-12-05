// @pipeline sign
//! ERC-5564 stealth addresses, scheme 1 (secp256k1 with view tags), as the reference SDK computes them
//! (ScopeLift stealth-address-sdk, `generateStealthAddress` / `computeStealthKey`):
//!   shared  = compressed(ephemeral · viewing public)              33 bytes (receiver: viewing · ephemeral public)
//!   h       = keccak256(shared)                                   the first byte is the view tag
//!   stealth = spending public + h·G                               address = keccak of the uncompressed point
//!   key     = spending + h  (mod n)                               only the receiver can compute it
//! The meta-address is `spending public ‖ viewing public` (33 + 33 bytes, compressed), shown as
//! `st:eth:0x…` and registered in ERC-6538 under scheme 1.
//!
//! Keys come from the wallet's root on Paws' own paths (docs/account-derivation.md):
//! spending `m/5564'/0'/0'`, viewing `m/5564'/0'/1'`. The viewing key lets Rust recognise payments
//! (scanning) and is kept in the wallet's encrypted record; the spending key needs the PIN, every time.
//! Everything here is pure: no I/O, and only the OS RNG for a sender's ephemeral key.

use alloy_primitives::{Address, B256, TxKind, U256, address, keccak256};
use alloy_signer::k256::elliptic_curve::PrimeField;
use alloy_signer::k256::elliptic_curve::sec1::ToEncodedPoint;
use alloy_signer::k256::{ProjectivePoint, PublicKey, Scalar, SecretKey};
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::{SolCall, sol};
use rand_core::OsRng;
use zeroize::Zeroizing;

use super::policy_check::{self, Policy, PolicyError};
use super::sign::{self, KeyError};
use super::{CHAIN_ID, Signed, decode, first_difference};
use crate::secrets::Secret;

/// ERC-5564 scheme 1: secp256k1 with view tags.
pub const SCHEME_ID: u64 = 1;
pub const SPENDING_PATH: &str = "m/5564'/0'/0'";
pub const VIEWING_PATH: &str = "m/5564'/0'/1'";
const URI_PREFIX: &str = "st:eth:0x";
/// Two compressed public keys.
pub const META_LEN: usize = 66;
pub const EPHEMERAL_LEN: usize = 33;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum StealthError {
    #[error(
        "That isn't a stealth meta-address (st:eth:0x followed by two compressed public keys)."
    )]
    BadMetaAddress,
    #[error("The announcement's ephemeral key isn't a valid public key.")]
    BadEphemeral,
    /// h ≥ n or h = 0: about 2^-128 per payment; a sender just picks another ephemeral key.
    #[error("This ephemeral key gives no usable stealth address.")]
    Degenerate,
    #[error("Signing failed.")]
    Signing,
}

/// Someone's meta-address: where stealth payments to them are computed from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaAddress {
    spending: PublicKey,
    viewing: PublicKey,
}

impl MetaAddress {
    /// The registry's bytes: exactly 66, both keys compressed and on the curve. The ERC's 33-byte
    /// single-key form (spending = viewing) is refused: it gives anyone who can scan the power to spend.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, StealthError> {
        if bytes.len() != META_LEN {
            return Err(StealthError::BadMetaAddress);
        }
        let (s, v) = bytes.split_at(EPHEMERAL_LEN);
        Ok(Self {
            spending: compressed_key(s).ok_or(StealthError::BadMetaAddress)?,
            viewing: compressed_key(v).ok_or(StealthError::BadMetaAddress)?,
        })
    }

    /// `st:eth:0x` + 132 hex characters (either case), nothing else.
    pub fn parse(uri: &str) -> Result<Self, StealthError> {
        let hex_part = uri
            .strip_prefix(URI_PREFIX)
            .filter(|h| h.len() == 2 * META_LEN)
            .ok_or(StealthError::BadMetaAddress)?;
        Self::from_bytes(&hex::decode(hex_part).map_err(|_| StealthError::BadMetaAddress)?)
    }

    pub fn to_bytes(&self) -> [u8; META_LEN] {
        let mut out = [0u8; META_LEN];
        out[..EPHEMERAL_LEN].copy_from_slice(self.spending.to_encoded_point(true).as_bytes());
        out[EPHEMERAL_LEN..].copy_from_slice(self.viewing.to_encoded_point(true).as_bytes());
        out
    }

    pub fn uri(&self) -> String {
        format!("{URI_PREFIX}{}", hex::encode(self.to_bytes()))
    }
}

/// A 33-byte compressed point (0x02/0x03 prefix) on the curve, never the identity.
fn compressed_key(bytes: &[u8]) -> Option<PublicKey> {
    matches!(bytes.first(), Some(0x02 | 0x03))
        .then(|| PublicKey::from_sec1_bytes(bytes).ok())
        .flatten()
}

/// keccak256 of the compressed shared point, and h as a non-zero scalar below n.
fn hashed(shared: ProjectivePoint) -> Result<(Zeroizing<[u8; 32]>, Scalar), StealthError> {
    let encoded = shared.to_affine().to_encoded_point(true);
    let h = Zeroizing::new(keccak256(encoded.as_bytes()).0);
    let scalar: Option<Scalar> = Scalar::from_repr((*h).into()).into();
    match scalar {
        Some(s) if !bool::from(s.is_zero()) => Ok((h, s)),
        _ => Err(StealthError::Degenerate),
    }
}

fn address_of(point: &ProjectivePoint) -> Address {
    let uncompressed = point.to_affine().to_encoded_point(false);
    Address::from_slice(&keccak256(&uncompressed.as_bytes()[1..])[12..])
}

/// What a sender publishes for one payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Generated {
    pub address: Address,
    pub ephemeral: [u8; EPHEMERAL_LEN],
    pub view_tag: u8,
}

/// A new stealth address for `meta`, from a fresh OS-random ephemeral key (never reused, never kept).
pub fn generate(meta: &MetaAddress) -> Result<Generated, StealthError> {
    generate_with(meta, &SecretKey::random(&mut OsRng))
}

/// `generate` with a given ephemeral key: the test vectors.
pub fn generate_with(meta: &MetaAddress, ephemeral: &SecretKey) -> Result<Generated, StealthError> {
    let shared = meta.viewing.to_projective() * *ephemeral.to_nonzero_scalar();
    let (h, s) = hashed(shared)?;
    let stealth = meta.spending.to_projective() + ProjectivePoint::GENERATOR * s;
    let mut eph = [0u8; EPHEMERAL_LEN];
    eph.copy_from_slice(ephemeral.public_key().to_encoded_point(true).as_bytes());
    Ok(Generated {
        address: address_of(&stealth),
        ephemeral: eph,
        view_tag: h[0],
    })
}

/// What the receiver can do without the PIN: the viewing key and the spending PUBLIC key.
pub struct Viewer {
    viewing: SecretKey,
    spending: PublicKey,
}

impl Viewer {
    /// From the record: the viewing key (32 bytes) and the meta-address it belongs to.
    pub fn new(viewing_key: &[u8], meta: &MetaAddress) -> Result<Self, StealthError> {
        let viewing =
            SecretKey::from_slice(viewing_key).map_err(|_| StealthError::BadMetaAddress)?;
        if viewing.public_key() != meta.viewing {
            return Err(StealthError::BadMetaAddress);
        }
        Ok(Self {
            viewing,
            spending: meta.spending,
        })
    }

    /// Whether an announcement is a payment to us: the view tag first (one hash), then the address
    /// must derive exactly. A matching view tag alone proves nothing (1 in 256 do by chance).
    pub fn recognises(&self, announced: Address, ephemeral: &[u8], view_tag: u8) -> bool {
        let Some(eph) = compressed_key(ephemeral) else {
            return false;
        };
        let Ok((h, s)) = hashed(eph.to_projective() * *self.viewing.to_nonzero_scalar()) else {
            return false;
        };
        h[0] == view_tag
            && address_of(&(self.spending.to_projective() + ProjectivePoint::GENERATOR * s))
                == announced
    }
}

/// The wallet's stealth keys, derived from the root (needs the secret, so the PIN).
pub struct Keys {
    spending: SecretKey,
    viewing: SecretKey,
}

impl Keys {
    pub fn derive(secret: &Secret) -> Result<Self, KeyError> {
        let key = |path| -> Result<SecretKey, KeyError> {
            let signer = sign::derived(secret, path)?;
            Ok(SecretKey::from(signer.credential().as_nonzero_scalar()))
        };
        Ok(Self {
            spending: key(SPENDING_PATH)?,
            viewing: key(VIEWING_PATH)?,
        })
    }

    pub fn meta(&self) -> MetaAddress {
        MetaAddress {
            spending: self.spending.public_key(),
            viewing: self.viewing.public_key(),
        }
    }

    /// The viewing key's bytes, for the wallet's encrypted record.
    pub fn viewing_bytes(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.viewing.to_bytes().into())
    }

    /// The key of the stealth address announced with `ephemeral`. Refused unless it controls exactly
    /// `address`, so a forged announcement can never hand us a key for someone else's account.
    pub fn spending_key(
        &self,
        address: Address,
        ephemeral: &[u8],
    ) -> Result<PrivateKeySigner, StealthError> {
        let eph = compressed_key(ephemeral).ok_or(StealthError::BadEphemeral)?;
        let (_, s) = hashed(eph.to_projective() * *self.viewing.to_nonzero_scalar())?;
        let key = *self.spending.to_nonzero_scalar() + s;
        if bool::from(key.is_zero()) {
            return Err(StealthError::Degenerate);
        }
        let bytes = Zeroizing::new(<[u8; 32]>::from(key.to_repr()));
        let signer =
            PrivateKeySigner::from_bytes(&B256::from(*bytes)).map_err(|_| StealthError::Signing)?;
        if signer.address() != address {
            return Err(StealthError::Signing);
        }
        Ok(signer)
    }
}

// ---- Registering the meta-address (ERC-6538), from main --------------------------------------------

sol! {
    function registerKeys(uint256 schemeId, bytes stealthMetaAddress);
}

/// The ERC-6538 registry (singleton; on Sepolia 3,147 bytes, code hash 0x6d369f37…4348, checked
/// 2026-11-30 from three providers: research/scopes/26-stealth-plan.md).
pub const REGISTRY: Address = address!("6538e6bf4b0ebd30a8ea093027ac2422ce5d6538");
pub const REGISTER_MAX_GAS: u64 = 200_000;
pub const REGISTER_HIGH_GAS_CAP: u64 = 1_500_000;
/// The most a registration may cost in fees (gas limit × max fee per gas): 0.002 ETH (0.02 ETH with allow_high_gas).
pub const REGISTER_MAX_FEE_WEI: u64 = 2_000_000_000_000_000;
pub const REGISTER_HIGH_FEE_WEI: u64 = 20_000_000_000_000_000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RegisterError {
    #[error("The prepared registration is malformed.")]
    Decode,
    #[error("That isn't exactly this wallet's stealth registration.")]
    NotRegistration,
    #[error(
        "Registering would cost more than 0.002 ETH in fees; try again when the network is quieter."
    )]
    TooExpensive,
    #[error("Stealth addresses are registered from the wallet's main account.")]
    WrongSender,
    #[error("The signed registration doesn't match what was checked.")]
    Tampered,
    #[error(transparent)]
    Policy(#[from] PolicyError),
}

/// Exactly `registerKeys(1, meta)` to the registry on Sepolia: no ETH, no access list, within the gas
/// and fee caps (both the registration ceiling and the wallet's fee policy). Nothing else is signed
/// as a registration.
pub fn register_check(
    unsigned: &[u8],
    meta: &MetaAddress,
    policy: &Policy,
) -> Result<alloy_consensus::TxEip1559, RegisterError> {
    register_check_with(unsigned, meta, policy, false)
}

pub fn register_check_with(
    unsigned: &[u8],
    meta: &MetaAddress,
    policy: &Policy,
    allow_high_gas: bool,
) -> Result<alloy_consensus::TxEip1559, RegisterError> {
    let tx = decode::unsigned_eip1559(unsigned).map_err(|_| RegisterError::Decode)?;
    let call = registerKeysCall {
        schemeId: U256::from(SCHEME_ID),
        stealthMetaAddress: meta.to_bytes().to_vec().into(),
    }
    .abi_encode();
    if tx.chain_id != CHAIN_ID
        || tx.to != TxKind::Call(REGISTRY)
        || !tx.value.is_zero()
        || tx.input.as_ref() != call.as_slice()
        || !tx.access_list.0.is_empty()
    {
        return Err(RegisterError::NotRegistration);
    }
    policy_check::check_fee(policy, tx.chain_id, tx.gas_limit, tx.max_fee_per_gas)?;
    let fee = U256::from(tx.gas_limit) * U256::from(tx.max_fee_per_gas);
    let max_gas = if allow_high_gas {
        REGISTER_HIGH_GAS_CAP
    } else {
        REGISTER_MAX_GAS
    };
    let max_fee = if allow_high_gas {
        REGISTER_HIGH_FEE_WEI
    } else {
        REGISTER_MAX_FEE_WEI
    };
    if tx.gas_limit > max_gas || fee > U256::from(max_fee) {
        return Err(RegisterError::TooExpensive);
    }
    Ok(tx)
}

/// Checks the registration, signs it with main's key, decodes the signed bytes again: every field must
/// match and the recovered sender must be `main`.
pub fn sign_register(
    unsigned: &[u8],
    meta: &MetaAddress,
    main: Address,
    key: &PrivateKeySigner,
    policy: &Policy,
) -> Result<Signed, RegisterError> {
    sign_register_with(unsigned, meta, main, key, policy, false)
}

pub fn sign_register_with(
    unsigned: &[u8],
    meta: &MetaAddress,
    main: Address,
    key: &PrivateKeySigner,
    policy: &Policy,
    allow_high_gas: bool,
) -> Result<Signed, RegisterError> {
    if key.address() != main {
        return Err(RegisterError::WrongSender);
    }
    let tx = register_check_with(unsigned, meta, policy, allow_high_gas)?;
    let raw = sign::sign_eip1559(tx.clone(), key).map_err(|_| RegisterError::Tampered)?;
    let signed = decode::signed_eip1559(&raw).map_err(|_| RegisterError::Tampered)?;
    if first_difference(&tx, &signed.tx).is_some() || signed.sender != main {
        return Err(RegisterError::Tampered);
    }
    Ok(Signed {
        raw,
        hash: signed.hash,
    })
}

#[cfg(test)]
mod tests;
