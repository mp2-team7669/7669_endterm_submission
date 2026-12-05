// @pipeline sign
//! Stealth addresses, the wallet core's side (research/scopes/26-stealth-plan.md; keys and maths in
//! signing/stealth.rs). Node only reads the chain and builds unsigned transactions; Rust decides:
//!   stealth.meta     this wallet's meta-address, and whether main registered it (ERC-6538)
//!   stealth.register main publishes the meta-address: exactly registerKeys(1, meta), PIN-approved
//!   stealth.lookup   a saved contact's meta-address, read from the registry (never typed, never the model's)
//!   batch.prepare    with `stealth: true`, each payment goes to a fresh stealth address of its contact
//!                    (commands/batch.rs; signed and broadcast as any batch)
//!   stealth.scan     every announcement in a block range, recognised here with the viewing key
//!   stealth.list     what scanning found, with balances
//!   stealth.sweep    one found address's whole balance to a saved contact (spending it directly), or to
//!                    one of your own accounts only with `linkOk` (that links them publicly)
use alloy_primitives::Address;
use serde_json::{Value, json};
use std::time::Duration;
use zeroize::Zeroizing;

use super::backend::Backend;
use super::batch::{Resolved, sepolia_contacts};
use super::gift::claim::{SweepNode, sweep};
use crate::error::AppError;
use crate::secrets;
use crate::signing::batch_amounts::Asset;
use crate::signing::batch_decode::Announcement;
use crate::signing::stealth::{self, EPHEMERAL_LEN, MetaAddress, Viewer};
use crate::storage::{Storage, StorageError};
use crate::wallet::store::{self, FoundStealth, MAX_FOUND_STEALTH, StealthRecord};

const NODE_TIMEOUT: Duration = Duration::from_secs(120);
/// Blocks one scan covers (the bridge's MAX_SCAN_BLOCKS), and how far back a wallet's first scan starts
/// (about a week on Sepolia). Older payments: scan again with `fromBlock`.
const SCAN_BLOCKS: u64 = 50_000;

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

fn text<'a>(params: &'a Value, key: &str) -> &'a str {
    params.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// The wallet's stealth record and main address (no PIN: the record opens with the device password).
pub(crate) async fn stealth_record(
    storage: &Storage,
    wallet: &str,
) -> Result<(StealthRecord, Vec<Address>, Address), AppError> {
    let name = super::signing::wallet_name(wallet)?.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let record =
                store::record(dir, profile.ok_or(StorageError::Locked)?, &name).map_err(refuse)?;
            let own: Vec<Address> = record
                .accounts
                .iter()
                .filter_map(|a| a.address.parse().ok())
                .chain(record.agent.as_deref().and_then(|a| a.parse().ok()))
                .collect();
            let main = *own
                .first()
                .ok_or_else(|| refuse("This wallet has no accounts."))?;
            let stealth = record
                .stealth
                .ok_or_else(|| refuse(store::WalletError::NoStealth))?;
            Ok((stealth, own, main))
        })
        .await
}

/// What the registry holds for `account` under scheme 1: a valid meta-address, or None. A malformed
/// entry (including the single-key form) is treated as none: nobody gets paid at an address we can't check.
pub(crate) fn registered(
    backend: &Backend,
    account: Address,
) -> Result<Option<MetaAddress>, AppError> {
    let v = backend.call_internal(
        "internal.stealth.meta",
        json!({ "address": account.to_checksum(None) }),
        NODE_TIMEOUT,
    )?;
    let Some(h) = v.get("meta").and_then(Value::as_str) else {
        return Ok(None);
    };
    let bytes = hex::decode(h.trim_start_matches("0x")).map_err(refuse)?;
    Ok(MetaAddress::from_bytes(&bytes).ok())
}

/// `stealth.meta { wallet }`: `{ meta, registered }`.
pub(crate) async fn meta(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (record, _, main) = stealth_record(storage, text(params, "wallet")).await?;
    let ours = MetaAddress::parse(&record.meta).map_err(refuse)?;
    let on_chain = registered(backend, main)?;
    Ok(json!({
        "meta": record.meta,
        "main": main.to_checksum(None),
        "registered": on_chain.as_ref() == Some(&ours),
        "registeredOther": on_chain.is_some_and(|m| m != ours),
    }))
}

