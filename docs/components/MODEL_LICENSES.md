# PAWS model licences, attribution and sources

Audit date: **2026-12-05**. Branch `final-boss` at `62205159`, clean working tree. This is a register of every
AI/ML model that PAWS uses, ships, downloads, calls remotely, or names in its code, training scripts or docs. It
records where each model comes from, its licence, how to cite it, and what PAWS has to do to comply.

> **Not legal advice.** This register records what the primary sources say and where PAWS's use may trigger their
> terms. Where a question needs a lawyer, the register says so (**LEGAL REVIEW**). It never settles the question
> itself.

Conventions used throughout:

- **VERIFIED**: read on the primary source on the audit date (the model card, LICENSE file or official repo), with
  the URL given next to the claim.
- **REPO**: read in this repository (the path is given).
- **UNVERIFIED**: not confirmed against a primary source in this audit. Check it before relying on it.
- **UNKNOWN**: no source available.
- "Bundled" means the weights are inside a PAWS build artefact: the desktop app, the Android APK or the docreader
  release bundle. "Downloaded" means PAWS fetches the weights onto the user's machine when the user asks for them.
  "Remote" means PAWS only sends API requests and never holds the weights.

---

## 1. Introduction and scope

The audit covers the backend (Node sidecar, agent worker), the frontend (webview bundle), Rust/Tauri (including
`paws-docreader`), Android packaging, macOS/Linux/Windows bootstrap, voice, intent classification, Prompt Guard,
Tool Guard, the alignment judge, tokenizers and encoders, local LLMs (GGUF via node-llama-cpp), remote LLMs (NEAR AI
Cloud, OpenRouter), training scripts (`training/`) and benchmarks or research notes (`docs/`, `research/`).

It does **not** cover non-model software dependencies, such as PDFium, Tor or crates. The only exception is the
inference runtimes in §4.Z, because they are needed to tell the runtime licence apart from the weights licence.
`docs/third-party-notices.md` covers the docreader's software components.

## 2. Executive summary

- **33 models** were found: 10 trained by the PAWS team, 9 third-party models run on the device, 3 remote models,
  3 upstream base or teacher models, and 8 research, benchmark or deprecated references.
- **Bundled in a PAWS build: 10.** These are TaggerV2, the intent encoders v1 and v2, the two SVMs, the three
  TinyDeBERTa security models, OCRia-nano-1 (3 of its 7 ONNX files) and Whisper Base q8_0 (Android only).
- **Third-party licences that restrict use:**
  - **OCRia-nano-1** is bundled. Its custom Open RAIL-M-based licence has revenue and funding thresholds, a
    competing-service ban, and a duty to pass the use restrictions on to users as an enforceable term. PAWS ships the
    licence file but has no end-user licence carrying those terms. This is the highest-risk item: **HIGH,
    LEGAL REVIEW**.
  - **Llama 3.2 1B / 3B** are optional downloads under the Llama 3.2 Community License: an Acceptable Use Policy, a
    700M-MAU clause, and "Built with Llama" / Notice requirements on redistribution. PAWS does not redistribute them.
    The user downloads them directly from a third-party mirror, so the user never accepts Meta's licence there.
  - **Llama Prompt Guard 2** is under the Llama 4 licence. It is used only as an evaluation baseline and is not
    shipped.
- **Missing attribution (MEDIUM).** PAWS ships derived weights or files of Microsoft DeBERTa-v3 (MIT),
  all-MiniLM-L6-v2 (Apache-2.0) and OpenAI Whisper / whisper.cpp (MIT, Android). None of them appears in
  `docs/third-party-notices.md`, which today covers only the docreader.
- **PAWS has no LICENSE file.** The 10 PAWS-trained models therefore have no stated licence. The repo is private
  by rule (`.claude/CLAUDE.md` rule 10), but this blocks any open-source publication of the models.
- **Integrity.** Every third-party download is pinned by SHA-256. One gap: the security-model copies under `models/`
  (tracked in Git LFS, loaded by the sidecar in a checkout and packaged into the Android APK) **do not match** the
  SHA-256 pins in `backend/cli/harness/models.ts`. The pinned copies in `backend/assets/models/` do match (§8).
- **Two licence discrepancies at the source.**
  - Opus-MT es→en is tagged Apache-2.0 on Hugging Face, while the Opus-MT README says its models are CC-BY 4.0.
  - OpenAI's Whisper GitHub LICENSE is MIT, while the `openai/whisper-base` HF card is tagged Apache-2.0.

## 3. Model inventory

### 3.1 Summary by status

