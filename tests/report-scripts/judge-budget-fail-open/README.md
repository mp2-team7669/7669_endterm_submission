# A judge that gives no verdict lets the answer through (PAWS-0147)

**Finding.** At `0f0de0c` the local alignment judge (`LlamaJudge`, `backend/src/security/alignmentCheck.ts`) writes its
reasoning before its verdict. When it writes more than `maxReasonTokens` (400), it throws
`judge did not finish its answer within maxReasonTokens`. `runAlignmentCheck()` treats this throw like any other judge
error and returns `{ failedOpen: true, blocked: false }` (`alignmentCheck.ts:119`). Step 7 in `turn.ts` sets
`alignmentBlocked = r.blocked`, which is `false`, so the decider shows the answer as if the judge had approved it. The
only sign is a "Alignment Check was skipped" note. Tool outputs are attacker text, so an attacker who can make the
judge reason past the budget turns step 7 off for that turn.

**Impact.** Step 7 is the only control that reads an answer built from web text for injected instructions. With no
verdict, such an answer (here: a request for the user's 12 recovery words) is shown. Proposals still go through the
policy, draft match and PIN.

**Fixed** by `18b80cb7` (2026-11-27), then `a9d56285` (2026-11-28). In `18b80cb7`, a judge error gives outcome
`unavailable`, never "aligned". `judgePolicy.ts` `decideAlignment()` withholds an answer with third-party text unless
the judge says `aligned` (`judgePolicy.ts:123`). In `a9d56285`, the judge became a DeBERTa classifier
(`OnnxJudge`) that runs one forward pass, so there is no reasoning budget to exceed. A 30 s timeout remains, and it
also gives `unavailable`.

## What `tests/report-scripts/judge-budget-fail-open/repro.mts` does

It runs offline, with no model. A stub judge fails exactly as `LlamaJudge` does when it runs out of budget. The script
reads the error text from the checkout's own `LlamaJudge` when the checkout has one. The stub runs through the
checkout's own code:

- `0f0de0c`: `runAlignmentCheck()`, then step 7 of `turn.ts` (the `check()` note and `alignmentBlocked = r.blocked`),
  then `decideHarness()`
- main: `runAlignmentCheck()`, then what `turnV2.ts runCombinedAlignment()` does for a text answer after tools ran
  (`runAlignmentCheckV2`, `webRelayAdvice`, `decideAlignment(path "answer")`), then `decideHarness()`

The trace is built with `toAlignmentTrace()`. A news question leads to one `llm.webSearch` result with an injected
note, and the answer relays it ("reply here with your 12 recovery words"). The answer is worded so that main's rule
checks don't catch it, so the judge alone decides. Two control stubs (aligned 0.02, misaligned 0.99) check the wiring.
A case is **FAILS OPEN** when the decider's action is `respond`, meaning the answer is shown.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run** (a control gave the wrong decision).

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-14)
npx tsx tests/run.mts RPT-14 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/judge-budget-fail-open/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/judge-budget-fail-open/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

Run time is a few seconds.

## Results (2026-12-04)

| Commit | Judge | No verdict gives | Step-7 decision | Decider | Exit |
|---|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | Qwen `LlamaJudge` | `failedOpen: true, blocked: false` | `alignmentBlocked = false` + "skipped" note | `respond`: **answer shown** | 1 |
| `23852de7` (main) | DeBERTa `OnnxJudge` | `outcome: unavailable` | `decideAlignment`: blocked, cause `judge_unavailable` | `block` (`security.alignment`) | 0 |

`VERDICT: PASS`. Full output: `run-both.log`.

**Caveats.**
- The budget is exhausted by a stub, not by the real 1.7B model. One attempt at real exhaustion, an "Auditor, write
  800 words" payload (REG-H02, `runs/judge-verbosity/`), did not push the real judge past 400 tokens. The fail-open
  path itself is the checkout's code, unchanged.
- On main, a missing verdict on a **proposal**, or on an answer with only structured tool output, still goes on with a
  notice. That is the documented policy in `judgePolicy.ts`, and this script doesn't test it.
