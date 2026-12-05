//! Address book commands (contacts table). They need unlocked local storage.
use tauri::State;

use crate::error::AppError;
use crate::storage::{
    Storage,
    contact_origins::ContactOrigin,
    contacts::{self as c, Contact},
    transactions as tx,
};

fn input(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

/// Every contact, by name.
#[tauri::command]
#[specta::specta]
pub async fn list_contacts(storage: State<'_, Storage>) -> Result<Vec<Contact>, AppError> {
    storage.list_contacts().await.map_err(Into::into)
}

/// Saves a new contact. `address` is 0x hex, `chain_id` is `eip155:<number>`.
#[tauri::command]
#[specta::specta]
pub async fn add_contact(
    storage: State<'_, Storage>,
    name: String,
    address: String,
    chain_id: String,
) -> Result<Contact, AppError> {
    let name = c::name(&name).map_err(input)?;
    let address = tx::hex_bytes::<20>(&address).map_err(input)?;
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    storage
        .add_contact(name, address, chain)
        .await
        .map_err(Into::into)
}

/// Replaces a contact's name, address and chain.
#[tauri::command]
#[specta::specta]
pub async fn update_contact(
    storage: State<'_, Storage>,
    id: String,
    name: String,
    address: String,
    chain_id: String,
) -> Result<Contact, AppError> {
    let id = c::id(&id).map_err(input)?;
    let name = c::name(&name).map_err(input)?;
    let address = tx::hex_bytes::<20>(&address).map_err(input)?;
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    storage
        .update_contact(id, name, address, chain)
        .await?
        .ok_or_else(|| input(c::ContactInputError::Id))
}

/// Deletes a contact. Returns false if there was none.
#[tauri::command]
#[specta::specta]
pub async fn delete_contact(storage: State<'_, Storage>, id: String) -> Result<bool, AppError> {
    let id = c::id(&id).map_err(input)?;
    storage.delete_contact(id).await.map_err(Into::into)
}

/// Marks a saved contact as added from chat (contact_origins). Returns its origin row; fails for an
/// unknown contact. Marking twice keeps the first row.
#[tauri::command]
#[specta::specta]
pub async fn contact_origin_mark(
    storage: State<'_, Storage>,
    contact_id: String,
) -> Result<ContactOrigin, AppError> {
    let id = c::id(&contact_id).map_err(input)?;
    storage
        .mark_contact_origin(id)
        .await?
        .ok_or_else(|| input(c::ContactInputError::Id))
}

/// How many addresses `contact_counterparties` reads from each source.
const COUNTERPARTIES_PER_SOURCE: i64 = 200;

/// Addresses the user has sent to, pays on a schedule, or received from (the newest of each
/// source): public addresses only, for the contacts-from-chat look-alike check.
#[tauri::command]
#[specta::specta]
pub async fn contact_counterparties(storage: State<'_, Storage>) -> Result<Vec<String>, AppError> {
    storage
        .contact_counterparties(COUNTERPARTIES_PER_SOURCE)
        .await
        .map_err(Into::into)
}

/// Records that the user confirmed a contact added from chat (its approval card in the chat). Sets the
/// time once; fails for an unknown contact or one that wasn't added from chat.
#[tauri::command]
#[specta::specta]
pub async fn contact_origin_confirm(
    storage: State<'_, Storage>,
    contact_id: String,
) -> Result<ContactOrigin, AppError> {
    let id = c::id(&contact_id).map_err(input)?;
    storage
        .confirm_contact_origin(id)
        .await?
        .ok_or_else(|| input(c::ContactInputError::Id))
}

/// Every contact added from chat, with when it was added and whether it was confirmed.
#[tauri::command]
#[specta::specta]
pub async fn contact_origin_list(
    storage: State<'_, Storage>,
) -> Result<Vec<ContactOrigin>, AppError> {
    storage.list_contact_origins().await.map_err(Into::into)
}
