// @pipeline sign
//! One atomic swap from the agent account: approve exactly the input, one router call, clear the
//! allowance. Any two listed tokens, on the reviewed venues, at most two hops (goal
//! 261203-swap-any-account). The terms (tokens, amount, minimum) come from the user's request; the
//! route comes from Node's quote and is checked here against them.
use std::sync::LazyLock;

use alloy_primitives::{Address, U256, address};
use serde::Deserialize;

use super::batch_decode::{self, BatchError, BatchTx};
use super::policy_check::sepolia_token_meta;
use super::swap_check::{
    ROUTER_SELF, approveCall, deadline_ok, exactInputCall, exactInputSingleCall, multicallCall,
    strict, swapExactTokensForETHCall, swapExactTokensForTokensCall, unwrapWETH9Call,
};

pub const WETH: Address = address!("fff9976782d46cc05630d1f6ebab18b2324d6b14");
/// Venues an atomic swap may use. PancakeSwap V3 waits for its own goal (its router ABI and 2500
/// fee tier are unverified); the community V2 fork's WETH isn't the chain's.
const ATOMIC_VENUES: [&str; 3] = ["uniswap_v3", "uniswap_v2", "sushiswap_v2"];
/// The most one atomic swap may sell: $10,000 at the token list's rate, in micro-USD.
const MAX_IN_USD_MICROS: u64 = 10_000 * 1_000_000;
/// Tokens on a route: the input, at most one intermediate, the output.
const MAX_PATH: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Terms {
    /// A listed ERC-20 (ETH input is a normal swap, never a batch).
    pub token_in: Address,
    /// A listed ERC-20, or `Address::ZERO` for ETH.
    pub token_out: Address,
    pub amount_in: U256,
    pub min_out: U256,
}

