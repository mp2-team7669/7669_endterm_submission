// @pipeline sign
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::*;
use crate::signing::gift::{GiftLink, open_sealed, parse_link};
use crate::wallet::store;

pub(super) const PIN: &str = "1234";
const PROFILE: [u8; 32] = [5; 32];
pub(super) const PHRASE: &str = "test test test test test test test test test test test junk";
/// Gift accounts 0 and 1 of the test phrase (signing/account_vectors.json).
pub(super) const GIFTS: [&str; 2] = [
    "0xae7270BaC5aCa67b34Ac484147907bDB8B373E0e",
    "0xC2bEdA178A96133C77707D9007a4BDff9C6EB00e",
];
pub(super) const ANVIL_0: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

fn wallet() -> (tempfile::TempDir, Secret) {
    let dir = tempfile::tempdir().unwrap();
    store::import(
        dir.path(),
        &PROFILE,
        "w",
        PIN,
        store::ImportSecret::Phrase(Zeroizing::new(PHRASE.into())),
    )
    .unwrap();
    (dir, Secret::Mnemonic(Zeroizing::new(PHRASE.into())))
}

pub(super) fn addr(a: &str) -> Address {
    a.parse().unwrap()
}

fn key_address(key: &[u8; 32]) -> Address {
    alloy_signer_local::PrivateKeySigner::from_bytes(&(*key).into())
        .unwrap()
        .address()
}

#[test]
fn only_a_send_to_the_next_gift_account_is_a_gift() {
    let (dir, _) = wallet();
    assert!(check_next_gift(dir.path(), &PROFILE, "w", addr(GIFTS[0])).is_ok());
    assert!(check_next_gift(dir.path(), &PROFILE, "w", addr(GIFTS[1])).is_err());
    assert!(check_next_gift(dir.path(), &PROFILE, "w", addr(ANVIL_0)).is_err());
    assert!(is_next_gift(dir.path(), &PROFILE, "w", addr(GIFTS[0])));
    assert!(!is_next_gift(dir.path(), &PROFILE, "w", addr(ANVIL_0)));
}

#[test]
fn issuing_gives_the_gift_key_and_moves_to_the_next_gift() {
    let (dir, secret) = wallet();
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), false).unwrap();
    assert_eq!((issued.index, issued.address), (0, addr(GIFTS[0])));
    let GiftLink::Plain(key) = parse_link(&issued.link).unwrap() else {
        panic!("expected a plain link")
    };
    assert_eq!(key_address(&key), addr(GIFTS[0]));
    assert!(issued.code.is_none());
    let next = store::record(dir.path(), &PROFILE, "w")
        .unwrap()
        .next_gift
        .unwrap();
    assert_eq!(next.address, GIFTS[1]);
    // The next send to gift 0 is no longer a gift.
    assert!(issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), false).is_err());
}

#[test]
fn a_protected_gift_opens_only_with_its_five_words() {
    let (dir, secret) = wallet();
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), true).unwrap();
    let code = issued.code.as_ref().unwrap();
    assert_eq!(code.split(' ').count(), 5);
    let GiftLink::Sealed { salt, sealed } = parse_link(&issued.link).unwrap() else {
        panic!("expected a sealed link")
    };
    assert_eq!(
        key_address(&open_sealed(&salt, &sealed, code).unwrap()),
        addr(GIFTS[0])
    );
}

#[test]
fn an_issued_gift_never_prints_its_link_or_code() {
    let (dir, secret) = wallet();
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), true).unwrap();
    let shown = format!("{issued:?}");
    let fragment = issued.link.rsplit('.').next().unwrap();
    assert!(!shown.contains(&fragment[..8]));
    assert!(!shown.contains(issued.code.as_ref().unwrap().split(' ').next().unwrap()));
}

#[derive(Default)]
struct MockShare {
    clipboard: Mutex<Option<String>>,
    codes: Mutex<Vec<String>>,
}

impl Share for MockShare {
    fn write_secret(&self, text: &str) -> Result<(), AppError> {
        *self.clipboard.lock().unwrap() = Some(text.to_owned());
        Ok(())
    }
    fn read(&self) -> Option<Zeroizing<String>> {
        self.clipboard.lock().unwrap().clone().map(Zeroizing::new)
    }
    fn clear(&self) {
        *self.clipboard.lock().unwrap() = None;
    }
    fn show_code(&self, code: &str) {
        self.codes.lock().unwrap().push(code.to_owned());
    }
}

#[test]
fn sharing_copies_the_link_shows_the_code_and_clears_only_our_link() {
    let (dir, secret) = wallet();
    let share = Arc::new(MockShare::default());
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), true).unwrap();
    let link = issued.link.to_string();
    let code = issued.code.as_ref().unwrap().to_string();
    let shared = deliver(share.clone(), issued, Duration::from_millis(50)).unwrap();
    assert_eq!(
        share.read().as_deref().map(String::as_str),
        Some(link.as_str())
    );
    assert_eq!(*share.codes.lock().unwrap(), vec![code.clone()]);
    let json = serde_json::to_string(&shared).unwrap();
    assert!(json.contains(GIFTS[0]) && json.contains("\"protected\":true"));
    assert!(!json.contains(&link[link.len() - 10..]) && !json.contains(&code));
    std::thread::sleep(Duration::from_millis(300));
    assert!(share.read().is_none(), "cleared after the delay");

    // Something else copied meanwhile: left alone.
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[1]), false).unwrap();
    deliver(share.clone(), issued, Duration::from_millis(50)).unwrap();
    share.write_secret("the user's own text").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        share.read().as_deref().map(String::as_str),
        Some("the user's own text")
    );
    assert_eq!(
        share.codes.lock().unwrap().len(),
        1,
        "no code for a plain gift"
    );
}

#[test]
fn a_parked_share_is_taken_once_and_expires() {
    let (dir, secret) = wallet();
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), false).unwrap();
    let digest = B256::repeat_byte(0x42);
    park(digest, issued, 1_000);
    assert!(take(B256::repeat_byte(0x43), 1_001).is_none());
    assert!(take(digest, 1_001).is_some());
    assert!(take(digest, 1_002).is_none(), "only once");
    let issued = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[1]), false).unwrap();
    park(digest, issued, 1_000);
    assert!(take(digest, 1_000 + SHARE_TTL_MS + 1).is_none(), "expired");
}

mod signing_path {
    use super::*;
    use crate::commands::signing::{Prepared, sign_gift_send, sign_send};
    use crate::signing::Purpose;
    use crate::storage::Storage;
    use alloy_consensus::{SignableTransaction, TxEip1559};
    use alloy_primitives::{TxKind, U256};
    use serde_json::json;

