//! Incoming-payment monitoring, driven by the existing scheduler thread.
//!
//! For every network with monitored accounts, Rust asks the Node bridge (`internal.chain.scan`,
//! native code only) to scan a bounded batch of blocks: native ETH by matching transaction
//! recipients, ERC-20 through the existing `getTransferLogs` + `safety.ts` validation. Node reads
//! the chain; Rust saves the transfers, their notifications and the advanced block cursors
//! (existing `polling_progress` table) in ONE transaction, or nothing.
//!
//! - First run for an account: its cursor starts at the current block (no history scan).
//! - Catch-up: batches of MAX_BLOCKS_PER_BATCH, up to MAX_BATCHES_PER_PASS per pass, every pass,
//!   until it reaches the head. Nothing is skipped; the backlog is visible in the status.
//! - Reorganization: if a saved cursor's block hash is no longer canonical, the cursor rewinds
//!   REORG_DEPTH blocks and unconfirmed transfers above it are marked reorged; the re-scan finds
//!   them again if they are still on chain (their notification already exists: none is repeated).
//! - Confirmation: a transfer becomes `confirmed` once its block is deep enough and still canonical.
//!   That updates the row only: exactly one notification per incoming payment.
//! - RPC errors: nothing is saved, the cursor stays, the batch is retried next pass. Never reported
//!   as a failed payment.
//! - Not detected: ETH moved by contract code (internal transactions); that needs tracing.
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::{Value, json};

use super::{NotificationEvent, Producer, hex0x, normalize, parse_hex};
use crate::error::AppError;
use crate::scheduler::Bridge;
use crate::storage::Storage;
use crate::storage::notifications::{
    IncomingTransfer, MonitoredAccount, ScanCursor, UnlistedTokenEntry,
};

pub const MAX_BLOCKS_PER_BATCH: u64 = 50;
pub const QUIET_BLOCKS_PER_BATCH: u64 = 1_000;
pub const MAX_BATCHES_PER_PASS: usize = 5;
pub const REORG_DEPTH: u64 = 12;
const MIN_PASS_INTERVAL_MS: i64 = 12_000;
const MAX_VERIFY: i64 = 50;

#[derive(Debug, Clone, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorStatus {
    pub chain_id: String,
    pub accounts: u32,
    pub head_block: Option<f64>,
    /// Blocks not scanned yet for the furthest-behind account (catch-up backlog).
    pub behind_blocks: Option<f64>,
    pub last_scan_at: Option<f64>,
    pub last_error: Option<String>,
}

#[derive(Default)]
pub struct Monitor {
    running: AtomicBool,
    catching_up: AtomicBool,
    has_accounts: AtomicBool,
    last_pass: Mutex<i64>,
    status: Mutex<BTreeMap<String, MonitorStatus>>,
    /// The price-alert check's timer (price_alerts.rs), kept here so every scheduler context has one.
    pub alerts: super::price_alerts::AlertTimer,
}

fn run<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

fn number(v: &Value) -> Option<i64> {
    v.as_str()?.parse::<i64>().ok().filter(|n| *n >= 0)
}

fn bad() -> AppError {
    AppError::Backend("The backend returned an unexpected scan result; nothing was saved.".into())
}

/// (address, number, hash) entries in a scan reply list.
fn checkpoints(reply: &Value, key: &str) -> Result<Vec<ScanCursor>, AppError> {
    let Some(list) = reply.get(key) else {
        return Ok(Vec::new());
    };
    list.as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|c| {
            Ok((
                c.get("address")
                    .and_then(Value::as_str)
                    .and_then(parse_hex::<20>)
                    .ok_or_else(bad)?,
                c.get("number").and_then(number).ok_or_else(bad)?,
                c.get("hash")
                    .and_then(Value::as_str)
                    .and_then(parse_hex::<32>)
                    .ok_or_else(bad)?,
            ))
        })
        .collect()
}

