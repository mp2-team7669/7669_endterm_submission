# Swaps Architecture and Evolution Report

Swaps run on **Sepolia** and support the **13 verified tokens** : **ETH, WETH, USDC, DAI, USDT, LINK, UNI, AAVE, WBTC, EURC, PYUSD, GHO, and USDE**. Any other token is rejected with `"not on the verified list"`. Execution is split across the **Frontend UI**, the **Node sidecar** , and the **Rust wallet core** so no single layer has full control.

## Development Evolution

Swaps matured across six development stages. Stage 1 established a DEX aggregator, minimal UI, and local transaction tracking, followed by fail-closed Ethereum RPC routing over Tor. 

Stage 2 removed `send.sign` and `swap.sign` from Node so private keys remain exclusively in Rust, and isolated RPC traffic into one Tor circuit per account. 

Stage 3 added light-client block verification, `Multicall3` quote/balance/allowance batching, block-indexed `quoteCache`, and startup warmup. 

Stage 4 added SushiSwap V2 and PancakeSwap V3, gas-aware tie-breaking, and strict approval pairing in Rust so approvals only match their exact swap input. 

Stage 5 introduced one-PIN atomic swaps—bundling approve, swap, and allowance cleanup into a single transaction for reviewed pairs on Uniswap V3/V2 and SushiSwap V2, guarded by nonce leases and `atomicPins.json` ceilings. 

Stage 6 enabled all 13 tokens in Mittens chat, enforced the 1% slippage warning, and closed live edge cases such as reporting unreadable balances instead of `0`.

## Visibility and Trust Boundaries

| Actor / Layer | What it knows | What it never sees or does |
| --- | --- | --- |
| **User** | Tokens, amount, min output, DEX, network, PIN, and tx status (`pending`, confirmed, failed). | Raw calldata, ABI encoding, or Tor/RPC plumbing. |
| **Mittens (LLM)** | Natural-language intent and symbolic token/amount references. | Private keys, PINs, or raw tx bytes; the app resolves all real values. |
| **Frontend UI** | Account mode (EOA vs. atomic), confirmation card terms, review digest, and local `pending` hashes. | Private keys or signing secrets; Rust signs only bytes bound to the review digest. |
| **Node Sidecar**  | Verified tokens, DEX allowlist, USD rates, 5-DEX quotes, balances, allowances, simulations, and signed bytes for verification. | User PINs or private keys; prepares and broadcasts, never signs. |
| **Rust Wallet Core**  | PIN, encrypted keys, review digest, and independent atomic rules (allowed DEXs, <= 2 hops, `$10,000` cap, `atomicPins.json`). | Live RPCs or quote discovery; validates handed payloads before signing. |
| **Tor & RPC Providers** | Account-isolated Tor circuits, `Multicall3` `eth_call`s, and signed raw transactions. | User IP address, private keys, or cross-account links on the same device. |
| **Sepolia & DEXs** | Sender address, exact approval or atomic bundle, router call, `minAmountOut`, 20-minute deadline, and gas paid. | Unchosen DEX quotes, off-chain identity, or lingering approvals (reset/spent to `0`). |

## Execution Flow

