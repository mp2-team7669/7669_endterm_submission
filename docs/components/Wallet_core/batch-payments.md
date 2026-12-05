# Batch Payments

PAWS pays several people in one transaction that either pays everyone or no one, after one review and one PIN. Recipients are resolved by Rust from the user's saved contacts, so the model can only choose among saved contacts, never add an address, and Rust works out every amount again before signing. Batches are paid from the [Agent Account](agent-account.md). They are made in chat ("pay Kabir and Maya 0.005 ETH each", "send 0.002 ETH to all my contacts") or on the Send screen; chat also offers to pay them one by one from the main account instead.

**Live on Sepolia:** batches from the Agent Account, with fixed and percentage amounts. **Anvil:** a batch with one failing payment pays nobody.

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| Two people paid 0.01 ETH each in one transaction from the Agent Account | [`0xa77c2f67…`](https://sepolia.etherscan.io/tx/0xa77c2f67a595b7d41354742b624f5a68c3fa81c0cfb763b92ca2ae56594b46d8) | Live |
| A fixed amount and a percentage of what's left are paid exactly as reviewed, to the wei | [`0x210724c1…`](https://sepolia.etherscan.io/tx/0x210724c1209cff912e90b7f1120ff1814ab17bc2fafeb8ccac0aa32d61d3b6ce); its exact bytes are the test `decodes_the_agents_plain_batch_mined_on_sepolia` | Live |
| A batch pays everyone or no one | `anvil_runs_the_first_batch_with_the_upgrade_then_a_plain_batch_an_atomic_failure_and_the_undo`: one rejecting recipient reverts the batch | Anvil |
| An address the model wrote is refused unless it is a saved contact | `an_address_the_model_wrote_is_refused_unless_it_is_a_saved_contact`, `the_app_pays_saved_contacts_only_resolved_here` | Local |
| Any change to a payment after approval breaks the signature check | `any_change_after_approval_breaks_the_digest`; 1 wei off, reordered, added or swapped recipients are refused | Local |
| Only the Agent Account can batch; main and other accounts never do | `only_the_agent_account_batches_main_and_metamask_accounts_never_do` | Local |
| Chat prepares exactly the planned payments, or offers one by one | `blocks a batch that differs from the planned payments`, `a failed batch offers one by one instead of ending the turn` | Local (`batchChoice.test.ts`) |

## Flow

```mermaid
flowchart TD
    ASK(["<b>User</b><br/>chat or Send screen"])
    R["<b>Rust</b><br/>names → saved contacts<br/>amounts → exact rules"]
    N["<b>Node</b><br/>one balance snapshot<br/>build and simulate"]
    REV["<b>Review</b><br/>every payee and amount"]
    AG["<b>Agent Account</b><br/>one transaction"]
    PAY(["<b>Payees</b>"])
    ASK -->|"1 · who and how much"| R
    R -->|"2 · resolved payments"| N
    N -->|"3 · unsigned bytes"| REV
    REV -->|"4 · one PIN"| AG
    AG -->|"5 · all or nothing"| PAY
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef secret fill:#fdecec,stroke:#c0392b,color:#4a0f0a
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class ASK,AG you
    class R,REV secret
    class N,PAY ext
```

1. The user names the payees and amounts: the same amount each, a fixed amount, or a share of what's left.
2. Rust looks each name up in the saved contacts and turns each amount into an exact rule. An unknown or ambiguous name, or an address that isn't a saved contact, is refused, naming the payment.
3. Node builds and simulates the transaction from one balance snapshot.
4. Rust decodes the bytes, works every amount out again from the same snapshot, checks the total against the spending limit and shows every payee and amount. One PIN signs it.
5. The Agent Account pays everyone in one transaction; if any payment fails, none is made.

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Recipients (`commands/batch.rs`) | Resolved by Rust from saved contacts by name; a typed or model-written address must already be a saved contact. | Saved contacts only. |
| Amounts (`signing/batch_amounts.rs`) | Fixed amounts and percentages of what's left, in the user's order, from one snapshot, in whole units rounded down. Rust and Node must agree to the wei; a payment that would send nothing or more than is left stops the batch. | |
| Spending limit (`signing/policy_check.rs`) | The batch total counts against the per-transaction limit as one transaction. | |
| Signer (`signing/mod.rs`, `batch_decode.rs`) | Signs only for the Agent Account, only when every decoded payment is the one Rust resolved, then re-parses the signed bytes and recovers the sender. | 1 to 50 payments; ETH and listed tokens. |
| Choice in chat (`pipeline/harness`) | A request to pay several people is prepared as one batch matched to the plan, or one by one if the user asks; if the batch can't be paid, chat offers one by one. | |
| Stealth option | With Stealth payments on, each payee gets a fresh one-time address ([Stealth Addresses](stealth-addresses.md)). | ETH only. |

## Limitations

- **L1. Funded separately.** Batches are paid from the Agent Account, which the user tops up from a main account; the Send screen offers the top-up when it's short.
- **L2. Scope.** Sepolia only; saved contacts only.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/unit/batch.test.ts tests/unit/batchAmounts.test.ts tests/pipeline/batchChoice.test.ts)
(cd frontend/src-tauri && cargo test --locked --lib -- signing::batch commands::batch)
(cd frontend/src-tauri && cargo test --locked --lib anvil_runs_the_first_batch -- --ignored)   # needs anvil and cast
```

**Credits:** EIP-7702, MetaMask's EIP-7702 delegator (v1.3.0), ERC-7579 execution modes, Foundry Anvil.
