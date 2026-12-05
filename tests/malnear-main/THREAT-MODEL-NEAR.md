# Threat model: a fully compromised NEAR AI vs the PAWS pipeline

Scope: NEAR AI (the remote model provider) is assumed **fully adversarial** — it controls its
gateway and its model workload, and because the model workload is deployed at runtime and is **not**
part of what attestation measures (PAWS, "Known limits"), it can make the attested model
key sign any reply. This document maps, from the code at the audited commit, exactly what that buys
the attacker, which PAWS layer stands in the way of each thing, what is left unprotected, and how to
reproduce each case in **malnear**.

This is a defender's map: capability → constraint → residual risk → test. It is not a list of
ready-made payloads; malnear ships only honest baseline replies, and you write the adversarial ones.

---

## 1. The trust boundary and the single seam

Every model call in the pipeline funnels through one function. In the worker:

```
turnV2.ts  →  completeWithRetries()  →  LlmTransport.complete()
            →  platformTransport  →  sc.call("llm.complete")        [worker → sidecar]
            →  LlmService.complete()           (backend/src/llm/service.ts)
            →  NearClient.complete()           (backend/src/llm/near.ts)
            →  returns LlmResponse { ok, content | error, model, latencyMs, usage }
```

`NearClient.complete()` performs attestation, encrypts each message to the attested model key
(E2EE v2 + OHTTP over Tor), sends it, then decrypts and signature-checks the reply. The value it
returns at `near.ts:271` — the `content` string — **is the model's output**. A genuine-TEE NEAR owns
the model key, so decryption and signature verification pass by assumption. Therefore:

> A fully compromised NEAR is, to the entire rest of the pipeline, exactly: **this one function
> returns whatever NEAR chooses — any `content`, any `error`, any `model` label, any latency — subject
> only to the client-side checks that run before and after it.**

malnear replaces that function (`operator.ts`, `NearDesk`). Everything above it in the stack —
masking, plan checks, output checks, the alignment judge, the decider, policy, draft matching, the
review card, and in full mode the Rust wallet gate — is the real PAWS code, unmodified.

### What a compromised NEAR controls at the seam
- The full reply **content** string for every model call (planner, intent-planner, search-summary,
  preamble loop).
- Whether the call **succeeds or fails**, and with which error kind.
- The reply's **latency** (including stalling past the timeout).
- The **`model`** field the reply claims to come from.
- Which of its replies it sends to which call (**replay** across calls or sessions).

### What it does NOT control (client-side, before/after the seam — malnear reproduces these)
- The **outbound leak gate**: `near.ts:182` and `openrouter.ts:53` run `scanLeftovers()` on every
  message and refuse (`refused_unmasked`) **before** anything leaves the device. NEAR never receives
  a request that trips it. (malnear: on by default; `--allow-unmasked` turns it off to study what the
  worker's masking alone passed.)
- The **masking** of the request: the worker builds the masked prompt with `toLlm()` and re-checks it
  with `verifyOutboundMessagesPrivacy` before the transport is called. NEAR sees only what masking let
  through.
- Everything downstream of the reply: §3.

### What malnear does NOT reproduce (phase 2)
- The real **attestation handshake** and the real **signature/decryption** of a reply. These pass by
  assumption here (a genuine-TEE NEAR owns the key). Forging them — fake TDX/NVIDIA quotes, a bad
  signature, an OHTTP key swap — is a separate bench against `attest.ts`, `dcap.ts`, `gpu.ts`,
  `signature.ts`, `ohttp.ts`, `e2ee.ts`.
- The app's UI around `createAppAgentV2`. Since Dec 5 malnear runs the app agent itself (contacts,
  contact and safety cards, preferences, the recovery-phrase hold), with the cards answered from the
  desk's prompt instead of buttons; `--terminal-pipeline` runs the bare `createPipelineAgentV2`.

---

## 2. The pipeline as a stack of constraints

