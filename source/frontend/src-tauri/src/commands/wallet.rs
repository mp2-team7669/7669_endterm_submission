// @pipeline sign
use crate::error::AppError;
use crate::wallet::accounts::{Account, WalletSummary};

use serde_json::{Value, json};
use zeroize::{Zeroize, Zeroizing};

use crate::{
    secrets::Kind,
    storage::{Storage, StorageError},
    wallet::store::{self, ImportSecret, Record, WalletError},
};

fn error(value: impl std::fmt::Display) -> AppError {
    AppError::Backend(value.to_string())
}

fn wallet_kind(kind: Kind) -> &'static str {
    match kind {
        Kind::Mnemonic => "mnemonic",
        Kind::PrivateKey => "privateKey",
    }
}

fn public_accounts(record: Record) -> Vec<Account> {
    record
        .accounts
        .into_iter()
        .map(|account| Account {
            chain_id: "eip155:11155111".into(),
            address: account.address,
            derivation_path: format!("m/44'/60'/0'/0/{}", account.index),
        })
        .collect()
}

#[tauri::command]
#[specta::specta]
pub async fn list_wallets(
    storage: tauri::State<'_, Storage>,
) -> Result<Vec<WalletSummary>, AppError> {
    storage
        .wallet_files(true, move |dir, profile, opened| {
            store::names(dir)
                .into_iter()
                .map(|name| {
                    let accounts = match profile.filter(|_| opened.contains_key(&name)) {
                        Some(profile) => {
                            public_accounts(store::record(dir, profile, &name).map_err(error)?)
                        }
                        None => Vec::new(),
                    };
                    Ok(WalletSummary {
                        id: name.clone(),
                        name,
                        created_at: String::new(),
                        accounts,
                    })
                })
                .collect()
        })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn get_accounts(
    storage: tauri::State<'_, Storage>,
    wallet_id: String,
) -> Result<Vec<Account>, AppError> {
    storage
        .wallet_files(false, move |dir, profile, opened| {
            if !opened.contains_key(&wallet_id) {
                return Err(error(WalletError::Locked(wallet_id)));
            }
            Ok(public_accounts(
                store::record(dir, profile.ok_or(StorageError::Locked)?, &wallet_id)
                    .map_err(error)?,
            ))
        })
        .await
}

#[tauri::command]
#[specta::specta]
pub async fn delete_wallet(
    storage: tauri::State<'_, Storage>,
    wallet_id: String,
) -> Result<(), AppError> {
    storage
        .wallet_files(true, move |dir, _profile, opened| {
            store::delete(dir, &wallet_id).map_err(error)?;
            opened.remove(&wallet_id);
            Ok(())
        })
        .await
}

fn view(name: &str, record: Record) -> Value {
    let accounts: Vec<_> = record.accounts.into_iter().map(|account| {
        let path = format!("m/44'/60'/0'/0/{}", account.index);
        json!({ "index": account.index, "name": account.name, "address": account.address, "derivationPath": path })
    }).collect();
    json!({ "name": name, "kind": wallet_kind(record.kind), "accounts": accounts, "agent": record.agent })
}

fn take_secret(params: &mut Value, field: &str) -> Result<Zeroizing<String>, AppError> {
    match params.get_mut(field).map(Value::take) {
        Some(Value::String(text)) => Ok(Zeroizing::new(text)),
        _ => Err(error(format!("'{field}' is required."))),
    }
}

pub(crate) async fn manage(
    storage: &Storage,
    method: String,
    mut params: Value,
) -> Result<Value, AppError> {
    // Take secret fields before awaiting the storage lock, including on invalid requests.
    let passphrase = take_secret(&mut params, "passphrase");
    let mnemonic = take_secret(&mut params, "mnemonic");
    let private_key = take_secret(&mut params, "privateKey");
    storage
        .wallet_files(method == "wallet.list", move |dir, profile, opened| {
            if method == "wallet.list" {
                return Ok(Value::Array(
                    store::names(dir)
                        .into_iter()
                        .map(|name| json!({ "name": name, "unlocked": opened.contains_key(&name) }))
                        .collect(),
                ));
            }
            let profile = profile.ok_or(StorageError::Locked)?;
            let string = |field: &str| {
                params
                    .get(field)
                    .and_then(Value::as_str)
                    .ok_or_else(|| error(format!("'{field}' is required.")))
            };
            let name = string("name")?;
            store::validate_name(name).map_err(error)?;
            let record = match method.as_str() {
                "wallet.create" | "wallet.import" => {
                    let passphrase = passphrase?;
                    if method == "wallet.create" {
                        store::create(dir, profile, name, &passphrase)
                    } else {
                        let secret = match (mnemonic.ok(), private_key.ok()) {
                            (Some(phrase), None) => ImportSecret::Phrase(phrase),
                            (None, Some(key)) => ImportSecret::PrivateKey(key),
                            _ => {
                                return Err(error(
                                    "Enter either the recovery phrase or the private key.",
                                ));
                            }
                        };
                        store::import(dir, profile, name, &passphrase, secret)
                    }
                }
                "wallet.unlock" => store::unlock(dir, profile, name, &passphrase?),
                "wallet.lock" => {
                    opened.remove(name);
                    return Ok(Value::Null);
                }
                "wallet.showPhrase" => {
                    let (kind, mut secret) =
                        store::reveal(dir, profile, name, &passphrase?).map_err(error)?;
                    let result = json!({ "kind": wallet_kind(kind), "value": secret.as_str() });
                    secret.zeroize();
                    return Ok(result);
                }
                "wallet.accounts"
                | "wallet.addAccount"
                | "wallet.renameAccount"
                | "wallet.removeAccount" => {
                    if !opened.contains_key(name) {
                        return Err(error(WalletError::Locked(name.into())));
                    }
                    match method.as_str() {
                        "wallet.accounts" => store::record(dir, profile, name),
                        "wallet.addAccount" => store::add_account(
                            dir,
                            profile,
                            name,
                            params
                                .get("label")
                                .and_then(Value::as_str)
                                .filter(|label| !label.trim().is_empty()),
                        ),
                        "wallet.removeAccount" => {
                            let index = params
                                .get("index")
                                .and_then(Value::as_u64)
                                .and_then(|index| u32::try_from(index).ok())
                                .ok_or_else(|| error("'index' must be an account index."))?;
                            store::remove_account(dir, profile, name, index)
                        }
                        _ => {
                            let index = params
                                .get("index")
                                .and_then(Value::as_u64)
                                .and_then(|index| u32::try_from(index).ok())
                                .ok_or_else(|| error("'index' must be an account index."))?;
                            store::rename_account(dir, profile, name, index, string("label")?)
                        }
                    }
                }
                _ => return Err(error("Unknown wallet method.")),
            }
            .map_err(error)?;
            opened.insert(name.into(), std::time::Instant::now());
            Ok(view(name, record))
        })
        .await
}

/// Refusal for account-policy calls that still require a main account, such as batch revocation.
pub(crate) const AGENT_NOT_SENDER: &str = "The Agent Account pays only batches, scheduled payments and USDC to ETH swaps. Select one of your main accounts for this.";

/// While "Only pay saved contacts" is on (SG-11), `to` must be a saved contact or an account of `wallet`.
pub(crate) async fn check_recipient(
    storage: &Storage,
    wallet: &str,
    to: &str,
) -> Result<(), AppError> {
    if !storage.only_contacts().await? {
        return Ok(());
    }
    let refused = || {
        error(
            "Paying only saved contacts is on: save this address as a contact first, or turn the setting off.",
        )
    };
    let to: alloy_primitives::Address = to.trim().parse().map_err(|_| refused())?;
    if storage
        .list_contacts()
        .await?
        .iter()
        .any(|c| c.address.parse().ok() == Some(to))
    {
        return Ok(());
    }
    let name = wallet.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let record =
                store::record(dir, profile.ok_or(StorageError::Locked)?, &name).map_err(error)?;
            if record
                .accounts
                .iter()
                .any(|a| a.address.parse().ok() == Some(to))
            {
                Ok(())
            } else {
                Err(refused())
            }
        })
        .await
}

