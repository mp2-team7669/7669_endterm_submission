//! Build-only stub: PAWS uses XChaCha20Poly1305 only for privacy-pool notes (signing/pool_note.rs). Panics if called.
pub use aead::{self, AeadCore, AeadInPlace, Error, KeyInit, KeySizeUser};
use aead::consts::{U0, U16, U24, U32};
const STUB: &str = "offline build stub: chacha20poly1305 is not available in this audit build";
pub struct XChaCha20Poly1305;
pub type XNonce = aead::Nonce<XChaCha20Poly1305>;
pub type Key = aead::Key<XChaCha20Poly1305>;
impl KeySizeUser for XChaCha20Poly1305 { type KeySize = U32; }
impl KeyInit for XChaCha20Poly1305 { fn new(_: &aead::Key<Self>) -> Self { panic!("{STUB}") } }
impl AeadCore for XChaCha20Poly1305 { type NonceSize = U24; type TagSize = U16; type CiphertextOverhead = U0; }
impl AeadInPlace for XChaCha20Poly1305 {
    fn encrypt_in_place_detached(&self, _: &aead::Nonce<Self>, _: &[u8], _: &mut [u8]) -> aead::Result<aead::Tag<Self>> { panic!("{STUB}") }
    fn decrypt_in_place_detached(&self, _: &aead::Nonce<Self>, _: &[u8], _: &mut [u8], _: &aead::Tag<Self>) -> aead::Result<()> { panic!("{STUB}") }
}
