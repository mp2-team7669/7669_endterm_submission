// @pipeline sign
//! Batch payments, the wallet core's side: one transaction paying several recipients, all or nothing.
//!
//! prepare: Rust resolves every recipient itself (the app: saved contacts only, by name, so nothing
//!   the model writes can add a recipient; the terminal: addresses the user typed), turns each amount
//!   into an exact rule (a whole number of base units, or basis points of what's left), and keeps that
//!   record. Node then builds and simulates the transaction from one balance snapshot (tx/batch.ts).
//! sign: Rust decodes the exact bytes and signs only if every payment is what it resolved, with the
//!   amount it works out again from the snapshot (signing::sign_batch). Node checks the signed bytes
//!   again before holding them for broadcast.
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::backend::Backend;
use crate::error::AppError;
use crate::signing::atomic_swap::{self, Terms};
use crate::signing::batch_amounts::{Asset, Rule, Step};
use crate::signing::batch_decode::MAX_CALLS;
use crate::signing::grant::{self, StoredDelegation};
use crate::signing::review::context::LocalContext;
use crate::signing::review::model::{ReviewExpectation, SigningReview};
use crate::signing::review::{ReviewedBatch, cap_review_expiry};
use crate::signing::{BatchApproval, BatchKind};
use crate::storage::Storage;

const NODE_TIMEOUT: Duration = Duration::from_secs(120);
static BATCH_SIGN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Contacts are saved per network; batches pay on Sepolia only.
const SEPOLIA_CAIP2: &str = "eip155:11155111";

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

#[derive(Deserialize)]
struct TokenEntry {
    symbol: String,
    address: Address,
    decimals: u8,
    verified: bool,
}
#[derive(Deserialize)]
struct TokenList {
    tokens: Vec<TokenEntry>,
}
/// Listed tokens (symbol, address, decimals), from the list the swap check and Node use.
static TOKENS: LazyLock<Vec<TokenEntry>> = LazyLock::new(|| {
    serde_json::from_str::<TokenList>(include_str!("../../../../backend/src/swap/sepolia.json"))
        .map(|l| {
            l.tokens
                .into_iter()
                .filter(|t| t.verified && t.address != Address::ZERO)
                .collect()
        })
        .unwrap_or_default()
});

/// One payment as Rust resolved it: who, in what, and how much (exact rule).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Resolved {
    pub to: Address,
    pub step: Step,
}

/// What Rust resolved for a prepared batch, kept until it is signed or expires.
struct Intent {
    wallet: String,
    from: Address,
    payments: Vec<Resolved>,
    expires_at_ms: u64,
    /// What the batch does, as Rust asked Node to prepare it.
    kind: BatchKind,
    /// For the agent's revoke or freeze: what to record for the scheduler to follow once signed.
    revocation: Option<Revocation>,
    /// A stealth batch: each stealth address with the saved contact it was made for.
    stealth_payees: Vec<(Address, Address)>,
}

/// An on-chain revocation (Lane B), recorded when signed (storage `grant_revocations`).
#[derive(Debug, Clone)]
enum Revocation {
    /// Disable these grants (delegation hashes).
    Disable(Vec<[u8; 32]>),
    /// Bump the agent's nonce: every grant.
    Freeze,
}
static INTENTS: LazyLock<Mutex<HashMap<String, Intent>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// "ETH", or a listed token by symbol or address: the asset and its decimals.
fn asset(text: &str) -> Result<(Asset, u8), AppError> {
    if text.eq_ignore_ascii_case("ETH") {
        return Ok((Asset::Eth, 18));
    }
    TOKENS
        .iter()
        .find(|t| {
            t.symbol.eq_ignore_ascii_case(text) || text.parse::<Address>().ok() == Some(t.address)
        })
        .map(|t| (Asset::Token(t.address), t.decimals))
        .ok_or_else(|| refuse(format!("'{text}' isn't a token Paws can send.")))
}

/// A decimal amount as written ("0.01") in base units; more decimals than the asset has is refused,
/// never rounded.
pub(crate) fn units(text: &str, decimals: u8) -> Option<U256> {
    let (whole, frac) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || whole.len() > 40
        || frac.len() > decimals as usize
        || (text.contains('.') && frac.is_empty())
    {
        return None;
    }
    if !whole
        .bytes()
        .chain(frac.bytes())
        .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let digits = format!("{whole}{frac:0<width$}", width = decimals as usize);
    U256::from_str_radix(&digits, 10)
        .ok()
        .filter(|v| !v.is_zero())
}

