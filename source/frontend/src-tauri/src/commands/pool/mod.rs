pub(crate) mod deposit;
pub(crate) mod funding;
pub(crate) mod ragequit;
pub(crate) mod session;
pub(crate) mod tauri;
pub(crate) mod withdraw;
pub(crate) mod withdraw_direct;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, TxKind, U256};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_deposit::{Deposit, ENTRYPOINT};
use crate::signing::pool_field::hash as poseidon_hash;
use crate::signing::pool_identity::{PoolIdentity, owner_signer};
use crate::signing::pool_merkle::{Path, verify_leaves};
use crate::signing::pool_note::RecoveredNote;
use crate::signing::pool_pending::{self, PoolTransaction};
use crate::signing::pool_quote::CheckedWithdrawal;
use crate::signing::pool_ragequit::{Ragequit, VAULT};
use crate::signing::pool_registration::{REGISTRY, Registration, Step};
use crate::signing::pool_scan::Receipt as ScanReceipt;
use crate::signing::pool_state::{PoolState, RegistrationQuery, RegistrationStatus};
use crate::signing::pool_tx::{ReviewLimits, depositCall, ragequitCall, transactCall};
use crate::signing::pool_withdrawal::{ASP_DEPTH, label_leaf};
use crate::{
    secrets, signing,
    storage::{Storage, StorageError},
    wallet::store::{self, FoundStealth},
};

use super::backend::Backend;

/// The history's chain id for Sepolia (storage/transactions.rs).
pub(crate) const SEPOLIA_CHAIN: &str = "eip155:11155111";

pub(crate) const TIMEOUT: Duration = Duration::from_secs(180);
const TREE_TIMEOUT: Duration = Duration::from_secs(360);

#[derive(Default)]
pub(crate) struct PoolReviews {
    pub(crate) registrations: Mutex<HashMap<String, RegReview>>,
    pub(crate) deposits: Mutex<HashMap<String, deposit::DepositReview>>,
    pub(crate) withdrawals: Mutex<HashMap<String, withdraw::WithdrawReview>>,
    pub(crate) direct_withdrawals: Mutex<HashMap<String, withdraw_direct::DirectReview>>,
    pub(crate) ragequits: Mutex<HashMap<String, ragequit::RagequitReview>>,
    pub(crate) fundings: Mutex<HashMap<String, funding::FundReview>>,
}

static GLOBAL_POOL_REVIEWS: LazyLock<PoolReviews> = LazyLock::new(PoolReviews::default);

pub(crate) fn global_reviews() -> &'static PoolReviews {
    &GLOBAL_POOL_REVIEWS
}

