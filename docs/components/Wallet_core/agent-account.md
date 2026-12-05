# Agent Account

PAWS gives every wallet a second account, the **Agent Account**, that can do what a plain account can't: pay many people in one all-or-nothing transaction, swap in one step, and run scheduled payments through **delegated grants** without leaving a spending key on the computer. Its key comes from the same recovery phrase and stays in the Rust wallet core; every transaction it signs needs the PIN after a decoded review. The user's main account never delegates. It is in **Accounts**, on the **Scheduled payments** page (top up, revoke, freeze), in chat ("top up my agent account with 0.01 ETH", "pay Kabir and Maya 0.005 ETH each") and in the terminal.

**Live on Sepolia:** batch payments from the EIP-7702 Agent Account, and a scheduled payment through its grant. **Anvil, with MetaMask's real contract code:** replay refused, revoke, freeze, one-step swaps.

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| The Agent Account, delegated to MetaMask's EIP-7702 delegator, pays several recipients in one transaction, exactly as reviewed | [`0x210724c1…`](https://sepolia.etherscan.io/tx/0x210724c1209cff912e90b7f1120ff1814ab17bc2fafeb8ccac0aa32d61d3b6ce) | Live |
| A scheduled payment is paid by redeeming its grant: the session key calls the DelegationManager, the enforcers pass, and the Agent Account pays exactly the granted 0.001 ETH | [`0x782cfa30…`](https://sepolia.etherscan.io/tx/0x782cfa3036c23f2db2e63f42b336243cc8a1de8dbacd8c94f8fcde224a70cf00): `redeemDelegations`, checked by ExactExecution, Timestamp, LimitedCalls, Redeemer and Nonce enforcers | Live |
| A batch is all-or-nothing | `anvil_runs_the_first_batch_with_the_upgrade_then_a_plain_batch_an_atomic_failure_and_the_undo`: one rejecting recipient reverts the batch | Anvil |
| A grant pays once, sent by the session key | `pays exactly once from the agent, sent by the session key`; a second redemption fails with `LimitedCallsEnforcer:limit-exceeded` | Anvil (`laneBAnvil.test.ts`) |
| Revoke stops unused grants on chain in one transaction | `revoking a cancelled schedule disables its grants on chain in one agent transaction`: redemption after it fails with `CannotUseADisabledDelegation` | Anvil |
| Freeze stops every grant of the wallet at once | `freeze everything: the agent bumps its nonce and no grant can pay again`: redemption fails with `NonceEnforcer:invalid-nonce` | Anvil |
| Main and other accounts can never batch or delegate | `sign_batch` refuses any key but the agent's (`batch_tests`) | Local |

## Flow

```mermaid
flowchart TD
    MAIN["<b>Main account</b>"]
    AG["<b>Agent Account</b><br/>EIP-7702 · MetaMask delegator"]
    SK["<b>Session key</b><br/>random, can only redeem"]
    DM[("<b>DelegationManager</b><br/>pinned enforcers")]
    PAY(["<b>Payees</b>"])
    MAIN -->|"1 · top up"| AG
    AG -->|"2 · batch or one-step swap"| PAY
    AG -.->|"3 · signs grants once, with the PIN"| DM
    AG -->|"4 · gas for the session key"| SK
    SK -->|"5 · redeems one grant per payment"| DM
    DM -->|"6 · pays exactly the grant"| PAY
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef chain fill:#e9f7ef,stroke:#1f9d55,color:#0b3d22
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class MAIN,AG,SK you
    class DM chain
    class PAY ext
```

1. The user tops up the Agent Account from a main account, in chat or on the Scheduled payments page. Main keeps the rest and never delegates.
2. A batch pays up to 50 recipients in one transaction, all or none; a one-step swap approves, swaps and resets the approval in one transaction. The first one also upgrades the account.
3. Creating a schedule signs one grant per payment (at most 55) with the agent key, once, after a review of every grant's limits.
4. One batch gives the session key gas for the next three payments of every active schedule.
5. At payment time the scheduler redeems that payment's grant with the session key. No PIN is needed, and no spending key is on hand.
6. The DelegationManager's enforcers pay exactly the granted payee and amount, inside the payment's window, once.

## How delegation keeps the user in control

Each grant is an ERC-7710 delegation from the Agent Account, built in Rust from MetaMask's pinned enforcers:

| Caveat | What it enforces on chain |
|---|---|
| ExactExecution | This payee, this amount, nothing else |
| Timestamp | Usable only from 2 minutes before the payment until its grace period ends |
| LimitedCalls = 1 | Usable once |
| Redeemer | Only the session key can redeem it |
| Nonce | Valid only while the agent's nonce is unchanged, so one freeze ends every grant |

So the session key can only carry out what the user already approved: it cannot change a payee, raise an amount, pay twice or pay outside its window. Revoke and freeze each take one PIN.

## MetaMask's contracts, not MetaMask

"MetaMask" here means the **MetaMask Delegation Framework v1.3.0**: open-source smart contracts already deployed on Sepolia (a DelegationManager, an EIP-7702 account contract and the caveat enforcers). PAWS uses them the way it uses any contract on chain:

- **No MetaMask app, extension, account, server or API.** PAWS builds and signs grants in Rust and calls the contracts over its own Tor connection. MetaMask is never contacted, and nothing about the user goes to it.
- **Pinned, not trusted.** Each contract is pinned by address and code hash. Before signing a grant, PAWS reads the deployed code on verified state; if any contract runs different code, it signs nothing.
- **No power over the money.** The contracts only enforce what the user's own grants say. Nobody else, MetaMask included, can move funds, change a grant or sign for the Agent Account.
- **Freeze needs no one.** Freeze is the Agent Account itself moving its nonce at the Nonce enforcer, which ends every grant at once. No permission from MetaMask or anyone else is involved.
- **The one switch MetaMask holds is a pause, and it fails safe.** The DelegationManager's owner can pause redemptions. Then scheduled payments wait and PAWS says why ("paused by the delegation framework… Nothing was sent"); funds stay in the Agent Account, and batches, swaps and manual payments go on as usual, since they don't go through the DelegationManager.

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Agent key (`signing/sign.rs`) | Derived in Rust from the wallet's seed at `m/44'/60'/20567'/0'/0'`, never a MetaMask index, so there is nothing new to back up. Node sees only the address. | |
| Batch signer (`signing/mod.rs`, `batch_decode.rs`) | Signs only for the agent key. Decodes the exact transaction, matches every payment to the reviewed recipient and amount, checks the policy, then re-parses the signed bytes and recovers the sender. Upgrades only to MetaMask's EIP-7702 stateless delegator at its pinned address. | 1 to 50 payments, ETH and listed tokens. |
| One-step swap (`signing/atomic_swap.rs`) | Exactly approve, swap, reset to 0, on a listed Uniswap or Sushiswap router, with the reviewed amount, minimum out and deadline. | USDC to ETH from the Agent Account. |
| Grants (`signing/grant.rs`, `commands/schedules.rs`) | Built and signed in Rust. The DelegationManager and every enforcer are checked against pinned code hashes on verified state before signing. The review shows each grant's limits decoded from its caveats. | At most 55 grants per schedule. |
| Session key (`secrets/session_key.rs`) | Random, sealed in the encrypted profile. Rust signs only that grant's redemption to the pinned DelegationManager, with no ETH, within a per-payment fee cap of at most 0.02 ETH (stricter than the wallet's 0.05 ETH) and the spending policy. | |
| Scheduler (`scheduler.rs`) | Pays once per payment; a payment missed while PAWS was closed is never paid late, the user is told. | Runs only while PAWS is open and unlocked. |
| Revoke and freeze (`commands/batch.rs`) | Revoke disables a cancelled schedule's unused grants in one transaction; freeze bumps the agent's nonce. Both are followed by hash until final, never re-signed. | |

## Limitations

- **L1. The computer must be on.** Scheduled payments run only while PAWS is open and unlocked; a missed payment waits for the user.
- **L2. Scope.**
  - Sepolia only. Scheduled payments are ETH only.
  - The Agent Account pays batches (private payments included), scheduled payments and their gas, revoke and freeze, and USDC to ETH swaps; single sends come from a main account.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/unit/batch.test.ts tests/unit/batchAmounts.test.ts tests/unit/accountDerivation.test.ts tests/unit/atomicPins.test.ts tests/pipeline/harnessV2TopUp.test.ts)
(cd backend && pnpm exec vitest run tests/unit/laneBAnvil.test.ts)   # needs anvil and cast
(cd frontend/src-tauri && cargo test --locked --lib -- signing::batch signing::grant signing::sign signing::tests::schedules commands::batch scheduler)
```

**Credits:** MetaMask Delegation Framework v1.3.0 (DelegationManager, EIP-7702 stateless delegator, enforcers), EIP-7702, ERC-7710, ERC-7579 execution modes, Uniswap and Sushiswap routers, Foundry Anvil.
