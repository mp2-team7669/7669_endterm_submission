//! `#[derive(specta::Type)]` and `#[specta::specta]` stubs. The real ones only export TypeScript
//! type information for the frontend bindings; they don't change the Rust code.
use proc_macro::TokenStream;
#[proc_macro_derive(Type, attributes(specta))]
pub fn derive_type(_item: TokenStream) -> TokenStream {
    TokenStream::new()
}
#[proc_macro_attribute]
pub fn specta(_attr: TokenStream, item: TokenStream) -> TokenStream {
    item
}
