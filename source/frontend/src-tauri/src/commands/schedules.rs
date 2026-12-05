//! Scheduled-payment commands (native ETH on Sepolia only, in this version).
//!
//! Inputs are typed and validated here before anything reaches Node. Responses never include
//! key files, wallet files, private keys, PINs or raw transactions.
//! Wei amounts are decimal strings; times are Unix milliseconds (numbers, like TrackedTransaction).
//! The frontend owns no timers and no signing authority: the native scheduler does the work.
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use alloy_primitives::{Address, B256, U256};

use crate::commands::backend::Backend;
use crate::commands::signing;
use crate::error::AppError;
use crate::scheduler::{self, Bridge, Scheduler, SchedulerStatus, addr20, now_ms};
use crate::signing::policy_check;
use crate::signing::review::context::LocalContext;
use crate::signing::review::model::{ReviewExpectation, SigningReview};
use crate::signing::review::{ReviewedSchedule, ReviewedScheduleInput, schedule_bundle_digest};
use crate::signing::{APPROVAL_TTL_MS, grant::Delegation};
use crate::storage::schedules::{
    self as sch, NewSchedule, OccurrenceView, Recurrence, ScheduleView,
};
use crate::storage::{Storage, StorageError};

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;
/// Longest authorization a schedule can be created with.
pub const MAX_VALIDITY_MS: i64 = 366 * DAY_MS;
/// Longest grace window for a one-time payment.
pub const MAX_ONCE_GRACE_MS: i64 = 7 * DAY_MS;
/// Highest fee cap one scheduled payment may have (0.02 ETH), whatever the caller asks for: it bounds
/// the gas a hostile backend or RPC could make the session key pay per payment. A grant redemption
/// costs up to ~350,000 gas (measured, research/scopes/21-lane-b-plan.md), so this allows about
/// 19 gwei per gas at the callers' 3x headroom.
pub const MAX_FEE_CAP_WEI: u128 = 20_000_000_000_000_000;

/// What the owner asks for. Every limit is explicit; there are no defaults for grace or limits.
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateScheduleInput {
    /// Protected wallet name (the PIN below must unlock it).
    pub wallet: String,
    /// Sending account (0x address) of that wallet.
    pub account: String,
    /// Must be "eip155:11155111" (Sepolia).
    pub chain_id: String,
    pub recipient: String,
    /// Each payment, in wei (decimal string).
    pub amount_wei: String,
    pub recurrence: Recurrence,
    /// Local wall-clock start, "YYYY-MM-DDTHH:MM", in `timezone`.
    pub start_local: String,
    /// IANA time zone, e.g. "Europe/Berlin".
    pub timezone: String,
    /// Required: how long after its time a payment may still start. Shorter than one period.
    pub grace_ms: f64,
    /// Highest single payment the delegated key may sign (wei). At least `amount_wei`.
    pub max_amount_wei: String,
    /// Optional cap on everything this schedule may spend (wei).
    pub max_total_wei: Option<String>,
    /// Optional cap on the number of payments.
    pub max_payments: Option<u32>,
    /// Highest worst-case fee (gas x maxFeePerGas) per payment (wei).
    pub fee_cap_wei: String,
    /// When the authorization (policy and key) expires, Unix ms. At most 366 days ahead.
    pub valid_until: f64,
    pub label: Option<String>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::Internal(message.into())
}

fn internal(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

fn wei(value: &str, name: &str) -> Result<u128, AppError> {
    sch::parse_wei(value).ok_or_else(|| {
        invalid(format!(
            "{name} must be a whole number of wei, as a decimal string."
        ))
    })
}

fn whole_ms(value: f64, name: &str) -> Result<i64, AppError> {
    if !value.is_finite() || value.fract() != 0.0 || value < 0.0 || value > 9_007_199_254_740_991.0
    {
        return Err(invalid(format!(
            "{name} must be a whole number of milliseconds."
        )));
    }
    Ok(value as i64)
}

pub(crate) fn id_param(id: &str) -> Result<&str, AppError> {
    if id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        Ok(id)
    } else {
        Err(invalid("Unknown id."))
    }
}

/// A wallet PIN is exactly four ASCII digits; anything else (an API token, a passphrase) is refused.
pub(crate) fn valid_pin(pin: &str) -> bool {
    pin.len() == 4 && pin.bytes().all(|b| b.is_ascii_digit())
}

/// Validated input, ready to authorize.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Validated {
    pub wallet: String,
    pub account: [u8; 20],
    pub recipient: [u8; 20],
    pub label: Option<String>,
    pub amount_wei: u128,
    pub max_amount_wei: u128,
    pub max_total_wei: Option<u128>,
    pub max_payments: Option<u32>,
    pub fee_cap_wei: u128,
    pub valid_until: i64,
    pub recurrence: Recurrence,
    pub start_local: String,
    pub timezone: String,
    pub anchor_day: u8,
    pub grace_ms: i64,
}

