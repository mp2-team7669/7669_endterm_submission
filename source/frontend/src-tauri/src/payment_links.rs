// @pipeline payment-links
//! Payment links v2, end to end on the Rust side: what the Tauri commands (`commands/payment_requests.rs`)
//! and the terminal helper (`storage_cli.rs`) both call, so the app and the terminal run the same code.
//!
//! Creating a request (the requester):
//!   1. the wallet's stealth meta-address and viewing key (kept under the device password; no PIN),
//!   2. the next per-wallet index, and from it a one-time receiving address ([`receiving_for`]): its
//!      ephemeral key is HKDF over the viewing key and the index, so a restore from the recovery phrase
//!      finds every request address again by counting indexes; spending it still needs the PIN,
//!   3. the request signed with the PIN (`message.sign`'s path, pause checked before and after),
//!   4. sealed under a fresh five-word code (`payment_request/v2.rs`), saved, and its address watched
//!      by the incoming-payment monitor. The code is returned once and never stored.
//!
//! Opening one (the payer): the link and its code are checked in Rust (`v2::open`), then the payer's
//! replay record and saved contacts add warnings. Opening never prepares, signs or pays anything.
use alloy_primitives::{Address, U256};
use alloy_signer::k256::SecretKey;
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::payment_request::v2::{self, DEFAULT_VALIDITY_SECS, FieldsV2, MAX_VALIDITY_SECS};
use crate::payment_request::{self, CHAIN_ID, RequestError};
use crate::signing::gift;
use crate::signing::stealth::{self, Generated, MetaAddress};
use crate::storage::payment_links::{ReplayRecord, ReplayState, SEPOLIA};
use crate::storage::{Storage, StorageError};
use crate::wallet::store::{self, FoundStealth};

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

/// What the requester gets back. `code` is shown once: share it separately from `link`.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreatedPaymentRequest {
    pub link: String,
    pub code: String,
    pub request_id: String,
    pub requester: String,
    pub receiving: String,
    pub amount: String,
    pub amount_wei: String,
    #[specta(type = f64)]
    pub created_at: u64,
    #[specta(type = f64)]
    pub expires_at: u64,
}

/// A request as the payer sees it after Rust checked it, v1 or v2, with what this profile knows about it.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenedPaymentRequest {
    pub version: u8,
    /// False for v1: anyone who saw the link could read it.
    pub encrypted: bool,
    pub request_id: String,
    pub chain_id: u32,
    pub network: String,
    pub asset: String,
    /// The account that signed the request. A valid signature proves who asked, not that you know them.
    pub requester: String,
    /// The name of the saved contact with the requester's address, if any.
    pub requester_contact: Option<String>,
    /// The address to pay (v1: the requester itself).
    pub receiving: String,
    pub amount: String,
    pub amount_wei: String,
    #[specta(type = f64)]
    pub created_at: u64,
    /// None for v1 (no expiry).
    #[specta(type = Option<f64>)]
    pub expires_at: Option<u64>,
    /// The only account that may pay it (v2), or None.
    pub payer: Option<String>,
    /// Fixed codes: `v1_unencrypted`, `unknown_requester`, `seen_before`, `payment_in_progress`,
    /// `already_paid`, `payer_restricted`.
    pub warnings: Vec<String>,
    /// This profile's record of the request before this opening (None the first time).
    pub replay_before: Option<ReplayRecord>,
}

/// The one-time key behind request `index`'s receiving address: HKDF-SHA256 over the viewing key, so the
/// same wallet always gets the same addresses (and finds them again after a restore) while no one
/// without the viewing key can link them. A rare out-of-range result moves to the next counter.
pub fn ephemeral_for(viewing_key: &[u8; 32], index: u32) -> Result<SecretKey, AppError> {
    let hk = Hkdf::<Sha256>::new(Some(b"paws/pay/v2/receiving"), viewing_key);
    for counter in 0u8..=u8::MAX {
        let mut okm = Zeroizing::new([0u8; 32]);
        let info = [
            &CHAIN_ID.to_be_bytes()[..],
            &index.to_be_bytes(),
            &[counter],
        ]
        .concat();
        hk.expand(&info, okm.as_mut())
            .map_err(|_| refuse("Couldn't derive the receiving address."))?;
        if let Ok(key) = SecretKey::from_slice(okm.as_ref()) {
            return Ok(key);
        }
    }
    Err(refuse("Couldn't derive the receiving address."))
}

