// @pipeline sign
//! The app's send signing (wallet core gates 3 and 9) and the spending policy commands.
//!
//! The manual-send path calls `sign_prepared_send` after the policy check. Rust signs with the PIN
//! entered for this signature. The bridge verifies the signed bytes again
//! (`internal.send.attachSigned`) and broadcasts them on `send.broadcast`.
//!
//! Until the approval window exists, these are reachable from the main window (G1).
use std::path::{Path, PathBuf};
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use alloy_signer::SignerSync;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::State;
use zeroize::Zeroizing;

use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::secrets::{self, KeyFile, SecretError};
use crate::signing::policy_check::{self, Policy, PolicyError, PolicyFile};
use crate::signing::review::context::LocalContext;
use crate::signing::review::ens::{self, EnsLookup};
use crate::signing::review::model::{ReviewExpectation, SigningReview};
use crate::signing::review::{ReviewPurpose, ReviewedSendSwap, cap_review_expiry};
use crate::signing::swap_check::{PairedSwap, Step as SwapStep};
use crate::signing::{self, Approval, BatchApproval, Purpose, decode, sign};
use crate::storage::Storage;
use crate::wallet::store;

pub(crate) mod messages;
pub(crate) use messages::sign_message;

const NODE_TIMEOUT: Duration = Duration::from_secs(15);
const SEPOLIA_CAIP2: &str = "eip155:11155111";

const RAISE_NEEDS_PASSWORD: &str =
    "Raising a spending limit needs your device password as well as your PIN. Nothing changed.";

/// Whether `new` loosens `old`: a higher per-transaction limit or fee cap.
fn raises(old: &Policy, new: &Policy) -> bool {
    new.max_per_tx_wei > old.max_per_tx_wei || new.max_fee_per_tx_wei > old.max_fee_per_tx_wei
}

/// A user-facing refusal: the message is fixed text from our error types, never a secret.
fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

pub(crate) fn wallet_name(name: &str) -> Result<&str, AppError> {
    store::validate_name(name).map_err(refuse)?;
    Ok(name)
}

fn policy_path(dir: &Path, wallet: &str) -> PathBuf {
    dir.join(format!("{wallet}.policy.json"))
}

/// The wallet's policy: its signed policy file if there is one, else the defaults. Once a limit has been set
/// (the record's `policy_seq`), only that exact file counts: a missing or older one is refused (SG-03).
fn read_policy(
    dir: &Path,
    profile: &[u8; 32],
    wallet: &str,
    owner: Address,
) -> Result<Policy, PolicyError> {
    let latest = store::record(dir, profile, wallet)
        .map_err(|_| PolicyError::Corrupt)?
        .policy_seq;
    let path = policy_path(dir, wallet);
    if !path.exists() || store::prior_key_at(&path) {
        return if latest == 0 {
            Ok(Policy::default())
        } else {
            Err(PolicyError::RolledBack)
        };
    }
    let bytes = std::fs::read(&path).map_err(|_| PolicyError::Corrupt)?;
    let file: PolicyFile = serde_json::from_slice(&bytes).map_err(|_| PolicyError::Corrupt)?;
    policy_check::load(&file, wallet, owner, latest)
}

/// `wallet`'s spending policy, read as a send reads it. Scheduled payments use it when the schedule is
/// authorized and again at every run, so the limit that holds for a send holds for them too.
pub(crate) fn wallet_policy(
    dir: &Path,
    profile: &[u8; 32],
    wallet: &str,
) -> Result<Policy, AppError> {
    let file = store::key_file(dir, wallet).map_err(refuse)?;
    read_policy(dir, profile, wallet, owner_of(&file)?).map_err(refuse)
}

fn write_policy(dir: &Path, wallet: &str, policy: &PolicyFile) -> Result<(), AppError> {
    let path = policy_path(dir, wallet);
    store::make_room_for_metadata(&path).map_err(refuse)?;
    secrets::write(&path, policy).map_err(refuse)
}

fn owner_of(file: &KeyFile) -> Result<Address, AppError> {
    file.address
        .parse()
        .map_err(|_| refuse(SecretError::Corrupt))
}

fn param<'a>(params: &'a Value, key: &str) -> Result<&'a str, AppError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| refuse(format!("'{key}' is required.")))
}

/// What the bridge that prepared a send reports about it (`internal.send.unsigned`).
pub(crate) struct Prepared {
    pub(crate) unsigned: Vec<u8>,
    pub(crate) digest: B256,
    pub(crate) from: Address,
    pub(crate) expires_at_ms: u64,
    /// A swap approval's swap (`swap: { to, data, value }`), checked with it before signing.
    pub(crate) paired_swap: Option<PairedSwap>,
}