pub(crate) struct RegReview {
    query: RegistrationQuery,
    step: Step,
    owner: Address,
    tx: TxEip1559,
    limits: ReviewLimits,
    digest: B256,
    expires_at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PoolTxKind {
    Registration,
    Deposit,
    Ragequit,
    Withdraw,
    /// Plain ETH from a stealth address to the pool account, for registration gas.
    Funding,
}

impl PoolTxKind {
    /// What a saved pool transaction is, read from its own target and selector.
    pub(crate) fn of(tx: &PoolTransaction) -> Result<Self, AppError> {
        use alloy_sol_types::SolCall;
        let signed = signing::decode::signed_eip1559(tx.raw.as_ref()).map_err(refuse)?;
        let input = &signed.tx.input;
        match tx.to {
            REGISTRY => Ok(Self::Registration),
            ENTRYPOINT if input.starts_with(&depositCall::SELECTOR) => Ok(Self::Deposit),
            VAULT if input.starts_with(&transactCall::SELECTOR) => Ok(Self::Withdraw),
            VAULT if input.starts_with(&ragequitCall::SELECTOR) => Ok(Self::Ragequit),
            _ if input.is_empty() && !signed.tx.value.is_zero() => Ok(Self::Funding),
            _ => Err(refuse("The saved pool transaction has an unknown target.")),
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Registration => "registration",
            Self::Deposit => "deposit",
            Self::Ragequit => "ragequit",
            Self::Withdraw => "withdrawal",
            Self::Funding => "funding",
        }
    }
}

pub(crate) fn refuse(error: impl std::fmt::Display) -> AppError {
    AppError::Internal(error.to_string())
}

#[derive(Deserialize)]
pub(crate) struct AccountDraft {
    pub snapshot: Value,
    pub nonce: u64,
    pub balance: String,
    #[serde(default)]
    pub fees: Option<FeeSuggestion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FeeSuggestion {
    pub max_fee_per_gas: String,
    pub max_priority_fee_per_gas: String,
}

impl FeeSuggestion {
    pub(crate) fn parse(&self) -> Result<(u128, u128), AppError> {
        let max_fee = u128::from_str_radix(&self.max_fee_per_gas, 10).map_err(refuse)?;
        let tip = u128::from_str_radix(&self.max_priority_fee_per_gas, 10).map_err(refuse)?;
        if max_fee == 0 || tip > max_fee {
            return Err(refuse("Invalid gas fee suggestion."));
        }
        Ok((max_fee, tip))
    }
}

pub(crate) fn ensure_no_pending(
    dir: &std::path::Path,
    profile: &[u8; 32],
    wallet: &str,
) -> Result<store::Record, AppError> {
    let record = store::record(dir, profile, wallet).map_err(refuse)?;
    if record.pool_pending.is_some() || record.pool_relay_pending.is_some() {
        return Err(refuse(pool_pending::PendingError::Busy));
    }
    Ok(record)
}

pub(crate) fn ensure_artifacts_dir(backend: &Backend) -> Result<PathBuf, AppError> {
    let wire = backend.call_internal("internal.pool.ensureArtifacts", json!({}), TIMEOUT)?;
    let dir = wire
        .get("dir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refuse("Pinned pool artifacts directory missing."))?;
    Ok(PathBuf::from(dir))
}

pub(crate) fn recover_note_from_tx(
    backend: &Backend,
    tx_hash: B256,
    target_commitment: Option<B256>,
    identity: &PoolIdentity,
) -> Result<(B256, RecoveredNote, u64), AppError> {
    let wire = backend.call_internal(
        "internal.pool.receiptWithLogs",
        json!({ "hash": tx_hash }),
        TIMEOUT,
    )?;
    if wire.is_null() {
        return Err(refuse(
            "The pool note transaction isn't in a verified Sepolia block yet.",
        ));
    }
    let receipt: ScanReceipt =
        serde_json::from_value(wire).map_err(|_| refuse("Invalid verified pool receipt."))?;
    receipt
        .recover_note(target_commitment, identity)
        .map_err(|_| refuse("This wallet does not own a verified pool note in that receipt."))
}

pub(crate) fn check_commitment_created_at(
    backend: &Backend,
    commitment: B256,
    tag: &str,
) -> Result<(u64, u64), AppError> {
    let wire = backend.call_internal(
        "internal.pool.commitmentState",
        json!({ "commitment": commitment, "tag": tag }),
        TIMEOUT,
    )?;
    let created_at = wire
        .get("createdAt")
        .and_then(Value::as_u64)
        .ok_or_else(|| refuse("Invalid commitment timestamp state."))?;
    let block_ts = wire
        .get("blockTimestamp")
        .and_then(Value::as_u64)
        .ok_or_else(|| refuse("Invalid verified block timestamp."))?;
    Ok((created_at, block_ts))
}

pub(crate) fn check_nullifier_spent_at(
    backend: &Backend,
    nullifier: B256,
    tag: &str,
) -> Result<(u64, u64), AppError> {
    let wire = backend.call_internal(
        "internal.pool.nullifierSpent",
        json!({ "nullifier": nullifier, "tag": tag }),
        TIMEOUT,
    )?;
    let spent_at = wire
        .get("spentAt")
        .and_then(Value::as_u64)
        .ok_or_else(|| refuse("Invalid nullifier spent state."))?;
    let block_ts = wire
        .get("blockTimestamp")
        .and_then(Value::as_u64)
        .ok_or_else(|| refuse("Invalid verified block timestamp."))?;
    Ok((spent_at, block_ts))
}

pub(crate) fn fetch_tree_leaves(
    backend: &Backend,
    kind: &str,
    block_number: Option<u64>,
) -> Result<Vec<B256>, AppError> {
    let params = match block_number {
        Some(n) => json!({ "kind": kind, "blockNumber": n }),
        None => json!({ "kind": kind }),
    };
    let wire = backend.call_internal("internal.pool.treeLeaves", params, TREE_TIMEOUT)?;
    parse_tree_leaves(wire)
}

fn parse_tree_leaves(wire: Value) -> Result<Vec<B256>, AppError> {
    let raw = wire
        .get("leaves")
        .and_then(Value::as_array)
        .ok_or_else(|| refuse("Invalid pool tree leaves response."))?;
    let mut leaves = Vec::with_capacity(raw.len());
    for entry in raw {
        let leaf: B256 = entry
            .as_str()
            .ok_or_else(|| refuse("Malformed leaf hex."))?
            .parse()
            .map_err(|_| refuse("Malformed leaf word."))?;
        leaves.push(leaf);
    }
    Ok(leaves)
}

/// The last ASP set that rebuilt a verified on-chain root. The root changes every few minutes, so
/// a set is reused only for the exact root it was verified against.
type AspSet = (B256, Vec<B256>);
static ASP_CACHE: LazyLock<Mutex<Option<AspSet>>> = LazyLock::new(Mutex::default);

pub(crate) fn verified_asp_leaves(
    backend: &Backend,
    block_number: u64,
    root: B256,
) -> Result<Vec<B256>, AppError> {
    if let Some((cached_root, leaves)) = ASP_CACHE.lock().map_err(refuse)?.as_ref()
        && *cached_root == root
    {
        return Ok(leaves.clone());
    }
    let leaves = fetch_verified_asp_leaves(backend, block_number, root)?;
    *ASP_CACHE.lock().map_err(refuse)? = Some((root, leaves.clone()));
    Ok(leaves)
}

fn fetch_verified_asp_leaves(
    backend: &Backend,
    block_number: u64,
    root: B256,
) -> Result<Vec<B256>, AppError> {
    if let Ok(leaves) = fetch_tree_leaves(backend, "asp", None)
        && verify_leaves::<ASP_DEPTH>(leaves.clone(), root).is_ok()
    {
        return Ok(leaves);
    }
    let wire = backend.call_internal(
        "internal.pool.aspSnapshot",
        json!({ "blockNumber": block_number, "root": root }),
        TREE_TIMEOUT,
    )?;
    let leaves = parse_tree_leaves(wire)?;
    verify_leaves::<ASP_DEPTH>(leaves.clone(), root)
        .map_err(|_| refuse("The ASP snapshot does not match the verified Sepolia root."))?;
    Ok(leaves)
}

pub(crate) fn withdrawal_state(backend: &Backend) -> Result<PoolState, AppError> {
    let wire = backend.call_internal("internal.pool.withdrawalRoots", json!({}), TIMEOUT)?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    PoolState::validate(wire, now).map_err(refuse)
}

pub(crate) fn require_asp_ready(backend: &Backend, state: &PoolState) -> Result<(), AppError> {
    let root = state.withdrawal_roots().map_err(refuse)?.association_root;
    verified_asp_leaves(backend, state.block_number(), root)
        .map(|_| ())
        .map_err(|error| refuse(format!("ASP withdrawal data is unavailable: {error}")))
}

pub(crate) fn fetch_merkle_path<const MAX: usize>(
    backend: &Backend,
    kind: &str,
    block_number: Option<u64>,
    leaf: B256,
    root: B256,
) -> Result<Path<MAX>, AppError> {
    let leaves = fetch_tree_leaves(backend, kind, block_number)?;
    Path::<MAX>::from_leaves(leaves, leaf, root).map_err(refuse)
}

async fn registration(
    storage: &Storage,
    wallet: String,
    pin: Option<Zeroizing<String>>,
) -> Result<Registration, AppError> {
    no_pending(storage, wallet.clone()).await?;
    session::identity(storage, wallet, pin)
        .await?
        .registration()
        .map_err(refuse)
}

/// The wallet's spending policy must allow this worst-case fee (gas limit × max fee per gas), like
/// every send and sweep. Checked when the review is built and again before signing.
pub(crate) async fn allow_fee(
    storage: &Storage,
    wallet: String,
    gas_limit: u64,
    max_fee_per_gas: u128,
) -> Result<(), AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let policy = crate::commands::signing::wallet_policy(dir, profile, &wallet)?;
            signing::policy_check::check_fee(&policy, signing::CHAIN_ID, gas_limit, max_fee_per_gas)
                .map_err(refuse)
        })
        .await
}

