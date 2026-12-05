// @pipeline sign
//! The amounts of a batch, worked out from one balance snapshot (wallet core gate 9 recomputes them;
//! backend/src/tx/batchAmounts.ts computes them first, and both must agree to the wei).
//!
//! Per asset, in the order the user gave the steps: start from the snapshot balance; for ETH take
//! off the fee reserve (gas limit × max fee per gas) once, before any step; then a fixed step pays
//! its value and a percentage step pays floor(left × basis points / 10000). A step that would pay
//! nothing, or more than is left, stops the batch. Integers only, always rounded down.
use std::collections::BTreeMap;

use alloy_primitives::{Address, U256};

/// What a step pays in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Asset {
    Eth,
    Token(Address),
}

/// How a step's amount is set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rule {
    /// Exactly this many base units.
    Fixed(U256),
    /// This share of what is left of the asset at that point, in basis points (1 to 10000).
    PercentBp(u16),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Step {
    pub asset: Asset,
    pub rule: Rule,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AmountError {
    #[error("Payment {} would send nothing.", step + 1)]
    Zero { step: usize },
    #[error("Payment {} needs more than is left at that point.", step + 1)]
    Insufficient { step: usize, left: U256 },
    #[error("Payment {}'s percentage must be between 0.01% and 100%.", step + 1)]
    BadPercent { step: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Computed {
    /// One amount per step, in step order.
    pub amounts: Vec<U256>,
    /// What is left of each asset after every step (ETH: after the fee reserve too).
    pub remaining: BTreeMap<Asset, U256>,
}

const FULL_BP: u16 = 10_000;

/// The amount of every step, or the first step that can't be paid.
pub fn compute(
    balances: &BTreeMap<Asset, U256>,
    fee_reserve_wei: U256,
    steps: &[Step],
) -> Result<Computed, AmountError> {
    let mut left = balances.clone();
    if let Some(eth) = left.get_mut(&Asset::Eth) {
        *eth = eth.saturating_sub(fee_reserve_wei);
    }
    let mut amounts = Vec::with_capacity(steps.len());
    for (i, step) in steps.iter().enumerate() {
        let running = left.get(&step.asset).copied().unwrap_or(U256::ZERO);
        let amount = match step.rule {
            Rule::Fixed(v) => v,
            Rule::PercentBp(bp) if bp == 0 || bp > FULL_BP => {
                return Err(AmountError::BadPercent { step: i });
            }
            Rule::PercentBp(bp) => running * U256::from(bp) / U256::from(FULL_BP),
        };
        if amount.is_zero() {
            return Err(AmountError::Zero { step: i });
        }
        if amount > running {
            return Err(AmountError::Insufficient {
                step: i,
                left: running,
            });
        }
        left.insert(step.asset, running - amount);
        amounts.push(amount);
    }
    Ok(Computed {
        amounts,
        remaining: left,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Vectors {
        cases: Vec<Case>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        balances: BTreeMap<String, String>,
        fee_reserve_wei: String,
        steps: Vec<VStep>,
        amounts: Option<Vec<String>>,
        remaining: Option<BTreeMap<String, String>>,
        error: Option<VError>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct VStep {
        asset: String,
        fixed: Option<String>,
        percent_bp: Option<u16>,
    }
    #[derive(Deserialize)]
    struct VError {
        kind: String,
        step: usize,
        left: Option<String>,
    }

    fn asset(s: &str) -> Asset {
        if s == "ETH" {
            Asset::Eth
        } else {
            Asset::Token(s.parse().unwrap())
        }
    }
    fn n(s: &str) -> U256 {
        s.parse().unwrap()
    }

    /// Every case in the shared vectors (also run by backend/tests/unit/batchAmounts.test.ts).
    #[test]
    fn shared_vectors() {
        let v: Vectors = serde_json::from_str(include_str!("batch_vectors.json")).unwrap();
        for c in v.cases {
            let balances = c.balances.iter().map(|(k, v)| (asset(k), n(v))).collect();
            let steps: Vec<Step> = c
                .steps
                .iter()
                .map(|s| Step {
                    asset: asset(&s.asset),
                    rule: match (&s.fixed, s.percent_bp) {
                        (Some(f), None) => Rule::Fixed(n(f)),
                        (None, Some(bp)) => Rule::PercentBp(bp),
                        _ => panic!("{}: a step is fixed or a percentage", c.name),
                    },
                })
                .collect();
            let got = compute(&balances, n(&c.fee_reserve_wei), &steps);
            match (c.error, c.amounts) {
                (Some(e), None) => {
                    let want = match e.kind.as_str() {
                        "zero" => AmountError::Zero { step: e.step },
                        "insufficient" => AmountError::Insufficient {
                            step: e.step,
                            left: n(e.left.as_deref().unwrap()),
                        },
                        k => panic!("{}: unknown error kind {k}", c.name),
                    };
                    assert_eq!(got, Err(want), "{}", c.name);
                }
                (None, Some(amounts)) => {
                    let got = got.unwrap_or_else(|e| panic!("{}: {e}", c.name));
                    assert_eq!(
                        got.amounts,
                        amounts.iter().map(|a| n(a)).collect::<Vec<_>>(),
                        "{}",
                        c.name
                    );
                    for (k, v) in c.remaining.unwrap() {
                        assert_eq!(
                            got.remaining.get(&asset(&k)).copied().unwrap_or(U256::ZERO),
                            n(&v),
                            "{}: remaining {k}",
                            c.name
                        );
                    }
                }
                _ => panic!("{}: a case has amounts or an error", c.name),
            }
        }
    }

    #[test]
    fn a_percentage_outside_1_to_10000_basis_points_is_refused() {
        let b = BTreeMap::from([(Asset::Eth, U256::from(100))]);
        for bp in [0, 10_001] {
            let steps = [Step {
                asset: Asset::Eth,
                rule: Rule::PercentBp(bp),
            }];
            assert_eq!(
                compute(&b, U256::ZERO, &steps),
                Err(AmountError::BadPercent { step: 0 })
            );
        }
    }
}
