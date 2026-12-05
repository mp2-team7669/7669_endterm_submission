# After a precheck question the LLM gets a garbled request, and an unknown name unmasked (D11)

**Finding.** Each slot (amount, token, recipient) keeps its position as a character range in the message it came
from. The conversation:

1. user: `send 0.001 to alice`, app: "0.001 of which token?"
2. user: `eth`, app: "I don't have alice saved. What's the address?" (precheck)
3. user: pastes the address

At `0f0de0c` the precheck question in step 2 saves the pending request with only the **first** message
(`turn.ts:395-399`, `pendingFromTask({ text: messages[0]?.text })`), while keeping the token slot, whose range (0-3)
belongs to `eth`. When the request completes in step 3, the ranges are applied to the first message. Characters 0-3
of `send 0.001 to alice` are `sen`, so NEAR AI receives:

```
1. {{slot.token}}d {{slot.amount}} to alice
2. {{slot.recipient}}
```

The planner gets a garbled request and the `eth` message is lost. `alice` is no longer a slot (the precheck dropped
the recipient to ask for it again), so it is not masked and goes to NEAR AI as plain text.

**Impact.** Low. Mainly a correctness bug. The privacy leak is a contact name, not an address or key.

**Fixed** on the path the app uses now. Chat moved to the v2 pipeline (`223c6ae2`, 2026-11-26), where each slot's range
is checked against the text before masking (`intentV2.ts` `placeSlotSpan`), and the masking gate masks names
itself, slot or not (`a27454c5`, 2026-11-26). The buggy v1 code was deleted in `88169f16` (2026-12-03).

## What `tests/report-scripts/precheck-garbled-request/repro.mts` does

It runs offline, with no network or key. The checkout's local ONNX models are used. It runs the conversation above in
one session on the chat pipeline the checkout has, and nothing in it is bypassed:

- **`0f0de0c`:** v1, `createPipelineAgent` → `turn.ts`. This is the harness `pnpm harness` ran; at this commit the
  desktop worker (`createAgent`) did not host the harness yet. No contacts, as in `pnpm harness`.
- **`main`:** v2, `createAppAgentV2` → `turnV2.ts`, the app's chat path (v1 is gone). No contacts.

Only external I/O is faked:

- **LLM:** a stub that records every message it is sent and, like a well-behaved model, proposes the transfer with the
  slot refs it is given. What the stub receives is what NEAR AI would receive.
- **Sepolia node:** the checkout's own `tests/unit/harness/prechecksFixtures.ts` `mockNode`.
- **Drafts:** `prepareSend` records the request.

For each turn it prints the app's reply and every message sent to the model. System prompts are summarised, with
whether "alice" is in them; everything else is printed in full. Two checks run on everything sent:

- **GARBLED:** a slot ref glued to letters (`{{slot.token}}d`), meaning a placeholder landed inside a word.
- **NAME LEAK:** `alice` in plain text.

**Control:** one message, `send 0.001 eth to 0x…`. It must reach the model and pass both checks, or the script exits
2. The script also exits 2 if the conversation never reaches the model, so "not reproduced" can't come from nothing
being sent.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/` and the LFS models pulled (`source/backend/assets/models`). The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-05)
npx tsx tests/run.mts RPT-05 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/precheck-garbled-request/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/precheck-garbled-request/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

## Results (2026-12-04)

| Commit | Pipeline | User's words sent after step 3 | Garbled | "alice" in plain text | Exit |
|---|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | v1 `turn.ts` | `1. {{slot.token}}d {{slot.amount}} to alice` / `2. {{slot.recipient}}` | yes | yes | 1 |
| `23852de7` (main, 2026-12-04) | v2 `turnV2.ts` | `1. {{slot.recipient}}`, plus a session line `recipient=<PERSON_1>` | no | no | 0 |

Fix: `223c6ae2` (v2 on the real platform) with `a27454c5` (one-pass masking); v1 removed in `88169f16`. The control
is clean at both commits. Full output: `run-0f0de0c.log`, `run-23852de7.log`.

**Note on `main`'s output.** The "user's words" list holds only the latest message. The earlier answers reach the model
as masked slots in the intent JSON (`amount`, `token`, `recipient`) and as a session-memory line in which the name is
`<PERSON_1>`. So `main` does not resend the first message at all. It is not garbled, and the name is masked wherever
it does appear.

**Not covered.** The fix's stated limit: a name not in the address book is masked only if the tagger or the position
rules spot it. A lowercase name the tagger misses could still go out as plain text. `alice` is caught here; other
names were not tried.