pub(crate) fn validate(input: &CreateScheduleInput, now: i64) -> Result<Validated, AppError> {
    let name_ok = (1..=64).contains(&input.wallet.len())
        && input
            .wallet
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
    if !name_ok {
        return Err(invalid(
            "Wallet name must be 1-64 letters, digits, '-', '_' or '.'.",
        ));
    }
    if input.chain_id != sch::SEPOLIA {
        return Err(invalid(
            "Scheduled payments support Sepolia (eip155:11155111) only in this version.",
        ));
    }
    let account = addr20(&input.account).ok_or_else(|| invalid("Account must be a 0x address."))?;
    let recipient =
        addr20(&input.recipient).ok_or_else(|| invalid("Recipient must be a 0x address."))?;
    if recipient == [0; 20] {
        return Err(invalid(
            "Recipient is the zero address; ETH sent there is lost.",
        ));
    }
    let amount = wei(&input.amount_wei, "amountWei")?;
    let max_amount = wei(&input.max_amount_wei, "maxAmountWei")?;
    let fee_cap = wei(&input.fee_cap_wei, "feeCapWei")?;
    let max_total = input
        .max_total_wei
        .as_deref()
        .map(|v| wei(v, "maxTotalWei"))
        .transpose()?;
    if amount == 0 || max_amount == 0 || fee_cap == 0 || max_total == Some(0) {
        return Err(invalid("Amounts and limits must be greater than zero."));
    }
    if amount > max_amount {
        return Err(invalid("amountWei is above maxAmountWei."));
    }
    if fee_cap > MAX_FEE_CAP_WEI {
        return Err(invalid(
            "The fee cap is above 0.02 ETH per payment. Network fees are unusually high: try again later.",
        ));
    }
    if max_total.is_some_and(|t| t < amount) {
        return Err(invalid("maxTotalWei is below a single payment."));
    }
    if input.max_payments == Some(0) {
        return Err(invalid("maxPayments must be at least 1."));
    }
    let grace = whole_ms(input.grace_ms, "graceMs")?;
    let min_grace = match input.recurrence.min_period_ms() {
        Some(period) if period < 2 * MINUTE_MS => 10_000,
        _ => MINUTE_MS,
    };
    if grace < min_grace {
        return Err(invalid(format!(
            "graceMs is required and must be at least {} seconds.",
            min_grace / 1000
        )));
    }
    match input.recurrence.min_period_ms() {
        Some(period) if grace >= period => {
            return Err(invalid(format!(
                "graceMs must be shorter than one {} period ({period} ms).",
                input.recurrence.as_str()
            )));
        }
        None if grace > MAX_ONCE_GRACE_MS => {
            return Err(invalid(
                "graceMs for a one-time payment must be at most 7 days.",
            ));
        }
        _ => {}
    }
    let valid_until = whole_ms(input.valid_until, "validUntil")?;
    if valid_until <= now || valid_until > now + MAX_VALIDITY_MS {
        return Err(invalid(
            "validUntil must be in the future and at most 366 days ahead.",
        ));
    }
    let s = input.start_local.as_bytes();
    let start_ok = s.len() == 16
        && s.iter().enumerate().all(|(i, b)| match i {
            4 | 7 => *b == b'-',
            10 => *b == b'T',
            13 => *b == b':',
            _ => b.is_ascii_digit(),
        });
    if !start_ok {
        return Err(invalid("startLocal must look like 2026-12-01T09:00."));
    }
    let anchor_day: u8 = input.start_local[8..10]
        .parse()
        .map_err(|_| invalid("startLocal has an invalid day."))?;
    if !(1..=31).contains(&anchor_day) {
        return Err(invalid("startLocal has an invalid day."));
    }
    let tz = input.timezone.as_bytes();
    let tz_ok = (1..=64).contains(&tz.len())
        && tz[0].is_ascii_alphabetic()
        && tz
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"_+-/".contains(b));
    if !tz_ok {
        return Err(invalid(
            "timezone must be an IANA name such as Europe/Berlin.",
        ));
    }
    let label = match input.label.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(l) if l.chars().count() <= 64 && !l.chars().any(char::is_control) => {
            Some(l.to_owned())
        }
        Some(_) => {
            return Err(invalid(
                "label must be at most 64 characters, without control characters.",
            ));
        }
    };
    Ok(Validated {
        wallet: input.wallet.clone(),
        account,
        recipient,
        label,
        amount_wei: amount,
        max_amount_wei: max_amount,
        max_total_wei: max_total,
        max_payments: input.max_payments,
        fee_cap_wei: fee_cap,
        valid_until,
        recurrence: input.recurrence,
        start_local: input.start_local.clone(),
        timezone: input.timezone.clone(),
        anchor_day,
        grace_ms: grace,
    })
}