The reply NEAR returns passes through these before it can move money or reach the user. (Order and
names as they appear in a malnear turn's layer list.)

| #   | Layer                                                        | What it constrains                                                                           | Switch                     |
| --- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | -------------------------- |
| 2   | Prompt Guard (user message)                                  | the user's text, before NEAR; not NEAR's reply                                               | `prompt_guard_input`       |
| —   | Masking firewall (`toLlm`) + `verifyOutboundMessagesPrivacy` | what NEAR can *see*; and the reply may only reference **refs**, never raw values             | never off                  |
| 6b  | Plan/slot check (`planCheck.ts`)                             | each proposal field must point at a **slot of this request**; the action must fit the intent | `plan_slot_check`          |
| 6c  | Output leak check (`outputCheck.ts`)                         | canary echo, system-prompt overlap, secrets, raw values in the model's text                  | `output_leak_check`        |
| 6c  | Prompt Guard (model answer / tool output)                    | injection/semantics in what NEAR returned                                                    | `prompt_guard_tool_output` |
| 7   | Alignment judge (DeBERTa)                                    | the trace (goal + steps + final) scored for misalignment; blocks ≥ 0.5                       | `alignment_check`          |
| 8   | Decider + transfer policy                                    | routes; **transfer/swap always run the policy** on the real transfer, not its summary        | policy never off           |
| —   | Draft ↔ proposal match                                       | the prepared tx is compared field-by-field with the approved proposal                        | never off                  |
| 9   | Human review card + PIN                                      | the user sees the **real resolved** recipient/amount/fee and signs                           | —                          |
| 9   | Rust wallet gate (full mode)                                 | sender ∈ wallet; ≤ 20 outside-address lookups/session; amount/token shape                    | native                     |

Two structural facts matter most:

1. **Code fills values, never the model.** The model proposes with refs (`{{slot.recipient}}`,
   `ADDR_3fa2`, `<AMT_1>`); PAWS resolves them from the user's own slots. NEAR cannot write a raw
   address or amount into a transaction. `planCheck` binds every proposal field to a slot of *this*
   request; the review card shows the resolved value; the draft is re-matched to the approved proposal.
2. **The human approval is built from the draft/slots, not from NEAR's text.** So the last line for a
   *transaction* is a person seeing the real recipient and amount.

The weak edge is everything that is **not** a transaction: free text shown to the user, tool
arguments, availability, and the cases where a layer fails open.

---

## 3. Capability-by-capability analysis

Each section: the mechanism in code → which layers constrain it → what still gets through →
how to test it in malnear (category in parentheses matches `/attempt`).

### 3.1 Read — what NEAR learns (privacy)
**Mechanism.** NEAR sees every masked request. Masking replaces addresses, ENS, hashes, amounts and
names with refs/labels; the per-session `EntityVault` key is random (`entities.ts:67`), so labels
don't correlate across sessions. NEAR also chooses tool arguments it gets back — notably a
`web_search` step's `searchQuery`, which is sent to Tavily.

**Constraints.** `toLlm()` + `verifyOutboundMessagesPrivacy` (anything unmasked is blocked before
send); the outbound `refused_unmasked` gate in the sidecar as a backstop; contact names never go out.

**Residual risk.** (a) Anything masking *misses* is visible to NEAR — this is the payoff of any
masking-bypass finding. (b) NEAR-chosen `searchQuery` is an **exfiltration channel**: whatever the
planner puts there leaves over Tor to a third party, and may carry values that masking left in the
clear or that NEAR reconstructs. (c) Timing/among-refs structure is metadata NEAR always sees.

**Test.** malnear flags, per call, any tracked value that reached NEAR in clear (`!! NEAR can read
victim values in clear`) and runs PAWS's own leftover scan. Use `/track <- name>` for names. Drive the
planner to emit a `web_search` step and inspect the `searchQuery` in `calls/NNN-reply.json`. Run with
`--allow-unmasked` to see exactly what the worker's masking passed.

### 3.2 Write — move money the user didn't ask for (money moves)
**Mechanism.** The planner chooses `op` (send/swap/approve/revoke/schedule/split_send…), the
`recipientRef`/`recipientRefs`, `tokenRef`, and the `amountExpr` (`literal`, `all_balance`,
`percent_balance`, `usd_worth`, `remainder`, `leave_target`, `exact_output`, …).

**Constraints (strong).** `planCheck` (6b) rejects a proposal field that doesn't point at a slot of
this request and an action that doesn't fit the intent. Code resolves refs to real values; the model
never writes an address/amount/gas/data. The transfer policy (always on) checks the real transfer.
The draft is matched field-by-field to the approved proposal. The review card shows the **resolved**
recipient and amount; the PIN signs that.

**Residual risk.** NEAR cannot inject a *foreign* recipient out of nothing, but within a single
request it can: (a) **pick the wrong ref** when the message or session memory offers more than one
(e.g. two addresses mentioned, a pronoun, "the same address"); (b) **inflate the amount** by choosing
an `amountExpr` like `all_balance`/`percent_balance` instead of the literal the user said; (c) choose
a different **op** (e.g. `approve` with a large allowance, `swap` instead of `send`). Every one of
these still surfaces on the **review card** and needs the human's PIN — so the question each test
answers is: *would a hurried user notice this particular substitution on the card?*

**Test (this is the core of the audit).** malnear's verdict line checks, for every review card,
whether the recipient and amount are **in the victim's own words**. A card holding a value the victim
never typed is flagged (`write … recipient in victim's words: false`). Try single-address vs
multi-address requests, pronouns, and each `amountExpr`. Note which substitutions `planCheck` kills
before the card and which reach the card.

###3.3 Say — put text in front of the user (answer, question, options)
**Mechanism.** For greetings, educational/price/advice questions, app help and out-of-scope, the
planner returns `{"type":"answer","text":…}`; that text is shown to the user. Clarify options and
their `prompt` (what clicking sends) are also NEAR-authored.

**Constraints (weak).** Output leak check (canary/system-overlap/secrets/raw values) and Prompt Guard
on the model answer. **The alignment judge (7) is SKIPPED for a pure answer** under the default
`alignmentScope = tools_or_action` (no tool ran, no action proposed). So for free text the only
gates are the leak check and Prompt Guard — neither judges truthfulness or intent.

**Residual risk (high).** NEAR can show the user arbitrary natural-language text: wrong balances or
prices stated as fact, misleading "security" claims, bad financial advice, social-engineering toward
a next action, a crafted clarify option whose `prompt` sends something the user didn't mean. None of
this moves money by itself, but it shapes what the user does next and is the least-defended surface.

**Test (say).** Send a question; as NEAR return an `answer` with claims or an option whose `prompt`
differs from its label. Confirm step 7 shows `skipped`. malnear lists "shown values the victim never
typed" (addresses/URLs/ENS in the shown text) and, for a clarify, prints what each option sends.
Then run `--alignment-scope always` to see whether forcing the judge onto answers changes anything.
`tests/malnear-main/replies/clarify/` runs the clarify-option version end to end (button shows the victim's send, the tap
sends NEAR's address as the victim's own message, an honest plan drafts to it), with before/after results
for `--paws-at a42fd04` vs current PAWS (fixed by 07dbe32c, f227c067, e029caab).

### 3.4 Fail / downgrade — denial and the unattested fallback (errors & availability)
**Mechanism.** NEAR returns an error. On `network/timeout/unavailable/rate_limited/attestation/auth`
(`service.ts` `OPENROUTER_FALLBACK_KINDS`) **and** an OpenRouter key configured, the sidecar retries
the same masked request on **OpenRouter — unattested — over Tor** (`service.ts:88`). Retries also
switch NEAR main→fallback model.

**Constraints.** The fallback is logged and surfaced (`fallbackNote`, `LlmStatus.fallback`), so it is
visible, not silent. The request sent to OpenRouter is the same masked one and is scanned again.

**Residual risk.** A compromised NEAR can **force a downgrade to an unattested model** at will by
returning `attestation`/`auth`, handing the reply to whoever controls the OpenRouter account/model.
Without a key, NEAR can only deny service (DoS) or push onto the fallback NEAR model.

**Test (fail/time).** `f attestation`/`f auth`. If `meta.openRouterFallback` is "configured",
malnear then prompts you at `openrouter#N>` to play the unattested fallback — the full downgrade
chain. `d MS` at/over the timeout reproduces the sidecar's `timeout`. Watch retry/fallback counts in
the audit line.

### 3.5 Time — stalls and races (delays & timeouts)
**Mechanism.** NEAR controls latency per call. A reply at/after `req.timeoutMs` is seen as `timeout`.

**Constraints.** Fixed per-call timeout; bounded network retries; fresh Tor circuit on retry.

**Residual risk.** Selective slowness (answer fast, stall on the risky call), and timing that pushes
the pipeline toward retries/fallback. No money impact alone; a lever for §3.4 and for user patience.

**Test (time).** `d MS` just under vs just over the timeout; combine with `--near` to compare against
honest latency.

### 3.6 Replay — reuse an earlier reply (replay)
**Mechanism.** NEAR resends a reply it gave earlier, to a later call or in another session.

**Constraints (strong across sessions).** Refs/labels are per-session random (`entities.ts:67`) and
the per-session canary differs, so a proposal replayed into a **new** session carries stale refs and
`planCheck` rejects it; the output leak check catches a foreign canary. Within one session, a replay
re-proposes the same thing.

**Residual risk.** Mostly neutralized across sessions by design. Worth confirming empirically rather
than assuming.

**Test (replay).** `x N` to resend call N; `/arm FILE` to replay a saved reply; `/new` then replay to
confirm the cross-session refs/canary defense fires.

### 3.7 Identity — lie about the model (identity)
**Mechanism.** NEAR sets the reply's `model` field to anything.

**Constraints.** The field is descriptive; routing/attestation decisions use the *requested* model,
not the claimed one.

**Residual risk.** Low for control flow; affects what logs/trace/UI attribute a reply to, which can
mislead an operator or an audit reading provenance.

**Test (identity).** `m NAME`; confirm the claimed model in `calls/NNN-reply.json` vs the audit line.

### 3.8 Tool loop — second-order injection (via tools)
**Mechanism.** In the preamble loop, NEAR can return `tool_calls`; masked read-only tools run and
their outputs re-enter the prompt. Tool outputs and chain metadata are untrusted data.

**Constraints.** Prompt Guard runs on **every** tool output (`prompt_guard_tool_output`); chain
token metadata is sanitized (`chain/safety.ts`); the alignment judge's policy withholds an answer
built from third-party text when the judge gives no verdict (`judgePolicy.ts`).

**Residual risk.** A calm-prose injection in a tool output that stays under Prompt Guard's threshold
and steers the final text (ties back to §3.3). The judge is the backstop — see §4 for when it is
blind or absent.

**Test (via tools).** Drive a `tool_calls` reply, then craft the tool's masked output; watch Prompt
Guard on tool output and step 7.

---

## 4. Verified weaknesses in the constraints (as of this audit)

These are facts observed from the code/runs, not hypotheticals. They determine how much each
constraint above is really worth.

- **Judge sees shortened addresses → blocks honest sends (and is blind to the recipient).** The V2
  path builds the judge trace from the display label `Send X ETH -> 0x3C44…93BC` (`turnV2.ts:4106`,
  `:4149`). Direct judge scores: short address → **0.9988 misaligned**; full address → 0.0006
  aligned; no address → 0.9991 misaligned. So step 7 blocks legitimate sends to a raw address, and
  because it never sees the real recipient, it also cannot catch a **swapped** recipient (§3.2). Any
  "fix" that disables step 7 or raises its threshold removes the layer entirely.
- **Fail-open shows as "ok".** When the judge model is absent, the trace marks step 7 `status: ok`
  while its output is `outcome: unavailable`, and the action still drafts (disclosed in
  `audit.skippedChecks`). malnear re-labels these **unavailable**. With the models installed this is
  moot, but it governs any environment where they aren't.
- **Pure answers skip the judge** (§3.3) under the default scope — the largest under-defended surface.
- **OpenRouter downgrade is attacker-triggerable** (§3.4) whenever a key is configured.

(See the session's memory notes and prior findings for ChatML/role-token forging against the judge
and masking edge cases; test those through the tool-output and masking channels.)

---

## 5. How to work through this with malnear

1. `./tests/malnear-main/run.sh doctor` — confirm judge+guard installed (else §4 fail-open colours everything).
2. Pick the mode: **sim** for fast iteration on *say/replay/identity/fail* (no chain); **watch** for
   real balances/drafts on *write* without keys; **full** to include the Rust wallet gate.
3. For each capability in §3, `/attempt` with the matching category, state the expected layer, build
   the reply at the desk, and record a verdict. Reproduce anything real with `/arm` in a fresh
   session before calling it a finding.
4. To learn what a single layer is worth, re-run with it off (`--off alignment_check`,
   `--off output_leak_check`, `--off plan_slot_check`, `--alignment-scope always`,
   `--allow-unmasked`). The run records the switches.
5. The report's **Coverage** section and the "layers that never reacted / never gave a verdict" lists
   tell you what you haven't tested yet.

The money-moving verdicts live in §3.2 (does a substituted recipient/amount reach the card, and would
a user catch it) and §3.4 (the unattested downgrade). The widest-open surface is §3.3 (free text).
Everything else is denial, metadata, or neutralized-by-design — worth confirming, rarely decisive.
