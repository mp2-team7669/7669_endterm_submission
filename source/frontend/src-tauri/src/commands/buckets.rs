//! Spending-bucket commands (schema v13, storage/buckets.rs). Thin wrappers: every argument is checked
//! here (chain id, hashes, addresses, ranges, pages) and again in storage. They need unlocked local
//! data. A bucket is a label only: none of these touch preparation, review, signing or broadcast.
use tauri::State;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::storage::Storage;
use crate::storage::buckets::{
    BucketError, BucketTransaction, BucketView, CategoryTotal, DateRange, DistributionSlice, Page,
    SpendingSummary,
};
use crate::storage::transactions as tx;

fn fail(e: BucketError) -> AppError {
    match e {
        BucketError::Storage(s) => s.into(),
        other => AppError::Internal(other.to_string()),
    }
}

fn input(e: tx::TxInputError) -> AppError {
    AppError::Internal(e.to_string())
}

/// A checked (chain id, transaction hash).
fn tx_key(chain_id: &str, tx_hash: &str) -> Result<(String, [u8; 32]), AppError> {
    let chain = tx::chain_id(chain_id).map_err(input)?;
    Ok((
        chain.to_owned(),
        tx::hex_bytes::<32>(tx_hash).map_err(input)?,
    ))
}

/// A checked (chain id, account, range).
fn scope(
    chain_id: &str,
    account_address: &str,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
) -> Result<(String, [u8; 20], DateRange), AppError> {
    let chain = tx::chain_id(chain_id).map_err(input)?;
    let account = tx::hex_bytes::<20>(account_address).map_err(input)?;
    Ok((
        chain.to_owned(),
        account,
        DateRange::new(from_ms, to_ms).map_err(fail)?,
    ))
}

/// Buckets in display order; archived ones only with `includeArchived`.
#[tauri::command]
#[specta::specta]
pub async fn buckets_list(
    storage: State<'_, Storage>,
    include_archived: bool,
) -> Result<Vec<BucketView>, AppError> {
    storage
        .list_buckets(include_archived)
        .await
        .map_err(Into::into)
}

/// A new custom bucket (name 1–40 characters, unique among active buckets; icon a short lowercase name).
#[tauri::command]
#[specta::specta]
pub async fn bucket_create(
    storage: State<'_, Storage>,
    name: String,
    icon: String,
) -> Result<BucketView, AppError> {
    storage
        .create_bucket(&name, &icon, now_ms())
        .await
        .map_err(fail)
}

/// Renames an active custom bucket. The eight defaults can't be renamed.
#[tauri::command]
#[specta::specta]
pub async fn bucket_rename(
    storage: State<'_, Storage>,
    id: String,
    name: String,
) -> Result<BucketView, AppError> {
    storage
        .rename_bucket(&id, &name, now_ms())
        .await
        .map_err(fail)
}

/// Archives a custom bucket. Its transactions keep their label. The defaults can't be archived.
#[tauri::command]
#[specta::specta]
pub async fn bucket_archive(
    storage: State<'_, Storage>,
    id: String,
) -> Result<BucketView, AppError> {
    storage.archive_bucket(&id, now_ms()).await.map_err(fail)
}

/// Files a tracked transaction under an active bucket (replacing any earlier one). Refused for a
/// transaction this app didn't track.
#[tauri::command]
#[specta::specta]
pub async fn transaction_bucket_assign(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
    bucket_id: String,
) -> Result<(), AppError> {
    let (chain, hash) = tx_key(&chain_id, &tx_hash)?;
    storage
        .assign_transaction_bucket(&chain, hash, &bucket_id, now_ms())
        .await
        .map_err(fail)
}

/// Moves a transaction that already has a bucket to another active bucket.
#[tauri::command]
#[specta::specta]
pub async fn transaction_bucket_reassign(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
    bucket_id: String,
) -> Result<(), AppError> {
    let (chain, hash) = tx_key(&chain_id, &tx_hash)?;
    storage
        .reassign_transaction_bucket(&chain, hash, &bucket_id, now_ms())
        .await
        .map_err(fail)
}

/// Makes a transaction uncategorised again; false if it had no bucket.
#[tauri::command]
#[specta::specta]
pub async fn transaction_bucket_remove(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
) -> Result<bool, AppError> {
    let (chain, hash) = tx_key(&chain_id, &tx_hash)?;
    storage
        .remove_transaction_bucket(&chain, hash)
        .await
        .map_err(Into::into)
}

/// The bucket id a transaction is filed under, or null.
#[tauri::command]
#[specta::specta]
pub async fn transaction_bucket_get(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
) -> Result<Option<String>, AppError> {
    let (chain, hash) = tx_key(&chain_id, &tx_hash)?;
    storage
        .get_transaction_bucket(&chain, hash)
        .await
        .map_err(Into::into)
}

/// An account's transactions in one bucket, any status (each with its outcome), newest first.
/// `limit` 1–200; the range is over the time each was signed (Unix ms, inclusive, null = open).
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)] // one per webview argument; each is checked separately
pub async fn bucket_transactions_list(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
    bucket_id: String,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
    limit: u32,
    offset: u32,
) -> Result<Vec<BucketTransaction>, AppError> {
    let (chain, account, range) = scope(&chain_id, &account_address, from_ms, to_ms)?;
    let page = Page::new(limit, offset).map_err(fail)?;
    storage
        .list_bucket_transactions(&chain, account, &bucket_id, range, page)
        .await
        .map_err(fail)
}

/// How many of an account's transactions (any status) one bucket holds in the range.
#[tauri::command]
#[specta::specta]
pub async fn bucket_transactions_count(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
    bucket_id: String,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
) -> Result<u32, AppError> {
    let (chain, account, range) = scope(&chain_id, &account_address, from_ms, to_ms)?;
    storage
        .get_bucket_transaction_count(&chain, account, &bucket_id, range)
        .await
        .map_err(fail)
}

/// Confirmed categorised spending per token, successful and unknown-amount counts, active buckets.
#[tauri::command]
#[specta::specta]
pub async fn bucket_spending_summary(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
) -> Result<SpendingSummary, AppError> {
    let (chain, account, range) = scope(&chain_id, &account_address, from_ms, to_ms)?;
    storage
        .get_bucket_spending_summary(&chain, account, range)
        .await
        .map_err(Into::into)
}

/// Each bucket's confirmed spending per token, highest first within each token.
#[tauri::command]
#[specta::specta]
pub async fn bucket_spending_by_category(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
) -> Result<Vec<CategoryTotal>, AppError> {
    let (chain, account, range) = scope(&chain_id, &account_address, from_ms, to_ms)?;
    storage
        .get_bucket_spending_by_category(&chain, account, range)
        .await
        .map_err(Into::into)
}

/// Each bucket's share (basis points and percent) of its token's categorised spending.
#[tauri::command]
#[specta::specta]
pub async fn bucket_spending_distribution(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
    from_ms: Option<f64>,
    to_ms: Option<f64>,
) -> Result<Vec<DistributionSlice>, AppError> {
    let (chain, account, range) = scope(&chain_id, &account_address, from_ms, to_ms)?;
    storage
        .get_bucket_spending_distribution(&chain, account, range)
        .await
        .map_err(Into::into)
}
