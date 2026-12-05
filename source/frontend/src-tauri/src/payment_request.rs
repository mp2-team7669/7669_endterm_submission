// @pipeline payment-links
//! Signed native-ETH payment requests: the one canonical format (`paws://pay/v1/<hex>`).
//!
//! A request is signed by the recipient's own key (EIP-191 over [`Fields::message`], through the same
//! signing code as `message.sign`), so the payer's PAWS can check it locally: changing the recipient,
//! amount, chain, asset or request id breaks the signature. The link carries everything; nothing is
//! looked up on a server. Only this module builds or parses the format.
//!
//! Replay: a link is a request, not an authorization. Paying it again needs a new review and PIN,
//! and its signed fields can't change. Expiry is deferred (not in v1).
//!
//! Binary layout (big-endian), hex-encoded lowercase after the prefix:
//! version (1) | request id (16) | chain id (4) | recipient (20) | asset (1) | amount wei (32) |
//! created at, unix seconds (4) | signature r‖s‖v (65)  = 143 bytes, 286 hex characters.

use alloy_primitives::{Address, Signature, U256};
use serde::Serialize;

pub const LINK_PREFIX: &str = "paws://pay/v1/";
/// Longest input looked at; anything longer is refused unread.
pub const MAX_LINK_CHARS: usize = 512;
pub const CHAIN_ID: u32 = 11_155_111;

const VERSION: u8 = 1;
const ASSET_ETH: u8 = 0;
const BODY_LEN: usize = 1 + 16 + 4 + 20 + 1 + 32 + 4;
const PAYLOAD_LEN: usize = BODY_LEN + 65;
const WEI_PER_ETH: u128 = 1_000_000_000_000_000_000;
/// Amounts have at most 9 decimals (whole gwei).
const WEI_PER_GWEI: u128 = 1_000_000_000;
/// The most a request can ask for. The payer's own signing policy is still the real limit.
const MAX_AMOUNT_WEI: u128 = WEI_PER_ETH;

/// Why a request was refused. Messages are fixed: they never echo the input.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RequestError {
    #[error("This payment request is too long.")]
    Oversized,
    #[error("This payment request was made by a newer version of PAWS.")]
    UnsupportedVersion,
    #[error("This isn't a PAWS payment request.")]
    Malformed,
    #[error("This payment request has characters it can't contain.")]
    BadCharset,
    #[error("This payment request is for another network. PAWS pays requests on Sepolia only.")]
    WrongChain,
    #[error("This payment request is for an asset PAWS can't pay (native ETH only).")]
    UnsupportedAsset,
    #[error("The requested amount must be more than 0.")]
    ZeroAmount,
    #[error("The requested amount can have at most 9 decimals.")]
    TooPrecise,
    #[error("The requested amount is above the 1 ETH limit for payment requests.")]
    TooLarge,
    #[error("This payment request names no valid recipient.")]
    BadRecipient,
    #[error("This payment request has no valid creation time.")]
    BadTime,
    #[error("This payment request's signature is malformed.")]
    BadSignature,
    #[error("This payment request wasn't signed by its recipient: it may have been changed.")]
    WrongSigner,
    /// v2: a wrong code and a changed link are indistinguishable (the AES-GCM tag fails either way).
    #[error("The code is wrong, or the payment link was changed.")]
    WrongCode,
    #[error("This payment request has expired. Ask for a new one.")]
    Expired,
    #[error("This payment request was made in the future. Check this computer's clock.")]
    NotYetValid,
    #[error("This payment request lasts longer than the 7-day limit.")]
    TooLong,
    #[error("This payment link is private: open it with the five-word code that came with it.")]
    NeedsCode,
}

pub mod v2;

/// The signed fields. Chain (Sepolia) and asset (ETH) are fixed in v1 but still signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fields {
    pub request_id: [u8; 16],
    pub recipient: Address,
    pub amount_wei: U256,
    pub created_at: u32,
}

/// What the app and the terminal get back: only checked values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedPaymentRequest {
    pub link: String,
    pub request_id: String,
    pub chain_id: u32,
    pub network: String,
    pub asset: String,
    /// EIP-55.
    pub recipient: String,
    /// Exact integer wei, decimal digits.
    pub amount_wei: String,
    /// The same amount in ETH, exact (no rounding).
    pub amount: String,
    pub created_at: u32,
}