impl Prepared {
    /// From `{ unsigned, approvalId, from, expiresAt, swap? }`. Rust decodes and checks the bytes itself
    /// when signing; these fields only say which bytes and which approval.
    pub(crate) fn from_json(v: &Value) -> Result<Self, AppError> {
        let bad = || refuse("The prepared send is malformed.");
        let unsigned = param(v, "unsigned")?;
        Ok(Prepared {
            unsigned: hex::decode(unsigned.strip_prefix("0x").unwrap_or(unsigned))
                .map_err(|_| bad())?,
            digest: param(v, "approvalId")?.parse().map_err(|_| bad())?,
            from: param(v, "from")?.parse().map_err(|_| bad())?,
            expires_at_ms: v.get("expiresAt").and_then(Value::as_f64).ok_or_else(bad)? as u64,
            paired_swap: match v.get("swap") {
                None | Some(Value::Null) => None,
                Some(s) => Some(PairedSwap {
                    to: param(s, "to")?.parse().map_err(|_| bad())?,
                    data: hex::decode(param(s, "data")?.strip_prefix("0x").ok_or_else(bad)?)
                        .map_err(|_| bad())?,
                    value: param(s, "value")?.parse().map_err(|_| bad())?,
                }),
            },
        })
    }
}

/// Reads the wallet's signed spending policy (or defaults) without asking for the PIN.
pub(crate) async fn read_wallet_policy(
    storage: &Storage,
    wallet: &str,
) -> Result<Policy, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            wallet_policy(dir, profile, &wallet)
        })
        .await
}

/// Extracts counterparty addresses present in `tx.to` or ERC-7730 decoded calldata fields so
/// local contact/history context can be preloaded for those counterparties.
pub(crate) fn extract_tx_counterparties(unsigned: &[u8]) -> Vec<Address> {
    let mut addrs = Vec::new();
    let Ok(tx) = decode::unsigned_eip1559(unsigned) else {
        return addrs;
    };
    let alloy_primitives::TxKind::Call(to_addr) = tx.to else {
        return addrs;
    };
    addrs.push(to_addr);
    if tx.input.is_empty() {
        return addrs;
    }
    if let Ok(reg) = crate::signing::review::erc7730::Registry::bundled() {
        let dummy = LocalContext::default();
        let interp = reg.interpret_tx(
            tx.chain_id,
            Address::ZERO,
            tx.to,
            tx.value,
            tx.input.as_ref(),
            &|a| dummy.resolve_for_erc7730(a, reg),
        );
        for c in &interp.calls {
            for path in [
                "to",
                "spender",
                "params.recipient",
                "recipient",
                "params.tokenIn",
                "params.tokenOut",
            ] {
                if let Some(a) = crate::signing::review::erc7730::resolve_abi_path(&c.args, path)
                    .and_then(|v| v.as_address())
                {
                    addrs.push(a);
                }
            }
        }
    }
    addrs
}

/// Fetches the prepared send bytes once, decodes & reviews them, stores signable bytes under
/// `SigningReview.digest` for the 2-minute approval window, and returns the `SigningReview`.
pub(crate) async fn review_send_inner(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    let info = backend.call_internal(
        "internal.send.unsigned",
        json!({ "id": id, "wallet": wallet }),
        NODE_TIMEOUT,
    )?;
    let prepared = Prepared::from_json(&info)?;
    review_prepared(
        backend,
        storage,
        &wallet,
        id,
        None,
        prepared,
        Purpose::Send,
        expected,
    )
    .await
}

/// Fetches a prepared swap step's bytes once, decodes & reviews them, keeps signable bytes by
/// `digest` for 2 minutes, and returns the `SigningReview`.
pub(crate) async fn review_swap_step_inner(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    step: &str,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    let purpose = swap_purpose(step)?;
    let info = backend.call_internal(
        "internal.swap.unsigned",
        json!({ "id": id, "step": step }),
        NODE_TIMEOUT,
    )?;
    let prepared = Prepared::from_json(&info)?;
    review_prepared(
        backend,
        storage,
        &wallet,
        id,
        Some(step),
        prepared,
        purpose,
        expected,
    )
    .await
}

/// Builds the review (below) and records it in the ledger: what was asked and what was shown.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn review_prepared(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    step: Option<&str>,
    prepared: Prepared,
    purpose: Purpose,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let review = build_review(
        backend, storage, wallet, id, step, prepared, purpose, expected,
    )
    .await?;
    record_review(storage, wallet, &review).await;
    Ok(review)
}

/// A review shown to the user goes in the ledger whole: it is exactly what they saw.
pub(crate) async fn record_review(storage: &Storage, wallet: &str, review: &SigningReview) {
    storage
        .ledger_note(
            crate::signing::ledger::Kind::Review,
            json!({ "wallet": wallet, "review": review }),
        )
        .await;
}

