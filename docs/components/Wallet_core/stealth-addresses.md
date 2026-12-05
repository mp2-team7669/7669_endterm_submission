# Stealth Addresses

PAWS lets someone pay you without learning your main account: every payment lands at a fresh one-time address that only your wallet can find and spend (ERC-5564 scheme 1, published through the ERC-6538 registry). The stealth keys come from the same recovery phrase and stay in the Rust wallet core; registering, paying and spending each need the PIN after a decoded review. It is in **Menu › Privacy › Stealth addresses** (switch, register, scan, found payments, sweep), in chat ("send 0.01 ETH to Kabir privately", "scan for stealth payments"), behind payment links, and in the terminal.

**Live on Sepolia:** registration, and spending a stealth address into the privacy pool. **Anvil, with the real Sepolia contracts:** register → pay → scan → spend end to end.

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| Main publishes the wallet's meta-address to the canonical ERC-6538 registry, exactly as reviewed | [`0x876bfed2…`](https://sepolia.etherscan.io/tx/0x876bfed225a6e0a4b8b879c3e68b5c0e1b41435df2280089972d4722a8a54241): zero value, calldata `registerKeys(1, meta)`; the registry returns the meta-address | Live |
| A stealth address is spent with a key derived from the phrase | Privacy pool deposit [`0x16d01f85…`](https://sepolia.etherscan.io/tx/0x16d01f85344991637056c1c8dc545b95eb9fa2fb2e389c9b98ae9d554e5da8f7), sent from the stealth address | Live |
| Register, pay two stealth addresses, find exactly those two, spend one | Bob registers; Alice pays two addresses in one batch; Bob's viewing key finds exactly those two, Alice's finds none; Bob spends one to Carol | Anvil (`anvil_register_pay_scan_and_spend`) |
| Scheme 1 is computed the same way by two independent implementations | TypeScript (following ScopeLift's reference SDK) and Rust produce the same keys and addresses (`stealth_vectors.json`) | Local |
| A forged announcement can't make PAWS claim or spend an address | Other address, wrong view tag, bad key and someone else's payment are all refused | Local (`signing::stealth`) |
| Chat sends privately only to a registered saved contact | Setting off, unregistered recipient, underfunded payer: each refused with a reason | Local (`stealthChat.test.ts`) |

## Flow

```mermaid
flowchart TD
    MAIN["<b>Main account</b>"]
    REG[("<b>ERC-6538 registry</b><br/>meta-address")]
    PAYER["<b>Payer's Agent Account</b>"]
    SA["<b>Stealth address</b><br/>one-time, only you can find it"]
    ANN[("<b>ERC-5564 Announcer</b>")]
    OUT(["<b>Saved contact</b> or<br/><b>privacy pool</b>"])
    MAIN -->|"1 · register meta-address"| REG
    REG -.->|"2 · lookup"| PAYER
    PAYER -->|"3 · pay"| SA
    PAYER -->|"3 · announce"| ANN
    ANN -.->|"4 · scan with the viewing key"| SA
    SA -->|"5 · spend"| OUT
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef chain fill:#e9f7ef,stroke:#1f9d55,color:#0b3d22
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class MAIN,SA you
    class REG,ANN chain
    class PAYER,OUT ext
```

1. Main registers the wallet's meta-address (two public keys) once.
2. The payer's wallet reads it from the registry, only for a saved contact.
3. One batch pays a fresh address and announces it on chain (an ephemeral key and a one-byte view tag). Nobody else can tell whose address it is.
4. The wallet scans the announcements with its viewing key and keeps only addresses that derive exactly from its own keys.
5. The spending key for that address is derived after the PIN. It can be sent to a saved contact, into the privacy pool, or to your own account after a warning that this links them.

## Private pay and receive

**Pay privately.** Turn on **Stealth payments** (Menu › Privacy › Stealth addresses; Maximum privacy turns it on too). Then:
- batch payments to saved contacts go to a fresh stealth address of each contact, from the Agent Account;
- in chat, "send 0.01 ETH to Kabir privately" does the same for one contact.

A contact with no registered meta-address is refused by Rust, naming the payment; chat offers to send normally instead. The review card shows "Kabir · new one-time address 0x…", so the user still approves a payment to Kabir.

**Receive privately.** Register once with the PIN. After that:
- PAWS contacts, and any ERC-5564 wallet that reads the registry, pay you at fresh addresses;
- each payment link gets its own stealth address, so the payer never sees the main account;
- "Scan for payments" (or "scan for stealth payments" in chat) finds them;
- each can be swept to a saved contact, deposited into the privacy pool, or moved to your own account after a link warning.

## Trust boundary

```mermaid
flowchart TD
    subgraph PC["Your computer"]
        R["<b>Rust wallet core</b><br/>spending key · viewing key<br/>announcements · signing"]
        N["<b>Node bridge</b><br/>registry reads, announcement logs,<br/>signed transactions"]
        R --> N
    end
    N --> T{{"<b>Tor</b> · no direct fallback"}}
    T --> RPC["Sepolia RPCs"]
    classDef secret fill:#fdecec,stroke:#c0392b,color:#4a0f0a
    classDef pub fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class R secret
    class N,T pub
    class RPC ext
```

The spending key is never stored: it is derived from the phrase after the PIN. The viewing key sits in the encrypted wallet record; it can recognise payments but never spend them. Node fetches public data and broadcasts signed bytes; Rust re-checks every registry entry and announcement it returns.

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Keys (`signing/stealth.rs`) | Spending `m/5564'/0'/0'` and viewing `m/5564'/0'/1'`, derived from the wallet's seed, so there is nothing new to back up. Only the full two-key meta-address is accepted. | |
| Registration (`signing/stealth.rs`) | Main signs only `registerKeys(1, meta)` to the pinned registry, with no ETH; the signed bytes are re-parsed and compared. | |
| Private payment (`signing/batch_decode.rs`, `commands/stealth.rs`) | Rust builds a fresh address and announcement per payment and signs only when each announcement on the pinned Announcer names its own payment's address. The recipient's meta-address comes from the registry, for saved contacts only. | Paid from the Agent Account. |
| Scanner (`commands/stealth.rs`) | View tag first, then the address must derive exactly from the wallet's keys; anything else is dropped. | Manual; 50,000 blocks (about a week) per scan. |
| Sweep (`commands/stealth.rs`) | The key must control exactly that address. Sends to a saved contact; to your own account only after the link warning. | ETH only; the stealth address pays its own gas. |
| Payment links (`payment_links.rs`) | Each request is paid to its own stealth address of the wallet's meta-address, restorable from the phrase and spendable like any other. | |

## Limitations

- **L1. What stays public.** The sender, amount and time of a payment are public. Moving several receipts to your own account links them; the privacy pool breaks that link.
- **L2. Small crowd on Sepolia.** Few stealth payments are announced on Sepolia, so timing can still narrow down who received one.
- **L3. Scope.**
  - Sepolia and ETH only.
  - Paying privately requires the recipient to be a saved contact with a registered meta-address.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/unit/stealth.test.ts tests/unit/accountDerivation.test.ts tests/unit/bridgeStealthMeta.test.ts tests/pipeline/stealthChat.test.ts)
(cd frontend && pnpm exec vitest run src/features/settings/privacyMode.test.ts src/features/settings/privacy.test.ts)
(cd frontend/src-tauri && cargo test --locked --lib -- signing::stealth commands::stealth signing::batch_tests::stealth_batches signing::batch_decode payment_links)
(cd frontend/src-tauri && cargo test --locked --lib anvil_register_pay_scan_and_spend -- --ignored)   # needs anvil and cast
```

**Credits:** ERC-5564 and ERC-6538 (canonical Announcer and Registry deployments), ScopeLift's stealth-address SDK (scheme-1 reference), EIP-7702 and MetaMask's delegator (payer batches), Foundry Anvil.
