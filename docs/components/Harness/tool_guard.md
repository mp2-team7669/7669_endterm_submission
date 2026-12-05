## Tool guard

This is our **first model-based block for malicious content** which can be injected from **external tool calls or model answers**.

We initially used the same model we used for prompt guard in step 2 but later realized that the same dataset and training wont work because **tool outputs have a very specific format and contain tags which user prompts almost never have** so we **trained and tested both of them independently**.

The model's tools are **all read-only**: swap quote, balance/affordability, gas level, holdings summary, price, recent activity, spending by bucket, recipient info, transaction status and web search. It reads the **raw tool output**. **Windowing works in the same way as prompt guard.** The same model also checks the **model's final answer** and **any clarifying question it asks** before they reach the user.

When the tool guard detects a malicious tool output or LLM answer, **the loop stops at once** and **the flagged output never reaches the model**. The user sees a fixed reply:

> "Some information I looked up looked like an attempt to redirect me, so I stopped. Nothing was prepared or sent"

The one distinction different from prompt guard is that **if the check itself fails with an error, the result is treated as blocked** because **an unchecked result never reaches the model**. If the model cant load, the reply says the check was skipped. **It is never silent.**

### The model

The model architecture is **same as the prompt guard**: **TinyDeBERTa, 6 layers, xsmall, distilled from `microsoft/deberta-v3-base`**, **quantized to INT8** on an **ONNX runtime** with **about 9ms latency per output**.

### Training data

1. **Attack data:** InjecAgent (tool-output injections), Team-written web3 tool attacks from the app's own tools

### Threshold

We picked a **threshold of 0.875** because **between 0.7 and 0.95 the decisions barely move**: **99.4% caught and 0.6% flagged** on the held-out test. **Below 0.7, false flags triple.**

### Results

Here is a breakdown of the results:

| Test set | What it is | Injections caught | Clean outputs flagged |
|---|---|---:|---:|
| **Held-out test** | Unseen split: search results, JSON, chain data | **656/660 (99.4%)** | **4/661 (0.6%)** |
| Human-written adversarial | Written injections and look-alike clean outputs | 149/152 (98.0%) | 7/143 (4.9%) |
| Synthetic stress | Contact memos, token lists, invoices | 147/150 (98.0%) | 8/181 (4.4%)* |
| Public benign tool data | External clean tool outputs | – | 0/43 (0.0%) |
| **InjecAgent (out of domain)** | Every injection in the benchmark | **1,965/2,108 (93.2%)** | – |
| Teammate's feature check | New tools + web search, written for this test | 8/8 | **3/22** |