fn transfer(t: &Value) -> Result<(IncomingTransfer, bool), AppError> {
    let text = |k: &str| t.get(k).and_then(Value::as_str).ok_or_else(bad);
    let asset = text("asset")?.to_ascii_lowercase();
    let asset = if asset == "eth" {
        "ETH".to_owned()
    } else {
        asset
    };
    let log_index = t
        .get("logIndex")
        .and_then(Value::as_i64)
        .filter(|i| *i >= -1)
        .ok_or_else(bad)?;
    let raw_amount = text("rawAmount")?.to_owned();
    // ERC-20 amounts can exceed u128: canonical decimal of up to 78 digits.
    let canonical = (1..=78).contains(&raw_amount.len())
        && raw_amount.bytes().all(|b| b.is_ascii_digit())
        && (raw_amount == "0" || !raw_amount.starts_with('0'));
    if !canonical {
        return Err(bad());
    }
    let followed = t.get("followed").and_then(Value::as_bool).unwrap_or(true);
    Ok((
        IncomingTransfer {
            tx_hash: parse_hex::<32>(text("txHash")?).ok_or_else(bad)?,
            log_index,
            recipient: parse_hex::<20>(text("recipient")?).ok_or_else(bad)?,
            sender: parse_hex::<20>(text("sender")?).ok_or_else(bad)?,
            asset,
            raw_amount,
            display_amount: super::sanitize_text(text("displayAmount")?, 64),
            display_asset: super::sanitize_text(text("displayAsset")?, 20),
            block_number: t.get("blockNumber").and_then(number).ok_or_else(bad)?,
            block_hash: parse_hex::<32>(text("blockHash")?).ok_or_else(bad)?,
        },
        followed,
    ))
}

/// The single notification for one incoming payment.
pub fn incoming_event(chain_id: &str, t: &IncomingTransfer, now: i64) -> NotificationEvent {
    let id = format!(
        "receive:{chain_id}:{}:{}:{}",
        hex0x(&t.tx_hash),
        t.log_index,
        hex0x(&t.recipient)
    );
    let mut e = NotificationEvent::new("transaction.received", id, now)
        .param("amount", t.display_amount.clone())
        .param("asset", t.display_asset.clone())
        .network(chain_id)
        .wallet(t.recipient)
        .tx(t.tx_hash)
        .resource(
            "incoming_transfer",
            format!("{}:{}", hex0x(&t.tx_hash), t.log_index),
        )
        .meta("from", hex0x(&t.sender))
        .meta("to", hex0x(&t.recipient))
        .meta("blockNumber", t.block_number.to_string())
        .meta("logIndex", t.log_index);
    if t.asset != "ETH" {
        e = e
            .meta("tokenAddress", t.asset.clone())
            .meta("unknownToken", t.display_asset.contains('…'));
    }
    e
}

