// @pipeline sign
//! Fixed deterministic English sentence & OS-prompt templates rendered strictly from decoded values.
//! No LLM or untrusted string ever picks the template structure.

use std::collections::BTreeMap;

use crate::signing::review::model::SentenceView;

fn view(
    template_id: &str,
    args: impl IntoIterator<Item = (&'static str, String)>,
    text: String,
    os_prompt: String,
) -> (SentenceView, String) {
    (
        SentenceView {
            template_id: template_id.to_owned(),
            args: args
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect::<BTreeMap<_, _>>(),
            text,
        },
        os_prompt,
    )
}

pub fn send_eth(amount: &str, recipient: &str) -> (SentenceView, String) {
    view(
        "send_eth",
        [
            ("amount", amount.to_owned()),
            ("token", "ETH".to_owned()),
            ("recipient", recipient.to_owned()),
        ],
        format!("You send {amount} ETH to {recipient}."),
        format!("Send {amount} ETH to {recipient}"),
    )
}

pub fn send_erc20(amount: &str, symbol: &str, recipient: &str) -> (SentenceView, String) {
    view(
        "send_erc20",
        [
            ("amount", amount.to_owned()),
            ("token", symbol.to_owned()),
            ("recipient", recipient.to_owned()),
        ],
        format!("You send {amount} {symbol} to {recipient}."),
        format!("Send {amount} {symbol} to {recipient}"),
    )
}

pub fn approve_erc20(spender: &str, amount: &str, symbol: &str) -> (SentenceView, String) {
    view(
        "erc20_approve",
        [
            ("spender", spender.to_owned()),
            ("amount", amount.to_owned()),
            ("token", symbol.to_owned()),
        ],
        format!("Let {spender} use {amount} {symbol} for your swap."),
        format!("Let {spender} take up to {amount} {symbol}"),
    )
}

pub fn wrap_eth(amount: &str) -> (SentenceView, String) {
    view(
        "wrap_eth",
        [("amount", amount.to_owned())],
        format!("Wrap {amount} ETH into WETH."),
        format!("Wrap {amount} ETH into WETH"),
    )
}

pub fn unwrap_weth(amount: &str) -> (SentenceView, String) {
    view(
        "unwrap_weth",
        [("amount", amount.to_owned())],
        format!("Unwrap {amount} WETH into ETH."),
        format!("Unwrap {amount} WETH into ETH"),
    )
}

pub fn swap(
    amount_in: &str,
    token_in: &str,
    min_out: &str,
    token_out: &str,
    recipient: &str,
    recipient_is_self: bool,
) -> (SentenceView, String) {
    let dest = if recipient_is_self {
        "your own account".to_owned()
    } else {
        recipient.to_owned()
    };
    view(
        "swap_exact_in",
        [
            ("amountIn", amount_in.to_owned()),
            ("tokenIn", token_in.to_owned()),
            ("minOut", min_out.to_owned()),
            ("tokenOut", token_out.to_owned()),
            ("recipient", dest.clone()),
        ],
        format!(
            "You pay {amount_in} {token_in} and get at least {min_out} {token_out}, sent to {dest}."
        ),
        format!("Pay {amount_in} {token_in}, get at least {min_out} {token_out}"),
    )
}

pub fn atomic_swap(
    maximum_in: &str,
    token_in: &str,
    minimum_out: &str,
    token_out: &str,
    includes_upgrade: bool,
) -> (SentenceView, String) {
    let swap = format!("Swap up to {maximum_in} {token_in} for at least {minimum_out} {token_out}");
    let upgrade = if includes_upgrade {
        " and delegate your agent account"
    } else {
        ""
    };
    let text = format!("{swap} to your agent account{upgrade}.");
    view(
        "atomic_swap",
        [
            ("maximumIn", maximum_in.to_owned()),
            ("tokenIn", token_in.to_owned()),
            ("minimumOut", minimum_out.to_owned()),
            ("tokenOut", token_out.to_owned()),
        ],
        text,
        format!("{swap}{upgrade}"),
    )
}

pub fn batch_payments(
    count: usize,
    totals: &str,
    includes_upgrade: bool,
) -> (SentenceView, String) {
    let suffix = if includes_upgrade {
        " and upgrade your agent account"
    } else {
        ""
    };
    view(
        "batch_transfer",
        [
            ("count", count.to_string()),
            ("totals", totals.to_owned()),
            ("upgrade", includes_upgrade.to_string()),
        ],
        format!("Pay {count} recipients ({totals}) in one atomic batch{suffix}."),
        format!("Pay {count} recipients ({totals})"),
    )
}

pub fn batch_undo(account: &str) -> (SentenceView, String) {
    view(
        "batch_undo",
        [("account", account.to_owned())],
        format!("Remove the batch upgrade (EIP-7702) from {account}."),
        format!("Remove batch upgrade from {account}"),
    )
}

pub fn batch_revoke(grant_count: usize) -> (SentenceView, String) {
    view(
        "batch_revoke",
        [("grants", grant_count.to_string())],
        format!(
            "Disable {grant_count} scheduled payment grant{} on chain.",
            if grant_count == 1 { "" } else { "s" }
        ),
        format!("Disable {grant_count} scheduled grant(s)"),
    )
}

pub fn batch_freeze() -> (SentenceView, String) {
    view(
        "batch_freeze",
        [],
        "Freeze all scheduled payments on your agent account.".to_owned(),
        "Freeze all scheduled payments".to_owned(),
    )
}

pub fn schedule_grant(
    payee: &str,
    amount: &str,
    symbol: &str,
    cadence: &str,
    max_total: Option<&str>,
) -> (SentenceView, String) {
    let total_part = max_total
        .map(|t| format!(", {t} {symbol} at most"))
        .unwrap_or_default();
    view(
        "schedule_grant",
        [
            ("payee", payee.to_owned()),
            ("amount", amount.to_owned()),
            ("token", symbol.to_owned()),
            ("cadence", cadence.to_owned()),
            ("maxTotal", max_total.unwrap_or("").to_owned()),
        ],
        format!("Pay {payee} {amount} {symbol} {cadence}{total_part}."),
        format!("Pay {payee} {amount} {symbol} {cadence}{total_part}"),
    )
}

pub fn unknown_contract(addr: &str, amount_eth: &str) -> (SentenceView, String) {
    view(
        "unknown_contract",
        [
            ("contract", addr.to_owned()),
            ("valueEth", amount_eth.to_owned()),
        ],
        if amount_eth == "0" {
            format!("Call an unknown contract ({addr}).")
        } else {
            format!("Send {amount_eth} ETH to an unknown contract ({addr}).")
        },
        format!("Call unknown contract {addr}"),
    )
}

pub fn blocked(summary: &str, reason: &str) -> (SentenceView, String) {
    view(
        "blocked_action",
        [
            ("summary", summary.to_owned()),
            ("reason", reason.to_owned()),
        ],
        format!("We stopped this request: {summary} {reason} Nothing was signed."),
        "Blocked: nothing was signed".to_owned(),
    )
}
