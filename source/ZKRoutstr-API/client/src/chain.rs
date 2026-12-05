// @pipeline zkapi-payment
//! The vault on chain: the client's own transactions (deposit, mutual close, escape, finalize), signed locally
//! with the client's key (alloy, EIP-1559), and the reads the client checks its pins with. The exit calldata comes
//! from zkAPI's encoder (`main.rs`); only the deposit and the finalize call are encoded here.

use alloy::network::EthereumWallet;
use alloy::primitives::{keccak256, Address, Bytes, FixedBytes, B256, U256};
use alloy::providers::{DynProvider, Provider, ProviderBuilder};
use alloy::rpc::types::{TransactionReceipt, TransactionRequest};
use alloy::signers::local::PrivateKeySigner;
use alloy::sol;
use alloy::sol_types::SolCall;
use anyhow::{bail, ensure, Context, Result};

sol! {
    function deposit(bytes32 commitment, uint128 amount) external payable;
    function finalizeEscapeWithdrawal(uint32 noteId) external;
    function noteRecord(uint32 noteId) external view returns (uint256 leaf, uint8 status);
    function stateSigningKeyX() external view returns (uint256);
    function stateSigningKeyY() external view returns (uint256);
    event NoteDeposited(uint32 indexed noteId, bytes32 indexed commitment, uint128 amount, uint64 expiryTs);
    event MutualClose(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination);
    event EscapeWithdrawalInitiated(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination, uint64 challengeDeadline);
    event EscapeWithdrawalFinalized(uint32 indexed noteId, uint256 nullifier, uint128 finalBalance, address destination);
}

pub const WEI_PER_GWEI: u128 = 1_000_000_000;

pub struct Chain {
    provider: DynProvider,
    pub from: Address,
    pub vault: Address,
}

impl Chain {
    pub fn new(rpc_url: &str, private_key: &str, vault: Address) -> Result<Self> {
        let signer: PrivateKeySigner = private_key
            .trim()
            .parse()
            .map_err(|_| anyhow::anyhow!("CLIENT_PRIVATE_KEY is not a private key"))?;
        let from = signer.address();
        let provider = ProviderBuilder::new()
            .wallet(EthereumWallet::from(signer))
            .connect_http(rpc_url.parse().context("RPC_URL is not a URL")?)
            .erased();
        Ok(Self {
            provider,
            from,
            vault,
        })
    }

    pub async fn chain_id(&self) -> Result<u64> {
        Ok(self.provider.get_chain_id().await?)
    }

    pub async fn code_hash(&self, address: Address) -> Result<B256> {
        Ok(keccak256(self.provider.get_code_at(address).await?))
    }

    pub async fn now(&self) -> Result<u64> {
        let block = self
            .provider
            .get_block_by_number(alloy::eips::BlockNumberOrTag::Latest)
            .await?
            .context("no latest block")?;
        Ok(block.header.timestamp)
    }

    async fn call(&self, data: Vec<u8>) -> Result<Bytes> {
        let request = TransactionRequest::default()
            .to(self.vault)
            .input(data.into());
        Ok(self.provider.call(request).await?)
    }

    pub async fn note_record(&self, note_id: u32) -> Result<(U256, u8)> {
        let raw = self
            .call(noteRecordCall { noteId: note_id }.abi_encode())
            .await?;
        let decoded = noteRecordCall::abi_decode_returns(&raw)?;
        Ok((decoded.leaf, decoded.status))
    }

    pub async fn state_signing_key(&self) -> Result<(U256, U256)> {
        let x = stateSigningKeyXCall::abi_decode_returns(
            &self.call(stateSigningKeyXCall {}.abi_encode()).await?,
        )?;
        let y = stateSigningKeyYCall::abi_decode_returns(
            &self.call(stateSigningKeyYCall {}.abi_encode()).await?,
        )?;
        Ok((x, y))
    }

    /// Send one transaction from the client's key to the vault and wait for its receipt; a revert is an error.
    pub async fn send(
        &self,
        data: Vec<u8>,
        value_wei: U256,
        extra_gas: u64,
    ) -> Result<TransactionReceipt> {
        let mut request = TransactionRequest::default()
            .from(self.from)
            .to(self.vault)
            .input(data.into())
            .value(value_wei);
        let estimate = self.provider.estimate_gas(request.clone()).await?;
        // A deposit's gas depends on the note ID it lands on (docs/deployment.md, deposit gas limit).
        request = request.gas_limit(estimate + extra_gas);
        let receipt = self
            .provider
            .send_transaction(request)
            .await?
            .get_receipt()
            .await?;
        ensure!(
            receipt.status(),
            "transaction {} reverted",
            receipt.transaction_hash
        );
        Ok(receipt)
    }

    pub async fn deposit(
        &self,
        commitment: B256,
        amount_gwei: u128,
        fresh_slot_gas: u64,
    ) -> Result<(TransactionReceipt, u32, u64)> {
        let data = depositCall {
            commitment: FixedBytes(commitment.0),
            amount: amount_gwei,
        }
        .abi_encode();
        let value = U256::from(amount_gwei) * U256::from(WEI_PER_GWEI);
        let receipt = self.send(data, value, 2 * fresh_slot_gas).await?;
        for log in receipt.inner.logs() {
            if log.address() != self.vault {
                continue;
            }
            if let Ok(event) = log.log_decode::<NoteDeposited>() {
                let event = event.inner.data;
                ensure!(
                    event.amount == amount_gwei,
                    "the vault recorded another amount"
                );
                ensure!(
                    B256::from(event.commitment) == commitment,
                    "the vault recorded another commitment"
                );
                return Ok((receipt, event.noteId, event.expiryTs));
            }
        }
        bail!("no NoteDeposited event in {}", receipt.transaction_hash)
    }

    pub async fn finalize_escape(&self, note_id: u32) -> Result<TransactionReceipt> {
        self.send(
            finalizeEscapeWithdrawalCall { noteId: note_id }.abi_encode(),
            U256::ZERO,
            50_000,
        )
        .await
    }
}

/// The first vault event `E` in `receipt`.
pub fn event<E: alloy::sol_types::SolEvent>(
    receipt: &TransactionReceipt,
    vault: Address,
) -> Option<E> {
    receipt
        .inner
        .logs()
        .iter()
        .filter(|log| log.address() == vault)
        .find_map(|log| log.log_decode::<E>().ok().map(|decoded| decoded.inner.data))
}