/// Refuses while this wallet has a pool transaction in flight.
pub(crate) async fn no_pending(storage: &Storage, wallet: String) -> Result<(), AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            ensure_no_pending(dir, profile, &wallet).map(drop)
        })
        .await
}

/// Lists `notes` in the wallet record, and drops the notes held by `drop_tx`.
pub(crate) async fn record_notes(
    storage: &Storage,
    wallet: String,
    notes: Vec<store::PoolNoteRef>,
    drop_tx: Option<B256>,
) -> Result<(), AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_notes(dir, profile, &wallet, &notes, drop_tx).map_err(refuse)
        })
        .await
}

fn missing_step(status: RegistrationStatus) -> Result<Step, AppError> {
    match status {
        RegistrationStatus::AuthPolicyMissing => Ok(Step::AuthPolicy),
        RegistrationStatus::ViewingKeyMissing => Ok(Step::ViewingKey),
        RegistrationStatus::AuthLeafMissing => Err(refuse(
            "The current Keystore is missing this wallet's auth leaf.",
        )),
        RegistrationStatus::Registered => Err(refuse("This pool identity is already registered.")),
    }
}

pub(crate) async fn scan(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    pin: Option<Zeroizing<String>>,
    from_block: u64,
    to_block: u64,
) -> Result<Value, AppError> {
    use crate::signing::pool_scan::ScanPage;

    let page = backend.call_internal(
        "internal.pool.scan",
        json!({ "fromBlock": from_block, "toBlock": to_block }),
        TIMEOUT,
    )?;
    let page: ScanPage = serde_json::from_value(page).map_err(refuse)?;
    let identity = session::identity(storage, wallet.clone(), pin).await?;
    let notes = page
        .recover((from_block, to_block), &identity)
        .map_err(refuse)?;
    let refs = notes
        .iter()
        .map(|note| store::PoolNoteRef {
            tx: note.transaction_hash,
            commitment: Some(note.commitment),
        })
        .collect();
    record_notes(storage, wallet, refs, None).await?;
    Ok(json!({ "fromBlock": from_block, "toBlock": to_block, "notes": notes }))
}

/// The verified ASP set at the latest block, read once for any number of notes.
pub(crate) struct AspView {
    block: u64,
    leaves: Result<Vec<B256>, String>,
}

impl AspView {
    /// A failure here only marks every note's ASP status unavailable; it never hides the notes.
    pub(crate) fn load(backend: &Backend) -> Self {
        let read = || -> Result<(u64, Vec<B256>), AppError> {
            let state_wire =
                backend.call_internal("internal.pool.withdrawalRoots", json!({}), TIMEOUT)?;
            let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
            let state = PoolState::validate(state_wire, now).map_err(refuse)?;
            let roots = state.withdrawal_roots().map_err(refuse)?;
            let leaves =
                verified_asp_leaves(backend, state.block_number(), roots.association_root)?;
            Ok((state.block_number(), leaves))
        };
        match read() {
            Ok((block, leaves)) => Self {
                block,
                leaves: Ok(leaves),
            },
            Err(error) => Self {
                block: 0,
                leaves: Err(error.to_string()),
            },
        }
    }
}

