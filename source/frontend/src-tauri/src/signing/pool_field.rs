use alloy_primitives::{B256, U256, uint};
use ark_bn254::Fr;
use light_poseidon::{Poseidon, PoseidonBytesHasher};

pub(super) const BN254_ORDER: U256 =
    uint!(21888242871839275222246405745257275088548364400416034343698204186575808495617_U256);

pub(crate) fn hash(inputs: &[&[u8]]) -> Result<B256, light_poseidon::PoseidonError> {
    Poseidon::<Fr>::new_circom(inputs.len())?
        .hash_bytes_be(inputs)
        .map(B256::from)
}
