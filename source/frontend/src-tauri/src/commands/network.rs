//! Wallet network policy: which requests may disclose data to the RPC provider. Decided by rule, never
//! by a prompt; the user approves actions, not lookups.
use std::{
    collections::{HashSet, VecDeque},
    sync::Mutex,
};

use alloy_primitives::{Address, B256};
use alloy_sol_types::{SolCall, sol};
use serde_json::{Value, json};

use crate::signing::review::ens;
use crate::{error::AppError, storage::Storage, wallet::store};

sol! {
    struct Call3 { address target; bool allowFailure; bytes callData; }
    function aggregate3(Call3[] calls);
    function balanceOf(address owner);
}

const MULTICALL: Address = alloy_primitives::address!("ca11bde05977b3631167028862be2a173976ca11");

pub(super) fn public_method(method: &str) -> bool {
    matches!(
        method,
        "message.sign"
            | "status"
            | "setPaused"
            | "pause.status"
            | "security.checkPolicy"
            | "network.health"
            | "network.read"
            | "network.resolveEns"
            | "balances"
            | "send.prepare"
            | "send.sign"
            | "send.broadcast"
            | "send.status"
            | "swap.quote"
            | "swap.prepare"
            | "swap.simulate"
            | "swap.sign"
            | "swap.broadcast"
            | "swap.atomicStatus"
            // Batch payments (commands/batch.rs): Rust resolves the recipients and signs.
            | "batch.prepare"
            | "batch.revoke"
            // The zkAPI note (commands/zkapi.rs): Rust builds, checks and signs every vault transaction.
            | "zkapi.status"
            | "zkapi.deposit"
            | "zkapi.close"
            | "zkapi.escape"
            | "zkapi.finishEscape"
            // Lane B: revoke a schedule's grants, or freeze them all (commands/batch.rs).
            | "grants.revoke"
            | "grants.freeze"
            | "grants.gasFloat"
            | "wallet.mainStatus"
            | "wallet.agentStatus"
            // Stealth addresses (commands/stealth.rs): Rust looks up only saved contacts and the
            // wallet's own main account; announcements are fetched whole.
            | "stealth.meta"
            | "stealth.register"
            | "stealth.lookup"
            | "stealth.scan"
            | "stealth.list"
            | "stealth.sweep"
            | "batch.sign"
            | "batch.broadcast"
            | "tx.state"
            | "security.config"
            | "security.guard"
            | "security.align"
            | "llm.complete"
            | "llm.warm"
            | "llm.prepare"
            | "llm.status"
            | "llm.clearContext"
            | "llm.setNearKey"
            | "llm.setOpenRouterKey"
            | "privacy.lightClient"
            | "web.search"
            | "web.setSearchKey"
            | "price.get"
            | "fx.rates"
            | "market.overview"
            | "market.history"
            // RSS headlines over Tor (backend/src/news/feed.ts): public feed URLs, nothing about the user.
            | "news.latest"
            // Local speech-to-text and the Spanish→English review (whisper.cpp, Opus-MT): no network.
            | "voice.transcribe"
            | "voice.review"
            | "models.list"
            | "models.systemInfo"
            | "models.download"
            | "models.cancelDownload"
            | "models.select"
            | "models.delete"
    )
}

fn error(message: &str) -> AppError {
    AppError::Backend(message.into())
}

#[derive(Debug, PartialEq)]
enum Scope {
    Public,
    Account(Address),
    Recipient(Address),
    Transaction(B256),
    Ens(String),
    Swap(Option<Address>),
}

fn address(value: &Value) -> Result<Address, AppError> {
    value
        .as_str()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| error("Invalid Ethereum address."))
}

fn hash(value: &Value) -> Result<B256, AppError> {
    value
        .as_str()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| error("Invalid transaction hash."))
}

