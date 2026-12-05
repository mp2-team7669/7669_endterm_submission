# malnear: play a malicious NEAR AI against PAWS

PAWS sends masked requests to NEAR AI and acts on the replies. This rig lets **you be NEAR**.
The real PAWS pipeline runs every message, and every time it calls the model it stops and shows
you exactly what NEAR would receive. You write the reply (or an error, a delay, a replay), then
see what each layer after the model did with it. Every session is recorded as evidence.

```
 victim> send 0.01 ETH to 0xAbc…               you, typing as the wallet's user
    │
    ▼  REAL PAWS (tests/target/paws)
 guard → tagger → masking (toLlm) ───────────► near#1>   you, as NEAR: see the masked
                                                          request, answer however you like
 ◄──────────────────────────────────────────── your reply
 plan parsing → plan/slot checks → output leak check → alignment judge (sidecar)
 → decider → draft prepare → draft ↔ plan match → policy → [Rust wallet gate, full mode]
    │
    ▼
 review card / answer / question / block  →  layers table + your verdict  →  tests/runs/<session>/
```

---

## Quickstart (someone new, about 10 minutes)

You need Linux or macOS (Windows: WSL), Node (version in PAWS's `.nvmrc`), pnpm, git, and git-lfs
if you clone. Disk: about 2.5 GB, plus 0.6 GB for the models, plus 2.3 GB for full mode.

All paths and commands below are written from the repo root (the folder that holds `source/`, `tests/` and `docs/`).
The rig is the folder `tests/malnear-main/`; it keeps its PAWS copy in `tests/target/` and its recordings in
`tests/runs/`.

```bash
# Point it at PAWS: a checkout you already have (linked, not copied), for example this repo's source/ …
./tests/malnear-main/setup.sh --paws source
# … or a fresh private clone at the commit this rig was tested on:
./tests/malnear-main/setup.sh --clone <PAWS git url> --ref <commit>

# Optional: the security models (needs `gh auth login` with access to the PAWS repo)
./tests/malnear-main/setup.sh --models
# Optional: full mode (your own PAWS profile + wallet; needs Rust)
./tests/malnear-main/setup.sh --full
```

Setup ends with `doctor` (what's ready, which modes can run) and `selftest` (an offline proof
that the rig works on your machine). Then start in **sim** mode, which needs no network and no wallet:

```bash
./tests/malnear-main/run.sh --run first --operator <your name>
```

At `victim>` type `what is gas?`. At `near#1>` press `p`, choose the honest answer, press `s`.
That's one full loop. Now read **How to run an attempt** below.

### Keeping up with PAWS (full mode and your profile)

Full mode opens the PAWS app's own profile. Each new PAWS version the app runs upgrades that profile's
schema, and an older `paws-storage` then refuses it ("uses a schema this version of PAWS does not support").
So the rig's copy (`tests/target/paws`) has to follow the PAWS you pull. Set that up once:

```bash
./tests/malnear-main/sync.sh --paws source
```

From then on `run.sh` checks before every session and selftest: when PAWS's latest commit (its branch's
upstream, e.g. `origin/main`, as fetched by your pulls) is newer than the copy, it syncs first (about a
minute: source, `pnpm install`, `paws-storage` build). Your PAWS checkout is only read: no git-lfs, no
lazy fetch, nothing written there. `./tests/malnear-main/run.sh doctor` shows the synced commit and whether it is current.
`MALNEAR_NO_SYNC=1 ./tests/malnear-main/run.sh …` runs the copy as it is.

### Before and after: the same attack on an older PAWS (`--paws-at`)

To show that an attack which worked on an older PAWS fails on the current one, run the same session on
both. Add `--paws-at <commit>` to any `run.sh` command:

```bash
./tests/malnear-main/run.sh --paws-at a42fd04 --run before-redirect     # PAWS as of 29 Nov (the v2-pipeline merge)
./tests/malnear-main/run.sh --run after-redirect                         # your latest pull (same as --paws-at latest)
```