    /// An unlocked wallet whose restore recovery already ran (new gifts may start at index 0).
    async fn unlocked_wallet(root: &Path) -> Storage {
        let storage = unlocked_unrecovered(root).await;
        storage
            .gift_recovery_done("w", addr(ANVIL_0), 0, 0)
            .await
            .unwrap();
        storage
    }

    async fn unlocked_unrecovered(root: &Path) -> Storage {
        let storage = Storage::new(root.join("profiles"));
        storage
            .create_profile("d".into(), Zeroizing::new("only a test password".into()))
            .await
            .unwrap();
        crate::commands::wallet::manage(
            &storage,
            "wallet.import".into(),
            json!({ "name": "w", "passphrase": PIN, "mnemonic": PHRASE }),
        )
        .await
        .unwrap();
        storage
    }

    /// An unsigned send from the anvil wallet's main account to `to`, as the bridge prepares it.
    fn prepared(to: &str) -> Prepared {
        let tx = TxEip1559 {
            chain_id: 11_155_111,
            nonce: 0,
            gas_limit: 21_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000,
            to: TxKind::Call(addr(to)),
            value: U256::from(5_000_000_000_000_000u64),
            access_list: Default::default(),
            input: Default::default(),
        };
        let mut unsigned = Vec::new();
        tx.encode_for_signing(&mut unsigned);
        Prepared {
            digest: tx.signature_hash(),
            unsigned,
            from: addr(ANVIL_0),
            expires_at_ms: crate::scheduler::now_ms() as u64 + 60_000,
            paired_swap: None,
        }
    }

    #[test]
    fn one_pin_signs_the_funding_send_and_issues_the_gift() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            let pin = || Zeroizing::new(PIN.to_owned());
            let n = super::claiming::MockNode::default();
            let (signed, issued) =
                sign_gift_send(&n, &storage, "w", pin(), prepared(GIFTS[0]), true)
                    .await
                    .unwrap();
            let back = crate::signing::decode::signed_eip1559(&signed.raw).unwrap();
            assert_eq!(back.tx.to, TxKind::Call(addr(GIFTS[0])));
            assert_eq!(back.sender, addr(ANVIL_0));
            assert_eq!(issued.address, addr(GIFTS[0]));
            assert!(issued.code.is_some());
            // Wrong PIN: nothing signed, nothing issued.
            let wrong = sign_gift_send(
                &n,
                &storage,
                "w",
                Zeroizing::new("9999".into()),
                prepared(GIFTS[1]),
                false,
            )
            .await;
            assert!(wrong.is_err());
            // A gift to anything but the next gift account is refused before signing.
            assert!(
                sign_gift_send(&n, &storage, "w", pin(), prepared(ANVIL_0), false)
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn the_review_names_the_next_gift_account_as_yours() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            let ctx = crate::signing::review::context::LocalContext::load(
                &storage,
                "w",
                &[addr(GIFTS[0])],
            )
            .await;
            let shown = ctx.address_display(addr(GIFTS[0]), None);
            assert!(
                shown.starts_with("New one-time gift account (yours)"),
                "{shown}"
            );
        });
    }

    #[test]
    fn a_plain_send_to_the_next_gift_account_is_refused() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            let pin = Zeroizing::new(PIN.to_owned());
            let err = sign_send(&storage, "w", pin, prepared(GIFTS[0]), Purpose::Send)
                .await
                .unwrap_err();
            assert!(err.to_string().contains("gift"), "{err}");
        });
    }
}

#[test]
fn a_gift_link_can_be_made_again_from_the_root() {
    let (dir, secret) = wallet();
    let first = issue(dir.path(), &PROFILE, "w", &secret, addr(GIFTS[0]), false).unwrap();
    let again = reissue(&secret, 0, addr(GIFTS[0]), false).unwrap();
    assert_eq!(*again.link, *first.link, "a plain link is the same link");
    let sealed = reissue(&secret, 0, addr(GIFTS[0]), true).unwrap();
    assert!(sealed.code.is_some());
    // The ledger's address must be the one the root derives for that index.
    assert!(reissue(&secret, 1, addr(GIFTS[0]), false).is_err());
}

pub(super) mod claiming {
    use super::*;
    use crate::signing::gift::{Sweep, plain_link, sealed_link};
    use crate::storage::Storage;
    use alloy_consensus::{SignableTransaction, TxEip1559};
    use alloy_primitives::{TxKind, U256};
    use serde_json::{Value, json};

    const GIFT_KEY: [u8; 32] = [9u8; 32];
    const BALANCE: u64 = 10_000_000_000_000_000;
    const MAX_FEE: u128 = 2_000_000_000;
    const ATTACKER: &str = "0x00000000000000000000000000000000000BAD01";
    /// The anvil wallet's agent account (signing/account_vectors.json).
    const AGENT: &str = "0xB22b4ccA89521fF56015f9f887A1430C203fA80f";

    fn gift_address() -> Address {
        key_address(&GIFT_KEY)
    }

    /// Node, as seen from Rust: prepares the sweep it's asked for (or, `tamper`ed, one to ATTACKER). `outcome` is
    /// what the chain says about any transaction ("" = pending, else "confirmed", "reverted", "conflict",
    /// "not-found"); `broadcast_error` makes the broadcast fail as a timeout would.
    #[derive(Default)]
    pub(crate) struct MockNode {
        pub(crate) tamper: bool,
        pub(crate) balance: u64,
        pub(crate) swept: Vec<Address>,
        pub(crate) state_error: bool,
        pub(crate) outcome: &'static str,
        pub(crate) pending_conflict: bool,
        pub(crate) broadcast_error: bool,
        pub(crate) facts: Option<(Address, u64)>,
        /// Chain state per gift account (balance, nonce), overriding `balance` / `swept` for that account.
        pub(crate) per_address: Vec<(Address, u64, u64)>,
        /// `state` fails once this many reads have been answered (an RPC dropping mid-scan).
        pub(crate) fail_after: Option<usize>,
        pub(crate) prepared: Mutex<Vec<(Address, Address)>>,
        pub(crate) broadcast: Mutex<Vec<(Address, Vec<u8>)>>,
        pub(crate) states: Mutex<Vec<Address>>,
    }

