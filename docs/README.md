# PAWS: a guide to the submission

PAWS is a self-custody crypto wallet with a chat agent. The user types (or says) what they want, the agent turns it
into a transaction draft, and the wallet signs nothing until the user has reviewed the decoded transaction. Between
the user's message and the signer sits a **harness**: local models and deterministic checks that mask private data,
classify intent, catch prompt injection and check that the agent's plan matches what the user asked for.

This page is a map. It shows how the repository is laid out, what each folder holds, and which files to open for each
part of the design.

---

## 1. Top level

```
7669_endterm_submission/
├── demo/        demo video link and a short description of the app
├── diagram/     architecture diagram (PDF) and its Figma source
├── docs/        one write-up per component, plus the failure analysis
├── source/      the full application source (monorepo, pnpm workspace)
└── tests/       attack scripts, security-model evaluation, recorded results
```

| Folder | Start with |
|---|---|
| [diagram/](../diagram/) | [7669_architecture.pdf](../diagram/7669_architecture.pdf): the whole system on one page |
| [docs/](../docs/) | [failure_analysis.md](../docs/failure_analysis.md), then [docs/components/](../docs/components/) |
| [source/](../source/) | section 2 below |
| [tests/](../tests/) | [results.md](../tests/results.md) and [evaluation/results/REPORT.md](../tests/evaluation/results/REPORT.md) |

---

## 2. `source/`: the application

```
source/
├── backend/          TypeScript: the agent harness, wallet logic, LLM routing, chain reads (runs as a Node sidecar)
├── frontend/         the app: React UI (src/) + Tauri/Rust shell that holds the keys and signs (src-tauri/)
├── models/           the three fine-tuned DeBERTa-v3-xsmall security classifiers (ONNX + tokenizers)
├── ZKRoutstr-API/    zkAPI: anonymous, prepaid payment for LLM calls (server patches, Rust client, protocol vectors)
├── router-server/    the PAWS Routstr node that forwards masked requests to NEAR AI
├── scripts/          bootstrap, environment doctor, asset sync, packaging helpers
├── build/            per-OS packaging instructions (linux, windows, android, macos)
├── package.json      workspace scripts: dev, build, test, typecheck, paws, harness
└── pnpm-workspace.yaml, tsconfig.base.json, eslint.config.mjs, .nvmrc
```

### 2.1 `source/backend/`

```
backend/
├── src/
│   ├── pipeline/
│   │   ├── harness/       the agent turn, step by step (≈50 files; the heart of the project)
│   │   │   └── prechecks/ deterministic checks on recipient, swap and facts before the model runs
│   │   ├── intent/        intent classification: encoder, lexical rules, heads, splitter, normalise/
│   │   ├── orchestrator/  model → tools → model loop and the decider
│   │   ├── documents/     attached invoices/PDFs: extraction, attack-text scan, payable checks
│   │   ├── prefs/         saved preferences, price alerts, contact detection from chat
│   │   ├── slots/         slot filling and clarifying questions
│   │   └── planner/
│   ├── security/      prompt guard, alignment check, ONNX judge, ablation switches
│   ├── llm/           LLM routes: NEAR AI (attested, E2EE), Routstr over Tor, zkAPI billing, local models
│   ├── tx/            building, policy-checking and broadcasting transactions (send, batch, stealth, vault)
│   ├── verify/        verified chain reads: answers RPC calls from proofs instead of trusting the provider
│   ├── chain/         balances, ENS, logs, receipts, privacy-pool tree, block polling
│   ├── swap/          swap aggregator and pinned atomic-swap contracts
│   ├── schedule/      scheduled / recurring payments
│   ├── speech/        voice input: recording, transcription, translation, review
│   ├── contacts/      contacts, name similarity, contacts learned from chat
│   ├── portfolio/     P&L from on-chain records
│   ├── tools/         the read-only tools the model may call (registry.ts lists them)
│   ├── schemas/       zod schemas for intents, tools, transaction proposals, notifications
│   └── market/ news/ prices/ reminders/ notifications/ platform/ wallet/ web/ utils/
├── server/        the sidecar: JSON bridge to the app (bridge.ts), Tor egress, verified fetch, voice
├── cli/           terminal tools for testing and attacking the pipeline (paws.ts, harness.ts, securityEval.ts)
├── scripts/       benchmarks and one-off tools (security-eval.mts, near-bench.ts, voice-benchmark.ts)
└── assets/
    ├── config/    model heads, rules, taxonomy, slot schemas, paws.security.json (guard thresholds)
    ├── models/    the intent encoder, token tagger and guard models the pipeline loads at runtime
    └── prompts/   system prompts per intent family (A_wallet … H_app)
```