/// `stealth.register { wallet, pin }`: main calls `registerKeys(1, meta)` on the registry. This ties
/// the meta-address to main publicly, which is the point: senders look it up there. Payments to the
/// stealth addresses stay unlinked. Node builds and broadcasts; Rust checks the exact call and signs.
pub(crate) async fn register(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = super::signing::wallet_name(text(params, "wallet"))?.to_owned();
    let allow_high_gas = params
        .get("allowHighGas")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let pin = Zeroizing::new(text(params, "pin").to_owned());
    secrets::validate_pin(&pin).map_err(refuse)?;
    let (record, _, main) = stealth_record(storage, &wallet).await?;
    let meta = MetaAddress::parse(&record.meta).map_err(refuse)?;
    if registered(backend, main)?.as_ref() == Some(&meta) {
        return Err(refuse(
            "This wallet's stealth address is already registered.",
        ));
    }
    let prepared = backend.call_internal(
        "internal.stealth.prepareRegister",
        json!({
            "from": main.to_checksum(None),
            "meta": format!("0x{}", hex::encode(meta.to_bytes())),
            "allowHighGas": allow_high_gas,
        }),
        NODE_TIMEOUT,
    )?;
    let unsigned = prepared
        .get("unsigned")
        .and_then(Value::as_str)
        .and_then(|h| hex::decode(h.strip_prefix("0x")?).ok())
        .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
    let what = json!({
        "purpose": "stealth_register",
        "wallet": wallet,
        "from": main,
        "meta": record.meta,
    });
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let policy = super::signing::wallet_policy(dir, profile, &wallet)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let key = crate::signing::sign::signer(&secret, 0).map_err(refuse)?;
            stealth::sign_register_with(&unsigned, &meta, main, &key, &policy, allow_high_gas)
                .map_err(refuse)
        })
        .await;
    storage
        .ledger_signing(what, &outcome, |s| json!({ "txHash": s.hash }))
        .await;
    let signed = outcome?;
    backend.call_internal(
        "internal.stealth.broadcastRegister",
        json!({
            "from": main.to_checksum(None),
            "raw": format!("0x{}", hex::encode(&signed.raw)),
        }),
        NODE_TIMEOUT,
    )
}

fn contact_address(contacts: &[(String, Address)], name: &str) -> Result<Address, AppError> {
    let found: Vec<_> = contacts
        .iter()
        .filter(|(n, _)| n.trim().eq_ignore_ascii_case(name.trim()))
        .collect();
    match found.as_slice() {
        [(_, a)] => Ok(*a),
        [] => Err(refuse(format!("There's no saved contact called '{name}'."))),
        _ => Err(refuse(format!(
            "More than one contact is called '{name}'; choose one."
        ))),
    }
}

/// `stealth.lookup { contact }`: `{ contact, address, meta }`, `meta` null when they have none.
pub(crate) async fn lookup(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let name = text(params, "contact");
    let address = contact_address(&sepolia_contacts(storage).await?, name)?;
    let meta = registered(backend, address)?;
    Ok(json!({
        "contact": name,
        "address": address.to_checksum(None),
        "meta": meta.map(|m| m.uri()),
    }))
}

/// A batch's payments moved to stealth addresses.
pub(crate) struct StealthBatch {
    pub payments: Vec<Resolved>,
    /// One per payment, in order.
    pub announcements: Vec<Announcement>,
    /// Each stealth address with the contact it was made for (the review shows and judges it as a
    /// payment to them).
    pub payees: Vec<(Address, Address)>,
}

/// A stealth address can only be swept of ETH (it holds no gas to move a token), so a stealth batch pays
/// ETH only; a token payment would be stranded there.
fn eth_only(payments: &[Resolved]) -> Result<(), AppError> {
    match payments.iter().position(|p| p.step.asset != Asset::Eth) {
        Some(i) => Err(refuse(format!(
            "Payment {}: stealth payments are ETH only. Pay their address instead, or send ETH.",
            i + 1
        ))),
        None => Ok(()),
    }
}

/// A stealth batch: each resolved payment (to a saved contact) becomes a payment to a fresh stealth
/// address of that contact, with its announcement.
pub(crate) fn to_stealth(
    backend: &Backend,
    payments: Vec<Resolved>,
) -> Result<StealthBatch, AppError> {
    eth_only(&payments)?;
    let mut out = Vec::with_capacity(payments.len());
    let mut announcements = Vec::with_capacity(payments.len());
    let mut payees = Vec::with_capacity(payments.len());
    for (i, p) in payments.into_iter().enumerate() {
        let meta = registered(backend, p.to)?.ok_or_else(|| {
            refuse(format!(
                "Payment {}: no stealth address is registered for this recipient. Pay their address instead.",
                i + 1
            ))
        })?;
        let g = stealth::generate(&meta).map_err(refuse)?;
        out.push(Resolved {
            to: g.address,
            step: p.step,
        });
        announcements.push(Announcement {
            stealth: g.address,
            ephemeral: g.ephemeral,
            view_tag: g.view_tag,
        });
        payees.push((g.address, p.to));
    }
    Ok(StealthBatch {
        payments: out,
        announcements,
        payees,
    })
}