/// A percentage as written ("70", "12.5") in basis points: at most two decimals, above 0, at most 100.
pub(crate) fn basis_points(text: &str) -> Option<u16> {
    let (whole, frac) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || whole.len() > 3
        || frac.len() > 2
        || (text.contains('.') && frac.is_empty())
    {
        return None;
    }
    if !whole
        .bytes()
        .chain(frac.bytes())
        .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let bp = whole.parse::<u32>().ok()? * 100 + format!("{frac:0<2}").parse::<u32>().ok()?;
    (1..=10_000).contains(&bp).then_some(bp as u16)
}

/// The rule for one payment's `amount`: `{ fixed: "0.01" }` or `{ percent: "70" }` (of what's left).
fn rule(amount: &Value, decimals: u8, i: usize) -> Result<Rule, AppError> {
    let bad = || {
        refuse(format!(
            "Payment {}'s amount must be a plain number, with no more decimals than its token has, or a percentage of what's left.",
            i + 1
        ))
    };
    match (
        amount.get("fixed").and_then(Value::as_str),
        amount.get("percent").and_then(Value::as_str),
    ) {
        (Some(f), None) => units(f, decimals).map(Rule::Fixed).ok_or_else(bad),
        (None, Some(p)) => basis_points(p).map(Rule::PercentBp).ok_or_else(bad),
        _ => Err(bad()),
    }
}

/// The payments in `params`, with each recipient resolved by `recipient`.
fn payments(
    params: &Value,
    mut recipient: impl FnMut(&Value, usize) -> Result<Address, AppError>,
) -> Result<Vec<Resolved>, AppError> {
    let list = params
        .get("payments")
        .and_then(Value::as_array)
        .ok_or_else(|| refuse("'payments' must be a list."))?;
    if list.is_empty() || list.len() > MAX_CALLS {
        return Err(refuse(format!(
            "A batch holds 1 to {MAX_CALLS} payments; split a longer list into several batches."
        )));
    }
    list.iter()
        .enumerate()
        .map(|(i, p)| {
            let (asset, decimals) = asset(p.get("asset").and_then(Value::as_str).unwrap_or("ETH"))?;
            let rule = rule(p.get("amount").unwrap_or(&Value::Null), decimals, i)?;
            Ok(Resolved {
                to: recipient(p.get("recipient").unwrap_or(&Value::Null), i)?,
                step: Step { asset, rule },
            })
        })
        .collect()
}

/// The app: every recipient is a saved Sepolia contact, named, or given by its address. A name that
/// matches no contact or several is refused, as is an address that isn't a saved contact's.
pub(crate) fn resolve_contacts(
    params: &Value,
    contacts: &[(String, Address)],
) -> Result<Vec<Resolved>, AppError> {
    payments(params, |r, i| {
        if let Some(name) = r.get("contact").and_then(Value::as_str) {
            let found: Vec<_> = contacts
                .iter()
                .filter(|(n, _)| n.trim().eq_ignore_ascii_case(name.trim()))
                .collect();
            return match found.as_slice() {
                [(_, a)] => Ok(*a),
                [] => Err(refuse(format!(
                    "Payment {}: there's no saved contact called '{name}'.",
                    i + 1
                ))),
                _ => Err(refuse(format!(
                    "Payment {}: more than one contact is called '{name}'; choose one.",
                    i + 1
                ))),
            };
        }
        let address: Address = r
            .get("address")
            .and_then(Value::as_str)
            .and_then(|a| a.parse().ok())
            .ok_or_else(|| refuse(format!("Payment {} needs a saved contact.", i + 1)))?;
        contacts
            .iter()
            .any(|(_, a)| *a == address)
            .then_some(address)
            .ok_or_else(|| refuse(format!("Payment {}: batches pay saved contacts only; save this address as a contact first.", i + 1)))
    })
}

/// The terminal (no address book): addresses the user typed on the command line.
pub(crate) fn resolve_addresses(params: &Value) -> Result<Vec<Resolved>, AppError> {
    payments(params, |r, i| {
        r.get("address")
            .and_then(Value::as_str)
            .and_then(|a| a.parse().ok())
            .ok_or_else(|| refuse(format!("Payment {} needs an address.", i + 1)))
    })
}

fn asset_text(a: Asset) -> String {
    match a {
        Asset::Eth => "ETH".into(),
        Asset::Token(t) => t.to_checksum(None),
    }
}

