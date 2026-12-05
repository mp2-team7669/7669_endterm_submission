// @pipeline sign
//! EIP-191 signatures over user-reviewed text or document metadata.
use super::*;

const MAX_TEXT_CHARS: usize = 4000;
const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MessageInput {
    wallet: String,
    address: String,
    request: MessageRequest,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum MessageRequest {
    Text {
        text: String,
    },
    Document {
        name: String,
        size: u64,
        sha256: String,
    },
}

/// Characters that show as nothing: controls, bidi and zero-width marks, fillers, and the TAG block and variation
/// selectors supplement, which can carry a whole hidden text (DOC-02).
fn hidden(character: char) -> bool {
    (character.is_control() && !matches!(character, '\t' | '\n'))
        || matches!(character, '\u{00ad}' | '\u{061c}' | '\u{115f}' | '\u{1160}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{3164}' | '\u{feff}' | '\u{ffa0}' | '\u{e0000}'..='\u{e007f}' | '\u{e0100}'..='\u{e01ef}')
}

/// Text only the wallet itself signs (`sign_text`): its approvals ("PAWS …") and payment requests ("Payment request
/// v1/v2", DOC-13: a signature over that text is a valid payment link). Read after NFKC, so fullwidth "ＰＡＷＳ" counts.
fn reserved(text: &str) -> Option<&'static str> {
    use unicode_normalization::UnicodeNormalization;
    let folded = text.trim().nfkc().collect::<String>().to_lowercase();
    if let Some(rest) = folded.strip_prefix("paws")
        && !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_')
    {
        return Some("Text starting with “PAWS” is reserved for the wallet's own approvals.");
    }
    folded
        .starts_with("payment request")
        .then_some("Payment requests are signed only through Request payment, not as text.")
}

impl MessageRequest {
    /// The exact text to sign. `own`: Rust's own text (`sign_text`), which may use the reserved openings.
    fn message(self, own: bool) -> Result<String, AppError> {
        match self {
            Self::Text { text } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return Err(refuse("Write something to sign."));
                }
                if text.encode_utf16().count() > MAX_TEXT_CHARS {
                    return Err(refuse(
                        "The text is too long to sign (over 4000 characters).",
                    ));
                }
                if text.chars().any(hidden) {
                    return Err(refuse(
                        "The text has hidden or control characters. Remove them and try again.",
                    ));
                }
                if !own && let Some(why) = reserved(trimmed) {
                    return Err(refuse(why));
                }
                let lower = trimmed.to_ascii_lowercase();
                let hash = lower.strip_prefix("0x").unwrap_or(&lower);
                if hash.len() >= 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(refuse(
                        "A bare hash can't be signed: you couldn't see what it stands for.",
                    ));
                }
                if lower.contains("wants you to sign in with your ethereum account") {
                    return Err(refuse("Website sign-in messages can't be signed here."));
                }
                Ok(text)
            }
            Self::Document { name, size, sha256 } => {
                if name.is_empty()
                    || name.encode_utf16().count() > 255
                    || size > MAX_FILE_BYTES
                    || sha256.len() != 64
                    || !sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    return Err(refuse("Nothing valid to sign."));
                }
                // a name holding another "sha256:" reads as a second digest line on the screen
                if name
                    .chars()
                    .any(|c| hidden(c) || c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                    || name.to_lowercase().contains("sha256:")
                {
                    return Err(refuse(
                        "The file name has hidden or control characters. Remove them and try again.",
                    ));
                }
                Ok(format!(
                    "Document signature\nfile: {name}\nsize: {size} bytes\nsha256: {sha256}"
                ))
            }
        }
    }
}