impl Monitor {
    pub fn status(&self) -> Vec<MonitorStatus> {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    fn set_status(&self, chain: &str, f: impl FnOnce(&mut MonitorStatus)) {
        let mut all = self.status.lock().unwrap_or_else(|e| e.into_inner());
        let s = all
            .entry(chain.to_owned())
            .or_insert_with(|| MonitorStatus {
                chain_id: chain.to_owned(),
                accounts: 0,
                head_block: None,
                behind_blocks: None,
                last_scan_at: None,
                last_error: None,
            });
        f(s);
    }

    /// Whether a pass is due (throttled; the scheduler may tick more often, and catch-up runs immediately).
    pub fn due(&self, now: i64) -> bool {
        if self.running.load(Ordering::SeqCst) {
            return false;
        }
        if self.catching_up.load(Ordering::SeqCst) {
            return true;
        }
        now - *self.last_pass.lock().unwrap_or_else(|e| e.into_inner()) >= MIN_PASS_INTERVAL_MS
    }

    /// Whether the last pass left unscanned blocks behind `head` (catch-up in progress).
    pub fn has_backlog(&self) -> bool {
        self.catching_up.load(Ordering::SeqCst)
    }

    /// Earliest instant (Unix ms) the scheduler should wake to drive the next monitor pass.
    pub fn next_due_at(&self, now: i64) -> Option<i64> {
        let last = *self.last_pass.lock().unwrap_or_else(|e| e.into_inner());
        if last != 0 && !self.has_accounts.load(Ordering::SeqCst) {
            return None;
        }
        if self.running.load(Ordering::SeqCst) {
            return Some(now + MIN_PASS_INTERVAL_MS);
        }
        if self.catching_up.load(Ordering::SeqCst) {
            return Some(now);
        }
        Some(last + MIN_PASS_INTERVAL_MS)
    }

    /// Marks that at least one monitored account exists so the next scheduler tick wakes on monitor cadence.
    pub fn note_account_added(&self) {
        self.has_accounts.store(true, Ordering::SeqCst);
    }

    /// One monitoring pass over every network. Never runs twice at once. Returns whether new
    /// notifications may exist.
    pub fn pass(&self, storage: &Storage, bridge: &dyn Bridge, now: i64) -> Result<bool, AppError> {
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(false);
        }
        *self.last_pass.lock().unwrap_or_else(|e| e.into_inner()) = now;
        let mut more_waiting = false;
        let mut had_error = false;
        let result = (|| {
            let accounts = run(storage.monitored_accounts())?;
            self.has_accounts
                .store(!accounts.is_empty(), Ordering::SeqCst);
            let mut by_chain: BTreeMap<String, Vec<MonitoredAccount>> = BTreeMap::new();
            for a in accounts {
                by_chain.entry(a.chain_id.clone()).or_default().push(a);
            }
            let mut changed = false;
            for (chain, accounts) in by_chain {
                self.set_status(&chain, |s| s.accounts = accounts.len() as u32);
                let mut chain_more = false;
                for _ in 0..MAX_BATCHES_PER_PASS {
                    match self.batch(storage, bridge, &chain, now) {
                        Ok((c, more)) => {
                            changed |= c;
                            chain_more = more;
                            self.set_status(&chain, |s| {
                                s.last_scan_at = Some(now as f64);
                                s.last_error = None;
                            });
                            if !more {
                                break;
                            }
                        }
                        Err(e) => {
                            // Not a payment failure: nothing was saved; the batch is retried.
                            chain_more = false;
                            had_error = true;
                            let text: String = e.to_string().chars().take(200).collect();
                            self.set_status(&chain, |s| s.last_error = Some(text));
                            break;
                        }
                    }
                }
                more_waiting |= chain_more;
            }
            Ok(changed)
        })();
        self.catching_up.store(
            more_waiting && !had_error && result.is_ok(),
            Ordering::SeqCst,
        );
        self.running.store(false, Ordering::SeqCst);
        result
    }

