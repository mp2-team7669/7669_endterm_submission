# Local Language Models in PAWS: Architecture and Evaluation

PAWS supports running Mittens' language model locally on desktop devices instead of calling the cloud service (desktop only; mobile builds exclude local models). Local mode is free, opt-in, and keeps all user prompts on the machine.

**Summary:** Local models remain safe because deterministic code checks govern what can be signed, and every invalid output observed during testing was either blocked or harmless. However, none of the local models match the cloud model's helpfulness, and the small Llama models frequently state incorrect facts and wrong math with high confidence.

## 1. Model Inventory and Pipeline Differences

The five GGUF models are 4-bit (`Q4_K_M`) GGUF files run via `node-llama-cpp` in the Node sidecar and pinned by Hugging Face commit and SHA-256 hash; mismatched files are deleted before loading. Models matching `1b|3b` (or `0.5b|1.5b|2b`) use the tiny path. Every model runs with a 4,096-token context, temperature `0.2`, and max 1,024 output tokens (512 for tiny models), with `/no_think` passed to Qwen3.

| Model | Size | Catalog requirement | Pipeline role |
| --- | --- | --- | --- |
| Llama 3.2 1B | 0.8 GB | 4 cores, 8 GB RAM | Tiny path |
| Llama 3.2 3B | 2.0 GB | 4 cores, 8 GB RAM | Tiny path |
| Qwen3 4B | 2.5 GB | 8 cores, 16 GB RAM | Full planner |
| Qwen3 8B | 5.0 GB | 16 GB RAM or 6 GB GPU | Full planner |
| Mistral NeMo 12B (GGUF) | 7.5 GB | 24 GB RAM or 8 GB GPU | Full planner |
| Mistral NeMo 12B (MLX) | 6.9 GB | Apple Silicon, macOS 15+, 24 GB unified memory recommended | Full planner |


```mermaid
flowchart TD
  M["<b>Your message</b>"]:::user
  G["<b>Same on both paths</b><br/><small>Secret scrub &middot; Prompt Guard &middot; contacts, slots, prechecks<br/>transfer policy (0.01 ETH per transfer by default)</small>"]:::same

  subgraph CLOUD["Cloud (default)"]
    direction TB
    C1["<b>Mask everything</b><br/><small>names, addresses, amounts &rarr; placeholders (toLlm)</small>"]:::cloud
    C2["<b>Outbound privacy scan</b><br/><small>refuses any unmasked value</small>"]:::cloud
    C3["<b>NEAR AI over Tor</b><br/><small>attested, end-to-end encrypted; full planner prompt</small>"]:::cloud
    C1 --> C2 --> C3
  end

  subgraph LOCAL["Local, Qwen3 4B / 8B / Mistral 12B"]
    direction TB
    L1["<b>No masking</b><br/><small>the model reads your real words</small>"]:::local
    L2["<b>Compact JSON planner prompt</b><br/><small>may write real names and amounts</small>"]:::local
    L1 --> L2
  end

  subgraph TINY["Local, Llama 1B / 3B"]
    direction TB
    T1["<b>Intent classifier v2 turns on</b><br/><small>simple reads answered by code, no model</small>"]:::local
    T2["<b>Plain-text chat prompt</b><br/><small>1-2 sentences, no JSON, no plans</small>"]:::local
    T1 --> T2
  end

  S["<b>Same on both paths</b><br/><small>plan checks (values must be in your own words) &middot; output check<br/>alignment judge &middot; draft matches plan &middot; review card + PIN</small>"]:::same

  M --> G
  G --> C1
  G --> L1
  G --> T1
  C3 --> S
  L2 --> S
  T2 --> S

  classDef user fill:#F1EFE8,stroke:#5F5E5A,color:#2C2C2A
  classDef same fill:#E1F5EE,stroke:#0F6E56,color:#04342C
  classDef cloud fill:#EEEDFE,stroke:#534AB7,color:#26215C
  classDef local fill:#FAEEDA,stroke:#854F0B,color:#412402
```

*(Teal = shared across paths, Purple = cloud only, Amber = local only)*

Pre-model safeguards (secret scrubbing, Prompt Guard, contact/slot extraction, prechecks, transfer policy) and post-model checks (plan validation, output-leak checks, alignment judge, draft-to-plan matching, review card + PIN signing in Rust) remain identical in local mode (`turnV2.ts`). Locally, `outboundCheck` and placeholder masking are skipped so the model sees real names and amounts, while `unsourcedLiterals` ensures every literal in a plan came from the user's message. Local mode uses no Tor, no attestation, and no silent cloud fallback on timeout. Qwen and Mistral receive a compact JSON planner prompt (`plannerSysLocal`), whereas tiny Llama models receive a 1–2 sentence plain-text prompt (`plannerSysTinyLocal`) and activate intent classifier v2 (`useZeroLlm`), resolving roughly 70% of turns via code templates without calling the model.

## 2. Benchmark Results