/// The announcements in Node's answer that are payments to us: a view tag (the metadata's first byte)
/// and a 33-byte key, and an address that derives exactly from our keys. Anything else is skipped.
fn recognise(viewer: &Viewer, announcements: &[Value]) -> Vec<FoundStealth> {
    announcements
        .iter()
        .filter_map(|a| {
            let address: Address = a.get("stealth")?.as_str()?.parse().ok()?;
            let hexed = |k: &str| hex::decode(a.get(k)?.as_str()?.strip_prefix("0x")?).ok();
            let ephemeral = hexed("ephemeral").filter(|e| e.len() == EPHEMERAL_LEN)?;
            let view_tag = *hexed("metadata")?.first()?;
            if !viewer.recognises(address, &ephemeral, view_tag) {
                return None;
            }
            let block =
                u64::from_str_radix(a.get("block")?.as_str()?.strip_prefix("0x")?, 16).ok()?;
            Some(FoundStealth {
                address: address.to_checksum(None),
                ephemeral: hex::encode(ephemeral),
                block,
                tx_hash: a.get("txHash")?.as_str()?.to_owned(),
            })
        })
        .collect()
}

/// `stealth.scan { wallet, fromBlock? }`: scans up to SCAN_BLOCKS blocks from the cursor (or from
/// `fromBlock`, to look further back) and records new payments. `{ from, to, head, found, done }`.
pub(crate) async fn scan(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = super::signing::wallet_name(text(params, "wallet"))?.to_owned();
    let (record, _, _) = stealth_record(storage, &wallet).await?;
    let meta = MetaAddress::parse(&record.meta).map_err(refuse)?;
    let viewing = Zeroizing::new(hex::decode(&record.viewing_key).map_err(refuse)?);
    let viewer = Viewer::new(&viewing, &meta).map_err(refuse)?;
    let head = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "head" }),
        NODE_TIMEOUT,
    )?;
    let head = head
        .as_str()
        .and_then(|h| u64::from_str_radix(h.strip_prefix("0x")?, 16).ok())
        .ok_or_else(|| refuse("The latest block couldn't be read."))?;
    let from = match params.get("fromBlock") {
        Some(v) => v
            .as_u64()
            .filter(|b| *b <= head)
            .ok_or_else(|| refuse("'fromBlock' must be a block number up to the latest."))?,
        None => record
            .next_block
            .unwrap_or_else(|| head.saturating_sub(SCAN_BLOCKS - 1)),
    };
    if from > head {
        return Ok(json!({ "from": from, "to": head, "head": head, "found": 0, "done": true }));
    }
    let to = head.min(from + SCAN_BLOCKS - 1);
    let answer = backend.call_internal(
        "internal.stealth.announcements",
        json!({ "fromBlock": from.to_string(), "toBlock": to.to_string() }),
        NODE_TIMEOUT,
    )?;
    let announced = answer
        .get("announcements")
        .and_then(Value::as_array)
        .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
    let found = recognise(&viewer, announced);
    let added = storage
        .wallet_files(false, move |dir, profile, _| {
            store::update_stealth(dir, profile.ok_or(StorageError::Locked)?, &wallet, |s| {
                let before = s.found.len();
                for f in found {
                    if s.found.len() < MAX_FOUND_STEALTH
                        && !s.found.iter().any(|k| k.address == f.address)
                    {
                        s.found.push(f);
                    }
                }
                s.next_block = Some(s.next_block.map_or(to + 1, |n| n.max(to + 1)));
                s.found.len() - before
            })
            .map_err(refuse)
        })
        .await?;
    Ok(json!({ "from": from, "to": to, "head": head, "found": added, "done": to == head }))
}