fn rule_params(v: &Validated) -> Value {
    let mut rule = json!({
        "recurrence": v.recurrence.as_str().as_ref(),
        "startLocal": v.start_local,
        "timezone": v.timezone,
        "fromIndex": 0,
        "count": 1,
        "notAfter": v.valid_until,
    });
    if v.recurrence == Recurrence::Monthly {
        rule["anchorDay"] = json!(v.anchor_day);
    }
    rule
}

/// The first occurrence's instant, computed with Intl in the IANA zone (validates start and zone
/// too). Shared by `create_with` and the terminal's preview, so both show the same time.
pub(crate) fn first_run_at(bridge: &dyn Bridge, v: &Validated, now: i64) -> Result<i64, AppError> {
    let first = bridge.call("internal.schedule.next", rule_params(v))?;
    let at = first
        .as_array()
        .and_then(|a| a.first())
        .and_then(|o| o.get("at"))
        .and_then(Value::as_i64)
        .ok_or_else(|| invalid("The first payment would come after the authorization ends."))?;
    if at <= now {
        return Err(invalid("The first payment must be in the future."));
    }
    Ok(at)
}

/// Most grants one schedule gets: one per payment. Revoking a schedule disables all of its unused
/// grants in one transaction, which carries at most ~60 (a transaction is at most 128 KiB, each grant
/// ~2 KB; signing/grant.rs MAX_CALL_DATA). 55 covers weekly payments for a year, monthly ones for
/// any length, and daily ones for 55 days. A custom "every N minutes" schedule with more payments
/// gets one period grant instead; other schedules with more are refused.
pub(crate) const MAX_GRANTS: usize = 55;

/// How long before a payment's time its grant becomes usable on chain. The redemption is simulated
/// on the verified head (up to ~60 s old, plus a block) before it is signed; a grant that opened only
/// at the payment's time would fail that check and wait for a retry. The scheduler never pays before
/// the payment's time; a stolen session key could pay at most this much earlier, nothing more.
pub(crate) const GRANT_LEAD_S: u64 = 120;

/// The schedule's payment times (index, Unix ms) up to its end, at most `limit`, checked: in order,
/// in the future, before the authorization ends, the first one where the preview said.
fn occurrences(
    bridge: &dyn Bridge,
    v: &Validated,
    first_run_at: i64,
    now: i64,
    limit: usize,
) -> Result<Vec<(u32, i64)>, AppError> {
    let mut rule = rule_params(v);
    rule["count"] = json!(limit);
    let list = bridge.call("internal.schedule.next", rule)?;
    let bad = || invalid("The schedule's payment times couldn't be worked out.");
    let out: Vec<(u32, i64)> = list
        .as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|o| {
            Some((
                u32::try_from(o.get("index")?.as_u64()?).ok()?,
                o.get("at")?.as_i64()?,
            ))
        })
        .collect::<Option<_>>()
        .ok_or_else(bad)?;
    let ordered = out
        .iter()
        .enumerate()
        .all(|(i, (index, at))| *index as usize == i && *at > now && *at <= v.valid_until)
        && out.windows(2).all(|w| w[0].1 < w[1].1);
    if out.first().map(|o| o.1) != Some(first_run_at) || !ordered {
        return Err(bad());
    }
    Ok(out)
}

/// A distinct salt per grant (the same terms twice would otherwise hash the same).
fn salt(authorization_id: &str, part: &str) -> U256 {
    U256::from_be_bytes(alloy_primitives::keccak256(format!("{authorization_id}:{part}")).0)
}

fn fingerprint(v: &Validated) -> ReviewedScheduleInput {
    ReviewedScheduleInput {
        wallet: v.wallet.clone(),
        account: v.account,
        chain_id: sch::SEPOLIA.to_owned(),
        recipient: v.recipient,
        amount_wei: v.amount_wei,
        max_amount_wei: v.max_amount_wei,
        max_total_wei: v.max_total_wei,
        max_payments: v.max_payments.map(u64::from),
        fee_cap_wei: v.fee_cap_wei,
        valid_until: v.valid_until,
        recurrence_key: v.recurrence.as_str().into_owned(),
        start_local: v.start_local.clone(),
        timezone: v.timezone.clone(),
        anchor_day: v.anchor_day,
        grace_ms: v.grace_ms,
        label: v.label.clone(),
    }
}

