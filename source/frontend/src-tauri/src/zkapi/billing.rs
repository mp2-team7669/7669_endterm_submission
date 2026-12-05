//! Protocol v1 §5-6, as the client can know it; the same rules as `backend/src/llm/zkapiBilling.ts`. Amounts are
//! gwei. A request is known exactly when the client saw a 200 (with usage counts, or without: then its worst case);
//! an error or a lost reply is known only within [0, its worst case], because the client can't see whether the
//! body was released or which error frames the node counts as refusals.

/// The signed price terms (the offer's, checked against pins.json).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Terms {
    pub gwei_per_1k_in: u128,
    pub gwei_per_1k_out: u128,
    pub session_fee_gwei: u128,
    pub reserve_margin_tokens: u128,
    pub prompt_margin_tokens: u128,
}

/// One request as sent: its model's signed context length, its token cap and its body length in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shape {
    pub context_length: u128,
    pub max_tokens: u128,
    pub body_len: u128,
}

/// What the client saw of one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Seen {
    /// A 200 with the provider's usage counts (prompt, completion), or without them.
    Ok(Option<(u128, u128)>),
    /// An error status, or no reply at all.
    Unknown,
}

/// A charge known within `lo..=hi`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub lo: u128,
    pub hi: u128,
}

impl Terms {
    /// The most one request can cost, without the fee.
    pub fn worst(&self, r: Shape) -> u128 {
        let prompt = r.context_length.min(r.body_len + self.prompt_margin_tokens);
        (prompt * self.gwei_per_1k_in
            + (r.max_tokens + self.reserve_margin_tokens) * self.gwei_per_1k_out)
            .div_ceil(1000)
    }

    /// One request's charge as the client can know it (cached tokens bill at `in`: they are in `prompt`).
    pub fn request(&self, r: Shape, seen: Seen) -> Range {
        let worst = self.worst(r);
        match seen {
            Seen::Ok(Some((prompt, completion))) => {
                let exact = (prompt * self.gwei_per_1k_in + completion * self.gwei_per_1k_out)
                    .div_ceil(1000)
                    .min(worst);
                Range {
                    lo: exact,
                    hi: exact,
                }
            }
            Seen::Ok(None) => Range {
                lo: worst,
                hi: worst,
            },
            Seen::Unknown => Range { lo: 0, hi: worst },
        }
    }

    /// The connection's charge: the fee once there is a request, at most the budget; 0 without requests.
    pub fn connection(&self, budget: u128, requests: &[Range]) -> Range {
        if requests.is_empty() {
            return Range { lo: 0, hi: 0 };
        }
        let fee = self.session_fee_gwei;
        Range {
            lo: (fee + requests.iter().map(|r| r.lo).sum::<u128>()).min(budget),
            hi: (fee + requests.iter().map(|r| r.hi).sum::<u128>()).min(budget),
        }
    }