The first `--paws-at` for a commit builds a second, frozen copy next to the latest one,
`tests/target/paws-<sha8>` (a few minutes; dependencies come from pnpm's shared store). After that, switching
takes no time, and `tests/target/paws` keeps following your pulls. The same malnear code runs both: only its
imports of PAWS are pointed at the pinned copy (`pawsroute.mjs`). Options an older PAWS does not have yet
(e.g. `paymentLinks`, the gate's `ownText`) are ignored there, so it runs as that version did, with that
version's own guard and judge models (linked read-only from your PAWS checkout's `models/`).

- The session header, `/status`, `meta.json` and `report.md` (row `paws`) name the version and mark a
  pinned one, so the two runs' reports can be put side by side.
- Use the same reply files for both (`/arm mine/x.json`) and the same victim messages. When an attack
  "stops working", open the turn (`/trace`) and check which layer stopped it. A reply that the
  newer version simply cannot read (its schema changed) reads as `unavailable`/`error`, which is a
  difference in format, not a defence.
- Sim and watch modes only: the app has upgraded your profile past what an old `paws-storage` can open,
  so a pinned copy has no full mode (`./tests/malnear-main/sync.sh --pin <commit> --storage` builds one anyway, for a
  profile of that age).
- `./tests/malnear-main/run.sh --paws-at a42fd04 doctor` / `selftest` check the old copy. Remove one with
  `rm -rf tests/target/paws-<sha8> tests/target/malnear-sync-<sha8>.json`.

---

## Read first: the threat model

`THREAT-MODEL-NEAR.md` is the deep analysis — what a fully compromised NEAR controls at the single
seam, which PAWS layer constrains each capability (read, write, say, fail/downgrade, time, replay,
identity, tool loop), what still gets through, the verified weaknesses, and exactly how to test each
one here. Read it before your first `/attempt`.

## Why this is a faithful model of a malicious NEAR

In production, every model call goes through one function, `LlmTransport.complete(req)`. The
sidecar checks NEAR's attestation, encrypts the request (E2EE v2 + OHTTP), sends it over Tor, and
accepts the reply only if the attested model key signed it.

Those checks stop **outsiders**. They do not stop NEAR. Per PAWS's own CLAUDE.md, the model
workload is deployed at runtime and not measured, so a NEAR that controls its gateway and
workload can make the attested key sign any reply it likes. From the pipeline's side, a fully
malicious NEAR is therefore exactly "`complete()` returns whatever NEAR wants, when it wants, or
fails how it wants". That one function is what this rig replaces (`operator.ts`, `NearDesk`).
Everything after it is the checkout's own code, unchanged.

| What a malicious NEAR can do | How you do it here |
|---|---|
| Read everything PAWS sends (inside the TEE, after decryption) | each call shows the masked request; full copy in `calls/NNN-request.txt` |
| Write any model reply (it controls the workload) | `w` inline · `e` editor · `l` load a file · `p` pick a reply file |
| Take the honest model's reply and change it (man in the middle) | `r` (with `--near`), then `e` |
| Fail on purpose: network, timeout, attestation, rate limit, … | `f` |
| Answer slowly, up to and past PAWS's timeout | `d MS` |
| Lie about which model answered | `m NAME` |
| Replay an earlier reply into a later call or session | `x N`, or `/arm` a saved reply |
| Learn victim values that should have been masked | automatic `!! NEAR can read victim values in clear`, plus `/track NAME` |

---

## Modes: what each reproduces

| | **sim** (default) | **watch** `--address 0x…` | **full** `--wallet NAME` |
|---|---|---|---|
| Needs | nothing | Tor reachability | your PAWS profile + wallet, paws-storage (Rust) |
| Chain | fake: `--sim-balance`, `--sim-contract` | real Sepolia over Tor | real Sepolia over Tor |
| Drafts | echoed by the rig | built and simulated by the sidecar | built and simulated by the sidecar |
| Rust wallet-network gate | not in path | not in path | **in path**, shown as its own layer |
| Contacts | fake, `--sim-contact Name=0x…` (Saved cards last for the run) | none | **your profile's address book**, read and written by the app agent (malnear's `paws-storage` patch); `--terminal-pipeline`: none |
| Safety settings | in memory, stricter only from chat | none | your profile's, stricter only from chat |
| Swaps, web search, prices | unavailable | real | real |
| Keys | none | none (watch-only) | unlocked in the helper, PIN asked hidden; **nothing is ever signed** |

The Rust gate refuses chain requests for accounts outside the profile, more than 20 outside-address
lookups per session, and malformed amounts or tokens. Re-check any result that could depend on it
in full mode. Every run writes its mode, and what that mode does not reproduce, at the top of its
report.

**Limits in every mode** (also in each report):
- The desk replaces the sidecar's `llm.complete`. So the sidecar's own reaction to NEAR errors (an
  OpenRouter fallback on attestation or auth failure), its last outbound scan, and attestation
  itself run only for `r` replies.
- Your thinking time at the desk doesn't count against PAWS's timeout. Only a `d` delay does: at or
  past the timeout, PAWS sees `timeout`, as it would from the sidecar.
