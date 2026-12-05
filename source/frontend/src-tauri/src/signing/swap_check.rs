//! Gate 9 for swaps: Rust decodes a swap step's calldata itself and signs only the shapes Paws builds
//! (backend/src/swap/aggregator.ts), sent to known routers and tokens (backend/src/swap/sepolia.json,
//! the same list Node uses, compiled in), paying out to the sender, with a minimum output above zero
//! and a short deadline. A call that doesn't decode and re-encode to exactly the same bytes is
//! refused, so nothing can hide after a valid-looking call.
//!
//! An approval is signed only together with the swap it is for (`check_approve_pair`): exactly that
//! swap's input token, router and amount, so no allowance is left over once the swap runs.
//!
//! Not checked here (deferred, gaps.md G5a): the fee. The policy limits the ETH paid (policy_check).
use std::sync::LazyLock;

use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, TxKind, U256};
use alloy_sol_types::{SolCall, sol};
use serde::Deserialize;

sol! {
    function approve(address spender, uint256 amount);
    function deposit();
    function withdraw(uint256 amount);
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline);
    function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline);
    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline);
    function multicall(uint256 deadline, bytes[] data);
    struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }
    function exactInputSingle(ExactInputSingleParams params);
    struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    function exactInput(ExactInputParams params);
    function unwrapWETH9(uint256 amountMinimum, address recipient);
}

/// What a swap transaction is for: the token approval, or the swap itself (including wrap/unwrap).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Approve,
    Swap,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SwapError {
    #[error("This isn't a call Paws makes for a swap.")]
    UnknownCall,
    #[error("This token isn't on Paws' list.")]
    UnknownToken,
    #[error("The swap isn't going to a known router.")]
    UnknownRouter,
    #[error("The swapped tokens would go to someone else.")]
    WrongRecipient,
    #[error("The swap has no minimum output.")]
    NoMinimum,
    #[error("The swap's deadline is missing or too far away.")]
    BadDeadline,
    #[error("The approval must be for a bounded amount, to a known router.")]
    BadApproval,
    #[error(
        "The approval must be for exactly the swap's input: the same token, router and amount."
    )]
    ApprovalMismatch,
    #[error(
        "This swap has no remembered approval from this session. Start a fresh swap quote and approve it first."
    )]
    MissingApprovalPair,
    #[error("The ETH sent doesn't match the swap.")]
    BadValue,
    #[error("Paws' router and token lists couldn't be read, so no swap can be signed.")]
    NoLists,
}

/// SwapRouter02's "this router" placeholder: output stays in the router, to be unwrapped.
pub(crate) const ROUTER_SELF: Address =
    Address::new([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]);
/// The aggregator's deadline is 20 minutes; allow a little clock skew, never more.
const MAX_DEADLINE_S: u64 = 25 * 60;

#[derive(Deserialize)]
struct Config {
    tokens: Vec<TokenEntry>,
    dex_venues: Vec<VenueEntry>,
}
#[derive(Deserialize)]
struct TokenEntry {
    address: Address,
    verified: bool,
}
#[derive(Deserialize)]
struct VenueEntry {
    protocol: String,
    router: Address,
    weth: Address,
}

struct Known {
    tokens: Vec<Address>,
    /// (router, its WETH, is Uniswap V3)
    routers: Vec<(Address, Address, bool)>,
    /// The chain's WETH (wrap/unwrap): the first venue's.
    weth: Address,
}

/// The lists, compiled in from the one file both sides use. If they can't be read, every swap step
/// is refused (`NoLists`) rather than signed against an empty list.
static KNOWN: LazyLock<Option<Known>> = LazyLock::new(|| {
    let c: Config =
        serde_json::from_str(include_str!("../../../../backend/src/swap/sepolia.json")).ok()?;
    let tokens = c
        .tokens
        .iter()
        .filter(|t| t.verified && t.address != Address::ZERO)
        .map(|t| t.address)
        .collect();
    let routers: Vec<_> = c
        .dex_venues
        .iter()
        .map(|v| (v.router, v.weth, v.protocol == "UNISWAP_V3"))
        .collect();
    let weth = routers.first()?.1;
    Some(Known {
        tokens,
        routers,
        weth,
    })
});