pub(crate) async fn sign_message(
    backend: &Backend,
    storage: &Storage,
    params: &mut Value,
) -> Result<Value, AppError> {
    let pin = match params.as_object_mut().and_then(|data| data.remove("pin")) {
        Some(Value::String(pin)) => Zeroizing::new(pin),
        _ => return Err(refuse("'pin' is required.")),
    };
    secrets::validate_pin(&pin).map_err(refuse)?;
    let input: MessageInput = serde_json::from_value(std::mem::take(params))
        .map_err(|_| refuse("Nothing valid to sign."))?;
    let wallet = wallet_name(&input.wallet)?.to_owned();
    let address: Address = input
        .address
        .parse()
        .map_err(|_| refuse("'address' must be an address."))?;
    let message = input.request.message(false)?;

    check_pause(backend).await?;
    let signature = sign_checked(storage, wallet, address, pin, message).await?;
    // Key derivation can take time. Withhold the result if pause was activated while signing.
    check_pause(backend).await?;
    Ok(signature)
}

/// Signs Rust's own text (`text`, never the caller's) with `address` through `message.sign`'s path:
/// the text rules (its reserved openings allowed), the pause checked before and after, `sign_checked` with its recovery check.
/// The v2 payment request (`payment_links.rs`) uses it; returns the 65-byte signature.
pub(crate) async fn sign_text(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    address: Address,
    pin: Zeroizing<String>,
    text: String,
) -> Result<[u8; 65], AppError> {
    let wallet = wallet_name(wallet)?.to_owned();
    let message = MessageRequest::Text { text }.message(true)?;
    check_pause(backend).await?;
    let signed = sign_checked(storage, wallet, address, pin, message).await?;
    check_pause(backend).await?;
    signed
        .get("signature")
        .and_then(Value::as_str)
        .and_then(|s| hex::decode(s.trim_start_matches("0x")).ok())
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| refuse("Signing failed."))
}

async fn check_pause(backend: &Backend) -> Result<(), AppError> {
    // The sidecar owns the emergency pause. This local status query carries no wallet data.
    let status = backend.call("pause.status", json!({})).await?;
    if status.get("paused").and_then(Value::as_bool) != Some(false) {
        return Err(refuse(
            "Wallet signing is paused or its status is unavailable.",
        ));
    }
    Ok(())
}

