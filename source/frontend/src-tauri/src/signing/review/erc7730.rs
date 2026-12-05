// @pipeline sign
//! Subset ERC-7730 clear-signing interpreter backed by SHA-256-pinned bundled descriptors.
//!
//! Supported display formats: `tokenAmount`, `addressName`, `amount`, `date`, `enum`, `raw`.
//! Supported targets: EVM contract calldata (decoded directly from descriptor format signatures)
//! and EIP-712 typed data (for `Delegation`). Contracts or functions without a descriptor fall
//! back strictly to raw calldata labelled `"unknown contract"` — never guessing a name.

use std::collections::HashMap;
use std::sync::LazyLock;

use alloy_primitives::{Address, B256, TxKind, U256, keccak256};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::signing::CHAIN_ID;
use crate::signing::review::model::{
    DecodedField, Erc7730Contract, Erc7730Details, format_units, format_utc_datetime, short_addr,
};

const MANIFEST_JSON: &str = include_str!("descriptors/manifest.json");
const PINNED_MANIFEST_SHA256: &str =
    "4137188a611895f3257fd190c6a931ca9391182ec5f3e9c054930129730c1b2b";

const BUNDLED_FILES: &[(&str, &str)] = &[
    (
        "erc20-sepolia.json",
        include_str!("descriptors/erc20-sepolia.json"),
    ),
    (
        "weth9-sepolia.json",
        include_str!("descriptors/weth9-sepolia.json"),
    ),
    (
        "uniswap-v3-router-sepolia.json",
        include_str!("descriptors/uniswap-v3-router-sepolia.json"),
    ),
    (
        "uniswap-v2-router-sepolia.json",
        include_str!("descriptors/uniswap-v2-router-sepolia.json"),
    ),
    (
        "delegation-manager-sepolia.json",
        include_str!("descriptors/delegation-manager-sepolia.json"),
    ),
    (
        "delegator-sepolia.json",
        include_str!("descriptors/delegator-sepolia.json"),
    ),
];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DescriptorError {
    #[error("ERC-7730 manifest hash mismatch (expected {expected}, got {actual}).")]
    ManifestChecksumMismatch { expected: String, actual: String },
    #[error("ERC-7730 descriptor '{id}' hash mismatch (expected {expected}, got {actual}).")]
    DescriptorChecksumMismatch {
        id: String,
        expected: String,
        actual: String,
    },
    #[error("ERC-7730 descriptor '{0}' is missing from the bundle.")]
    MissingDescriptor(String),
    #[error("Malformed ERC-7730 descriptor or manifest: {0}")]
    InvalidJson(String),
    #[error("Malformed ERC-7730 function signature: {0}")]
    InvalidSignature(String),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    descriptors: Vec<ManifestEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestEntry {
    id: String,
    file: String,
    sha256: String,
}

#[derive(Debug, Clone)]
pub struct TokenMeta {
    pub symbol: String,
    pub decimals: u8,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct FunctionFormat {
    pub name: String,
    pub params: Vec<(Option<String>, AbiType)>,
    pub intent: String,
    pub fields: Vec<FieldSpec>,
}

#[derive(Debug, Clone)]
pub struct TypedFormat {
    pub intent: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FieldSpec {
    pub path: String,
    pub label: String,
    pub format: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone)]
pub struct Descriptor {
    pub id: String,
    pub sha256: String,
    pub contract_name: String,
    pub deployments: Vec<(u64, Address)>,
    pub eip712_deployments: Vec<(u64, Address)>,
    pub constants: HashMap<String, String>,
    pub enums: HashMap<String, HashMap<String, String>>,
    pub known_contracts: HashMap<Address, String>,
    pub functions: HashMap<[u8; 4], FunctionFormat>,
    pub typed_formats: HashMap<String, TypedFormat>,
}

/// Verified in-memory collection of ERC-7730 descriptors pinned by SHA-256.
#[derive(Debug, Clone)]
pub struct Registry {
    descriptors: Vec<Descriptor>,
    tokens: HashMap<Address, TokenMeta>,
    known_contracts: HashMap<Address, String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

static BUNDLED: LazyLock<Result<Registry, DescriptorError>> = LazyLock::new(|| {
    Registry::from_bundle(MANIFEST_JSON, BUNDLED_FILES, Some(PINNED_MANIFEST_SHA256))
});

impl Registry {
    /// Returns the bundled, pinned ERC-7730 registry, refusing if any descriptor checksum fails.
    pub fn bundled() -> Result<&'static Self, DescriptorError> {
        BUNDLED.as_ref().map_err(Clone::clone)
    }

    /// Parses and SHA-256 verifies a manifest and its descriptor files.
    pub fn from_bundle(
        manifest_json: &str,
        files: &[(&str, &str)],
        expected_manifest_sha256: Option<&str>,
    ) -> Result<Self, DescriptorError> {
        if let Some(expected) = expected_manifest_sha256 {
            let actual = sha256_hex(manifest_json.as_bytes());
            if actual != expected {
                return Err(DescriptorError::ManifestChecksumMismatch {
                    expected: expected.to_owned(),
                    actual,
                });
            }
        }
        let manifest: Manifest = serde_json::from_str(manifest_json)
            .map_err(|e| DescriptorError::InvalidJson(e.to_string()))?;
        if manifest.version != 1 {
            return Err(DescriptorError::InvalidJson(format!(
                "unsupported manifest version {}",
                manifest.version
            )));
        }

        let file_map: HashMap<&str, &str> = files.iter().copied().collect();
        let mut descriptors = Vec::with_capacity(manifest.descriptors.len());
        let mut tokens = HashMap::new();
        let mut known_contracts = HashMap::new();

        for entry in &manifest.descriptors {
            let raw = file_map
                .get(entry.file.as_str())
                .ok_or_else(|| DescriptorError::MissingDescriptor(entry.file.clone()))?;
            let actual = sha256_hex(raw.as_bytes());
            if !actual.eq_ignore_ascii_case(&entry.sha256) {
                return Err(DescriptorError::DescriptorChecksumMismatch {
                    id: entry.id.clone(),
                    expected: entry.sha256.clone(),
                    actual,
                });
            }
            let desc = parse_descriptor(&entry.id, &actual, raw, &mut tokens)?;
            for (addr, name) in &desc.known_contracts {
                known_contracts.insert(*addr, name.clone());
            }
            for &(_, addr) in &desc.deployments {
                known_contracts
                    .entry(addr)
                    .or_insert_with(|| desc.contract_name.clone());
            }
            descriptors.push(desc);
        }

        Ok(Self {
            descriptors,
            tokens,
            known_contracts,
        })
    }

    pub fn token_meta(&self, addr: Address) -> Option<&TokenMeta> {
        self.tokens.get(&addr)
    }

    pub fn pinned_contract_name(&self, addr: Address) -> Option<&str> {
        self.tokens
            .get(&addr)
            .map(|t| t.name.as_str())
            .or_else(|| self.known_contracts.get(&addr).map(String::as_str))
    }

    pub fn lookup_function(
        &self,
        chain_id: u64,
        contract: Address,
        selector: [u8; 4],
    ) -> Option<(&Descriptor, &FunctionFormat)> {
        self.descriptors.iter().find_map(|d| {
            let deployed = d
                .deployments
                .iter()
                .any(|&(cid, addr)| cid == chain_id && addr == contract);
            if !deployed {
                return None;
            }
            d.functions.get(&selector).map(|f| (d, f))
        })
    }

    pub fn lookup_eip712(
        &self,
        chain_id: u64,
        contract: Address,
        primary_type: &str,
    ) -> Option<(&Descriptor, &TypedFormat)> {
        self.descriptors.iter().find_map(|d| {
            let deployed = d
                .eip712_deployments
                .iter()
                .any(|&(cid, addr)| cid == chain_id && addr == contract);
            if !deployed {
                return None;
            }
            d.typed_formats.get(primary_type).map(|f| (d, f))
        })
    }

    /// Formats a descriptor-backed or raw EVM transaction into `Erc7730Details`.
    pub fn interpret_tx(
        &self,
        chain_id: u64,
        from: Address,
        to: TxKind,
        value: U256,
        input: &[u8],
        resolve_addr: &dyn Fn(Address) -> ResolvedAddress,
    ) -> InterpretedTx {
        let raw_hex = (!input.is_empty()).then(|| format!("0x{}", hex::encode(input)));
        let TxKind::Call(to_addr) = to else {
            return InterpretedTx::plain_fallback(
                from,
                None,
                value,
                raw_hex,
                vec![DecodedField {
                    label: "Action".to_owned(),
                    value: "Contract creation (refused by PAWS)".to_owned(),
                    path: "tx.to".to_owned(),
                    format: "raw".to_owned(),
                    source_note: Some("tx.to is empty".to_owned()),
                    flagged: true,
                }],
            );
        };

        if input.is_empty() {
            let target = resolve_addr(to_addr);
            return InterpretedTx {
                details: Erc7730Details {
                    title: "Send ETH".to_owned(),
                    intent: "Send ETH".to_owned(),
                    contract: None,
                    fields: vec![
                        DecodedField {
                            label: "To".to_owned(),
                            value: target.display,
                            path: "tx.to".to_owned(),
                            format: "addressName".to_owned(),
                            source_note: Some(target.source_note),
                            flagged: target.flagged,
                        },
                        DecodedField {
                            label: "Amount".to_owned(),
                            value: format!("{} ETH", format_units(value, 18)),
                            path: "tx.value".to_owned(),
                            format: "amount".to_owned(),
                            source_note: Some("tx.value".to_owned()),
                            flagged: false,
                        },
                        DecodedField {
                            label: "Network".to_owned(),
                            value: format!("Sepolia ({chain_id})"),
                            path: "tx.chainId".to_owned(),
                            format: "raw".to_owned(),
                            source_note: Some("tx.chainId".to_owned()),
                            flagged: chain_id != CHAIN_ID,
                        },
                    ],
                    raw_calldata_hex: None,
                },
                calls: Vec::new(),
            };
        }

        if input.len() >= 4 {
            let sel: [u8; 4] = [input[0], input[1], input[2], input[3]];
            if let Some((desc, fmt)) = self.lookup_function(chain_id, to_addr, sel)
                && let Ok(args) = decode_tuple(&fmt.params, &input[4..])
            {
                let contract_display = self
                    .tokens
                    .get(&to_addr)
                    .map(|t| t.name.clone())
                    .unwrap_or_else(|| desc.contract_name.clone());
                let contract = Erc7730Contract {
                    address: to_addr.to_checksum(None),
                    name: contract_display,
                    descriptor_id: Some(desc.id.clone()),
                    descriptor_sha256: Some(desc.sha256.clone()),
                    unknown: false,
                };
                let mut fields = Vec::new();
                let mut calls = Vec::new();
                self.collect_formatted_call(
                    chain_id,
                    from,
                    to_addr,
                    value,
                    desc,
                    fmt,
                    &args,
                    resolve_addr,
                    &mut fields,
                    &mut calls,
                    0,
                );
                if !value.is_zero() && !fmt.fields.iter().any(|f| f.path == "@.value") {
                    fields.push(DecodedField {
                        label: "ETH sent".to_owned(),
                        value: format!("{} ETH", format_units(value, 18)),
                        path: "tx.value".to_owned(),
                        format: "amount".to_owned(),
                        source_note: Some("tx.value".to_owned()),
                        flagged: false,
                    });
                }
                return InterpretedTx {
                    details: Erc7730Details {
                        title: fmt.intent.clone(),
                        intent: fmt.intent.clone(),
                        contract: Some(contract),
                        fields,
                        raw_calldata_hex: raw_hex,
                    },
                    calls,
                };
            }
        }

        // Fallback strictly to "unknown contract" + raw fields (Claim #2 & #4)
        let selector_hex = if input.len() >= 4 {
            format!("0x{}", hex::encode(&input[..4]))
        } else {
            format!("0x{}", hex::encode(input))
        };
        let fields = vec![
            DecodedField {
                label: "Contract".to_owned(),
                value: to_addr.to_checksum(None),
                path: "tx.to".to_owned(),
                format: "addressName".to_owned(),
                source_note: Some("unknown contract · no descriptor".to_owned()),
                flagged: true,
            },
            DecodedField {
                label: "ETH sent".to_owned(),
                value: format!("{} ETH", format_units(value, 18)),
                path: "tx.value".to_owned(),
                format: "amount".to_owned(),
                source_note: Some("tx.value".to_owned()),
                flagged: false,
            },
            DecodedField {
                label: "Selector".to_owned(),
                value: selector_hex,
                path: "calldata.selector".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("raw 4-byte selector".to_owned()),
                flagged: false,
            },
            DecodedField {
                label: "Raw calldata".to_owned(),
                value: raw_hex.clone().unwrap_or_else(|| "0x".to_owned()),
                path: "calldata".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("no ERC-7730 descriptor".to_owned()),
                flagged: false,
            },
        ];
        InterpretedTx {
            details: Erc7730Details {
                title: "Unknown contract".to_owned(),
                intent: "unknown contract".to_owned(),
                contract: Some(Erc7730Contract {
                    address: to_addr.to_checksum(None),
                    name: "unknown contract".to_owned(),
                    descriptor_id: None,
                    descriptor_sha256: None,
                    unknown: true,
                }),
                fields,
                raw_calldata_hex: raw_hex,
            },
            calls: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_formatted_call(
        &self,
        chain_id: u64,
        from: Address,
        to_addr: Address,
        value: U256,
        desc: &Descriptor,
        fmt: &FunctionFormat,
        args: &AbiValue,
        resolve_addr: &dyn Fn(Address) -> ResolvedAddress,
        out_fields: &mut Vec<DecodedField>,
        out_calls: &mut Vec<DecodedCallRecord>,
        depth: usize,
    ) {
        out_calls.push(DecodedCallRecord {
            target: to_addr,
            fn_name: fmt.name.clone(),
            args: args.clone(),
        });

        for spec in &fmt.fields {
            // Skip `data` raw summary when we successfully expand multicall inner calls below.
            if fmt.name == "multicall"
                && spec.path == "data"
                && depth < 2
                && let Some(AbiValue::Array(inner_calls)) = resolve_abi_path(args, &spec.path)
            {
                let mut expanded_any = false;
                for item in inner_calls {
                    if let AbiValue::Bytes(bytes) = item
                        && bytes.len() >= 4
                    {
                        let sel: [u8; 4] = [bytes[0], bytes[1], bytes[2], bytes[3]];
                        if let Some((inner_desc, inner_fmt)) =
                            self.lookup_function(chain_id, to_addr, sel)
                            && let Ok(inner_args) = decode_tuple(&inner_fmt.params, &bytes[4..])
                        {
                            expanded_any = true;
                            self.collect_formatted_call(
                                chain_id,
                                from,
                                to_addr,
                                value,
                                inner_desc,
                                inner_fmt,
                                &inner_args,
                                resolve_addr,
                                out_fields,
                                out_calls,
                                depth + 1,
                            );
                        }
                    }
                }
                if expanded_any {
                    continue;
                }
            }

            out_fields.push(self.format_field(
                from,
                to_addr,
                value,
                desc,
                &fmt.name,
                args,
                spec,
                resolve_addr,
            ));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn format_field(
        &self,
        from: Address,
        to_addr: Address,
        value: U256,
        desc: &Descriptor,
        fn_name: &str,
        args: &AbiValue,
        spec: &FieldSpec,
        resolve_addr: &dyn Fn(Address) -> ResolvedAddress,
    ) -> DecodedField {
        let val = resolve_value_or_meta(from, to_addr, value, args, &spec.path);
        match spec.format.as_str() {
            "tokenAmount" => {
                let raw = val
                    .as_ref()
                    .and_then(AbiValue::as_u256)
                    .unwrap_or(U256::ZERO);
                let threshold = spec
                    .params
                    .get("threshold")
                    .and_then(Value::as_str)
                    .and_then(|s| parse_u256_ref(s, &desc.constants));
                if let Some(limit) = threshold
                    && raw >= limit
                {
                    let msg = spec
                        .params
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Unlimited");
                    let tok = self.resolve_token_meta(to_addr, args, &spec.params);
                    let sym = tok.map(|t| t.symbol.as_str()).unwrap_or("tokens");
                    return DecodedField {
                        label: spec.label.clone(),
                        value: format!("{msg} {sym}"),
                        path: format!("{fn_name}.{}", spec.path),
                        format: "tokenAmount".to_owned(),
                        source_note: Some("tokenAmount · threshold exceeded".to_owned()),
                        flagged: true,
                    };
                }
                let meta = self.resolve_token_meta(to_addr, args, &spec.params);
                let formatted = match meta {
                    Some(m) => format!("{} {}", format_units(raw, m.decimals), m.symbol),
                    None => format!("{raw} units"),
                };
                DecodedField {
                    label: spec.label.clone(),
                    value: formatted,
                    path: format!("{fn_name}.{}", spec.path),
                    format: "tokenAmount".to_owned(),
                    source_note: Some(match meta {
                        Some(m) => format!("tokenAmount · {} decimals", m.decimals),
                        None => "tokenAmount · unknown token decimals".to_owned(),
                    }),
                    flagged: false,
                }
            }
            "amount" => {
                let raw = val
                    .as_ref()
                    .and_then(AbiValue::as_u256)
                    .unwrap_or(U256::ZERO);
                DecodedField {
                    label: spec.label.clone(),
                    value: format!("{} ETH", format_units(raw, 18)),
                    path: format!("{fn_name}.{}", spec.path),
                    format: "amount".to_owned(),
                    source_note: Some("amount · native ETH".to_owned()),
                    flagged: false,
                }
            }
            "addressName" => {
                if let Some(addr) = val.as_ref().and_then(AbiValue::as_address) {
                    let resolved = resolve_addr(addr);
                    DecodedField {
                        label: spec.label.clone(),
                        value: resolved.display,
                        path: format!("{fn_name}.{}", spec.path),
                        format: "addressName".to_owned(),
                        source_note: Some(resolved.source_note),
                        flagged: resolved.flagged,
                    }
                } else {
                    DecodedField {
                        label: spec.label.clone(),
                        value: "missing address".to_owned(),
                        path: format!("{fn_name}.{}", spec.path),
                        format: "addressName".to_owned(),
                        source_note: Some("addressName".to_owned()),
                        flagged: true,
                    }
                }
            }
            "date" => {
                let ts = val
                    .as_ref()
                    .and_then(AbiValue::as_u256)
                    .and_then(|v| u64::try_from(v).ok());
                let formatted = ts
                    .map(format_utc_datetime)
                    .unwrap_or_else(|| "invalid timestamp".to_owned());
                DecodedField {
                    label: spec.label.clone(),
                    value: formatted,
                    path: format!("{fn_name}.{}", spec.path),
                    format: "date".to_owned(),
                    source_note: Some("date · unix timestamp".to_owned()),
                    flagged: ts.is_none(),
                }
            }
            "enum" => {
                let key = val.as_ref().map(AbiValue::as_enum_key).unwrap_or_default();
                let mapped = spec
                    .params
                    .get("$ref")
                    .and_then(Value::as_str)
                    .and_then(|r| r.strip_prefix("$.metadata.enums."))
                    .and_then(|name| desc.enums.get(name))
                    .and_then(|map| map.get(&key).cloned());
                DecodedField {
                    label: spec.label.clone(),
                    value: mapped.unwrap_or_else(|| key.clone()),
                    path: format!("{fn_name}.{}", spec.path),
                    format: "enum".to_owned(),
                    source_note: Some("enum".to_owned()),
                    flagged: false,
                }
            }
            _ => {
                let raw_val = val
                    .as_ref()
                    .map(AbiValue::format_raw)
                    .unwrap_or_else(|| "—".to_owned());
                DecodedField {
                    label: spec.label.clone(),
                    value: raw_val,
                    path: format!("{fn_name}.{}", spec.path),
                    format: "raw".to_owned(),
                    source_note: Some("raw".to_owned()),
                    flagged: false,
                }
            }
        }
    }

    fn resolve_token_meta(
        &self,
        to_addr: Address,
        args: &AbiValue,
        params: &Value,
    ) -> Option<&TokenMeta> {
        if let Some(tok_path) = params.get("tokenPath").and_then(Value::as_str) {
            if tok_path == "@.to" {
                return self.tokens.get(&to_addr);
            }
            if let Some(addr) = resolve_abi_path(args, tok_path).and_then(|v| v.as_address()) {
                return self.tokens.get(&addr);
            }
        }
        if let Some(tok_addr) = params
            .get("token")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<Address>().ok())
        {
            return self.tokens.get(&tok_addr);
        }
        None
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedAddress {
    pub display: String,
    pub source_note: String,
    pub flagged: bool,
}

#[derive(Debug, Clone)]
pub struct DecodedCallRecord {
    pub target: Address,
    pub fn_name: String,
    pub args: AbiValue,
}

#[derive(Debug, Clone)]
pub struct InterpretedTx {
    pub details: Erc7730Details,
    pub calls: Vec<DecodedCallRecord>,
}

impl InterpretedTx {
    fn plain_fallback(
        _from: Address,
        to: Option<Erc7730Contract>,
        _value: U256,
        raw_hex: Option<String>,
        fields: Vec<DecodedField>,
    ) -> Self {
        Self {
            details: Erc7730Details {
                title: "Unknown transaction".to_owned(),
                intent: "unknown".to_owned(),
                contract: to,
                fields,
                raw_calldata_hex: raw_hex,
            },
            calls: Vec::new(),
        }
    }
}

fn parse_u256_ref(s: &str, constants: &HashMap<String, String>) -> Option<U256> {
    let resolved = if let Some(name) = s.strip_prefix("$.metadata.constants.") {
        constants.get(name).map(String::as_str)?
    } else {
        s
    };
    if let Some(hex_str) = resolved.strip_prefix("0x") {
        U256::from_str_radix(hex_str, 16).ok()
    } else {
        resolved.parse::<U256>().ok()
    }
}

fn parse_descriptor(
    id: &str,
    sha256: &str,
    raw: &str,
    tokens: &mut HashMap<Address, TokenMeta>,
) -> Result<Descriptor, DescriptorError> {
    let doc: Value =
        serde_json::from_str(raw).map_err(|e| DescriptorError::InvalidJson(e.to_string()))?;
    let ctx = doc
        .get("context")
        .ok_or_else(|| DescriptorError::InvalidJson(format!("{id}: missing context")))?;
    let contract_name = doc
        .pointer("/metadata/info/legalName")
        .or_else(|| ctx.get("id"))
        .and_then(Value::as_str)
        .unwrap_or(id)
        .to_owned();

    let mut deployments = Vec::new();
    if let Some(list) = ctx
        .pointer("/contract/deployments")
        .and_then(Value::as_array)
    {
        for item in list {
            let cid = item
                .get("chainId")
                .and_then(Value::as_u64)
                .ok_or_else(|| DescriptorError::InvalidJson("deployment chainId".into()))?;
            let addr: Address = item
                .get("address")
                .and_then(Value::as_str)
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| DescriptorError::InvalidJson("deployment address".into()))?;
            deployments.push((cid, addr));
        }
    }
    let mut eip712_deployments = Vec::new();
    if let Some(list) = ctx.pointer("/eip712/deployments").and_then(Value::as_array) {
        for item in list {
            let cid = item
                .get("chainId")
                .and_then(Value::as_u64)
                .ok_or_else(|| DescriptorError::InvalidJson("eip712 chainId".into()))?;
            let addr: Address = item
                .get("address")
                .and_then(Value::as_str)
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| DescriptorError::InvalidJson("eip712 address".into()))?;
            eip712_deployments.push((cid, addr));
        }
    }

    let mut constants = HashMap::new();
    if let Some(obj) = doc
        .pointer("/metadata/constants")
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                constants.insert(k.clone(), s.to_owned());
            }
        }
    }
    if let Some(obj) = doc.pointer("/metadata/tokens").and_then(Value::as_object) {
        for (k, v) in obj {
            let addr: Address = k
                .parse()
                .map_err(|_| DescriptorError::InvalidJson(format!("token address {k}")))?;
            let symbol = v
                .get("symbol")
                .and_then(Value::as_str)
                .ok_or_else(|| DescriptorError::InvalidJson("token symbol".into()))?
                .to_owned();
            let decimals = v
                .get("decimals")
                .and_then(Value::as_u64)
                .and_then(|d| u8::try_from(d).ok())
                .ok_or_else(|| DescriptorError::InvalidJson("token decimals".into()))?;
            let name = v
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&symbol)
                .to_owned();
            tokens.insert(
                addr,
                TokenMeta {
                    symbol,
                    decimals,
                    name,
                },
            );
        }
    }

    let mut enums = HashMap::new();
    if let Some(obj) = doc.pointer("/metadata/enums").and_then(Value::as_object) {
        for (enum_name, map_val) in obj {
            if let Some(map_obj) = map_val.as_object() {
                let mut entry_map = HashMap::new();
                for (k, v) in map_obj {
                    if let Some(label) = v.as_str() {
                        entry_map.insert(k.to_lowercase(), label.to_owned());
                    }
                }
                enums.insert(enum_name.clone(), entry_map);
            }
        }
    }

    let mut known_contracts = HashMap::new();
    if let Some(obj) = doc
        .pointer("/metadata/contracts")
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if let (Ok(addr), Some(name)) = (k.parse::<Address>(), v.as_str()) {
                known_contracts.insert(addr, name.to_owned());
            }
        }
    }

    let formats_obj = doc
        .pointer("/display/formats")
        .and_then(Value::as_object)
        .ok_or_else(|| DescriptorError::InvalidJson(format!("{id}: missing display.formats")))?;

    let mut functions = HashMap::new();
    let mut typed_formats = HashMap::new();

    for (key, val) in formats_obj {
        let intent = val
            .get("intent")
            .and_then(Value::as_str)
            .unwrap_or(key)
            .to_owned();
        let fields: Vec<FieldSpec> = val
            .get("fields")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| DescriptorError::InvalidJson(format!("{id} field: {e}")))?
            .unwrap_or_default();

        if key.contains('(') {
            let (name, params, canonical_sig) = parse_fn_signature(key)?;
            let hash = keccak256(canonical_sig.as_bytes());
            let selector = [hash[0], hash[1], hash[2], hash[3]];
            functions.insert(
                selector,
                FunctionFormat {
                    name,
                    params,
                    intent,
                    fields,
                },
            );
        } else {
            typed_formats.insert(key.clone(), TypedFormat { intent });
        }
    }

    Ok(Descriptor {
        id: id.to_owned(),
        sha256: sha256.to_owned(),
        contract_name,
        deployments,
        eip712_deployments,
        constants,
        enums,
        known_contracts,
        functions,
        typed_formats,
    })
}