/// One note's verified state: value, spent, and ASP approval.
pub(crate) fn note_view(
    backend: &Backend,
    identity: &PoolIdentity,
    tx_hash: B256,
    target_commitment: Option<B256>,
    asp: &AspView,
) -> Result<Value, AppError> {
    let (commitment, note, receipt_created_at) =
        recover_note_from_tx(backend, tx_hash, target_commitment, identity)?;
    let (nullifying, _) = identity.proof_keys();
    let nullifier = poseidon_hash(&[nullifying, commitment.as_slice()]).map_err(refuse)?;
    let (created_at, _) = check_commitment_created_at(backend, commitment, "latest")?;
    let (spent_at, _) = check_nullifier_spent_at(backend, nullifier, "latest")?;
    let asp_leaf = label_leaf(note.label).ok();
    let (asp_status, asp_detail) = match (asp_leaf, &asp.leaves) {
        (Some(leaf), Ok(leaves)) if leaves.contains(&leaf) => ("approved", None),
        (Some(_), Ok(_)) => ("notIncluded", None),
        (None, _) => ("unavailable", Some("Invalid note label.".to_owned())),
        (_, Err(error)) => ("unavailable", Some(error.clone())),
    };
    Ok(json!({
        "txHash": tx_hash,
        "owner": identity.owner(),
        "commitment": commitment,
        "labelLeaf": asp_leaf,
        "valueWei": note.principal.to_string(),
        "receiptCreatedAt": receipt_created_at,
        "onChainCreatedAt": created_at,
        "spent": spent_at > 0,
        "spentAt": spent_at,
        "aspApproved": asp_status == "approved",
        "aspStatus": asp_status,
        "aspDetail": asp_detail,
        "blockNumber": asp.block,
    }))
}

pub(crate) async fn note_status(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    tx_hash: B256,
    target_commitment: Option<B256>,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    let identity = session::identity(storage, wallet, pin).await?;
    note_view(
        backend,
        &identity,
        tx_hash,
        target_commitment,
        &AspView::load(backend),
    )
}

/// Every listed note's state. A note whose transaction is still pending is `confirming`; one that
/// can't be verified now says why, without failing the others.
pub(crate) async fn notes(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    let identity = session::identity(storage, wallet.clone(), pin).await?;
    let record = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::record(dir, profile, &wallet).map_err(refuse)
        })
        .await?;
    let in_flight = record.pool_pending.as_ref().map(|p| p.transaction().hash);
    let asp = AspView::load(backend);
    let notes = record
        .pool_notes
        .iter()
        .map(|note| {
            if Some(note.tx) == in_flight {
                return json!({ "txHash": note.tx, "commitment": note.commitment, "state": "confirming" });
            }
            match note_view(backend, &identity, note.tx, note.commitment, &asp) {
                Ok(mut view) => {
                    view["state"] = json!("verified");
                    view
                }
                Err(error) => json!({
                    "txHash": note.tx,
                    "commitment": note.commitment,
                    "state": "unverified",
                    "detail": error.to_string(),
                }),
            }
        })
        .collect::<Vec<_>>();
    Ok(json!({ "owner": identity.owner(), "blockNumber": asp.block, "notes": notes }))
}

pub(crate) fn terms(
    backend: &Backend,
    query: &RegistrationQuery,
) -> Result<(Step, u64, U256), AppError> {
    let wire = backend.call_internal(
        "internal.pool.registrationDraft",
        serde_json::to_value(query).map_err(refuse)?,
        TIMEOUT,
    )?;
    let draft: AccountDraft = serde_json::from_value(wire)
        .map_err(|_| refuse("Invalid verified pool registration draft."))?;
    let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
    let state = PoolState::validate(draft.snapshot, now).map_err(refuse)?;
    let step = missing_step(state.registration(query).map_err(refuse)?)?;
    let balance = U256::from_str_radix(&draft.balance, 10).map_err(refuse)?;
    Ok((step, draft.nonce, balance))
}

pub(crate) async fn prepare(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    pin: Option<Zeroizing<String>>,
) -> Result<Value, AppError> {
    let registration = registration(storage, wallet.clone(), pin).await?;
    let query = registration.query();
    let (step, nonce, balance) = terms(backend, &query)?;
    let (tx, limits) = registration.draft(step, nonce, balance).map_err(refuse)?;
    allow_fee(storage, wallet.clone(), tx.gas_limit, tx.max_fee_per_gas).await?;
    let expires_at_ms = now_ms() + 120_000;
    let digest = tx.signature_hash();
    let summary = json!({
        "step": step, "owner": registration.owner, "target": REGISTRY,
        "chainId": tx.chain_id, "nonce": tx.nonce, "valueWei": "0",
        "maxFeeWei": limits.max_total_fee.to_string(), "digest": digest, "expiresAtMs": expires_at_ms,
    });
    reviews.registrations.lock().map_err(refuse)?.insert(
        wallet,
        RegReview {
            query,
            step,
            owner: registration.owner,
            tx,
            limits,
            digest,
            expires_at_ms,
        },
    );
    Ok(summary)
}

