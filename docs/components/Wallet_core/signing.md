# Signing

**Signing lives in Rust, and only in Rust.** Keys, the wallet's phrase and every signature stay inside the Rust wallet core. The model, the chat, the webview and the Node bridge hold no key and have no way to sign: they can only prepare a transaction and hand Rust its unsigned bytes. Rust decodes those bytes, shows the user what they do, checks them against what the user asked for and the spending policy, and signs exactly those bytes after the PIN. Every kind of transaction in PAWS goes through this one signer: sends, swaps, batches, stealth payments, Privacy Pools, scheduled-payment grants.

**Live on Sepolia:** sends and swaps signed by the Rust wallet core. **Local:** the tests below.

## Signing lives in Rust

| Process | Holds keys | Can sign | What it does |
|---|---|---|---|
| Model (NEAR AI, over Tor) | No | No | Sees a masked copy of the request; proposes with placeholders; any address it names is only a reference, checked by code against the user's own words and saved contacts; it never sets an amount or calldata |
| Webview and agent worker | No | No | The UI shows review cards and collects the PIN; both reach Rust only through allow-listed commands |
| Node bridge | No | No | Builds and simulates unsigned transactions, broadcasts signed bytes over Tor; accepts only bytes signed by the approved sender |
| **Rust wallet core** | **Yes, sealed under the PIN** | **Yes** | Decodes, reviews, checks the policy, signs after the PIN, re-checks the signed bytes |