// ---- Solidity ABI signature parser & calldata decoder ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbiType {
    Address,
    Bool,
    Uint(u16),
    Int(u16),
    FixedBytes(usize),
    Bytes,
    String,
    Array(Box<AbiType>),
    Tuple(Vec<(Option<String>, AbiType)>),
}

impl AbiType {
    fn is_dynamic(&self) -> bool {
        match self {
            AbiType::Bytes | AbiType::String | AbiType::Array(_) => true,
            AbiType::Tuple(fields) => fields.iter().any(|(_, t)| t.is_dynamic()),
            _ => false,
        }
    }

    fn static_size(&self) -> usize {
        match self {
            AbiType::Tuple(fields) => fields.iter().map(|(_, t)| t.static_size()).sum(),
            _ => 32,
        }
    }

    fn canonical(&self) -> String {
        match self {
            AbiType::Address => "address".to_owned(),
            AbiType::Bool => "bool".to_owned(),
            AbiType::Uint(b) => format!("uint{b}"),
            AbiType::Int(b) => format!("int{b}"),
            AbiType::FixedBytes(n) => format!("bytes{n}"),
            AbiType::Bytes => "bytes".to_owned(),
            AbiType::String => "string".to_owned(),
            AbiType::Array(inner) => format!("{}[]", inner.canonical()),
            AbiType::Tuple(fields) => {
                let inner = fields
                    .iter()
                    .map(|(_, t)| t.canonical())
                    .collect::<Vec<_>>()
                    .join(",");
                format!("({inner})")
            }
        }
    }
}

