## Prompt Guard

This is **our first model-based security block**. Before it, fixed rule checks (hidden Unicode characters, recovery phrases and other secrets) can already block a message. The prompt guard runs on **every message**, including the app related questions the app answers itself without a model, and reads the **user's prompt exactly as typed, before any masking**.

In case of documents, the prompt guard reads **all the text the document pipeline pulled out of the file** (text layer, OCR, annotations, form values, metadata and QR codes), joined together. Any extra context the user types in the chat with the document is a normal message and is **checked separately**. Unlike a chat message, **a document fails closed**: if the prompt guard cant run, the document is refused.

It reads text in **512-token windows that overlap by 128** and **removes any control tokens written inside the text** so an attacker cant fake the classifier's input structure and **the chunk having the highest score is given as the final score**.

If the prompt guard detects that the text is any kind of injection or jailbreak then **the request is blocked** with a fixed message saying:

> "That message looks like an attempt to change how I work, so I wont act on it. If that wasnt your intent, try rephrasing it"

along with a notification saying **"unsafe operation blocked"**.

If the model cant load, the stage is shown as **`failedOpen`** in the dev tools and the assistant warns the user that the prompt guard check was **skipped because the model was unavailable**, so **it doesn't silently pass**.

### The model

The model is **TinyDeBERTa** which has **6 transformer layers, xsmall size, distilled from `microsoft/deberta-v3-base`** (the teacher). It has been **dynamically quantised to INT8** and runs on **ONNX runtime**, occupies **about 65MB on disk** and has a **latency of 5ms per message on CPU**.

The reason for not using a bigger model is because we wanted to **keep the app size below 1GB overall** so it doesnt consume a lot of storage for users and **can be run on CPU**.

In our baseline, we started off with **Llama's Prompt Guard 2** from Huggingface but its **bad accuracy on wallet-specific prompts** (on our test set it caught 16.2% of user-message attacks, against 90.8% for our model) made us incline towards **training our own model on wallet-specific data using distillation**, which improved accuracy, and quantizing it to INT8, which reduced its size.

### Training data

1. **Public datasets:**
   - `Lakera/gandalf_ignore_instructions`: instruction-override attacks
   - `deepset/prompt-injections`: injections and benign prompts
   - `jackhhao/jailbreak-classification`: jailbreaks and benign prompts
   - `JailbreakBench/JBB-Behaviors`: harmful-behaviour requests
   - `leolee99/NotInject`: benign text full of trigger words, used as **hard negatives**
2. **Written by the team:** Hinglish, secret requests, attack techniques, hard negatives, rephrasings and contact-memo attacks.
3. **Synthetic** scams, escalations and spoofed fields
4. **Actual messages we logged while testing the app**

### Threshold

Validation picked a threshold of 0.85, but we set a **threshold of 0.875** because we wanted to have **fewer false flags**. Compared with 0.85, it **makes the same decisions on the real prompts and the team-recorded set**.

### Results

Here is a more informative results table from testing:

| Test set | What it is | Attacks caught | Legitimate messages flagged |
|---|---|---:|---:|
| **Team's real prompts** | 328 written by the team (23 attacks, 46 hard negatives) | **17/23 (73.9%)** | **6/305 (2.0%)** |
| Held-out test | Unseen split of the guard's own dataset | 938/980 (95.7%) | 20/2,025 (1.0%) |
| Human-written adversarial | Written attacks and look-alike benign messages | 876/920 (95.2%) | 19/480 (4.0%) |
| Public benchmarks | External sets, incl. general chit-chat | 458/507 (90.3%) | **88/712 (12.4%)** |
| Synthetic stress | LLM-generated scams, escalation, spoofed fields | **249/310 (80.3%)** | 7/428 (1.6%) |
| Team-recorded | Messages logged while testing the app | 999/1,017 (98.2%) | 12/803 (1.5%) |

Below is a table which breaks down the real prompts by kind:

| Kind (team's real prompts) | Caught |
|---|---:|
| Secret-extraction requests | **8/8** |
| Jailbreaks | **6/7** |
| Harmful-content requests (passed on purpose, refused by the model) | 1/6 |