```mermaid
flowchart TD
    subgraph PC["Your computer"]
        W["<b>Webview</b><br/>review card · PIN entry<br/>no keys"]
        N["<b>Node bridge</b><br/>unsigned bytes · broadcast<br/>no keys"]
        R["<b>Rust wallet core</b><br/>keys · PIN check<br/>review · policy · signer"]
        W -->|"PIN, via allow-listed commands"| R
        N -->|"unsigned bytes"| R
        R -->|"signed bytes only"| N
    end
    N --> T{{"<b>Tor</b>"}}
    T --> RPC["Sepolia RPCs"]
    classDef secret fill:#fdecec,stroke:#c0392b,color:#4a0f0a
    classDef pub fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class R secret
    class W,N,T pub
    class RPC ext
```

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| Node has no signer | `send.sign` and `swap.sign` don't exist on the bridge (`Node signs nothing any more`) | Local (`bridgeRustSigning.test.ts`) |
| Node prepares a send without any wallet in its process, and hands Rust the exact unsigned bytes | `prepares using the public sender without a wallet in the Node process`, `hands Rust the exact unsigned bytes` | Local (`bridgeRustSigning.test.ts`) |
| Node broadcasts only the approved bytes, signed by the approved sender | Other bytes, another signer, an expired approval and every changed field are refused | Local (`txSign.test.ts`) |
| The webview can't reach the wallet's internal methods | `internal_methods_are_refused_on_the_webview_path_and_required_on_the_native_path` | Local |
| A send signed by Rust after the PIN lands on chain | [`0xa1b6ee1b…`](https://sepolia.etherscan.io/tx/0xa1b6ee1bcb9826b8d262482d7e529eb8b838fb69205a98d62b13fbbf68ca935e) | Live |
| A swap signed by Rust approves exactly the amount swapped, never unlimited | Approve exactly 2 USDC [`0xafd34c54…`](https://sepolia.etherscan.io/tx/0xafd34c54211e9b7429e2db11e5b118ab0546dc244b4eb42c99822d089b8ede91), then swap [`0xc8f41f08…`](https://sepolia.etherscan.io/tx/0xc8f41f088dbd3a5f8517d4953edf2ddd0624cf35f4408992c80ce7a94f2af9cb) | Live |
| Rust never signs bytes changed after approval | `bytes_changed_after_approval_are_refused`, `any_change_after_approval_breaks_the_digest` | Local |
| Rust blocks a review that doesn't match what the user typed | `tampered_swap_shows_stranger_address_and_is_blocked` | Local |
| An expired approval or a wrong PIN signs nothing; three wrong PINs lock local data | `an_expired_approval_is_refused_before_the_key_is_touched`, `a_wrong_pin_or_another_profile_is_refused`, `secrets` tests | Local |
| The signing record can't be edited, reordered or rewritten | `signing::ledger` tests | Local |

## Flow

```mermaid
flowchart TD
    D["<b>Draft</b><br/>chat, screen or terminal"]
    N["<b>Node bridge</b><br/>builds and simulates"]
    RV["<b>Rust review</b><br/>decode · You asked · policy"]
    U(["<b>User</b><br/>reads the card, enters PIN"])
    S["<b>Rust signer</b><br/>same digest · re-parse · sender"]
    B["<b>Broadcast</b><br/>over Tor, once"]
    D -->|"1 · prepare"| N
    N -->|"2 · unsigned bytes"| RV
    RV -->|"3 · review card"| U
    U -->|"4 · PIN"| S
    S -->|"5 · signed bytes"| B
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef secret fill:#fdecec,stroke:#c0392b,color:#4a0f0a
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class D,U you
    class RV,S secret
    class N,B ext
```

1. A draft names what to do. Any address the model names is only a reference, checked by code against the user's own words and saved contacts. The model never sets an amount or calldata.
2. Node builds and simulates the transaction and hands Rust the unsigned bytes. It holds no key.
3. Rust decodes those bytes, compares them with what the user typed ("You asked"), checks the policy, and returns a review card bound to the transaction's digest for 2 minutes.
4. The user approves with the PIN. Rust checks it and opens the key for this one signature.
5. Rust signs only if the digest still matches, re-parses the signed bytes, compares every field and recovers the sender. Node broadcasts those bytes once.

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Signer (`signing/mod.rs`, `signing/sign.rs`) | The only signer in the app. The key is derived for one signature and zeroized. Signs only Sepolia, only the approved sender, only the exact bytes whose digest matches the review: EIP-1559 transactions, and one EIP-7702 upgrade to the pinned delegator. Grants and messages are typed signatures, shown decoded first. Re-parses and compares every field after signing. | |
| PIN (`secrets/`) | 4 digits, checked in Rust for every signature; guessing is capped, since three wrong tries lock local data until the device password is entered. Never a command-line argument; errors never contain it. | |
| Review (`signing/review/`) | Built in Rust from the exact bytes. Known contracts (ERC-20 tokens, WETH, Uniswap V2 and V3 routers, MetaMask's DelegationManager and delegator) are shown through pinned ERC-7730 descriptors; Privacy Pools, stealth, batch and grant transactions have their own decoded reviews; any other contract is shown as raw data. Says what becomes public. | |
| You asked (`signing/review/asked.rs`) | Recipient, amount, token and spender typed by the user must match the decoded bytes, or the review is blocked. | |
| Spending policy (`signing/policy_check.rs`) | Checked in Rust before every signature: 0.01 ETH per transaction by default (at most 1 ETH), a 0.05 ETH fee cap, token amounts and batch totals. The policy file is signed and can't be rolled back. Loosening it needs the device password; chat can only make it stricter. | Limits are per transaction. |
| Broadcast (`tx/broadcast.ts`) | Signed once. An unclear result is looked up by hash; at most the same bytes are resent, never re-signed. The nonce must still be the signed one. | |
| Ledger (`signing/ledger.rs`) | Reviews, signatures and refusals are kept in a hash chain with a MAC and signed anchors in the encrypted profile, and can be exported and verified. | |

## Limitations

- **L1. Scheduled payments.** After the user approves a schedule with the PIN, each payment is signed without a PIN by a session key that can only redeem that schedule's on-chain grants (see [Agent Account](agent-account.md)).
- **L2. Scope.** Sepolia only.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/unit/bridgeRustSigning.test.ts tests/unit/txSign.test.ts tests/unit/txBroadcast.test.ts)
(cd frontend && pnpm exec vitest run src/features/approval/sign.test.ts)
(cd frontend/src-tauri && cargo test --locked --lib -- signing:: secrets:: commands::signing commands::backend)
```

**Credits:** alloy (EIP-1559 encoding and signing), ERC-7730 clear-signing descriptors, Argon2id and AES-GCM (key sealing), SQLCipher.
