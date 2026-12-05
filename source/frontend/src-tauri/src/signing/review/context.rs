// @pipeline sign
//! Local-only counterparty context and safety settings resolved purely from Rust's SQLCipher DB
//! and wallet files, plus the wallet's own ENS lookups (`ens_names`, `primary_names`), which the
//! review command fills through the bridge before the review is built.

use std::collections::{BTreeMap, HashMap, HashSet};

use alloy_primitives::{Address, U256};

use crate::signing::review::ens::{self, EnsLookup};
use crate::signing::review::erc7730::{Registry, ResolvedAddress};
use crate::signing::review::model::{
    CounterpartyContext, RecipientKind, ReviewContext, format_units, short_addr,
};
use crate::storage::Storage;
use crate::storage::ens_payees::EnsPayee;
use crate::wallet::store;

const SEPOLIA_CAIP2: &str = "eip155:11155111";

#[derive(Debug, Clone)]
pub struct LocalContact {
    pub name: String,
    pub address: Address,
    pub added_from_chat_unconfirmed: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WalletSafetySettings {
    pub always_full_address: bool,
    pub warn_new_recipient: bool,
    pub warn_above_wei: Option<U256>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnAccountRole {
    Main,
    Account,
    Agent,
    Gift,
    SessionKey,
}

impl OwnAccountRole {
    pub fn is_persistent_account(self) -> bool {
        matches!(self, Self::Main | Self::Account | Self::Agent)
    }
}

/// Snapshot of local-only context for building `SigningReview` synchronously in pure code/tests.
#[derive(Debug, Clone, Default)]
pub struct LocalContext {
    pub own_addresses: HashMap<Address, String>,
    pub own_roles: HashMap<Address, OwnAccountRole>,
    pub contacts: HashMap<Address, LocalContact>,
    pub history: HashMap<Address, (u32, Option<i64>)>,
    pub safety: WalletSafetySettings,
    /// The wallet's own lookup of each ENS name a caller expects, keyed by its ENSIP-15 form.
    pub ens_names: HashMap<String, EnsLookup>,
    /// Primary ENS names of new counterparties, kept only when the name points back to the address.
    pub primary_names: HashMap<Address, String>,
    /// Where each ENS name pointed when this wallet last signed a payment to it.
    pub ens_payees: Vec<EnsPayee>,
    /// Set when ENS's Universal Resolver no longer points where PAWS was reviewed against.
    pub ens_notice: Option<String>,
    /// One-time stealth addresses this batch pays, each with the saved contact it was made for.
    pub stealth_payees: HashMap<Address, Address>,
}

impl LocalContext {
    /// Collects local wallet addresses, saved contacts, contact origins, tracked payment history,
    /// and safety preferences from `storage` for `counterparties`.
    pub async fn load(storage: &Storage, wallet_name: &str, counterparties: &[Address]) -> Self {
        let mut ctx = Self::default();
        let wname = wallet_name.to_owned();
        if let Ok(own) = storage
            .wallet_files(false, move |dir, profile, _| {
                let Some(profile) = profile else {
                    return Ok(Vec::new());
                };
                let mut addrs = Vec::new();
                if let Ok(rec) = store::record(dir, profile, &wname) {
                    for acct in rec.accounts {
                        if let Ok(addr) = acct.address.parse::<Address>() {
                            let (label, role) = if acct.index == 0 {
                                ("Your main account".to_owned(), OwnAccountRole::Main)
                            } else {
                                (
                                    format!("Your account ({})", acct.name),
                                    OwnAccountRole::Account,
                                )
                            };
                            addrs.push((addr, label, role));
                        }
                    }
                    if let Some(agent) = rec.agent.and_then(|a| a.parse::<Address>().ok()) {
                        addrs.push((
                            agent,
                            "Your agent account".to_owned(),
                            OwnAccountRole::Agent,
                        ));
                    }
                    // Gift links (commands/gift.rs): funding a gift is a send to this account.
                    if let Some(gift) = rec
                        .next_gift
                        .and_then(|g| g.address.parse::<Address>().ok())
                    {
                        addrs.push((
                            gift,
                            "New one-time gift account (yours)".to_owned(),
                            OwnAccountRole::Gift,
                        ));
                    }
                }
                Ok(addrs)
            })
            .await
        {
            for (addr, label, role) in own {
                ctx.insert_own(addr, label, role);
            }
        }
        if let Ok(Some((session_bytes, _))) = storage.session_key(wallet_name).await {
            ctx.insert_own(
                Address::from(session_bytes),
                "PAWS scheduler session key".to_owned(),
                OwnAccountRole::SessionKey,
            );
        }

        let unconfirmed_chat_ids: HashSet<String> = storage
            .list_contact_origins()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|o| o.source == "chat" && o.confirmed_at.is_none())
            .map(|o| o.contact_id)
            .collect();

        if let Ok(contacts) = storage.list_contacts().await {
            for c in contacts {
                if c.chain_id == SEPOLIA_CAIP2
                    && let Ok(addr) = c.address.parse::<Address>()
                {
                    ctx.contacts.insert(
                        addr,
                        LocalContact {
                            name: c.name,
                            address: addr,
                            added_from_chat_unconfirmed: unconfirmed_chat_ids.contains(&c.id),
                        },
                    );
                }
            }
        }

        let seen: HashSet<Address> = counterparties.iter().copied().collect();
        for addr in seen {
            if let Ok(hist) = storage
                .counterparty_history(SEPOLIA_CAIP2, addr.into_array())
                .await
            {
                ctx.history.insert(addr, hist);
            }
        }

        ctx.ens_payees = storage.ens_payees(SEPOLIA_CAIP2).await.unwrap_or_default();

        if let Ok(prefs) = storage.safety_prefs_get().await {
            for p in prefs {
                match p.key.as_str() {
                    "always_full_address" => {
                        ctx.safety.always_full_address =
                            serde_json::from_str(&p.value_json).unwrap_or(false);
                    }
                    "warn_new_recipient" => {
                        ctx.safety.warn_new_recipient =
                            serde_json::from_str(&p.value_json).unwrap_or(false);
                    }
                    "warn_above_wei" => {
                        if let Ok(s) = serde_json::from_str::<String>(&p.value_json) {
                            ctx.safety.warn_above_wei = s.parse::<U256>().ok();
                        }
                    }
                    _ => {}
                }
            }
        }

        ctx
    }

    pub fn insert_own(&mut self, addr: Address, label: String, role: OwnAccountRole) {
        self.own_addresses.insert(addr, label);
        self.own_roles.insert(addr, role);
    }

    /// Role of `addr` when it belongs to this wallet, falling back to label matching for test contexts.
    pub fn own_role(&self, addr: Address) -> Option<OwnAccountRole> {
        if let Some(&role) = self.own_roles.get(&addr) {
            return Some(role);
        }
        self.own_addresses.get(&addr).map(|label| {
            if label == "Your main account" {
                OwnAccountRole::Main
            } else if label == "Your agent account" {
                OwnAccountRole::Agent
            } else if label == "New one-time gift account (yours)" {
                OwnAccountRole::Gift
            } else if label == "PAWS scheduler session key" {
                OwnAccountRole::SessionKey
            } else {
                OwnAccountRole::Account
            }
        })
    }

    /// Deterministic on-chain privacy disclosures derived strictly from decoded addresses and
    /// wallet-owned account roles (never from caller-supplied labels).
    pub fn recipient_privacy_notes(
        &self,
        from: Address,
        recipients: &[Address],
        registry: &Registry,
    ) -> Vec<String> {
        let from_role = self.own_role(from);
        let from_persistent = from_role.is_some_and(OwnAccountRole::is_persistent_account);
        let mut seen = HashSet::new();
        let mut linked_own = false;
        let mut funded_gift = false;
        let mut exposed_main = false;

        for &to in recipients {
            if to == from || !seen.insert(to) {
                continue;
            }
            match self.own_role(to) {
                Some(OwnAccountRole::Gift) => funded_gift = true,
                Some(role) if role.is_persistent_account() && from_persistent => linked_own = true,
                Some(_) => {}
                None if from_role == Some(OwnAccountRole::Main)
                    && registry.pinned_contract_name(to).is_none() =>
                {
                    exposed_main = true;
                }
                None => {}
            }
        }

        let mut notes = Vec::new();
        if linked_own {
            notes.push(
                "Public on chain: sending between two of your own accounts publicly links them."
                    .to_owned(),
            );
        }
        if funded_gift {
            notes.push(
                "Public on chain: anyone can see this account funded the gift account.".to_owned(),
            );
        }
        if exposed_main {
            notes.push(
                "Paying from your main account exposes its balance and transaction history to the recipient."
                    .to_owned(),
            );
        }
        notes
    }

    pub fn address_display(&self, addr: Address, registry: Option<&Registry>) -> String {
        if let Some(payee) = self.stealth_payees.get(&addr) {
            return format!(
                "{} · new one-time address {}",
                self.address_display(*payee, registry),
                short_addr(addr)
            );
        }
        if let Some(label) = self.own_addresses.get(&addr) {
            return format!("{label} · {}", short_addr(addr));
        }
        if let Some(c) = self.contacts.get(&addr) {
            return format!("{} · {}", c.name, short_addr(addr));
        }
        if let Some(name) = registry.and_then(|r| r.pinned_contract_name(addr)) {
            return format!("{name} · {}", short_addr(addr));
        }
        if let Some(name) = self.primary_names.get(&addr) {
            return format!("{name} · {}", short_addr(addr));
        }
        if self.safety.always_full_address {
            addr.to_checksum(None)
        } else {
            short_addr(addr)
        }
    }

    pub fn resolve_for_erc7730(&self, addr: Address, registry: &Registry) -> ResolvedAddress {
        if let Some(label) = self.own_addresses.get(&addr) {
            return ResolvedAddress {
                display: format!("{label} · {}", short_addr(addr)),
                source_note: "your wallet account".to_owned(),
                flagged: false,
            };
        }
        if let Some(c) = self.contacts.get(&addr) {
            return ResolvedAddress {
                display: format!("{} · {}", c.name, short_addr(addr)),
                source_note: if c.added_from_chat_unconfirmed {
                    "saved contact (added from chat, not confirmed)".to_owned()
                } else {
                    "saved contact · address book".to_owned()
                },
                flagged: false,
            };
        }
        if let Some(name) = registry.pinned_contract_name(addr) {
            return ResolvedAddress {
                display: format!("{name} · {}", short_addr(addr)),
                source_note: "pinned allowlist".to_owned(),
                flagged: false,
            };
        }
        if let Some(name) = self.primary_names.get(&addr) {
            return ResolvedAddress {
                display: format!("{name} · {}", short_addr(addr)),
                source_note: "ENS name that points back to this address · not in contacts"
                    .to_owned(),
                flagged: false,
            };
        }
        ResolvedAddress {
            display: if self.safety.always_full_address {
                addr.to_checksum(None)
            } else {
                short_addr(addr)
            },
            source_note: "new address · not in contacts".to_owned(),
            flagged: false,
        }
    }

    pub fn counterparty_context(
        &self,
        addr: Address,
        registry: Option<&Registry>,
    ) -> CounterpartyContext {
        let (history_count, last_tx_at_ms) = self.history.get(&addr).copied().unwrap_or((0, None));
        let ens_name = self.ens_name_of(addr);
        let history_summary = match history_count {
            0 => "No tracked payment history".to_owned(),
            1 => "1 previous tracked payment".to_owned(),
            n => format!("{n} previous tracked payments"),
        };

        if let Some(own) = self.own_addresses.get(&addr) {
            return CounterpartyContext {
                address: addr.to_checksum(None),
                kind: RecipientKind::SelfAccount,
                contact_name: Some(own.clone()),
                contact_origin_note: None,
                ens_name: ens_name.clone(),
                history_count,
                last_tx_at_ms: last_tx_at_ms.map(|v| v as f64),
                summary: format!("{own} · {history_summary}"),
            };
        }
        if let Some(c) = self.contacts.get(&addr) {
            let origin = c
                .added_from_chat_unconfirmed
                .then(|| "Added from chat — not yet confirmed".to_owned());
            return CounterpartyContext {
                address: addr.to_checksum(None),
                kind: RecipientKind::SavedContact,
                contact_name: Some(c.name.clone()),
                contact_origin_note: origin,
                ens_name: ens_name.clone(),
                history_count,
                last_tx_at_ms: last_tx_at_ms.map(|v| v as f64),
                summary: format!("Saved contact ({}) · {history_summary}", c.name),
            };
        }
        if let Some(name) = registry.and_then(|r| r.pinned_contract_name(addr)) {
            return CounterpartyContext {
                address: addr.to_checksum(None),
                kind: RecipientKind::Contract,
                contact_name: Some(name.to_owned()),
                contact_origin_note: None,
                ens_name: ens_name.clone(),
                history_count,
                last_tx_at_ms: last_tx_at_ms.map(|v| v as f64),
                summary: format!("Pinned contract ({name})"),
            };
        }
        let ens_note = ens_name
            .as_ref()
            .map(|n| format!(" · ENS name {n}"))
            .unwrap_or_default();
        CounterpartyContext {
            address: addr.to_checksum(None),
            kind: RecipientKind::NewAddress,
            contact_name: None,
            contact_origin_note: None,
            ens_name,
            history_count,
            last_tx_at_ms: last_tx_at_ms.map(|v| v as f64),
            summary: format!("New address (not in your contacts){ens_note} · {history_summary}"),
        }
    }

    /// Every ENS name the wallet resolved itself, with the address it points to now.
    fn resolved_names(&self) -> BTreeMap<&str, Address> {
        let mut names: BTreeMap<&str, Address> = self
            .ens_names
            .iter()
            .filter_map(|(n, l)| match l {
                EnsLookup::Found { address } => Some((n.as_str(), *address)),
                _ => None,
            })
            .collect();
        for (a, n) in &self.primary_names {
            names.entry(n.as_str()).or_insert(*a);
        }
        names
    }

    /// The ENS name the wallet resolved to `addr`, if any.
    fn ens_name_of(&self, addr: Address) -> Option<String> {
        self.resolved_names()
            .into_iter()
            .find(|(_, a)| *a == addr)
            .map(|(n, _)| n.to_owned())
    }

    /// What a careful reader should know about each ENS name in this review: characters beyond
    /// ASCII, a subname (its parent's owner decides where it points), a name that pointed elsewhere
    /// when you last paid it, and a name that looks like a contact or a name you paid before.
    fn ens_warnings(&self) -> Vec<String> {
        let mut out: Vec<String> = self.ens_notice.iter().cloned().collect();
        for (name, addr) in self.resolved_names() {
            if !name.is_ascii() {
                out.push(format!(
                    "{name} uses characters beyond a-z, 0-9 and '-': compare it letter by letter with the name you expect."
                ));
            }
            if let Some(parent) = ens::registered_parent(name) {
                out.push(format!(
                    "{name} is a subname of {parent}: whoever controls {parent} decides where it points."
                ));
            }
            if let Some(last) = self.ens_payees.iter().find(|p| p.name == name)
                && last.address != addr
            {
                out.push(format!(
                    "{name} pointed to {} when you last paid it; it now points to {}. Check with its owner before you send.",
                    last.address.to_checksum(None),
                    addr.to_checksum(None)
                ));
            }
            let label = ens::registered_label(name);
            let key = ens::skeleton(label);
            if key.is_empty() {
                continue;
            }
            let mut contacts: Vec<&LocalContact> = self.contacts.values().collect();
            contacts.sort_by(|a, b| a.name.cmp(&b.name));
            for c in contacts {
                if c.address == addr || ens::skeleton(&c.name) != key {
                    continue;
                }
                out.push(if c.name.to_lowercase() == label {
                    format!(
                        "Your contact {} is {}, but {name} points to {}: not the same address.",
                        c.name,
                        c.address.to_checksum(None),
                        addr.to_checksum(None)
                    )
                } else {
                    format!(
                        "{name} looks like your contact {} ({}). Check it letter by letter.",
                        c.name,
                        short_addr(c.address)
                    )
                });
            }
            for p in &self.ens_payees {
                if p.name != name
                    && p.address != addr
                    && ens::skeleton(ens::registered_label(&p.name)) == key
                {
                    out.push(format!(
                        "{name} looks like {}, which you paid before. Check it letter by letter.",
                        p.name
                    ));
                }
            }
        }
        out
    }

    /// The address the wallet's own lookup found for the ENS name `raw`, or why there is none.
    pub fn ens_address(&self, raw: &str) -> Result<(String, Address), String> {
        let name = ens::normalize(raw)?;
        match self.ens_names.get(&name) {
            Some(EnsLookup::Found { address }) => Ok((name, *address)),
            Some(EnsLookup::NoAddress) => Err(format!("{name} has no address on Sepolia.")),
            Some(EnsLookup::Refused(why)) => Err(why.clone()),
            None => Err(format!("The wallet couldn't look up {name}.")),
        }
    }

    pub fn resolve_contact_by_name(&self, name: &str) -> Option<&LocalContact> {
        let needle = name.trim();
        let matches: Vec<&LocalContact> = self
            .contacts
            .values()
            .filter(|c| c.name.eq_ignore_ascii_case(needle))
            .collect();
        (matches.len() == 1).then(|| matches[0])
    }

    /// Soft safety warnings derived solely from local safety settings and counterparties.
    pub fn safety_warnings(
        &self,
        eth_out_wei: Option<U256>,
        counterparties: &[CounterpartyContext],
    ) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.safety.warn_new_recipient
            && counterparties
                .iter()
                .any(|c| c.kind == RecipientKind::NewAddress)
        {
            warnings.push("New recipient: this address is not in your saved contacts.".to_owned());
        }
        if let (Some(limit), Some(amount)) = (self.safety.warn_above_wei, eth_out_wei)
            && amount > limit
        {
            warnings.push(format!(
                "Amount ({} ETH) is above your warning threshold ({} ETH).",
                format_units(amount, 18),
                format_units(limit, 18)
            ));
        }
        warnings.extend(self.ens_warnings());
        for c in counterparties {
            if let Some(note) = &c.contact_origin_note {
                warnings.push(format!(
                    "{}: {note}",
                    c.contact_name.as_deref().unwrap_or(&c.address)
                ));
            }
        }
        warnings
    }

    pub fn to_review_context(
        &self,
        addrs: &[Address],
        registry: Option<&Registry>,
        extra_notes: Vec<String>,
    ) -> ReviewContext {
        let mut seen = HashSet::new();
        let mut counterparties = Vec::new();
        for &a in addrs {
            if seen.insert(a) {
                counterparties.push(self.counterparty_context(a, registry));
            }
        }
        let mut notes: Vec<String> = counterparties.iter().map(|c| c.summary.clone()).collect();
        notes.extend(extra_notes);
        ReviewContext {
            counterparties,
            notes,
        }
    }
}