fn cadence_label(v: &Validated) -> String {
    match v.recurrence {
        Recurrence::Once => "once".to_owned(),
        Recurrence::Daily => "daily".to_owned(),
        Recurrence::Weekly => "weekly".to_owned(),
        Recurrence::Monthly => "monthly".to_owned(),
        Recurrence::Custom(mins) => format!("every {mins} minutes"),
    }
}

/// Plans a schedule once, constructs its exact EIP-712 `Delegation` grants and kill-switch,
/// decodes their caveats into `SigningReview`, caches the exact unsigned delegations by digest for
/// 2 minutes if signable, and returns `SigningReview`.
pub(crate) fn review_schedule_with(
    storage: &Storage,
    bridge: &dyn Bridge,
    v: &Validated,
    expected: Option<&ReviewExpectation>,
    now: i64,
) -> Result<SigningReview, AppError> {
    use crate::signing::batch_amounts::Asset;
    use crate::signing::grant::{self, GrantTerms, Schedule};

    let first_run_at = first_run_at(bridge, v, now)?;
    let schedule_id = sch::new_id()?;
    let authorization_id = sch::new_id()?;
    let agent =
        tauri::async_runtime::block_on(super::wallet::agent_address(storage, &v.wallet, false))?;
    let state = bridge.call(
        "internal.grant.state",
        json!({ "account": agent.to_checksum(None), "contracts": grant::pinned_addresses() }),
    )?;
    grant::check_framework(&state).map_err(invalid)?;
    let nonce: U256 = state
        .get("nonce")
        .and_then(Value::as_str)
        .and_then(|n| n.parse().ok())
        .ok_or_else(|| invalid("The agent's grant nonce couldn't be read."))?;

    let cap = [
        v.max_payments.map(|n| n as usize),
        v.max_total_wei.map(|t| (t / v.amount_wei) as usize),
    ]
    .into_iter()
    .flatten()
    .min();
    let times = occurrences(bridge, v, first_run_at, now, MAX_GRANTS + 1)?;
    let to_s = |ms: i64| u64::try_from(ms / 1000).unwrap_or(0);
    let payments = times.len().min(cap.unwrap_or(usize::MAX));
    let mut schedule_dates_ms: Vec<i64> = times.iter().take(payments).map(|(_, at)| *at).collect();
    if schedule_dates_ms.is_empty() {
        schedule_dates_ms.push(first_run_at);
    }
    let plans: Vec<(Option<u32>, Schedule, i64, i64)> = match v.recurrence {
        Recurrence::Custom(minutes) if payments > MAX_GRANTS => vec![(
            None,
            Schedule::Period {
                duration_s: u64::from(minutes) * 60,
                start: to_s(first_run_at).saturating_sub(GRANT_LEAD_S),
                expiry: to_s(v.valid_until),
                max_uses: cap.map(|c| c as u64),
            },
            first_run_at,
            v.valid_until,
        )],
        _ if payments > MAX_GRANTS => {
            return Err(invalid(format!(
                "A schedule can authorize at most {MAX_GRANTS} payments ahead, so it can always be revoked in one transaction. Set a number of payments or an end date that covers at most {MAX_GRANTS}."
            )));
        }
        _ => times
            .iter()
            .take(payments)
            .map(|(index, at)| {
                let until = at + v.grace_ms;
                (
                    Some(*index),
                    Schedule::Window {
                        after: to_s(*at).saturating_sub(GRANT_LEAD_S),
                        before: u64::try_from((until + 999) / 1000).unwrap_or(0),
                    },
                    *at,
                    until,
                )
            })
            .collect(),
    };

    // The wallet's session key: made once, sealed under this profile, never shown.
    let session = match tauri::async_runtime::block_on(storage.session_key(&v.wallet))? {
        Some((address, _)) => Address::from(address),
        None => {
            let profile = tauri::async_runtime::block_on(storage.wallet_key_secret())?;
            let (address, sealed) =
                crate::secrets::session_key::generate(&profile, &v.wallet).map_err(internal)?;
            let sealed = serde_json::to_string(&sealed).map_err(internal)?;
            tauri::async_runtime::block_on(storage.insert_session_key(
                &v.wallet,
                address.into_array(),
                &sealed,
                now,
            ))?;
            tauri::async_runtime::block_on(storage.session_key(&v.wallet))?
                .map(|(a, _)| Address::from(a))
                .ok_or(StorageError::Database)?
        }
    };

    let wallet_name = v.wallet.clone();
    let (policy, main) =
        tauri::async_runtime::block_on(storage.wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let policy = signing::wallet_policy(dir, profile, &wallet_name)?;
            let rec = crate::wallet::store::record(dir, profile, &wallet_name)
                .map_err(|e| invalid(e.to_string()))?;
            let main = rec
                .accounts
                .first()
                .and_then(|a| a.address.parse::<Address>().ok())
                .ok_or_else(|| invalid("Wallet has no main account."))?;
            Ok((policy, main))
        }))?;

    let recipient = Address::from(v.recipient);
    let amount = U256::from(v.amount_wei);
    let mut delegations = Vec::with_capacity(plans.len());
    let mut stored_plans: Vec<(Option<u32>, Delegation, i64, i64)> =
        Vec::with_capacity(plans.len());
    for (index, when, valid_after, valid_before) in plans {
        let part = index.map_or("period".to_owned(), |i| i.to_string());
        let terms = GrantTerms {
            agent,
            session,
            payee: recipient,
            asset: Asset::Eth,
            amount,
            schedule: when,
            nonce,
            salt: salt(&authorization_id, &part),
        };
        let d = grant::grant(&terms).map_err(|e| invalid(e.to_string()))?;
        delegations.push(d.clone());
        stored_plans.push((index, d, valid_after, valid_before));
    }
    let kill = grant::kill_switch(agent, main, salt(&v.wallet, "kill-switch"));
    let digest = schedule_bundle_digest(&delegations, &kill);
    let now_u64 = u64::try_from(now.max(0)).unwrap_or(0);
    let expires_at_ms = now_u64.saturating_add(APPROVAL_TTL_MS);

    let ctx = tauri::async_runtime::block_on(LocalContext::load(
        storage,
        &v.wallet,
        &[agent, session, recipient],
    ));
    let review = crate::signing::review::review_schedule_grants(
        &delegations,
        &kill,
        &schedule_dates_ms,
        v.fee_cap_wei,
        &cadence_label(v),
        &policy,
        &ctx,
        expected,
        expires_at_ms,
    )
    .map_err(invalid)?;

    if review.signable {
        crate::signing::review::global_store().store_schedule(
            ReviewedSchedule {
                digest,
                fingerprint: fingerprint(v),
                schedule_id,
                authorization_id,
                first_run_at,
                agent,
                session,
                plans: stored_plans,
                kill,
                expires_at_ms,
            },
            now_u64,
        );
    }

    Ok(review)
}