fn known() -> Result<&'static Known, SwapError> {
    KNOWN.as_ref().ok_or(SwapError::NoLists)
}

/// Whether `token` is on PAWS' verified token list (shared with batches). None: the list couldn't
/// be read, so nothing that depends on it may be signed.
pub(crate) fn listed_token(token: Address) -> Option<bool> {
    KNOWN.as_ref().map(|k| k.tokens.contains(&token))
}

/// Decodes `data` as `C`, only if it re-encodes to exactly the same bytes.
pub(crate) fn strict<C: SolCall>(data: &[u8]) -> Option<C> {
    let call = C::abi_decode(data).ok()?;
    (call.abi_encode() == data).then_some(call)
}

pub(crate) fn deadline_ok(deadline: U256, now_s: u64) -> Result<(), SwapError> {
    let now = U256::from(now_s);
    if deadline <= now || deadline > now + U256::from(MAX_DEADLINE_S) {
        return Err(SwapError::BadDeadline);
    }
    Ok(())
}

/// Tokens on a path must be listed, except the router's own WETH.
fn tokens_ok(path: &[Address], weth: Address) -> Result<(), SwapError> {
    let known = known()?;
    if path.len() < 2 || path.iter().any(|t| *t != weth && !known.tokens.contains(t)) {
        return Err(SwapError::UnknownToken);
    }
    Ok(())
}

/// V3 packed path: address, then (fee 3 bytes, address) per hop.
fn v3_path(path: &[u8]) -> Result<Vec<Address>, SwapError> {
    if path.len() < 43 || !(path.len() - 20).is_multiple_of(23) {
        return Err(SwapError::UnknownCall);
    }
    Ok((0..=(path.len() - 20) / 23)
        .map(|i| Address::from_slice(&path[i * 23..i * 23 + 20]))
        .collect())
}

fn check_v3(
    calls: &[alloy_primitives::Bytes],
    value: U256,
    from: Address,
    weth: Address,
) -> Result<(), SwapError> {
    let (tokens, recipient, amount_in, min_out) = match calls.first() {
        Some(c) if calls.len() <= 2 => {
            if let Some(single) = strict::<exactInputSingleCall>(c) {
                let p = single.params;
                (
                    vec![p.tokenIn, p.tokenOut],
                    p.recipient,
                    p.amountIn,
                    p.amountOutMinimum,
                )
            } else if let Some(multi) = strict::<exactInputCall>(c) {
                let p = multi.params;
                (
                    v3_path(&p.path)?,
                    p.recipient,
                    p.amountIn,
                    p.amountOutMinimum,
                )
            } else {
                return Err(SwapError::UnknownCall);
            }
        }
        _ => return Err(SwapError::UnknownCall),
    };
    tokens_ok(&tokens, weth)?;
    if min_out.is_zero() {
        return Err(SwapError::NoMinimum);
    }
    match calls.get(1) {
        None if recipient == from => {}
        None => return Err(SwapError::WrongRecipient),
        Some(c) => {
            let unwrap = strict::<unwrapWETH9Call>(c).ok_or(SwapError::UnknownCall)?;
            if recipient != ROUTER_SELF || tokens.last() != Some(&weth) {
                return Err(SwapError::UnknownCall);
            }
            if unwrap.recipient != from {
                return Err(SwapError::WrongRecipient);
            }
            if unwrap.amountMinimum.is_zero() {
                return Err(SwapError::NoMinimum);
            }
        }
    }
    if !value.is_zero() && (value != amount_in || tokens[0] != weth) {
        return Err(SwapError::BadValue);
    }
    Ok(())
}