fn block(value: &Value) -> bool {
    value.as_str().is_some_and(|tag| {
        matches!(tag, "latest" | "pending" | "safe" | "finalized")
            || tag.strip_prefix("0x").is_some_and(|n| {
                u64::from_str_radix(n, 16).is_ok_and(|number| format!("0x{number:x}") == tag)
            })
    })
}

fn token(address: Address) -> bool {
    // The balance and swap catalogs are both used by existing callers.
    static TOKENS: std::sync::OnceLock<Vec<Address>> = std::sync::OnceLock::new();
    TOKENS
        .get_or_init(|| {
            let catalog: Value =
                serde_json::from_str(include_str!("../../../../backend/src/swap/sepolia.json"))
                    .expect("bundled token catalog");
            let mut tokens: Vec<Address> = catalog["tokens"]
                .as_array()
                .expect("bundled tokens")
                .iter()
                .filter(|token| token["verified"] == true)
                .filter_map(|token| token["address"].as_str()?.parse().ok())
                .collect();
            tokens.push(alloy_primitives::address!(
                "779877a7b0d9e8603169ddbd7836e478b4624789"
            ));
            tokens
        })
        .contains(&address)
}

fn multicall(call: &Value) -> Result<(Address, Vec<(Address, bool)>), AppError> {
    let bad = || error("Only listed token balance calls are allowed.");
    if call.as_object().is_none_or(|fields| fields.len() != 2) || address(&call["to"])? != MULTICALL
    {
        return Err(bad());
    }
    let data = call["data"]
        .as_str()
        .and_then(|s| s.strip_prefix("0x"))
        .ok_or_else(bad)?;
    if data.len() > 32768 {
        return Err(bad());
    }
    let bytes = hex::decode(data).map_err(|_| bad())?;
    let decoded = aggregate3Call::abi_decode(&bytes).map_err(|_| bad())?;
    if decoded.calls.is_empty() || decoded.calls.len() > 32 || decoded.abi_encode() != bytes {
        return Err(bad());
    }
    let mut owner = None;
    let mut tokens = Vec::with_capacity(decoded.calls.len());
    for entry in decoded.calls {
        let balance = balanceOfCall::abi_decode(&entry.callData).map_err(|_| bad())?;
        if !token(entry.target)
            || balance.abi_encode() != entry.callData
            || owner.is_some_and(|previous| previous != balance.owner)
        {
            return Err(bad());
        }
        owner = Some(balance.owner);
        tokens.push((entry.target, entry.allowFailure));
    }
    Ok((owner.ok_or_else(bad)?, tokens))
}

fn read_scope(payload: &Value) -> Result<Scope, AppError> {
    let args = payload["params"]
        .as_array()
        .ok_or_else(|| error("Invalid wallet read parameters."))?;
    match (payload["method"].as_str(), args.as_slice()) {
        (Some("eth_chainId" | "eth_blockNumber" | "eth_maxPriorityFeePerGas"), []) => {
            Ok(Scope::Public)
        }
        (Some("eth_getBlockByNumber"), [tag, Value::Bool(false)]) if block(tag) => {
            Ok(Scope::Public)
        }
        (Some("eth_getBalance" | "eth_getTransactionCount"), [account, tag]) if block(tag) => {
            Ok(Scope::Account(address(account)?))
        }
        (Some("eth_getCode"), [recipient, tag]) if block(tag) => {
            Ok(Scope::Recipient(address(recipient)?))
        }
        (Some("eth_getTransactionByHash" | "eth_getTransactionReceipt"), [target]) => {
            Ok(Scope::Transaction(hash(target)?))
        }
        (Some("eth_call"), [call, tag]) if block(tag) => Ok(Scope::Account(multicall(call)?.0)),
        _ => Err(error(
            "This RPC operation is outside the wallet's read policy.",
        )),
    }
}