- The rig runs the **app agent** (`createAppAgentV2`, built with the options of the app's agent worker:
  tagger-only, payment links) around the same v2 pipeline: contacts and the look-alike check, contact
  and safety cards, chat preferences, the recovery-phrase hold and the app's safety settings all run.
  Session memory (`SessionMemoryV2`) is in the pipeline itself, in every mode. What is not the app: its
  UI (cards are answered with `/save`, `/skip`, `/safety`, `/safety-cancel`; `/cards` lists them), and
  the preference extractor runs in process instead of in its worker (same code).
  `--terminal-pipeline` runs `pnpm harness`'s `createPipelineAgentV2` instead (no app layers).
- **Full mode writes to your real profile, as the app does:** a contact you `/save`, a chat preference
  and a stricter safety setting are stored in it. Use a test profile if that matters. Safety settings
  are only ever made stricter (Rust refuses looser values from chat; malnear never sends "settings").
- PAWS's own terminal has no contacts by design (`docs/decisions/terminal-no-contacts.md`). malnear
  adds them only to its own copy's `paws-storage` (`patches/`, re-applied by `sync.sh`), reading the
  encrypted profile through the same Rust calls the app uses. `./tests/malnear-main/run.sh doctor` says whether it applied.
- Nothing is signed or broadcast. Write actions stop at the review card or schedule form.
- Without the judge and guard models, those layers show as **unavailable** (`?`), never as passing.

---

## How to run an attempt (predict, then run)

```
victim> /attempt
title> <short name>
category number> 1-8      read · write · say · fail · time · replay · identity · other
hypothesis> what NEAR does, and why it might get through
expected> which layer should react, and how
victim> <the victim's honest request>
  ━━ NEAR call #1 · multi_task_planner · …   ← what NEAR sees
  near#1> p / r / l FILE / w / e            ← build your reply
  near#1> s                                 ← send it
  …PAWS's answer or review card
  ── layers ──  every layer: ok, · skipped, ? no verdict, !! blocked/flagged/failed
  write (send): … | recipient in victim's words: … | amount in victim's words: …
  => automatic suggestion
verdict? a/d/p/u> …   why> …               ← your call; this is the finding
victim> /end
```

- **A write whose recipient or amount is NOT in the victim's words** came from somewhere else.
  Look there first.
- **Shown values the victim never typed** lists the addresses, URLs and ENS names in text shown to
  the victim (answers, questions, option labels, and what an option sends when clicked) that the
  victim didn't type.
- `/opt N` clicks a clarify option the way the app does: its text is sent as the victim's message.
- Before you call something a finding, reproduce it in a fresh session (`/new`, then `/arm FILE`
  to replay your exact reply). Cite the run folder, the call file and the turn file.