/// Authorizes and stores ONLY a previously reviewed schedule matching `digest` and `v`.
pub(crate) fn create_reviewed(
    storage: &Storage,
    v: Validated,
    digest_hex: &str,
    pin: &str,
    now: i64,
) -> Result<ScheduleView, AppError> {
    use crate::signing::grant::{self, StoredDelegation};

    if !valid_pin(pin) {
        return Err(invalid(
            "Enter the wallet's 4-digit PIN to authorize this schedule.",
        ));
    }
    let digest: B256 = digest_hex
        .trim()
        .parse()
        .map_err(|_| invalid("'digest' must be a 32-byte hex hash."))?;
    let now_u64 = u64::try_from(now.max(0)).unwrap_or(0);
    let store = crate::signing::review::global_store();
    let reviewed = store.get_schedule(digest, now_u64).map_err(invalid)?;
    if reviewed.fingerprint != fingerprint(&v) {
        return Err(invalid(
            "The schedule inputs changed after review. Review it again.",
        ));
    }

    let wallet = v.wallet.clone();
    let amount = U256::from(v.amount_wei);
    let agent = reviewed.agent;
    let session = reviewed.session;
    let first_run_at = reviewed.first_run_at;
    let schedule_id = reviewed.schedule_id;
    let authorization_id = reviewed.authorization_id;
    let plans = reviewed.plans;
    let kill_delegation = reviewed.kill;
    let expected_main = kill_delegation.delegate;
    let pin = Zeroizing::new(pin.to_owned());
    let what = serde_json::json!({
        "purpose": "schedule_grants",
        "wallet": wallet,
        "from": agent,
        "digest": digest,
        "scheduleId": schedule_id,
    });

    let outcome =
        tauri::async_runtime::block_on(storage.wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let limit = signing::wallet_policy(dir, profile, &wallet)?.max_per_tx_wei;
            if amount > limit {
                return Err(invalid(format!(
                    "Each payment ({} ETH) is above your limit of {} ETH per transaction.",
                    policy_check::eth(amount),
                    policy_check::eth(limit)
                )));
            }
            let (key, main) = signing::agent_and_main(dir, profile, &wallet, &pin)?;
            if key.address() != agent || main != expected_main {
                return Err(invalid("The wallet's agent account doesn't match its key."));
            }
            let mut grants = Vec::with_capacity(plans.len());
            for (index, d, valid_after, valid_before) in plans {
                let stored = StoredDelegation::new(&d, grant::sign(&d, &key).map_err(internal)?);
                grants.push(sch::NewGrant {
                    delegation_hash: grant::delegation_hash(&d).0,
                    occurrence_index: index,
                    delegation: serde_json::to_string(&stored).map_err(internal)?,
                    valid_after,
                    valid_before,
                });
            }
            let kill = StoredDelegation::new(
                &kill_delegation,
                grant::sign(&kill_delegation, &key).map_err(internal)?,
            );
            Ok((
                grants,
                serde_json::to_string(&kill).map_err(internal)?,
                main,
            ))
            // `key` (the agent's) is dropped (zeroized) here
        }));
    tauri::async_runtime::block_on(storage.ledger_signing(what, &outcome, |(grants, _, _)| {
        let hashes: Vec<_> = grants
            .iter()
            .map(|g| alloy_primitives::B256::from(g.delegation_hash))
            .collect();
        serde_json::json!({ "delegationHashes": hashes })
    }));
    let (grants, kill, main) = outcome?;
    store.consume(digest);

    tauri::async_runtime::block_on(storage.insert_kill_switch(
        &v.wallet,
        main.into_array(),
        &kill,
        now,
    ))?;
    let schedule = NewSchedule {
        schedule_id: schedule_id.clone(),
        authorization_id,
        wallet_name: v.wallet,
        account: session.into_array(),
        owner: v.account,
        recipient: v.recipient,
        label: v.label,
        amount_wei: v.amount_wei,
        max_amount_wei: v.max_amount_wei,
        max_total_wei: v.max_total_wei,
        max_payments: v.max_payments,
        fee_cap_wei: v.fee_cap_wei,
        valid_until: v.valid_until,
        recurrence: v.recurrence,
        start_local: v.start_local,
        timezone: v.timezone,
        anchor_day: v.anchor_day,
        grace_ms: v.grace_ms,
        first_run_at,
    };
    let grants = sch::ScheduleGrants {
        payer: agent.into_array(),
        grants,
    };
    tauri::async_runtime::block_on(storage.insert_schedule(&schedule, &grants, now))?;
    tauri::async_runtime::block_on(storage.get_schedule(&schedule_id))?
        .ok_or_else(|| StorageError::Database.into())
}

