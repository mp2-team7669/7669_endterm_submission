use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, U256, address};
use alloy_sol_types::sol;

pub(super) const SEPOLIA: u64 = 11_155_111;
pub(super) const NATIVE_ETH: Address = address!("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");

sol! {
    struct NoteData { bytes32 hint; bytes data; }
    struct DepositProof {
        uint256[2] pA;
        uint256[2][2] pB;
        uint256[2] pC;
        uint256[4] pubSignals;
    }
    struct RagequitProof {
        uint256[2] pA;
        uint256[2][2] pB;
        uint256[2] pC;
        uint256[7] pubSignals;
    }

    struct TransactProof {
        uint256[2] pA;
        uint256[2][2] pB;
        uint256[2] pC;
        uint256[][] pubSignals;
    }
    struct TransactParams { address processor; bytes data; }

    function deposit(DepositProof proof, NoteData noteData, bytes aspCiphertext) payable;
    function ragequit(RagequitProof _proof);
    /// PoolVault v2: anyone may spend, but the processor named in the proof must be msg.sender, and
    /// the vault pays amountOut to it.
    function transact(TransactProof _proof, TransactParams _transactParams, NoteData[] _noteData);
}

pub(crate) struct ReviewLimits {
    pub nonce: u64,
    pub max_gas: u64,
    pub max_total_fee: U256,
}

impl ReviewLimits {
    pub(super) fn allows(&self, tx: &TxEip1559) -> bool {
        let fee = U256::from(tx.gas_limit) * U256::from(tx.max_fee_per_gas);
        tx.chain_id == SEPOLIA
            && tx.nonce == self.nonce
            && (21_000..=self.max_gas).contains(&tx.gas_limit)
            && tx.max_fee_per_gas != 0
            && tx.max_priority_fee_per_gas <= tx.max_fee_per_gas
            && fee <= self.max_total_fee
            && tx.access_list.0.is_empty()
    }
}