/// Request `index`'s receiving address: an ERC-5564 stealth address of the wallet's own meta-address.
pub fn receiving_for(
    meta: &MetaAddress,
    viewing_key: &[u8; 32],
    index: u32,
) -> Result<Generated, AppError> {
    stealth::generate_with(meta, &ephemeral_for(viewing_key, index)?).map_err(refuse)
}

/// What the requester asks for. Everything else (id, times, receiving address) is made in Rust.
pub struct NewRequest {
    pub wallet: String,
    /// The wallet's account that signs the request.
    pub requester: Address,
    pub amount_wei: U256,
    /// Default 24 h, at most 7 days.
    pub validity_secs: Option<u64>,
    pub payer: Option<Address>,
}

/// The requester's side. `pin` signs the request; nothing is saved unless signing and sealing worked.
pub async fn create(
    backend: &Backend,
    storage: &Storage,
    req: NewRequest,
    pin: Zeroizing<String>,
    now_ms: u64,
) -> Result<CreatedPaymentRequest, AppError> {
    let NewRequest {
        wallet,
        requester,
        amount_wei,
        validity_secs,
        payer,
    } = req;
    let wallet = wallet.as_str();
    crate::secrets::validate_pin(&pin).map_err(refuse)?;
    let validity = validity_secs.unwrap_or(DEFAULT_VALIDITY_SECS);
    if validity == 0 || validity > MAX_VALIDITY_SECS {
        return Err(refuse(RequestError::TooLong));
    }
    payment_request::check_amount(amount_wei).map_err(refuse)?;
    let (record, own, _) = crate::commands::stealth::stealth_record(storage, wallet).await?;
    if !own.contains(&requester) {
        return Err(refuse("This wallet has no such account."));
    }
    let meta = MetaAddress::parse(&record.meta).map_err(refuse)?;
    let viewing: Zeroizing<[u8; 32]> = Zeroizing::new(
        hex::decode(&record.viewing_key)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| refuse(store::WalletError::NoStealth))?,
    );
    let index = storage
        .next_payment_request_index(wallet)
        .await
        .map_err(refuse)?;
    let generated = receiving_for(&meta, &viewing, index)?;

    let now = now_ms / 1000;
    let mut request_id = [0u8; 16];
    OsRng.fill_bytes(&mut request_id);
    let fields = FieldsV2 {
        request_id,
        requester,
        receiving: generated.address,
        amount_wei,
        created_at: now,
        expires_at: now + validity,
        payer,
    };
    fields.validate().map_err(refuse)?;
    let signature = crate::commands::signing::messages::sign_text(
        backend,
        storage,
        wallet,
        requester,
        pin,
        fields.message(),
    )
    .await?;
    let code = gift::new_code();
    let link = v2::seal(&fields, &signature, &code, now).map_err(refuse)?;

    storage
        .insert_payment_request(wallet, index, &fields)
        .await
        .map_err(refuse)?;
    // The address joins the wallet's stealth addresses (so `stealth sweep` can spend what arrives)
    // and the incoming-payment monitor (so the request's status follows the chain).
    let name = crate::commands::signing::wallet_name(wallet)?.to_owned();
    let found = FoundStealth {
        address: generated.address.to_checksum(None),
        ephemeral: hex::encode(generated.ephemeral),
        block: 0,
        tx_hash: format!("request:{}", hex::encode(request_id)),
    };
    storage
        .wallet_files(false, move |dir, profile, _| {
            store::update_stealth(dir, profile.ok_or(StorageError::Locked)?, &name, |s| {
                if !s.found.iter().any(|f| f.address == found.address) {
                    s.found.push(found);
                }
            })
            .map_err(refuse)
        })
        .await?;
    storage
        .add_monitored_account(
            SEPOLIA,
            generated.address.into_array(),
            "wallet",
            Some("Payment request"),
            now_ms as i64,
        )
        .await
        .map_err(refuse)?;

    Ok(CreatedPaymentRequest {
        link,
        code: code.as_str().to_owned(),
        request_id: hex::encode(request_id),
        requester: requester.to_checksum(None),
        receiving: generated.address.to_checksum(None),
        amount: payment_request::eth_string(amount_wei),
        amount_wei: amount_wei.to_string(),
        created_at: fields.created_at,
        expires_at: fields.expires_at,
    })
}