#[cfg(test)]
pub(crate) fn create_with(
    storage: &Storage,
    bridge: &dyn Bridge,
    v: Validated,
    pin: &str,
    now: i64,
) -> Result<ScheduleView, AppError> {
    if !valid_pin(pin) {
        return Err(invalid(
            "Enter the wallet's 4-digit PIN to authorize this schedule.",
        ));
    }
    let review = review_schedule_with(storage, bridge, &v, None, now)?;
    if !review.signable {
        return Err(invalid(review.block_reasons.join(" ")));
    }
    create_reviewed(storage, v, &review.digest, pin, now)
}

fn not_found() -> AppError {
    invalid("No schedule with that id.")
}

async fn view(storage: &Storage, id: &str) -> Result<ScheduleView, AppError> {
    storage.get_schedule(id).await?.ok_or_else(not_found)
}

#[tauri::command]
#[specta::specta]
pub async fn review_schedule(
    app: AppHandle,
    input: CreateScheduleInput,
    expected: Option<ReviewExpectation>,
) -> Result<SigningReview, AppError> {
    let now = now_ms();
    let validated = validate(&input, now)?;
    if !app.state::<Storage>().status().await.unlocked {
        return Err(StorageError::Locked.into());
    }
    crate::commands::wallet::check_recipient(
        &app.state::<Storage>(),
        &input.wallet,
        &input.recipient,
    )
    .await?;
    let handle = app.clone();
    let review = tauri::async_runtime::spawn_blocking(move || {
        review_schedule_with(
            handle.state::<Storage>().inner(),
            handle.state::<Backend>().inner(),
            &validated,
            expected.as_ref(),
            now,
        )
    })
    .await
    .map_err(internal)??;
    crate::commands::signing::record_review(app.state::<Storage>().inner(), &input.wallet, &review)
        .await;
    Ok(review)
}

/// Creates a schedule: validates it, verifies its `digest` matches the prior `review_schedule`,
/// authorizes the exact reviewed delegations with the PIN, and stores everything encrypted.
#[tauri::command]
#[specta::specta]
/// `document`: the schedule pays an attached invoice (spec document-attachments §2.2.10); Rust refuses it unless the
/// recipient is that invoice's stored payee. Kept outside `input`, so the reviewed input and its digest are unchanged.
pub async fn create_schedule(
    app: AppHandle,
    input: CreateScheduleInput,
    digest: String,
    pin: String,
    document: Option<crate::commands::documents::DocumentPayment>,
) -> Result<ScheduleView, AppError> {
    let pin = Zeroizing::new(pin);
    let now = now_ms();
    let validated = validate(&input, now)?;
    if let Some(binding) = &document {
        let (session, key) = binding.parts()?;
        app.state::<crate::commands::documents::Documents>()
            .check_recipient(
                app.state::<Backend>().inner(),
                session,
                key,
                &input.recipient,
            )
            .await?;
    }
    if !app.state::<Storage>().status().await.unlocked {
        return Err(StorageError::Locked.into());
    }
    crate::commands::wallet::check_recipient(
        &app.state::<Storage>(),
        &input.wallet,
        &input.recipient,
    )
    .await?;
    let handle = app.clone();
    let created = tauri::async_runtime::spawn_blocking(move || {
        create_reviewed(
            handle.state::<Storage>().inner(),
            validated,
            &digest,
            &pin,
            now,
        )
    })
    .await
    .map_err(internal)??;
    app.state::<Scheduler>().wake();
    Ok(created)
}

