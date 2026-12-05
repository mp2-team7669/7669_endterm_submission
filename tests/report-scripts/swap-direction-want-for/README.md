# "i want usdc for 0.001 eth" swaps the wrong way (USDC → ETH)

**Finding (D10).** The user types `i want usdc for 0.001 eth`. They mean "pay 0.001 ETH, get USDC", so the swap must
be `from_token=ETH`, `to_token=USDC`. PAWS reads it the other way round, `from_token=USDC`, `to_token=ETH`.

- **`0f0de0c` (v1 intent layer).** `slots/fill.ts` `swap()` reads the word before a token: `to / into / for` means
  "receive", unless the sentence has a buy-type verb (`buy`, `get`, …), in which case `for` means "pay". `want` and
  `need` are not in that list. So `for 0.001 eth` makes ETH the token received, and USDC, with no marker, becomes the
  token paid. It also sets `exact_output`: the request becomes "get exactly 0.001 ETH, pay in USDC".
- **`main` (v2, what the app runs).** The chat runs TaggerV2 only (`agent.worker.ts`, `taggerOnly: true`). The slots
  then come from `IntentClassifierV2.extractSlots(raw, "swap_tokens", tagger)` (`intentV2.ts:684-716`). The tagger
  labels both tokens `tok_src` and neither `tok_dst`, and the "X for Y" pair regex needs letters on both sides of
  `for`, so it misses `usdc for 0.001`. The code then falls back to the order the tokens were typed in
  (`rawTokens[0]` → `from_token`), which gives the same reversed swap.

**Impact.** Low, a correctness bug. The swap goes the wrong way, which the review card does show, and it still needs
the PIN. No attacker involved.

**Status: OPEN on `main` (`23852de7`).** The v1 rule is gone and the v2 code has the same fault. v2 is also worse on
`get usdc for 0.001 eth`, which v1 read correctly because of its buy/get rule.

## What `tests/report-scripts/swap-direction-want-for/repro.mts` does

It runs offline, with no network and no LLM, using the checkout's own intent code and model files
(`backend/assets`). It checks which intent layer the checkout has:

- **v2** (`pipeline/harness/intentV2.ts` + `taggerV2.ts`, on `main`). This is the app's path: `tagText()`, then
  `extractSlots(text, "swap_tokens", tagger)`. In the app the intent comes from the NEAR planner. The script passes
  `swap_tokens` itself, as `turnV2.ts` does when it re-extracts the slots for a swap. For the record it also prints
  the full v2 `classify()` result (encoder + heads).
- **v1** (`pipeline/slots/fill.ts`, at `0f0de0c`). `classifyIntent()` (the harness's `classify`), and `fillSlots("swap_tokens", …)`
  on the whole message, as `pending.ts` does once the intent is known.

It runs six inputs and prints the tagger labels (v2), `from_token`, `to_token`, `amount`, and whether the direction
is right (ETH → USDC) or **REVERSED**:

1. `i want usdc for 0.001 eth` (the finding)
2. the same in capitals
3. `i need usdc for 0.001 eth`
4. `get usdc for 0.001 eth` (v1 has a rule for `get`)
5. control: `swap 0.001 eth for usdc`
6. control: `swap 0.001 eth to usdc`

Exit codes: **1 = VULNERABLE** (the finding gives USDC → ETH), **0 = not reproduced**, **2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/` and the LFS models pulled (`source/backend/assets/models`). The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-19)
npx tsx tests/run.mts RPT-19 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/swap-direction-want-for/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/swap-direction-want-for/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

It takes about 10 s.

## Results (2026-12-04)

| Commit | Path | `i want usdc for 0.001 eth` | `get usdc for 0.001 eth` | Controls (`swap … for/to …`) | Exit |
|---|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | v1 `classifyIntent` / `fillSlots` | USDC → ETH, `exact_output` (**reversed**) | ETH → USDC | ok | 1 |
| `23852de7` (main, 2026-12-04) | v2 TaggerV2 + `extractSlots` | USDC → ETH (**reversed**); tagger: `usdc:tok_src eth:tok_src`, no `tok_dst` | USDC → ETH (**reversed**, regression from v1) | ok | 1 |

No fix commit: the bug is **open on `main`**. Full output: `run-0f0de0c.log`, `run-23852de7.log`.

On `main` the full v2 `classify()` gives `swap_tokens` with status `clarify` for the three "want/need/get" inputs, and
`ok` for the controls. That is the intent classifier being unsure. In the app (`taggerOnly`) the intent comes from
the planner instead, and nothing there asks about the direction.

**Suggested fix.** A fixed rule: in "<token> for <amount> <token>", the token after `for` is the one paid. Add `want`,
`need` and `get` phrasings to the tagger's test set.