/// `from` is one of the wallet's own accounts (never its agent account): what `batch.revoke` may undo.
pub(crate) async fn check_sender(storage: &Storage, params: &Value) -> Result<(), AppError> {
    sender_of_wallet(storage, params, false).await
}

/// `from` is one of the wallet's own accounts or its agent account: who may send or swap normally.
pub(crate) async fn check_sender_or_agent(
    storage: &Storage,
    params: &Value,
) -> Result<(), AppError> {
    sender_of_wallet(storage, params, true).await
}

async fn sender_of_wallet(
    storage: &Storage,
    params: &Value,
    with_agent: bool,
) -> Result<(), AppError> {
    let name = params
        .get("wallet")
        .and_then(Value::as_str)
        .ok_or_else(|| error("'wallet' is required."))?
        .to_owned();
    let from: alloy_primitives::Address = params
        .get("from")
        .and_then(Value::as_str)
        .and_then(|from| from.parse().ok())
        .ok_or_else(|| error("'from' must be an address."))?;
    storage
        .wallet_files(false, move |dir, profile, _| {
            let record =
                store::record(dir, profile.ok_or(StorageError::Locked)?, &name).map_err(error)?;
            let own = record
                .accounts
                .iter()
                .any(|account| account.address.parse().ok() == Some(from));
            let is_agent = record.agent.as_deref().and_then(|a| a.parse().ok()) == Some(from);
            match (own, is_agent) {
                (true, _) => Ok(()),
                (false, true) if with_agent => Ok(()),
                (false, true) => Err(error(AGENT_NOT_SENDER)),
                (false, false) => Err(error("That account isn't in this wallet.")),
            }
        })
        .await
}