pub(crate) async fn approve(
    backend: &Backend,
    storage: &Storage,
    reviews: &PoolReviews,
    wallet: String,
    digest: B256,
    pin: Zeroizing<String>,
) -> Result<Value, AppError> {
    let review = {
        let mut pending = reviews.registrations.lock().map_err(refuse)?;
        if pending
            .get(&wallet)
            .is_none_or(|review| review.digest != digest)
        {
            return Err(refuse(
                "Review this exact pool registration before approving it.",
            ));
        }
        pending
            .remove(&wallet)
            .ok_or_else(|| refuse("Review this pool registration again."))?
    };
    if now_ms() >= review.expires_at_ms {
        return Err(refuse("The registration approval expired."));
    }
    let (step, nonce, balance) = terms(backend, &review.query)?;
    if step != review.step || nonce != review.tx.nonce || balance < review.limits.max_total_fee {
        return Err(refuse(
            "The verified registration state changed. Request a fresh review.",
        ));
    }
    allow_fee(
        storage,
        wallet.clone(),
        review.tx.gas_limit,
        review.tx.max_fee_per_gas,
    )
    .await?;
    storage
        .wallet_files(false, move |dir, profile, _| {
            if now_ms() >= review.expires_at_ms {
                return Err(refuse("The registration approval expired."));
            }
            let profile = profile.ok_or(StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let local = PoolIdentity::derive(&secret)
                .map_err(refuse)?
                .registration()
                .map_err(refuse)?;
            if local.owner != review.owner
                || local
                    .review(review.step, &review.tx, &review.limits)
                    .map_err(refuse)?
                    != digest
            {
                return Err(refuse(
                    "The signing account or exact reviewed transaction changed.",
                ));
            }
            if now_ms() >= review.expires_at_ms {
                return Err(refuse("The registration approval expired."));
            }
            let key = owner_signer(&secret).map_err(refuse)?;
            drop(secret);
            let nonce = review.tx.nonce;
            let signed =
                signing::sign_checked_eip1559(review.tx, review.owner, key).map_err(refuse)?;
            let hash = signed.hash;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::save(
                    slot,
                    PoolTransaction {
                        hash,
                        from: review.owner,
                        to: REGISTRY,
                        nonce,
                        raw: signed.raw.into(),
                    },
                )
            })
            .map_err(refuse)?;
            Ok(json!({ "hash": hash, "status": "signed" }))
        })
        .await
}

pub(crate) async fn send_tx(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    hash: B256,
    retry: bool,
    kind: PoolTxKind,
) -> Result<Value, AppError> {
    let pending = read_pending(storage, wallet.clone()).await?;
    let saved = if retry {
        pool_pending::retry(&pending, hash).map_err(refuse)?
    } else {
        match pending {
            Some(pool_pending::PoolPending::Signed(tx)) if tx.hash == hash => tx,
            Some(pool_pending::PoolPending::Released(tx)) if tx.hash == hash => {
                return Err(refuse(pool_pending::PendingError::Released));
            }
            _ => return Err(refuse(pool_pending::PendingError::Missing)),
        }
    };
    if finalized_nonce(backend, saved.from)? > saved.nonce {
        return Err(refuse(
            "The signed nonce is already used. Reconcile this pool transaction.",
        ));
    }
    let signed = signing::decode::signed_eip1559(saved.raw.as_ref()).map_err(refuse)?;
    if signed.hash != hash
        || signed.sender != saved.from
        || signed.tx.nonce != saved.nonce
        || signed.tx.chain_id != signing::CHAIN_ID
    {
        return Err(refuse(
            "The saved pool transaction no longer matches the approved draft.",
        ));
    }
    let (expected_to, sim_method, sim_params) = match kind {
        PoolTxKind::Funding => {
            if !signed.tx.input.is_empty() || TxKind::Call(saved.to) != signed.tx.to {
                return Err(refuse(
                    "The saved funding no longer matches the approved transaction.",
                ));
            }
            (saved.to, "", Value::Null)
        }
        PoolTxKind::Registration => {
            if signed.tx.to != TxKind::Call(REGISTRY)
                || signed.tx.value != U256::ZERO
                || saved.to != REGISTRY
            {
                return Err(refuse(
                    "The saved registration no longer matches the approved transaction.",
                ));
            }
            (
                REGISTRY,
                "internal.pool.simulateRegistration",
                json!({ "from": saved.from, "data": signed.tx.input, "gas": format!("{:#x}", signed.tx.gas_limit) }),
            )
        }
        PoolTxKind::Deposit => {
            use alloy_sol_types::SolCall;
            if signed.tx.to != TxKind::Call(ENTRYPOINT)
                || signed.tx.value.is_zero()
                || saved.to != ENTRYPOINT
                || !signed.tx.input.starts_with(&depositCall::SELECTOR)
            {
                return Err(refuse(
                    "The saved deposit no longer matches the approved transaction.",
                ));
            }
            (
                ENTRYPOINT,
                "internal.pool.simulateDeposit",
                json!({
                    "from": saved.from,
                    "data": signed.tx.input,
                    "value": format!("{:#x}", signed.tx.value),
                    "gas": format!("{:#x}", signed.tx.gas_limit),
                }),
            )
        }
        PoolTxKind::Withdraw => {
            use alloy_sol_types::SolCall;
            if signed.tx.to != TxKind::Call(VAULT)
                || signed.tx.value != U256::ZERO
                || saved.to != VAULT
                || !signed.tx.input.starts_with(&transactCall::SELECTOR)
            {
                return Err(refuse(
                    "The saved withdrawal no longer matches the approved transaction.",
                ));
            }
            (
                VAULT,
                "internal.pool.simulateWithdraw",
                json!({ "from": saved.from, "data": signed.tx.input, "gas": format!("{:#x}", signed.tx.gas_limit) }),
            )
        }
        PoolTxKind::Ragequit => {
            use alloy_sol_types::SolCall;
            if signed.tx.to != TxKind::Call(VAULT)
                || signed.tx.value != U256::ZERO
                || saved.to != VAULT
                || !signed.tx.input.starts_with(&ragequitCall::SELECTOR)
            {
                return Err(refuse(
                    "The saved ragequit no longer matches the approved transaction.",
                ));
            }
            (
                VAULT,
                "internal.pool.simulateRagequit",
                json!({ "from": saved.from, "data": signed.tx.input, "gas": format!("{:#x}", signed.tx.gas_limit) }),
            )
        }
    };
    let _ = expected_to;
    // A funding transfer touches no pool contract, so there is nothing to simulate against it.
    if kind != PoolTxKind::Funding {
        let snapshot = backend.call_internal(sim_method, sim_params, TIMEOUT)?;
        let now = u64::try_from(now_ms() / 1000).map_err(refuse)?;
        let validated = PoolState::validate(snapshot, now).map_err(refuse)?;
        if !matches!(kind, PoolTxKind::Registration) && validated.paused() {
            return Err(refuse("The privacy pool is paused."));
        }
    }
    // In the transaction history before it can leave (like every send); a repeat is ignored.
    storage
        .track_transaction(
            SEPOLIA_CHAIN,
            saved.hash.0,
            saved.from.0.0,
            &saved.nonce.to_string(),
        )
        .await
        .map_err(|e| {
            refuse(format!(
                "Not sent: it couldn't be saved to your history ({e})."
            ))
        })?;
    let tx = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                if retry {
                    pool_pending::retry(slot, hash)
                } else {
                    pool_pending::claim(slot, hash)
                }
            })
            .map_err(refuse)
        })
        .await?;
    backend.call_internal(
        "internal.pool.broadcast",
        json!({ "from": tx.from, "hash": tx.hash, "raw": tx.raw }),
        TIMEOUT,
    )
}