fn check_v2(
    data: &[u8],
    value: U256,
    from: Address,
    weth: Address,
    now_s: u64,
) -> Result<(), SwapError> {
    let (path, to, min_out, deadline, eth_in, eth_out) =
        if let Some(c) = strict::<swapExactTokensForTokensCall>(data) {
            (c.path, c.to, c.amountOutMin, c.deadline, false, false)
        } else if let Some(c) = strict::<swapExactETHForTokensCall>(data) {
            (c.path, c.to, c.amountOutMin, c.deadline, true, false)
        } else if let Some(c) = strict::<swapExactTokensForETHCall>(data) {
            (c.path, c.to, c.amountOutMin, c.deadline, false, true)
        } else {
            return Err(SwapError::UnknownCall);
        };
    tokens_ok(&path, weth)?;
    deadline_ok(deadline, now_s)?;
    if to != from {
        return Err(SwapError::WrongRecipient);
    }
    if min_out.is_zero() {
        return Err(SwapError::NoMinimum);
    }
    if eth_in != !value.is_zero()
        || (eth_in && path[0] != weth)
        || (eth_out && path.last() != Some(&weth))
    {
        return Err(SwapError::BadValue);
    }
    Ok(())
}

/// The swap an approval is for, as Node prepared it (its calldata is fixed when the swap is prepared).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairedSwap {
    pub to: Address,
    pub data: Vec<u8>,
    pub value: U256,
}

/// What a token-in swap spends from the sender: (router, input token, exact amount). None for an
/// ETH-in swap, a wrap or an unwrap, which need no approval.
fn spends(swap: &PairedSwap) -> Option<(Address, Address, U256)> {
    if !swap.value.is_zero() {
        return None;
    }
    let data = swap.data.as_slice();
    if let Some(c) = strict::<swapExactTokensForTokensCall>(data) {
        return Some((swap.to, *c.path.first()?, c.amountIn));
    }
    if let Some(c) = strict::<swapExactTokensForETHCall>(data) {
        return Some((swap.to, *c.path.first()?, c.amountIn));
    }
    let first = strict::<multicallCall>(data)?.data.into_iter().next()?;
    if let Some(c) = strict::<exactInputSingleCall>(&first) {
        return Some((swap.to, c.params.tokenIn, c.params.amountIn));
    }
    let c = strict::<exactInputCall>(&first)?;
    Some((
        swap.to,
        *v3_path(&c.params.path).ok()?.first()?,
        c.params.amountIn,
    ))
}

/// An approval together with the swap it is for: the swap must pass every swap check, and the
/// approval must be for exactly its input token, its router and its input amount.
pub fn check_approve_pair(
    approve: &TxEip1559,
    swap: &PairedSwap,
    from: Address,
    now_s: u64,
) -> Result<(), SwapError> {
    check(Step::Approve, approve, from, now_s)?;
    let swap_tx = TxEip1559 {
        to: TxKind::Call(swap.to),
        input: swap.data.clone().into(),
        value: swap.value,
        ..approve.clone()
    };
    check(Step::Swap, &swap_tx, from, now_s)?;
    let (router, token, amount) = spends(swap).ok_or(SwapError::ApprovalMismatch)?;
    let a = strict::<approveCall>(&approve.input).ok_or(SwapError::UnknownCall)?;
    if approve.to != TxKind::Call(token) || a.spender != router || a.amount != amount {
        return Err(SwapError::ApprovalMismatch);
    }
    Ok(())
}

/// Whether `tx` (`Step::Swap`) spends an ERC-20 token via a router allowance (not an ETH-in swap,
/// WETH wrap, or WETH unwrap).
pub fn needs_approval_pair(tx: &TxEip1559) -> bool {
    let TxKind::Call(to) = tx.to else {
        return false;
    };
    spends(&PairedSwap {
        to,
        data: tx.input.to_vec(),
        value: tx.value,
    })
    .is_some()
}

/// Requires `tx` (the swap step) to match the exact `PairedSwap` remembered when its approval was signed.
pub fn check_swap_matches_pair(tx: &TxEip1559, pair: &PairedSwap) -> Result<(), SwapError> {
    if tx.to != TxKind::Call(pair.to)
        || tx.input.as_ref() != pair.data.as_slice()
        || tx.value != pair.value
    {
        return Err(SwapError::ApprovalMismatch);
    }
    Ok(())
}