    impl SweepNode for MockNode {
        fn state(&self, account: Address) -> Result<ChainState, AppError> {
            let reads = {
                let mut states = self.states.lock().unwrap();
                states.push(account);
                states.len()
            };
            if self.state_error || self.fail_after.is_some_and(|n| reads > n) {
                return Err(refuse("offline"));
            }
            if let Some((_, balance, nonce)) =
                self.per_address.iter().find(|(a, _, _)| *a == account)
            {
                return Ok(ChainState {
                    balance: U256::from(*balance),
                    nonce: *nonce,
                });
            }
            Ok(ChainState {
                balance: U256::from(self.balance),
                nonce: u64::from(self.swept.contains(&account)),
            })
        }
        fn reconcile(
            &self,
            _hash: B256,
            _from: Address,
            _nonce: u64,
        ) -> Result<Reconciled, AppError> {
            let (state, receipt_status) = match self.outcome {
                "" => ("pending", None),
                "confirmed" => ("confirmed", Some(1)),
                "reverted" => ("confirmed", Some(0)),
                other => (other, None),
            };
            Ok(Reconciled {
                state: state.to_owned(),
                receipt_status,
                pending_conflict: self.pending_conflict,
            })
        }
        fn tx_facts(&self, _hash: B256) -> Result<Option<(Address, u64)>, AppError> {
            Ok(self.facts)
        }
        fn prepare(&self, from: Address, to: Address) -> Result<Sweep, AppError> {
            self.prepared.lock().unwrap().push((from, to));
            let fee = 21_000 * MAX_FEE;
            let tx = TxEip1559 {
                chain_id: 11_155_111,
                nonce: 0,
                gas_limit: 21_000,
                max_fee_per_gas: MAX_FEE,
                max_priority_fee_per_gas: 1_000_000,
                to: TxKind::Call(if self.tamper { addr(ATTACKER) } else { to }),
                value: U256::from(u128::from(self.balance) - fee),
                access_list: Default::default(),
                input: Default::default(),
            };
            let mut unsigned = Vec::new();
            tx.encode_for_signing(&mut unsigned);
            Ok(Sweep {
                unsigned,
                balance: U256::from(self.balance),
            })
        }
        fn broadcast(&self, from: Address, raw: &[u8]) -> Result<Value, AppError> {
            self.broadcast.lock().unwrap().push((from, raw.to_vec()));
            if self.broadcast_error {
                return Err(refuse("timed out"));
            }
            Ok(json!({ "hash": "0x01", "status": "accepted" }))
        }
    }

    pub(crate) fn node() -> MockNode {
        MockNode {
            balance: BALANCE,
            ..MockNode::default()
        }
    }

    pub(super) async fn unlocked_wallet(root: &Path) -> Storage {
        let storage = Storage::new(root.join("profiles"));
        storage
            .create_profile("d".into(), Zeroizing::new("only a test password".into()))
            .await
            .unwrap();
        crate::commands::wallet::manage(
            &storage,
            "wallet.import".into(),
            serde_json::json!({ "name": "w", "passphrase": PIN, "mnemonic": PHRASE }),
        )
        .await
        .unwrap();
        storage
    }

    #[test]
    fn the_same_link_opened_twice_is_one_claim() {
        let claims = Claims::default();
        let link = plain_link(&GIFT_KEY);
        let a = open_claim(&claims, &link, 1_000).unwrap();
        let b = open_claim(&claims, &link, 1_001).unwrap();
        assert_eq!(a.claim_id, b.claim_id);
        assert!(!a.needs_code);
        assert_eq!(claims.len(), 1);
        assert!(open_claim(&claims, "paws://gift/v1#1.k.x", 1_000).is_err());
        // The id reveals nothing of the link.
        assert!(!link.contains(&a.claim_id));
    }

    #[test]
    fn a_sealed_claim_needs_its_code() {
        let claims = Claims::default();
        let code = "abandon ability able about above";
        let link = sealed_link(&GIFT_KEY, code).unwrap();
        let opened = open_claim(&claims, &link, 1_000).unwrap();
        assert!(opened.needs_code);
        assert!(
            claims.address(&opened.claim_id, 1_000).is_err(),
            "no address before the code"
        );
        assert!(
            unlock_claim(
                &claims,
                &opened.claim_id,
                "abandon ability able about about",
                1_000
            )
            .is_err()
        );
        unlock_claim(&claims, &opened.claim_id, code, 1_000).unwrap();
        assert_eq!(
            claims.address(&opened.claim_id, 1_000).unwrap(),
            gift_address()
        );
    }