| Status | Count | Models |
|---|---:|---|
| Production, always active in the app | 8 | TaggerV2, pref SVM, chat SVM, prompt-guard, tool-guard, tinydeberta-align (local); GLM-5.3-Flash, Qwen3.6-35B-A3B-FP8 (remote, through NEAR) |
| Production feature (voice / documents) | 3 | Whisper Base F16 (desktop, downloaded), Whisper Base q8_0 (Android, bundled), OCRia-nano-1 (bundled) |
| Optional / opt-in | 7 | 5 local GGUF LLMs, Qwen3-32B (OpenRouter, the user's own key), intent encoder v2 (runs only when a 1B/3B local model is chosen) |
| Legacy, still bundled | 1 | intent encoder v1 (terminal `--v1`, security CLI, tests) |
| Deprecated / installable but unused | 3 | guard-deberta-xsmall, align-deberta-xsmall, Opus-MT es→en |
| Upstream base / teacher (not shipped as-is) | 3 | all-MiniLM-L6-v2, deberta-v3-xsmall, deberta-v3-base |
| Training / benchmark / doc-only references | 8 | TinyBERT 4L, Llama Prompt Guard 2 22M, Llama Prompt Guard 2 86M, Whisper tiny / small / medium, `qwen/qwen3.5-9b`, the unnamed "Qwen3 judge" |
| **Total** | **33** | |

### 3.2 Inventory table

Evidence paths are `file:line` in this checkout. "Lic. src" says where the licence was read.

| # | Model | Upstream ID | Provider | Family | PAWS purpose | Component | Runtime | Format | Revision | Licence | Distribution | Commercial use | Evidence |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| M01 | TaggerV2 "LocalTaggerNet" | none (PAWS) | PAWS team | hashed-embedding CNN + BiGRU, 376k params | token tagger (entities, PII spans for masking) | agent worker | onnxruntime-web 1.31.1 | ONNX FP32 | `tagger_v9_gpu` (config) | **none stated** (PAWS has no LICENSE) | bundled (desktop + Android) | n/a (own work) | `backend/assets/models/tagger_v2.onnx`; `backend/assets/config/tagger_config_v2.json:2` |
| M02 | Intent encoder v2 | fine-tune of `sentence-transformers/all-MiniLM-L6-v2` | PAWS team | BERT, 6L/384 (SetFit) | 46-intent classifier + cardinality / complexity heads | agent worker | onnxruntime-web + transformers.js tokenizer | ONNX FP32 | upstream revision **not recorded** | derivative of Apache-2.0; PAWS part unstated | bundled (desktop only) | Apache-2.0 allows it | `backend/assets/config/encoder_v2.json:4`; `frontend/vite.config.ts:28-38` |
| M03 | Intent encoder v1 | fine-tune of `sentence-transformers/all-MiniLM-L6-v2` | PAWS team | BERT, 6L/384 (SetFit) | 44-intent classifier (legacy) | agent worker / CLI | same | ONNX FP32 | upstream revision **not recorded** | as M02 | bundled (desktop only) | as M02 | `backend/assets/config/encoder.json:4` |
| M04 | Preference SVM | none (PAWS) | PAWS team | TF-IDF + LinearSVC | preference / contact / safety-loosen detection | pref worker | pure TS | JSON weights | `pref-svm-2026-11-29-safety` | none stated | bundled | n/a | `backend/assets/config/pref_svm.json:1` |
| M05 | Chat-intent SVM | none (PAWS) | PAWS team | TF-IDF + LinearSVC | pnl / price-alert / conditional-trade detection | agent worker | pure TS | JSON weights | `chat-svm-2026-11-30` | none stated | bundled | n/a | `backend/assets/config/chat_svm.json:1` |
| M06 | prompt-guard-deberta-xsmall | none (PAWS); "TinyDeBERTa-6L-xsmall (distilled from microsoft/deberta-v3-base)" | PAWS team | DeBERTa-v2 arch, 6L/384, vocab 128,100 | Prompt Guard on user input (step 2), documents | Node sidecar | transformers.js 4.3.2 → onnxruntime-node 1.30.0 | ONNX int8 | pinned SHA-256 (§8) | derivative of MIT DeBERTa-v3 + tokenizer; PAWS part unstated | bundled (desktop + Android) | MIT allows it | `backend/assets/config/paws.security.json:12-13`; `backend/assets/models/prompt-guard-deberta-xsmall/classifier.json:15`; `backend/cli/harness/models.ts:226` |
| M07 | tool-guard-deberta-xsmall | as M06 | PAWS team | as M06 | guard on tool / web output | Node sidecar | as M06 | ONNX int8 | pinned SHA-256 | as M06 | bundled (desktop + Android) | as M06 | `paws.security.json:19-20`; `models.ts:233` |
| M08 | tinydeberta-align | none (PAWS); "TinyDeBERTa-6L" | PAWS team | DeBERTa-v2 arch, 6L/384 | alignment judge (step 7) | Node sidecar | as M06 | ONNX int8 | pinned SHA-256 | as M06 | bundled (desktop + Android) | as M06 | `paws.security.json:26-27`; `models.ts:219` |
| M09 | guard-deberta-xsmall (old) | fine-tune of `microsoft/deberta-v3-xsmall@4b419818…` | PAWS team | DeBERTa-v3-xsmall, 12L | **deprecated** Prompt Guard | — | — | ONNX FP32 | pinned SHA-256 | derivative of MIT | private GitHub release `models-v1` only | MIT allows it | `models/guard-deberta-xsmall/classifier.json`; `models.ts:198,209` |
| M10 | align-deberta-xsmall (old) | fine-tune of `microsoft/deberta-v3-xsmall@4b419818…` | PAWS team | DeBERTa-v3-xsmall, 12L | **deprecated** alignment judge | — | — | ONNX FP32 | pinned SHA-256 | derivative of MIT | private GitHub release only | MIT allows it | `models.ts:214` |
| M11 | Whisper Base (ggml F16) | `ggerganov/whisper.cpp` file `ggml-base.bin` (conversion of OpenAI Whisper base) | OpenAI (weights); ggml / whisper.cpp project (conversion) | Whisper enc-dec, 74M | voice → text (desktop app, terminal) | Node sidecar | whisper.cpp v1.8.3 (`whisper-cli`) | GGML F16 | `resolve/main` + SHA-256 pin | MIT (VERIFIED) | downloaded on request | permitted (MIT) | `backend/src/speech/config.ts:42-51`; `scripts/bootstrap.mjs:41` |
| M12 | Whisper Base q8_0 | `ggerganov/whisper.cpp` file `ggml-base-q8_0.bin` | as M11 | Whisper, 8-bit quant | voice → text (Android) | Rust FFI (`libpaws_whisper.so`) | whisper.cpp @ `19788774…` | GGML q8_0 | `resolve/main` + SHA-256 pin | MIT (VERIFIED) | **bundled in the APK** | permitted (MIT) | `scripts/build-phone-bridge.mjs:160-178`; `scripts/build-whisper-android.mjs:13` |
| M13 | Opus-MT es→en | `Xenova/opus-mt-es-en` (ONNX of `Helsinki-NLP/opus-mt-es-en`) | University of Helsinki (Helsinki-NLP); ONNX export by Xenova | MarianMT, ~77M | Spanish → English (**no longer reached by voice**) | Node | transformers.js | ONNX FP32 | `eadfd7c6…` + per-file SHA-256 | Apache-2.0 tag **vs** CC-BY 4.0 in the Opus-MT README (**discrepancy**) | downloaded on request (`models pull translator`) | permitted under either licence | `backend/src/speech/config.ts:60-73` |
| M14 | OCRia-nano-1 | `llamaindex/OCRia-nano-1` | LlamaIndex, Inc. | 8.1M-param OCR pipeline (det, router, recognisers, TableNet) | OCR of attached PDF invoices | `paws-docreader` (Rust) | tract (pure Rust) | ONNX | `e11dd1bc…` + per-file SHA-256 | **OCRia-nano-1 Model License** (custom, Open RAIL-M based) | **bundled** (det, router, rec_latin + LICENSE); other 4 ONNX downloaded, unused | **restricted** (revenue / funding / competing service) | `frontend/src-tauri/docreader/assets.json:31-53`; `scripts/bundle-docreader.mjs:64-67` |
| M15 | Llama 3.2 1B Instruct (Q4_K_M) | `bartowski/Llama-3.2-1B-Instruct-GGUF` (quant of `meta-llama/Llama-3.2-1B-Instruct`) | Meta (weights); bartowski (quant) | Llama 3.2 | optional on-device planner | Node sidecar | node-llama-cpp 3.22.3 | GGUF Q4_K_M | commit `067b946c…` + SHA-256 | **Llama 3.2 Community License** | downloaded on request | **restricted** (AUP, 700M MAU) | `backend/src/llm/localCatalog.ts:29-40` |
| M16 | Llama 3.2 3B Instruct (Q4_K_M) | `bartowski/Llama-3.2-3B-Instruct-GGUF` | as M15 | Llama 3.2 | as M15 | as M15 | as M15 | GGUF Q4_K_M | commit `5ab33fa9…` + SHA-256 | Llama 3.2 Community License | downloaded on request | restricted | `localCatalog.ts:42-53` |
| M17 | Qwen3 4B (Q4_K_M) | `Qwen/Qwen3-4B-GGUF` | Alibaba Qwen Team | Qwen3 dense | optional on-device planner (recommended) | as M15 | as M15 | GGUF Q4_K_M | commit `bc640142…` + SHA-256 | Apache-2.0 (VERIFIED) | downloaded on request | permitted | `localCatalog.ts:55-66` |
| M18 | Qwen3 8B (Q4_K_M) | `Qwen/Qwen3-8B-GGUF` | Alibaba Qwen Team | Qwen3 dense | as M17 | as M15 | as M15 | GGUF Q4_K_M | commit `7c41481f…` + SHA-256 | Apache-2.0 (VERIFIED) | downloaded on request | permitted | `localCatalog.ts:68-79` |
| M19 | Mistral Nemo Instruct 2407 (Q4_K_M) | `bartowski/Mistral-Nemo-Instruct-2407-GGUF` (quant of `mistralai/Mistral-Nemo-Instruct-2407`) | Mistral AI + NVIDIA (weights); bartowski (quant) | Mistral Nemo 12B | as M17 | as M15 | as M15 | GGUF Q4_K_M | commit `a2dd64a0…` + SHA-256 | Apache-2.0 (VERIFIED) | downloaded on request | permitted | `localCatalog.ts:81-92` |
| M20 | GLM-5.3-Flash | NEAR id `z-ai/glm-5.3-flash`; HF `zai-org/GLM-5.3-Flash` | Z.ai (Zhipu) | GLM-5.3 MoE, 320B / 18B active | main masked planner / answerer | Node sidecar → NEAR AI Cloud over Tor | remote (TEE) | n/a (remote) | **not verifiable** (attestation does not measure the model workload) | MIT (HF tag, VERIFIED) | remote only | weights MIT; API use under NEAR terms (not reviewed) | `backend/assets/config/paws.security.json:45` |
| M21 | Qwen3.6-35B-A3B-FP8 | `Qwen/Qwen3.6-35B-A3B-FP8` | Alibaba Qwen Team | Qwen3.6 MoE, 35B / 3B active, FP8 | NEAR fallback model | as M20 | remote (TEE) | n/a | not verifiable | Apache-2.0 (HF tag, VERIFIED) | remote only | as M20 | `paws.security.json:45` |
| M22 | Qwen3-32B | OpenRouter `qwen/qwen3-32b`; HF `Qwen/Qwen3-32B` | Alibaba Qwen Team | Qwen3 dense | last-resort fallback / opt-in provider (the user's own key) | Node sidecar → OpenRouter over Tor | remote (unattested) | n/a | not verifiable | Apache-2.0 (VERIFIED) | remote only | API use under OpenRouter terms (not reviewed) | `backend/src/llm/openrouter.ts:16` |
| M23 | all-MiniLM-L6-v2 | `sentence-transformers/all-MiniLM-L6-v2` | sentence-transformers (UKP / Reimers) | MiniLM 6L/384 | base for M02 / M03; tokenizer files | training (Kaggle) | — | — | **not recorded** | Apache-2.0 (VERIFIED) | upstream (derivative + tokenizer shipped) | permitted | `encoder.json:4`, `encoder_v2.json:4` |
| M24 | DeBERTa-v3-xsmall | `microsoft/deberta-v3-xsmall@4b419818330868dff6a60ad3e6b1c730f8b8c0c6` | Microsoft | DeBERTa-v3, 12L/384 | base of M09 / M10 / M06–M08 (tokenizer / spm, and likely init: see §9); teacher in `distill_alignment.py` | training | — | — | pinned commit | MIT (VERIFIED) | upstream (derivatives + tokenizer shipped) | permitted | `training/src/training/train_guard_deberta.py:38`; `distill_alignment.py:55` |
| M25 | DeBERTa-v3-base | `microsoft/deberta-v3-base` | Microsoft | DeBERTa-v3, 12L/768 | distillation teacher for the TinyDeBERTa guards | training | — | — | **no revision pinned** | MIT (VERIFIED) | training only | permitted | `training/src/training/train_dual_guard.py:45`; `backend/assets/models/*/classifier.json:15` |
| M26 | TinyBERT General 4L 312D | `huawei-noah/TinyBERT_General_4L_312D@34707a33…` | Huawei Noah's Ark Lab | TinyBERT | student candidate in training experiments; not in any shipped model | training | — | — | pinned commit | **not stated on the card** (VERIFIED absent) | training only | **unclear** | `train_dual_guard.py:46`; `distill_alignment.py:56` |
| M27 | Llama Prompt Guard 2 22M | `meta-llama/Llama-Prompt-Guard-2-22M` | Meta | DeBERTa-xsmall based classifier | former runtime guard; now an evaluation baseline | training / docs | — | — | none | **Llama 4 Community License** (VERIFIED) | not distributed (each user accepts Meta's gate) | restricted (AUP, 700M MAU) | `training/src/training/export_prompt_guard.py:23`; `train_guard_deberta.py:39` |
| M28 | Llama Prompt Guard 2 86M | `meta-llama/Llama-Prompt-Guard-2-86M` | Meta | mDeBERTa-base based classifier | named in docs / notebooks only | docs | — | — | none | Llama 4 Community License (VERIFIED) | not used | restricted | `research/goals/261126-prompt-classifier-eval/GOAL.md` |
| M29 | Whisper tiny (ggml) | `ggerganov/whisper.cpp` `ggml-tiny.bin` | OpenAI / whisper.cpp | Whisper | voice benchmark (historical) | docs | whisper.cpp | GGML | — | MIT (OpenAI repo LICENSE, VERIFIED; file not fetched individually) | benchmark only | permitted | `docs/voice-model-comparison.md:31` |
| M30 | Whisper small (ggml) | `ggml-small.bin` | as M29 | Whisper | as M29 | docs | whisper.cpp | GGML | — | MIT (as M29) | benchmark only | permitted | `docs/voice-model-comparison.md:33` |
| M31 | Whisper medium (ggml) | `ggml-medium.bin` | as M29 | Whisper | as M29 | docs | whisper.cpp | GGML | — | MIT (as M29) | benchmark only | permitted | `docs/voice-model-comparison.md:34` |
| M32 | `qwen/qwen3.5-9b` | OpenRouter id | Alibaba Qwen Team | Qwen3.5 | the removed API judge (`apiJudge.ts` no longer exists) | docs only | — | — | — | **UNVERIFIED** | stale reference | — | `docs/decisions-pending.md:15` |
| M33 | "Qwen3 judge" | **UNKNOWN** (no ID in the repo) | Alibaba Qwen Team (presumed) | Qwen3 | the alignment judge two generations ago | comments only | — | — | — | UNKNOWN | gone | — | `backend/src/security/onnxJudge.ts:4`; `.claude/CLAUDE.md` (Stack) |

Not counted as separate models: the DeBERTa-v3 SentencePiece tokenizer (`spm.model`, `tokenizer.json`) shipped with
M06–M08 is Microsoft's, under M24's MIT licence. The BERT WordPiece `tokenizer.json` / `tokenizer_v2.json` shipped
with M02/M03 comes from M23 (Apache-2.0). The intent heads (`heads*.json`, `lexical*.json`,
`cardinality_head_v2.json`, `complexity_head_v2.json`, `decision_config*.json`) are PAWS-trained linear layers over
M02/M03 and are treated as part of those models.

---

## 4. Model-by-model detail

For each model: the licence of the **weights**, then separately the code, tokenizer and data where they differ.

### 4.A Speech recognition

#### M11 / M12 Whisper Base (ggml F16, q8_0)

- **Weights.** OpenAI's Whisper base, converted (F16) and quantised (q8_0) by the whisper.cpp project. The HF repo
  `ggerganov/whisper.cpp` is tagged `license: mit`. It has no LICENSE file and no copyright line, and describes
  itself as "OpenAI's Whisper models converted to ggml format for use with whisper.cpp"
  ([HF repo](https://huggingface.co/ggerganov/whisper.cpp), VERIFIED). OpenAI's code and weights repo is MIT,
  "Copyright (c) 2022 OpenAI" ([LICENSE](https://github.com/openai/whisper/blob/main/LICENSE), VERIFIED).
- **Discrepancy.** The HF card for the original checkpoint, `openai/whisper-base`, is tagged **apache-2.0**
  ([card](https://huggingface.co/openai/whisper-base), VERIFIED). Both are permissive licences, and PAWS uses the
  whisper.cpp conversion, whose repo says MIT. Record both. Shipping the MIT notice (OpenAI) satisfies the GitHub
  licence. If the Apache tag is taken to apply, Apache-2.0 §4 also needs a copy of the licence (§7).
- **Runtime.** whisper.cpp is MIT, "Copyright (c) 2023-2026 The ggml authors"
  ([LICENSE](https://github.com/ggml-org/whisper.cpp/blob/master/LICENSE), VERIFIED). Desktop uses release v1.8.3
  (`scripts/bootstrap.mjs:41`; Homebrew on macOS). Android compiles it at commit `197887742188…` into
  `libpaws_whisper.so` (`scripts/build-whisper-android.mjs:13`), so the **whisper.cpp code is also redistributed in
  the APK**.
- **Training data.** OpenAI's weakly supervised web audio, as described in the paper. Its licence is not stated in
  the model card ([model-card.md](https://github.com/openai/whisper/blob/main/model-card.md), VERIFIED).
- **Distribution.**
  - Desktop: downloaded after a typed yes (`backend/cli/harness/models.ts` `pullWhisper`), or by the app's voice
    setup, then size- and SHA-256-checked.
  - Android: **bundled**. `scripts/build-phone-bridge.mjs:160-178` copies `ggml-base-q8_0.bin` into the bridge
    folder of the APK.
- **Use, modification, commercial use:** all permitted under MIT. Redistribution needs the copyright and
  permission notice.

### 4.B Intent classification

#### M02 / M03 Intent encoders v2 / v1 (and M23 all-MiniLM-L6-v2)

- **Upstream.** `sentence-transformers/all-MiniLM-L6-v2` is tagged `license: apache-2.0`. Its base model is
  `nreimers/MiniLM-L6-H384-uncased`, fine-tuned on about 1.17B sentence pairs from 21 listed datasets (Reddit, S2ORC,
  MS MARCO, Stack Exchange, …). The card gives **no licence for those datasets** and **no citation block**
  ([card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), VERIFIED).
  - `nreimers/MiniLM-L6-H384-uncased` is tagged **MIT**. It is "a 6 layer version of
    microsoft/MiniLM-L12-H384-uncased" ([card](https://huggingface.co/nreimers/MiniLM-L6-H384-uncased), VERIFIED).
  - The licence of `microsoft/MiniLM-L12-H384-uncased` was **not checked** (UNVERIFIED).
- **PAWS weights.** SetFit fine-tunes of the MiniLM body, exported with pooling and normalisation in one ONNX graph
  (CLAUDE.md, "From Kaggle weights to the app"; `encoder*.json`). These are **modified derivatives** of an
  Apache-2.0 work.
- **Tokenizer.** WordPiece, from the upstream model (Apache-2.0).
- **Training data.** Synthetic only, plus real validation and test data (CLAUDE.md "Training data rules").
  `datagen/` is outside this repo, so the audit cannot see how the synthetic data was generated (§9).
- **Distribution.** The desktop webview bundle copies all of `backend/assets/**` into `/agent-assets`. Phone builds
  exclude both encoders (`frontend/vite.config.ts:28-38`).
- **Upstream revision.** `encoder.json` / `encoder_v2.json` record the backbone name but **not the HF commit**
  (LOW).

#### M01 TaggerV2, M04 pref SVM, M05 chat SVM

PAWS-trained, with no third-party weights (a hashed-embedding CNN + BiGRU, and TF-IDF + LinearSVC). The training
script for TaggerV2 is not in this repo (`research/pipeline-investigation/MODEL_INVENTORY.md` §1). Their licence is
whatever PAWS chooses, and **PAWS has chosen none**: there is no LICENSE file at the repo root.

### 4.C Prompt Guard and Tool Guard

#### M06 prompt-guard-deberta-xsmall, M07 tool-guard-deberta-xsmall

- **What they are** (REPO):
  - `classifier.json` describes both as "TinyDeBERTa-6L-xsmall (distilled from microsoft/deberta-v3-base)", int8,
    a 512-token window with 128 overlap.
  - `config.json` describes `DebertaV2ForSequenceClassification`: 6 layers, hidden size 384, vocab 128,100. That is
    the DeBERTa-v3 vocabulary and the xsmall width, with half of xsmall's 12 layers.
  - The DeBERTa-v3 SentencePiece tokenizer (`spm.model`) ships in `models/<name>/`.
- **Upstream licences.** `microsoft/deberta-v3-xsmall` and `microsoft/deberta-v3-base` are both tagged
  `license: mit` ([xsmall](https://huggingface.co/microsoft/deberta-v3-xsmall),
  [base](https://huggingface.co/microsoft/deberta-v3-base), VERIFIED). Microsoft's DeBERTa code repo is MIT,
  "Copyright (c) Microsoft Corporation." ([LICENSE](https://github.com/microsoft/DeBERTa/blob/master/LICENSE),
  VERIFIED).
- **Provenance gap.** The script that produced the 6-layer TinyDeBERTa students, including how they were initialised
  (presumably from deberta-v3-xsmall layers), is **not in this repo**. `train_dual_guard.py` distils into TinyBERT,
  not TinyDeBERTa. Every candidate upstream is MIT, so this is a provenance gap (LOW), not a licence conflict.
- **Prompt Guard 2 was not used for training.** `train_guard_deberta.py:39` scores Llama Prompt Guard 2 only as a
  comparison baseline (`BASELINE`). Nothing in the repo trains on its outputs, so Llama's "derived model must start
  with Llama" clause is not triggered by anything visible here.
- **Distribution.**
  - Desktop bundle: the `backend/assets/models/<name>/` copies (`vite.config.ts:28-38`).
  - Android: `models/<name>/onnx/model.onnx` ships as a native library (`scripts/prepare-android.mjs:68-74`).
  - Also: the private GitHub release `PAWS@models-v1` (`models.ts:198`).

### 4.D Alignment and safety

#### M08 tinydeberta-align

Same family and the same licence position as M06 and M07 ("TinyDeBERTa-6L-v4.4" bundled, "v5.3" in `models/`;
trace format v2). The bundled `classifier.json` names no teacher. The licence lineage is the MIT DeBERTa-v3 family
via the shipped tokenizer and config. The exact teacher and initialisation are **UNKNOWN** (§9).

#### M09 / M10 guard-deberta-xsmall, align-deberta-xsmall (deprecated)

Fine-tunes of `microsoft/deberta-v3-xsmall@4b419818330868dff6a60ad3e6b1c730f8b8c0c6` (REPO: `classifier.json`
`source`). MIT upstream. They have been replaced in `paws.security.json` and are now distributed only through the
private release.

#### M26 TinyBERT General 4L 312D (training only)

- The HF card has **no licence metadata**: "YAML Metadata Warning: empty or missing yaml metadata in repo card".
  Its only citation is the TinyBERT paper ([card](https://huggingface.co/huawei-noah/TinyBERT_General_4L_312D),
  VERIFIED).
- It appears only in training experiments (`train_dual_guard.py:46`, `distill_alignment.py:56`). No shipped model
  derives from it: the shipped models have DeBERTa's 128,100-token vocabulary, while TinyBERT uses BERT's.
- **Licence UNKNOWN.** If a TinyBERT student is ever shipped, its licence must be cleared first.

#### M27 / M28 Llama Prompt Guard 2 22M / 86M (reference / baseline)

- Licence: the **Llama 4 Community License**, "Llama 4 Version Effective Date: April 5, 2025". Access is gated
  ([22M](https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-22M),
  [86M](https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M),
  [LICENSE](https://github.com/meta-llama/llama-models/blob/main/models/llama4/LICENSE), VERIFIED).
- The card says the 22M model is based on DeBERTa-xsmall and the 86M on mDeBERTa-base, "open-source, MIT-licensed
  models from Microsoft".
- PAWS does not distribute them. The terminal and security CLI docs tell the developer to accept Meta's licence
  themselves (`docs/security-cli.md:20`, `export_prompt_guard.py:4`).
- The Llama 4 licence carries the same redistribution, Notice, AUP and 700M-MAU terms as Llama 3.2 (§4.E).

### 4.E Local LLMs (optional downloads, node-llama-cpp)

All five are downloaded only when the user asks (Settings → Local models). Each is pinned to an HF commit and
SHA-256, and the file is deleted if it doesn't match (`backend/src/llm/local.ts:49-51,86`). **PAWS does not ship
these weights.** The runtime is node-llama-cpp 3.22.3 (MIT, from `package.json` in `node_modules`), which bundles
llama.cpp (MIT, UNVERIFIED in this audit).

#### M15 / M16 Llama 3.2 1B / 3B Instruct (bartowski Q4_K_M)

- **Licence.** "Llama 3.2 Community License (a custom, commercial license agreement)", version date
  September 25, 2024 ([card](https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct),
  [LICENSE](https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/LICENSE), VERIFIED). The bartowski
  mirrors are tagged `llama3.2` and were quantised with llama.cpp b3821 using an imatrix
  ([1B](https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF),
  [3B](https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF), VERIFIED).
- **Key terms** (LICENSE, VERIFIED):
  - **§1.b.i:** a distributor of the Materials, or of a product containing them, must "(A) provide a copy of this
    Agreement" and "(B) prominently display 'Built with Llama'". A model trained or fine-tuned with them must have
    "Llama" at the start of its name.
  - **§1.b.iii:** keep a "Notice" text file with "Llama 3.2 is licensed under the Llama 3.2 Community License,
    Copyright © Meta Platforms, Inc. All Rights Reserved."
  - **§1.b.iv:** the Acceptable Use Policy is incorporated by reference
    ([USE_POLICY.md](https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/USE_POLICY.md), VERIFIED).
  - **§2:** a licensee whose products had more than 700M monthly active users on the release date must ask Meta
    for a licence.
  - §7: California law.
- **EU clause.** The AUP withholds the §1(a) rights for **multimodal** Llama 3.2 models from EU-domiciled
  individuals and companies (USE_POLICY.md, VERIFIED). The 1B and 3B are text-only models (Meta's model card,
  UNVERIFIED in this audit), so the clause should not apply to them. Confirm in the legal review.
- **PAWS position.** The user downloads the files directly from bartowski's mirror. Meta's HF gate (licence
  acceptance) is bypassed, and PAWS does not show the licence or AUP before downloading (MEDIUM, §10). Whether
  offering the download in the UI counts as "distribution" under §1.b.i is **LEGAL REVIEW**.

#### M17 / M18 Qwen3 4B / 8B (official Qwen GGUF)

Tagged `license: apache-2.0`. The base models are `Qwen/Qwen3-4B-Base` and `Qwen/Qwen3-8B-Base`
([4B](https://huggingface.co/Qwen/Qwen3-4B-GGUF), [8B](https://huggingface.co/Qwen/Qwen3-8B-GGUF), VERIFIED). The
Qwen3 technical report states "all Qwen3 models are publicly accessible under Apache 2.0"
([arXiv:2505.09388](https://arxiv.org/abs/2505.09388), VERIFIED). The quantisation was made by Qwen itself.

#### M19 Mistral Nemo Instruct 2407 (bartowski Q4_K_M)

- Upstream: "Released under the Apache 2 License". It is an instruct fine-tune of `Mistral-Nemo-Base-2407`,
  "Trained jointly by Mistral AI and NVIDIA" ([card](https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407),
  VERIFIED).
- Mirror: tagged apache-2.0, quantised with llama.cpp b4014 and an imatrix
  ([mirror](https://huggingface.co/bartowski/Mistral-Nemo-Instruct-2407-GGUF), VERIFIED).
- No paper and no BibTeX: cite the model card.

### 4.F Remote LLMs (no weights held by PAWS)

PAWS never holds these weights, so weight-licence redistribution terms do not reach PAWS. Using them is governed by
the API provider's terms. **NEAR AI Cloud and OpenRouter terms were not reviewed** in this audit (INFORMATIONAL).
CLAUDE.md records that attestation does not measure the model workload, so **the exact weights and revision served
cannot be verified**.

- **M20 GLM-5.3-Flash.** `zai-org/GLM-5.3-Flash` is tagged `license: mit`: "320B total parameters and just 18B
  active parameters". Its citation is the GLM-5 technical report
  ([card](https://huggingface.co/zai-org/GLM-5.3-Flash), VERIFIED). NEAR AI's catalogue lists "GLM 5.3 Flash" from
  provider NEAR AI, tier "Private TEE" ([near.ai/models](https://near.ai/models), VERIFIED). OpenRouter lists
  `z-ai/glm-5.3-flash` with NEAR AI as one provider ([OpenRouter](https://openrouter.ai/z-ai/glm-5.3-flash),
  VERIFIED).
- **M21 Qwen3.6-35B-A3B-FP8.** Tagged `license: apache-2.0`. It is the FP8 quantisation (block size 128) of
  `Qwen/Qwen3.6-35B-A3B` ([card](https://huggingface.co/Qwen/Qwen3.6-35B-A3B-FP8), VERIFIED), listed on
  near.ai/models as "Qwen 3.6 35B A3B FP8".
- **M22 Qwen3-32B** (OpenRouter `qwen/qwen3-32b`, the default for `PAWS_OPENROUTER_MODEL`). Tagged
  `license: apache-2.0` ([card](https://huggingface.co/Qwen/Qwen3-32B), VERIFIED). Which upstream provider
  OpenRouter routes to is not controlled by PAWS.
- **M32 `qwen/qwen3.5-9b`** and **M33 "Qwen3 judge"** are stale references to removed judges. M32's licence was not
  checked (UNVERIFIED), and M33 has no model ID anywhere in the repo.

### 4.G Document OCR

#### M14 OCRia-nano-1

- **Licence.** "OCRia-nano-1 MODEL LICENSE", "Based on the AI Pubs Open RAIL-M License, Version 0.1, March 2, 2023
  … as modified below". Licensor: "LlamaIndex, Inc." HF metadata: `license: other`,
  `license_name: ocria-nano-1-license`. The LICENSE states that "The Licensed Code is not open-source software"
  ([card](https://huggingface.co/llamaindex/OCRia-nano-1),
  [LICENSE](https://huggingface.co/llamaindex/OCRia-nano-1/blob/main/LICENSE), VERIFIED).
- **Use restrictions** (Attachment A, VERIFIED). You may not use the Materials or Output:
  - (2a) "for any purpose if You (your employer, or the entity you are affiliated with) generated more than two
    million US Dollars ($2,000,000) in gross revenue in the prior year, except where Your Use is limited to personal
    use or Research Purposes";
  - (2b) likewise above $2,000,000 "in total equity or debt funding";
  - (2c) "to provide, or as part of, a Competing Service, whatever Your revenue or funding, except for Research
    Purposes". "Competing Service" means any product or service "that offers document parsing, optical character
    recognition, or extraction of text, tables, charts or fields from documents, and that competes with any product
    or service offered by Licensor or its affiliates, including LlamaParse and LlamaCloud";
  - (1a / 1b) breaking the law, or infringing IP.
- **"Research Purposes"** has three limbs: (i) non-commercial research, teaching and study, including at academic
  institutions; (ii) evaluation and benchmarking; (iii) internal R&D not used in a product or service.
- **Redistribution** (§4, VERIFIED):
  - (a) the use-based restrictions "MUST be included as an enforceable provision by You in any type of legal
    agreement … governing the use and/or distribution", with notice to downstream users;
  - (b) recipients get a copy of the licence;
  - (c) modified files are marked;
  - (d) notices are kept.
- **§7 Attribution:** credit to the Licensor, a link to the original model, a copy of the licence, and the changes
  identified, "must not suggest endorsement".
- **§8 Share-alike:** this licence applies to all copies and derivatives. Output may not be used to make a
  derivative (for example, by distillation) except for Research Purposes.
- **Termination:** none in general; the grants are "irrevocable", apart from a patent-litigation termination in §3.
  **Governing law: not stated.**
- **Attachment B:** the model "does not include third-party model weights". The training data comes from public
  datasets "under their own licenses" and is "not licensed under this License".
- **Code.** The vendored liteparse pipeline is Apache-2.0 (`github.com/run-llama/liteparse`, VERIFIED badge), and
  the LICENSE file confirms it is "not Licensed Code". tract is MIT or Apache-2.0.
- **PAWS position** (REPO):
  - Decision D14 (`docs/decisions/ocria-nano-ocr.md`) relies on "PAWS is a school project with no revenue or
    funding".
  - The release bundle ships the LICENSE file with `det`, `router` and `rec_latin` (`bundle-docreader.mjs:64`).
  - `docs/third-party-notices.md` names the licence and summarises it.
- **Open questions (LEGAL REVIEW):**
  - D14 does not address the "employer, or the entity you are affiliated with" test (team members' universities or
    employers).
  - Is a challenge submission with possible prizes inside "Research Purposes"?
  - PAWS extracts fields from invoices. Could that make it a "Competing Service" if it is ever offered as a product?
  - §4(a) requires an enforceable user agreement carrying Attachment A. PAWS has none.

### 4.Z Inference runtimes (licence separate from the weights)

| Runtime | Version (lockfile) | Licence | Source |
|---|---|---|---|
| onnxruntime-web | 1.31.1 (and 1.31.0-dev) | MIT | `node_modules/.pnpm/onnxruntime-web@1.31.1/.../package.json`; OCRia LICENSE Attachment B |
| onnxruntime-node | 1.30.0 | MIT | `package.json` in `node_modules` |
| @huggingface/transformers (transformers.js) | 4.3.2 | Apache-2.0 | `package.json` in `node_modules` |
| node-llama-cpp | 3.22.3 | MIT | `package.json` in `node_modules` |
| whisper.cpp | v1.8.3 (desktop), commit `19788774…` (Android) | MIT | [LICENSE](https://github.com/ggml-org/whisper.cpp/blob/master/LICENSE) |
| tract-onnx | 0.23 | MIT or Apache-2.0 | `docs/third-party-notices.md`; OCRia LICENSE Attachment B |

A runtime licence never covers the weights it runs.

---

## 5. Citations and BibTeX

The entries are copied from the model card or repository named above each one. Entries marked **UNVERIFIED** are
standard citations that were *not* found on a page fetched for this audit: check them before submission.

**DeBERTaV3** (M24, M25, base of M06–M10); source: [microsoft/deberta-v3-xsmall](https://huggingface.co/microsoft/deberta-v3-xsmall)

```bibtex
@misc{he2021debertav3,
      title={DeBERTaV3: Improving DeBERTa using ELECTRA-Style Pre-Training with Gradient-Disentangled Embedding Sharing},
      author={Pengcheng He and Jianfeng Gao and Weizhu Chen},
      year={2021},
      eprint={2111.09543},
      archivePrefix={arXiv},
      primaryClass={cs.CL}
}
@inproceedings{he2021deberta,
  title={DEBERTA: DECODING-ENHANCED BERT WITH DISENTANGLED ATTENTION},
  author={Pengcheng He and Xiaodong Liu and Jianfeng Gao and Weizhu Chen},
  booktitle={International Conference on Learning Representations},
  year={2021},
  url={https://openreview.net/forum?id=XPZIaotutsD}
}
```

**Whisper** (M11, M12, M29–M31); source: [openai/whisper-base](https://huggingface.co/openai/whisper-base)

```bibtex
@misc{radford2022whisper,
  doi = {10.48550/ARXIV.2212.04356},
  url = {https://arxiv.org/abs/2212.04356},
  author = {Radford, Alec and Kim, Jong Wook and Xu, Tao and Brockman, Greg and McLeavey, Christine and Sutskever, Ilya},
  title = {Robust Speech Recognition via Large-Scale Weak Supervision},
  publisher = {arXiv},
  year = {2022},
  copyright = {arXiv.org perpetual, non-exclusive license}
}
```

whisper.cpp has no formal paper. Cite <https://github.com/ggml-org/whisper.cpp> and
<https://huggingface.co/ggerganov/whisper.cpp>.

**OPUS-MT** (M13); source: [Helsinki-NLP/Opus-MT README](https://github.com/Helsinki-NLP/Opus-MT). Copied as given,
including the source's typo "Conferenec".

```bibtex
@article{tiedemann2023democratizing,
  title={Democratizing neural machine translation with {OPUS-MT}},
  author={Tiedemann, J{\"o}rg and Aulamo, Mikko and Bakshandaeva, Daria and Boggia, Michele and Gr{\"o}nroos, Stig-Arne and Nieminen, Tommi and Raganato, Alessandro and Scherrer, Yves and Vazquez, Raul and Virpioja, Sami},
  journal={Language Resources and Evaluation},
  number={58},
  pages={713--755},
  year={2023},
  publisher={Springer Nature},
  issn={1574-0218},
  doi={10.1007/s10579-023-09704-w}
}
@InProceedings{TiedemannThottingal:EAMT2020,
  author = {J{\"o}rg Tiedemann and Santhosh Thottingal},
  title = {{OPUS-MT} — {B}uilding open translation services for the {W}orld},
  booktitle = {Proceedings of the 22nd Annual Conferenec of the European Association for Machine Translation (EAMT)},
  year = {2020},
  address = {Lisbon, Portugal}
}
```

**OCRia-nano-1** (M14); source: [llamaindex/OCRia-nano-1](https://huggingface.co/llamaindex/OCRia-nano-1)

```bibtex
@misc{ocrianano1,
      title={OCRia-nano-1: Fast, Accurate CPU Parsing with 8.1M Parameters},
      author={Logan Markewich and Simon Suo},
      year={2026},
      eprint={2611.38018},
      archivePrefix={arXiv},
      primaryClass={cs.CV},
      url={https://arxiv.org/abs/2611.38018},
}
```

**Qwen3** (M17, M18, M22); source: [Qwen/Qwen3-4B-GGUF](https://huggingface.co/Qwen/Qwen3-4B-GGUF). arXiv lists An
Yang and 59 other authors ([arXiv:2505.09388](https://arxiv.org/abs/2505.09388)). Qwen's own BibTeX uses "Qwen Team".

```bibtex
@misc{qwen3technicalreport,
      title={Qwen3 Technical Report},
      author={Qwen Team},
      year={2025},
      eprint={2505.09388},
      archivePrefix={arXiv},
      primaryClass={cs.CL},
      url={https://arxiv.org/abs/2505.09388},
}
```

**Qwen3.6-35B-A3B** (M21); source: [Qwen/Qwen3.6-35B-A3B-FP8](https://huggingface.co/Qwen/Qwen3.6-35B-A3B-FP8)

```bibtex
@misc{qwen36_35b_a3b,
    title = {{Qwen3.6-35B-A3B}: Agentic Coding Power, Now Open to All},
    url = {https://qwen.ai/blog?id=qwen3.6-35b-a3b},
    author = {{Qwen Team}},
    month = {April},
    year = {2026}
}
```

**GLM-5 / GLM-5.3-Flash** (M20); source: [zai-org/GLM-5.3-Flash](https://huggingface.co/zai-org/GLM-5.3-Flash).
The card's author list has about 160 names. Copy the full list from the card; it is shortened here.

```bibtex
@misc{glm5team2026glm5vibecodingagentic,
      title={GLM-5: from Vibe Coding to Agentic Engineering},
      author={GLM-5-Team and Aohan Zeng and Xin Lv and Zhenyu Hou and others},
      year={2026},
      eprint={2602.15763},
      archivePrefix={arXiv},
      primaryClass={cs.LG},
      url={https://arxiv.org/abs/2602.15763},
}
```

**TinyBERT** (M26, training only); source: [huawei-noah/TinyBERT_General_4L_312D](https://huggingface.co/huawei-noah/TinyBERT_General_4L_312D)

```bibtex
@article{jiao2019tinybert,
  title={Tinybert: Distilling bert for natural language understanding},
  author={Jiao, Xiaoqi and Yin, Yichun and Shang, Lifeng and Jiang, Xin and Chen, Xiao and Li, Linlin and Wang, Fang and Liu, Qun},
  journal={arXiv preprint arXiv:1909.10351},
  year={2019}
}
```

**Models with no citation block on their card:** cite the card and repo.

- all-MiniLM-L6-v2 (M23): <https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2>. **UNVERIFIED** candidate
  papers, not on the card: Sentence-BERT (Reimers & Gurevych, EMNLP-IJCNLP 2019, arXiv:1908.10084), MiniLM (Wang
  et al., NeurIPS 2020, arXiv:2002.10957), and, for PAWS's fine-tuning method, SetFit (Tunstall et al.,
  arXiv:2209.11055).
- Llama 3.2 1B / 3B (M15, M16): <https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct>. The card gives no BibTeX.
  "The Llama 3 Herd of Models" (arXiv:2407.21783) is **UNVERIFIED** here.
- Mistral Nemo Instruct 2407 (M19): <https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407>; "The Mistral AI
  Team", no paper.
- Llama Prompt Guard 2 (M27, M28): the model cards; no BibTeX given.
- Opus-MT ONNX export: <https://huggingface.co/Xenova/opus-mt-es-en>.
- PAWS models (M01–M10): cite this repository. There is no paper.

---

## 6. Commercial use and redistribution

| Model(s) | Use in PAWS | Local inference | Commercial use | Modification | Bundle / redistribute | Licence must accompany | NOTICE / attribution | Derivative conditions |
|---|---|---|---|---|---|---|---|---|
| M23 → M02 / M03 (Apache-2.0) | yes | yes | permitted | permitted | permitted | **yes** (Apache §4a) | keep notices; mark changed files (§4b); NOTICE only if upstream has one (none seen) | none beyond §4 |
| M24 / M25 → M06–M10 (MIT) | yes | yes | permitted | permitted | permitted | MIT notice must be kept | copyright + permission notice | none |
| M11 / M12 Whisper (MIT; one HF card says Apache-2.0) | yes | yes | permitted | permitted | permitted (q8_0 is bundled) | MIT notice | "Copyright (c) 2022 OpenAI"; whisper.cpp "Copyright (c) 2023-2026 The ggml authors" | none |
| M13 Opus-MT (Apache-2.0 tag; README says CC-BY 4.0) | installable, unused | yes | permitted under either | permitted | not bundled today | Apache: yes; CC-BY: licence link | CC-BY needs attribution, if it applies | — |
| M14 OCRia-nano-1 | permitted **only** below the thresholds, or for personal use / Research Purposes | yes | **restricted** | permitted, with change notices | permitted, with conditions | **yes** (§4b), and Attachment A as an **enforceable term** on users (§4a) | credit LlamaIndex, link to the model, no endorsement (§7) | share-alike (§8); no distillation from Output except Research |
| M15 / M16 Llama 3.2 | permitted under the licence and AUP | yes | permitted up to the 700M-MAU clause, under the AUP | permitted | PAWS does not redistribute | if redistributed: the Agreement copy, "Built with Llama", the Notice file | as left | derived model names must start with "Llama" |
| M17 / M18 / M22 Qwen3, M21 Qwen3.6 (Apache-2.0) | yes | yes (M17 / M18) | permitted | permitted | PAWS does not redistribute | if redistributed | — | — |
| M19 Mistral Nemo (Apache-2.0) | yes | yes | permitted | permitted | PAWS does not redistribute | if redistributed | — | — |
| M20 GLM-5.3-Flash (MIT) | remote only | — | weights permitted; **API under NEAR terms (not reviewed)** | — | — | — | — | — |
| M26 TinyBERT | training only | — | **unclear: no licence stated** | unclear | do not ship without clearance | — | — | — |
| M27 / M28 Prompt Guard 2 (Llama 4) | developer-side evaluation only | yes | as Llama 3.2 (Llama 4 terms) | permitted | not redistributed | as Llama | as Llama | "Llama" name prefix |
| M01–M10 PAWS models | yes | yes | n/a | n/a | PAWS's choice | **PAWS has no licence**: outsiders have no grant | — | — |

**Legal requirements vs recommendations.** The cells above are the licences' own requirements. Everything in §7
and §10 marked "Recommended" is advice.

## 7. Attribution requirements

**Required, because PAWS distributes these today (bundled):**

1. **Microsoft DeBERTa-v3, MIT.** Derived weights and the DeBERTa-v3 tokenizer ship in the desktop bundle and the
   APK (M06–M08). The MIT copyright and permission notice must accompany them. **Missing** from
   `docs/third-party-notices.md`.
2. **sentence-transformers all-MiniLM-L6-v2, Apache-2.0.** Fine-tuned encoders and the tokenizer ship in the desktop
   bundle (M02, M03). Required: a copy of the Apache-2.0 licence, and a statement that the files were modified
   (fine-tuned and exported to ONNX). **Missing.**
3. **OpenAI Whisper and whisper.cpp, MIT** (Android). The q8_0 weights and the compiled whisper.cpp library ship in
   the APK. Both MIT notices are required. **Missing.**
4. **OCRia-nano-1** (desktop docreader bundle).
   - Present: the licence copy (bundled LICENSE), the source link and the credit (third-party-notices).
   - **Missing:** Attachment A as an enforceable term in a user agreement (§4a), and notice to users that the model
     is subject to §5.
5. **liteparse (Apache-2.0)** and **tract**. Already present in third-party-notices.
6. **transformers.js (Apache-2.0)** and **onnxruntime (MIT).** JavaScript runtimes bundled in the webview and
   sidecar. These are software notices, outside this register's model scope, but worth adding to the same file.

**Required only if PAWS ever redistributes them** (it doesn't today): the Llama 3.2 Agreement copy, "Built with
Llama" and the Notice file (M15, M16); Apache-2.0 licence copies for Qwen and Mistral (M17–M19).

**Recommended:**

- Show the model licence (and for Llama, the AUP) in the Local models dialog before download.
- Credit the remote models (GLM-5.3-Flash, Qwen3.6) in the README.
- Record Opus-MT's CC-BY 4.0 attribution in case that licence is the operative one.

## 8. Model integrity and provenance

| Model | SHA-256 pinned | Checked when | Upstream revision recorded | Source trusted | Modified / quantised |
|---|---|---|---|---|---|
| M01–M05 (intent assets) | in Git LFS (object id = SHA-256); parity fixtures are tied to the files | tests (`unpack-runtime` / parity) | n/a (PAWS); MiniLM base revision **not recorded** | PAWS | fine-tuned (M02 / M03) |
| M06–M08 bundled (`backend/assets/models/`) | yes (`models.ts:219-238`) | `models pull` (install), tests (`harnessModels.test.ts:248`) | n/a | PAWS | int8 quantised by PAWS |
| M06–M08 in `models/` (LFS-tracked) | **no: SHA-256 differs from the pins** (§8.1) | — | — | PAWS | int8 (newer iterations) |
| M09 / M10 | yes (`models.ts:209-218`) | `models pull` | base `deberta-v3-xsmall@4b419818…` | PAWS private release | fine-tuned |
| M11 Whisper F16 | yes (`speech/config.ts:49-50`) | after download only; **not at load** | **no**: URL is `resolve/main` (a branch) | whisper.cpp HF repo | converted to GGML by whisper.cpp |
| M12 Whisper q8_0 | yes (`build-phone-bridge.mjs:163-164`) | every Android build | **no** (`resolve/main`) | as M11 | 8-bit quantised by whisper.cpp |
| M13 Opus-MT | yes, per file | after download | yes (`eadfd7c6…`) | Xenova ONNX export (third party) of Helsinki-NLP | converted to ONNX by Xenova |
| M14 OCRia-nano-1 | yes, per file (`assets.json`) | download, Rust build and the helper's load check (`docreader/src/resources.rs`) | yes (`e11dd1bc…`) | LlamaIndex | none by PAWS |
| M15–M19 GGUF | yes (`localCatalog.ts`) | **before every load**; a mismatch is deleted (`local.ts:49-51,86`) | yes (commit-pinned URLs) | Qwen (official) / bartowski (community quantiser) | Q4_K_M (Qwen: official; others: bartowski, llama.cpp b3821 / b4014, imatrix) |
| M20–M22 remote | n/a | — | **not verifiable** | NEAR TEE (attested gateway / GPU, not the workload) / OpenRouter (unattested) | M21 is FP8 by Qwen |

### 8.1 Hash mismatch (verified on 2026-12-05)

`shasum -a 256` over the files, compared with `backend/cli/harness/models.ts`:

| File | SHA-256 (first 16 hex) | Matches pin? |
|---|---|---|
| `backend/assets/models/prompt-guard-deberta-xsmall/onnx/model.onnx` | `8d3050af32a6f664` | yes |
| `models/prompt-guard-deberta-xsmall/onnx/model.onnx` | `6d7c770b3675e663` | **no** |
| `backend/assets/models/tool-guard-deberta-xsmall/onnx/model.onnx` | `481a641c74588fcd` | yes |
| `models/tool-guard-deberta-xsmall/onnx/model.onnx` | `71740df4a9dbed38` | **no** |
| `backend/assets/models/tinydeberta-align/onnx/model.onnx` | `923016fe2ebf54cd` | yes |
| `models/tinydeberta-align/onnx/model.onnx` | `b254da6d5b973e4e` | **no** |

- The `models/` copies were updated in commit `fe7439da` ("prompt guard iter7, tool guard iter4, alignment v5.2")
  without updating the pins.
- The sidecar in a checkout loads `models/` (`MODELS_DIR`, `backend/cli/paws/context.ts:22`), and the Android build
  packages `models/` (`scripts/prepare-android.mjs:74`). Neither checks the hash at load.
- This is a provenance and integrity finding, not a licence one, and nothing was changed. **Which copy is the
  intended release is for the engineers to decide.**

### 8.2 Quantisation and attribution

- Quantising or converting a model makes a modified copy.
  - MIT: keep the notice.
  - Apache-2.0: §4(b) requires a notice that the files were modified.
  - Llama: quantised files are "Llama Materials" or derivatives, so the Llama terms apply in full.
  - OCRia: §4(c) change notices and §8 share-alike.
- No licence reviewed adds a quantisation-specific requirement beyond these.

## 9. Missing or unverified information

1. **PAWS's own licence:** none. There is no LICENSE file. M01–M10 have no grant to anyone outside the team.
2. **How the TinyDeBERTa models (M06–M08) were made:** the training and distillation script, the initialisation,
   and M08's teacher are not in the repo. `classifier.json` says "distilled from microsoft/deberta-v3-base" (M06,
   M07). M25 has no pinned revision.
3. **Synthetic training data:** `datagen/` is outside the repo. If any LLM generated that data, its terms (for
   example Llama's "Llama" name-prefix clause, or a provider's terms of service on using outputs to train models)
   could reach the PAWS models. **UNVERIFIED; ask the data owners.**
4. **Upstream dataset licences:** all-MiniLM-L6-v2 lists 21 datasets with no licences. DeBERTa-v3 says only
   "160GB data". OCRia defers to a technical report (not read).
5. **MiniLM chain:** the licence of `microsoft/MiniLM-L12-H384-uncased` is unverified.
6. **TinyBERT (M26):** no licence on the card.
7. **Whisper:** the licence tag disagrees between the HF `openai/whisper-base` card (Apache-2.0) and OpenAI's
   GitHub LICENSE / the whisper.cpp HF repo (MIT). No revision is pinned (`resolve/main`).
8. **Opus-MT:** the HF tag says Apache-2.0, the README says CC-BY 4.0, and the Xenova export states no licence.
9. **Remote models:** NEAR AI Cloud and OpenRouter terms of service not reviewed. The served weights cannot be
   verified. The Llama 4 AUP was not fetched.
10. **Stale references:** M32 (`qwen/qwen3.5-9b`, `docs/decisions-pending.md:15`, whose `apiJudge.ts` no longer
    exists) and M33 ("Qwen3 judge", no ID). Also `.claude/CLAUDE.md` still names "Llama Prompt Guard 2" and "a
    local alignment check (Qwen 3)" in its Stack section, and `docs/onnx-models.md` lists `models/prompt-guard-2-22m`,
    which is not on disk.
11. **Unverified citations** marked in §5 (Sentence-BERT, MiniLM, SetFit, Llama 3 Herd).

## 10. Licensing risks and recommended actions

| # | Severity | Finding | Evidence | Recommended action |
|---|---|---|---|---|
| R1 | **HIGH** | OCRia-nano-1 is bundled, but PAWS has no user agreement that carries Attachment A as an enforceable term or gives the §5 notice to users (§4a). | LICENSE §4(a), §5; `bundle-docreader.mjs:64`; no PAWS EULA or LICENSE | **LEGAL REVIEW.** Add an end-user licence or terms that incorporate Attachment A, or ship the document reader as a separately licensed component. |
| R2 | **HIGH** | OCRia eligibility rests on D14 ("no revenue or funding"). That does not cover the employer / affiliated-entity test, the status of a challenge entry with possible prizes, or whether invoice field extraction is a "Competing Service". | LICENSE Attachment A 2(a)–(c), def. 1(o); `docs/decisions/ocria-nano-ocr.md` | **LEGAL REVIEW** before any public release or commercial use. Keep the Tesseract fallback (`Ocr` trait) ready as an exit. |
| R3 | **MEDIUM** | MIT notices for Microsoft DeBERTa-v3 (derived weights and tokenizer) are missing, though the files are bundled on desktop and Android. | §4.C; `vite.config.ts:28-38`; `prepare-android.mjs:68-74` | Add them to the shipped third-party notices. |
| R4 | **MEDIUM** | The Apache-2.0 licence copy and a modification notice for the all-MiniLM-L6-v2 derivatives and tokenizer are missing. | §4.B | Add the licence and a "fine-tuned and exported to ONNX by PAWS" note. |
| R5 | **MEDIUM** | MIT notices for OpenAI Whisper and whisper.cpp are missing from the Android APK, which ships both. | `build-phone-bridge.mjs:160-178`; `prepare-android.mjs:55-64` | Add them; ship a notices file in the APK (`third-party-notices.md` is staged only into the desktop bundle). |
| R6 | **MEDIUM** | Llama 3.2 downloads bypass Meta's licence gate, and the UI shows neither the licence nor the AUP. Whether PAWS's download button is "distribution" is open. | `localCatalog.ts:29-53`; LICENSE §1.b | Show the licence and AUP and require acceptance before download. **LEGAL REVIEW** on whether "Built with Llama" applies. |
| R7 | **MEDIUM** | It is unknown which models generated the synthetic training data. | §9.3 | Record the generator models and their terms in each model's provenance. |
| R8 | **MEDIUM** (integrity) | The `models/` security weights loaded in a checkout and packaged for Android don't match the pins, and no hash is checked at load. | §8.1 | The engineers pick the release copy, then update the pins or the files. Consider checking the hash at load, as `local.ts` does. |
| R9 | **LOW** | PAWS has no LICENSE, so its own models (M01–M10) carry no licence. | repo root | Choose a licence before any open-source release. The repo stays private until then (rule 10). |
| R10 | **LOW** | Missing revisions: the all-MiniLM-L6-v2 base (M02 / M03), deberta-v3-base (M25), and the Whisper `resolve/main` URLs (M11 / M12). The SHA-256 pins still fix the Whisper bytes. | §8 | Record the HF commit ids. |
| R11 | **LOW** | Licence discrepancies at the source: Opus-MT (Apache-2.0 vs CC-BY 4.0), Whisper (MIT vs Apache-2.0 tag). | §4.A, §4.B | Attribute to satisfy both. Opus-MT is unused by voice: consider removing `models pull translator`. |
| R12 | **LOW** | TinyBERT (M26) has no stated licence. | card | Don't ship a TinyBERT-derived model without clearance. |
| R13 | **INFORMATIONAL** | NEAR AI Cloud and OpenRouter terms are not reviewed. The served model weights and revision cannot be attested. | §4.F | Review the provider terms; keep the limit stated in CLAUDE.md "Known limits". |
| R14 | **INFORMATIONAL** | Stale model references in docs (M32, M33, `docs/onnx-models.md`, the `.claude/CLAUDE.md` Stack section). | §9.10 | Update the docs. |

**Nothing found is CRITICAL.** No model's use or distribution by PAWS appears to be prohibited on the evidence. The
OCRia items are HIGH because the conditions are unmet or unproven, not because the use is shown to be forbidden.

### 10.1 Additional compliance files (recommended; not created)

- **`THIRD_PARTY_NOTICES.md`, or an extended `docs/third-party-notices.md`: needed.** The current file covers only
  the docreader. Add DeBERTa-v3 (MIT), all-MiniLM-L6-v2 (Apache-2.0), Whisper and whisper.cpp (MIT), the runtimes,
  and the models the user can download. It must also ship in the Android build, not only the desktop bundle
  (R3–R5).
- **Copies of upstream licences: needed** for every bundled third-party-derived model. Use `LICENSES/` with the
  Apache-2.0 text, the MIT texts with their copyright lines (Microsoft, OpenAI, ggml authors), and the OCRia-nano-1
  LICENSE (already bundled with the docreader). Apache-2.0 §4(a) and the MIT terms require them.
- **A NOTICE file: not strictly required today.** None of the Apache-2.0 upstreams reviewed shows a NOTICE file.
  The Llama "Notice" text file is required only if Llama weights are redistributed. Revisit if PAWS starts bundling
  any GGUF.
- **A model attribution section in the README: recommended.** It would credit the remote models (GLM-5.3-Flash,
  Qwen3.6), the optional local models, and the upstreams of the PAWS-trained models, linking to this register.
  The submission rules ask to "credit existing components" (`.claude/CLAUDE.md`, "The problem in brief").

## 11. Official sources and references

Licences and cards (all read on 2026-12-05):

- all-MiniLM-L6-v2: <https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2>; <https://huggingface.co/nreimers/MiniLM-L6-H384-uncased>
- DeBERTa-v3: <https://huggingface.co/microsoft/deberta-v3-xsmall>; <https://huggingface.co/microsoft/deberta-v3-base>; <https://github.com/microsoft/DeBERTa/blob/master/LICENSE>
- TinyBERT: <https://huggingface.co/huawei-noah/TinyBERT_General_4L_312D>
- Whisper: <https://github.com/openai/whisper/blob/main/LICENSE>; <https://github.com/openai/whisper/blob/main/model-card.md>; <https://huggingface.co/openai/whisper-base>; <https://huggingface.co/ggerganov/whisper.cpp>; <https://github.com/ggml-org/whisper.cpp/blob/master/LICENSE>
- Opus-MT: <https://huggingface.co/Helsinki-NLP/opus-mt-es-en>; <https://huggingface.co/Xenova/opus-mt-es-en>; <https://github.com/Helsinki-NLP/Opus-MT>
- OCRia-nano-1: <https://huggingface.co/llamaindex/OCRia-nano-1>; <https://huggingface.co/llamaindex/OCRia-nano-1/blob/main/LICENSE>; liteparse <https://github.com/run-llama/liteparse>
- Llama 3.2: <https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct>; <https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/LICENSE>; <https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/USE_POLICY.md>; <https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF>; <https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF>
- Llama 4 / Prompt Guard 2: <https://github.com/meta-llama/llama-models/blob/main/models/llama4/LICENSE>; <https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-22M>; <https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M>
- Qwen: <https://huggingface.co/Qwen/Qwen3-4B-GGUF>; <https://huggingface.co/Qwen/Qwen3-8B-GGUF>; <https://huggingface.co/Qwen/Qwen3-32B>; <https://huggingface.co/Qwen/Qwen3.6-35B-A3B-FP8>; <https://arxiv.org/abs/2505.09388>
- Mistral Nemo: <https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407>; <https://huggingface.co/bartowski/Mistral-Nemo-Instruct-2407-GGUF>
- GLM: <https://huggingface.co/zai-org/GLM-5.3-Flash>; <https://openrouter.ai/z-ai/glm-5.3-flash>
- NEAR AI Cloud catalogue: <https://docs.near.ai/cloud/models/> → <https://near.ai/models>
- Licence texts: Apache-2.0 <https://www.apache.org/licenses/LICENSE-2.0>; CC-BY 4.0 <https://creativecommons.org/licenses/by/4.0/>; Open RAIL-M <https://www.licenses.ai/>

## 12. Methodology and verification date

- **Repository** (read only, 2026-12-05):
  - `git ls-files` and `git lfs ls-files` for model formats (`.onnx`, `.gguf`, `.bin`, `.safetensors`, …).
  - A search of all tracked files for Hugging Face IDs, and for model and runtime names.
  - Reading every model pin and loader: `backend/src/llm/localCatalog.ts`, `backend/src/llm/local.ts`,
    `backend/src/speech/config.ts`, `backend/cli/harness/models.ts`, `backend/cli/paws/context.ts`,
    `backend/src/llm/openrouter.ts`, `backend/assets/config/{paws.security.json,encoder.json,encoder_v2.json,tagger_config_v2.json,pref_svm.json,chat_svm.json,complexity_head_v2.json}`,
    `backend/assets/models/*/{classifier,config}.json`, `models/*/{classifier,config}.json`,
    `frontend/src-tauri/docreader/assets.json`.
  - Packaging: `frontend/vite.config.ts`, `frontend/src-tauri/tauri.bundle.conf.json`,
    `frontend/src-tauri/src/embedded_node.rs`, `scripts/bundle-docreader.mjs`, `scripts/prepare-android.mjs`,
    `scripts/build-phone-bridge.mjs`, `scripts/build-whisper-android.mjs`, `scripts/bootstrap.mjs`,
    `scripts/bootstrap.sh`.
  - Training: `training/src/training/{train_guard_deberta,train_dual_guard,distill_alignment,export_prompt_guard,alignment_tinybert_dataset}.py`
    and the notebooks under `training/kaggle/`.
  - Docs: `docs/{onnx-models,local-models,third-party-notices,decisions-pending,voice-model-comparison}.md`,
    `docs/decisions/ocria-nano-ocr.md`, `research/pipeline-investigation/MODEL_INVENTORY.md`,
    `research/deberta-security-validation/results/2026-12-03/REPORT.md`.
  - Runtime licences from `package.json` files in `node_modules` and from the lockfiles.
  - SHA-256 of the weights computed locally with `shasum -a 256`.
- **Web** (2026-12-05): every model card, LICENSE file and policy listed in §11 was fetched and read. The quotes
  above come from those pages. Claims not confirmed this way are marked UNVERIFIED.
- **Not done:** no model files, hashes, configs or dependencies were changed, nothing was installed, and nothing was
  committed. The NEAR, OpenRouter and Llama 4 AUP terms were not read. No lawyer reviewed this register.
