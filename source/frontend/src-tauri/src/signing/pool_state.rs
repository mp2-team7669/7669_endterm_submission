#[cfg(test)]
#[path = "pool_state/tests.rs"]
mod tests;

use alloy_primitives::{Address, B256, U256, address, b256};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_FINALIZED_AGE_SECS: u64 = 30 * 60;
const CLOCK_TOLERANCE_SECS: u64 = 30;
const ERC1967_PROXY_CODE: B256 =
    b256!("734d250afdad5c1a4a510abb21380a2ec435c89ffc73e805a8a8d74c5cee7568");
pub(crate) const ASP_PUBLIC_KEY: B256 =
    b256!("18656ba6d7862cb11d995afe20bf8761edee05ec28aa29bfbcf31ebd19dede71");
const RAGEQUIT_VERIFIER_CODE: B256 =
    b256!("abf1d6b0b71704ded1ae8e2fd9784c744e7a0f561a70a76a99e075b84afd4a4a");

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum StateError {
    #[error("The privacy pool returned invalid Sepolia state.")]
    Malformed,
    #[error("The Sepolia privacy pool returned an invalid ETH asset configuration.")]
    Asset,
    #[error("The Sepolia privacy pool deployment does not match the wallet's pins.")]
    Deployment,
    #[error("The verified privacy pool block is too old or is ahead of this device's clock.")]
    Stale,
    #[error("The verified Keystore records don't match this wallet's pool registration.")]
    Registration,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    block_number: u64,
    block_hash: B256,
    block_timestamp: u64,
    paused: bool,
    eth: Asset,
    entrypoint: Proxy,
    vault: Proxy,
    registry: Proxy,
    asp: Proxy,
    deposit_verifier: Contract,
    registration: Option<RegistrationState>,
    withdrawal: Option<WithdrawalState>,
    ragequit_verifier: Option<Contract>,
    keystore_root: Option<B256>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WithdrawalState {
    pub state_root: B256,
    pub keystore_root: B256,
    pub association_root: B256,
    verifier: Contract,
    selector: String,
    relay: Contract,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegistrationQuery {
    pub address: Address,
    pub leaf: B256,
    pub viewing_key: B256,
    pub nullifying_key_hash: B256,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegistrationState {
    address: Address,
    leaf: B256,
    root: B256,
    viewing_key: B256,
    nullifying_key_hash: B256,
    leaf_index_plus_one: u32,
    tree_size: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RegistrationStatus {
    AuthPolicyMissing,
    ViewingKeyMissing,
    AuthLeafMissing,
    Registered,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proxy {
    address: Address,
    implementation: Address,
    code_hash: B256,
    proxy_code_hash: B256,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Contract {
    address: Address,
    code_hash: B256,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Asset {
    enabled: bool,
    minimum_wei: String,
    vetting_fee_bps: u16,
    maximum_relay_fee_wei: String,
}

pub(crate) struct PoolState(Snapshot);

impl PoolState {
    /// The input comes only from the bridge's consensus verifier, at a single block.
    /// The wallet owns the deployment pins and refuses upgrades until they have been reviewed.
    pub(crate) fn validate(wire: Value, now_secs: u64) -> Result<Self, StateError> {
        let state: Snapshot = serde_json::from_value(wire).map_err(|_| StateError::Malformed)?;
        let minimum = decimal(&state.eth.minimum_wei)?;
        decimal(&state.eth.maximum_relay_fee_wei)?;
        if state.block_number == 0 || state.block_hash.is_zero() {
            return Err(StateError::Malformed);
        }
        if state.eth.vetting_fee_bps >= 10_000 || (state.eth.enabled && minimum.is_zero()) {
            return Err(StateError::Asset);
        }
        if state.block_timestamp > now_secs.saturating_add(CLOCK_TOLERANCE_SECS)
            || now_secs.saturating_sub(state.block_timestamp) > MAX_FINALIZED_AGE_SECS
        {
            return Err(StateError::Stale);
        }
        let proxies = [
            (
                &state.entrypoint,
                address!("eb3e3961008952348445513e418ad6f43c23ca9a"),
                address!("6370b20d1afdde4a6681f43a3124e863279c4454"),
                b256!("1fc9ce48f59e4cb6b356022ce85a8fb9df73fbb8150eb8b4452195ccf3a343c5"),
            ),
            (
                &state.vault,
                address!("09b94d3127019298757a6ceeb7911922085f7c01"),
                address!("94515c7469eb8be37a5188f6ebe327bf8a9753a8"),
                b256!("ae64cb5a1f6764736ae1a89d229566923daf98b473e9508b800d67478c3514fe"),
            ),
            (
                &state.registry,
                address!("6d264acb9c3a7a3105c29470afe2f5f1ec203c73"),
                address!("2aa77fa12ec391df772157e223f6b1d9862c20ad"),
                b256!("27d5319a12d695aa5a50d4bcbfc1f388c90afdff1b475ee6012a1a48f87640cf"),
            ),
            (
                &state.asp,
                address!("35d29efdcf067599ab4a53cf40229477f0b1ca9c"),
                address!("3e98ed1a80d16a92d42314809b5e11a612fb98d2"),
                b256!("85c5553c7aefbef2d9b5607aa41b4eff33fa1a995c2a8a19e7ff904704c49bc2"),
            ),
        ];
        if proxies
            .iter()
            .any(|(proxy, address, implementation, hash)| {
                proxy.address != *address
                    || proxy.implementation != *implementation
                    || proxy.code_hash != *hash
                    || proxy.proxy_code_hash != ERC1967_PROXY_CODE
            })
            || state.deposit_verifier.address
                != address!("6b780f56aa1007abd19980cef5b8a68a74f34d06")
            || state.deposit_verifier.code_hash
                != b256!("e658d2e96dcf785acf351f888dab179628e9afb6c33a949de580753e30e8ed77")
        {
            return Err(StateError::Deployment);
        }
        if let Some(withdrawal) = &state.withdrawal {
            if withdrawal.verifier.address != address!("88fe44b518a0887dcb7518af91dd0c7d85a53c73")
                || withdrawal.verifier.code_hash
                    != b256!("bdbe6c6b6a7067f2bd881593ab8e497c37a4bf0be5995b82993e7812d1068c87")
                || withdrawal.selector != "0xc9219a7a"
                || withdrawal.relay.address != address!("7430cc030d7eb8c83e76cd983996982c8c054204")
                || withdrawal.relay.code_hash
                    != b256!("96f34d8e312c3e60b2fdb6c4d7e6ed7bf811de6712ff1bb3c5600cf683f0966a")
            {
                return Err(StateError::Deployment);
            }
        }
        if let Some(ragequit) = &state.ragequit_verifier {
            if ragequit.address != address!("03b81c5620a5a736cc7084337bd0ebe272ff6f0a")
                || ragequit.code_hash != RAGEQUIT_VERIFIER_CODE
            {
                return Err(StateError::Deployment);
            }
        }
        Ok(Self(state))
    }

    pub(crate) fn block_number(&self) -> u64 {
        self.0.block_number
    }

    pub(crate) fn block_timestamp(&self) -> u64 {
        self.0.block_timestamp
    }

    pub(crate) fn paused(&self) -> bool {
        self.0.paused
    }

    pub(crate) fn asset_config(&self) -> Result<super::pool_deposit::AssetConfig, StateError> {
        Ok(super::pool_deposit::AssetConfig {
            enabled: self.0.eth.enabled && !self.0.paused,
            min_amount: decimal(&self.0.eth.minimum_wei)?,
            vetting_fee_bps: self.0.eth.vetting_fee_bps,
        })
    }

    pub(crate) fn max_relay_fee(&self) -> Result<U256, StateError> {
        decimal(&self.0.eth.maximum_relay_fee_wei)
    }

    pub(crate) fn withdrawal_roots(&self) -> Result<&WithdrawalState, StateError> {
        self.0.withdrawal.as_ref().ok_or(StateError::Malformed)
    }

    pub(crate) fn require_ragequit_pinned(&self) -> Result<B256, StateError> {
        if self.0.ragequit_verifier.is_none() {
            return Err(StateError::Deployment);
        }
        self.0
            .keystore_root
            .filter(|root| !root.is_zero())
            .ok_or(StateError::Malformed)
    }

    /// Use only the snapshot that passed deployment and freshness checks. The index is
    /// the value proven in the pinned Keystore's current LeanIMT leaf mapping.
    pub(crate) fn registration(
        &self,
        expected: &RegistrationQuery,
    ) -> Result<RegistrationStatus, StateError> {
        let found = self
            .0
            .registration
            .as_ref()
            .ok_or(StateError::Registration)?;
        if found.address != expected.address
            || found.leaf != expected.leaf
            || found.tree_size > (1 << 18)
            || found.leaf_index_plus_one > found.tree_size
            || (!found.viewing_key.is_zero() && found.viewing_key != expected.viewing_key)
        {
            return Err(StateError::Registration);
        }
        if found.nullifying_key_hash.is_zero() {
            return Ok(RegistrationStatus::AuthPolicyMissing);
        }
        if found.nullifying_key_hash != expected.nullifying_key_hash {
            return Err(StateError::Registration);
        }
        if found.viewing_key.is_zero() {
            return Ok(RegistrationStatus::ViewingKeyMissing);
        }
        if found.root.is_zero() || found.tree_size == 0 {
            return Err(StateError::Registration);
        }
        if found.leaf_index_plus_one == 0 {
            return Ok(RegistrationStatus::AuthLeafMissing);
        }
        Ok(RegistrationStatus::Registered)
    }

    pub(crate) fn status(&self) -> Value {
        let state = &self.0;
        json!({
            "chainId": 11_155_111,
            "blockNumber": state.block_number,
            "blockHash": state.block_hash,
            "blockTimestamp": state.block_timestamp,
            "depositEnabled": state.eth.enabled && !state.paused,
            "minimumDepositWei": state.eth.minimum_wei,
            "vettingFeeBps": state.eth.vetting_fee_bps,
        })
    }

    pub(crate) fn withdrawal_status(&self) -> Result<Value, StateError> {
        let roots = self.0.withdrawal.as_ref().ok_or(StateError::Malformed)?;
        Ok(json!({
            "blockNumber": self.0.block_number,
            "blockHash": self.0.block_hash,
            "vaultPaused": self.0.paused,
            "stateRoot": roots.state_root,
            "keystoreRoot": roots.keystore_root,
            "associationRoot": roots.association_root,
            "verifier": roots.verifier.address,
            "relay": roots.relay.address,
        }))
    }
}

fn decimal(value: &str) -> Result<U256, StateError> {
    if value.len() > 78
        || value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(StateError::Asset);
    }
    U256::from_str_radix(value, 10).map_err(|_| StateError::Asset)
}