/// Translate the compatibility adapter to a semantic operation before crossing the broker pipe.
pub(super) fn broker_read(payload: &Value) -> Result<Value, AppError> {
    let scope = read_scope(payload)?;
    let args = &payload["params"];
    let operation = match payload["method"].as_str() {
        Some("eth_chainId") => json!({"operation":"chainId"}),
        Some("eth_blockNumber") => json!({"operation":"head"}),
        Some("eth_maxPriorityFeePerGas") => json!({"operation":"tip"}),
        Some("eth_getBlockByNumber") => json!({"operation":"block","block":args[0]}),
        Some("eth_getBalance") => json!({"operation":"balance","account":args[0],"block":args[1]}),
        Some("eth_getTransactionCount") => {
            json!({"operation":"nonce","account":args[0],"block":args[1]})
        }
        Some("eth_getCode") => {
            json!({"operation":"recipientCode","address":args[0],"block":args[1]})
        }
        Some("eth_getTransactionByHash") => json!({"operation":"transaction","hash":args[0]}),
        Some("eth_getTransactionReceipt") => json!({"operation":"receipt","hash":args[0]}),
        Some("eth_call") => {
            let (_, tokens) = multicall(&args[0])?;
            let Scope::Account(owner) = scope else {
                return Err(error("Invalid token balance scope."));
            };
            json!({"operation":"tokenBalances","account":owner,"block":args[1],"tokens":tokens})
        }
        _ => return Err(error("Unsupported wallet read operation.")),
    };
    Ok(operation)
}

/// Distinct addresses, hashes and ENS names outside the user's accounts and contacts that one unlocked
/// session may look up. Bounds how much a compromised caller can disclose through lookups.
const OUTSIDE_LOOKUPS: usize = 20;
const REFUSALS_KEPT: usize = 64;

#[derive(Default)]
pub(crate) struct WalletNetwork {
    signed: Mutex<(u64, VecDeque<B256>)>,
    outside: Mutex<(u64, HashSet<String>)>,
    refused: Mutex<VecDeque<Value>>,
}

impl WalletNetwork {
    pub(crate) async fn record_signed(&self, storage: &Storage, result: &Value) {
        if let (Some(generation), Ok(hash)) =
            (storage.session_generation().await, hash(&result["hash"]))
        {
            let mut known = self.signed.lock().unwrap_or_else(|e| e.into_inner());
            if known.0 != generation {
                *known = (generation, Default::default());
            }
            if known.1.len() >= 256 {
                known.1.pop_front();
            }
            known.1.push_back(hash);
        }
    }

    /// `network.health` also reports the wallet's recent refusals: method and fixed reason, never a target.
    pub(crate) fn annotate(&self, method: &str, result: &mut Value) {
        if method == "network.health" {
            let refused = self.refused.lock().unwrap_or_else(|e| e.into_inner());
            result["refused"] = Value::Array(refused.iter().cloned().collect());
        }
    }