/// `stealth.list { wallet }`: each found address with its balance (read on its own circuit).
pub(crate) async fn list(
    node: &dyn SweepNode,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (record, _, _) = stealth_record(storage, text(params, "wallet")).await?;
    let rows = record
        .found
        .iter()
        .map(|f| {
            let address: Address = f.address.parse().map_err(refuse)?;
            let state = node.state(address)?;
            let (balance, spent) = (state.balance, state.nonce > 0);
            Ok(json!({
                "address": f.address,
                "block": f.block,
                "txHash": f.tx_hash,
                "balanceWei": balance.to_string(),
                "spent": spent,
            }))
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    Ok(json!({ "meta": record.meta, "nextBlock": record.next_block, "found": rows }))
}

/// Where a stealth balance may go: when `contacts` is `Some` (app), a saved contact or one of your
/// own accounts with `linkOk`; when `None` (terminal CLI, no address book), any non-zero typed
/// address or one of your own accounts with `linkOk`.
pub(crate) fn destination_ok_with(
    to: Address,
    contacts: Option<&[Address]>,
    own: &[Address],
    link_ok: bool,
) -> Result<(), AppError> {
    if to.is_zero() {
        return Err(refuse("The destination cannot be the zero address."));
    }
    if own.contains(&to) {
        return if link_ok {
            Ok(())
        } else {
            Err(refuse(
                "Moving this to your own account links the two publicly. Confirm that you accept this, or pay a contact from it directly.",
            ))
        };
    }
    match contacts {
        None => Ok(()),
        Some(list) if list.contains(&to) => Ok(()),
        Some(_) => Err(refuse(
            "A stealth balance can go only to a saved contact or to one of your own accounts.",
        )),
    }
}

#[cfg(test)]
fn destination_ok(
    to: Address,
    contacts: &[Address],
    own: &[Address],
    link_ok: bool,
) -> Result<(), AppError> {
    destination_ok_with(to, Some(contacts), own, link_ok)
}

/// `stealth.sweep { wallet, address, to, pin, linkOk? }`: app path (saved contacts, or own with `linkOk`).
pub(crate) async fn sweep_found(
    node: &dyn SweepNode,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    sweep_found_inner(node, storage, params, false).await
}

/// Terminal CLI `wallet.stealthSweep`: allows typed `0x...` destinations (terminal has no contacts),
/// still requiring `linkOk` when `to` is one of the wallet's own accounts.
pub(crate) async fn sweep_found_terminal(
    node: &dyn SweepNode,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    sweep_found_inner(node, storage, params, true).await
}

async fn sweep_found_inner(
    node: &dyn SweepNode,
    storage: &Storage,
    params: &Value,
    allow_typed_destination: bool,
) -> Result<Value, AppError> {
    let wallet = super::signing::wallet_name(text(params, "wallet"))?.to_owned();
    let from: Address = text(params, "address")
        .parse()
        .map_err(|_| refuse("'address' must be an address."))?;
    let to: Address = text(params, "to")
        .parse()
        .map_err(|_| refuse("'to' must be an address."))?;
    if to == from {
        return Err(refuse(
            "The destination must differ from the stealth address.",
        ));
    }
    let link_ok = params.get("linkOk").and_then(Value::as_bool) == Some(true);
    let pin = Zeroizing::new(text(params, "pin").to_owned());
    secrets::validate_pin(&pin).map_err(refuse)?;

    let (record, own, _) = stealth_record(storage, &wallet).await?;
    let found = record
        .found
        .iter()
        .find(|f| f.address.parse::<Address>().ok() == Some(from))
        .ok_or_else(|| refuse("That isn't one of this wallet's stealth addresses. Scan first."))?;
    let ephemeral = hex::decode(&found.ephemeral).map_err(refuse)?;
    if allow_typed_destination {
        destination_ok_with(to, None, &own, link_ok)?;
    } else {
        let contacts: Vec<Address> = sepolia_contacts(storage)
            .await?
            .into_iter()
            .map(|(_, a)| a)
            .collect();
        destination_ok_with(to, Some(&contacts), &own, link_ok)?;
    }

    let what = json!({ "purpose": "stealth_sweep", "wallet": wallet, "from": from, "to": to });
    let outcome = async {
        let (signer, policy) = storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                let file = store::key_file(dir, &wallet).map_err(refuse)?;
                let policy = super::signing::wallet_policy(dir, profile, &wallet)?;
                let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
                let keys = stealth::Keys::derive(&secret).map_err(refuse)?;
                let signer = keys.spending_key(from, &ephemeral).map_err(refuse)?;
                Ok((signer, policy))
            })
            .await?;
        let (done, value, _) = sweep(node, &signer, to, &own, &policy)?;
        Ok(json!({ "hash": done.hash, "status": done.status, "valueWei": value.to_string() }))
    }
    .await;
    storage
        .ledger_signing(what, &outcome, |r| json!({ "txHash": r["hash"] }))
        .await;
    outcome
}

#[cfg(test)]
mod tests;