fn split_top_level(input: &str) -> Result<Vec<&str>, DescriptorError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (idx, ch) in trimmed.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return Err(DescriptorError::InvalidSignature(input.to_owned()));
                }
            }
            ',' if depth == 0 => {
                parts.push(trimmed[start..idx].trim());
                start = idx + 1;
            }
            _ => {}
        }
    }
    if depth != 0 {
        return Err(DescriptorError::InvalidSignature(input.to_owned()));
    }
    parts.push(trimmed[start..].trim());
    Ok(parts)
}

fn parse_param(raw: &str) -> Result<(Option<String>, AbiType), DescriptorError> {
    let s = raw.trim();
    if s.starts_with('(') {
        let mut depth = 0i32;
        let mut close_idx = None;
        for (idx, ch) in s.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        close_idx = Some(idx);
                        break;
                    }
                }
                _ => {}
            }
        }
        let close = close_idx.ok_or_else(|| DescriptorError::InvalidSignature(raw.into()))?;
        let inner = &s[1..close];
        let fields = split_top_level(inner)?
            .into_iter()
            .map(parse_param)
            .collect::<Result<Vec<_>, _>>()?;
        let mut ty = AbiType::Tuple(fields);
        let mut rest = s[close + 1..].trim();
        while let Some(after) = rest.strip_prefix("[]") {
            ty = AbiType::Array(Box::new(ty));
            rest = after.trim();
        }
        let name = (!rest.is_empty()).then(|| rest.to_owned());
        return Ok((name, ty));
    }

    let mut parts = s.split_whitespace();
    let type_part = parts
        .next()
        .ok_or_else(|| DescriptorError::InvalidSignature(raw.into()))?;
    let name = parts.next().map(str::to_owned);
    if parts.next().is_some() {
        return Err(DescriptorError::InvalidSignature(raw.into()));
    }
    let ty = parse_scalar_or_array(type_part)?;
    Ok((name, ty))
}