impl Fields {
    pub fn validate(&self) -> Result<(), RequestError> {
        if self.recipient == Address::ZERO {
            return Err(RequestError::BadRecipient);
        }
        if self.created_at == 0 {
            return Err(RequestError::BadTime);
        }
        check_amount(self.amount_wei)
    }

    /// The exact text the recipient signs (EIP-191). Rebuilt from the fields when checking, so a
    /// signature over any other text never verifies.
    pub fn message(&self) -> String {
        format!(
            "Payment request v1\nPay to: {}\nAmount: {} ETH ({} wei)\nAsset: ETH (native)\nNetwork: Sepolia (chain id {CHAIN_ID})\nRequest ID: {}\nCreated: {} (unix time)",
            self.recipient.to_checksum(None),
            eth_string(self.amount_wei),
            self.amount_wei,
            hex::encode(self.request_id),
            self.created_at,
        )
    }

    #[cfg(test)]
    fn body(&self) -> [u8; BODY_LEN] {
        let mut b = [0u8; BODY_LEN];
        b[0] = VERSION;
        b[1..17].copy_from_slice(&self.request_id);
        b[17..21].copy_from_slice(&CHAIN_ID.to_be_bytes());
        b[21..41].copy_from_slice(self.recipient.as_slice());
        b[41] = ASSET_ETH;
        b[42..74].copy_from_slice(&self.amount_wei.to_be_bytes::<32>());
        b[74..78].copy_from_slice(&self.created_at.to_be_bytes());
        b
    }

    fn view(&self, link: String) -> VerifiedPaymentRequest {
        VerifiedPaymentRequest {
            link,
            request_id: hex::encode(self.request_id),
            chain_id: CHAIN_ID,
            network: "Sepolia".into(),
            asset: "ETH".into(),
            recipient: self.recipient.to_checksum(None),
            amount_wei: self.amount_wei.to_string(),
            amount: eth_string(self.amount_wei),
            created_at: self.created_at,
        }
    }
}

/// Above 0, whole gwei, at most [`MAX_AMOUNT_WEI`].
pub fn check_amount(wei: U256) -> Result<(), RequestError> {
    if wei.is_zero() {
        return Err(RequestError::ZeroAmount);
    }
    if wei > U256::from(MAX_AMOUNT_WEI) {
        return Err(RequestError::TooLarge);
    }
    if wei % U256::from(WEI_PER_GWEI) != U256::ZERO {
        return Err(RequestError::TooPrecise);
    }
    Ok(())
}

/// Exact decimal ETH, trailing zeros dropped ("0.001", "1").
pub(crate) fn eth_string(wei: U256) -> String {
    let whole = wei / U256::from(WEI_PER_ETH);
    let frac = wei % U256::from(WEI_PER_ETH);
    if frac.is_zero() {
        return whole.to_string();
    }
    let digits = format!("{:0>18}", frac.to_string());
    format!("{whole}.{}", digits.trim_end_matches('0'))
}

/// A canonical signature: 65 bytes, v 27/28, low s, recovering to `recipient` over the fields' text.
fn check_signature(fields: &Fields, raw: &[u8]) -> Result<[u8; 65], RequestError> {
    let raw: [u8; 65] = raw.try_into().map_err(|_| RequestError::BadSignature)?;
    if !matches!(raw[64], 27 | 28) {
        return Err(RequestError::BadSignature);
    }
    let sig = Signature::from_raw_array(&raw).map_err(|_| RequestError::BadSignature)?;
    if sig.normalize_s().is_some() || sig.as_bytes() != raw {
        return Err(RequestError::BadSignature);
    }
    match sig.recover_address_from_msg(fields.message().as_bytes()) {
        Ok(signer) if signer == fields.recipient => Ok(raw),
        Ok(_) => Err(RequestError::WrongSigner),
        Err(_) => Err(RequestError::BadSignature),
    }
}

/// Checks the fields and the recipient's signature over them, and returns the link. Tests only: PAWS
/// makes v2 requests now (v2.rs); v1 links are still verified.
#[cfg(test)]
pub fn encode(fields: &Fields, signature: &[u8]) -> Result<VerifiedPaymentRequest, RequestError> {
    fields.validate()?;
    let sig = check_signature(fields, signature)?;
    let mut payload = Vec::with_capacity(PAYLOAD_LEN);
    payload.extend_from_slice(&fields.body());
    payload.extend_from_slice(&sig);
    Ok(fields.view(format!("{LINK_PREFIX}{}", hex::encode(payload))))
}