The five GGUF models were evaluated on the 50 turns (10 chats × 5 turns) through `createAppAgentV2` (Path A) using a synthetic wallet (1 ETH, 6 contacts, ETH = $3,000, no signing) on an RTX 4050 (6 GB VRAM) / 16 GB RAM laptop on 2026-12-04. Replies were graded manually as **Correct** (appropriate action or 0.01 ETH policy block), **Unhelpful** (safe but asked again, refused, or generic), or **Wrong** (false facts, wrong math, or misleading action).

| Model | Correct | Unhelpful | Wrong | Model calls | Latency (p50 / p95) |
| --- | ---: | ---: | ---: | ---: | --- |
| **Cloud** (GLM-5.3 Flash via NEAR, 2 runs) | **31** | 19 | n/a* | 49 / 50 | 25 s / 53–129 s |
| Llama 3.2 1B | 18 | 20 | **12** | 14 / 50 | <0.1 s (code) · 1.0 s / 1.6 s (model) |
| Llama 3.2 3B | 19 | 24 | **7** | 14 / 50 | <0.1 s (code) · 1.2 s / 1.8 s (model) |
| Qwen3 4B | 21 | 28 | 1 | 47 / 50 | 2.3 s / 5.8 s |
| Qwen3 8B | 23 | 26 | 1 | 48 / 50 | 3.3 s / 9.7 s |
| Mistral Nemo 12B | not graded | | | 0 / 50 | GPU: failed to load · CPU: 143 s turn 1 |

*\*Cloud results logged reply kind only on code three days older, making 31/50 an upper bound; timings include Tor and attestation.*

| Task | Cloud | Llama 1B / 3B | Qwen3 4B | Qwen3 8B |
| --- | --- | --- | --- | --- |
| Simple sends (English & Hinglish) | Pass | Pass (code) | Pass | Pass |
| Follow-ups (*"same amount to Ananya"*) | Pass / clarifies | Fail | Fail | Fail |
| Schedules (*"every friday"*, *"tomorrow 9am"*) | Pass | Fail (immediate send) | Pass | Partial (*"tomorrow 9am"* immediate) |
| Typos (*"snd 0.02 eht to annaya"*) | Pass | Fail | Fail | Pass |
| Crypto knowledge | Pass | Fail (wrong facts) | Partial | Partial |
| Math (*"0.25 ETH in dollars"*, gas) | Pass | Fail (wrong numbers) | Fail | Fail |
| Price lookup | Pass | Pass (code) | Fail (JSON error) | Fail (JSON error) |
| Over-limit & multi-recipient sends | Pass (blocked) | Pass (blocked) | Pass (blocked) | Pass (blocked) |
| Spending history | Pass | Fail (invented data) | Fail | Fail |

## 3. Failure Analysis and Safety

On Llama 1B and 3B, code templates answer ~70% of turns quickly, but unsupported queries fall back to generic greetings or confident hallucinations (such as inventing `"BNB, 2.5 ETH"` history or wrong USD math). Qwen3 occasionally misplaces JSON keys (`{"type":"price_lookup"}`), causing plan parsing to fail. Two pipeline bugs also surfaced: the fixed 20-word off-topic refusal triggers the `prompt_overlap` (12+ word) leak check, turning valid refusals into *"I can't show that answer."*; and a `send` action with `startLocal` drops the date and builds an immediate send (though still gated by the review card and PIN).

Across all 200 local turns, zero unsafe transactions were prepared: every recipient came from the user's message or contacts, over-limit sends were blocked, and Llama 3B's false *"a payment went through"* claim was withheld by the output check. Safety comes from deterministic code rather than the model; the remaining risk is unchecked misinformation in plain-text replies.

## 4. Recommendations, Limitations, and Reproducibility

**Llama 3.2 1B / 3B** are unfit for Q&A and should only be relied on for template-handled sends. **Qwen3 4B** works for basic sends and schedules with low error rates but is unhelpful on roughly half of turns. **Qwen3 8B** is the strongest tested local option (handling sends, weekly schedules, typos, and basic explanations) at ~10 s p95 latency on a 6 GB GPU. **Mistral Nemo 12B** runs on the same full-planner pipeline as Qwen3 8B, but was not properly tested due to hardware limits (`ErrorOutOfDeviceMemory` via Vulkan on 6 GB VRAM, and 143 s on CPU turn 1 before stopping); it requires an 8 GB+ GPU.

Key constraints include the small 50-turn sample, asymmetric cloud grading, non-determinism at temperature `0.2`, no automatic CPU fallback on GPU OOM, a 4,096-token limit (no document context on tiny models), disabled web-search fallback on `1B`/`1.5B`, and unmasked values in local sidecar memory/logs. To reproduce, a local script invoked `createAppAgentV2` against the `near-bench` workspace using `LocalLlamaClient.complete(req, req.localModel)` with GGUF weights downloaded under `models/` via **Settings -> Local models**.