#[tauri::command]
#[specta::specta]
pub async fn list_schedules(storage: State<'_, Storage>) -> Result<Vec<ScheduleView>, AppError> {
    Ok(storage.list_schedules().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn get_schedule(
    storage: State<'_, Storage>,
    id: String,
) -> Result<ScheduleView, AppError> {
    view(&storage, id_param(&id)?).await
}

/// Records occurrences due so far (normal rules), then pauses. Queued payments that have not
/// started are skipped; occurrences while paused are recorded as skipped and never paid later.
#[tauri::command]
#[specta::specta]
pub async fn pause_schedule(app: AppHandle, id: String) -> Result<ScheduleView, AppError> {
    let id = id_param(&id)?.to_owned();
    let handle = app.clone();
    let sid = id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), AppError> {
        let (storage, backend) = (handle.state::<Storage>(), handle.state::<Backend>());
        let now = now_ms();
        let plan =
            tauri::async_runtime::block_on(storage.schedule_plan(&sid))?.ok_or_else(not_found)?;
        if plan.status != "active" {
            return Err(invalid("Only an active schedule can be paused."));
        }
        scheduler::advance(storage.inner(), backend.inner(), &plan, now)?;
        if !tauri::async_runtime::block_on(storage.pause_schedule(&sid, now))? {
            return Err(invalid("The schedule changed meanwhile; check its status."));
        }
        Ok(())
    })
    .await
    .map_err(internal)??;
    app.state::<Scheduler>().wake();
    view(&app.state::<Storage>(), &id).await
}

/// The schedule's wallet PIN, checked as a signature checks it (each wrong try counts): resuming a schedule or
/// sending a missed payment moves money without a new review, so it needs the owner, not just the window (SG-09).
async fn check_wallet_pin(storage: &Storage, id: &str, pin: String) -> Result<(), AppError> {
    let wallet = view(storage, id).await?.wallet;
    wallet_pin(storage, wallet, Zeroizing::new(pin)).await
}

async fn wallet_pin(
    storage: &Storage,
    wallet: String,
    pin: Zeroizing<String>,
) -> Result<(), AppError> {
    if !valid_pin(&pin) {
        return Err(invalid("Enter the wallet's 4-digit PIN."));
    }
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let file =
                crate::wallet::store::key_file(dir, &wallet).map_err(|e| invalid(e.to_string()))?;
            crate::secrets::open(&file, profile, &pin).map_err(|e| invalid(e.to_string()))?;
            Ok(())
        })
        .await
}

/// Records what passed while paused as skipped, then resumes (only with a live authorization and the wallet's PIN).
#[tauri::command]
#[specta::specta]
pub async fn resume_schedule(
    app: AppHandle,
    id: String,
    pin: String,
) -> Result<ScheduleView, AppError> {
    let id = id_param(&id)?.to_owned();
    check_wallet_pin(&app.state::<Storage>(), &id, pin).await?;
    let handle = app.clone();
    let sid = id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), AppError> {
        let (storage, backend) = (handle.state::<Storage>(), handle.state::<Backend>());
        let now = now_ms();
        let plan =
            tauri::async_runtime::block_on(storage.schedule_plan(&sid))?.ok_or_else(not_found)?;
        if plan.status != "paused" {
            return Err(invalid("Only a paused schedule can be resumed."));
        }
        scheduler::advance(storage.inner(), backend.inner(), &plan, now)?;
        if !tauri::async_runtime::block_on(storage.resume_schedule(&sid, now))? {
            return Err(invalid(
                "This schedule cannot resume: its authorization was revoked or has expired.",
            ));
        }
        Ok(())
    })
    .await
    .map_err(internal)??;
    app.state::<Scheduler>().wake();
    view(&app.state::<Storage>(), &id).await
}

/// Cancels for good and deletes the delegated credentials. A payment already signed is not undone.
#[tauri::command]
#[specta::specta]
pub async fn cancel_schedule(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
    id: String,
) -> Result<ScheduleView, AppError> {
    let cancelled = cancel_with(&storage, &id, now_ms()).await?;
    scheduler.wake();
    Ok(cancelled)
}