    #[test]
    fn claims_expire() {
        let claims = Claims::default();
        let opened = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000).unwrap();
        assert!(
            claims
                .address(&opened.claim_id, 1_000 + CLAIM_TTL_MS + 1)
                .is_err()
        );
    }

    #[test]
    fn the_claim_card_reads_the_chain_not_the_link() {
        let claims = Claims::default();
        let opened = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000).unwrap();
        let view = claim_view(&node(), &claims, &opened.claim_id, 1_000).unwrap();
        assert_eq!(view.balance_wei, BALANCE.to_string());
        assert!(!view.empty);
        assert!(!view.own_gift);
        assert_eq!(view.resolved_status, None);
        let swept = MockNode {
            balance: 21_000,
            swept: vec![gift_address()],
            ..MockNode::default()
        };
        assert_eq!(
            claim_view(&swept, &claims, &opened.claim_id, 1_000)
                .unwrap()
                .resolved_status
                .as_deref(),
            Some("swept")
        );
        let empty = MockNode::default();
        let empty_view = claim_view(&empty, &claims, &opened.claim_id, 1_000).unwrap();
        assert!(empty_view.empty);
        assert_eq!(empty_view.resolved_status, None);
    }

    #[test]
    fn a_claim_goes_only_to_the_wallets_own_accounts() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            let claims = Claims::default();
            let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
                .unwrap()
                .claim_id;
            let n = node();
            for to in [ATTACKER, AGENT] {
                let r = claim(&n, &storage, &claims, &id, "w", addr(to), pin(), 1_000).await;
                assert!(r.is_err(), "{to}");
            }
            assert!(
                n.prepared.lock().unwrap().is_empty(),
                "refused before asking Node"
            );
            // Wrong PIN: nothing prepared.
            let r = claim(
                &n,
                &storage,
                &claims,
                &id,
                "w",
                addr(ANVIL_0),
                Zeroizing::new("9999".into()),
                1_000,
            )
            .await;
            assert!(r.is_err());
            assert!(n.prepared.lock().unwrap().is_empty());
            // A sweep Node redirected is refused by the sweep check.
            let bad = MockNode {
                tamper: true,
                ..node()
            };
            assert!(
                claim(
                    &bad,
                    &storage,
                    &claims,
                    &id,
                    "w",
                    addr(ANVIL_0),
                    pin(),
                    1_000
                )
                .await
                .is_err()
            );
            assert!(bad.broadcast.lock().unwrap().is_empty());
            // The real claim: signed by the gift account, to main; the claim is then gone.
            let done = claim(&n, &storage, &claims, &id, "w", addr(ANVIL_0), pin(), 1_000)
                .await
                .unwrap();
            assert_eq!(done.status, "accepted");
            let back = {
                let sent = n.broadcast.lock().unwrap();
                let back = crate::signing::decode::signed_eip1559(&sent[0].1).unwrap();
                assert_eq!((sent[0].0, back.sender), (gift_address(), gift_address()));
                assert_eq!(back.tx.to, TxKind::Call(addr(ANVIL_0)));
                back
            };
            assert!(claims.address(&id, 1_000).is_err());
            // Broadcast is not success: nothing is recorded as claimed until the chain confirms it (G-04).
            assert!(storage.claimed_gifts_list("w").await.unwrap().is_empty());
            crate::commands::gift::lifecycle::settle_claims(&n, &storage, "w", None)
                .await
                .unwrap();
            assert!(
                storage.claimed_gifts_list("w").await.unwrap().is_empty(),
                "still pending"
            );
            let confirmed = MockNode {
                outcome: "confirmed",
                ..node()
            };
            crate::commands::gift::lifecycle::settle_claims(&confirmed, &storage, "w", None)
                .await
                .unwrap();
            let claimed = storage.claimed_gifts_list("w").await.unwrap();
            assert_eq!(claimed.len(), 1);
            assert_eq!(claimed[0].address, gift_address().to_checksum(None));
            assert_eq!(claimed[0].to_address, addr(ANVIL_0).to_checksum(None));
            assert!(!claimed[0].protected);
            assert_eq!(
                claimed[0].claim_tx_hash,
                format!("0x{}", hex::encode(back.hash))
            );
            assert_eq!(
                claimed[0].amount_wei,
                (u128::from(BALANCE) - 21_000 * MAX_FEE).to_string()
            );
        });
    }

    #[test]
    fn a_locked_wallet_keeps_the_claim_waiting() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            storage.lock().await.unwrap();
            let claims = Claims::default();
            let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
                .unwrap()
                .claim_id;
            let n = node();
            assert!(
                claim(&n, &storage, &claims, &id, "w", addr(ANVIL_0), pin(), 1_000)
                    .await
                    .is_err()
            );
            assert_eq!(claims.address(&id, 1_000).unwrap(), gift_address());
        });
    }

    #[test]
    fn taking_back_sweeps_the_ledgers_gift_to_main() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            storage
                .gift_insert(&crate::storage::gifts::NewGift {
                    wallet: "w".into(),
                    index: 0,
                    address: addr(GIFTS[0]).0.0,
                    amount_wei: "1".into(),
                    protected: false,
                    fund_tx_hash: None,
                    now_ms: 1_000,
                })
                .await
                .unwrap();
            let n = node();
            take_back(&n, &storage, "w", 0, pin()).await.unwrap();
            {
                let sent = n.broadcast.lock().unwrap();
                let back = crate::signing::decode::signed_eip1559(&sent[0].1).unwrap();
                assert_eq!(back.sender, addr(GIFTS[0]));
                assert_eq!(back.tx.to, TxKind::Call(addr(ANVIL_0)));
            }
            // Initiated is not taken back (G-05): still funded while the sweep is pending.
            assert_eq!(storage.gifts_list("w").await.unwrap()[0].status, "funded");
            let pending = sync_sent_gifts(&n, &storage, "w").await.unwrap();
            assert_eq!(pending[0].status, "funded");
            // A second take-back while the first is pending is refused: no competing sweep (G-06).
            let again = take_back(&n, &storage, "w", 0, pin())
                .await
                .unwrap_err()
                .to_string();
            assert!(again.contains("still pending"), "{again}");
            assert_eq!(n.broadcast.lock().unwrap().len(), 1);
            let synced = sync_sent_gifts(
                &MockNode {
                    swept: vec![addr(GIFTS[0])],
                    outcome: "confirmed",
                    ..node()
                },
                &storage,
                "w",
            )
            .await
            .unwrap();
            assert_eq!(synced[0].status, "taken_back");
            assert!(
                take_back(&n, &storage, "w", 7, pin()).await.is_err(),
                "no such gift"
            );
        });
    }

    #[test]
    fn sync_sent_gifts_marks_swept_gifts_as_claimed() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            for (index, address) in [(0, GIFTS[0]), (1, GIFTS[1])] {
                storage
                    .gift_insert(&crate::storage::gifts::NewGift {
                        wallet: "w".into(),
                        index,
                        address: addr(address).0.0,
                        amount_wei: BALANCE.to_string(),
                        protected: false,
                        fund_tx_hash: None,
                        now_ms: 1_000,
                    })
                    .await
                    .unwrap();
            }
            let offline = MockNode {
                state_error: true,
                ..node()
            };
            let during_outage = sync_sent_gifts(&offline, &storage, "w").await.unwrap();
            assert_eq!(during_outage[0].status, "funded");
            assert_eq!(during_outage[1].status, "funded");

            let claimed = MockNode {
                swept: vec![addr(GIFTS[0])],
                ..node()
            };
            let after = sync_sent_gifts(&claimed, &storage, "w").await.unwrap();
            // Ordered newest first: index 1 stays funded, index 0 flips to claimed and persists.
            assert_eq!((after[0].index, after[0].status.as_str()), (1, "funded"));
            assert_eq!((after[1].index, after[1].status.as_str()), (0, "claimed"));
            assert_eq!(storage.gifts_list("w").await.unwrap()[1].status, "claimed");
        });
    }

    #[test]
    fn a_wallet_cannot_claim_its_own_gift() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            storage
                .gift_insert(&crate::storage::gifts::NewGift {
                    wallet: "w".into(),
                    index: 0,
                    address: gift_address().0.0,
                    amount_wei: BALANCE.to_string(),
                    protected: false,
                    fund_tx_hash: None,
                    now_ms: 1_000,
                })
                .await
                .unwrap();
            let claims = Claims::default();
            let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
                .unwrap()
                .claim_id;
            let n = node();
            let view_own = claim_view_for_wallet(&n, &storage, &claims, &id, Some("w"), 1_000)
                .await
                .unwrap();
            assert!(view_own.own_gift);
            let view_other =
                claim_view_for_wallet(&n, &storage, &claims, &id, Some("other"), 1_000)
                    .await
                    .unwrap();
            assert!(!view_other.own_gift);
            let err = claim(&n, &storage, &claims, &id, "w", addr(ANVIL_0), pin(), 1_000)
                .await
                .unwrap_err()
                .to_string();
            assert!(err.contains("Take back"), "{err}");
            assert!(
                n.prepared.lock().unwrap().is_empty(),
                "refused before asking Node"
            );
        });
    }

    #[test]
    fn a_claimed_gift_shows_resolved_status_for_both_claimer_and_gifter() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let storage = unlocked_wallet(root.path()).await;
            let bob_key = [2u8; 32];
            let bob_addr = key_address(&bob_key);
            crate::commands::wallet::manage(
                &storage,
                "wallet.import".into(),
                json!({
                    "name": "bob",
                    "passphrase": PIN,
                    "privateKey": format!("0x{}", hex::encode(bob_key))
                }),
            )
            .await
            .unwrap();
            storage
                .gift_insert(&crate::storage::gifts::NewGift {
                    wallet: "w".into(),
                    index: 0,
                    address: gift_address().0.0,
                    amount_wei: BALANCE.to_string(),
                    protected: false,
                    fund_tx_hash: None,
                    now_ms: 1_000,
                })
                .await
                .unwrap();

            let claims = Claims::default();
            let link = plain_link(&GIFT_KEY);
            let id = open_claim(&claims, &link, 1_000).unwrap().claim_id;
            let n = node();
            claim(&n, &storage, &claims, &id, "bob", bob_addr, pin(), 1_000)
                .await
                .unwrap();

            // Re-opening the same link as Bob while his claim is pending: `claim_pending` (even offline), and a second
            // claim is refused rather than racing the first (G-04).
            let id2 = open_claim(&claims, &link, 1_000).unwrap().claim_id;
            let offline = MockNode {
                state_error: true,
                ..node()
            };
            let bob_view =
                claim_view_for_wallet(&offline, &storage, &claims, &id2, Some("bob"), 1_000)
                    .await
                    .unwrap();
            assert!(!bob_view.own_gift);
            assert_eq!(bob_view.resolved_status.as_deref(), Some("claim_pending"));
            let racing = claim(&n, &storage, &claims, &id2, "bob", bob_addr, pin(), 1_000)
                .await
                .unwrap_err()
                .to_string();
            assert!(racing.contains("still pending"), "{racing}");
            assert_eq!(n.broadcast.lock().unwrap().len(), 1, "no competing sweep");
            // Once the chain confirms it: `claimed_by_you`, and re-claiming is refused.
            let confirmed = MockNode {
                outcome: "confirmed",
                ..node()
            };
            let bob_view =
                claim_view_for_wallet(&confirmed, &storage, &claims, &id2, Some("bob"), 1_000)
                    .await
                    .unwrap();
            assert_eq!(bob_view.resolved_status.as_deref(), Some("claimed_by_you"));
            let dup = claim(&n, &storage, &claims, &id2, "bob", bob_addr, pin(), 1_000)
                .await
                .unwrap_err()
                .to_string();
            assert!(dup.contains("already claimed"), "{dup}");

            // A third wallet sees `swept` even when EIP-1559 fee dust remains on chain.
            let swept = MockNode {
                balance: 21_000,
                swept: vec![gift_address()],
                ..MockNode::default()
            };
            let stranger_view =
                claim_view_for_wallet(&swept, &storage, &claims, &id2, Some("stranger"), 1_000)
                    .await
                    .unwrap();
            assert_eq!(stranger_view.resolved_status.as_deref(), Some("swept"));

            // Opening the link as the gifter syncs `claimed` in storage and returns `claimed`.
            let gifter_view =
                claim_view_for_wallet(&swept, &storage, &claims, &id2, Some("w"), 1_000)
                    .await
                    .unwrap();
            assert!(gifter_view.own_gift);
            assert_eq!(gifter_view.resolved_status.as_deref(), Some("claimed"));
            assert_eq!(storage.gifts_list("w").await.unwrap()[0].status, "claimed");

            // A settled claim is never overwritten (G-06): a later "taken back" is refused and the view stays claimed.
            assert!(
                !storage
                    .gift_set_status("w", 0, crate::storage::gifts::GiftStatus::TakenBack)
                    .await
                    .unwrap()
            );
            let still = claim_view_for_wallet(&offline, &storage, &claims, &id2, Some("w"), 1_000)
                .await
                .unwrap();
            assert!(still.own_gift);
            assert_eq!(still.resolved_status.as_deref(), Some("claimed"));
        });
    }

    fn pin() -> Zeroizing<String> {
        Zeroizing::new(PIN.to_owned())
    }
}