/// The token and amount a swap step takes from the sender (SG-05): an approval's amount, a
/// token-in swap's input, an unwrap's WETH. None when the step spends only ETH (`tx.value`, which
/// the policy already counts). Call after `check`, which proves the shapes.
pub fn token_spent(step: Step, tx: &TxEip1559) -> Option<(Address, U256)> {
    let TxKind::Call(to) = tx.to else {
        return None;
    };
    match step {
        Step::Approve => strict::<approveCall>(&tx.input).map(|a| (to, a.amount)),
        Step::Swap => {
            if let Some(w) = strict::<withdrawCall>(&tx.input) {
                return Some((to, w.amount));
            }
            spends(&PairedSwap {
                to,
                data: tx.input.to_vec(),
                value: tx.value,
            })
            .map(|(_, token, amount)| (token, amount))
        }
    }
}

/// Whether `token` is a known router's WETH (worth its amount in ETH).
pub fn is_weth(token: Address) -> bool {
    KNOWN
        .as_ref()
        .is_some_and(|k| k.routers.iter().any(|r| r.1 == token))
}

/// Checks one swap step's transaction, sent by `from`, at `now_s` (unix seconds).
pub fn check(step: Step, tx: &TxEip1559, from: Address, now_s: u64) -> Result<(), SwapError> {
    let TxKind::Call(to) = tx.to else {
        return Err(SwapError::UnknownCall);
    };
    let data = tx.input.as_ref();
    match step {
        Step::Approve => {
            let a = strict::<approveCall>(data).ok_or(SwapError::UnknownCall)?;
            if !known()?.tokens.contains(&to) {
                return Err(SwapError::UnknownToken);
            }
            let to_router = known()?.routers.iter().any(|r| r.0 == a.spender);
            if !to_router || a.amount.is_zero() || a.amount == U256::MAX || !tx.value.is_zero() {
                return Err(SwapError::BadApproval);
            }
            Ok(())
        }
        Step::Swap if to == known()?.weth => {
            if strict::<depositCall>(data).is_some() {
                return if tx.value.is_zero() {
                    Err(SwapError::BadValue)
                } else {
                    Ok(())
                };
            }
            let w = strict::<withdrawCall>(data).ok_or(SwapError::UnknownCall)?;
            if !tx.value.is_zero() || w.amount.is_zero() {
                return Err(SwapError::BadValue);
            }
            Ok(())
        }
        Step::Swap => {
            let &(_, weth, v3) = known()?
                .routers
                .iter()
                .find(|r| r.0 == to)
                .ok_or(SwapError::UnknownRouter)?;
            if v3 {
                let m = strict::<multicallCall>(data).ok_or(SwapError::UnknownCall)?;
                deadline_ok(m.deadline, now_s)?;
                check_v3(&m.data, tx.value, from, weth)
            } else {
                check_v2(data, tx.value, from, weth, now_s)
            }
        }
    }
}

/// The token and amount a router swap pays when it pays with a token (no ETH value), read from the same calldata
/// `check` accepts: exactInputSingle / exactInput (V3, first call of the multicall) or swapExactTokensFor* (V2).
/// None for an ETH-in swap (its value is the payment, checked as ETH), WETH wrap/unwrap and anything else.
pub fn paid_token(tx: &TxEip1559) -> Option<(Address, U256)> {
    if !tx.value.is_zero() {
        return None;
    }
    let TxKind::Call(to) = tx.to else { return None };
    let &(_, _, v3) = known().ok()?.routers.iter().find(|r| r.0 == to)?;
    let data = tx.input.as_ref();
    if v3 {
        let m = strict::<multicallCall>(data)?;
        let first = m.data.first()?;
        if let Some(c) = strict::<exactInputSingleCall>(first) {
            return Some((c.params.tokenIn, c.params.amountIn));
        }
        let c = strict::<exactInputCall>(first)?;
        let path = v3_path(&c.params.path).ok()?;
        return Some((*path.first()?, c.params.amountIn));
    }
    if let Some(c) = strict::<swapExactTokensForTokensCall>(data) {
        return Some((*c.path.first()?, c.amountIn));
    }
    let c = strict::<swapExactTokensForETHCall>(data)?;
    Some((*c.path.first()?, c.amountIn))
}
