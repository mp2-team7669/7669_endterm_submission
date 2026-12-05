# toLlm() leaks a full address when an amount is typed right before it

**Finding.** A user types "send 0.05" and pastes an address with no space between them:
`send 0.050x52908400098527886E0F7030069857D2E4169EE7`. `toLlm()` (`backend/src/pipeline/harness/mask.ts`) is supposed
to replace every address before text goes to NEAR AI, but it produces `send <AMT_1>x52908400098527886E0F7030069857D2E4169EE7`.
The amount masking takes the `0` of `0x`. What is left starts with `x`, so neither the later masking passes nor the
last scan (`scanLeftovers`, which `NearClient` runs again before sending) sees an address, and all 40 hex characters
reach the model.

**Impact.** Confidentiality only. Whoever reads prompts on NEAR's side gets the real recipient address, which links to
its on-chain history and, through timing, to the sender. The model can't redirect funds with it: proposals must point
at the request's own slots.

**Fixed** by the one-pass masking rewrite (`a27454c` / `8e3e8fc`, 2026-11-26). The glued case now gives
`ADDR_xxxx` and a question about the glued amount.

## What `tests/report-scripts/mask-glued-address/repro.mts` does

It runs offline, with no network, key or model. It imports `toLlm()` and `scanLeftovers()` from the PAWS checkout it is
given and runs three inputs through them:

1. `send 0.05` + address, glued (the finding)
2. the same with `eth please` after it
3. control: amount and address with a space between them, which must be masked

For each input it prints the text the model would get, how many address characters survived (longest run of the
40-hex body), and whether the last scan would refuse to send it. A case is a **LEAK** when 8 or more characters of
the address survive and the last scan lets the text through.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-03)
npx tsx tests/run.mts RPT-03 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/mask-glued-address/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/mask-glued-address/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

To get a checkout of an old commit, from a full PAWS clone:

```bash
git -C /path/to/PAWS worktree add /path/to/PAWS-<commit> <commit>
(cd /path/to/PAWS-<commit> && git lfs pull && pnpm install)
```

## Results (2026-12-04)

| Commit | Glued case sent to the model | Address chars | Last scan | Exit |
|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | `send <AMT_1>x52908400098527886E0F7030069857D2E4169EE7` | 40/40 | clean, sent | 1 |
| `bf674be5` (main) | `send 0.05ADDR_e64e` | 0/40 | clean | 0 |

Full output: `run-0f0de0c.log`, `run-bf674be5.log`.

**Note on `main`'s output.** `0.05` stays visible because the script calls `toLlm()` without the request's slots, so
a number glued to letters is not read as an amount. In the app the amount comes in as a slot and becomes
`{{slot.amount}}`.

**Known residual (not covered here).** An address typed with spaces in it (`0x5290 8400 0985 …`) still leaked 16 of
its 40 characters at `56a3aec`. It has not been rechecked on `main` (`joinedHex.ts` may cover it now) and needs its
own script.