impl Terms {
    /// The ERC-20 the route ends in: WETH when the output is ETH.
    fn route_out(&self) -> Address {
        if self.token_out == Address::ZERO {
            WETH
        } else {
            self.token_out
        }
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub struct Venue {
    id: String,
    pub name: String,
    pub router: Address,
    weth: Address,
    protocol: String,
    #[serde(default)]
    fee_tiers: Vec<u32>,
    #[serde(default)]
    hop_fee_tiers: Vec<u32>,
}

impl Venue {
    fn v3(&self) -> bool {
        self.protocol == "UNISWAP_V3"
    }
}

#[derive(Deserialize)]
struct Config {
    dex_venues: Vec<Venue>,
}

/// The atomic venues, compiled in from the list Node quotes from. Empty if it can't be read, so
/// every atomic swap is refused.
static VENUES: LazyLock<Vec<Venue>> = LazyLock::new(|| {
    serde_json::from_str::<Config>(include_str!("../../../../backend/src/swap/sepolia.json"))
        .map(|c| {
            c.dex_venues
                .into_iter()
                .filter(|v| ATOMIC_VENUES.contains(&v.id.as_str()) && v.weth == WETH)
                .collect()
        })
        .unwrap_or_default()
});

#[derive(Deserialize)]
struct TokenPin {
    address: Address,
    #[serde(rename = "maxRaw")]
    max_raw: String,
}

#[derive(Deserialize)]
struct Pins {
    tokens: Vec<TokenPin>,
}

/// Each pinned token's raw-unit ceiling, from the reviewed pins Node checks code against
/// (`backend/src/swap/atomicPins.json`). Empty if it can't be read, so every atomic swap is refused.
static CEILINGS: LazyLock<Vec<(Address, U256)>> = LazyLock::new(|| {
    serde_json::from_str::<Pins>(include_str!("../../../../backend/src/swap/atomicPins.json"))
        .ok()
        .and_then(|p| {
            p.tokens
                .into_iter()
                .map(|t| Some((t.address, U256::from_str_radix(&t.max_raw, 10).ok()?)))
                .collect()
        })
        .unwrap_or_default()
});

fn ceiling(token: Address) -> Option<U256> {
    CEILINGS.iter().find(|(a, _)| *a == token).map(|(_, c)| *c)
}

/// What the router call does, decoded from the signed bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    pub venue: &'static Venue,
    pub path: Vec<Address>,
    pub deadline: u64,
}

/// The request alone, before any route exists: both tokens listed and pinned, different, ETH never
/// the input, and at most $10,000 sold and at most the input token's raw ceiling.
pub(crate) fn check_terms(terms: &Terms) -> Result<(), BatchError> {
    let meta_in = sepolia_token_meta(terms.token_in).ok_or(BatchError::BadSwap)?;
    let max_in = ceiling(terms.token_in).ok_or(BatchError::BadSwap)?;
    let out_listed = terms.token_out == Address::ZERO
        || (sepolia_token_meta(terms.token_out).is_some() && ceiling(terms.token_out).is_some());
    if !out_listed || terms.route_out() == terms.token_in {
        return Err(BatchError::BadSwap);
    }
    let usd_scale = U256::from(10u8).pow(U256::from(meta_in.decimals));
    let usd_micros = terms
        .amount_in
        .saturating_mul(U256::from(meta_in.rate_usd_micros));
    if terms.amount_in.is_zero()
        || terms.amount_in > max_in
        || meta_in.rate_usd_micros == 0
        || usd_micros > U256::from(MAX_IN_USD_MICROS).saturating_mul(usd_scale)
    {
        return Err(BatchError::SwapAmountLimit);
    }
    Ok(())
}

pub(crate) fn check(
    tx: &BatchTx,
    terms: &Terms,
    from: Address,
    now_s: u64,
) -> Result<Route, BatchError> {
    let (access_list, priority_fee, max_fee) = match tx {
        BatchTx::Plain(tx) => (
            &tx.access_list,
            tx.max_priority_fee_per_gas,
            tx.max_fee_per_gas,
        ),
        BatchTx::Upgrade(tx) => (
            &tx.access_list,
            tx.max_priority_fee_per_gas,
            tx.max_fee_per_gas,
        ),
    };
    if !access_list.is_empty()
        || priority_fee > max_fee
        || tx.gas_limit() > batch_decode::MAX_TX_GAS
    {
        return Err(BatchError::BadSwap);
    }
    check_terms(terms)?;
    if terms.min_out.is_zero() {
        return Err(BatchError::BadSwap);
    }

    let calls = batch_decode::executions(tx.input())?;
    let [approve, swap, reset] = calls.as_slice() else {
        return Err(BatchError::BadSwap);
    };
    let venue = VENUES
        .iter()
        .find(|v| v.router == swap.target)
        .ok_or(BatchError::BadSwap)?;
    if calls.iter().any(|call| !call.value.is_zero()) {
        return Err(BatchError::BadSwap);
    }
    for (call, amount) in [(approve, terms.amount_in), (reset, U256::ZERO)] {
        let a = strict::<approveCall>(&call.callData).ok_or(BatchError::BadSwap)?;
        if call.target != terms.token_in || a.spender != venue.router || a.amount != amount {
            return Err(BatchError::BadSwap);
        }
    }
    let (path, fees, deadline) = if venue.v3() {
        v3_route(&swap.callData, terms, from, now_s)?
    } else {
        v2_route(&swap.callData, terms, from, now_s)?
    };
    route_ok(venue, &path, &fees, terms)?;
    Ok(Route {
        venue,
        path,
        deadline: u64::try_from(deadline).map_err(|_| BatchError::SwapDeadline)?,
    })
}

type Decoded = (Vec<Address>, Vec<u32>, U256);

/// SwapRouter02: `multicall(deadline, [exactInputSingle | exactInput, unwrapWETH9 for ETH])`.
fn v3_route(data: &[u8], terms: &Terms, from: Address, now_s: u64) -> Result<Decoded, BatchError> {
    let multicall = strict::<multicallCall>(data).ok_or(BatchError::BadSwap)?;
    deadline_ok(multicall.deadline, now_s).map_err(|_| BatchError::SwapDeadline)?;
    let native = terms.token_out == Address::ZERO;
    let input = match multicall.data.as_slice() {
        [input] if !native => input,
        [input, unwrap] if native => {
            let unwrap = strict::<unwrapWETH9Call>(unwrap).ok_or(BatchError::BadSwap)?;
            if unwrap.recipient != from || unwrap.amountMinimum != terms.min_out {
                return Err(BatchError::BadSwap);
            }
            input
        }
        _ => return Err(BatchError::BadSwap),
    };
    let recipient = if native { ROUTER_SELF } else { from };
    let (path, fees, to, amount_in, min_out) =
        if let Some(call) = strict::<exactInputSingleCall>(input) {
            let p = call.params;
            if !p.sqrtPriceLimitX96.is_zero() {
                return Err(BatchError::BadSwap);
            }
            let fees = vec![p.fee.to::<u32>()];
            (
                vec![p.tokenIn, p.tokenOut],
                fees,
                p.recipient,
                p.amountIn,
                p.amountOutMinimum,
            )
        } else if let Some(call) = strict::<exactInputCall>(input) {
            let p = call.params;
            let (path, fees) = v3_path(&p.path).ok_or(BatchError::BadSwap)?;
            (path, fees, p.recipient, p.amountIn, p.amountOutMinimum)
        } else {
            return Err(BatchError::BadSwap);
        };
    if to != recipient || amount_in != terms.amount_in || min_out != terms.min_out {
        return Err(BatchError::BadSwap);
    }
    Ok((path, fees, multicall.deadline))
}

/// Router02: `swapExactTokensForTokens`, or `swapExactTokensForETH` for ETH output.
fn v2_route(data: &[u8], terms: &Terms, from: Address, now_s: u64) -> Result<Decoded, BatchError> {
    let (amount_in, min_out, path, to, deadline) = if terms.token_out == Address::ZERO {
        let c = strict::<swapExactTokensForETHCall>(data).ok_or(BatchError::BadSwap)?;
        (c.amountIn, c.amountOutMin, c.path, c.to, c.deadline)
    } else {
        let c = strict::<swapExactTokensForTokensCall>(data).ok_or(BatchError::BadSwap)?;
        (c.amountIn, c.amountOutMin, c.path, c.to, c.deadline)
    };
    deadline_ok(deadline, now_s).map_err(|_| BatchError::SwapDeadline)?;
    if to != from || amount_in != terms.amount_in || min_out != terms.min_out {
        return Err(BatchError::BadSwap);
    }
    Ok((path, Vec::new(), deadline))
}

/// A V3 packed path: address, then (3-byte fee, address) per hop.
fn v3_path(packed: &[u8]) -> Option<(Vec<Address>, Vec<u32>)> {
    if packed.len() < 43 || !(packed.len() - 20).is_multiple_of(23) {
        return None;
    }
    let hops = (packed.len() - 20) / 23;
    let path = (0..=hops)
        .map(|i| Address::from_slice(&packed[i * 23..i * 23 + 20]))
        .collect();
    let fees = (0..hops)
        .map(|i| {
            let f = &packed[i * 23 + 20..i * 23 + 23];
            u32::from_be_bytes([0, f[0], f[1], f[2]])
        })
        .collect();
    Some((path, fees))
}

/// The route starts at the input, ends at the output, uses only listed, pinned tokens once each, and only
/// the venue's fee tiers.
fn route_ok(
    venue: &Venue,
    path: &[Address],
    fees: &[u32],
    terms: &Terms,
) -> Result<(), BatchError> {
    let distinct = path.iter().enumerate().all(|(i, t)| !path[..i].contains(t));
    let fees_ok = match (venue.v3(), fees) {
        (false, []) => true,
        (true, [fee]) => venue.fee_tiers.contains(fee),
        (true, hops) => hops.iter().all(|f| venue.hop_fee_tiers.contains(f)),
        (false, _) => false,
    };
    let ok = (2..=MAX_PATH).contains(&path.len())
        && path.first() == Some(&terms.token_in)
        && path.last() == Some(&terms.route_out())
        && path
            .iter()
            .all(|t| sepolia_token_meta(*t).is_some() && ceiling(*t).is_some())
        && distinct
        && fees_ok
        && (!venue.v3() || fees.len() + 1 == path.len());
    if ok { Ok(()) } else { Err(BatchError::BadSwap) }
}