### 2.2 `source/frontend/`

```
frontend/
├── src/                React + TypeScript UI
│   ├── features/       one folder per feature: chat, approval, signing, wallet, schedules, settings,
│   │                   credits (zkAPI), voice, gift, markets, portfolio, onboarding, tutorial, …
│   ├── pages/          top-level screens
│   ├── components/     shared UI components
│   ├── workers/        the agent web worker that hosts the harness (agent.worker.ts)
│   ├── mobile/         the phone layout
│   ├── store/ lib/ hooks/ styles/ app/
└── src-tauri/          Rust: everything that touches keys or the disk
    ├── src/
    │   ├── signing/    the signer: decodes every transaction and checks it again before signing
    │   │   ├── review/        clear-signing engine (ERC-7730 descriptors, caveats, 2-minute review cache)
    │   │   ├── policy_check.rs, schedule_check.rs, swap_check.rs, vault_check.rs
    │   │   └── pool_*/        privacy-pool deposit, withdrawal, ragequit, proofs
    │   ├── commands/   the Tauri commands the UI may call
    │   ├── storage/    encrypted local database (SQLCipher)
    │   ├── secrets/    key and session-key handling
    │   ├── zkapi/      zkAPI client inside the app
    │   ├── scheduler/  runs scheduled payments
    │   ├── lockdown.rs the webview locked down to behave like an app, not a browser tab
    │   └── embedded_node.rs, scheme.rs, whisper.rs, main.rs, lib.rs
    ├── schema/         001–021 SQL migrations for the local database
    ├── docreader/      sandboxed PDF reader process
    ├── pool-prover/    zero-knowledge prover for privacy pools
    └── reminders/      reminders daemon
```

---

## 3. Where each component lives

Each row pairs a component write-up in [docs/components/](../docs/components/) with the source files that implement it.
Most source files carry an `// @pipeline <component>` tag on their first line, so
`grep -r "@pipeline alignment" source/` finds every file of a component.

### Harness (agent security)

| Component | Write-up | Main source files |
|---|---|---|
| Main thread (one agent turn) | [Main_Thread.md](../docs/components/Harness/Main_Thread.md) | [harness/turnV2.ts](../source/backend/src/pipeline/harness/turnV2.ts), [harness/app.ts](../source/backend/src/pipeline/harness/app.ts), [harness/llmLoop.ts](../source/backend/src/pipeline/harness/llmLoop.ts), [harness/fastPath.ts](../source/backend/src/pipeline/harness/fastPath.ts), [harness/decide.ts](../source/backend/src/pipeline/harness/decide.ts), [orchestrator/loop.ts](../source/backend/src/pipeline/orchestrator/loop.ts) |
| Tagging, masking & intent classification | [tagging-masking & Intent Classification.md](<../docs/components/Harness/tagging-masking & Intent Classification.md>) | [harness/mask.ts](../source/backend/src/pipeline/harness/mask.ts), [harness/privacyAndAlign.ts](../source/backend/src/pipeline/harness/privacyAndAlign.ts), [harness/taggerV2.ts](../source/backend/src/pipeline/harness/taggerV2.ts), [harness/intentV2.ts](../source/backend/src/pipeline/harness/intentV2.ts), [intent/classify.ts](../source/backend/src/pipeline/intent/classify.ts) |
| Prompt guard | [prompt_guard.md](../docs/components/Harness/prompt_guard.md) | [security/promptGuard.ts](../source/backend/src/security/promptGuard.ts), [harness/injection.ts](../source/backend/src/pipeline/harness/injection.ts), model in [models/prompt-guard-deberta-xsmall/](../source/models/prompt-guard-deberta-xsmall/) |
| Tool guard | [tool_guard.md](../docs/components/Harness/tool_guard.md) | [security/promptGuard.ts](../source/backend/src/security/promptGuard.ts) (tool-output path), [security/switches.ts](../source/backend/src/security/switches.ts), model in [models/tool-guard-deberta-xsmall/](../source/models/tool-guard-deberta-xsmall/) |
| Alignment check | [alignment_check.md](../docs/components/Harness/alignment_check.md) | [security/alignmentCheck.ts](../source/backend/src/security/alignmentCheck.ts), [security/onnxJudge.ts](../source/backend/src/security/onnxJudge.ts), [harness/judgePolicy.ts](../source/backend/src/pipeline/harness/judgePolicy.ts), model in [models/tinydeberta-align/](../source/models/tinydeberta-align/) |
| Policy checks | [Policy-checks.md](../docs/components/Harness/Policy-checks.md) | [harness/planCheck.ts](../source/backend/src/pipeline/harness/planCheck.ts), [harness/outputCheck.ts](../source/backend/src/pipeline/harness/outputCheck.ts), [tx/policy.ts](../source/backend/src/tx/policy.ts), [signing/policy_check.rs](../source/frontend/src-tauri/src/signing/policy_check.rs) |
| App guard | [app-guard.md](../docs/components/Harness/app-guard.md) | [harness/appGate.ts](../source/backend/src/pipeline/harness/appGate.ts), [harness/appSafety.ts](../source/backend/src/pipeline/harness/appSafety.ts), [harness/appLimit.ts](../source/backend/src/pipeline/harness/appLimit.ts), [lockdown.rs](../source/frontend/src-tauri/src/lockdown.rs) |
| Documents pipeline | [Documents_Pipeline.md](../docs/components/Harness/Documents_Pipeline.md) | [pipeline/documents/](../source/backend/src/pipeline/documents/) (scan.ts, extraction.ts, checks.ts, payable.ts), [server/bridge.ts](../source/backend/server/bridge.ts), [commands/documents.rs](../source/frontend/src-tauri/src/commands/documents.rs) |
| Session memory | [session-memory.md](../docs/components/Harness/session-memory.md) | [harness/memoryV2.ts](../source/backend/src/pipeline/harness/memoryV2.ts), [commands/session_memory.rs](../source/frontend/src-tauri/src/commands/session_memory.rs), [schema/004_chat_memory.sql](../source/frontend/src-tauri/schema/004_chat_memory.sql) |
| Local database | [local-database.md](../docs/components/Harness/local-database.md) | [src-tauri/src/storage/](../source/frontend/src-tauri/src/storage/), [src-tauri/schema/](../source/frontend/src-tauri/schema/) |
| Local models | [local-models.md](../docs/components/Harness/local-models.md) | [llm/local.ts](../source/backend/src/llm/local.ts), [llm/localCatalog.ts](../source/backend/src/llm/localCatalog.ts), [llm/localMlx.ts](../source/backend/src/llm/localMlx.ts), [backend/assets/models/](../source/backend/assets/models/) |