    /// One scan request for one network. Returns (new notifications possible, more blocks waiting).
    fn batch(
        &self,
        storage: &Storage,
        bridge: &dyn Bridge,
        chain: &str,
        now: i64,
    ) -> Result<(bool, bool), AppError> {
        let accounts: Vec<MonitoredAccount> = run(storage.monitored_accounts())?
            .into_iter()
            .filter(|a| a.chain_id == chain)
            .collect();
        if accounts.is_empty() {
            return Ok((false, false));
        }
        let verify = run(storage.unconfirmed_incoming_blocks(chain, MAX_VERIFY))?;
        let followed_cfg = run(storage.followed_tokens())?;
        let added_tokens: Vec<_> = followed_cfg
            .added
            .into_iter()
            .filter(|t| t.chain_id == chain)
            .map(|t| {
                json!({
                    "address": t.address,
                    "symbol": t.symbol,
                    "decimals": t.decimals,
                })
            })
            .collect();
        let removed_tokens: Vec<_> = followed_cfg
            .removed
            .into_iter()
            .filter(|t| t.chain_id == chain)
            .map(|t| t.address)
            .collect();
        let contacts: Vec<_> = run(storage.list_contacts())?
            .into_iter()
            .filter(|c| c.chain_id == chain)
            .map(|c| c.address)
            .collect();
        let reply = bridge.call(
            "internal.chain.scan",
            json!({
                "chainId": chain,
                "accounts": accounts.iter().map(|a| json!({
                    "address": hex0x(&a.address),
                    "cursor": a.cursor.map(|(n, h)| json!({ "number": n.to_string(), "hash": hex0x(&h) })),
                })).collect::<Vec<_>>(),
                "maxBlocks": MAX_BLOCKS_PER_BATCH,
                "quietMaxBlocks": QUIET_BLOCKS_PER_BATCH,
                "reorgDepth": REORG_DEPTH,
                "verify": verify.iter().map(|(n, h)| json!({ "number": n.to_string(), "hash": hex0x(h) })).collect::<Vec<_>>(),
                "addedTokens": added_tokens,
                "removedTokens": removed_tokens,
                "contacts": contacts,
            }),
        )?;
        let head = reply.get("head").and_then(number).ok_or_else(bad)?;

        // Confirmations and reorganizations of transfers already recorded.
        for v in reply
            .get("verified")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let n = v.get("number").and_then(number).ok_or_else(bad)?;
            let h = v
                .get("hash")
                .and_then(Value::as_str)
                .and_then(parse_hex::<32>)
                .ok_or_else(bad)?;
            match (
                v.get("canonical").and_then(Value::as_bool),
                v.get("confirmed").and_then(Value::as_bool),
            ) {
                (Some(false), _) => run(storage.settle_incoming_block(chain, n, h, false, now))?,
                (Some(true), Some(true)) => {
                    run(storage.settle_incoming_block(chain, n, h, true, now))?
                }
                _ => {}
            }
        }

        let known = |a: &[u8; 20]| accounts.iter().any(|x| &x.address == a);
        let initialized = checkpoints(&reply, "initialized")?;
        if initialized.iter().any(|(a, ..)| !known(a)) {
            return Err(bad());
        }
        for (address, n, h) in &initialized {
            let expected = accounts
                .iter()
                .find(|x| &x.address == address)
                .map(|x| x.cursor)
                .unwrap_or(None);
            if expected.is_none() {
                run(storage.apply_incoming_batch(
                    chain,
                    &[(*address, None)],
                    &[(*address, *n, *h)],
                    &[],
                    &[],
                    now,
                ))?;
            }
        }

        let rewinds = checkpoints(&reply, "rewinds")?;
        if !rewinds.is_empty() {
            if rewinds.iter().any(|(a, ..)| !known(a)) {
                return Err(bad());
            }
            run(storage.rewind_incoming(chain, &rewinds, now))?;
            return Ok((false, true)); // scan again from the rewound cursors
        }