/// Parses a link strictly (surrounding whitespace aside) and checks everything, the signature last.
pub fn verify(input: &str) -> Result<VerifiedPaymentRequest, RequestError> {
    if input.len() > MAX_LINK_CHARS {
        return Err(RequestError::Oversized);
    }
    let link = input.trim();
    let hex_part = match link.strip_prefix(LINK_PREFIX) {
        Some(rest) => rest,
        // A v2 link needs its code (v2::open); never read as v1.
        None if link.starts_with(v2::PREFIX) => return Err(RequestError::NeedsCode),
        None if link.starts_with("paws://pay/v") => return Err(RequestError::UnsupportedVersion),
        None => return Err(RequestError::Malformed),
    };
    if !hex_part
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(RequestError::BadCharset);
    }
    if hex_part.len() != PAYLOAD_LEN * 2 {
        return Err(RequestError::Malformed);
    }
    let bytes = hex::decode(hex_part).map_err(|_| RequestError::BadCharset)?;
    if bytes[0] != VERSION {
        return Err(RequestError::UnsupportedVersion);
    }
    let chain = u32::from_be_bytes(
        bytes[17..21]
            .try_into()
            .map_err(|_| RequestError::Malformed)?,
    );
    if chain != CHAIN_ID {
        return Err(RequestError::WrongChain);
    }
    if bytes[41] != ASSET_ETH {
        return Err(RequestError::UnsupportedAsset);
    }
    let fields = Fields {
        request_id: bytes[1..17]
            .try_into()
            .map_err(|_| RequestError::Malformed)?,
        recipient: Address::from_slice(&bytes[21..41]),
        amount_wei: U256::from_be_slice(&bytes[42..74]),
        created_at: u32::from_be_bytes(
            bytes[74..78]
                .try_into()
                .map_err(|_| RequestError::Malformed)?,
        ),
    };
    fields.validate()?;
    check_signature(&fields, &bytes[BODY_LEN..])?;
    Ok(fields.view(link.to_owned()))
}