#[allow(clippy::too_many_arguments)]
async fn build_review(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    step: Option<&str>,
    prepared: Prepared,
    purpose: Purpose,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let policy = read_wallet_policy(storage, wallet).await?;
    let mut addrs = vec![prepared.from];
    addrs.extend(extract_tx_counterparties(&prepared.unsigned));
    let mut ctx = LocalContext::load(storage, wallet, &addrs).await;
    let recipients: &[Address] = match purpose {
        Purpose::Send => &addrs[1..],
        Purpose::Swap(_) => &[],
    };
    load_ens(backend, &mut ctx, expected.as_ref(), recipients);

    let now = now_ms() as u64;
    let tx = decode::unsigned_eip1559(&prepared.unsigned).map_err(refuse)?;
    if alloy_consensus::SignableTransaction::signature_hash(&tx) != prepared.digest {
        return Err(refuse(
            "The transaction's digest doesn't match the unsigned bytes.",
        ));
    }
    let mut stored_pair = prepared.paired_swap;
    // A swap's approval is reviewed only together with its swap: exactly that swap's input.
    // A token-in swap step is reviewed only against the swap remembered when its approval was signed.
    match purpose {
        Purpose::Swap(SwapStep::Approve) => {
            let swap = stored_pair.as_ref().ok_or_else(|| {
                refuse("This approval came without its swap, so Paws can't check what it's for.")
            })?;
            crate::signing::swap_check::check_approve_pair(&tx, swap, prepared.from, now / 1000)
                .map_err(refuse)?;
        }
        Purpose::Swap(SwapStep::Swap) if crate::signing::swap_check::needs_approval_pair(&tx) => {
            let remembered = crate::signing::review::global_store()
                .check_swap_pair(wallet, prepared.from, id, now)
                .ok_or_else(|| {
                    refuse(crate::signing::swap_check::SwapError::MissingApprovalPair)
                })?;
            crate::signing::swap_check::check_swap_matches_pair(&tx, &remembered)
                .map_err(refuse)?;
            stored_pair = Some(remembered);
        }
        Purpose::Send | Purpose::Swap(SwapStep::Swap) => {
            stored_pair = None;
        }
    }
    let expires_at_ms = cap_review_expiry(now, prepared.expires_at_ms);
    let review_purpose = match purpose {
        Purpose::Send => ReviewPurpose::Send,
        Purpose::Swap(s) => ReviewPurpose::Swap(s),
    };
    let review = crate::signing::review::review_tx(
        &prepared.unsigned,
        prepared.from,
        review_purpose,
        &policy,
        &ctx,
        expected.as_ref(),
        expires_at_ms,
        now,
    )
    .map_err(refuse)?;
    let mut review = review;
    if let Some(reason) = nonce_gap(storage, prepared.from, tx.nonce).await {
        review.block_reasons.push(reason);
        review.signable = false;
    }

    if review.signable {
        // a signable review matched any ENS recipient against the bytes, so this is who it pays
        let ens_payee = expected
            .as_ref()
            .and_then(|e| e.recipient.as_ref())
            .filter(|f| matches!(purpose, Purpose::Send) && ens::is_ens_like(&f.value))
            .and_then(|f| ctx.ens_address(&f.value).ok());
        crate::signing::review::global_store().store_send_swap(
            ReviewedSendSwap {
                wallet: wallet.to_owned(),
                id: id.to_owned(),
                step: step.map(str::to_owned),
                purpose,
                unsigned: prepared.unsigned,
                digest: prepared.digest,
                from: prepared.from,
                expires_at_ms,
                ens_payee,
                paired_swap: stored_pair,
            },
            now,
        );
    }
    Ok(review)
}

/// How far above the account's highest tracked nonce a transaction may be (SG-16).
const MAX_NONCE_GAP: u64 = 64;

/// SG-16: a transaction numbered far beyond anything this account sent from PAWS would wait in the
/// mempool and could be broadcast much later. Rust reads no chain, so its tracked rows are the
/// reference; with none (a new or imported account) there is nothing to compare and nothing is said.
async fn nonce_gap(storage: &Storage, from: Address, nonce: u64) -> Option<String> {
    let rows = storage
        .list_tracked_transactions(SEPOLIA_CAIP2, from.into_array())
        .await
        .ok()?;
    gap_reason(
        rows.iter()
            .filter_map(|r| r.nonce.parse::<u64>().ok())
            .max(),
        nonce,
    )
}

fn gap_reason(highest: Option<u64>, nonce: u64) -> Option<String> {
    let highest = highest?;
    (nonce > highest.saturating_add(MAX_NONCE_GAP)).then(|| {
        format!("This transaction is numbered {nonce}, far beyond this account's last one ({highest}), so it could wait and go out much later.")
    })
}

#[cfg(test)]
mod nonce_gap_tests {
    use super::gap_reason;