        let mut changed = false;
        let cursors = checkpoints(&reply, "cursors")?;
        let mut more = false;
        if !cursors.is_empty() {
            if cursors.iter().any(|(a, ..)| !known(a)) {
                return Err(bad());
            }
            let parsed = reply
                .get("transfers")
                .and_then(Value::as_array)
                .ok_or_else(bad)?
                .iter()
                .map(transfer)
                .collect::<Result<Vec<_>, _>>()?;
            if parsed.iter().any(|(t, _)| !known(&t.recipient)) {
                return Err(bad());
            }
            let mut transfers = Vec::new();
            let mut unlisted = Vec::new();
            for (t, is_followed) in parsed {
                if is_followed {
                    transfers.push(t);
                } else if t.asset != "ETH" {
                    unlisted.push(UnlistedTokenEntry {
                        chain_id: chain.to_owned(),
                        address: t.asset,
                        display_asset: t.display_asset,
                        last_amount: t.display_amount,
                        sender: hex0x(&t.sender),
                        tx_hash: hex0x(&t.tx_hash),
                        seen_at: now as f64,
                    });
                }
            }
            let notifications = transfers
                .iter()
                .map(|t| {
                    normalize(&incoming_event(chain, t, now), Producer::Rust)
                        .map_err(|e| AppError::Internal(e.to_string()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let expected: Vec<_> = accounts
                .iter()
                .filter(|a| cursors.iter().any(|(c, ..)| c == &a.address))
                .map(|a| (a.address, a.cursor))
                .collect();
            if !run(storage.apply_incoming_batch(
                chain,
                &expected,
                &cursors,
                &transfers,
                &notifications,
                now,
            ))? {
                return Ok((false, false)); // cursors moved meanwhile: next pass scans again
            }
            let _ = run(storage.record_unlisted_tokens(&unlisted));
            changed = !notifications.is_empty();
            let lowest = cursors.iter().map(|(_, n, _)| *n).min().unwrap_or(head);
            more = lowest < head;
        }
        let lowest_cursor = run(storage.monitored_accounts())?
            .into_iter()
            .filter(|a| a.chain_id == chain)
            .filter_map(|a| a.cursor.map(|(n, _)| n))
            .min();
        self.set_status(chain, |s| {
            s.head_block = Some(head as f64);
            s.behind_blocks = lowest_cursor.map(|c| (head - c).max(0) as f64);
        });
        Ok((changed, more))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use zeroize::Zeroizing;

    const SEPOLIA: &str = "eip155:11155111";
    const T0: i64 = 1_800_000_000_000;
    const A: [u8; 20] = [0xaa; 20];
    const B: [u8; 20] = [0xbb; 20];

    fn h(n: u8) -> String {
        hex0x(&[n; 32])
    }

    /// Replays scripted scan replies and records each request.
    #[derive(Default)]
    struct FakeScan {
        replies: Mutex<VecDeque<Result<Value, AppError>>>,
        requests: Mutex<Vec<Value>>,
    }

    impl Bridge for FakeScan {
        fn call(&self, method: &str, params: Value) -> Result<Value, AppError> {
            assert_eq!(method, "internal.chain.scan");
            self.requests.lock().unwrap().push(params);
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(AppError::Backend("no scripted reply".into())))
        }
    }

    impl FakeScan {
        fn push(&self, r: Result<Value, AppError>) {
            self.replies.lock().unwrap().push_back(r);
        }
        fn last(&self) -> Value {
            self.requests.lock().unwrap().last().cloned().unwrap()
        }
    }

    fn reply(head: u64, cursors: &[([u8; 20], u64, u8)], transfers: Vec<Value>) -> Value {
        json!({
            "head": head.to_string(), "confirmations": 3, "verified": [], "initialized": [], "rewinds": [],
            "range": { "from": "0", "to": head.to_string() },
            "cursors": cursors.iter().map(|(a, n, hh)| json!({ "address": hex0x(a), "number": n.to_string(), "hash": h(*hh) })).collect::<Vec<_>>(),
            "transfers": transfers,
        })
    }

    fn eth(to: [u8; 20], tx: u8, block: u64, amount: &str, display: &str) -> Value {
        json!({ "txHash": h(tx), "logIndex": -1, "recipient": hex0x(&to), "sender": hex0x(&[0xcc; 20]), "asset": "ETH",
                "rawAmount": amount, "displayAmount": display, "displayAsset": "ETH", "blockNumber": block.to_string(), "blockHash": h(block as u8) })
    }

    async fn storage_with(accounts: &[[u8; 20]]) -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        storage
            .create_profile("m".into(), Zeroizing::new("test-only long password".into()))
            .await
            .unwrap();
        for a in accounts {
            storage
                .add_monitored_account(SEPOLIA, *a, "wallet", None, T0)
                .await
                .unwrap();
        }
        (dir, storage)
    }

    #[test]
    fn starts_at_the_head_records_each_payment_once_and_resumes_after_restart() {
        let (_dir, storage) = run(storage_with(&[A, B]));
        let bridge = FakeScan::default();
        let monitor = Monitor::default();
        // First run: cursors start at the current block, nothing historical is scanned.
        bridge.push(Ok(json!({ "head": "100", "confirmations": 3, "verified": [], "rewinds": [], "range": null, "cursors": [], "transfers": [],
            "initialized": [{ "address": hex0x(&A), "number": "100", "hash": h(100) }, { "address": hex0x(&B), "number": "100", "hash": h(100) }] })));
        bridge.push(Ok(reply(105, &[(A, 105, 105), (B, 105, 105)], vec![
            eth(A, 1, 103, "50000000000000000", "0.05"),
            // Two payments in one transaction (an ERC-20 transfer to each account).
            json!({ "txHash": h(2), "logIndex": 4, "recipient": hex0x(&A), "sender": hex0x(&[0xcc; 20]), "asset": "0x00000000000000000000000000000000000000dd",
                    "rawAmount": "10000000", "displayAmount": "10", "displayAsset": "USDC", "blockNumber": "104", "blockHash": h(104) }),
            json!({ "txHash": h(2), "logIndex": 5, "recipient": hex0x(&B), "sender": hex0x(&[0xcc; 20]), "asset": "0x00000000000000000000000000000000000000ee",
                    "rawAmount": "7", "displayAmount": "7", "displayAsset": "0x0000…00ee", "blockNumber": "104", "blockHash": h(104) }),
        ])));
        assert!(!monitor.pass(&storage, &bridge, T0).unwrap());
        assert_eq!(bridge.last()["accounts"][0]["cursor"], Value::Null);
        assert!(monitor.pass(&storage, &bridge, T0 + 20_000).unwrap());
        assert_eq!(bridge.last()["accounts"][0]["cursor"]["number"], "100");
        let notes = run(storage.list_notifications(&Default::default())).unwrap();
        let mut messages: Vec<_> = notes.iter().map(|n| n.message.clone()).collect();
        messages.sort();
        assert_eq!(
            messages,
            [
                "You received 0.05 ETH.",
                "You received 10 USDC.",
                "You received 7 0x0000…00ee."
            ]
        );
        assert!(
            notes
                .iter()
                .all(|n| n.category == "receive" && n.network_id.as_deref() == Some(SEPOLIA))
        );

        // Restart: a new monitor resumes from the saved cursors; a re-reported payment is not repeated.
        let monitor = Monitor::default();
        bridge.push(Ok(reply(
            110,
            &[(A, 110, 110), (B, 110, 110)],
            vec![eth(A, 1, 103, "50000000000000000", "0.05")],
        )));
        monitor.pass(&storage, &bridge, T0 + 40_000).unwrap();
        assert_eq!(bridge.last()["accounts"][0]["cursor"]["number"], "105");
        assert_eq!(
            run(storage.list_notifications(&Default::default()))
                .unwrap()
                .len(),
            3
        );
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(110)
        );

        // Deep enough and still canonical: confirmed, without another notification.
        assert_eq!(
            run(storage.unconfirmed_incoming_blocks(SEPOLIA, 10))
                .unwrap()
                .len(),
            2
        );
        let mut confirm = reply(112, &[], vec![]);
        confirm["range"] = Value::Null;
        confirm["verified"] = json!([{ "number": "103", "hash": h(103), "canonical": true, "confirmed": true },
                                     { "number": "104", "hash": h(104), "canonical": true, "confirmed": true }]);
        bridge.push(Ok(confirm));
        monitor.pass(&storage, &bridge, T0 + 60_000).unwrap();
        assert_eq!(bridge.last()["verify"].as_array().unwrap().len(), 2);
        assert_eq!(
            run(storage.incoming_status_counts(SEPOLIA)).unwrap(),
            [("confirmed".to_string(), 3)]
        );
        assert_eq!(
            run(storage.list_notifications(&Default::default()))
                .unwrap()
                .len(),
            3
        );
        assert_eq!(monitor.status()[0].behind_blocks, Some(2.0));
        run(storage.lock()).unwrap();
    }

    #[test]
    fn reorgs_rewind_and_rpc_errors_or_bad_replies_change_nothing() {
        let (_dir, storage) = run(storage_with(&[A]));
        run(storage.apply_incoming_batch(
            SEPOLIA,
            &[(A, None)],
            &[(A, 100, [100; 32])],
            &[],
            &[],
            T0,
        ))
        .unwrap();
        let bridge = FakeScan::default();
        let monitor = Monitor::default();
        bridge.push(Ok(reply(
            105,
            &[(A, 105, 105)],
            vec![eth(A, 1, 103, "1", "0.000000000000000001")],
        )));
        monitor.pass(&storage, &bridge, T0).unwrap();

        // RPC down: no cursor change, no "failed payment".
        bridge.push(Err(AppError::Backend(
            "RPC request eth_blockNumber failed: timed out".into(),
        )));
        assert!(!monitor.pass(&storage, &bridge, T0 + 20_000).unwrap());
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(105)
        );
        assert!(
            monitor.status()[0]
                .last_error
                .as_deref()
                .unwrap()
                .contains("timed out")
        );
        assert!(
            run(storage.list_notifications(&Default::default()))
                .unwrap()
                .iter()
                .all(|n| n.event_type == "transaction.received")
        );

        // A payment to an address we don't monitor = malformed reply: nothing saved.
        bridge.push(Ok(reply(
            110,
            &[(A, 110, 110)],
            vec![eth(B, 9, 108, "5", "5")],
        )));
        monitor.pass(&storage, &bridge, T0 + 40_000).unwrap();
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(105)
        );