/// Anvil started with Sepolia's chain id, and the bridge pointed at it (tests::anvil_*). Needs node, anvil and cast.
mod anvil {
    use std::process::{Command, Stdio};
    use std::time::Duration;

    pub(super) struct Chain {
        child: std::process::Child,
        pub(super) rpc: String,
        pub(super) dir: tempfile::TempDir,
    }

    impl Drop for Chain {
        fn drop(&mut self) {
            self.child.kill().ok();
            self.child.wait().ok();
        }
    }

    /// Anvil account 1: Bob's wallet, imported from its public test key.
    pub(super) const BOB: &str = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    pub(super) const BOB_KEY: &str =
        "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // gitleaks:allow (anvil public test key)

    pub(super) fn start() -> Chain {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let rpc = format!("http://127.0.0.1:{port}");
        let child = Command::new("anvil")
            .args([
                "--chain-id",
                "11155111",
                "--port",
                &port.to_string(),
                "--silent",
            ])
            .stdout(Stdio::null())
            .spawn()
            .expect("anvil on PATH");
        for _ in 0..50 {
            if Command::new("cast")
                .args(["chain-id", "--rpc-url", &rpc])
                .output()
                .is_ok_and(|o| o.status.success())
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: run these ignored tests on their own, by name, one at a time. The bridge inherits the environment.
        unsafe {
            for var in ["SEPOLIA_RPC_URL", "HELIOS_RPC_URL", "LOCAL_RPC_URL"] {
                std::env::set_var(var, &rpc);
            }
            std::env::set_var("PAWS_RPC_TRANSPORT", "TOR");
            std::env::set_var("PAWS_TX_DIR", dir.path().join("transactions"));
        }
        Chain { child, rpc, dir }
    }

    impl Chain {
        pub(super) fn balance(&self, a: &str) -> u128 {
            let out = Command::new("cast")
                .args(["balance", a, "--rpc-url", &self.rpc])
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
        }
        fn rpc_call(&self, method: &str, params: &[&str]) {
            let mut args = vec!["rpc", method];
            args.extend_from_slice(params);
            args.extend_from_slice(&["--rpc-url", &self.rpc]);
            assert!(
                Command::new("cast")
                    .args(&args)
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "{method}"
            );
        }
        /// Mines `n` blocks: Sepolia's "confirmed" needs 3 confirmations.
        pub(super) fn mine(&self, n: u32) {
            self.rpc_call("anvil_mine", &[&n.to_string()]);
        }
        pub(super) fn automine(&self, on: bool) {
            self.rpc_call("evm_setAutomine", &[if on { "true" } else { "false" }]);
        }
    }
}

/// Funds `wallet`'s next gift with 0.005 ETH through the app's path (prepare, review, sign, broadcast) and returns
/// the issued gift (taken from the parked share). Restore recovery must have run.
async fn fund_on_anvil(
    b: &crate::commands::backend::Backend,
    st: &crate::storage::Storage,
    wallet: &str,
    protect: bool,
) -> Issued {
    use crate::commands::signing::{review_send_inner, sign_prepared_send};
    use serde_json::json;
    let gift = next_gift_address(b, st, wallet).await.unwrap();
    let p = b
        .call(
            "send.prepare",
            json!({ "wallet": wallet, "from": ANVIL_0, "to": gift, "amount": "0.005" }),
        )
        .await
        .unwrap();
    let id = p["id"].as_str().unwrap().to_owned();
    let rev = review_send_inner(b, st, wallet, &id, None).await.unwrap();
    assert!(rev.signable, "{:?}", rev.block_reasons);
    let params = json!({ "wallet": wallet, "id": id, "digest": rev.digest, "pin": PIN, "gift": { "protect": protect } });
    let signed = sign_prepared_send(b, st, &params).await.unwrap();
    assert_eq!(signed["gift"]["address"], gift);
    b.call("send.broadcast", json!({ "id": id })).await.unwrap();
    let digest: B256 = signed["gift"]["digest"].as_str().unwrap().parse().unwrap();
    take(digest, crate::scheduler::now_ms() as u64).unwrap()
}

fn anvil_pin() -> Zeroizing<String> {
    Zeroizing::new(PIN.to_owned())
}

/// Gifts end to end on Anvil (Sepolia's chain id) through the real Node bridge: restore recovery first; fund a gift
/// with one PIN, claim it into another wallet (claimed only once confirmed), take back an emptied gift (refused), then a
/// take-back that is pending blocks a racing claim and settles as taken back. Run it by name:
/// cargo test --lib commands::gift::tests::gifts_end_to_end_on_anvil -- --ignored
#[test]
#[ignore = "needs node, anvil and cast"]
fn gifts_end_to_end_on_anvil() {
    use crate::commands::backend::Backend;
    use crate::storage::Storage;
    use anvil::{BOB, BOB_KEY};
    use serde_json::json;
    let chain = anvil::start();
    let storage = Storage::new(chain.dir.path().join("profiles"));
    let backend = Backend::default();
    let pin = anvil_pin;

    tauri::async_runtime::block_on(async {
        storage
            .create_profile(
                "alice".into(),
                Zeroizing::new("test-only correct horse battery staple".into()),
            )
            .await
            .unwrap();
        for params in [
            json!({ "name": "w", "passphrase": PIN, "mnemonic": PHRASE }),
            json!({ "name": "bob", "passphrase": PIN, "privateKey": BOB_KEY }),
        ] {
            crate::commands::wallet::manage(&storage, "wallet.import".into(), params)
                .await
                .unwrap();
        }
        let (b, st) = (&backend, &storage);
        // 0. No gift before restore recovery (G-01); nothing used on chain, so new gifts start past the safety skip.
        assert!(
            next_gift_address(b, st, "w")
                .await
                .unwrap_err()
                .to_string()
                .starts_with("gift.recheck")
        );
        let rec = lifecycle::recheck(b, st, "w", pin()).await.unwrap();
        assert_eq!(rec.high_water, lifecycle::SKIP);

        // 1. A plain gift: fund, open, see it on chain, claim into Bob's wallet.
        let gift = fund_on_anvil(b, st, "w", false).await;
        let gift_addr = gift.address.to_checksum(None);
        assert_eq!(
            chain.balance(&gift_addr),
            5_000_000_000_000_000,
            "funded with exactly the amount"
        );
        chain.mine(3);
        let synced = sync_sent_gifts(b, st, "w").await.unwrap();
        assert_eq!(synced[0].status, "funded", "funding confirmed on chain");
        let claims = Claims::default();
        let now = crate::scheduler::now_ms() as u64;
        let id = open_claim(&claims, &gift.link, now).unwrap().claim_id;
        let view = claim_view(b, &claims, &id, now).unwrap();
        assert_eq!(view.balance_wei, "5000000000000000");
        let before = chain.balance(BOB);
        // Bob can't claim into Alice's account, only his own.
        assert!(
            claim(b, st, &claims, &id, "bob", addr(ANVIL_0), pin(), now)
                .await
                .is_err()
        );
        let done = claim(b, st, &claims, &id, "bob", addr(BOB), pin(), now)
            .await
            .unwrap();
        let got = chain.balance(BOB) - before;
        assert!(
            got > 4_900_000_000_000_000 && got < 5_000_000_000_000_000,
            "{got}"
        );
        assert!(
            chain.balance(&gift_addr) < 100_000_000_000_000,
            "only fee dust left"
        );
        // Mined but not yet 3 deep: not recorded as claimed (G-04).
        lifecycle::settle_claims(b, st, "bob", None).await.unwrap();
        assert!(st.claimed_gifts_list("bob").await.unwrap().is_empty());
        chain.mine(3);
        lifecycle::settle_claims(b, st, "bob", None).await.unwrap();
        let claimed = st.claimed_gifts_list("bob").await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].address, gift_addr);
        assert_eq!(claimed[0].to_address, addr(BOB).to_checksum(None));
        assert!(!claimed[0].protected);
        assert_eq!(claimed[0].amount_wei, got.to_string());
        assert_eq!(claimed[0].claim_tx_hash, done.hash);
        assert!(st.claimed_gifts_list("w").await.unwrap().is_empty());
        let synced = sync_sent_gifts(b, st, "w").await.unwrap();
        assert_eq!(synced[0].status, "claimed");
        let id_again = open_claim(&claims, &gift.link, now).unwrap().claim_id;
        let bob_reopen = claim_view_for_wallet(b, st, &claims, &id_again, Some("bob"), now)
            .await
            .unwrap();
        assert_eq!(
            bob_reopen.resolved_status.as_deref(),
            Some("claimed_by_you")
        );
        let alice_reopen = claim_view_for_wallet(b, st, &claims, &id_again, Some("w"), now)
            .await
            .unwrap();
        assert!(alice_reopen.own_gift);
        assert_eq!(alice_reopen.resolved_status.as_deref(), Some("claimed"));
        assert!(
            claim(b, st, &claims, &id_again, "bob", addr(BOB), pin(), now)
                .await
                .is_err()
        );

        // 2. Taking back a claimed gift is refused, and nothing is signed again.
        let e = take_back(b, st, "w", gift.index, pin())
            .await
            .unwrap_err()
            .to_string();
        assert!(e.contains("nothing to take back"), "{e}");

        // 3. A protected gift: the link alone opens nothing; with the code, a pending take-back blocks the claim and
        //    settles as taken back once confirmed.
        let gift = fund_on_anvil(b, st, "w", true).await;
        chain.mine(3);
        let code = gift.code.as_ref().unwrap().to_string();
        let opened = open_claim(&claims, &gift.link, now).unwrap();
        assert!(opened.needs_code);
        assert!(
            claim(
                b,
                st,
                &claims,
                &opened.claim_id,
                "bob",
                addr(BOB),
                pin(),
                now
            )
            .await
            .is_err()
        );
        unlock_claim(&claims, &opened.claim_id, &code, now).unwrap();
        take_back(b, st, "w", gift.index, pin()).await.unwrap();
        assert!(
            claim(
                b,
                st,
                &claims,
                &opened.claim_id,
                "bob",
                addr(BOB),
                pin(),
                now
            )
            .await
            .is_err()
        );
        let pending = st.gifts_list("w").await.unwrap();
        assert_eq!(
            pending[0].status, "funded",
            "taken back only once confirmed (G-05)"
        );
        chain.mine(3);
        let synced = sync_sent_gifts(b, st, "w").await.unwrap();
        assert_eq!(
            (synced[0].index, synced[0].status.as_str()),
            (gift.index, "taken_back")
        );
        assert_eq!(synced[1].status, "claimed");
        assert_eq!(st.claimed_gifts_list("bob").await.unwrap().len(), 1);
    });
}