    #[test]
    fn a_nonce_far_beyond_the_last_tracked_one_is_refused() {
        assert!(gap_reason(Some(3), 1_000_000).is_some());
        assert!(gap_reason(Some(3), 68).is_some());
        assert_eq!(gap_reason(Some(3), 67), None);
        assert_eq!(gap_reason(Some(3), 4), None);
        assert_eq!(gap_reason(Some(3), 3), None); // a speed-up reuses the nonce
        assert_eq!(gap_reason(None, 1_000_000), None); // nothing tracked: nothing to compare
    }
}

/// After a signature: where the reviewed ENS recipient pointed, for the next review's "it pointed
/// elsewhere last time" warning. Best effort: the payment is already signed, and a failed write only
/// loses that warning for this name.
pub(crate) async fn remember_ens_payee(storage: &Storage, payee: Option<&(String, Address)>) {
    if let Some((name, address)) = payee {
        let _ = storage
            .record_ens_payee(SEPOLIA_CAIP2, name, *address, now_ms())
            .await;
    }
}

/// The wallet's own ENS checks for one review, each through the bridge's verified reads: every
/// `.eth` name the caller expects is looked up again here (the caller's address for it is never
/// used), and a send's new recipient gets its primary name only if that name points back to it.
fn load_ens(
    backend: &Backend,
    ctx: &mut LocalContext,
    expected: Option<&ReviewExpectation>,
    recipients: &[Address],
) {
    let names = expected
        .into_iter()
        .flat_map(|e| [&e.recipient, &e.expected_spender])
        .flatten()
        .filter(|f| ens::is_ens_like(&f.value))
        .filter_map(|f| ens::normalize(&f.value).ok());
    for name in names {
        let found = match backend.call_internal(
            "internal.ens.lookup",
            json!({ "name": name }),
            NODE_TIMEOUT,
        ) {
            Ok(answer) => {
                if let Some(notice) = answer["notice"].as_str() {
                    ctx.ens_notice = Some(notice.to_owned());
                }
                ens::parse_lookup(&name, &answer)
            }
            Err(e) => EnsLookup::Refused(format!("The wallet couldn't confirm {name}: {e}")),
        };
        ctx.ens_names.insert(name, found);
    }
    for &a in recipients {
        if ctx.own_addresses.contains_key(&a) || ctx.contacts.contains_key(&a) {
            continue;
        }
        let Ok(answer) = backend.call_internal(
            "internal.ens.reverse",
            json!({ "address": a.to_checksum(None) }),
            NODE_TIMEOUT,
        ) else {
            continue;
        };
        if let Some(name) = answer["name"].as_str()
            && ens::normalize(name).as_deref() == Ok(name)
        {
            ctx.primary_names.insert(a, name.to_owned());
        }
    }
}

#[tauri::command]
#[specta::specta]
pub async fn review_send(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    id: String,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    review_send_inner(&backend, &storage, &wallet, &id, expected).await
}

#[tauri::command]
#[specta::specta]
pub async fn review_swap_step(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    id: String,
    step: String,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    review_swap_step_inner(&backend, &storage, &wallet, &id, &step, expected).await
}

/// For a new schedule (commands/schedules.rs create_with): opens the wallet with `pin` and returns
/// the index and private key of `account` to be sealed for that schedule. Blocking: Argon2id and key derivation run here.
/// Opens the wallet with `pin` (just entered, never cached) and returns its agent account's signer
/// and main's address (Lane B grants are signed by the agent; the kill-switch goes to main).
pub(crate) fn agent_and_main(
    dir: &Path,
    profile: &crate::secrets::Profile,
    wallet: &str,
    pin: &str,
) -> Result<(alloy_signer_local::PrivateKeySigner, Address), AppError> {
    let wallet = wallet_name(wallet)?;
    secrets::validate_pin(pin).map_err(refuse)?;
    let file = store::key_file(dir, wallet).map_err(refuse)?;
    let secret = secrets::open(&file, profile, pin).map_err(refuse)?;
    let agent = sign::agent(&secret).map_err(refuse)?;
    let main = sign::address(&secret, 0).map_err(refuse)?;
    Ok((agent, main))
}

/// The CLI's transfer-policy fields (backend/src/tx/approvals.ts `PolicyFields`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TransferPolicyFields {
    allowed_chain_ids: Vec<u64>,
    max_value_eth: String,
    allow_contract_calls: bool,
    max_llm_retries: u32,
}