/// Node builds and simulates the batch for `payments` (internal.batch.prepare); Rust keeps what it
/// resolved, keyed by the prepared batch's id, until it is signed or expires.
pub(crate) fn prepare_resolved(
    backend: &Backend,
    wallet: &str,
    from: Address,
    payments: Vec<Resolved>,
) -> Result<Value, AppError> {
    prepare_with(backend, wallet, from, payments, Vec::new(), Vec::new())
}

/// `prepare_resolved`, and for a stealth batch the announcements (one per payment, in order) and the
/// contact each stealth address was made for.
pub(crate) fn prepare_with(
    backend: &Backend,
    wallet: &str,
    from: Address,
    payments: Vec<Resolved>,
    announcements: Vec<crate::signing::batch_decode::Announcement>,
    stealth_payees: Vec<(Address, Address)>,
) -> Result<Value, AppError> {
    let mut request = json!({
        "from": from.to_checksum(None),
        "payments": payments.iter().map(|p| json!({
            "to": p.to.to_checksum(None),
            "asset": asset_text(p.step.asset),
            "rule": match p.step.rule {
                Rule::Fixed(v) => json!({ "fixed": v.to_string() }),
                Rule::PercentBp(bp) => json!({ "percentBp": bp }),
            },
        })).collect::<Vec<_>>(),
    });
    let kind = if announcements.is_empty() {
        BatchKind::Payments
    } else {
        request["announcements"] = announcements
            .iter()
            .map(|a| {
                json!({
                    "stealth": a.stealth.to_checksum(None),
                    "ephemeral": format!("0x{}", hex::encode(a.ephemeral)),
                    "viewTag": a.view_tag,
                })
            })
            .collect();
        BatchKind::Stealth(announcements)
    };
    let plan = backend.call_internal("internal.batch.prepare", request, NODE_TIMEOUT)?;
    remember(plan, wallet, from, payments, kind, None, stealth_payees)
}

/// Node prepares undoing `from`'s upgrade (internal.batch.prepareRevoke): a type 4 call to itself
/// whose authorization points at no contract. Signed and broadcast like a batch (batch.sign,
/// batch.broadcast). Allowed from any account, the first included.
pub(crate) fn prepare_revoke(
    backend: &Backend,
    wallet: &str,
    from: Address,
) -> Result<Value, AppError> {
    let plan = backend.call_internal(
        "internal.batch.prepareRevoke",
        json!({ "from": from.to_checksum(None) }),
        NODE_TIMEOUT,
    )?;
    remember(
        plan,
        wallet,
        from,
        Vec::new(),
        BatchKind::Undo,
        None,
        Vec::new(),
    )
}

/// Node prepares the agent's own calls Rust built (internal.batch.prepareCall: simulated, gas proved
/// on verified state); signed and broadcast like a batch, checked byte for byte (BatchKind::Calls).
fn prepare_calls(
    backend: &Backend,
    wallet: &str,
    agent: Address,
    data: Vec<u8>,
    revocation: Revocation,
) -> Result<Value, AppError> {
    let plan = backend.call_internal(
        "internal.batch.prepareCall",
        json!({ "from": agent.to_checksum(None), "data": format!("0x{}", hex::encode(&data)) }),
        NODE_TIMEOUT,
    )?;
    remember(
        plan,
        wallet,
        agent,
        Vec::new(),
        BatchKind::Calls(data),
        Some(revocation),
        Vec::new(),
    )
}