/// The payer's side: checks the link in Rust (v2 with its code, or v1), records that this profile has
/// seen and verified it, and adds the warnings. Prepares, signs and pays nothing.
pub async fn open(
    storage: &Storage,
    link: &str,
    code: Option<&str>,
    now_ms: u64,
) -> Result<OpenedPaymentRequest, AppError> {
    let mut opened = if link.trim().starts_with(v2::PREFIX) {
        let code = code
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| refuse(RequestError::NeedsCode))?;
        let r = v2::open(link, code, now_ms / 1000).map_err(refuse)?;
        OpenedPaymentRequest {
            version: 2,
            encrypted: true,
            request_id: r.request_id,
            chain_id: r.chain_id,
            network: r.network,
            asset: r.asset,
            requester: r.requester,
            requester_contact: None,
            receiving: r.receiving,
            amount: r.amount,
            amount_wei: r.amount_wei,
            created_at: r.created_at,
            expires_at: Some(r.expires_at),
            warnings: if r.payer.is_some() {
                vec!["payer_restricted".into()]
            } else {
                vec![]
            },
            payer: r.payer,
            replay_before: None,
        }
    } else {
        let r = payment_request::verify(link).map_err(refuse)?;
        OpenedPaymentRequest {
            version: 1,
            encrypted: false,
            request_id: r.request_id,
            chain_id: r.chain_id,
            network: r.network,
            asset: r.asset,
            requester: r.recipient.clone(),
            requester_contact: None,
            receiving: r.recipient,
            amount: r.amount,
            amount_wei: r.amount_wei,
            created_at: u64::from(r.created_at),
            expires_at: None,
            payer: None,
            warnings: vec!["v1_unencrypted".into()],
            replay_before: None,
        }
    };

    let requester: Address = opened.requester.parse().map_err(refuse)?;
    opened.requester_contact = crate::commands::batch::sepolia_contacts(storage)
        .await?
        .into_iter()
        .find(|(_, a)| *a == requester)
        .map(|(name, _)| name);
    if opened.requester_contact.is_none() {
        opened.warnings.push("unknown_requester".into());
    }

    let id: [u8; 16] = hex::decode(&opened.request_id)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| refuse(RequestError::Malformed))?;
    let before = storage.replay_record(requester, id).await.map_err(refuse)?;
    match before.as_ref().map(|r| r.state) {
        None => {}
        Some(ReplayState::Confirmed) => opened.warnings.push("already_paid".into()),
        Some(ReplayState::PaymentPrepared | ReplayState::Submitted) => {
            opened.warnings.push("payment_in_progress".into())
        }
        Some(_) => opened.warnings.push("seen_before".into()),
    }
    if before
        .as_ref()
        .is_none_or(|r| r.state.may_become(ReplayState::Verified))
    {
        storage
            .advance_replay(requester, id, ReplayState::Verified, None, now_ms as i64)
            .await
            .map_err(refuse)?;
    }
    opened.replay_before = before;
    Ok(opened)
}

/// Whether `link` is shaped like a payment link we could open: v1 fully checked (no secret needed),
/// v2 by its envelope only (its contents need the code). Used before a link is queued.
pub fn check_shape(link: &str) -> Result<(), RequestError> {
    if link.trim().starts_with(v2::PREFIX) {
        v2::check_envelope(link)
    } else {
        payment_request::verify(link).map(|_| ())
    }
}

#[cfg(test)]
mod tests;
