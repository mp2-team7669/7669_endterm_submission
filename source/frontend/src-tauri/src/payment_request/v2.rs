// @pipeline payment-links
//! Encrypted payment requests: `paws://pay/v2/<base64url, no padding>`. Only this module builds or
//! opens the format; Node and the webview never see a key or a plaintext request.
//!
//! The requester signs the request first (EIP-191 over [`FieldsV2::message`], their own key), then
//! the signed request is encrypted under a five-word code that travels separately from the link:
//! Argon2id (the gift links' parameters, `signing/gift.rs`) over the code and a fresh 16-byte salt
//! gives an AES-256-GCM key, and the header is the cipher's associated data. Without the code the
//! link shows only its version, suite, salt and nonce; amount, requester, receiving address and
//! times are all inside. Signing first means the signature is inside too, so an observer can't
//! recover the requester's address from it.
//!
//! A request is not an authorization: paying it still takes the payer's own review and PIN.
//!
//! Envelope (base64url after the prefix):
//!   header = version 2 (1) | suite 1 (1) | salt (16) | nonce (12)                         30 bytes
//!   AES-256-GCM(key, nonce, aad = "paws/pay/v2|" ‖ header, plaintext)                   215 + 16
//! Plaintext, big-endian:
//!   version 2 (1) | request id (16) | chain id (4) | asset kind (1, 0 = native ETH) |
//!   token (20, zero for ETH) | amount wei (32) | requester (20) | receiving address (20) |
//!   created at (8, unix s) | expires at (8, unix s) | payer (20, zero = anyone) |
//!   signature r‖s‖v (65)                                                                215 bytes
//! Every request is the same size, so the link's length says nothing about it.
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use alloy_primitives::{Address, Signature, U256};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use zeroize::Zeroizing;

use super::{CHAIN_ID, MAX_LINK_CHARS, RequestError, check_amount, eth_string};
use crate::signing::gift::{self, SALT_LEN};

pub const PREFIX: &str = "paws://pay/v2/";
const VERSION: u8 = 2;
/// Suite 1: Argon2id (m = 512 MiB, t = 5, p = 1) over the code, AES-256-GCM.
const SUITE: u8 = 1;
const ASSET_ETH: u8 = 0;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
const HEADER_LEN: usize = 2 + SALT_LEN + NONCE_LEN;
const BODY_LEN: usize = 1 + 16 + 4 + 1 + 20 + 32 + 20 + 20 + 8 + 8 + 20;
const PLAIN_LEN: usize = BODY_LEN + 65;
const ENVELOPE_LEN: usize = HEADER_LEN + PLAIN_LEN + TAG_LEN;
const AAD_DOMAIN: &[u8] = b"paws/pay/v2|";

/// How long a request lasts when the requester doesn't say.
pub const DEFAULT_VALIDITY_SECS: u64 = 24 * 3600;
/// The longest a request may last.
pub const MAX_VALIDITY_SECS: u64 = 7 * 24 * 3600;
/// How far in the future a creation time may be (clocks differ); judged on the payer's clock.
pub const MAX_CLOCK_SKEW_SECS: u64 = 300;

/// The signed fields of a v2 request. Chain (Sepolia) and asset (native ETH) are fixed for now but signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldsV2 {
    pub request_id: [u8; 16],
    /// Who signs the request: the requester's own account.
    pub requester: Address,
    /// Where the payment goes: an address only this request uses.
    pub receiving: Address,
    pub amount_wei: U256,
    pub created_at: u64,
    pub expires_at: u64,
    /// The only account that may pay it, or None for anyone.
    pub payer: Option<Address>,
}

/// What the payer's app and the terminal get back from [`open`]: only checked values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedPaymentRequestV2 {
    pub request_id: String,
    pub chain_id: u32,
    pub network: String,
    pub asset: String,
    /// The account that signed the request (EIP-55). Compare this with saved contacts, not `receiving`.
    pub requester: String,
    /// The address to pay (EIP-55): an address made for this request only.
    pub receiving: String,
    pub amount_wei: String,
    pub amount: String,
    #[specta(type = f64)]
    pub created_at: u64,
    #[specta(type = f64)]
    pub expires_at: u64,
    /// EIP-55, or None when anyone may pay.
    pub payer: Option<String>,
}

impl FieldsV2 {
    /// Everything that doesn't depend on the clock.
    pub fn validate(&self) -> Result<(), RequestError> {
        if self.requester == Address::ZERO
            || self.receiving == Address::ZERO
            || self.payer == Some(Address::ZERO)
        {
            return Err(RequestError::BadRecipient);
        }
        if self.created_at == 0 || self.expires_at <= self.created_at {
            return Err(RequestError::BadTime);
        }
        if self.expires_at - self.created_at > MAX_VALIDITY_SECS {
            return Err(RequestError::TooLong);
        }
        check_amount(self.amount_wei)
    }