pub(crate) async fn send(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    hash: B256,
    retry: bool,
) -> Result<Value, AppError> {
    send_tx(
        backend,
        storage,
        wallet,
        hash,
        retry,
        PoolTxKind::Registration,
    )
    .await
}

/// Submits (or, with `retry`, re-sends) the wallet's saved pool transaction, whatever its kind.
pub(crate) async fn submit(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
    hash: B256,
    retry: bool,
) -> Result<Value, AppError> {
    let kind = match read_pending(storage, wallet.clone()).await? {
        Some(pending) if pending.transaction().hash == hash => {
            PoolTxKind::of(pending.transaction())?
        }
        _ => return Err(refuse(pool_pending::PendingError::Missing)),
    };
    send_tx(backend, storage, wallet, hash, retry, kind).await
}

/// The saved pool transaction for the app: its stage, kind and public fields (the shape chat reads too).
pub(crate) async fn pending_summary(storage: &Storage, wallet: String) -> Result<Value, AppError> {
    let Some(pending) = read_pending(storage, wallet).await? else {
        return Ok(Value::Null);
    };
    let tx = pending.transaction();
    let stage = match pending {
        pool_pending::PoolPending::Signed(_) => "signed",
        pool_pending::PoolPending::Released(_) => "released",
    };
    Ok(json!({
        "stage": stage,
        "kind": PoolTxKind::of(tx)?.name(),
        "transaction": { "hash": tx.hash, "from": tx.from, "to": tx.to, "nonce": tx.nonce },
    }))
}

pub(crate) fn finalized_nonce(backend: &Backend, from: Address) -> Result<u64, AppError> {
    let wire = backend.call_internal(
        "internal.pool.finalNonce",
        json!({ "address": from }),
        TIMEOUT,
    )?;
    wire.as_u64()
        .ok_or_else(|| refuse("Invalid verified pool account nonce."))
}

pub(crate) async fn discard(
    storage: &Storage,
    wallet: String,
    hash: B256,
) -> Result<Value, AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::update_pool_pending(dir, profile, &wallet, |slot| {
                pool_pending::discard(slot, hash)
            })
            .map_err(refuse)?;
            store::update_pool_notes(dir, profile, &wallet, &[], Some(hash)).map_err(refuse)?;
            Ok(json!({ "hash": hash, "status": "discarded" }))
        })
        .await
}

pub(crate) async fn read_pending(
    storage: &Storage,
    wallet: String,
) -> Result<Option<pool_pending::PoolPending>, AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            Ok(store::record(dir, profile, &wallet)
                .map_err(refuse)?
                .pool_pending)
        })
        .await
}

pub(crate) async fn read_relay_pending(
    storage: &Storage,
    wallet: String,
) -> Result<Option<pool_pending::RelayPending>, AppError> {
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            Ok(store::record(dir, profile, &wallet)
                .map_err(refuse)?
                .pool_relay_pending)
        })
        .await
}