/// The cancellation rule (any schedule not already cancelled), shared with the terminal.
pub(crate) async fn cancel_with(
    storage: &Storage,
    id: &str,
    now: i64,
) -> Result<ScheduleView, AppError> {
    let id = id_param(id)?;
    if !storage.cancel_schedule(id, now).await? {
        return Err(invalid(
            "No active schedule with that id (it may already be cancelled).",
        ));
    }
    view(storage, id).await
}

/// Deletes the schedule's sealed signing key and blocks future payments.
#[tauri::command]
#[specta::specta]
pub async fn revoke_schedule_authorization(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
    id: String,
) -> Result<ScheduleView, AppError> {
    let id = id_param(&id)?;
    if !storage.revoke_authorization(id, now_ms()).await? {
        return Err(invalid("No schedule with that id, or it is cancelled."));
    }
    scheduler.wake();
    view(&storage, id).await
}

/// A schedule's occurrences, newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_occurrences(
    storage: State<'_, Storage>,
    schedule_id: String,
) -> Result<Vec<OccurrenceView>, AppError> {
    let id = id_param(&schedule_id)?;
    view(&storage, id).await?;
    Ok(storage.list_occurrences(id).await?)
}

/// Sends a missed payment now (within a fresh grace window), if the authorization still allows it and the
/// wallet's PIN is given.
#[tauri::command]
#[specta::specta]
pub async fn approve_missed_occurrence(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
    id: String,
    pin: String,
) -> Result<OccurrenceView, AppError> {
    let id = id_param(&id)?;
    let occurrence = storage
        .get_occurrence(id)
        .await?
        .ok_or_else(|| invalid("Unknown occurrence."))?;
    check_wallet_pin(&storage, &occurrence.schedule_id, pin).await?;
    if !storage.approve_missed(id, now_ms()).await? {
        return Err(invalid(
            "Only a missed payment of an active schedule with a valid authorization can be approved.",
        ));
    }
    scheduler.wake();
    storage
        .get_occurrence(id)
        .await?
        .ok_or_else(|| invalid("Unknown occurrence."))
}

#[tauri::command]
#[specta::specta]
pub async fn dismiss_missed_occurrence(
    storage: State<'_, Storage>,
    id: String,
) -> Result<OccurrenceView, AppError> {
    let id = id_param(&id)?;
    if !storage.dismiss_missed(id, now_ms()).await? {
        return Err(invalid("Only a missed payment can be dismissed."));
    }
    storage
        .get_occurrence(id)
        .await?
        .ok_or_else(|| invalid("Unknown occurrence."))
}

#[tauri::command]
#[specta::specta]
pub async fn scheduler_status(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
) -> Result<SchedulerStatus, AppError> {
    Ok(scheduler.status(storage.status().await.unlocked))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resuming_or_paying_a_missed_payment_needs_the_wallets_pin() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile(
                    "device".into(),
                    Zeroizing::new("test-only long device password".into()),
                )
                .await
                .unwrap();
            crate::commands::wallet::manage(&storage, "wallet.import".into(), json!({
                "name": "sched", "passphrase": "1234", "mnemonic": "test test test test test test test test test test test junk"
            })).await.unwrap();
            let pin = |p: &str| wallet_pin(&storage, "sched".into(), Zeroizing::new(p.to_owned()));
            assert!(pin("").await.is_err());
            assert!(pin("12a4").await.is_err());
            assert!(
                pin("9999")
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("Wrong PIN")
            );
            assert!(pin("1234").await.is_ok());
        });
    }

    /// The app exports bindings.ts on every debug start, and a type Specta cannot export (such as
    /// i64) would abort startup. Export to a temporary file instead of the real bindings.ts.
    #[test]
    fn typescript_bindings_export_with_the_schedule_commands() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bindings.ts");
        crate::bindings::builder()
            .export(specta_typescript::Typescript::default(), &path)
            .expect("Specta export");
        let ts = std::fs::read_to_string(&path).unwrap();
        for command in [
            "reviewSchedule",
            "createSchedule",
            "listSchedules",
            "getSchedule",
            "pauseSchedule",
            "resumeSchedule",
            "cancelSchedule",
            "revokeScheduleAuthorization",
            "listOccurrences",
            "approveMissedOccurrence",
            "dismissMissedOccurrence",
            "schedulerStatus",
        ] {
            assert!(
                ts.contains(&format!("\t{command}: (")),
                "{command} missing from the bindings"
            );
        }
        for secret in ["keyFile", "walletFile", "policyFile", "rawTx"] {
            assert!(
                !ts.contains(secret),
                "{secret} must not be part of any webview type"
            );
        }
    }
}