fn parse_scalar_or_array(s: &str) -> Result<AbiType, DescriptorError> {
    if let Some(inner) = s.strip_suffix("[]") {
        return Ok(AbiType::Array(Box::new(parse_scalar_or_array(inner)?)));
    }
    let ty = match s {
        "address" => AbiType::Address,
        "bool" => AbiType::Bool,
        "bytes" => AbiType::Bytes,
        "string" => AbiType::String,
        "uint" => AbiType::Uint(256),
        "int" => AbiType::Int(256),
        _ if s.starts_with("uint") => {
            let bits: u16 = s[4..]
                .parse()
                .map_err(|_| DescriptorError::InvalidSignature(s.into()))?;
            if bits == 0 || bits > 256 || !bits.is_multiple_of(8) {
                return Err(DescriptorError::InvalidSignature(s.into()));
            }
            AbiType::Uint(bits)
        }
        _ if s.starts_with("int") => {
            let bits: u16 = s[3..]
                .parse()
                .map_err(|_| DescriptorError::InvalidSignature(s.into()))?;
            if bits == 0 || bits > 256 || !bits.is_multiple_of(8) {
                return Err(DescriptorError::InvalidSignature(s.into()));
            }
            AbiType::Int(bits)
        }
        _ if s.starts_with("bytes") => {
            let n: usize = s[5..]
                .parse()
                .map_err(|_| DescriptorError::InvalidSignature(s.into()))?;
            if n == 0 || n > 32 {
                return Err(DescriptorError::InvalidSignature(s.into()));
            }
            AbiType::FixedBytes(n)
        }
        _ => return Err(DescriptorError::InvalidSignature(s.into())),
    };
    Ok(ty)
}