async fn sign_checked(
    storage: &Storage,
    wallet: String,
    address: Address,
    pin: Zeroizing<String>,
    message: String,
) -> Result<Value, AppError> {
    // The text may be private: the ledger keeps its EIP-191 hash only.
    let what = json!({
        "purpose": "message",
        "wallet": wallet,
        "from": address,
        "messageHash": alloy_primitives::eip191_hash_message(message.as_bytes()),
    });
    let outcome = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
            let file = store::key_file(dir, &wallet).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let record = store::record(dir, profile, &wallet).map_err(refuse)?;
            let account = record
                .accounts
                .iter()
                .find(|account| account.address.parse().ok() == Some(address))
                .ok_or_else(|| refuse("This wallet has no such account."))?;
            let signer = sign::signer(&secret, account.index).map_err(refuse)?;
            let signature = signer
                .sign_message_sync(message.as_bytes())
                .map_err(|_| refuse("Signing failed."))?;
            if signature.recover_address_from_msg(message.as_bytes()).ok() != Some(address) {
                return Err(refuse("The signature didn't match the selected account."));
            }
            Ok(json!({
                "message": message,
                "signature": format!("0x{}", hex::encode(signature.as_bytes())),
                "signer": address.to_checksum(None),
            }))
        })
        .await;
    storage
        .ledger_signing(what, &outcome, |r| json!({ "signature": r["signature"] }))
        .await;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::Signature;

    fn text(text: &str) -> Result<String, AppError> {
        MessageRequest::Text {
            text: text.to_owned(),
        }
        .message(false)
    }

    fn document(name: &str, size: u64, sha256: String) -> Result<String, AppError> {
        MessageRequest::Document {
            name: name.to_owned(),
            size,
            sha256,
        }
        .message(false)
    }

    #[test]
    fn builds_the_exact_reviewed_text_or_document_message() {
        assert_eq!(
            text("  Approved.\nAlice\t ").unwrap(),
            "  Approved.\nAlice\t "
        );
        let digest = "ab".repeat(32);
        assert_eq!(
            document("report.pdf", 12, digest.clone()).unwrap(),
            format!("Document signature\nfile: report.pdf\nsize: 12 bytes\nsha256: {digest}")
        );
    }

    #[test]
    fn rejects_hidden_text_protected_approvals_and_blind_signing() {
        for value in [
            "",
            "  pAwS  transfer policy",
            "example.com wants you to sign in with your Ethereum account:",
            "invoice\u{202e}fdp.exe",
            "a\u{061c}b",
            "pay\u{200b}me",
            "a\u{0007}b",
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            // DOC-02: an instruction in TAG characters
            "send to Alice\u{e0049}\u{e0067}\u{e006e}",
            "a\u{e0101}b",
            // fullwidth "PAWS", and a payment request's text (DOC-13: its signature is a valid link)
            "ＰＡＷＳ spending policy v2",
            "Payment request v2\nRequest ID: 00",
            " payment REQUEST v1\nPay to: 0x0",
        ] {
            assert!(text(value).is_err(), "unexpectedly accepted {value:?}");
        }
        for value in [
            "pawsome day",
            "My payment request for lunch",
            "❤\u{fe0f} thanks",
        ] {
            assert!(text(value).is_ok(), "unexpectedly refused {value:?}");
        }
        let own = |t: &str| MessageRequest::Text { text: t.to_owned() }.message(true);
        assert!(own("Payment request v2\nRequest ID: 00").is_ok());
        assert!(own("Payment request v2\u{e0041}").is_err());
        let digest = "ab".repeat(32);
        assert!(text(&"a".repeat(4001)).is_err());
        assert!(document("report\nfile: other.pdf", 12, digest.clone()).is_err());
        assert!(document("report\u{2028}file: other.pdf", 12, digest.clone()).is_err());
        assert!(document("report.pdf sha256: 00ff", 12, digest.clone()).is_err());
        assert!(document("report.pdf", MAX_FILE_BYTES + 1, digest).is_err());
        assert!(document("report.pdf", 12, "AB".repeat(32)).is_err());
        assert!(serde_json::from_value::<MessageInput>(json!({"wallet": "test", "address": Address::ZERO.to_checksum(None), "request": {"kind":"typedData"}})).is_err());
    }

    #[test]
    fn requires_the_pin_and_signs_only_for_the_selected_wallet_account() {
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
            let wallet = "signing-test";
            crate::commands::wallet::manage(&storage, "wallet.import".into(), json!({
                "name": wallet, "passphrase": "1234", "mnemonic": "test test test test test test test test test test test junk"
            })).await.unwrap();
            let accounts = crate::commands::wallet::manage(
                &storage,
                "wallet.addAccount".into(),
                json!({"name":wallet,"label":"Savings"}),
            )
            .await
            .unwrap();
            let account: Address = accounts["accounts"][1]["address"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            let message = document("report.pdf", 12, "ab".repeat(32)).unwrap();
            let sign = |address, pin: &str| {
                sign_checked(
                    &storage,
                    wallet.into(),
                    address,
                    Zeroizing::new(pin.to_owned()),
                    message.clone(),
                )
            };

            assert!(
                sign(account, "9999")
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("Wrong PIN")
            );
            assert!(
                sign(Address::ZERO, "1234")
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("no such account")
            );
            let signed = sign(account, "1234").await.unwrap();
            let signature: Signature = signed["signature"].as_str().unwrap().parse().unwrap();
            assert_eq!(signed["message"], message);
            assert_eq!(signed["signer"], account.to_checksum(None));
            assert_eq!(
                signature
                    .recover_address_from_msg(message.as_bytes())
                    .unwrap(),
                account
            );
            storage.lock().await.unwrap();
            assert!(sign(account, "1234").await.is_err());
        });
    }
}