/// Parses "0.001"-style ETH (at most 9 decimals) into wei. Used by the terminal's request creation.
pub fn parse_eth(text: &str) -> Result<U256, RequestError> {
    let (whole, frac) = text.split_once('.').unwrap_or((text, ""));
    let ok = !whole.is_empty()
        && whole.bytes().all(|b| b.is_ascii_digit())
        && frac.bytes().all(|b| b.is_ascii_digit())
        && (whole == "0" || !whole.starts_with('0'))
        && !(text.contains('.') && frac.is_empty());
    if !ok || whole.len() > 2 {
        return Err(RequestError::TooLarge);
    }
    if frac.len() > 9 {
        return Err(RequestError::TooPrecise);
    }
    let whole: u128 = whole.parse().map_err(|_| RequestError::TooLarge)?;
    let frac_wei: u128 = format!("{frac:0<9}")
        .parse::<u128>()
        .map_err(|_| RequestError::TooPrecise)?
        * WEI_PER_GWEI;
    let wei = U256::from(whole * WEI_PER_ETH + frac_wei);
    check_amount(wei)?;
    Ok(wei)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::B256;
    use alloy_signer::SignerSync;
    use alloy_signer_local::PrivateKeySigner;

    // Throwaway keys for tests only (fixed bytes, never funded).
    fn signer(n: u8) -> PrivateKeySigner {
        PrivateKeySigner::from_bytes(&B256::from([n; 32])).unwrap()
    }

    fn fields(by: &PrivateKeySigner) -> Fields {
        Fields {
            request_id: [0xab; 16],
            recipient: by.address(),
            amount_wei: U256::from(1_000_000_000_000_000u128), // 0.001 ETH
            created_at: 1_764_500_000,
        }
    }

    fn sign(by: &PrivateKeySigner, f: &Fields) -> [u8; 65] {
        by.sign_message_sync(f.message().as_bytes())
            .unwrap()
            .as_bytes()
    }

    fn link(by: &PrivateKeySigner, f: &Fields) -> String {
        encode(f, &sign(by, f)).unwrap().link
    }

    /// Flips one hex digit of the payload at byte `at`, keeping lowercase hex.
    fn tamper(link: &str, at: usize) -> String {
        let mut s: Vec<char> = link.chars().collect();
        let i = LINK_PREFIX.len() + at * 2 + 1;
        s[i] = if s[i] == '0' { '1' } else { '0' };
        s.into_iter().collect()
    }

    #[test]
    fn round_trip_returns_the_signed_values() {
        let k = signer(7);
        let f = fields(&k);
        let made = encode(&f, &sign(&k, &f)).unwrap();
        assert_eq!(made.link.len(), LINK_PREFIX.len() + PAYLOAD_LEN * 2);
        let got = verify(&made.link).unwrap();
        assert_eq!(got, made);
        assert_eq!(got.amount, "0.001");
        assert_eq!(got.amount_wei, "1000000000000000");
        assert_eq!(got.recipient, k.address().to_checksum(None));
        assert_eq!(
            (got.chain_id, got.network.as_str(), got.asset.as_str()),
            (11_155_111, "Sepolia", "ETH")
        );
        // Pasted with surrounding whitespace: the same request.
        assert_eq!(
            verify(&format!("  {}\n", made.link)).unwrap().request_id,
            got.request_id
        );
    }

    #[test]
    fn the_signed_text_names_every_field() {
        let f = fields(&signer(7));
        let m = f.message();
        for part in [
            "Payment request v1",
            &f.recipient.to_checksum(None),
            "Amount: 0.001 ETH (1000000000000000 wei)",
            "Asset: ETH (native)",
            "chain id 11155111",
            &hex::encode(f.request_id),
            "Created: 1764500000",
        ] {
            assert!(m.contains(part), "{part} missing from {m}");
        }
    }

    #[test]
    fn every_signed_field_tampered_breaks_it() {
        let k = signer(7);
        let good = link(&k, &fields(&k));
        for (at, name) in [
            (1, "request id"),
            (16, "request id end"),
            (21, "recipient"),
            (40, "recipient end"),
            (73, "amount"),
            (77, "created at"),
        ] {
            let bad = tamper(&good, at);
            assert!(verify(&bad).is_err(), "{name} change was accepted");
        }
        // The fields an attacker would target fail as a bad signature or a refused value, never pass.
        assert_eq!(verify(&tamper(&good, 21)), Err(RequestError::WrongSigner));
        assert_eq!(verify(&tamper(&good, 1)), Err(RequestError::WrongSigner));
    }

    #[test]
    fn a_new_amount_or_recipient_keeping_the_old_signature_fails() {
        let k = signer(7);
        let f = fields(&k);
        let sig = sign(&k, &f);
        let more = Fields {
            amount_wei: U256::from(2_000_000_000_000_000u128),
            ..f.clone()
        };
        assert_eq!(encode(&more, &sig), Err(RequestError::WrongSigner));
        let other = Fields {
            recipient: signer(9).address(),
            ..f
        };
        assert_eq!(encode(&other, &sig), Err(RequestError::WrongSigner));
    }

    #[test]
    fn signed_by_someone_else_fails() {
        let (k, attacker) = (signer(7), signer(9));
        let f = fields(&k);
        assert_eq!(
            encode(&f, &sign(&attacker, &f)),
            Err(RequestError::WrongSigner)
        );
    }

    #[test]
    fn chain_version_and_asset_are_checked() {
        let k = signer(7);
        let good = link(&k, &fields(&k));
        assert_eq!(verify(&tamper(&good, 20)), Err(RequestError::WrongChain));
        assert_eq!(
            verify(&tamper(&good, 0)),
            Err(RequestError::UnsupportedVersion)
        );
        assert_eq!(
            verify(&tamper(&good, 41)),
            Err(RequestError::UnsupportedAsset)
        );
        assert_eq!(
            verify(&good.replace("/v1/", "/v2/")),
            Err(RequestError::NeedsCode)
        );
        assert_eq!(
            verify(&good.replace("/v1/", "/v3/")),
            Err(RequestError::UnsupportedVersion)
        );
    }

    #[test]
    fn malformed_truncated_oversized_and_bad_charset_are_refused() {
        let k = signer(7);
        let good = link(&k, &fields(&k));
        assert_eq!(
            verify(&good[..good.len() - 2]),
            Err(RequestError::Malformed)
        );
        assert_eq!(verify(&format!("{good}00")), Err(RequestError::Malformed));
        assert_eq!(
            verify(&"a".repeat(MAX_LINK_CHARS + 1)),
            Err(RequestError::Oversized)
        );
        assert_eq!(
            verify(&good.to_uppercase().replace("PAWS://PAY/V1/", LINK_PREFIX)),
            Err(RequestError::BadCharset)
        );
        assert_eq!(
            verify(&format!("{good}?x=1")),
            Err(RequestError::BadCharset)
        );
        assert_eq!(
            verify(&good.replace("paws://", "https://")),
            Err(RequestError::Malformed)
        );
        assert_eq!(verify(""), Err(RequestError::Malformed));
        assert_eq!(
            verify(&format!("{LINK_PREFIX}zz")),
            Err(RequestError::BadCharset)
        );
    }

    #[test]
    fn amounts_zero_too_precise_and_too_large_are_refused() {
        let k = signer(7);
        for (wei, err) in [
            (U256::ZERO, RequestError::ZeroAmount),
            (
                U256::from(1_000_000_000_000_001u128),
                RequestError::TooPrecise,
            ),
            (
                U256::from(MAX_AMOUNT_WEI + WEI_PER_GWEI),
                RequestError::TooLarge,
            ),
        ] {
            let f = Fields {
                amount_wei: wei,
                ..fields(&k)
            };
            assert_eq!(encode(&f, &sign(&k, &f)), Err(err));
        }
        let max = Fields {
            amount_wei: U256::from(MAX_AMOUNT_WEI),
            ..fields(&k)
        };
        assert!(encode(&max, &sign(&k, &max)).is_ok());
    }

    #[test]
    fn malformed_and_non_canonical_signatures_are_refused() {
        let k = signer(7);
        let f = fields(&k);
        let sig = sign(&k, &f);
        assert_eq!(encode(&f, &sig[..64]), Err(RequestError::BadSignature));
        let mut v0 = sig;
        v0[64] -= 27; // v as 0/1: valid elsewhere, not canonical here
        assert_eq!(encode(&f, &v0), Err(RequestError::BadSignature));
        // The high-s twin of a valid signature recovers the same signer: refused (one encoding per request).
        let parsed = Signature::from_raw_array(&sig).unwrap();
        let n = U256::from_str_radix(
            "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
            16,
        )
        .unwrap();
        let high = Signature::new(parsed.r(), n - parsed.s(), !parsed.v());
        assert_eq!(
            encode(&f, &high.as_bytes()),
            Err(RequestError::BadSignature)
        );
        assert_eq!(encode(&f, &[0u8; 65]), Err(RequestError::BadSignature));
    }

    #[test]
    fn zero_recipient_and_time_are_refused() {
        let k = signer(7);
        let f = Fields {
            created_at: 0,
            ..fields(&k)
        };
        assert_eq!(encode(&f, &sign(&k, &f)), Err(RequestError::BadTime));
        let z = Fields {
            recipient: Address::ZERO,
            ..fields(&k)
        };
        assert_eq!(z.validate(), Err(RequestError::BadRecipient));
    }

    #[test]
    fn replay_is_the_same_request() {
        // A copied link verifies to exactly the same signed fields every time; nothing in it can change.
        let k = signer(7);
        let l = link(&k, &fields(&k));
        assert_eq!(verify(&l).unwrap(), verify(&l).unwrap());
    }

    #[test]
    fn eth_amounts_parse_exactly() {
        assert_eq!(
            parse_eth("0.001").unwrap(),
            U256::from(1_000_000_000_000_000u128)
        );
        assert_eq!(parse_eth("1").unwrap(), U256::from(WEI_PER_ETH));
        assert_eq!(parse_eth("0.000000001").unwrap(), U256::from(WEI_PER_GWEI));
        assert_eq!(parse_eth("0.0000000001"), Err(RequestError::TooPrecise));
        assert_eq!(parse_eth("0"), Err(RequestError::ZeroAmount));
        assert_eq!(parse_eth("2"), Err(RequestError::TooLarge));
        for bad in ["", ".5", "1.", "01", "-1", "1e3", "0x1", "1,5", " 1"] {
            assert!(parse_eth(bad).is_err(), "{bad} was accepted");
        }
    }
}