        // The cursor's block was replaced: rewind 12 blocks, unconfirmed transfers above it reorged.
        bridge.push(Ok(json!({ "head": "110", "confirmations": 3, "verified": [], "initialized": [], "range": null, "cursors": [], "transfers": [],
            "rewinds": [{ "address": hex0x(&A), "number": "93", "hash": h(93) }] })));
        bridge.push(Ok(reply(110, &[(A, 110, 110)], vec![])));
        monitor.pass(&storage, &bridge, T0 + 60_000).unwrap();
        assert_eq!(
            run(storage.incoming_status_counts(SEPOLIA)).unwrap(),
            [("reorged".to_string(), 1)]
        );
        assert_eq!(
            bridge.last()["accounts"][0]["cursor"]["number"],
            "93",
            "re-scans from the safe block"
        );
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(110)
        );
        assert_eq!(
            run(storage.list_notifications(&Default::default()))
                .unwrap()
                .len(),
            1,
            "never a second notification"
        );
        run(storage.lock()).unwrap();
    }

    #[test]
    fn a_backlog_is_caught_up_in_bounded_batches_without_skipping() {
        let (_dir, storage) = run(storage_with(&[A]));
        run(storage.apply_incoming_batch(
            SEPOLIA,
            &[(A, None)],
            &[(A, 1_000, [1; 32])],
            &[],
            &[],
            T0,
        ))
        .unwrap();
        let bridge = FakeScan::default();
        let monitor = Monitor::default();
        for i in 1..=7u64 {
            bridge.push(Ok(reply(1_200, &[(A, 1_000 + i * 20, i as u8)], vec![])));
        }
        monitor.pass(&storage, &bridge, T0).unwrap();
        assert_eq!(
            bridge.requests.lock().unwrap().len(),
            MAX_BATCHES_PER_PASS,
            "bounded per pass"
        );
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(1_100)
        );
        assert_eq!(
            monitor.status()[0].behind_blocks,
            Some(100.0),
            "the backlog is visible"
        );
        // While behind head, monitor stays immediately due without waiting MIN_PASS_INTERVAL_MS.
        assert!(monitor.has_backlog());
        assert!(monitor.due(T0 + 1));
        assert_eq!(monitor.next_due_at(T0 + 1), Some(T0 + 1));

        monitor.pass(&storage, &bridge, T0 + 20_000).unwrap();
        assert_eq!(
            run(storage.monitored_accounts()).unwrap()[0]
                .cursor
                .map(|c| c.0),
            Some(1_140),
            "continues where it stopped"
        );
        assert_eq!(
            bridge.requests.lock().unwrap()[5]["accounts"][0]["cursor"]["number"],
            "1100"
        );
        assert_eq!(
            bridge.requests.lock().unwrap()[0]["quietMaxBlocks"],
            QUIET_BLOCKS_PER_BATCH
        );
        // After an RPC error (batch 8 had no scripted reply), backlog backoff restores the 12 s wait.
        assert!(!monitor.has_backlog());

        // Catching up cleanly clears backlog and restores the 12 s polling cadence.
        bridge.push(Ok(reply(1_200, &[(A, 1_200, 12)], vec![])));
        monitor.pass(&storage, &bridge, T0 + 40_000).unwrap();
        assert!(!monitor.has_backlog());
        assert!(!monitor.due(T0 + 41_000));
        assert!(monitor.due(T0 + 40_000 + MIN_PASS_INTERVAL_MS));
        assert_eq!(
            monitor.next_due_at(T0 + 41_000),
            Some(T0 + 40_000 + MIN_PASS_INTERVAL_MS)
        );
        run(storage.lock()).unwrap();
    }

    #[test]
    fn unlisted_tokens_are_muted_silently_and_followed_tokens_and_contacts_are_passed_to_scan() {
        let (_dir, storage) = run(storage_with(&[A]));
        run(storage.add_contact("Alice", [0x55; 20], SEPOLIA)).unwrap();
        let spam_token = "0x00000000000000000000000000000000000000fe";
        let custom_token = "0x00000000000000000000000000000000000000fd";
        run(storage.follow_token(SEPOLIA, custom_token, Some("MYTK"), Some(6))).unwrap();

        let bridge = FakeScan::default();
        let monitor = Monitor::default();
        bridge.push(Ok(json!({ "head": "100", "confirmations": 3, "verified": [], "rewinds": [], "range": null, "cursors": [], "transfers": [],
            "initialized": [{ "address": hex0x(&A), "number": "100", "hash": h(100) }] })));
        bridge.push(Ok(reply(
            105,
            &[(A, 105, 105)],
            vec![
                json!({ "txHash": h(10), "logIndex": 0, "recipient": hex0x(&A), "sender": hex0x(&[0xcc; 20]), "asset": custom_token,
                        "rawAmount": "5000000", "displayAmount": "5", "displayAsset": "MYTK", "blockNumber": "104", "blockHash": h(104), "followed": true }),
                json!({ "txHash": h(10), "logIndex": 1, "recipient": hex0x(&A), "sender": hex0x(&[0xcc; 20]), "asset": spam_token,
                        "rawAmount": "999", "displayAmount": "999", "displayAsset": "0x0000…00fe", "blockNumber": "104", "blockHash": h(104), "followed": false }),
            ],
        )));

        monitor.pass(&storage, &bridge, T0).unwrap();
        monitor.pass(&storage, &bridge, T0 + 20_000).unwrap();

        let scan_req = bridge.last();
        assert_eq!(scan_req["addedTokens"][0]["address"], custom_token);
        assert_eq!(scan_req["contacts"][0], hex0x(&[0x55; 20]));

        // Only the followed token creates a notification and incoming_transfers row.
        let notes = run(storage.list_notifications(&Default::default())).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].message, "You received 5 MYTK.");
        let transfers = run(storage.list_incoming_transfers(SEPOLIA, A)).unwrap();
        assert_eq!(transfers.len(), 1);
        assert_eq!(transfers[0].display_asset, "MYTK");

        // The unlisted token was recorded silently for opt-in review.
        let unlisted = run(storage.unlisted_tokens()).unwrap();
        assert_eq!(unlisted.len(), 1);
        assert_eq!(unlisted[0].address, spam_token);
        run(storage.lock()).unwrap();
    }
}
