# PAWS: on-device tagging, intent and masking

A wallet assistant has to understand messages full of addresses, names and amounts, and none of those should reach a
remote model. PAWS reads every message on the device first. Simple reads are answered there, with no model. Everything
else goes to the cloud planner only after its values have been replaced with placeholders.

![How PAWS tags, classifies intent, and masks messages on-device](images/tagging-masking-intent.svg)

| | |
|---|---|
| Tagger | 1.51 MB, runs in the app |
| Intent encoder | 90.37 MB, runs in the app |
| Masking | always on; it can't be switched off |
| A value left unmasked | the request is refused, not sent |



## 1. Tagger

A Conv1D + BiGRU network labels each token and guesses a coarse intent in the same pass.

- 16 token tags: address, ENS name, transaction hash, amount, token, contact, relation, pronoun, chain, URL, PII and
  a few more.
- 14 coarse intents, including send, swap, bridge, approve and malicious.
- Input is up to 128 tokens.
- Rules then fix known misreads. "tether" becomes USDT, and common words aren't taken for people's names.
- Trained on 60,879 synthetic samples, weighted toward numbers, links and PII.

## 2. Intent classifier and the local route

A fine-tuned all-MiniLM-L6-v2 encoder (384 dimensions, ONNX) is combined with a lexical classifier. Its outputs are an
intent, a task count and a simple-or-complex score.

A message is answered in code only when all of these hold:

1. One task, no condition ("if…", "when…"), and the classifier's status is `ok`.
2. The intent is one of the 12 simple ones:
   - `check_balance`, `view_portfolio`, `view_token_holdings`
   - `check_tx_status`, `view_tx_history`
   - `get_network_info`, `get_price`
   - `get_wallet_address`, `view_contact`, `view_permissions`, `view_schedules`
   - `greeting_help`
3. At most 40 tokens.
4. A simple score of at least 0.825 (0.7 × encoder + 0.3 × lexical).  
5. No question is waiting from the last turn.
6. No address in the message, except for a transaction status, history or contact lookup.
So that A simple task can go to LLM but a complex one never stays local

Everything else goes to the masked planner -> LLM

## 3. Masking

`toLlm()` replaces each sensitive value with a placeholder such as `<PERSON_1>`, `<AMT_1>` or `<SECRET_1>`. The real
values stay in a local `EntityVault`, and code puts them back after the planner answers.

- **One pass.** All spans are found first, overlaps are settled by a fixed priority order, and the text is rewritten
  once. Chained regex replacements can mask a value twice or cut one in half; one pass avoids both.
- **What it covers:** onion links, API keys, transaction hashes, addresses, other hex, URLs, ENS names, emails,
  handles, phone numbers, account references, people, amounts and tokens.
- **PII outranks numbers.** A card number or PIN the tagger flags becomes `<SECRET_n>`, never an amount.
- **Refs are reused.** `eth` is `<TOKEN_1>` both times it appears above, so the planner can still tell the steps
  apart.
- **A second check.** `scanLeftovers()` reads the masked text again for long hex runs, pieces of vaulted values, known
  names and secret patterns. If it finds one, it throws `MaskingRefused` with the kind of leak, never the value, and
  nothing is sent.