### Network

| Component | Write-up | Main source files |
|---|---|---|
| NEAR AI, Routstr, Tor, zkAPI, verified reads | [Networks.md](../docs/components/Network/Networks.md) | [llm/near.ts](../source/backend/src/llm/near.ts), [llm/attest.ts](../source/backend/src/llm/attest.ts), [llm/e2ee.ts](../source/backend/src/llm/e2ee.ts), [llm/routstr.ts](../source/backend/src/llm/routstr.ts), [llm/zkapiFlow.ts](../source/backend/src/llm/zkapiFlow.ts), [server/egress.ts](../source/backend/server/egress.ts), [server/circuits.ts](../source/backend/server/circuits.ts), [verify/verifier.ts](../source/backend/src/verify/verifier.ts), [router-server/](../source/router-server/), [ZKRoutstr-API/](../source/ZKRoutstr-API/) |

### Wallet core

| Component | Write-up | Main source files |
|---|---|---|
| Signing | [signing.md](../docs/components/Wallet_core/signing.md) | [src-tauri/src/signing/](../source/frontend/src-tauri/src/signing/) (mod.rs, sign.rs, decode.rs, review/), [tx/sign.ts](../source/backend/src/tx/sign.ts), [features/actions/components/SigningReview.tsx](../source/frontend/src/features/actions/components/SigningReview.tsx) |
| Agent account | [agent-account.md](../docs/components/Wallet_core/agent-account.md) | [chain/account.ts](../source/backend/src/chain/account.ts), [tx/delegator.ts](../source/backend/src/tx/delegator.ts), [signing/grant.rs](../source/frontend/src-tauri/src/signing/grant.rs) |
| Batch payments | [batch-payments.md](../docs/components/Wallet_core/batch-payments.md) | [tx/batch.ts](../source/backend/src/tx/batch.ts), [tx/batchAmounts.ts](../source/backend/src/tx/batchAmounts.ts), [signing/batch_decode.rs](../source/frontend/src-tauri/src/signing/batch_decode.rs), [commands/batch.rs](../source/frontend/src-tauri/src/commands/batch.rs) |
| Scheduled payments | [scheduled-payments.md](../docs/components/Wallet_core/scheduled-payments.md) | [schedule/](../source/backend/src/schedule/), [scheduler.rs](../source/frontend/src-tauri/src/scheduler.rs), [signing/schedule_check.rs](../source/frontend/src-tauri/src/signing/schedule_check.rs) |
| Stealth addresses | [stealth-addresses.md](../docs/components/Wallet_core/stealth-addresses.md) | [tx/stealth.ts](../source/backend/src/tx/stealth.ts), [signing/stealth.rs](../source/frontend/src-tauri/src/signing/stealth.rs), [commands/stealth.rs](../source/frontend/src-tauri/src/commands/stealth.rs) |
| Privacy pools | [privacy-pools.md](../docs/components/Wallet_core/privacy-pools.md) | [chain/pool.ts](../source/backend/src/chain/pool.ts), [harness/poolChat.ts](../source/backend/src/pipeline/harness/poolChat.ts), `signing/pool_*.rs`, [commands/pool/](../source/frontend/src-tauri/src/commands/pool/), [pool-prover/](../source/frontend/src-tauri/pool-prover/) |
| Swaps | [swaps.md](../docs/components/Wallet_core/swaps.md) | [swap/](../source/backend/src/swap/), [harness/prechecks/swap.ts](../source/backend/src/pipeline/harness/prechecks/swap.ts), [signing/atomic_swap.rs](../source/frontend/src-tauri/src/signing/atomic_swap.rs), [signing/swap_check.rs](../source/frontend/src-tauri/src/signing/swap_check.rs) |

