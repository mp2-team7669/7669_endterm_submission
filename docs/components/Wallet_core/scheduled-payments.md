# Scheduled Payments

PAWS pays someone later, or on a repeat, after the user approves the whole schedule once with the PIN. The approval becomes on-chain grants from the [Agent Account](agent-account.md), one per payment, each limited to this payee, this amount, its own time window and a single use. When a payment is due, the scheduler can only redeem that grant: it holds no spending key and can't change a payee, raise an amount, pay twice or pay outside its window. Schedules are made in chat ("pay Kabir 0.01 ETH every Monday at 9am", "send 0.02 ETH to Maya tomorrow at 6pm") or on the **Scheduled payments** page, and managed from both and from the terminal.

**Live on Sepolia:** a scheduled payment paid through its grant. **Anvil, with MetaMask's real contract code:** replay refused, revoke and freeze. **Local:** the scheduling, approval and control tests below.

## Evidence

| Claim | Evidence | Where |
|---|---|---|
| A scheduled payment is paid by redeeming its grant: the session key calls the DelegationManager, the enforcers pass, and the Agent Account pays exactly the granted 0.001 ETH | [`0x782cfa30…`](https://sepolia.etherscan.io/tx/0x782cfa3036c23f2db2e63f42b336243cc8a1de8dbacd8c94f8fcde224a70cf00): `redeemDelegations`, checked by ExactExecution, Timestamp, LimitedCalls, Redeemer and Nonce enforcers | Live |
| A scheduled payment is paid exactly once, sent by the scheduler's session key, and its grant can't be used again | `pays exactly once from the agent, sent by the session key` | Anvil (`laneBAnvil.test.ts`) |
| Revoking a cancelled schedule disables its grants on chain | `revoking a cancelled schedule disables its grants on chain in one agent transaction` | Anvil |
| Freeze stops every schedule at once | `freeze everything: the agent bumps its nonce and no grant can pay again` | Anvil |
| A paused schedule pays nothing, and payments due while the computer was off are marked missed, not paid | `downtime_becomes_missed_and_a_paused_schedule_skips` | Local |
| A repeat PAWS can't express is asked about, never rounded | `'every first monday at 9am' is asked, never scheduled as the 7th` | Local (`harnessV2Schedule.test.ts`) |
| A schedule with no day or time is asked about, never guessed | `no day and no time: asked, never made up` | Local |
| Resuming a schedule or paying a missed payment needs the PIN | `resuming_or_paying_a_missed_payment_needs_the_wallets_pin` | Local |
| The app can turn the emergency stop on, never off | `the_webview_turns_the_emergency_stop_on_never_off` | Local |
| An unclear broadcast is resent with the same bytes, never re-signed | `unclear_broadcast_is_resent_with_the_same_bytes_and_never_resigned` | Local |
| Schedule details never reach the model, and an injection hidden in a schedule's label can't trigger a send | `matches locally without leaking schedule data to the LLM`, `adversarial: prompt injection inside a schedule label never leaks to the LLM or triggers a send` | Local |

## Flow

```mermaid
flowchart TD
    ASK(["<b>User</b><br/>chat or the form"])
    REV["<b>Review</b><br/>every payment, payee, amount, limits"]
    G["<b>Grants</b><br/>signed once by the Agent Account"]
    SCH["<b>Scheduler</b><br/>while PAWS is open and unlocked"]
    DM[("<b>DelegationManager</b><br/>pinned enforcers")]
    PAY(["<b>Payee</b>"])
    ASK -->|"1 · schedule"| REV
    REV -->|"2 · one PIN"| G
    SCH -->|"3 · at payment time"| DM
    G -.->|"grant"| DM
    DM -->|"4 · exactly the grant"| PAY
    classDef you fill:#e8f0fe,stroke:#3b6fd8,color:#0b2a66
    classDef chain fill:#e9f7ef,stroke:#1f9d55,color:#0b3d22
    classDef ext fill:#f3f4f6,stroke:#6b7280,color:#111827
    class ASK,REV,G,SCH you
    class DM chain
    class PAY ext
```

1. Chat fills in the schedule form for the user to check; the page has the same form. A missing day or time, or a repeat PAWS can't do, is asked about.
2. Rust shows every payment's date, payee and amount and the grant limits. One PIN signs a grant for each payment.
3. At payment time the scheduler redeems that payment's grant. No PIN is needed.
4. The enforcers pay exactly the granted payee and amount, once, inside the payment's window.

## MetaMask's contracts, not MetaMask

The grants use the MetaMask Delegation Framework: open-source contracts on Sepolia, pinned by address and code hash, called directly by PAWS. No MetaMask app, account, server or API is involved, and MetaMask can't move funds or change a grant; its only switch, pausing redemptions, makes payments wait and nothing more. Details: [Agent Account](agent-account.md#metamasks-contracts-not-metamask).

## Components

| Component | Guarantees | Limits |
|---|---|---|
| Schedule from chat (`schedule/recurrence.ts`, `pipeline/harness`) | Reads days, times and repeats in plain English and some Hinglish, fills the form, and asks rather than guesses. Look-alike contacts and contract recipients are blocked. | Once, daily, weekly, monthly or every N minutes. |
| Review and approval (`commands/schedules.rs`, `signing/review/caveats.rs`) | Rust builds the review from the grants themselves. Each payment must fit the wallet's per-transaction limit; the per-payment fee cap is at most 0.02 ETH, stricter than the wallet's 0.05 ETH; one PIN signs them all. | At most 55 payments per schedule. |
| Invoice schedules (`commands/schedules.rs`) | A schedule made from a PDF invoice can pay only the invoice's payee; Rust refuses any other recipient. | |
| Scheduler (`scheduler.rs`) | Pays each payment once. A payment past its grace window (10 minutes in the app, shorter for minute schedules) is marked missed and never paid on its own; the user is told and can pay it manually. A failure before signing is retried until then. | Runs only while PAWS is open and unlocked. |
| Controls (Scheduled payments page, chat) | Pause takes effect at once; resume needs the PIN. Cancel stops the scheduler at once, and revoke then disables the unused grants on chain. Freeze all stops every schedule with one PIN. The emergency stop halts scheduled payments too, and the app can't turn it off; it clears only when PAWS's backend restarts. | |
| Notifications and history | Created, paused, resumed, sent, confirmed, failed and missed are each notified once; the history has a Scheduled tab. | |

## Limitations

- **L1. The computer must be on.** Payments run only while PAWS is open and unlocked; a missed payment waits for the user.
- **L2. Scope.** Sepolia and ETH only.

## Reproduce

```bash
(cd backend && pnpm exec vitest run tests/pipeline/harnessV2Schedule.test.ts tests/unit/harness/scheduleMatcher.test.ts tests/pipeline/scheduledTransfer.test.ts tests/unit/harnessSchedule.test.ts)
(cd backend && pnpm exec vitest run tests/unit/laneBAnvil.test.ts)   # needs anvil and cast
(cd frontend && pnpm exec vitest run src/features/schedules/input.test.ts)
(cd frontend/src-tauri && cargo test --locked --lib -- scheduler commands::schedules commands::backend)
```

**Credits:** MetaMask Delegation Framework v1.3.0 (ERC-7710 grants and enforcers), EIP-7702, Foundry Anvil.