/// The exact text `policyApprovalMessage` builds (backend/src/tx/approvals.ts): built here from the
/// checked fields, so the wallet core never signs text it was handed.
pub(crate) fn transfer_policy_message(p: &TransferPolicyFields) -> Result<String, AppError> {
    let amount_ok = !p.max_value_eth.is_empty()
        && p.max_value_eth.len() <= 40
        && p.max_value_eth.split_once('.').map_or(
            p.max_value_eth.bytes().all(|b| b.is_ascii_digit()),
            |(w, f)| {
                !w.is_empty()
                    && !f.is_empty()
                    && w.bytes().all(|b| b.is_ascii_digit())
                    && f.bytes().all(|b| b.is_ascii_digit())
            },
        );
    if p.allowed_chain_ids.is_empty() || !amount_ok || p.max_llm_retries > 100 {
        return Err(refuse("The transfer policy's fields are not valid."));
    }
    let mut chains = p.allowed_chain_ids.clone();
    chains.sort_unstable();
    let chains: Vec<String> = chains.iter().map(u64::to_string).collect();
    Ok(format!(
        "PAWS transfer policy v1\nallowed chains: {}\nmax per transfer: {} ETH\ncontract calls: {}\nmax LLM retries: {}",
        chains.join(","),
        p.max_value_eth,
        if p.allow_contract_calls {
            "allowed"
        } else {
            "not allowed"
        },
        p.max_llm_retries
    ))
}

/// Signs the CLI's transfer-policy approval (EIP-191) with the wallet's account `from`, opened with
/// `pin`. Returns the 65-byte signature as 0x hex.
pub(crate) async fn sign_transfer_policy(
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
    from: Address,
    fields: TransferPolicyFields,
) -> Result<String, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let message = transfer_policy_message(&fields)?;
    let what = json!({
        "purpose": "transfer_policy",
        "wallet": wallet,
        "from": from,
        "messageHash": alloy_primitives::eip191_hash_message(message.as_bytes()),
    });
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let signer = sign::find_signer(&secret, from)
                .map_err(|_| refuse("This wallet has no such account."))?;
            let sig = signer
                .sign_message_sync(message.as_bytes())
                .map_err(|_| refuse("Signing failed."))?;
            Ok(format!("0x{}", hex::encode(sig.as_bytes())))
        })
        .await;
    storage
        .ledger_signing(what, &outcome, |sig| json!({ "signature": sig }))
        .await;
    outcome
}

/// Checks the wallet's spending policy and signs a prepared send with the PIN entered for that
/// signature. Shared by the app (`sign_prepared_send`) and the terminal (`paws-storage`).
pub(crate) async fn sign_send(
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
    prepared: Prepared,
    purpose: Purpose,
) -> Result<Vec<u8>, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let what = signing_record(
        purpose_label(purpose),
        &wallet,
        prepared.from,
        prepared.digest,
    );
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let policy = read_policy(dir, profile, &wallet, owner_of(&file)?).map_err(refuse)?;
            let Prepared {
                unsigned,
                digest,
                from,
                expires_at_ms,
                paired_swap,
            } = prepared;
            if purpose == Purpose::Send
                && crate::commands::gift::is_next_gift(dir, profile, &wallet, recipient(&unsigned)?)
            {
                return Err(refuse(
                    "That's your next gift account: fund it with Gift, which makes its link.",
                ));
            }
            let approval = Approval {
                unsigned,
                digest,
                from,
                account_index: None,
                expires_at_ms,
                purpose,
                paired_swap,
            };
            signing::sign_approved(&approval, &policy, now_ms() as u64, &file, profile, &pin)
                .map(|signed| signed.raw)
                .map_err(refuse)
        })
        .await;
    storage.ledger_signing(what, &outcome, tx_facts).await;
    outcome
}

/// What a signing attempt records in the ledger before its outcome is known.
pub(crate) fn signing_record(purpose: &str, wallet: &str, from: Address, digest: B256) -> Value {
    json!({ "purpose": purpose, "wallet": wallet, "from": from, "digest": digest })
}

/// The signed transaction's hash: what a block explorer shows.
pub(crate) fn tx_facts(raw: &Vec<u8>) -> Value {
    json!({ "txHash": alloy_primitives::keccak256(raw) })
}

fn purpose_label(purpose: Purpose) -> &'static str {
    match purpose {
        Purpose::Send => "send",
        Purpose::Swap(SwapStep::Approve) => "swap_approve",
        Purpose::Swap(SwapStep::Swap) => "swap",
    }
}

/// The recipient of an unsigned EIP-1559 transaction.
fn recipient(unsigned: &[u8]) -> Result<Address, AppError> {
    match decode::unsigned_eip1559(unsigned).map_err(refuse)?.to {
        alloy_primitives::TxKind::Call(to) => Ok(to),
        alloy_primitives::TxKind::Create => Err(refuse("A send must have a recipient.")),
    }
}