    /// Whether the node admits a request of this worst case after `spent` (0 before the first request), §5. The node
    /// decides; the vector tests check the rule is the one this client prices with.
    #[cfg(test)]
    pub fn admits(&self, budget: u128, spent: u128, worst: u128) -> bool {
        let fee = if spent == 0 { self.session_fee_gwei } else { 0 };
        spent + fee + worst <= budget
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const SETTLEMENT: &str =
        include_str!("../../../../ZKRoutstr-API/protocol/vectors/settlement.json");
    const CONNECTION: &str =
        include_str!("../../../../ZKRoutstr-API/protocol/vectors/connection.json");

    fn terms(v: &Value) -> Terms {
        let n = |p: &str| {
            v.pointer(p)
                .and_then(Value::as_u64)
                .map(u128::from)
                .unwrap()
        };
        Terms {
            gwei_per_1k_in: n("/terms/peg/gwei_per_1k_in"),
            gwei_per_1k_out: n("/terms/peg/gwei_per_1k_out"),
            session_fee_gwei: n("/terms/peg/session_fee_gwei"),
            reserve_margin_tokens: n("/terms/reserve_margin_tokens"),
            prompt_margin_tokens: n("/terms/prompt_margin_tokens"),
        }
    }
    /// None when the model has no signed context length.
    fn shape(v: &Value, r: &Value) -> Option<Shape> {
        let n = |k: &str| u128::from(r[k].as_u64().unwrap());
        let context = v["terms"]["context_lengths"][r["model"].as_str().unwrap()].as_u64()?;
        Some(Shape {
            context_length: u128::from(context),
            max_tokens: n("max_tokens"),
            body_len: n("body_len"),
        })
    }
    /// What the client sees of a usage frame.
    fn seen(f: &Value) -> Seen {
        let clean = f.get("error_status").is_none()
            && f.get("refused").is_none()
            && f.get("flat").is_none();
        match (f.get("usage"), clean) {
            (Some(u), true) => Seen::Ok(
                match (u["prompt_tokens"].as_u64(), u["completion_tokens"].as_u64()) {
                    (Some(p), Some(c)) => Some((u128::from(p), u128::from(c))),
                    _ => None,
                },
            ),
            _ => Seen::Unknown,
        }
    }
    fn gwei(v: &Value, k: &str) -> u128 {
        u128::from(v[k].as_u64().unwrap())
    }

    #[test]
    fn reproduces_every_settlement_vector() {
        let v: Value = serde_json::from_str(SETTLEMENT).unwrap();
        assert_eq!(v["protocol"], 1);
        let t = terms(&v);
        for c in v["cases"].as_array().unwrap() {
            let name = c["name"].as_str().unwrap();
            let s = shape(&v, &c["request"]).unwrap();
            assert_eq!(t.worst(s), gwei(c, "worst_case_gwei"), "{name}");
            let r = t.request(s, seen(&c["usage_frame"]));
            let charge = gwei(c, "charge_gwei");
            assert!(
                r.lo <= charge && charge <= r.hi,
                "{name}: {r:?} vs {charge}"
            );
            if matches!(seen(&c["usage_frame"]), Seen::Ok(_)) {
                assert_eq!(
                    r,
                    Range {
                        lo: charge,
                        hi: charge
                    },
                    "{name}"
                );
            }
        }
    }

    #[test]
    fn reproduces_every_connection_vector() {
        let v: Value = serde_json::from_str(CONNECTION).unwrap();
        assert_eq!(v["protocol"], 1);
        let t = terms(&v);
        for c in v["cases"].as_array().unwrap() {
            let name = c["name"].as_str().unwrap();
            let budget = gwei(c, "budget_gwei");
            let mut ranges = Vec::new();
            let mut spent = 0;
            for r in c["requests"].as_array().unwrap() {
                let admitted = r["admitted"].as_bool() != Some(false);
                let Some(s) = shape(&v, &r["request"]) else {
                    assert!(
                        !admitted,
                        "{name}: a model without a signed context is refused"
                    );
                    continue;
                };
                assert_eq!(t.admits(budget, spent, t.worst(s)), admitted, "{name}");
                if !admitted {
                    continue;
                }
                assert_eq!(t.worst(s), gwei(r, "worst_case_gwei"), "{name}");
                let range = t.request(s, seen(&r["usage_frame"]));
                ranges.push(range);
                spent = t.connection(budget, &ranges).hi;
                if range.lo == range.hi {
                    assert_eq!(spent, gwei(r, "spent_gwei"), "{name}");
                }
            }
            let total = t.connection(budget, &ranges);
            let charge = gwei(c, "charge_gwei");
            assert!(total.lo <= charge && charge <= total.hi, "{name}");
            assert_eq!(
                c["outcome"],
                if ranges.is_empty() {
                    "unissued"
                } else {
                    "measured"
                },
                "{name}"
            );
        }
    }

    #[test]
    fn a_lost_reply_is_bounded_by_its_worst_case() {
        let v: Value = serde_json::from_str(CONNECTION).unwrap();
        let t = terms(&v);
        let s = Shape {
            context_length: 1_048_576,
            max_tokens: 2000,
            body_len: 2400,
        };
        let ranges = [
            t.request(s, Seen::Ok(Some((27, 91)))),
            t.request(s, Seen::Unknown),
        ];
        assert_eq!(
            t.connection(100_000, &ranges),
            Range {
                lo: 50 + 17,
                hi: 50 + 17 + 446
            }
        );
    }
}
