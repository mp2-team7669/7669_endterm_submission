# Privacy Pools

PAWS moves ETH from one of the user's stealth addresses into **0xbow Privacy Pools v2** on Sepolia, then withdraws it to the main account with a zero-knowledge proof. On chain, the deposit and the withdrawal are linked only by the pool. Every secret stays in the Rust wallet core, every transaction needs the PIN after a decoded review, and all traffic goes over Tor. It is available in **Menu › Privacy › Private pool**, from chat ("deposit 0.01 ETH to the privacy pool", "withdraw from the pool", "is my deposit approved?") and in the terminal. Chat only drafts: its cards call the same Rust prepare and approve commands as the pool screen, and every approval takes the PIN.

**Live on Sepolia:** registration, deposit, direct withdrawal. **Tested, not run live:** ragequit, and relayed withdrawal, because the 0xbow relayer refuses Tor ([L1](#limitations)).

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| Stealth address → pool → main | Deposit [`0x16d01f85…`](https://sepolia.etherscan.io/tx/0x16d01f85344991637056c1c8dc545b95eb9fa2fb2e389c9b98ae9d554e5da8f7) (0.0025 ETH), withdrawal [`0xd22b1936…`](https://sepolia.etherscan.io/tx/0xd22b1936f89a5f636b273f766c9b3acb847cca37ac1f24c104b4de6aba1600a4) (0.002 ETH) | Live |
| Neither transaction links stealth address, pool account and main | Deposit calldata and logs contain no pool account or main address. Withdrawal calldata and logs contain no stealth address or pool account, and the spent note appears only as a nullifier | Live |
| The pool account registers keys derived from the wallet's seed | Keystore [`0xe25c631c…`](https://sepolia.etherscan.io/tx/0xe25c631cf3b8a4e523285cc444bef52bed15ab80656b3c85d2d79414aabfa859), viewing key [`0x74ed875c…`](https://sepolia.etherscan.io/tx/0x74ed875c1309695639cbe5ab5a04f37eba2e16607c3bc7de4b09878670990fc1) | Live |
| Chat drafts pool steps without a model, and never signs | Each draft is a review card approved with the PIN | `backend/tests/poolChat.test.ts`, `frontend/src/features/chat/poolDepositCard.test.tsx` |

## Flow

```mermaid
flowchart TD
    PAY(["Someone pays you"])
    SA["<b>Stealth address</b><br/>one-time, only you can find it"]
    ASP["<b>0xbow ASP</b><br/>approves clean deposits"]
    POOL[("<b>0xbow Privacy Pool</b><br/>Sepolia")]
    MAIN["<b>Main account</b>"]
    PA["<b>Pool account</b>"]
    PAY -->|"1 · stealth payment"| SA
    SA -.->|"0 · registration gas"| PA
    SA -->|"2 · deposit"| POOL
    ASP -.->|"3 · approval"| POOL
    POOL -->|"4 · private withdrawal"| MAIN
    POOL -.->|"5 · ragequit"| PA
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef pool fill:#e9f7ef,stroke:#1f9d55,color:#0b3d22
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class SA,MAIN,PA you
    class POOL pool
    class PAY,ASP ext
```

0. The pool account needs gas once, to register. It is funded from a stealth address, never from main, so main stays unlinked.
1. A payment link pays a fresh stealth address, so the payer never sees the main account.
2. The deposit puts a commitment and an encrypted note on chain, but not the owner.
3. The ASP publishes the set of approved deposits.
4. A ZK proof shows the withdrawer owns an unspent, approved note without saying which one, so the payer's payment isn't linked to main on chain.
5. Ragequit takes the whole note out publicly. It needs neither the ASP nor a relayer.

## Trust boundary

```mermaid
flowchart TD
    subgraph PC["Your computer"]
        R["<b>Rust wallet core</b><br/>seed · pool keys · note secrets<br/>proofs · signing"]
        N["<b>Node bridge</b><br/>public data and<br/>signed transactions only"]
        R --> N
    end
    N --> T{{"<b>Tor</b> · no direct fallback"}}
    T --> RPC["Sepolia RPCs"]
    T --> ASPH["0xbow ASP"]
    T --> IPFS["IPFS<br/>circuit files"]
    classDef secret fill:#fdecec,stroke:#c0392b,color:#4a0f0a
    classDef pub fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class R secret
    class N,T pub
    class RPC,ASPH,IPFS ext
```

The seed, pool keys, note secrets and proof witness never leave the device: they stay in the Rust wallet core and its local prover. Before use, PAWS checks every input:
- contract code and circuit files must match pinned hashes;
- the ASP set must rebuild the on-chain root;
- receipts must be proven against block headers.

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Identity and registration (`pool_identity.rs`) | Keys come from the seed in Rust, so there is nothing new to back up (recovery path `m/44'/60'/20567'/5'/0'`). They match the 0xbow SDK test vectors. | The pool account needs its own gas for registration. |
| Pool session (`commands/pool/session.rs`) | One PIN unlocks the pool for five minutes to read notes and prepare deposits and withdrawals. Every approval still needs its own PIN. | |
| Registration funding (`commands/pool/funding.rs`) | Sends only the gas registration still needs, from one of the wallet's stealth addresses, signed with that address's key after the PIN. | The funding transfer is a public link between that stealth address and the pool account. |
| Note codec and scanner (`pool_note.rs`, `pool_scan.rs`) | A note counts only if its decrypted commitment matches the on-chain operation. Tampered ciphertext is refused. | One scan covers at most 256 blocks. A full restore from the pool's deployment block needs an older history source. |
| Deposit (`pool_deposit.rs`) | Rust rebuilds the commitment and calldata and binds them to the review. Deposits are refused while the ASP set can't be verified. "Max" deposits the most the stealth address can pay after fees. | The amount and time are public. Native ETH only. |
| ASP set check (`poolAspSnapshot.ts`, `pool_state.rs`) | The ASP's list is used only if it rebuilds the on-chain root, with the IPFS snapshot (hash checked) as fallback. | Only the ASP's latest root is accepted. |
| Prover (`pool-prover/`) | A separate local binary builds the proofs, about 1.4 s each. Circuit files are pinned by SHA-256. | We use 0xbow's circuits as published; we didn't audit them. |
| Direct withdrawal (`withdraw_direct.rs`) | Rust checks the note is unspent and encrypts the change back to the wallet. After the PIN it re-reads the roots and refuses if they changed. | Main pays gas and is the visible sender. |
| Relayed withdrawal (`withdraw.rs`, `pool_quote.rs`) | The relayer's quote must be signed by its pinned signer. Fee and expiry are bound to the review. After a timeout, PAWS reconciles by nullifier, and the pending slot blocks a second send. | Not live ([L1](#limitations)). Terminal only. |
| Pending operations (`pool_pending.rs`, `commands/pool/mod.rs`) | Signed bytes are saved before sending, so a retry reuses them and a lost reply is followed by hash; a transaction is never signed twice. A transaction settles once its block is verified by the light client, without waiting for finality. | One pool operation at a time. |
| Chat (`pipeline/harness/poolChat.ts`) | Deposit, withdrawal and status messages are recognised by code, with no model. Drafts use the same Rust prepare and approval as the pool screen. | |

## Limitations

- **L1. Relayed withdrawal doesn't work on Sepolia.** The 0xbow Sepolia relayer is hosted on Google Cloud, which returns HTTP 403 to every Tor exit we tried. That is outside our control. PAWS sends nothing outside Tor and we did not make an exception, so live withdrawals are direct. A relayer that accepts Tor would enable it with no code change.
- **L2. Small anonymity set.** Sepolia has few pool users, so the amount and timing of a deposit and withdrawal can still link them.
- **L3. The ASP decides approval.** It can delay or refuse a deposit; ragequit always returns the funds. Its root changes every few minutes, so a slow submission can fail and must be retried.
- **L4. Scope.**
  - Sepolia and native ETH only.
  - Not available to scheduled payments.
  - The app's pool screen has deposit, direct withdrawal, public exit (ragequit) and note scan.
  - Chat has deposit, direct withdrawal and status.
  - Relayed withdrawal is terminal only.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/unit/chain/pool.test.ts tests/unit/chain/poolAspSnapshot.test.ts tests/unit/chain/poolTreeCache.test.ts tests/poolChat.test.ts)
(cd frontend && pnpm exec vitest run src/features/settings/poolApi.test.tsx src/features/chat/poolDepositCard.test.tsx)
(cd frontend/src-tauri && cargo test --locked --lib -- signing::pool commands::pool)
```

**Credits:** 0xbow Privacy Pools v2 (contracts, circuits, SDK, ASP), circomlib, `light-poseidon`, LeanIMT (`@zk-kit/lean-imt.sol`), ERC-5564/6538.