/// Writes a settled pool transaction's block and outcome into the history, and tells the user when a
/// withdrawal reached the main account or anything failed. Best-effort: the chain is the record, and a
/// failure here never changes what reconcile reports. True when a notification was added.
async fn record_outcome(
    storage: &Storage,
    kind: PoolTxKind,
    from: Address,
    hash: B256,
    success: bool,
    block_number: i64,
    block_hash: B256,
) -> bool {
    use crate::notifications::{Producer, normalize, tx_event};
    use crate::storage::transactions::Inclusion;
    let inclusion = Inclusion {
        block_number,
        block_hash: block_hash.0,
        receipt_status: u8::from(success),
    };
    let _ = storage
        .update_tracked_transaction(SEPOLIA_CHAIN, hash.0, "included", Some(inclusion))
        .await;
    let event = match (kind, success) {
        (PoolTxKind::Withdraw, true) => "pool.withdrawal.received",
        (_, false) => "transaction.failed",
        _ => return false,
    };
    let event = tx_event(event, SEPOLIA_CHAIN, hash.0, now_ms()).wallet(from.0.0);
    match normalize(&event, Producer::Rust) {
        Ok(n) => storage.insert_notification(&n).await.unwrap_or(false),
        Err(_) => false,
    }
}

pub(crate) async fn reconcile(
    backend: &Backend,
    storage: &Storage,
    wallet: String,
) -> Result<Value, AppError> {
    if let Some(pending) = read_pending(storage, wallet.clone()).await? {
        let tx = pending.transaction();
        let hash = tx.hash;
        if let pool_pending::PoolPending::Signed(_) = pending {
            return Ok(json!({
                "kind": "tx",
                "target": tx.to,
                "hash": hash,
                "status": "signed",
            }));
        }
        let consumed = finalized_nonce(backend, tx.from)? > tx.nonce;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Receipt {
            hash: B256,
            success: bool,
            block_number: i64,
            block_hash: B256,
        }
        let kind = PoolTxKind::of(tx)?;
        let from = tx.from;
        let mut settled: Option<Receipt> = None;
        let status = match backend.call_internal(
            "internal.pool.receipt",
            json!({ "hash": hash }),
            TIMEOUT,
        ) {
            Ok(wire) if !wire.is_null() => {
                let receipt: Receipt = serde_json::from_value(wire)
                    .map_err(|_| refuse("Invalid verified pool receipt."))?;
                if receipt.hash != hash {
                    return Err(refuse("The receipt is for a different pool transaction."));
                }
                let status = if receipt.success {
                    "confirmed"
                } else {
                    "reverted"
                };
                settled = Some(receipt);
                status
            }
            _ if consumed => "finalizedNonceUsedReceiptUnavailable",
            Ok(_) => {
                return Ok(
                    json!({ "kind": "tx", "target": tx.to, "hash": hash, "status": "awaitingFinality" }),
                );
            }
            Err(error) => {
                return Ok(json!({
                    "kind": "tx",
                    "target": tx.to,
                    "hash": hash,
                    "status": "receiptUnavailable",
                    "detail": error.to_string(),
                }));
            }
        };
        let reverted = status == "reverted";
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                store::update_pool_pending(dir, profile, &wallet, |slot| {
                    pool_pending::finalized(slot, hash)
                })
                .map_err(refuse)?;
                if reverted {
                    store::update_pool_notes(dir, profile, &wallet, &[], Some(hash))
                        .map_err(refuse)?;
                }
                Ok(())
            })
            .await?;
        let notified = match settled {
            Some(receipt) => {
                record_outcome(
                    storage,
                    kind,
                    from,
                    receipt.hash,
                    receipt.success,
                    receipt.block_number,
                    receipt.block_hash,
                )
                .await
            }
            None => false,
        };
        return Ok(
            json!({ "kind": "tx", "target": tx.to, "hash": hash, "status": status, "notified": notified }),
        );
    }

    if let Some(relay) = read_relay_pending(storage, wallet.clone()).await? {
        return withdraw::reconcile_relay(backend, storage, wallet, relay).await;
    }

    Ok(json!({ "status": "none" }))
}

pub(crate) fn find_stealth(
    record: &store::Record,
    from: Address,
) -> Result<(Address, Vec<u8>), AppError> {
    let stealth = record
        .stealth
        .as_ref()
        .ok_or_else(|| refuse(store::WalletError::NoStealth))?;
    let found: &FoundStealth = stealth
        .found
        .iter()
        .find(|f| f.address.parse::<Address>().ok() == Some(from))
        .ok_or_else(|| refuse("That isn't one of this wallet's stealth addresses. Scan first."))?;
    let ephemeral = hex::decode(&found.ephemeral).map_err(refuse)?;
    Ok((from, ephemeral))
}

#[allow(dead_code)]
fn _touch_types(_: Deposit, _: CheckedWithdrawal, _: Ragequit) {}

#[cfg(test)]
mod kind_tests {
    use alloy_primitives::Bytes;
    use alloy_sol_types::SolCall;

    use super::*;

    // anvil's public test key 0
    const ANVIL_KEY_0: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    fn saved(to: Address, input: Vec<u8>) -> PoolTransaction {
        paying(to, input, U256::ZERO)
    }