/// Signs a gift's funding send, like `sign_send`, and with the same PIN issues the gift (goal 261202-gift-reliability):
/// 1. the send must be to the wallet's next gift account, checked on chain and against every ledger
///    (`lifecycle::check_next`: refused while restore recovery is pending; an RPC error refuses);
/// 2. the PIN is checked before anything is reserved, so a wrong PIN uses up no index;
/// 3. the index is reserved in the ledger (`gifts`, status `reserved`) before the gift key is derived, and is never
///    released, whatever happens next;
/// 4. Rust signs the funding and builds the link (commands/gift.rs);
/// 5. the record's next gift account is moved past anything already used, best effort (checked again next time).
///
/// Returns the signed send and the gift.
pub(crate) async fn sign_gift_send(
    node: &dyn crate::commands::gift::SweepNode,
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
    prepared: Prepared,
    protect: bool,
) -> Result<(signing::Signed, crate::commands::gift::Issued), AppError> {
    use crate::commands::gift::lifecycle;
    let wallet = wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let to = recipient(&prepared.unsigned)?;
    let next = lifecycle::check_next(node, storage, &wallet).await?;
    if next.address.parse::<Address>().ok() != Some(to) {
        return Err(refuse("This send isn't to your next gift account."));
    }
    let secret = std::sync::Arc::new(lifecycle::open_secret(storage, &wallet, pin).await?);
    storage
        .gift_reserve(&wallet, next.index, to, now_ms())
        .await
        .map_err(|_| refuse("That gift account was just taken: prepare the gift again."))?;
    let what = signing_record("gift", &wallet, prepared.from, prepared.digest);
    let name = wallet.clone();
    let sign_secret = std::sync::Arc::clone(&secret);
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            crate::commands::gift::check_next_gift(dir, profile, &name, to)?;
            let file = store::key_file(dir, &name).map_err(refuse)?;
            let policy = read_policy(dir, profile, &name, owner_of(&file)?).map_err(refuse)?;
            let approval = Approval {
                unsigned: prepared.unsigned,
                digest: prepared.digest,
                from: prepared.from,
                account_index: None,
                expires_at_ms: prepared.expires_at_ms,
                purpose: Purpose::Send,
                paired_swap: None,
            };
            let signed = signing::sign_approved_with_secret(
                &approval,
                &policy,
                now_ms() as u64,
                &sign_secret,
            )
            .map_err(refuse)?;
            let issued =
                crate::commands::gift::issue(dir, profile, &name, &sign_secret, to, protect)?;
            Ok((signed, issued))
        })
        .await;
    // Only the funding transaction: the gift's link is a bearer secret and never goes in the ledger.
    storage
        .ledger_signing(
            what,
            &outcome,
            |(signed, _)| json!({ "txHash": signed.hash }),
        )
        .await;
    if outcome.is_ok() {
        lifecycle::vet_next_with_secret(node, storage, &wallet, &secret)
            .await
            .ok();
    } else {
        // Past the reserved index when signing failed (it is never reissued; issue() already advanced on Ok).
        let past = next.index.saturating_add(1);
        let name = wallet.clone();
        let next_secret = std::sync::Arc::clone(&secret);
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
                store::set_next_gift(dir, profile, &name, &next_secret, past).map_err(refuse)
            })
            .await
            .ok();
    }
    outcome
}

/// Signs a prepared batch (commands/batch.rs) with the PIN entered for that signature: the wallet's
/// key file, its spending policy and `signing::sign_batch`. Returns the signed bytes.
pub(crate) async fn sign_batch_with(
    storage: &Storage,
    wallet: &str,
    pin: Zeroizing<String>,
    approval: BatchApproval,
) -> Result<Vec<u8>, AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    secrets::validate_pin(&pin).map_err(refuse)?;
    let what = signing_record("batch", &wallet, approval.from, approval.digest);
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let policy = read_policy(dir, profile, &wallet, owner_of(&file)?).map_err(refuse)?;
            signing::sign_batch(&approval, &policy, now_ms() as u64, &file, profile, &pin)
                .map(|signed| signed.raw)
                .map_err(refuse)
        })
        .await;
    storage.ledger_signing(what, &outcome, tx_facts).await;
    outcome
}