pub type ParsedFnSig = (String, Vec<(Option<String>, AbiType)>, String);

pub fn parse_fn_signature(sig: &str) -> Result<ParsedFnSig, DescriptorError> {
    let open = sig
        .find('(')
        .ok_or_else(|| DescriptorError::InvalidSignature(sig.into()))?;
    if !sig.trim_end().ends_with(')') {
        return Err(DescriptorError::InvalidSignature(sig.into()));
    }
    let name = sig[..open].trim().to_owned();
    let trimmed = sig.trim_end();
    let inner = &trimmed[open + 1..trimmed.len() - 1];
    let params = split_top_level(inner)?
        .into_iter()
        .map(parse_param)
        .collect::<Result<Vec<_>, _>>()?;
    let canon_args = params
        .iter()
        .map(|(_, t)| t.canonical())
        .collect::<Vec<_>>()
        .join(",");
    let canonical = format!("{name}({canon_args})");
    Ok((name, params, canonical))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbiValue {
    Address(Address),
    Bool(bool),
    Uint(U256),
    Int(B256),
    FixedBytes(Vec<u8>),
    Bytes(Vec<u8>),
    String(String),
    Array(Vec<AbiValue>),
    Tuple(Vec<(Option<String>, AbiValue)>),
}

impl AbiValue {
    pub fn as_address(&self) -> Option<Address> {
        match self {
            AbiValue::Address(a) => Some(*a),
            AbiValue::FixedBytes(b) if b.len() == 20 => Some(Address::from_slice(b)),
            _ => None,
        }
    }

    pub fn as_u256(&self) -> Option<U256> {
        match self {
            AbiValue::Uint(v) => Some(*v),
            _ => None,
        }
    }

    fn as_enum_key(&self) -> String {
        match self {
            AbiValue::Uint(v) => v.to_string(),
            AbiValue::FixedBytes(b) | AbiValue::Bytes(b) => format!("0x{}", hex::encode(b)),
            AbiValue::Bool(b) => b.to_string(),
            AbiValue::String(s) => s.to_lowercase(),
            AbiValue::Address(a) => a.to_checksum(None).to_lowercase(),
            _ => self.format_raw(),
        }
    }

    fn format_raw(&self) -> String {
        match self {
            AbiValue::Address(a) => a.to_checksum(None),
            AbiValue::Bool(b) => b.to_string(),
            AbiValue::Uint(v) => v.to_string(),
            AbiValue::Int(b) => format!("0x{}", hex::encode(b)),
            AbiValue::FixedBytes(b) | AbiValue::Bytes(b) => format!("0x{}", hex::encode(b)),
            AbiValue::String(s) => s.clone(),
            AbiValue::Array(items) => {
                if items.iter().all(|i| matches!(i, AbiValue::Address(_))) {
                    items
                        .iter()
                        .filter_map(AbiValue::as_address)
                        .map(short_addr)
                        .collect::<Vec<_>>()
                        .join(" -> ")
                } else {
                    format!("{} item(s)", items.len())
                }
            }
            AbiValue::Tuple(fields) => format!("({} fields)", fields.len()),
        }
    }
}

pub fn decode_tuple(fields: &[(Option<String>, AbiType)], data: &[u8]) -> Result<AbiValue, ()> {
    let head_size: usize = fields
        .iter()
        .map(|(_, t)| if t.is_dynamic() { 32 } else { t.static_size() })
        .sum();
    if data.len() < head_size {
        return Err(());
    }
    let mut cursor = 0usize;
    let mut out = Vec::with_capacity(fields.len());
    for (name, ty) in fields {
        let val = if ty.is_dynamic() {
            let offset = read_usize(&data[cursor..cursor + 32])?;
            cursor += 32;
            if offset < head_size || offset > data.len() {
                return Err(());
            }
            decode_dynamic(ty, &data[offset..])?
        } else {
            let sz = ty.static_size();
            let v = decode_static(ty, &data[cursor..cursor + sz])?;
            cursor += sz;
            v
        };
        out.push((name.clone(), val));
    }
    Ok(AbiValue::Tuple(out))
}

fn read_usize(word: &[u8]) -> Result<usize, ()> {
    if word.len() != 32 {
        return Err(());
    }
    let v = U256::from_be_slice(word);
    usize::try_from(v).map_err(|_| ())
}

fn decode_static(ty: &AbiType, slice: &[u8]) -> Result<AbiValue, ()> {
    match ty {
        AbiType::Address => {
            if slice.len() != 32 || slice[..12].iter().any(|&b| b != 0) {
                return Err(());
            }
            Ok(AbiValue::Address(Address::from_slice(&slice[12..32])))
        }
        AbiType::Bool => {
            if slice.len() != 32 || slice[..31].iter().any(|&b| b != 0) || slice[31] > 1 {
                return Err(());
            }
            Ok(AbiValue::Bool(slice[31] == 1))
        }
        AbiType::Uint(bits) => {
            if slice.len() != 32 {
                return Err(());
            }
            let v = U256::from_be_slice(slice);
            if *bits < 256 {
                let max = U256::from(1u8) << usize::from(*bits);
                if v >= max {
                    return Err(());
                }
            }
            Ok(AbiValue::Uint(v))
        }
        AbiType::Int(_) => {
            if slice.len() != 32 {
                return Err(());
            }
            Ok(AbiValue::Int(B256::from_slice(slice)))
        }
        AbiType::FixedBytes(n) => {
            if slice.len() != 32 || slice[*n..].iter().any(|&b| b != 0) {
                return Err(());
            }
            Ok(AbiValue::FixedBytes(slice[..*n].to_vec()))
        }
        AbiType::Tuple(fields) => decode_tuple(fields, slice),
        _ => Err(()),
    }
}

fn decode_dynamic(ty: &AbiType, tail: &[u8]) -> Result<AbiValue, ()> {
    match ty {
        AbiType::Bytes | AbiType::String => {
            if tail.len() < 32 {
                return Err(());
            }
            let len = read_usize(&tail[..32])?;
            let padded = len.checked_add(31).ok_or(())? / 32 * 32;
            let body = tail.get(32..32 + padded).ok_or(())?;
            let bytes = &body[..len];
            if body[len..].iter().any(|&b| b != 0) {
                return Err(());
            }
            match ty {
                AbiType::Bytes => Ok(AbiValue::Bytes(bytes.to_vec())),
                AbiType::String => Ok(AbiValue::String(
                    std::str::from_utf8(bytes).map_err(|_| ())?.to_owned(),
                )),
                _ => unreachable!(),
            }
        }
        AbiType::Array(elem) => {
            if tail.len() < 32 {
                return Err(());
            }
            let count = read_usize(&tail[..32])?;
            let body = &tail[32..];
            if count > body.len() / 32 + 1 {
                return Err(());
            }
            let mut items = Vec::with_capacity(count);
            if elem.is_dynamic() {
                let offsets_end = count.checked_mul(32).ok_or(())?;
                if body.len() < offsets_end {
                    return Err(());
                }
                for i in 0..count {
                    let off = read_usize(&body[i * 32..(i + 1) * 32])?;
                    if off < offsets_end || off > body.len() {
                        return Err(());
                    }
                    items.push(decode_dynamic(elem, &body[off..])?);
                }
            } else {
                let stride = elem.static_size();
                let need = count.checked_mul(stride).ok_or(())?;
                if body.len() < need {
                    return Err(());
                }
                for i in 0..count {
                    items.push(decode_static(elem, &body[i * stride..(i + 1) * stride])?);
                }
            }
            Ok(AbiValue::Array(items))
        }
        AbiType::Tuple(fields) => decode_tuple(fields, tail),
        _ => Err(()),
    }
}

fn resolve_value_or_meta(
    from: Address,
    to_addr: Address,
    value: U256,
    args: &AbiValue,
    path: &str,
) -> Option<AbiValue> {
    match path {
        "@.from" => Some(AbiValue::Address(from)),
        "@.to" => Some(AbiValue::Address(to_addr)),
        "@.value" => Some(AbiValue::Uint(value)),
        _ => resolve_abi_path(args, path),
    }
}

/// Navigates dotted field paths (`params.amountIn`, `path[0]`, `path[-1]`, `params.path[-1]`).
pub fn resolve_abi_path(root: &AbiValue, path: &str) -> Option<AbiValue> {
    let mut cur = root.clone();
    for segment in path.split('.') {
        let (field_name, index) = if let Some(open) = segment.find('[') {
            let close = segment.strip_suffix(']')?;
            let idx_str = &close[open + 1..];
            let idx: isize = idx_str.parse().ok()?;
            (&segment[..open], Some(idx))
        } else {
            (segment, None)
        };
        if !field_name.is_empty() {
            cur = match cur {
                AbiValue::Tuple(fields) => fields
                    .into_iter()
                    .find(|(n, _)| n.as_deref() == Some(field_name))
                    .map(|(_, v)| v)?,
                _ => return None,
            };
        }
        if let Some(idx) = index {
            cur = match cur {
                AbiValue::Array(items) => {
                    let pos = if idx < 0 {
                        items.len().checked_sub((-idx) as usize)?
                    } else {
                        usize::try_from(idx).ok()?
                    };
                    items.into_iter().nth(pos)?
                }
                // Packed Uniswap V3 path: 20-byte addresses separated by 3-byte uint24 fees.
                AbiValue::Bytes(bytes) => {
                    if bytes.len() < 43 || !(bytes.len() - 20).is_multiple_of(23) {
                        return None;
                    }
                    let slice = if idx == 0 {
                        &bytes[..20]
                    } else if idx == -1 {
                        &bytes[bytes.len() - 20..]
                    } else {
                        return None;
                    };
                    AbiValue::Address(Address::from_slice(slice))
                }
                _ => return None,
            };
        }
    }
    Some(cur)
}
