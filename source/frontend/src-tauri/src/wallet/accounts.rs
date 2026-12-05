use serde::Serialize;

/// What the webview sees about a wallet. No key material, ever.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WalletSummary {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub accounts: Vec<Account>,
}

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub chain_id: String,
    pub address: String,
    pub derivation_path: String,
}
