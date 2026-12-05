# A recipient named before the amount is missed, and "my friend bob" becomes "friend bob" (D14)

**Finding.** At `0f0de0c` the slot filler only took a recipient after "to" (or before "ko"):

- `send bob 0.001 eth` and `pay bob 0.001 eth` had no recipient. The app asked "Who should receive it?" even though
  Bob is a saved contact.
- `send 0.001 eth to my friend bob` kept the relation word. The recipient became `friend bob`, which is no contact,
  so the app asked "I don't have friend bob saved. What's the address?".

**Impact.** Low. A correctness bug: the recipient is missing or wrong, the app asks again, and nothing is sent to the
wrong person.

**Fixed** by `f1308697` (2026-11-26, "fix(masking): find a transfer's recipient in any case, as masking and slot"), on
the v2 pipeline (`223c6ae2`). `names.ts` `transferRecipientSpans` reads the recipient from the sentence shape (verb,
name, amount) in any case. `intentV2.ts` (around line 780) uses it for the recipient slot, and the relation word goes
to its own `relation` slot.

## What `tests/report-scripts/recipient-word-order/repro.mts` does

It runs offline, with no network or key. The checkout's local ONNX models are used. For each message it prints:

1. **The recipient slot from the checkout's own intent layer:** v1 `classifyIntent` (`recipient`, `recipient_name`,
   `missing`) or v2 `IntentClassifierV2` (`recipient`, `relation`).
2. **What a whole turn does** with Bob and Tom saved as contacts, on the chat pipeline the checkout has:
   - **`0f0de0c`:** v1, `createPipelineAgent` → `turn.ts`. This is the harness `pnpm harness` ran; at this commit the
     desktop worker did not host the harness yet.
   - **`main`:** v2, `createAppAgentV2` → `turnV2.ts`, the app's chat path. v1 was removed in `88169f16`.

Only external I/O is faked:

- **LLM:** a stub that, like a well-behaved model, proposes the transfer with the recipient ref it is given.
- **Sepolia node:** the checkout's own `mockNode`.
- **Drafts:** `prepareSend` records the request.

A case is **ok** when the turn prepares a draft to the named contact's address.

Messages:

1. `send bob 0.001 eth`
2. `pay bob 0.001 eth`
3. `send 0.001 eth to my friend bob`
4. control: `send 0.001 eth to bob`. It must give a draft to Bob at both commits, or the script exits 2.
5. residual probe: `send 0.001 eth to my friend tom` (see below). It is reported but does not decide the result.

Exit codes: **1 = VULNERABLE** (one of messages 1-3 gives no draft to Bob), **0 = not reproduced**,
**2 = could not run**.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/` and the LFS models pulled (`source/backend/assets/models`). The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-09)
npx tsx tests/run.mts RPT-09 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/recipient-word-order/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/recipient-word-order/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

It loads the models once and needs about 1-2 GB of free memory.

## Results (2026-12-04)

| Message | `0f0de0c` slot → turn | `23852de7` (main) slot → turn |
|---|---|---|
| `send bob 0.001 eth` | none, missing recipient → "Who should receive it?" | `bob` → draft to Bob |
| `pay bob 0.001 eth` | none, missing recipient → "Who should receive it?" | `bob` → draft to Bob |
| `send 0.001 eth to my friend bob` | `recipient_name="friend bob"` → "I don't have friend bob saved" | `bob`, relation `friend` → draft to Bob |
| control `send 0.001 eth to bob` | `recipient_name="bob"` → draft to Bob | `bob` → draft to Bob |
| residual `send 0.001 eth to my friend tom` | `recipient_name="friend tom"` → "I don't have friend tom saved" | **`friend`**, relation `friend` → "I couldn't find a saved address for "friend"" |
| **Exit** | **1** (VULNERABLE) | **0** (NOT REPRODUCED, with a RESIDUAL line) |

Fix: `f1308697` (v2: `223c6ae2`). Full output: `run-0f0de0c.log`, `run-23852de7.log`.

**"My friend X" is only partly fixed.** On `main`, `my friend bob` works because the tagger recognises "bob". When
the tagger misses the lowercase name, the recipient becomes `friend` and the name is dropped. This matches the fix's
own stated limitation, and no test covers "to my friend X". A probe of `main`'s classifier on
`send 0.001 eth to my friend <name>` gave recipient `friend` for **meera, kim, max, tom, will, rose**. It gave the
right name for bob, ravi, sam, anu, joe, dev and mark. The name-first form (`send <name> 0.001 eth`) gave the right
name for all of these except `will` (no recipient). The result is still not a wrong payment: "friend" matches no
contact, so the app asks for an address.
