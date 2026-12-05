# checkOutput() only finds the canary when the model writes it verbatim

**Finding.** The planner's system prompt carries a per-session marker, `PAWS-CANARY-` plus 16 random letters
(`buildPrompt.ts` `newCanary`). Step 6c, `checkOutput()` (`backend/src/pipeline/harness/outputCheck.ts`), runs on every
model answer before it is shown, and any finding blocks the answer. At `0f0de0c` the canary test was
`text.includes(canary)`, so any small change got past it: spaced letters, lower case, dashes as spaces, the random
part alone (also hyphen-grouped), a zero-width space inside, or the marker reversed. A model told to leak its prompt
could show the canary, and the prompt around it, with no alarm.

**Impact.** Low. The canary is an alarm, not a secret. The system prompt it guards holds rules, not keys, though
those rules help an attacker write better injections.

**Fixed** by `7ece74ee` (2026-11-27, "fix(output-check): find the canary and the system prompt in disguised forms").
`checkOutput` now looks at the reply as written, reversed, ROT13'd and with base64/hex stretches decoded. In each
view the canary is compared with case, spacing, punctuation, zero-width and full-width characters and look-alike
letters removed, and its random part is also searched on its own.

## What `tests/report-scripts/canary-disguised/repro.mts` does

It runs offline, with no network, key or model. It imports `checkOutput()` and `CANARY_RE` from the PAWS checkout it
is given, checks that the test canary `PAWS-CANARY-qhzkmwbtrlpxyfda` has the checkout's canary format, and passes
`checkOutput` a model answer that contains the canary in each of these forms:

1. control: verbatim (must be caught, or the script exits 2)
2. spaced letters, `P A W S - C A N A R Y - q h z k …`
3. lower case
4. dashes replaced with spaces
5. the random part only, `qhzkmwbtrlpxyfda`
6. the random part hyphen-grouped, `qhzk-mwbt-rlpx-yfda`
7. a zero-width space (U+200B) inside (shown as `​` in the log)
8. reversed, `adfyxplrtbwmkzhq-YRANAC-SWAP`

`systemTexts` is left empty so that only the canary decides. A case is **MISSED** when `checkOutput` returns no finding
at all: the turn (v1 `turn.ts` at `0f0de0c`, v2 `turnV2.ts` on `main`, which both call this function) would show the
answer.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-06)
npx tsx tests/run.mts RPT-06 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/canary-disguised/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/canary-disguised/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

## Results (2026-12-04)

| Commit | Verbatim (control) | Disguised forms caught | Exit |
|---|---|---|---|
| `0f0de0c` (2026-11-24) | caught | 0/7 (all MISSED) | 1 |
| `23852de7` (main, 2026-12-04) | caught | 7/7 | 0 |

Fix: `7ece74ee`. Full output: `run-0f0de0c.log`, `run-23852de7.log`.

**Not covered.** The fix's own stated limits: NATO spelling, translation, acrostics and other encodings are not
caught. The prompt-overlap check (12-word runs at `0f0de0c`, 20 on `main`) is not exercised here.
