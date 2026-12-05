// @pipeline sign
//! ENS names in a review. The wallet core reads a name in ENSIP-15 form itself (the spec version
//! viem uses in Node) and trusts only its own lookup through the bridge (`internal.ens.lookup`: ENS's
//! own Universal Resolver, verified reads), never an address a caller pairs with the name.

use alloy_primitives::Address;
use serde_json::Value;

const MAX_NAME_BYTES: usize = 255;

/// What the wallet's own lookup found for one name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnsLookup {
    Found {
        address: Address,
    },
    NoAddress,
    /// The lookup refused the name or failed; the text says why.
    Refused(String),
}

/// True when `s` is written as a `.eth` name, so it must resolve through ENS and nowhere else.
pub fn is_ens_like(s: &str) -> bool {
    s.trim().to_lowercase().ends_with(".eth")
}

/// The ENSIP-15 form of a `.eth` name, or why it isn't one.
pub fn normalize(name: &str) -> Result<String, String> {
    let n = ens_normalize::ens_normalize(name.trim())
        .map_err(|e| format!("That isn't a valid ENS name ({e})."))?;
    if !n.ends_with(".eth") || n == "eth" {
        return Err("PAWS reads only .eth names.".to_owned());
    }
    if n.len() > MAX_NAME_BYTES {
        return Err("That ENS name is too long.".to_owned());
    }
    Ok(n)
}

/// The label registered under `.eth` ("evil" in "vitalik.eth.evil.eth" and in "evil.eth").
pub fn registered_label(name: &str) -> &str {
    name.rsplit('.').nth(1).unwrap_or(name)
}

/// The registered name a subname hangs off ("evil.eth" for "vitalik.eth.evil.eth"); None for a
/// name registered directly under `.eth`.
pub fn registered_parent(name: &str) -> Option<&str> {
    let mut parts = name.rsplitn(3, '.');
    let (_tld, _label, sub) = (parts.next()?, parts.next()?, parts.next()?);
    Some(&name[sub.len() + 1..])
}

/// A look-alike key: lower case, ASCII letters and digits only, with the confusions ENSIP-15 allows
/// folded together (0/o, 1/i/l, 3/e, 4/a, 5/s, 8/b, rn/m, vv/w, cl/d). Two different names with the
/// same non-empty key look alike at a glance.
pub fn skeleton(s: &str) -> String {
    let folded: String = s
        .to_lowercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| match c {
            '0' => 'o',
            '1' | 'i' => 'l',
            '3' => 'e',
            '4' => 'a',
            '5' => 's',
            '8' => 'b',
            c => c,
        })
        .collect();
    folded
        .replace("rn", "m")
        .replace("vv", "w")
        .replace("cl", "d")
}

/// Reads the bridge's `internal.ens.lookup` answer for `name` (already normalised here). The bridge
/// must have read the same name: if its ENSIP-15 form differs from ours, the answer is refused.
pub fn parse_lookup(name: &str, answer: &Value) -> EnsLookup {
    if answer["name"].as_str() != Some(name) {
        return EnsLookup::Refused(format!(
            "The wallet and the network side read {name} differently, so it isn't used."
        ));
    }
    match &answer["address"] {
        Value::Null => EnsLookup::NoAddress,
        Value::String(a) => match a.parse::<Address>() {
            Ok(address) if address != Address::ZERO => EnsLookup::Found { address },
            _ => EnsLookup::Refused(format!(
                "ENS gave an answer for {name} that PAWS can't read."
            )),
        },
        _ => EnsLookup::Refused(format!(
            "ENS gave an answer for {name} that PAWS can't read."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalises_like_ens() {
        assert_eq!(normalize(" Alice.ETH ").unwrap(), "alice.eth");
        // an invisible character is dropped, so it can't make a different name from the one shown
        assert_eq!(normalize("al\u{200b}ice.eth").unwrap(), "alice.eth");
        assert_eq!(normalize("caf\u{e9}.eth").unwrap(), "caf\u{e9}.eth");
    }

    #[test]
    fn refuses_what_ens_refuses() {
        for bad in [
            "alice.com",
            "eth",
            "alice..eth",
            "p\u{430}ypal.eth",                        // Latin mixed with Cyrillic
            "\u{430}\u{440}\u{440}\u{4cf}\u{435}.eth", // all-Cyrillic look-alike of "apple"
            &format!("{}.eth", "a".repeat(252)),
        ] {
            assert!(normalize(bad).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn only_dot_eth_text_is_an_ens_name() {
        assert!(is_ens_like("Alice.ETH"));
        assert!(!is_ens_like("Alice"));
        assert!(!is_ens_like("0x52908400098527886E0F7030069857D2E4169EE7"));
    }

    #[test]
    fn finds_the_registered_name_behind_a_subname() {
        assert_eq!(registered_parent("vitalik.eth.evil.eth"), Some("evil.eth"));
        assert_eq!(registered_parent("pay.bob.eth"), Some("bob.eth"));
        assert_eq!(registered_parent("bob.eth"), None);
        assert_eq!(registered_label("vitalik.eth.evil.eth"), "evil");
        assert_eq!(registered_label("bob.eth"), "bob");
    }

    #[test]
    fn look_alikes_share_a_key_and_different_names_dont() {
        for (a, b) in [
            ("vitalik", "vita1ik"),
            ("metamask", "rnetamask"),
            ("paypal", "paypa1"),
            ("Bob", "b0b"),
            ("wallet", "vvallet"),
            ("cloud", "doud"),
        ] {
            assert_eq!(skeleton(a), skeleton(b), "{a} / {b}");
        }
        assert_ne!(skeleton("alice"), skeleton("bob"));
        assert_eq!(skeleton("\u{1F525}"), "");
    }

    #[test]
    fn reads_the_bridge_answer_strictly() {
        let a = "0x52908400098527886E0F7030069857D2E4169EE7";
        let found = parse_lookup("alice.eth", &json!({ "name": "alice.eth", "address": a }));
        assert_eq!(
            found,
            EnsLookup::Found {
                address: a.parse().unwrap()
            }
        );
        assert_eq!(
            parse_lookup(
                "alice.eth",
                &json!({ "name": "alice.eth", "address": null })
            ),
            EnsLookup::NoAddress
        );
        // Node read another name (a different ENSIP-15 form): refused
        assert!(matches!(
            parse_lookup("alice.eth", &json!({ "name": "aiice.eth", "address": a })),
            EnsLookup::Refused(_)
        ));
        for bad in [
            json!("0x1234"),
            json!(Address::ZERO.to_checksum(None)),
            json!(7),
        ] {
            assert!(matches!(
                parse_lookup("alice.eth", &json!({ "name": "alice.eth", "address": bad })),
                EnsLookup::Refused(_)
            ));
        }
    }
}