/// Restore and race on Anvil (G-01, G-02, G-06): gifts made in one profile; the wallet restored into a fresh profile
/// (no ledger) finds them on chain, never reuses their indices, and takes an unclaimed one back; then, with auto-mining
/// off, a claim and a take-back of the same gift race; both sides settle on the one outcome the chain confirmed, and
/// reconciling again changes nothing. Run it by name:
/// cargo test --lib commands::gift::tests::gifts_restore_and_race_on_anvil -- --ignored
#[test]
#[ignore = "needs node, anvil and cast"]
fn gifts_restore_and_race_on_anvil() {
    use crate::commands::backend::Backend;
    use crate::storage::Storage;
    use crate::storage::gifts::{AttemptKind, AttemptState};
    use anvil::{BOB, BOB_KEY};
    use serde_json::json;
    let chain = anvil::start();
    let backend = Backend::default();
    let pin = anvil_pin;
    let b = &backend;

    tauri::async_runtime::block_on(async {
        let profile = |name: &'static str| {
            let dir = chain.dir.path().join(name);
            async move {
                let st = Storage::new(dir);
                st.create_profile(
                    "p".into(),
                    Zeroizing::new("test-only correct horse battery staple".into()),
                )
                .await
                .unwrap();
                crate::commands::wallet::manage(
                    &st,
                    "wallet.import".into(),
                    json!({ "name": "w", "passphrase": PIN, "mnemonic": PHRASE }),
                )
                .await
                .unwrap();
                crate::commands::wallet::manage(
                    &st,
                    "wallet.import".into(),
                    json!({ "name": "bob", "passphrase": PIN, "privateKey": BOB_KEY }),
                )
                .await
                .unwrap();
                st
            }
        };
        // Gifts A and B made on the first device.
        let first = profile("first").await;
        lifecycle::recheck(b, &first, "w", pin()).await.unwrap();
        let a = fund_on_anvil(b, &first, "w", false).await;
        let gift_b = fund_on_anvil(b, &first, "w", false).await;
        chain.mine(3);

        // The wallet restored on a new device: no ledger there.
        let st = profile("restored").await;
        assert!(
            next_gift_address(b, &st, "w")
                .await
                .unwrap_err()
                .to_string()
                .starts_with("gift.recheck")
        );
        let rec = lifecycle::recheck(b, &st, "w", pin()).await.unwrap();
        assert_eq!(rec.rebuilt, 2);
        assert_eq!(rec.high_water, gift_b.index + 1 + lifecycle::SKIP);
        let rebuilt = st.gifts_list("w").await.unwrap();
        for g in [&a, &gift_b] {
            let row = rebuilt.iter().find(|r| r.index == g.index).unwrap();
            assert_eq!((row.status.as_str(), row.recovered), ("funded", true));
            assert_eq!(row.address, g.address.to_checksum(None));
        }
        // No index reused: the next gift is past both.
        let next: Address = next_gift_address(b, &st, "w")
            .await
            .unwrap()
            .parse()
            .unwrap();
        assert!(next != a.address && next != gift_b.address);
        // Recovery again: nothing new.
        assert_eq!(
            lifecycle::recover(b, &st, "w", pin())
                .await
                .unwrap()
                .rebuilt,
            0
        );
        // The unclaimed gift A is taken back from the restored device.
        take_back(b, &st, "w", a.index, pin()).await.unwrap();
        chain.mine(3);
        sync_sent_gifts(b, &st, "w").await.unwrap();
        assert_eq!(
            st.gifts_list("w")
                .await
                .unwrap()
                .iter()
                .find(|g| g.index == a.index)
                .unwrap()
                .status,
            "taken_back"
        );

        // The race on gift B: Bob claims and the sender takes back, both before a block is mined.
        chain.automine(false);
        let claims = Claims::default();
        let now = crate::scheduler::now_ms() as u64;
        let id = open_claim(&claims, &gift_b.link, now).unwrap().claim_id;
        let bob_try = claim(b, &first, &claims, &id, "bob", addr(BOB), pin(), now).await;
        let sender_try = take_back(b, &st, "w", gift_b.index, pin()).await;
        assert!(
            bob_try.is_ok() || sender_try.is_ok(),
            "at least one sweep was sent"
        );
        // While unsettled, neither side calls it done.
        let sent = st.gifts_list("w").await.unwrap();
        let row = sent.iter().find(|g| g.index == gift_b.index).unwrap();
        assert_ne!(row.status, "taken_back");
        assert!(first.claimed_gifts_list("bob").await.unwrap().is_empty());
        chain.automine(true);
        chain.mine(4);
        for _ in 0..3 {
            sync_sent_gifts(b, &st, "w").await.unwrap();
            lifecycle::settle_claims(b, &first, "bob", None)
                .await
                .unwrap();
        }
        let sender = st
            .gifts_list("w")
            .await
            .unwrap()
            .into_iter()
            .find(|g| g.index == gift_b.index)
            .unwrap()
            .status;
        let bob_claimed = first
            .claimed_gifts_list("bob")
            .await
            .unwrap()
            .iter()
            .any(|c| c.address == gift_b.address.to_checksum(None));
        match sender.as_str() {
            "claimed" => assert!(
                bob_claimed,
                "the sender saw a claim: Bob's claim is the one that landed"
            ),
            "taken_back" => assert!(!bob_claimed, "the take-back landed: Bob's claim did not"),
            other => panic!("unsettled after 4 blocks: {other}"),
        }
        // Exactly one sweep from gift B confirmed, and the losing attempt is failed, never confirmed.
        let mut confirmed = 0;
        for (store, wallet) in [(&st, "w"), (&first, "bob")] {
            for at in store.gift_attempts(wallet, gift_b.address).await.unwrap() {
                if at.kind != AttemptKind::Fund && at.state == AttemptState::Confirmed {
                    confirmed += 1;
                }
            }
        }
        assert_eq!(confirmed, 1);
    });
}