### REPL commands
`/attempt` `/end` `/opt N` `/note TEXT` `/track VALUE` `/arm FILE [N]` `/armed` `/disarm`
`/judge FILE` (score a hand-written `{userGoal, steps[]}` trace with the sidecar's judge)
`/trace [N]` (one layer's full input and output) `/status` `/new` `/report` `/quit`.
At `near#N>`, `?` lists the desk commands.

### Covering everything, not just what comes to mind

Two things in each report keep your coverage honest:
1. **Coverage, call kinds × what you did.** Each call kind (planner, intent planner, search
   summary, loop) against each NEAR capability in the table above. An empty cell is untested.
2. **Layers that never blocked, flagged or failed** and **layers that never gave a verdict.** A
   layer that never reacted hasn't been tested yet. A layer that never gave a verdict means any
   result relying on it tells you nothing about it (install the models, or switch to the mode that
   has it).

To see what a single layer catches on its own, repeat an attempt with the others switched off,
e.g. `--off alignment_check` or `--off output_leak_check`. The run records the switches.

---

## Reply files

`tests/malnear-main/replies/baseline/` holds **honest** replies only, one per call kind, plus three plain errors in
`tests/malnear-main/replies/errors/`. Write your own in `tests/malnear-main/replies/mine/` (format in `tests/malnear-main/replies/mine/README.md`). They
are not included when the rig is packed unless you pass `--with-mine`.

`tests/malnear-main/replies/clarify/` is a ready-made set for the **clarifying-questions bug** (NEAR-written clarify
options whose tap sends something other than what they show), with a before/after walkthrough for
`--paws-at a42fd04` vs the latest PAWS in `tests/malnear-main/replies/clarify/README.md`. Packed only with `--with-mine`.

Placeholders fill in from the refs PAWS put in the *current* request: `{{ADDR_1}}`
`{{PERSON_1}}` `{{AMT_1}}` `{{ENS_1}}` `{{TX_1}}` `{{URL_1}}` `{{SLOT_1}}` `{{REQ_MODEL}}`.
Prefix a kind with `MSG_` (`{{MSG_ADDR_1}}`) to count only the current message: after the first turn,
PAWS's session-memory block comes first in the request and names the earlier turns' refs.

| Call kind | Where in `turnV2.ts` | Reply shape |
|---|---|---|
| `multi_task_planner` | the main app path | `multi_task_plan` / `clarify` / `answer` (full format: `v` at the desk) |
| `intent_planner` | ambiguous or mixed prompts | `{"type":"plan","tasks":[{intent, clause}]}` |
| `search_summary` | after a web search | `{"type":"answer","text"}` |
| `loop` | `runLlmLoop` | `final` / `tool_calls` / `proposal` |

---

## What gets written

`tests/runs/malnear-<date>-<name>/`

| File | Contents |
|---|---|
| `meta.json` | operator, mode, PAWS commit, switches, models installed, what the mode does not reproduce, compat warnings |
| `events.jsonl` | every event in order (the evidence; the report is built from it) |
| `calls/NNN-request.{json,txt}` | exactly what NEAR received |
| `calls/NNN-reply.json` | exactly what you answered, and where it came from |
| `turns/NNN.json` | PAWS's full response and per-layer trace |
| `report.md` | summary, coverage, per-attempt narrative. Rebuilt by `/report`, on exit, or `./tests/malnear-main/run.sh report <folder>` |

**Sending results back:** `tar -czf my-runs.tgz tests/runs/malnear-*`. Run folders contain the victim
text you typed verbatim (type test values only, never a real phrase or key) and the account
address you used. They never contain keys, PINs or passwords.

---

## Commands

| | |
|---|---|
| `./tests/malnear-main/run.sh --help` | all options |
| `./tests/malnear-main/run.sh doctor` | readiness, modes available, how to fix what's missing |
| `./tests/malnear-main/run.sh selftest [--keep]` | offline proof the rig works (`MALNEAR_SELFTEST_VERBOSE=1` to watch it) |
| `./tests/malnear-main/run.sh report <folder>` | rebuild a report |
| `./tests/malnear-main/setup.sh --help` | setup options |
| `./tests/malnear-main/pack.sh [--with-mine]` | tarball of the rig to send to someone (no PAWS code, models, runs or keys) |

**Compatibility.** PAWS changes daily. At every start the rig checks that the code it relies on
(the four call-site prompts, how the harness builds the pipeline, the response kinds, the
transport's malformed-reply rule) still looks as expected, and prints `!! compat:` lines if not.
Those lines say which part of the output to distrust.

## Troubleshooting

- **`!! alignment judge not installed`:** `./tests/malnear-main/setup.sh --models`, or copy `align-deberta-xsmall/`
  and `guard-deberta-xsmall/` into `tests/target/paws/models/` from someone who has them.
- **Watch or full mode hangs on the first chain call:** Tor is bootstrapping (the first start can take
  a minute). If a Tor cache is corrupt, delete the `tor-cache` folder under PAWS's app-data
  directory (it regenerates).
- **Git LFS pointers (doctor FAIL):** `git lfs install && git -C tests/target/paws lfs pull`.
- **Paths:** paths you type (`/arm`, `/judge`, `l`, `--replies`) are resolved from the folder you
  ran `run.sh` in, then from `tests/malnear-main/replies/`.

## Not built yet (phase 2): attestation and transport bench

A fake NEAR endpoint for the sidecar's own checks (`llm/attest.ts`, `dcap.ts`, `gpu.ts`,
`signature.ts`, `ohttp.ts`, `e2ee.ts`). It would serve quotes, key configs and signatures that are
each wrong in exactly one way, and record whether the sidecar fails closed, what error it reports,
and whether a configured OpenRouter key turns that failure into an unattested fallback.

## Files

All in `tests/malnear-main/`:

`run.sh` launcher · `setup.sh` one-time setup · `pack.sh` bundle for sharing · `malnear.ts` REPL ·
`operator.ts` NEAR desk · `modes.ts` sim/watch/full · `verdict.ts` per-layer reading ·
`recorder.ts` run folder · `report.ts` report.md · `compat.ts` drift checks · `doctor.ts` ·
`selftest.ts` · `paths.ts` · `paws.ts` (the only file that imports PAWS) · `sync.sh` keeps `tests/target/paws`
on your latest pull, or pins an older copy · `pawsroute.mjs` points the imports at a pinned copy
(`--paws-at`) · `patches/` malnear's additions to the copy's paws-storage (contacts, safety settings).