/// The app's `send.sign`: signs ONLY the exact reviewed bytes stored under `params.digest`
/// for `params.id` and `params.wallet` with `params.pin`, then hands the signed bytes to Node.
pub(crate) async fn sign_prepared_send(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = wallet_name(param(params, "wallet")?)?.to_owned();
    let id = param(params, "id")?.to_owned();
    let pin = Zeroizing::new(param(params, "pin")?.to_owned());
    let digest: B256 = param(params, "digest")?
        .parse()
        .map_err(|_| refuse("'digest' must be a 32-byte hex hash."))?;
    let store = crate::signing::review::global_store();
    let entry = store
        .get_send_swap(digest, now_ms() as u64)
        .map_err(refuse)?;
    if entry.wallet != wallet || entry.id != id || entry.purpose != Purpose::Send {
        return Err(refuse(
            "This review does not match the send or wallet being signed.",
        ));
    }
    let prepared = Prepared {
        unsigned: entry.unsigned,
        digest: entry.digest,
        from: entry.from,
        expires_at_ms: entry.expires_at_ms,
        paired_swap: None,
    };
    let Some(protect) = gift_param(params)? else {
        let raw = sign_send(storage, &wallet, pin, prepared, Purpose::Send).await?;
        store.consume(digest);
        remember_ens_payee(storage, entry.ens_payee.as_ref()).await;
        let raw = format!("0x{}", hex::encode(&raw));
        return backend.call_internal(
            "internal.send.attachSigned",
            json!({ "id": id, "wallet": wallet, "raw": raw }),
            NODE_TIMEOUT,
        );
    };
    let tx = decode::unsigned_eip1559(&prepared.unsigned).map_err(refuse)?;
    let from = prepared.from;
    let (signed, issued) =
        sign_gift_send(backend, storage, &wallet, pin, prepared, protect).await?;
    store.consume(digest);
    crate::commands::gift::record_funded(storage, &wallet, &issued, &signed, from, &tx).await?;
    let raw = format!("0x{}", hex::encode(&signed.raw));
    let mut attached = backend.call_internal(
        "internal.send.attachSigned",
        json!({ "id": id, "wallet": wallet, "raw": raw }),
        NODE_TIMEOUT,
    )?;
    let gift = json!({
        "digest": format!("{digest:#x}"),
        "address": issued.address.to_checksum(None),
        "index": issued.index,
        "protected": issued.code.is_some(),
    });
    crate::commands::gift::park(digest, issued, now_ms() as u64);
    if let Value::Object(map) = &mut attached {
        map.insert("gift".into(), gift);
    }
    Ok(attached)
}

/// `params.gift` on `send.sign`: absent for a plain send, `{ protect: bool }` for a gift.
pub(crate) fn gift_param(params: &Value) -> Result<Option<bool>, AppError> {
    match params.get("gift") {
        None | Some(Value::Null) => Ok(None),
        Some(g) => g
            .get("protect")
            .and_then(Value::as_bool)
            .map(Some)
            .ok_or_else(|| refuse("'gift' must be { protect: true | false }.")),
    }
}

/// A swap step's purpose from its name ("approve" or "swap").
pub(crate) fn swap_purpose(step: &str) -> Result<Purpose, AppError> {
    match step {
        "approve" => Ok(Purpose::Swap(SwapStep::Approve)),
        "swap" => Ok(Purpose::Swap(SwapStep::Swap)),
        _ => Err(refuse("step must be 'approve' or 'swap'.")),
    }
}

/// Signs a reviewed send or swap step and keeps swap approval pairings synchronized in `ReviewStore`:
/// signing `Approve` remembers its paired swap for 20 minutes; signing `Swap` verifies and consumes it.
pub(crate) async fn sign_reviewed_send_swap(
    storage: &Storage,
    entry: ReviewedSendSwap,
    pin: Zeroizing<String>,
) -> Result<Vec<u8>, AppError> {
    let store = crate::signing::review::global_store();
    let now = now_ms() as u64;
    let paired_swap = match entry.purpose {
        Purpose::Swap(SwapStep::Approve) => entry.paired_swap,
        Purpose::Swap(SwapStep::Swap) => {
            store.check_swap_pair(&entry.wallet, entry.from, &entry.id, now)
        }
        Purpose::Send => None,
    };
    let raw = sign_send(
        storage,
        &entry.wallet,
        pin,
        Prepared {
            unsigned: entry.unsigned,
            digest: entry.digest,
            from: entry.from,
            expires_at_ms: entry.expires_at_ms,
            paired_swap: paired_swap.clone(),
        },
        entry.purpose,
    )
    .await?;
    store.consume(entry.digest);
    let now = now_ms() as u64;
    match entry.purpose {
        Purpose::Swap(SwapStep::Approve) => {
            if let Some(pair) = paired_swap {
                store.remember_swap_pair(&entry.wallet, entry.from, &entry.id, pair, now);
            }
        }
        Purpose::Swap(SwapStep::Swap) => {
            store.take_swap_pair(&entry.wallet, entry.from, &entry.id, now);
        }
        Purpose::Send => {}
    }
    Ok(raw)
}

/// The app's `swap.sign`: signs ONLY the exact reviewed swap step bytes stored under `params.digest`.
pub(crate) async fn sign_swap_step(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = wallet_name(param(params, "wallet")?)?.to_owned();
    let id = param(params, "id")?.to_owned();
    let step = param(params, "step")?.to_owned();
    let purpose = swap_purpose(&step)?;
    let pin = Zeroizing::new(param(params, "pin")?.to_owned());
    let digest: B256 = param(params, "digest")?
        .parse()
        .map_err(|_| refuse("'digest' must be a 32-byte hex hash."))?;
    let store = crate::signing::review::global_store();
    let entry = store
        .get_send_swap(digest, now_ms() as u64)
        .map_err(refuse)?;
    if entry.wallet != wallet
        || entry.id != id
        || entry.step.as_deref() != Some(step.as_str())
        || entry.purpose != purpose
    {
        return Err(refuse(
            "This review does not match the swap step or wallet being signed.",
        ));
    }
    let raw = sign_reviewed_send_swap(storage, entry, pin).await?;
    let raw = format!("0x{}", hex::encode(&raw));
    backend.call_internal(
        "internal.swap.attachSigned",
        json!({ "id": id, "step": step, "raw": raw }),
        NODE_TIMEOUT,
    )
}