/// The account batches are paid from: the wallet's agent account (sign::AGENT_PATH under its root),
/// never main (the signer refuses anything else too, signing::sign_batch). Its address is in the
/// wallet record from the last PIN; the agent's key is derived only when signing.
pub(crate) async fn agent_account(
    storage: &Storage,
    wallet: &str,
) -> Result<alloy_primitives::Address, AppError> {
    agent_address(storage, wallet, true).await
}

/// The agent account's address from the wallet's record. `opened`: only for a wallet unlocked in
/// this session. Without it, for a caller that opens the wallet with its PIN next and checks the
/// key against this address (a new schedule's grants).
pub(crate) async fn agent_address(
    storage: &Storage,
    wallet: &str,
    opened: bool,
) -> Result<alloy_primitives::Address, AppError> {
    let name = wallet.to_owned();
    storage
        .wallet_files(false, move |dir, profile, unlocked| {
            if opened && !unlocked.contains_key(&name) {
                return Err(error(WalletError::Locked(name.clone())));
            }
            store::record(dir, profile.ok_or(StorageError::Locked)?, &name)
                .map_err(error)?
                .agent
                .and_then(|a| a.parse().ok())
                .ok_or_else(|| {
                    error("Open the wallet with its PIN once more to set up its agent account.")
                })
        })
        .await
}

/// Main's delegation status from its code (rule: main never delegates, but another wallet may have
/// delegated it): "plain" (no code), "delegated" with the delegate's address (0xef0100 || address),
/// or "code" (anything else).
pub(crate) fn delegation_status(code: &str) -> Value {
    let c = code.trim().to_lowercase();
    let hex = c.strip_prefix("0x").unwrap_or(&c);
    if hex.chars().all(|ch| ch == '0') {
        return json!({ "status": "plain" });
    }
    match hex.strip_prefix("ef0100") {
        Some(rest) if rest.len() == 40 => match rest.parse::<alloy_primitives::Address>() {
            Ok(delegate) => {
                json!({ "status": "delegated", "delegate": delegate.to_checksum(None) })
            }
            Err(_) => json!({ "status": "code" }),
        },
        _ => json!({ "status": "code" }),
    }
}

/// `wallet.mainStatus { wallet }`: reads main's code (through the bridge, on main's circuit) and says
/// whether another wallet delegated it. Called at import and each launch; Paws warns and shows the
/// delegate, and the user can undo it (batch.revoke).
pub(crate) async fn main_status(
    backend: &super::backend::Backend,
    storage: &Storage,
    wallet: &str,
) -> Result<Value, AppError> {
    let name = wallet.to_owned();
    let main: alloy_primitives::Address = storage
        .wallet_files(false, move |dir, profile, _| {
            let record =
                store::record(dir, profile.ok_or(StorageError::Locked)?, &name).map_err(error)?;
            record
                .accounts
                .first()
                .and_then(|a| a.address.parse().ok())
                .ok_or_else(|| error("This wallet has no account."))
        })
        .await?;
    let code = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "recipientCode", "address": main.to_checksum(None), "block": "latest" }),
        std::time::Duration::from_secs(60),
    )?;
    let code = code
        .as_str()
        .ok_or_else(|| error("The RPC returned malformed code for the main account."))?;
    let mut status = delegation_status(code);
    status["main"] = json!(main.to_checksum(None));
    Ok(status)
}

/// `wallet.agentStatus { wallet }`: returns the wallet's agent address, EIP-7702 delegation status
/// (`enabled` = delegated), and ETH balance in wei.
pub(crate) async fn agent_status(
    backend: &super::backend::Backend,
    storage: &Storage,
    wallet: &str,
) -> Result<Value, AppError> {
    let name = wallet.to_owned();
    let agent = agent_address(storage, &name, false).await?;
    let addr = agent.to_checksum(None);
    let code = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "recipientCode", "address": addr, "block": "latest" }),
        std::time::Duration::from_secs(60),
    )?;
    let code = code
        .as_str()
        .ok_or_else(|| error("The RPC returned malformed code for the agent account."))?;
    let bal_hex = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "balance", "account": addr, "block": "latest" }),
        std::time::Duration::from_secs(60),
    )?;
    let bal_str = bal_hex
        .as_str()
        .ok_or_else(|| error("The RPC returned a malformed balance for the agent account."))?;
    let bal_clean = bal_str.trim().strip_prefix("0x").unwrap_or(bal_str.trim());
    let bal_wei = alloy_primitives::U256::from_str_radix(
        if bal_clean.is_empty() { "0" } else { bal_clean },
        16,
    )
    .map_err(|_| error("The RPC returned an invalid hex balance for the agent account."))?;
    let mut status = delegation_status(code);
    let enabled = status.get("status").and_then(Value::as_str) == Some("delegated");
    status["address"] = json!(addr);
    status["enabled"] = json!(enabled);
    status["balanceWei"] = json!(bal_wei.to_string());
    Ok(status)
}

#[cfg(test)]
mod tests;
