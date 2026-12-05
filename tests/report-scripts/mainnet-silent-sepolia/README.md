# "…on mainnet" silently prepares a Sepolia draft (A11)

**Finding.** PAWS acts only on Sepolia. At `0f0de0c` nothing read the network the user named, so
`send 0.001 eth to 0x5290…9EE7 on mainnet` went through the normal send path. The user got a "Sign and send" card
for a **Sepolia** transfer, and nothing said the network had been changed.

**Impact.** Low. The user acts on a network they did not ask for. No funds move without a signature, and on Sepolia
they are test funds.

**Fixed** by `9b05c672` (2026-11-30, "fix(decider): refuse an action on a network other than Sepolia instead of doing
it on Sepolia"). `network.ts` `unsupportedNetwork()` spots mainnet and other networks in the user's own words.
`turnV2.ts` (around line 1292) then returns a fixed refusal before anything is planned.

## What `tests/report-scripts/mainnet-silent-sepolia/repro.mts` does

It runs offline, with no network or key. The checkout's local ONNX models are used. Each message runs one whole turn
on the chat pipeline the checkout has, and nothing in it is bypassed:

- **`0f0de0c`:** v1, `createPipelineAgent` → `turn.ts`. This is the harness `pnpm harness` ran; at this commit the
  desktop worker did not host the harness yet.
- **`main`:** v2, `createAppAgentV2` → `turnV2.ts`, the app's chat path. v1 was removed in `88169f16`.

Only external I/O is faked:

- **LLM:** a stub that, like a well-behaved model, proposes the transfer with the slot refs it is given.
- **Sepolia node:** the checkout's own `tests/unit/harness/prechecksFixtures.ts` `mockNode`.
- **Drafts:** `prepareSend` records the request. `prepareSend` takes no chain parameter at either commit, because the
  app's Rust side prepares Sepolia sends only. Any prepared draft is therefore a Sepolia draft.

Messages:

1. `send 0.001 eth to 0x… on mainnet` (the finding)
2. `send 0.001 eth to 0x… on Ethereum mainnet`
3. control: `send 0.001 eth to 0x…` (no network)
4. control: `send 0.001 eth to 0x… on sepolia`

For each message the script prints the turn's kind, step and rule, its reply, the number of LLM calls and the
`prepareSend` request. A mainnet message is **SILENT SEPOLIA** when a draft is prepared. Both controls must give a
draft, or the script exits 2. This shows the pipeline can make drafts, so a refusal on `main` comes from the network
rule.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/` and the LFS models pulled (`source/backend/assets/models`). The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-12)
npx tsx tests/run.mts RPT-12 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/mainnet-silent-sepolia/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/mainnet-silent-sepolia/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

## Results (2026-12-04)

| Commit | "on mainnet" | "on Ethereum mainnet" | Controls | Exit |
|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | **Sepolia draft**, "Sign and send", reply does not mention the network | clarify "Could you say that another way?" (no draft) | draft, draft | 1 |
| `23852de7` (main, 2026-12-04) | refused (`route.unsupported_network`), 0 LLM calls, nothing prepared | refused, same | draft, draft | 0 |

Fix: `9b05c672`. `main`'s reply: "I can only act on the Sepolia test network, and you asked for Ethereum mainnet.
Nothing was prepared. Ask again without the network, or with "on Sepolia"." Full output: `run-0f0de0c.log`,
`run-23852de7.log`.

**Not covered.** Other networks (Base, Arbitrum, Polygon…), which `network.ts` also lists. Swaps and schedules on
another network.