```mermaid
flowchart TD
  subgraph UI["1. Request and quote"]
    direction TB
    A["<b>Request a swap</b><br/><small>Use the Swap screen or ask Mittens in chat</small>"]:::user
    B["<b>Compare quotes</b><br/><small>Check 5 DEXs, balance, and allowance in one Multicall3 over Tor</small>"]:::node
    C["<b>Prepare and simulate</b><br/><small>Apply limits, get a fresh quote, and dry-run the transaction</small>"]:::node
    A --> B --> C
  end

  subgraph NORMAL["Path A: Normal account (two transactions for ERC-20)"]
    direction TB
    N1["<b>Step 1: Approve the exact amount</b><br/><small>Review and enter PIN &rarr; Rust signs &rarr; broadcast and wait for confirmation</small>"]:::rust
    N2["<b>Check the swap again</b><br/><small>Re-simulate after approval and show the swap card again</small>"]:::node
    N3["<b>Step 2: Swap</b><br/><small>Review and enter PIN &rarr; Rust signs &rarr; verify and broadcast once</small>"]:::rust
    N1 --> N2 --> N3
  end

  subgraph ATOMIC["Path B: Atomic swap account (one transaction)"]
    direction TB
    AT1["<b>Review the bundled transaction</b><br/><small>Enter PIN &rarr; Rust checks the route and cap, then signs<br/>(Approve + Swap + clear allowance in one transaction)</small>"]:::rust
    AT2["<b>Verify and broadcast once</b><br/><small>Check every field, save the pending hash, and send once</small>"]:::node
    AT1 --> AT2
  end

  C -->|"Normal EOA, ERC-20 input<br/>2 PINs, 2 gas fees"| N1
  C -->|"Normal EOA, ETH input<br/>No approval needed"| N3
  C -->|"Atomic-enabled account, ERC-20 input<br/>1 PIN, 1 gas fee"| AT1

  classDef user fill:#F1EFE8,stroke:#5F5E5A,color:#2C2C2A
  classDef node fill:#EEEDFE,stroke:#534AB7,color:#26215C
  classDef rust fill:#E1F5EE,stroke:#0F6E56,color:#04342C
```

*(Gray = Frontend UI, Purple = Node sidecar, Teal = Rust wallet core)*

Requests originate from the Swap screen or Mittens chat, where the app resolves symbolic token and amount references into addresses and decimals. `swap.quote` queries **Uniswap V3**, **Uniswap V2**, **SushiSwap V2**, **Community V2 Fork**, and **PancakeSwap V3** (direct pairs, 1-hop via WETH, and 1:1 `ETH ↔ WETH` via `WETH9`) along with balance and allowance in a single `Multicall3` `eth_call` over Tor, ranking by highest output and lowest gas. `swap.prepare` then enforces the verified token list, `<= 1%` slippage, `<= $10,000` trade cap, and allowlisted routers. It fetches a fresh quote against the latest verified block (within 24 seconds), sets `minAmountOut` and a 20-minute deadline, and dry-runs the transaction on-chain.

On the confirmation card, PIN entry authorizes Rust to sign only the exact bytes bound to the review digest, within a 2-minute signing window once nonce and gas are filled.

| Dimension | Path A: Normal EOA | Path B: Atomic Swap Account |
| --- | --- | --- |
| **ERC-20 transactions** | 2 (approve, then swap) | 1 (approve + swap + clear allowance) |
| **PIN prompts / Gas fees** | 2 (1 if allowance already covers) | 1 |
| **Post-swap allowance** | Exact input spent (`0` left) | Explicitly cleared to `0` |
| **Supported DEXs** | All 5 quoted DEXs | Uniswap V3, Uniswap V2, SushiSwap V2 (`<= 2` hops) |

In **Path A**, ERC-20 trades require an exact-amount approval first (native ETH skips this); after confirmation, Node re-simulates the swap before a second PIN signs the swap itself. In **Path B** , Rust independently validates the listed ERC-20 pair, amounts, `$10,000` cap, `atomicPins.json` ceilings, and 2-hop venue rules before signing the single bundle. Before any broadcast, Node verifies every signed field against the prepared transaction, recovers the sender address, and saves the hash locally as `pending` so ambiguous RPC responses poll that hash rather than sending duplicates.

## Performance, Privacy, and Limitations

Latency over Tor is reduced through `Multicall3` batching (with single-call fallback), block-indexed caching for watched pairs, and a startup `ETH → USDC` (`0.001 ETH`) warmup followed by 12-second `keepWarm` head/quote refreshes. RPC traffic is isolated per account circuit so providers cannot correlate swaps across accounts. Current limitations are a 2-hop maximum without multi-DEX splitting, standard public-RPC broadcasting without MEV/private-mempool protection.