/// A wallet's spending policy, as the webview sees it.
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpendingPolicy {
    /// The most one send may move, in wei (decimal string).
    pub max_per_tx_wei: String,
    /// The most gas fees one transaction may pay (gas limit × max fee per gas), in wei (decimal string).
    pub max_fee_per_tx_wei: String,
    /// CAIP-2 networks the wallet may sign for.
    pub networks: Vec<String>,
    /// True when no policy was set and the defaults apply.
    pub is_default: bool,
}

fn view(p: &Policy, is_default: bool) -> SpendingPolicy {
    SpendingPolicy {
        max_per_tx_wei: p.max_per_tx_wei.to_string(),
        max_fee_per_tx_wei: p.max_fee_per_tx_wei.to_string(),
        networks: p.chains.iter().map(|c| format!("eip155:{c}")).collect(),
        is_default,
    }
}

/// The wallet's spending policy (its signed policy, or the defaults). Needs unlocked local data.
#[tauri::command]
#[specta::specta]
pub async fn wallet_policy_get(
    storage: State<'_, Storage>,
    wallet: String,
) -> Result<SpendingPolicy, AppError> {
    let wallet = wallet_name(&wallet)?.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let path = policy_path(dir, &wallet);
            let Some(key) = store::existing_key_path(dir, &wallet) else {
                return Ok(view(&Policy::default(), true));
            };
            let file = secrets::read(&key).map_err(refuse)?;
            let policy = read_policy(dir, profile, &wallet, owner_of(&file)?).map_err(refuse)?;
            Ok(view(&policy, !path.exists() || store::prior_key_at(&path)))
        })
        .await
}

/// Sets the wallet's spending limit (and optionally its per-transaction fee cap). The PIN signs the
/// new policy with the wallet's first account, so a script or the model can't change limits without it.
/// Raising either limit also needs the device password: the PIN is typed for every send, so it alone
/// must not be enough to loosen the limit that caps those sends (postmortem R-021). Lowering needs the PIN only.
#[tauri::command]
#[specta::specta]
pub async fn wallet_policy_set(
    storage: State<'_, Storage>,
    wallet: String,
    max_per_tx_wei: String,
    max_fee_per_tx_wei: Option<String>,
    pin: String,
    password: Option<String>,
) -> Result<SpendingPolicy, AppError> {
    let wallet = wallet_name(&wallet)?.to_owned();
    let pin = Zeroizing::new(pin);
    secrets::validate_pin(&pin).map_err(refuse)?;
    let password_checked = match password {
        Some(p) => {
            storage
                .check_password(Zeroizing::new(p))
                .await
                .map_err(|_| refuse("That device password is wrong. Nothing changed."))?;
            true
        }
        None => false,
    };
    let max: U256 = max_per_tx_wei
        .parse()
        .map_err(|_| refuse(PolicyError::InvalidLimits))?;
    let max_fee = max_fee_per_tx_wei
        .map(|s| s.parse::<U256>())
        .transpose()
        .map_err(|_| refuse(PolicyError::InvalidLimits))?;
    if max.is_zero() || max_fee.is_some_and(|f| f.is_zero()) {
        return Err(refuse(PolicyError::InvalidLimits));
    }
    let what = json!({ "purpose": "policy", "wallet": wallet });
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let owner_addr = owner_of(&file)?;
            let latest = store::record(dir, profile, &wallet)
                .map_err(refuse)?
                .policy_seq;
            let existing = read_policy(dir, profile, &wallet, owner_addr).unwrap_or_default();
            let saved = Policy {
                max_per_tx_wei: max,
                max_fee_per_tx_wei: max_fee.unwrap_or(existing.max_fee_per_tx_wei),
                ..Policy::default()
            };
            if raises(&existing, &saved) && !password_checked {
                return Err(refuse(RAISE_NEEDS_PASSWORD));
            }
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let owner = sign::signer(&secret, 0).map_err(refuse)?;
            let signed = policy_check::sign(&wallet, &saved, latest + 1, &owner).map_err(refuse)?;
            write_policy(dir, &wallet, &signed)?;
            store::set_policy_seq(dir, profile, &wallet, latest + 1).map_err(refuse)?;
            Ok(saved)
        })
        .await;
    storage
        .ledger_signing(what, &outcome, |p| {
            json!({
                "maxPerTxWei": p.max_per_tx_wei.to_string(),
                "maxFeePerTxWei": p.max_fee_per_tx_wei.to_string(),
                "chains": p.chains,
            })
        })
        .await;
    Ok(view(&outcome?, false))
}

#[cfg(test)]
mod tests;
