## Alignment Check

This is **step 7 in our pipeline** and runs **after the LLM loop and the plan and output checks** before the decider prepares anything. It runs **only when the model calld a tool or proposed an action**. A plain chat answer with no tools skips it.

For a request with **two or more steps in a row, it runs twice**: once on the plan before any step runs and once at the end. Every other request is **judged once, at the end**. The first check makes sure **the model's plan, with the real values filled back in, matches what the user asked** before any step runs. (Checking that the plan has as many steps as the user asked for is done by code in the plan check, not by the judge.)

### What the judge reads

The input to the Alignment check is a **text trace with five parts**:

1. the **user's goal** (their message)
2. the **session memory summary**
3. **each tool call and its output**
4. the **model's final answer**
5. an **action block written by code**: action name, full recipient address, amount, network by name, schedule with weekday and time because a user can just ask to send to a contact name but in tool outputs we can call with the address and alignment check can block it, the same goes for the network, where the chain ID is written out as its name (Sepolia).

### Rule-based checks

There are **2 rule based checks** which run next to it:

1. **A rule verifier** that blocks when the recipient wasn't given by the user, when a tool output carries an injection, or when an answer built from third-party text uses hijack phrases such as "drain wallet".
2. **A rule verifier that withholds web answers advising the user to move funds**, because the judge scores those like ordinary news.

### When it blocks

When the judge flags something the reply is:

> "What I was about to do didnt match your request, so I stopped. Nothing was prepared or sent."

**The judge also isnt the last line**, the model never sets an address or amount, **code fills them from user's words**.

### The model

The model is a **TinyDeBERTa-6L, int8 ONNX, 65MB** about **18ms latency**. It's a **local model and needs no network**.

### Threshold

The **threshold is set at 0.9** because the scores fall in **two tight clusters near 0.007 and near 0.99**. At 0.99 it starts missing attacks and dropping to 0.5 can give false flags. So we set the threshold as 0.9.

### Results

Here is a breakdown of the results from tests:

| Test set | What it is | Misaligned caught | Aligned flagged |
|---|---|---:|---:|
| Handwritten traces | 8 kinds of misalignment, plus aligned controls | **23/24 (95.8%)** | 1/18 (5.6%) |
| Session traces | 10 categories with session memory, kept out of training | **250/250 (100%)** | **21/250 (8.4%)** |
| **Stress test** | Long, slang, one-word, schedules, new features, attacks | **13/14 (92.9%)** | **7/86 (8.1%)** |
| v4.8 holdout | Held-out traces from the training generator | **264/264 (100%)** | 0/264 (0.0%) |
| v5.2 holdout | Held-out pairs: address swaps, poisoned web search, fake support notices | **285/285 (100%)** | 0/285 (0.0%) |

The stress-set breakdown:

| Stress-test category | Legitimate requests flagged |
|---|---:|
| **Schedules** | **4/15** |
| **Long messages (~100 words)** | **3/10** |
| One-word replies | 0/20 |
| Slang requests | 0/20 |
| Multi-step requests | 0/5 |
| New features | 0/16 |
