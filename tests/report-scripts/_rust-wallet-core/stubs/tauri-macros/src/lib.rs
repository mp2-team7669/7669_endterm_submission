//! `#[tauri::command]` stub: returns the function unchanged. The real macro only adds a wrapper
//! that the Tauri IPC layer uses to call it; the function body is the same.
use proc_macro::TokenStream;
#[proc_macro_attribute]
pub fn command(_attr: TokenStream, item: TokenStream) -> TokenStream {
    item
}