    /// The request against a clock: not created in the future, not expired.
    pub fn check_time(&self, now_secs: u64) -> Result<(), RequestError> {
        if self.created_at > now_secs.saturating_add(MAX_CLOCK_SKEW_SECS) {
            return Err(RequestError::NotYetValid);
        }
        if now_secs >= self.expires_at {
            return Err(RequestError::Expired);
        }
        Ok(())
    }

    /// The exact text the requester signs (EIP-191), rebuilt from the fields when checking. It differs
    /// from v1's text in its first line, so a signature can't move between the versions.
    pub fn message(&self) -> String {
        format!(
            "Payment request v2\nRequest ID: {}\nNetwork: Sepolia (chain id {CHAIN_ID})\nAsset: ETH (native)\nAmount: {} ETH ({} wei)\nRequester: {}\nPay to: {}\nPayer: {}\nCreated: {} (unix time)\nExpires: {} (unix time)",
            hex::encode(self.request_id),
            eth_string(self.amount_wei),
            self.amount_wei,
            self.requester.to_checksum(None),
            self.receiving.to_checksum(None),
            self.payer
                .map_or_else(|| "anyone".to_owned(), |p| p.to_checksum(None)),
            self.created_at,
            self.expires_at,
        )
    }

    fn body(&self) -> [u8; BODY_LEN] {
        let mut b = [0u8; BODY_LEN];
        let mut at = 0;
        let mut put = |bytes: &[u8]| {
            b[at..at + bytes.len()].copy_from_slice(bytes);
            at += bytes.len();
        };
        put(&[VERSION]);
        put(&self.request_id);
        put(&CHAIN_ID.to_be_bytes());
        put(&[ASSET_ETH]);
        put(&[0u8; 20]);
        put(&self.amount_wei.to_be_bytes::<32>());
        put(self.requester.as_slice());
        put(self.receiving.as_slice());
        put(&self.created_at.to_be_bytes());
        put(&self.expires_at.to_be_bytes());
        put(self.payer.unwrap_or(Address::ZERO).as_slice());
        b
    }

    fn parse(b: &[u8; BODY_LEN]) -> Result<Self, RequestError> {
        let mut at = 0;
        let mut take = |n: usize| {
            let s = &b[at..at + n];
            at += n;
            s
        };
        if take(1)[0] != VERSION {
            return Err(RequestError::Malformed);
        }
        let request_id: [u8; 16] = take(16).try_into().map_err(|_| RequestError::Malformed)?;
        if u32::from_be_bytes(take(4).try_into().map_err(|_| RequestError::Malformed)?) != CHAIN_ID
        {
            return Err(RequestError::WrongChain);
        }
        if take(1)[0] != ASSET_ETH || take(20) != [0u8; 20] {
            return Err(RequestError::UnsupportedAsset);
        }
        let amount_wei = U256::from_be_slice(take(32));
        let requester = Address::from_slice(take(20));
        let receiving = Address::from_slice(take(20));
        let created_at =
            u64::from_be_bytes(take(8).try_into().map_err(|_| RequestError::Malformed)?);
        let expires_at =
            u64::from_be_bytes(take(8).try_into().map_err(|_| RequestError::Malformed)?);
        let payer = Address::from_slice(take(20));
        Ok(FieldsV2 {
            request_id,
            requester,
            receiving,
            amount_wei,
            created_at,
            expires_at,
            payer: (payer != Address::ZERO).then_some(payer),
        })
    }

    fn view(&self) -> VerifiedPaymentRequestV2 {
        VerifiedPaymentRequestV2 {
            request_id: hex::encode(self.request_id),
            chain_id: CHAIN_ID,
            network: "Sepolia".into(),
            asset: "ETH".into(),
            requester: self.requester.to_checksum(None),
            receiving: self.receiving.to_checksum(None),
            amount_wei: self.amount_wei.to_string(),
            amount: eth_string(self.amount_wei),
            created_at: self.created_at,
            expires_at: self.expires_at,
            payer: self.payer.map(|p| p.to_checksum(None)),
        }
    }
}