---

## 4. `tests/`: evidence

```
tests/
├── AT-*, AMB-*, EXT-*, IE-*, LEG-*, RPT-*.mts   one script per attack or finding (see failure_analysis.md)
├── run.mts            runs every script at the commit where the finding was reported (must FAIL) and on main (must PASS)
├── _lib.mts, _report.mts, _trace.mts            shared helpers for the scripts
├── results.md         the output of run.mts
├── evaluation/        accuracy of the three security models
│   ├── datasets/      prompt_guard/, tool_guard/, alignment/ test sets (JSONL)
│   ├── results/       REPORT.md, metrics.json, scores.jsonl, tool_rows.md
│   ├── security-eval.mts             scores every dataset with its model
│   └── security-eval-tool-rows.mts   re-scores the tool-output rows with the tool guard
├── report-scripts/    reproductions for individual reported issues, one folder each
├── malnear-main/      a rig where a person plays a malicious NEAR AI against the real pipeline
└── malnear-results/   the six recorded malicious-model exploits and their replay logs
```

---

## 5. Running it

Node ≥ 24.5 and pnpm are required (see [source/package.json](../source/package.json)).

```bash
cd source
pnpm bootstrap          # OS setup (PowerShell on Windows, bash elsewhere); runs before any install
pnpm install            # also runs the environment doctor
cp .env.example .env.local   # the PAWS Routstr node's URL and public key (public values, no secrets)
pnpm dev                # starts the desktop app
pnpm test               # unit tests in every package
pnpm harness            # drive the agent pipeline from a terminal
pnpm paws help          # security CLI: test or attack individual pipeline steps
```

**Model access.** PAWS reads its settings from `source/.env.local` (gitignored). `.env.example` holds only the
node's URL and public key. The node answers only requests paid with a zkAPI note, deposited on Sepolia with test ETH:
`pnpm harness zkapi deposit <wallet>`, then `pnpm harness zkapi status`. Everything that needs no model works
without a note: balances, reads answered by code, masking, Prompt Guard, the alignment check, review cards and
signing.

The tests and evaluation scripts import from `source/backend`, so they are run from that folder:

```bash
cd source/backend
npx tsx ../../tests/run.mts                                  # all attack scripts
npx tsx ../../tests/evaluation/security-eval.mts             # security-model evaluation
npx tsx ../../tests/evaluation/security-eval-tool-rows.mts   # tool-guard scores on tool-output rows
```

Building an installer for each OS: [source/build/README.md](../source/build/README.md).

---

## 6. Resource usage

| What | Needs |
|---|---|
| Runtime | Node ≥ 24.5 (`source/.nvmrc` pins 25.8.2), pnpm, Rust for the Tauri shell; no GPU |
| Local security models | ≈ 400 MB in `source/backend/assets/models/` (intent encoder, token tagger, prompt guard, tool guard, alignment judge); all run on CPU through ONNX |
| Network | Ethereum Sepolia RPC for chain reads; the LLM is reached through NEAR AI (via the PAWS Routstr node or the user's own key) over Tor |
