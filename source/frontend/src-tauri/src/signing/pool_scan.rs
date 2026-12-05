use std::collections::{BTreeMap, BTreeSet};

use alloy_primitives::{Address, B256, Bytes, U256, address};
use alloy_sol_types::{SolEvent, sol};
use serde::{Deserialize, Serialize};

use super::{pool_identity::PoolIdentity, pool_tx::NATIVE_ETH};

const VAULT: Address = address!("09b94d3127019298757a6ceeb7911922085f7c01");

sol! {
    event Note(bytes32 indexed hint, bytes data);
    event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller);
    event Transacted(uint256[] outputCommitments, uint256[] nullifierHashes, address indexed asset,
                     uint256 withdrawnValue, address indexed caller);
}

#[derive(Debug, thiserror::Error)]
#[error("Invalid verified pool scan page.")]
pub(crate) struct ScanError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanPage {
    from_block: u64,
    to_block: u64,
    receipts: Vec<Receipt>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    transaction_hash: B256,
    block_number: u64,
    timestamp: u64,
    logs: Vec<ReceiptLog>,
}

#[derive(Deserialize)]
struct ReceiptLog {
    address: Address,
    topics: Vec<B256>,
    data: Bytes,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FoundNote {
    pub commitment: B256,
    pub value_wei: String,
    pub transaction_hash: B256,
    pub block_number: u64,
    pub created_at: u64,
}

impl ScanPage {
    pub(crate) fn recover(
        self,
        range: (u64, u64),
        identity: &PoolIdentity,
    ) -> Result<Vec<FoundNote>, ScanError> {
        if range != (self.from_block, self.to_block) || self.receipts.len() > 16 {
            return Err(ScanError);
        }
        let mut commitments = BTreeSet::new();
        let mut notes = Vec::new();
        for receipt in self.receipts {
            if !(self.from_block..=self.to_block).contains(&receipt.block_number) {
                return Err(ScanError);
            }
            for (commitment, recovered) in receipt.decrypt_notes(identity)? {
                receipt.record(
                    commitment,
                    recovered.principal,
                    &mut commitments,
                    &mut notes,
                );
            }
        }
        Ok(notes)
    }
}

impl Receipt {
    pub(crate) fn decrypt_notes(
        &self,
        identity: &PoolIdentity,
    ) -> Result<Vec<(B256, super::pool_note::RecoveredNote)>, ScanError> {
        if self.timestamp == 0 || self.transaction_hash.is_zero() {
            return Err(ScanError);
        }
        let mut group = BTreeMap::new();
        let mut out = Vec::new();
        for log in &self.logs {
            if log.address != VAULT {
                continue;
            }
            match log.topics.first().copied() {
                Some(Note::SIGNATURE_HASH) => {
                    let note = Note::decode_raw_log_validate(&log.topics, &log.data)
                        .map_err(|_| ScanError)?;
                    // Native-ETH note payloads, including encryption overhead, fit in this bound.
                    if note.data.len() <= 256 {
                        if let Ok((commitment, note)) = identity.identify_note(&note.data) {
                            group.insert(commitment, note);
                        }
                    }
                }
                Some(Deposited::SIGNATURE_HASH) => {
                    let deposit = Deposited::decode_raw_log_validate(&log.topics, &log.data)
                        .map_err(|_| ScanError)?;
                    let commitment = B256::from(deposit.outputCommitment);
                    if deposit.asset == NATIVE_ETH
                        && let Some(found) = group.remove(&commitment)
                        && found.principal == deposit.depositedValue
                    {
                        out.push((commitment, found));
                    }
                    group.clear();
                }
                Some(Transacted::SIGNATURE_HASH) => {
                    let tx = Transacted::decode_raw_log_validate(&log.topics, &log.data)
                        .map_err(|_| ScanError)?;
                    for commitment in tx.outputCommitments.into_iter().map(B256::from) {
                        if tx.asset == NATIVE_ETH
                            && let Some(found) = group.remove(&commitment)
                        {
                            out.push((commitment, found));
                        }
                    }
                    group.clear();
                }
                _ => {}
            }
        }
        Ok(out)
    }