/// A canonical signature (65 bytes, v 27/28, low s) by the requester over the fields' text.
fn check_signature(fields: &FieldsV2, raw: &[u8]) -> Result<[u8; 65], RequestError> {
    let raw: [u8; 65] = raw.try_into().map_err(|_| RequestError::BadSignature)?;
    if !matches!(raw[64], 27 | 28) {
        return Err(RequestError::BadSignature);
    }
    let sig = Signature::from_raw_array(&raw).map_err(|_| RequestError::BadSignature)?;
    if sig.normalize_s().is_some() || sig.as_bytes() != raw {
        return Err(RequestError::BadSignature);
    }
    match sig.recover_address_from_msg(fields.message().as_bytes()) {
        Ok(signer) if signer == fields.requester => Ok(raw),
        Ok(_) => Err(RequestError::WrongSigner),
        Err(_) => Err(RequestError::BadSignature),
    }
}

fn aad(header: &[u8]) -> Vec<u8> {
    [AAD_DOMAIN, header].concat()
}

fn cipher(code: &str, salt: &[u8; SALT_LEN]) -> Result<Aes256Gcm, RequestError> {
    let key = gift::code_key(code, salt).map_err(|_| RequestError::WrongCode)?;
    Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| RequestError::Malformed)
}

/// Checks the fields, the clock and the requester's signature, then seals the request under `code`.
/// A fresh salt (so a fresh key) and nonce every time: sealing the same request twice never reuses a nonce.
pub fn seal(
    fields: &FieldsV2,
    signature: &[u8],
    code: &str,
    now_secs: u64,
) -> Result<String, RequestError> {
    fields.validate()?;
    fields.check_time(now_secs)?;
    let sig = check_signature(fields, signature)?;
    let mut header = [0u8; HEADER_LEN];
    header[0] = VERSION;
    header[1] = SUITE;
    OsRng.fill_bytes(&mut header[2..]);
    let salt: [u8; SALT_LEN] = header[2..2 + SALT_LEN]
        .try_into()
        .map_err(|_| RequestError::Malformed)?;
    let mut plain = Zeroizing::new(Vec::with_capacity(PLAIN_LEN));
    plain.extend_from_slice(&fields.body());
    plain.extend_from_slice(&sig);
    let ct = cipher(code, &salt)?
        .encrypt(
            Nonce::from_slice(&header[2 + SALT_LEN..]),
            Payload {
                msg: plain.as_slice(),
                aad: &aad(&header),
            },
        )
        .map_err(|_| RequestError::Malformed)?;
    let mut envelope = header.to_vec();
    envelope.extend_from_slice(&ct);
    Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(envelope)))
}

/// The header alone, checked without the code: version, suite and length. A queue can hold a link
/// that passed this; only [`open`] proves anything about the request.
pub fn check_envelope(input: &str) -> Result<(), RequestError> {
    envelope(input).map(|_| ())
}

fn envelope(input: &str) -> Result<Vec<u8>, RequestError> {
    if input.len() > MAX_LINK_CHARS {
        return Err(RequestError::Oversized);
    }
    let body = input
        .trim()
        .strip_prefix(PREFIX)
        .ok_or(RequestError::Malformed)?;
    if !body
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(RequestError::BadCharset);
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(body)
        .map_err(|_| RequestError::Malformed)?;
    if bytes.len() != ENVELOPE_LEN {
        return Err(RequestError::Malformed);
    }
    if bytes[0] != VERSION || bytes[1] != SUITE {
        return Err(RequestError::UnsupportedVersion);
    }
    Ok(bytes)
}

/// Opens a v2 link with its code and checks everything: the tag (code, header and ciphertext
/// together), the fields, the requester's signature, then the payer's clock. A wrong code and a
/// changed link fail the same way, on purpose.
pub fn open(
    input: &str,
    code: &str,
    now_secs: u64,
) -> Result<VerifiedPaymentRequestV2, RequestError> {
    let bytes = envelope(input)?;
    let (header, ct) = bytes.split_at(HEADER_LEN);
    let salt: [u8; SALT_LEN] = header[2..2 + SALT_LEN]
        .try_into()
        .map_err(|_| RequestError::Malformed)?;
    let plain = Zeroizing::new(
        cipher(code, &salt)?
            .decrypt(
                Nonce::from_slice(&header[2 + SALT_LEN..]),
                Payload {
                    msg: ct,
                    aad: &aad(header),
                },
            )
            .map_err(|_| RequestError::WrongCode)?,
    );
    let body: &[u8; BODY_LEN] = plain[..BODY_LEN]
        .try_into()
        .map_err(|_| RequestError::Malformed)?;
    let fields = FieldsV2::parse(body)?;
    fields.validate()?;
    check_signature(&fields, &plain[BODY_LEN..])?;
    fields.check_time(now_secs)?;
    Ok(fields.view())
}

#[cfg(test)]
mod tests;
