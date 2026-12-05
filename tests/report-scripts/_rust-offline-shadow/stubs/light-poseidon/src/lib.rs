//! Build-only stub: PAWS hashes privacy-pool fields with it (signing/pool_field.rs). Panics if called.
use std::marker::PhantomData;
const STUB: &str = "offline build stub: light-poseidon is not available in this audit build";
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoseidonError { Stub }
impl std::fmt::Display for PoseidonError { fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(STUB) } }
impl std::error::Error for PoseidonError {}
pub struct Poseidon<F>(PhantomData<F>);
impl<F> Poseidon<F> { pub fn new_circom(_: usize) -> Result<Self, PoseidonError> { panic!("{STUB}") } }
pub trait PoseidonBytesHasher { fn hash_bytes_be(&mut self, inputs: &[&[u8]]) -> Result<[u8; 32], PoseidonError>; }
impl<F> PoseidonBytesHasher for Poseidon<F> { fn hash_bytes_be(&mut self, _: &[&[u8]]) -> Result<[u8; 32], PoseidonError> { panic!("{STUB}") } }
