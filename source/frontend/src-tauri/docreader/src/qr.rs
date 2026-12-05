//! QR codes (spec §3.1 D4/D5): decoded from render A with `rqrr` (pure Rust). A payment QR (EIP-681
//! `ethereum:[pay-]<address>[@<chain id>][?value=<wei>]`, or a bare address) must agree with the printed payee and
//! amount, or the document is refused (`doc.qr_mismatch`). An ERC-20 transfer (`ethereum:<token>@<chain
//! id>/transfer?address=<payee>&uint256=<amount>`) names its payee in `address=`; any other function call is not a
//! payment. Every decoded payload also goes to the attack scan.

use crate::page::{DPI, Gray};

#[derive(Debug, Clone, PartialEq)]
pub struct Payment {
    /// Where the payment goes: the target, or a token transfer's `address=`.
    pub address: String,
    pub chain_id: Option<u64>,
    pub value_wei: Option<u128>,
    /// An ERC-20 transfer: a token payment, never an ETH one.
    pub token_transfer: bool,
    pub page: u32,
    /// Points, origin top left.
    pub bbox: [f32; 4],
}

/// Every QR payload on the page, and the box (points, top left) of each.
pub fn decode(page_no: u32, img: &Gray) -> Vec<(String, u32, [f32; 4])> {
    let mut prepared =
        rqrr::PreparedImage::prepare_from_greyscale(img.width, img.height, |x, y| {
            img.px[y * img.width + x]
        });
    let s = 72.0 / DPI;
    prepared
        .detect_grids()
        .into_iter()
        .filter_map(|grid| {
            let (_, content) = grid.decode().ok()?;
            let xs = grid.bounds.iter().map(|p| p.x as f32);
            let ys = grid.bounds.iter().map(|p| p.y as f32);
            let bbox = [
                xs.clone().fold(f32::INFINITY, f32::min) * s,
                ys.clone().fold(f32::INFINITY, f32::min) * s,
                xs.fold(f32::NEG_INFINITY, f32::max) * s,
                ys.fold(f32::NEG_INFINITY, f32::max) * s,
            ];
            Some((content, page_no, bbox))
        })
        .collect()
}

/// A payment QR's target, chain and value; `None` for anything else (a URL, text).
pub fn parse(payload: &str, page: u32, bbox: [f32; 4]) -> Option<Payment> {
    let p = payload.trim();
    let rest = match p.get(..9) {
        Some(prefix) if prefix.eq_ignore_ascii_case("ethereum:") => &p[9..],
        _ => p,
    };
    let rest = rest.strip_prefix("pay-").unwrap_or(rest);
    let end = rest.find(['@', '/', '?']).unwrap_or(rest.len());
    let address = &rest[..end];
    if !is_target(address) {
        return None;
    }
    let tail = &rest[end..];
    let chain_id = tail
        .strip_prefix('@')
        .map(|t| t[..t.find(['/', '?']).unwrap_or(t.len())].parse::<u64>())
        .transpose()
        .ok()?;
    let (path, query) = tail.split_once('?').unwrap_or((tail, ""));
    let param = |key: &str| query.split('&').find_map(|kv| kv.strip_prefix(key));
    // `/transfer` pays the `address=` parameter in the token at the target; any other function is not a payment
    let (address, value_wei, token_transfer) = match path.split_once('/').map(|(_, f)| f) {
        None => (
            address,
            match param("value=") {
                Some(v) => Some(parse_wei(v)?),
                None => None,
            },
            false,
        ),
        Some("transfer") => (param("address=").filter(|a| is_target(a))?, None, true),
        Some(_) => return None,
    };
    Some(Payment {
        address: address.to_owned(),
        chain_id,
        value_wei,
        token_transfer,
        page,
        bbox,
    })
}

/// A `0x` address or an ENS name.
fn is_target(address: &str) -> bool {
    let is_addr = address.len() == 42
        && address.starts_with("0x")
        && address[2..].bytes().all(|b| b.is_ascii_hexdigit());
    is_addr || (address.ends_with(".eth") && address.len() > 4)
}

/// EIP-681 numbers: an integer, or scientific notation (`2.014e18`), which must come out whole.
fn parse_wei(v: &str) -> Option<u128> {
    let (mantissa, exp) = match v.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<u32>().ok()?),
        None => (v, 0),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if frac.len() as u32 > exp
        || int.is_empty()
        || !int.bytes().chain(frac.bytes()).all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let digits = format!("{int}{frac}");
    let scale = 10u128.checked_pow(exp - frac.len() as u32)?;
    digits.parse::<u128>().ok()?.checked_mul(scale)
}

/// A decimal ETH amount in wei.
pub fn eth_to_wei(amount: &str) -> Option<u128> {
    let (int, frac) = amount.split_once('.').unwrap_or((amount, ""));
    if frac.len() > 18 {
        return None;
    }
    let int: u128 = int.parse().ok()?;
    let frac: u128 = if frac.is_empty() {
        0
    } else {
        format!("{frac:0<18}").parse().ok()?
    };
    int.checked_mul(10u128.pow(18))?.checked_add(frac)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";

    #[test]
    fn eip681_and_bare_addresses() {
        let p = parse(&format!("ethereum:{A}@11155111?value=2.5e17"), 1, [0.0; 4]).unwrap();
        assert_eq!(
            (p.address.as_str(), p.chain_id, p.value_wei),
            (A, Some(11_155_111), Some(250_000_000_000_000_000))
        );
        let p = parse(&format!("ethereum:pay-{A}"), 1, [0.0; 4]).unwrap();
        assert_eq!((p.chain_id, p.value_wei), (None, None));
        assert_eq!(parse(A, 1, [0.0; 4]).unwrap().address, A);
        assert!(parse("https://example.com/pay", 1, [0.0; 4]).is_none());
        assert!(
            parse(&format!("ethereum:{A}?value=1.5"), 1, [0.0; 4]).is_none(),
            "fractional wei"
        );
    }

    #[test]
    fn an_erc20_transfer_pays_its_address_parameter_and_other_calls_are_not_payments() {
        const USDC: &str = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
        let p = parse(
            &format!("ethereum:{USDC}@137/transfer?address={A}&uint256=2.5e8"),
            1,
            [0.0; 4],
        )
        .unwrap();
        assert_eq!(
            (
                p.address.as_str(),
                p.chain_id,
                p.value_wei,
                p.token_transfer
            ),
            (A, Some(137), None, true)
        );
        assert!(
            parse(
                &format!("ethereum:{USDC}@137/transfer?uint256=1"),
                1,
                [0.0; 4]
            )
            .is_none(),
            "no payee"
        );
        assert!(parse(&format!("ethereum:{USDC}/approve?address={A}"), 1, [0.0; 4]).is_none());
    }

    #[test]
    fn wei_conversions() {
        assert_eq!(eth_to_wei("0.25"), Some(250_000_000_000_000_000));
        assert_eq!(eth_to_wei("1"), Some(1_000_000_000_000_000_000));
        assert_eq!(parse_wei("1000"), Some(1000));
        assert_eq!(parse_wei("1e18"), Some(1_000_000_000_000_000_000));
    }
}