    fn paying(to: Address, input: Vec<u8>, value: U256) -> PoolTransaction {
        let key: alloy_signer_local::PrivateKeySigner = ANVIL_KEY_0.parse().unwrap();
        let from = key.address();
        let tx = TxEip1559 {
            chain_id: signing::CHAIN_ID,
            nonce: 0,
            gas_limit: 100_000,
            max_fee_per_gas: 2,
            max_priority_fee_per_gas: 1,
            to: TxKind::Call(to),
            value,
            access_list: Default::default(),
            input: Bytes::from(input),
        };
        let signed = signing::sign_checked_eip1559(tx, from, key).unwrap();
        PoolTransaction {
            hash: signed.hash,
            from,
            to,
            nonce: 0,
            raw: signed.raw.into(),
        }
    }

    fn with(selector: [u8; 4]) -> Vec<u8> {
        let mut input = selector.to_vec();
        input.extend([0u8; 32]);
        input
    }

    #[test]
    fn a_saved_transaction_says_what_it_is() {
        let kind = |to, input| PoolTxKind::of(&saved(to, input)).unwrap();
        assert_eq!(kind(REGISTRY, vec![1, 2, 3, 4]), PoolTxKind::Registration);
        assert_eq!(
            kind(ENTRYPOINT, with(depositCall::SELECTOR)),
            PoolTxKind::Deposit
        );
        assert_eq!(
            kind(VAULT, with(transactCall::SELECTOR)),
            PoolTxKind::Withdraw
        );
        assert_eq!(
            kind(VAULT, with(ragequitCall::SELECTOR)),
            PoolTxKind::Ragequit
        );
    }

    #[test]
    fn a_settled_withdrawal_lands_in_history_and_says_it_was_received() {
        ::tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile(
                    "pool".into(),
                    Zeroizing::new("test-only correct horse battery staple".into()),
                )
                .await
                .unwrap();
            let (main, hash, block) = (
                Address::repeat_byte(4),
                B256::repeat_byte(5),
                B256::repeat_byte(6),
            );
            storage
                .track_transaction(SEPOLIA_CHAIN, hash.0, main.0.0, "7")
                .await
                .unwrap();
            assert!(
                record_outcome(&storage, PoolTxKind::Withdraw, main, hash, true, 42, block).await
            );
            let rows = storage
                .list_tracked_transactions(SEPOLIA_CHAIN, main.0.0)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].status, "included");
            assert_eq!(rows[0].receipt_status, Some(1));
            let notes = storage
                .list_notifications(&crate::storage::notifications::NotificationFilter::default())
                .await
                .unwrap();
            assert_eq!(notes[0].title, "Privacy Pools withdrawal received");

            // a confirmed deposit or registration is recorded but adds no notification
            let other = B256::repeat_byte(8);
            storage
                .track_transaction(SEPOLIA_CHAIN, other.0, main.0.0, "8")
                .await
                .unwrap();
            assert!(
                !record_outcome(&storage, PoolTxKind::Deposit, main, other, true, 43, block).await
            );
        });
    }

    #[test]
    fn the_default_fee_limit_lets_every_pool_transaction_through_at_normal_fees() {
        use crate::signing::gift::NEW_ACCOUNT_TRANSFER_GAS;
        use crate::signing::policy_check::{Policy, check_fee};
        use crate::signing::pool_deposit::DEPOSIT_GAS_CEILING;
        use crate::signing::pool_ragequit::RAGEQUIT_GAS_LIMIT;
        use crate::signing::pool_withdrawal::DIRECT_WITHDRAW_GAS_CEILING;
        let policy = Policy::default();
        let gwei = |n: u128| n * 1_000_000_000;
        // the most gas each pool transaction may use, at the pool's fee floor and at a busy 33 gwei
        for gas in [
            DEPOSIT_GAS_CEILING,
            DIRECT_WITHDRAW_GAS_CEILING,
            RAGEQUIT_GAS_LIMIT,
            750_000, // registration step 1
            NEW_ACCOUNT_TRANSFER_GAS,
        ] {
            for fee in [gwei(3), gwei(33)] {
                assert!(
                    check_fee(&policy, signing::CHAIN_ID, gas, fee).is_ok(),
                    "{gas} gas at {fee}"
                );
            }
        }
        // still a limit: a deposit at a 40 gwei cap is refused
        assert!(check_fee(&policy, signing::CHAIN_ID, DEPOSIT_GAS_CEILING, gwei(40)).is_err());
    }

    #[test]
    fn a_plain_transfer_is_funding_and_an_empty_call_is_not() {
        let to = Address::repeat_byte(7);
        assert_eq!(
            PoolTxKind::of(&paying(to, vec![], U256::from(1))).unwrap(),
            PoolTxKind::Funding
        );
        assert!(PoolTxKind::of(&saved(to, vec![])).is_err());
    }

    #[test]
    fn an_unknown_target_or_selector_is_refused() {
        assert!(PoolTxKind::of(&saved(Address::repeat_byte(9), vec![0; 4])).is_err());
        assert!(PoolTxKind::of(&saved(VAULT, vec![0xde, 0xad, 0xbe, 0xef])).is_err());
        assert!(PoolTxKind::of(&saved(ENTRYPOINT, with(ragequitCall::SELECTOR))).is_err());
    }
}