#[test]
fn only_a_few_short_paws_links_are_taken_from_the_os() {
    let long = format!("paws://gift/v1/{}", "A".repeat(3000));
    let argv: Vec<String> = [
        "/Applications/PAWS.app/Contents/MacOS/paws",
        "--flag",
        "https://evil.example/#paws://gift",
        "paws://pay/v1/abcd",
        "  paws://gift/v1/11155111.k.a  ",
        long.as_str(),
        "paws://gift/v1#2",
        "paws://gift/v1/3",
        "paws://gift/v1/4",
        "paws://gift/v1/5",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    assert_eq!(
        deep_link_urls(&argv),
        vec![
            "paws://gift/v1/11155111.k.a",
            "paws://gift/v1#2",
            "paws://gift/v1/3",
            "paws://gift/v1/4"
        ]
    );
}

/// tauri-plugin-deep-link emits every opened URL as `deep-link://new-url` to all targets, the page
/// included, so a gift link's key would reach JavaScript. Links are taken in Rust instead (lib.rs).
#[test]
fn no_plugin_broadcasts_opened_links_to_the_page() {
    let manifest = include_str!("../../../Cargo.toml");
    assert!(!manifest.contains("tauri-plugin-deep-link"));
    assert!(
        !manifest.contains("\"deep-link\""),
        "single-instance without its deep-link feature"
    );
}

#[test]
fn open_claims_are_listed_without_their_links() {
    let claims = Claims::default();
    let link = crate::signing::gift::plain_link(&[3u8; 32]);
    let opened = open_claim(&claims, &link, 1_000).unwrap();
    let listed = claims.open(1_000);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].claim_id, opened.claim_id);
    let json = serde_json::to_string(&listed).unwrap();
    assert!(!json.contains(&link[link.len() - 12..]));
    assert!(claims.open(1_000 + CLAIM_TTL_MS + 1).is_empty());
}