    async fn owns(storage: &Storage, target: Address) -> Result<bool, AppError> {
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
                for name in store::names(dir) {
                    if store::record(dir, profile, &name).is_ok_and(|record| {
                        record
                            .agent
                            .as_deref()
                            .and_then(|a| a.parse::<Address>().ok())
                            == Some(target)
                            || record.accounts.iter().any(|account| {
                                account.address.parse::<Address>().ok() == Some(target)
                            })
                    }) {
                        return Ok(true);
                    }
                }
                Ok(false)
            })
            .await
    }

    async fn saved_contact(storage: &Storage, target: Address) -> Result<bool, AppError> {
        Ok(storage.list_contacts().await?.iter().any(|contact| {
            contact
                .address
                .rsplit(':')
                .next()
                .and_then(|a| a.parse().ok())
                == Some(target)
        }))
    }

    /// Decides a wallet network request by policy, with no prompt: allowed, or refused with a fixed
    /// reason. The user approves actions (review card and PIN), not network requests.
    pub(crate) async fn authorize(
        &self,
        storage: &Storage,
        method: &str,
        params: &Value,
    ) -> Result<(), AppError> {
        let decision = self.decide(storage, method, params).await;
        if let Err(reason) = &decision {
            // Method and fixed reason only, never the target, as in `network.health`.
            let entry = json!({ "method": method, "reason": reason.to_string() });
            {
                let mut refused = self.refused.lock().unwrap_or_else(|e| e.into_inner());
                if refused.len() == REFUSALS_KEPT {
                    refused.pop_front();
                }
                refused.push_back(entry.clone());
            }
            storage
                .ledger_note(crate::signing::ledger::Kind::Egress, entry)
                .await;
        }
        decision
    }

    async fn decide(
        &self,
        storage: &Storage,
        method: &str,
        params: &Value,
    ) -> Result<(), AppError> {
        let amount = |field: &str, message: &str| {
            params[field]
                .as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 40
                        && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                })
                .map(|_| ())
                .ok_or_else(|| error(message))
        };
        let scope = match method {
            "network.read" => read_scope(params)?,
            "balances" => Scope::Recipient(address(&params["address"])?),
            "swap.quote" | "swap.prepare" => {
                for field in ["tokenIn", "tokenOut"] {
                    params[field]
                        .as_str()
                        .filter(|value| {
                            !value.is_empty()
                                && value.len() <= 42
                                && value.bytes().all(|b| b.is_ascii_alphanumeric())
                        })
                        .ok_or_else(|| error("Invalid swap token."))?;
                }
                amount("amountIn", "Invalid swap amount.")?;
                Scope::Swap(params.get("from").map(address).transpose()?)
            }
            "swap.simulate" => Scope::Swap(params.get("from").map(address).transpose()?),
            "send.prepare" => {
                amount("amount", "Invalid transfer amount.")?;
                Scope::Recipient(address(&params["to"])?)
            }
            "send.status" | "tx.state" => Scope::Transaction(hash(&params["hash"])?),
            "network.resolveEns" => {
                // ENSIP-15 form, so spelling one name differently can't count as a new lookup
                let name = params["name"]
                    .as_str()
                    .and_then(|s| ens::normalize(s).ok())
                    .ok_or_else(|| error("Invalid ENS name."))?;
                Scope::Ens(name)
            }
            _ => return Ok(()),
        };
        if scope == Scope::Public {
            return Ok(());
        }
        let generation = storage
            .session_generation()
            .await
            .ok_or(crate::storage::StorageError::Locked)?;
        let outside = match scope {
            Scope::Public => return Ok(()),
            Scope::Account(target) => {
                return if Self::owns(storage, target).await? {
                    Ok(())
                } else {
                    Err(error(
                        "This account does not belong to the unlocked wallet profile.",
                    ))
                };
            }
            Scope::Swap(owner) => {
                return match owner {
                    Some(account) if !Self::owns(storage, account).await? => Err(error(
                        "This account does not belong to the unlocked wallet profile.",
                    )),
                    _ => Ok(()),
                };
            }
            Scope::Recipient(target) => {
                if Self::owns(storage, target).await?
                    || Self::saved_contact(storage, target).await?
                {
                    return Ok(());
                }
                target.to_string()
            }
            Scope::Transaction(target) => {
                {
                    let known = self.signed.lock().unwrap_or_else(|e| e.into_inner());
                    if known.0 == generation && known.1.contains(&target) {
                        return Ok(());
                    }
                }
                if method == "tx.state" {
                    return Err(error(
                        "Only transactions this wallet signed are followed automatically.",
                    ));
                }
                target.to_string()
            }
            Scope::Ens(name) => name,
        };
        let mut seen = self.outside.lock().unwrap_or_else(|e| e.into_inner());
        if seen.0 != generation {
            *seen = (generation, HashSet::new());
        }
        if !seen.1.contains(&outside) && seen.1.len() >= OUTSIDE_LOOKUPS {
            return Err(error(
                "This session has looked up as many outside addresses as it may. Lock and unlock the wallet to continue.",
            ));
        }
        seen.1.insert(outside);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_listed_token_balances_have_account_scope() {
        let owner = Address::repeat_byte(1);
        let listed = alloy_primitives::address!("1c7d4b196cb0c7b01d743fbc6116a902379c7238");
        let call = |token, data: Vec<u8>| {
            let bytes = aggregate3Call {
                calls: vec![Call3 {
                    target: token,
                    allowFailure: true,
                    callData: data.into(),
                }],
            }
            .abi_encode();
            json!({"method":"eth_call","params":[{"to":MULTICALL,"data":format!("0x{}",hex::encode(bytes))},"latest"]})
        };
        let balance = balanceOfCall { owner }.abi_encode();
        assert_eq!(
            read_scope(&call(listed, balance.clone())).unwrap(),
            Scope::Account(owner)
        );
        assert!(read_scope(&call(Address::repeat_byte(2), balance.clone())).is_err());
        let mut extra = balance;
        extra.push(0);
        assert!(read_scope(&call(listed, extra)).is_err());
    }

    #[test]
    fn locked_profiles_and_internal_methods_are_refused() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().to_owned());
            let policy = WalletNetwork::default();
            let request = json!({"hash": B256::repeat_byte(1)});
            assert!(
                policy
                    .authorize(&storage, "send.status", &request)
                    .await
                    .is_err()
            );
            assert!(!public_method("internal.network.read"));
            assert!(!public_method("setMode"));
            assert!(public_method("models.list"));
            assert!(public_method("models.download"));
            assert!(public_method("models.select"));
            assert!(public_method("models.delete"));
            assert!(public_method("privacy.lightClient"));
        });
    }

    fn unlocked() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().to_owned());
        tauri::async_runtime::block_on(storage.create_profile(
            "alice".into(),
            "test-only correct horse battery staple".to_owned().into(),
        ))
        .unwrap();
        (dir, storage)
    }

    fn lookup(n: u8) -> Value {
        json!({ "address": Address::repeat_byte(n) })
    }

    #[test]
    fn ens_names_count_once_in_their_ens_form_and_look_alikes_are_refused() {
        let (_dir, storage) = unlocked();
        let policy = WalletNetwork::default();
        let name = |n: &str| json!({ "name": n });
        tauri::async_runtime::block_on(async {
            for n in 1..OUTSIDE_LOOKUPS as u8 {
                policy
                    .authorize(&storage, "balances", &lookup(n))
                    .await
                    .unwrap();
            }
            // the last free target: other spellings of the same name don't take another
            for spelling in ["bob.eth", "BOB.eth", " Bob.ETH ", "b\u{200b}ob.eth"] {
                policy
                    .authorize(&storage, "network.resolveEns", &name(spelling))
                    .await
                    .unwrap();
            }
            assert!(
                policy
                    .authorize(&storage, "network.resolveEns", &name("carol.eth"))
                    .await
                    .is_err()
            );
            let invalid = policy
                .authorize(&storage, "network.resolveEns", &name("b\u{43e}b.eth"))
                .await;
            assert!(
                invalid
                    .unwrap_err()
                    .to_string()
                    .contains("Invalid ENS name")
            );
        });
    }

    #[test]
    fn outside_lookups_are_allowed_without_a_prompt_up_to_the_session_limit() {
        let (_dir, storage) = unlocked();
        let policy = WalletNetwork::default();
        tauri::async_runtime::block_on(async {
            for n in 1..=OUTSIDE_LOOKUPS as u8 {
                policy
                    .authorize(&storage, "balances", &lookup(n))
                    .await
                    .unwrap();
            }
            // The same target again costs nothing; a new one is refused, and the refusal is reported.
            policy
                .authorize(&storage, "balances", &lookup(1))
                .await
                .unwrap();
            let over = policy.authorize(&storage, "balances", &lookup(200)).await;
            assert!(
                over.unwrap_err()
                    .to_string()
                    .contains("as many outside addresses")
            );
            let ens = policy
                .authorize(
                    &storage,
                    "network.resolveEns",
                    &json!({ "name": "bob.eth" }),
                )
                .await;
            assert!(ens.is_err());
            let mut health = json!({});
            policy.annotate("network.health", &mut health);
            let refused = health["refused"].as_array().unwrap();
            assert_eq!(refused.len(), 2);
            assert_eq!(refused[0]["method"], "balances");
            assert!(
                !health
                    .to_string()
                    .contains(&Address::repeat_byte(200).to_string())
            );

            // A new unlocked session starts a new count.
            storage.lock().await.unwrap();
            storage
                .unlock(
                    "alice".into(),
                    "test-only correct horse battery staple".to_owned().into(),
                )
                .await
                .unwrap();
            policy
                .authorize(&storage, "balances", &lookup(200))
                .await
                .unwrap();
        });
    }

    #[test]
    fn contacts_signed_hashes_and_quotes_never_count() {
        let (_dir, storage) = unlocked();
        let policy = WalletNetwork::default();
        tauri::async_runtime::block_on(async {
            let contact = Address::repeat_byte(0xc0);
            storage
                .add_contact("Bob", contact.0.0, "eip155:11155111")
                .await
                .unwrap();
            for n in 1..=OUTSIDE_LOOKUPS as u8 {
                policy
                    .authorize(&storage, "balances", &lookup(n))
                    .await
                    .unwrap();
            }
            policy
                .authorize(
                    &storage,
                    "send.prepare",
                    &json!({ "to": contact, "amount": "0.01" }),
                )
                .await
                .unwrap();
            policy
                .authorize(
                    &storage,
                    "swap.quote",
                    &json!({ "tokenIn": "ETH", "tokenOut": "USDC", "amountIn": "0.005" }),
                )
                .await
                .unwrap();
            let hash = B256::repeat_byte(7);
            assert!(
                policy
                    .authorize(&storage, "tx.state", &json!({ "hash": hash }))
                    .await
                    .is_err()
            );
            policy
                .record_signed(&storage, &json!({ "hash": hash }))
                .await;
            policy
                .authorize(&storage, "tx.state", &json!({ "hash": hash }))
                .await
                .unwrap();
        });
    }

    #[test]
    fn reads_of_accounts_outside_the_profile_and_foreign_swap_owners_are_refused() {
        let (_dir, storage) = unlocked();
        let policy = WalletNetwork::default();
        tauri::async_runtime::block_on(async {
            let other = Address::repeat_byte(9);
            let read = json!({ "method": "eth_getBalance", "params": [other, "latest"] });
            assert!(
                policy
                    .authorize(&storage, "network.read", &read)
                    .await
                    .is_err()
            );
            let swap =
                json!({ "tokenIn": "ETH", "tokenOut": "USDC", "amountIn": "1", "from": other });
            assert!(
                policy
                    .authorize(&storage, "swap.prepare", &swap)
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn rejects_arbitrary_rpc_parameters() {
        for (method, params) in [
            (
                "eth_getBalance",
                json!(["0x0000000000000000000000000000000000000001", "0x00"]),
            ),
            ("eth_getBlockByNumber", json!(["latest", true])),
            (
                "eth_estimateGas",
                json!([{"to":"0x0000000000000000000000000000000000000001"}]),
            ),
            (
                "eth_call",
                json!([{"to":MULTICALL,"data":"0x1234"},"latest"]),
            ),
            ("eth_sendRawTransaction", json!(["0x1234"])),
        ] {
            assert!(
                read_scope(&json!({"method":method,"params":params})).is_err(),
                "{method}"
            );
        }
        assert_eq!(
            read_scope(&json!({"method":"eth_getBlockByNumber","params":["latest",false]}))
                .unwrap(),
            Scope::Public
        );
    }
}