/// Keep the user request in Rust before asking Node to build any swap calldata. From the agent
/// account, a swap that sells a listed token is atomic (approve, swap, clear in one transaction);
/// selling ETH, or any swap from another account, is a normal swap (`None`).
pub(crate) async fn prepare_swap(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Option<Value>, AppError> {
    let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or("");
    let requested = text("execution") == "atomic";
    let listed = |symbol: &str| {
        TOKENS
            .iter()
            .find(|t| t.symbol.eq_ignore_ascii_case(symbol))
    };
    let Some(token_in) = listed(text("tokenIn")) else {
        return if requested {
            Err(refuse("An atomic swap sells a listed token, never ETH."))
        } else {
            Ok(None)
        };
    };
    let token_out = if text("tokenOut").eq_ignore_ascii_case("ETH") {
        Address::ZERO
    } else {
        listed(text("tokenOut"))
            .map(|t| t.address)
            .ok_or_else(|| refuse("PAWS swaps only listed tokens."))?
    };
    // WETH -> ETH is an unwrap, not a router swap: the normal path (weth9 withdraw) handles it.
    if token_in.address == atomic_swap::WETH && token_out == Address::ZERO {
        return if requested {
            Err(refuse(
                "Unwrapping WETH is a normal swap, not an atomic one.",
            ))
        } else {
            Ok(None)
        };
    }
    let wallet = signing_wallet(text("wallet"))?;
    let from: Address = text("from")
        .parse()
        .map_err(|_| refuse("Invalid swap account."))?;
    let agent = match super::wallet::agent_account(storage, &wallet).await {
        Ok(agent) => agent,
        Err(_) if !requested => return Ok(None),
        Err(error) => return Err(error),
    };
    if from != agent {
        return if requested {
            Err(refuse(
                "Select and fund your agent account for this swap, then try again.",
            ))
        } else {
            Ok(None)
        };
    }
    let amount_in = units(text("amountIn"), token_in.decimals).ok_or_else(|| {
        refuse(format!(
            "Enter a positive {} amount with at most {} decimals.",
            token_in.symbol, token_in.decimals
        ))
    })?;
    let slippage = params
        .get("slippageBps")
        .and_then(Value::as_u64)
        .filter(|value| (1..=100).contains(value))
        .ok_or_else(|| refuse("Swap slippage must be between 1 and 100 bps."))?;
    let requested_terms = Terms {
        token_in: token_in.address,
        token_out,
        amount_in,
        min_out: U256::ZERO,
    };
    atomic_swap::check_terms(&requested_terms).map_err(refuse)?;
    let policy = super::signing::read_wallet_policy(storage, &wallet).await?;
    crate::signing::check_atomic_swap_policy(&policy, &requested_terms).map_err(refuse)?;
    let plan = backend.call_internal("internal.batch.prepareSwap", params.clone(), NODE_TIMEOUT)?;
    let quote = &plan["quote"];
    let raw = |field: &str| {
        quote[field]
            .as_str()
            .and_then(|value| U256::from_str_radix(value, 10).ok())
    };
    let min_out = raw("amountOutRaw")
        .and_then(|out| out.checked_mul(U256::from(10_000 - slippage)))
        .map(|out| out / U256::from(10_000))
        .filter(|out| !out.is_zero() && Some(*out) == raw("minimumAmountOutRaw"))
        .ok_or_else(|| refuse("The verified quote has an invalid minimum output."))?;
    let token = |field: &str| {
        quote[field]["address"]
            .as_str()
            .and_then(|value| value.parse::<Address>().ok())
    };
    if raw("amountInRaw") != Some(amount_in)
        || quote["slippageBps"].as_u64() != Some(slippage)
        || token("tokenIn") != Some(token_in.address)
        || token("tokenOut") != Some(token_out)
    {
        return Err(refuse(
            "The prepared swap does not match the requested amount or slippage.",
        ));
    }
    remember(
        plan,
        &wallet,
        from,
        Vec::new(),
        BatchKind::Swap(Terms {
            min_out,
            ..requested_terms
        }),
        None,
        Vec::new(),
    )
    .map(Some)
}

/// Revoking a schedule on chain: one transaction from the agent disabling every grant of it that
/// the scheduler already stopped using (cancelled or revoked here first) and that could still pay.
/// Then batch.sign and batch.broadcast; the scheduler marks them disabled once confirmed.
pub(crate) async fn prepare_grant_revocation(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    schedule_id: &str,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(wallet)?;
    let (owner, rows) = storage
        .revocable_grants(schedule_id, crate::scheduler::now_ms())
        .await?
        .ok_or_else(|| refuse("No schedule with that id."))?;
    if owner != wallet {
        return Err(refuse("This schedule belongs to another wallet."));
    }
    let agent = super::wallet::agent_address(storage, &wallet, false).await?;
    let grants = rows
        .iter()
        .map(|r| {
            let g: StoredDelegation = serde_json::from_str(&r.delegation)
                .map_err(|_| refuse("A stored grant is damaged."))?;
            if grant::delegation_hash(&g.delegation()).0 != r.delegation_hash {
                return Err(refuse("A stored grant is damaged."));
            }
            Ok(g)
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    let data = grant::disable_calldata(agent, &grants).map_err(refuse)?;
    let hashes = rows.iter().map(|r| r.delegation_hash).collect();
    let mut plan = prepare_calls(backend, &wallet, agent, data, Revocation::Disable(hashes))?;
    plan["grants"] = json!(grants.len());
    Ok(plan)
}

/// Payments the session key's gas float covers per schedule, each at its schedule's fee cap.
pub(crate) const FLOAT_PAYMENTS: u32 = 3;

/// The session key's gas float (Lane B): if it holds less than the next few payments of every active
/// schedule could cost at their fee caps, the agent pays it the difference in one batch, which also
/// upgrades the agent (EIP-7702) the first time. The amount and the session key are Rust's own; then
/// batch.sign and batch.broadcast. `{ "needed": false }` when it already holds enough.
pub(crate) async fn prepare_gas_float(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(wallet)?;
    let (session, _) = storage
        .session_key(&wallet)
        .await?
        .ok_or_else(|| refuse("This wallet has no scheduled payments yet."))?;
    let session = Address::from(session);
    let target = U256::from(storage.session_gas_target(&wallet, FLOAT_PAYMENTS).await?);
    // A display read (it may be the RPC's unproven answer): the top-up is never more than `target`.
    let balance: U256 = backend
        .call_internal(
            "internal.network.read",
            json!({ "operation": "balance", "account": session.to_checksum(None), "block": "latest" }),
            NODE_TIMEOUT,
        )?
        .as_str()
        .and_then(|h| U256::from_str_radix(h.trim_start_matches("0x"), 16).ok())
        .ok_or_else(|| refuse("The session key's balance couldn't be read."))?;
    let status = json!({
        "session": session.to_checksum(None),
        "balanceWei": balance.to_string(),
        "targetWei": target.to_string(),
    });
    if balance >= target {
        let mut done = status;
        done["needed"] = json!(false);
        return Ok(done);
    }
    let agent = super::wallet::agent_address(storage, &wallet, false).await?;
    let top_up = Resolved {
        to: session,
        step: Step {
            asset: Asset::Eth,
            rule: Rule::Fixed(target - balance),
        },
    };
    let mut plan = prepare_resolved(backend, &wallet, agent, vec![top_up])?;
    plan["needed"] = json!(true);
    if let (Some(p), Some(s)) = (plan.as_object_mut(), status.as_object()) {
        p.extend(s.clone());
    }
    Ok(plan)
}

/// "Freeze everything": the agent bumps its nonce at the DelegationManager, after which no grant of
/// the wallet can pay. Signing it stops every schedule here at once; batch.broadcast sends it.
pub(crate) async fn prepare_freeze(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(wallet)?;
    let agent = super::wallet::agent_address(storage, &wallet, false).await?;
    prepare_calls(
        backend,
        &wallet,
        agent,
        grant::freeze_calldata(),
        Revocation::Freeze,
    )
}

/// Keeps what Rust asked for, keyed by the prepared id, until it is signed or expires.
fn remember(
    plan: Value,
    wallet: &str,
    from: Address,
    payments: Vec<Resolved>,
    kind: BatchKind,
    revocation: Option<Revocation>,
    stealth_payees: Vec<(Address, Address)>,
) -> Result<Value, AppError> {
    let id = plan
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| refuse("The prepared batch is malformed."))?
        .to_owned();
    let expires_at_ms = plan
        .get("expiresAt")
        .and_then(Value::as_f64)
        .ok_or_else(|| refuse("The prepared batch is malformed."))? as u64;
    let now = crate::scheduler::now_ms() as u64;
    let mut intents = INTENTS.lock().unwrap_or_else(|e| e.into_inner());
    intents.retain(|_, i| i.expires_at_ms >= now);
    intents.insert(
        id,
        Intent {
            wallet: wallet.to_owned(),
            from,
            payments,
            expires_at_ms,
            kind,
            revocation,
            stealth_payees,
        },
    );
    Ok(plan)
}

fn balances(snapshot: &Value) -> Result<BTreeMap<Asset, U256>, AppError> {
    let bad = || refuse("The batch's balance snapshot is malformed.");
    snapshot
        .get("balances")
        .and_then(Value::as_object)
        .ok_or_else(bad)?
        .iter()
        .map(|(k, v)| {
            let asset = if k == "ETH" {
                Asset::Eth
            } else {
                Asset::Token(k.parse().map_err(|_| bad())?)
            };
            Ok((
                asset,
                v.as_str().and_then(|s| s.parse().ok()).ok_or_else(bad)?,
            ))
        })
        .collect()
}

/// Fetches the prepared batch's unsigned bytes once, decodes and checks every call, stores the
/// signable batch under its digest for 2 minutes, and returns `SigningReview`.
pub(crate) async fn review_inner(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let review = build_review(backend, storage, wallet, id, expected).await?;
    crate::commands::signing::record_review(storage, wallet, &review).await;
    Ok(review)
}

async fn build_review(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let wallet = signing_wallet(wallet)?;
    let (from, payments, kind, revocation, stealth_payees) = {
        let intents = INTENTS.lock().unwrap_or_else(|e| e.into_inner());
        let intent = intents.get(id).ok_or_else(|| {
            refuse("This batch isn't prepared, or its approval expired. Prepare it again.")
        })?;
        if intent.wallet != wallet {
            return Err(refuse("This batch was prepared for another wallet."));
        }
        (
            intent.from,
            intent.payments.clone(),
            intent.kind.clone(),
            intent.revocation.clone(),
            intent.stealth_payees.clone(),
        )
    };
    let info =
        backend.call_internal("internal.batch.unsigned", json!({ "id": id }), NODE_TIMEOUT)?;
    let bad = || refuse("The prepared batch is malformed.");
    let unsigned = info
        .get("unsigned")
        .and_then(Value::as_str)
        .ok_or_else(bad)?;
    if info
        .get("from")
        .and_then(Value::as_str)
        .and_then(|f| f.parse::<Address>().ok())
        != Some(from)
    {
        return Err(refuse("The prepared batch is for another account."));
    }
    let now = crate::scheduler::now_ms() as u64;
    let upstream_exp = info
        .get("expiresAt")
        .and_then(Value::as_f64)
        .ok_or_else(bad)? as u64;
    let expires_at_ms = cap_review_expiry(now, upstream_exp);
    let approval = BatchApproval {
        unsigned: hex::decode(unsigned.trim_start_matches("0x")).map_err(|_| bad())?,
        digest: info
            .get("approvalId")
            .and_then(Value::as_str)
            .and_then(|d| d.parse::<B256>().ok())
            .ok_or_else(bad)?,
        from,
        expires_at_ms,
        payments: payments.iter().map(|p| (p.to, p.step)).collect(),
        balances: balances(info.get("snapshot").ok_or_else(bad)?)?,
        kind,
    };

    let policy = super::signing::read_wallet_policy(storage, &wallet).await?;
    let mut counterparties = vec![from];
    for p in &payments {
        counterparties.push(p.to);
    }
    counterparties.extend(stealth_payees.iter().map(|(_, contact)| *contact));
    let mut ctx = LocalContext::load(storage, &wallet, &counterparties).await;
    ctx.stealth_payees = stealth_payees.into_iter().collect();
    let review =
        crate::signing::review::review_batch_tx(&approval, &policy, &ctx, expected.as_ref())
            .map_err(refuse)?;

    if review.signable {
        let (revocation_freeze, revocation_disable) = match revocation {
            Some(Revocation::Freeze) => (true, None),
            Some(Revocation::Disable(grants)) => (false, Some(grants)),
            None => (false, None),
        };
        crate::signing::review::global_store().store_batch(
            ReviewedBatch {
                wallet,
                id: id.to_owned(),
                approval,
                revocation_freeze,
                revocation_disable,
            },
            now,
        );
    }
    Ok(review)
}

#[tauri::command]
#[specta::specta]
pub async fn review_batch(
    backend: tauri::State<'_, Backend>,
    storage: tauri::State<'_, Storage>,
    wallet: String,
    id: String,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    review_inner(&backend, &storage, &wallet, &id, expected).await
}

/// Signs ONLY the reviewed batch stored under `digest` with `pin`, and hands the signed bytes to Node.
pub(crate) async fn sign(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    id: &str,
    digest_hex: &str,
    pin: Zeroizing<String>,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(wallet)?;
    let digest: B256 = digest_hex
        .trim()
        .parse()
        .map_err(|_| refuse("'digest' must be a 32-byte hex hash."))?;
    let _sign = BATCH_SIGN.lock().await;
    let store = crate::signing::review::global_store();
    let entry = store
        .get_batch(digest, crate::scheduler::now_ms() as u64)
        .map_err(refuse)?;
    if entry.wallet != wallet || entry.id != id {
        return Err(refuse(
            "This review does not match the batch or wallet being signed.",
        ));
    }
    let from = entry.approval.from;
    let swap = match entry.approval.kind {
        BatchKind::Swap(terms) => Some(terms),
        _ => None,
    };
    let raw = super::signing::sign_batch_with(storage, &wallet, pin, entry.approval).await?;
    store.consume(digest);
    INTENTS.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    let answer = backend.call_internal(
        "internal.batch.attachSigned",
        json!({ "id": id, "raw": format!("0x{}", hex::encode(&raw)) }),
        NODE_TIMEOUT,
    )?;
    if let Some(terms) = swap {
        let hash = alloy_primitives::keccak256(&raw);
        if answer["hash"].as_str().and_then(|h| h.parse::<B256>().ok()) != Some(hash) {
            return Err(refuse("The signed swap's hash doesn't match."));
        }
        let token_out = crate::signing::policy_check::sepolia_token_meta(terms.token_out)
            .map_or_else(|| "ETH".to_owned(), |meta| meta.symbol);
        let request = json!({
            "hash": hash.to_string(),
            "from": from.to_checksum(None),
            "tokenOut": token_out,
            "minimumAmountOutRaw": terms.min_out.to_string(),
        });
        storage
            .set(&format!("atomic_swap:{hash}"), &request.to_string())
            .await?;
    }
    // A revoke or freeze is recorded before anything can broadcast it (batch.broadcast comes after
    // this answer), so the scheduler follows it by hash.
    if entry.revocation_freeze || entry.revocation_disable.is_some() {
        let hash = alloy_primitives::keccak256(&raw);
        let nonce = answer
            .get("nonce")
            .and_then(Value::as_u64)
            .ok_or_else(|| refuse("The signed revocation's nonce is missing."))?;
        if answer
            .get("hash")
            .and_then(Value::as_str)
            .and_then(|h| h.parse::<B256>().ok())
            != Some(hash)
        {
            return Err(refuse("The signed revocation's hash doesn't match."));
        }
        let freeze = entry.revocation_freeze;
        let grants = entry.revocation_disable.unwrap_or_default();
        storage
            .insert_revocation(
                hash.0,
                &wallet,
                freeze,
                from.into_array(),
                nonce,
                &grants,
                crate::scheduler::now_ms(),
            )
            .await?;
    }
    Ok(answer)
}

/// Recover proof terms from the encrypted profile for its tracked swap, including after restart.
pub(crate) async fn atomic_status(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let hash = params["hash"]
        .as_str()
        .and_then(|h| h.parse::<B256>().ok())
        .ok_or_else(|| refuse("Invalid swap hash."))?;
    let Some(saved) = storage.get(&format!("atomic_swap:{hash}")).await? else {
        return Ok(Value::Null);
    };
    let request: Value = serde_json::from_str(&saved).map_err(refuse)?;
    let from = request["from"]
        .as_str()
        .and_then(|a| a.parse::<Address>().ok())
        .ok_or_else(|| refuse("The saved swap account is invalid."))?;
    if !storage
        .tracks_transaction(SEPOLIA_CAIP2, from.into_array(), hash.0)
        .await?
    {
        return Ok(Value::Null);
    }
    backend.call("swap.atomicStatus", request).await
}

fn signing_wallet(wallet: &str) -> Result<String, AppError> {
    super::signing::wallet_name(wallet).map(str::to_owned)
}

/// Saved contacts on Sepolia, for resolving the app's batch recipients.
pub(crate) async fn sepolia_contacts(
    storage: &Storage,
) -> Result<Vec<(String, Address)>, AppError> {
    Ok(storage
        .list_contacts()
        .await
        .map_err(refuse)?
        .into_iter()
        .filter(|c| c.chain_id == SEPOLIA_CAIP2)
        .filter_map(|c| c.address.parse().ok().map(|a| (c.name, a)))
        .collect())
}

/// The app's `batch.revoke`: `{ wallet, from }`, undo `from`'s upgrade; then batch.sign and
/// batch.broadcast as for a batch.
pub(crate) async fn revoke_app(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(params.get("wallet").and_then(Value::as_str).unwrap_or(""))?;
    super::wallet::check_sender(storage, params).await?;
    let from: Address = params
        .get("from")
        .and_then(Value::as_str)
        .and_then(|f| f.parse().ok())
        .ok_or_else(|| refuse("'from' must be an address."))?;
    prepare_revoke(backend, &wallet, from)
}

/// The app's `batch.prepare`: `{ wallet, payments: [{ recipient: { contact } | { address },
/// asset, amount: { fixed } | { percent } }], stealth? }`, recipients from the saved contacts only. Paid
/// from the wallet's agent account, chosen here (wallet::agent_account), never by the caller. With
/// `stealth: true`, each payment goes to a fresh stealth address of its contact, read from the registry
/// (commands/stealth.rs); a contact without one is refused.
pub(crate) async fn prepare_app(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let wallet = signing_wallet(params.get("wallet").and_then(Value::as_str).unwrap_or(""))?;
    let from = super::wallet::agent_account(storage, &wallet).await?;
    let resolved = resolve_contacts(params, &sepolia_contacts(storage).await?)?;
    if params.get("stealth").and_then(Value::as_bool) == Some(true) {
        let s = super::stealth::to_stealth(backend, resolved)?;
        return prepare_with(
            backend,
            &wallet,
            from,
            s.payments,
            s.announcements,
            s.payees,
        );
    }
    prepare_resolved(backend, &wallet, from, resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;

    const BOB: Address = address!("b0b0000000000000000000000000000000000002");
    const EVE: Address = address!("e7e0000000000000000000000000000000000003");
    const USDC: Address = address!("1c7d4b196cb0c7b01d743fbc6116a902379c7238");

    fn contacts() -> Vec<(String, Address)> {
        vec![("Bob".into(), BOB), ("Eve".into(), EVE)]
    }

    #[test]
    fn amounts_as_written_become_exact_rules_and_extra_precision_is_refused() {
        assert_eq!(
            units("0.01", 18),
            Some(U256::from(10_000_000_000_000_000u64))
        );
        assert_eq!(units("5", 6), Some(U256::from(5_000_000u64)));
        assert_eq!(units("1.5", 6), Some(U256::from(1_500_000u64)));
        for bad in ["0.0000001", "0", "", ".5", "5.", "1e3", "-1", "0x10", "1,5"] {
            assert_eq!(units(bad, 6), None, "{bad}");
        }
        assert_eq!(basis_points("70"), Some(7000));
        assert_eq!(basis_points("12.5"), Some(1250));
        for bad in ["0", "100.01", "33.333", "101", "", "70%"] {
            assert_eq!(basis_points(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_app_pays_saved_contacts_only_resolved_here() {
        let params = json!({ "payments": [
            { "recipient": { "contact": "bob" }, "asset": "ETH", "amount": { "fixed": "0.01" } },
            { "recipient": { "contact": "Eve" }, "asset": "usdc", "amount": { "percent": "70" } },
        ]});
        assert_eq!(
            resolve_contacts(&params, &contacts()).unwrap(),
            vec![
                Resolved {
                    to: BOB,
                    step: Step {
                        asset: Asset::Eth,
                        rule: Rule::Fixed(U256::from(10_000_000_000_000_000u64))
                    }
                },
                Resolved {
                    to: EVE,
                    step: Step {
                        asset: Asset::Token(USDC),
                        rule: Rule::PercentBp(7000)
                    }
                },
            ]
        );
    }

    #[test]
    fn an_address_the_model_wrote_is_refused_unless_it_is_a_saved_contact() {
        let stranger = json!({ "payments": [{ "recipient": { "address": "0xd00d00000000000000000000000000000000dead" }, "amount": { "fixed": "1" } }] });
        assert!(resolve_contacts(&stranger, &contacts()).is_err());
        let saved = json!({ "payments": [{ "recipient": { "address": BOB.to_checksum(None) }, "amount": { "fixed": "1" } }] });
        assert_eq!(resolve_contacts(&saved, &contacts()).unwrap()[0].to, BOB);
    }

    #[test]
    fn unknown_or_ambiguous_names_and_unknown_tokens_are_refused() {
        let unknown = json!({ "payments": [{ "recipient": { "contact": "Mallory" }, "amount": { "fixed": "1" } }] });
        assert!(resolve_contacts(&unknown, &contacts()).is_err());
        let twice = vec![("Bob".into(), BOB), ("bob".into(), EVE)];
        let bob = json!({ "payments": [{ "recipient": { "contact": "Bob" }, "amount": { "fixed": "1" } }] });
        assert!(resolve_contacts(&bob, &twice).is_err());
        let junk = json!({ "payments": [{ "recipient": { "contact": "Bob" }, "asset": "PEPE", "amount": { "fixed": "1" } }] });
        assert!(resolve_contacts(&junk, &contacts()).is_err());
    }

    #[test]
    fn a_batch_holds_1_to_50_payments() {
        assert!(resolve_contacts(&json!({ "payments": [] }), &contacts()).is_err());
        let one = json!({ "recipient": { "contact": "Bob" }, "amount": { "fixed": "1" } });
        assert!(
            resolve_contacts(&json!({ "payments": vec![one.clone(); 50] }), &contacts()).is_ok()
        );
        assert!(resolve_contacts(&json!({ "payments": vec![one; 51] }), &contacts()).is_err());
    }
}