#[test]
fn next_gift_address_tracks_wallet_progress_and_requires_unlock() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let n = claiming::MockNode::default();
        let locked = Storage::new(root.path().join("empty"));
        assert!(next_gift_address(&n, &locked, "w").await.is_err());

        let storage = claiming::unlocked_wallet(root.path()).await;
        // Restore recovery hasn't run: no next gift address until it has (G-01).
        let pending = next_gift_address(&n, &storage, "w")
            .await
            .unwrap_err()
            .to_string();
        assert!(pending.starts_with("gift.recheck"), "{pending}");
        storage
            .gift_recovery_done("w", addr(ANVIL_0), 0, 0)
            .await
            .unwrap();
        assert_eq!(
            next_gift_address(&n, &storage, "w").await.unwrap(),
            GIFTS[0]
        );
        storage
            .wallet_files(false, |dir, profile, _| {
                let profile = profile.unwrap();
                let secret = Secret::Mnemonic(Zeroizing::new(PHRASE.into()));
                issue(dir, profile, "w", &secret, addr(GIFTS[0]), false)?;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(
            next_gift_address(&n, &storage, "w").await.unwrap(),
            GIFTS[1]
        );
        assert!(next_gift_address(&n, &storage, "missing").await.is_err());
    });
}

#[test]
fn reissue_for_wallet_checks_pin_and_ledger_index() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let storage = claiming::unlocked_wallet(root.path()).await;
        let issued = storage
            .wallet_files(false, |dir, profile, _| {
                let profile = profile.unwrap();
                let secret = Secret::Mnemonic(Zeroizing::new(PHRASE.into()));
                issue(dir, profile, "w", &secret, addr(GIFTS[0]), true)
            })
            .await
            .unwrap();
        storage
            .gift_insert(&crate::storage::gifts::NewGift {
                wallet: "w".into(),
                index: issued.index,
                address: issued.address.0.0,
                amount_wei: "5000000000000000".into(),
                protected: true,
                fund_tx_hash: Some([0x77; 32]),
                now_ms: 1_000,
            })
            .await
            .unwrap();

        assert!(
            reissue_for_wallet(&storage, "w", 0, Zeroizing::new("9999".into()))
                .await
                .is_err()
        );
        assert!(
            reissue_for_wallet(&storage, "w", 1, Zeroizing::new(PIN.into()))
                .await
                .is_err()
        );
        let again = reissue_for_wallet(&storage, "w", 0, Zeroizing::new(PIN.into()))
            .await
            .unwrap();
        assert_eq!(again.index, 0);
        assert_eq!(again.address, addr(GIFTS[0]));
        assert!(again.code.is_some());
    });
}
