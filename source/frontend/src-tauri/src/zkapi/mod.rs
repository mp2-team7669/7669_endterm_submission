// @pipeline zkapi-payment
//! The PAWS client of ZKRoutstr protocol v1 (`ZKRoutstr-API/protocol/README.md`): one zkAPI proof pays for one
//! connection to the Routstr node. The note secret and its journal live here, in Rust, and never reach Node, the
//! webview, a log or the database (goal 261130-client-side-routstr-node, part 2). Node only fetches over Tor and
//! carries the credential (a proof, no secret) to the node.
//!
//! `pins`: the protocol's pins and the trusted deployment, compiled in and cross-checked. `billing`: §5-6 as the
//! client can know it. `payload`: the credential's payload (§4). `offer`: the node's signed offer, checked against
//! the pins (§3). `journal`: the note, sealed under the profile secret. `session`: prove a credential, settle a
//! successor (§4, §7).

pub mod billing;
pub mod exit;
pub mod journal;
pub mod offer;
pub mod payload;
pub mod pins;
pub mod session;
pub mod wallet;