    pub(crate) fn recover_note(
        self,
        target: Option<B256>,
        identity: &PoolIdentity,
    ) -> Result<(B256, super::pool_note::RecoveredNote, u64), ScanError> {
        let mut matches = self.decrypt_notes(identity)?;
        let found = match target {
            Some(expected) => matches
                .into_iter()
                .find(|(c, _)| *c == expected)
                .ok_or(ScanError)?,
            None => {
                if matches.len() != 1 {
                    return Err(ScanError);
                }
                matches.pop().ok_or(ScanError)?
            }
        };
        Ok((found.0, found.1, self.timestamp))
    }

    fn record(
        &self,
        commitment: B256,
        value: U256,
        seen: &mut BTreeSet<B256>,
        notes: &mut Vec<FoundNote>,
    ) {
        if seen.insert(commitment) {
            notes.push(FoundNote {
                commitment,
                value_wei: value.to_string(),
                transaction_hash: self.transaction_hash,
                block_number: self.block_number,
                created_at: self.timestamp,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::Secret;
    use zeroize::Zeroizing;

    fn wallet(key: u8) -> PoolIdentity {
        PoolIdentity::derive(&Secret::PrivateKey(Zeroizing::new([key; 32]))).unwrap()
    }

    fn log(event: impl SolEvent) -> ReceiptLog {
        ReceiptLog {
            address: VAULT,
            topics: event.encode_log_data().topics().to_vec(),
            data: event.encode_data().into(),
        }
    }

    fn page(logs: Vec<ReceiptLog>) -> ScanPage {
        ScanPage {
            from_block: 100,
            to_block: 101,
            receipts: vec![Receipt {
                transaction_hash: B256::repeat_byte(1),
                block_number: 101,
                timestamp: 1_800_000_000,
                logs,
            }],
        }
    }

    #[test]
    fn recovers_only_receipt_bound_native_deposits_and_change() {
        use super::super::pool_note::DepositNote;

        let identity = wallet(1);
        let deposit = DepositNote::fresh(identity.owner(), U256::from(500)).unwrap();
        let (cipher, _) = deposit
            .seal(identity.viewing_public_key(), identity.viewing_public_key())
            .unwrap();
        let note_event = || {
            log(Note {
                hint: cipher.hint,
                data: cipher.data.clone(),
            })
        };
        let deposited = |amount| {
            log(Deposited {
                outputCommitment: U256::from_be_bytes(deposit.commitment().0),
                asset: NATIVE_ETH,
                depositedValue: U256::from(amount),
                caller: Address::ZERO,
            })
        };
        let valid = page(vec![note_event(), deposited(500)]);
        assert_eq!(
            valid.recover((100, 101), &identity).unwrap()[0].value_wei,
            "500"
        );
        assert!(
            page(vec![note_event(), deposited(501)])
                .recover((100, 101), &identity)
                .unwrap()
                .is_empty()
        );
        assert!(
            page(vec![note_event(), deposited(500)])
                .recover((100, 101), &wallet(2))
                .unwrap()
                .is_empty()
        );

        let recovered = identity
            .recover_note(&cipher.data, deposit.commitment(), deposit.principal())
            .unwrap();
        let change = recovered
            .change(
                identity.owner(),
                identity.viewing_public_key(),
                U256::from(300),
            )
            .unwrap();
        let change_note = log(Note {
            hint: change.ciphertext.hint,
            data: change.ciphertext.data,
        });
        let transacted = log(Transacted {
            outputCommitments: vec![U256::from_be_bytes(change.commitment.0)],
            nullifierHashes: vec![U256::from(6)],
            asset: NATIVE_ETH,
            withdrawnValue: U256::from(200),
            caller: Address::ZERO,
        });
        assert_eq!(
            page(vec![change_note, transacted])
                .recover((100, 101), &identity)
                .unwrap()[0]
                .value_wei,
            "300"
        );
    }
}
