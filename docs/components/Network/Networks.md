# NEARAI connection 

## Overview
Connects to NEAR AI using a joint TLS session (Routstr-confidential {add attribute here}) with our deployed node and paid for using ZK-API setup {Attribute} on Sepolia testnet.

## Design choices

### ZKAPI and Routstr-Confidential
Unlike openrouter, which ZKAPI is designed for, NEARAi does not allow you to mint ephemeral API keys from one master API key set with different budgets. 
Which meant that using standard methods, either the server had to hand over this master API to the user who could easily use above their limit
Or, the more standard method used where the user passes their prompt to the server from where the actual API request is made. This ofcourse is a grave breach of privacy and we found that to be unacceptable for this PS.
The solution to the problem was **Routstr-confidential** which allows us to create a joint TLS session with NEAR AI wherin the node provides the key, and the user provides the prompt and neither get access to each others information. The final output from the LLM also comes back in an encrypted form that only the user can read but the node can still meter tokens. This allows us to charge the user a fair amount without knowing the actual output. 

### Trusted Execution Enviornment (TEE)

### Checks
- **Freshness:** every quote and GPU report carries our fresh 32-byte nonce, so a recorded report fails.
- **Genuine hardware:** each TDX quote chains to our copy of Intel's root (DCAP, collateral from Intel only), with TCB `UpToDate`. Each GPU report chains to NVIDIA's root.
- **Binding:** `report_data` = SHA-256(key ‖ TLS fingerprint) ‖ nonce, debug mode off, MRCONFIGID = hash of the compose file, and RTMR3 replays from the event log.
- **Pins:** the measured OS, app, KMS, compose and GPU firmware equal the reviewed values below.
- **OHTTP key config:** signed by the attested gateway key.

#### Pins

| What is pinned | Applies to | Read from | What it pins down | Why |
|---|---|---|---|---|
| MRTD | gateway, model | the DCAP-verified TDX quote | the VM firmware (TDVF) | a VM booted from other firmware fails |
| RTMR0 | gateway, model | the verified quote | firmware configuration, ACPI tables, VM shape (gateway 4 CPU / 8 GB, model 64 CPU / 2 TB) | catches a differently configured or sized VM |
| RTMR1, RTMR2 | gateway, model | the verified quote | kernel, initrd, kernel command line (the dstack OS) | only the reviewed OS can be running, so the events it writes into RTMR3 can be trusted |
| `os-image-hash` | gateway, model | boot section of RTMR3 (up to `system-ready`) | which dstack OS image | the same OS release we reviewed |
| `app-id` | gateway, model | boot section of RTMR3 | which NEAR app contract the VM belongs to | rules out a genuine TEE running **someone else's app** |
| `mr-kms`, `key-provider` | shared | boot section of RTMR3 | the VM got its keys from NEAR's KMS | NEAR's code under another KMS (with keys someone else controls) fails |
| compose template hash | gateway, model | the verified `app_compose` (MRCONFIGID = its SHA-256), with per-host values replaced by placeholders | the exact containers, by image digest, plus commands, mounts, networks and allowed env keys | a gateway running anything but the pinned `cloud-api` fails, and so does a model host with another launcher. Only `INSTANCE_LABEL`, `MONITORING_OTLP_ENDPOINT` (NEAR's two telemetry hosts) and `name` (`dstack-nvidia-0.5.N`) may vary, each once, matching a strict rule |
| GPU architecture | each GPU | the GPU's evidence | `HOPPER` (H100) | refuses unexpected hardware |
| GPU driver version | each GPU | the GPU's signed SPDM report | `595.58.03` | the driver NVIDIA's reference values (RIM) cover |
| GPU vBIOS version | each GPU | the GPU's signed SPDM report | `96.00.cf.00.02` | the vBIOS NVIDIA's RIM covers |
| GPU measurements (34 indices) | each GPU | the GPU's signed SPDM report | firmware and configuration measurements | each value equals one of NVIDIA's reference values from the driver and vBIOS RIMs (fetched over Tor, reviewed), not copied from the live GPUs |

#### Trust anchors (fixed in code)

| Anchor | Where | What it is | Why it's pinned |
|---|---|---|---|
| Intel SGX Root CA | `llm/dcap.ts` (`INTEL_ROOT_CA_DER`), SHA-256 `44a0196b…74d3`, checked by a test | the root of every TDX quote's signature chain | our own copy, not the one bundled in `@phala/dcap-qvl`, so a library update can't change what we trust |
| Intel collateral hosts | `llm/dcap.ts` (`INTEL_HOSTS`) | `api.` / `certificates.trustedservices.intel.com` only, over Tor | a second source (for example a cache) could replay older collateral that Intel did sign and that hasn't expired, hiding a TCB recovery or a revocation |
| Accepted TCB status | `attestation.acceptedTcb` (default `UpToDate`) | the patch level a CPU's firmware and TDX module must have | refuses machines with known TEE vulnerabilities |
| NVIDIA Device Identity CA | `llm/gpu.ts`, from `NVIDIA/nvtrust` @ `78e7aa5` | the root of every GPU's certificate chain | proves a GPU is genuine NVIDIA hardware |
| Routstr node key | `PAWS_ROUTSTR_PUBKEY` (from the operator out of band, never fetched from the node) | the node's Schnorr key | the node's offer and receipts must be signed by it, so a fake node can't set prices or forge usage |

the pins prove what booted, not what runs later. The model workload is deployed at runtime, and NEAR's KMS gives keys to any device {Refer failure analysis}


#### Attested keys

**Gateway key.** We send NEAR one attestation request with a fresh random nonce. The gateway's TDX quote binds its ed25519 key (`signing_address`) and our nonce in `report_data`, so the key comes from inside a genuine, pinned TEE. We use it to check the gateway's signature on its OHTTP key config. Our own-key route then encrypts every whole request (path, headers including the API key, body) to that config. Only the attested gateway can open them, so no relay, Tor exit or impostor gateway can read or change them.

**Model key.** It comes from the same request: every model instance's quote binds the same ed25519 key (`signing_address`), and it must equal the key the model advertises for encryption (`signing_public_key`). Each message is encrypted to it (NEAR E2EE v2), so only the attested model TEE can read the prompt, not the node, the gateway or anyone on the path. Each reply's signature must verify with this key (never with the key the signature response names), so nothing between us and the model can forge a reply.

**Gateway TLS fingerprint.** The gateway's quote binds `SHA-256(key ‖ tls_cert_fingerprint) ‖ nonce` (requested with `include_tls_fingerprint=true`). That makes the SHA-256 of the gateway's TLS public key attested too, not just served. On the Routstr route the 2PC-TLS driver gets it as `--tls-pin` and refuses the session before sending a request byte unless NEAR's TLS key matches. A mismatch triggers one fresh attestation; a second mismatch is `tampered`, with no fallback. So the node, which co-holds the TLS session to add the shared NEAR key, can't put its own TLS endpoint in place and read the request: the TLS session ends inside the attested gateway.



## Information Flow
**Claim:** every dependency should learn at most one detail about the user, which is useless without a way to link it to something else.

All connections go over Tor unless marked otherwise, so in almost every case the user's IP is hidden.


- **1 Deposit:** Rust puts a note commitment and ETH in the Sepolia vault; the indexer adds it to the public note tree, and the client waits until the tree has it.
- **2 Pin checks:** Rust checks the chain id, the vault and adapter code, and that the vault and serverd name the same state signing key. It pays only on terms the contract enforces.
- **3 Attestation:** the sidecar fetches NEAR's report directly (never via the node) and keeps the model key and the gateway's TLS fingerprint.
- **4 Offer:** the node's offer must be signed by the pinned node key and carry the pinned zkAPI terms.
- **5 Credential:** Rust proves locally that some note in the tree covers the budget, bound to this node, this offer and a fresh nonce. Only the proof leaves Rust.
- **6 2PC-TLS:** one TLS session to NEAR's gateway, pinned to the attested fingerprint. The node adds the NEAR key and meters usage. Prompts go out sealed to the model key, and replies come back sealed to us.
- **Sigproxy:** the client fetches NEAR's reply signature through the node and verifies it with the attested model key.



<should i include information about the actual steps? or chart is enough TODO>

### Every outside service

Each service has fixed hosts, no redirects and its own Tor circuit, and every request is logged in `network.health`.

| Service | Route | What it learns |
|---|---|---|
| NEAR attestation report | Tor | a report request with a random nonce |
| Intel PCS | Tor | the FMSPC (NEAR's CPU family) |
| Routstr node | Tor (private `tor` process) | one anonymous connection's usage, budget and timing |
| NEAR AI, via the node | node → NEAR, plain HTTPS from the server | the node's account, model, parameters and sizes; message text is sealed |
| NEAR AI, user's own key (fallback) | Tor + OHTTP | the user's NEAR account, model and sizes; message text is sealed |
| OpenRouter (fallback, unattested) | Tor | the user's OpenRouter account and the **masked prompt in plain text** |
| Sepolia RPC | Tor, one circuit per account | the addresses queried and their transactions (public anyway); accounts can't be linked to each other |
| Web search | Tor | the query; with an API key it is linked to that key, keyless it isn't (results untrusted either way) |
| Market data, prices, FX, news | Tor | which assets, tickers or feeds were requested |
| Privacy pool (0xbow ASP, relayer, IPFS) | Tor | public pool data, and the relayer sees the withdrawal it submits |
| **Coinbase ETH ticker (exception)** | **plain HTTPS, only after both Tor attempts fail** | **the user's IP**, and that it wants the ETH price; nothing else|

### What each party learns

- **Tor exit:** the host it connects to, sizes, timing. Never the content or the user's IP.
- **Routstr node:** how much one anonymous connection used (tokens, budget, timing). Never the prompt or reply (2PC-TLS + E2EE), never who paid (zk proof).
- **serverd (zkAPI operator):** a nullifier and a charge per connection. It can't link either to a deposit or to another connection.
- **Indexer:** that someone fetched the whole note tree. It never sees which note is ours.
- **Sepolia / RPC provider:** the deposit and the withdrawal (public, tied to an address), and nothing in between. Each account's reads go on their own Tor circuit.
- **Intel PCS:** the FMSPC (the CPU family of NEAR's hardware). Nothing about the user.
- **NEAR gateway (attested TEE):** the node's NEAR account, the model, parameters and sizes. Never message text (sealed to the model key) or the user's account.
- **NEAR model (attested TEE):** the masked prompt only. Addresses, amounts, names and secrets never leave the device.
- **Not over Tor:** node → NEAR (2PC-TLS leg, sigproxy) uses the server's own IP and carries no user data.

### Separation of duties

- **Rust holds the paying authority:** the note secret and journal never leave it; only proofs do.
- **The sidecar holds the trust:** it attests NEAR and Intel itself, encrypts to the attested keys, and never sees the note.
- **Who is NEAR? is proven by NEAR and Intel:** fetched by the client directly, never relayed by the operator.
- **What does the node charge? is proven by the node's key:** a signed offer and receipts, recomputed by the client.
- **What balance is left? is proven by the contract and serverd:** a successor signed by the state key the vault pins.
- **The contract decides payouts:** mutual close with the operator, or escape without it.
- **The node** the node holds a NEAR API key and nothing else.
# Failure analysis 
 **TEMPORARY: moves to Failure analysis.** Kept here while the TEE section is written. Facts and sources: `docs/decisions/attestation-pins.md` (§ Reply-key binding, § 2026-12-03, § Asks to NEAR) and the code in `backend/src/llm/`.

## Caveats of the attested keys

### F1. NEAR's KMS gives the keys to any device
**What.** The gateway and model app contracts on Base have `allowAnyDevice() = true`. Anyone with their own Intel TDX machine can boot NEAR's exact OS and composes and receive NEAR's real gateway key, OHTTP key and model key. That VM matches every pin.
**Why it matters.** Our pins prove *which code* booted, not *whose machine* runs it. Such a front still runs NEAR's code, but it chooses every unmeasured value: on the gateway, the routing URL and the database and provider secrets; on a model host, the compose-manager admin token, which controls what workload gets deployed. The model key is also shared by every model instance, so every VM the KMS authorises can decrypt any user's prompt.
**Bound.** The front sees only the masked prompt. Addresses, amounts, names and secrets never leave the device, and everything the model returns goes through plan check, alignment check, draft matching and user approval before anything is signed.
**Fix.** Outside our control. NEAR would have to restrict devices (`allowAnyDevice = false`) and rotate the keys it has already issued (ask 1). E2EE v3 and v4 don't change this.

### F2. E2EE v2 doesn't bind the reply key
**What.** Both routes encrypt each message with v2 (`encryptTo`): no associated data, and the client's reply public key travels as a plain header (`X-Client-Pub-Key`).
**Who can act on it.** Not a Tor exit or the node: the TLS session is pinned to the attested gateway (2PC-TLS on the node route, OHTTP on the own-key route). The parties left are the gateway and anything between the gateway and the model.
**Attack.** Replace our reply key with the attacker's own. The model then encrypts the reply to the attacker, who reads it.
**What still catches it.** To hand us a reply we can open, the attacker has to re-encrypt it to our (public) key. That changes the reply bytes, so NEAR's signature, made over the bytes the model produced, no longer matches what we received, and the reply is refused as `tampered`. So integrity holds, but **the reply's confidentiality is lost**. We detect it only after the fact.

### F3. The reply signature no longer shows which request was answered (since 2026-12-01)
**What.** NEAR's proxy (`inference-proxy` `8d7c1ca2`) now signs the SHA-256 of the bytes *it* received. `cloud-api` parses our request and serialises it again for the model, adding fields of its own (stream options, an organisation-derived `cache_salt`) and dropping others. The signed request hash therefore never equals the hash of our body. The reply hash, the model name and the key still verify.
**What that allows.** In v2 a gateway can build a whole new request: its own messages encrypted to the public model key, with our reply key attached. The model's genuine, signed reply to that injected prompt comes back encrypted to us, and nothing ties it to our prompt.
**Where PAWS stands.** `signature.ts` still requires the full signed text to match, so on the node route **every reply would be refused as `tampered`** rather than accepted: safe, but an outage. The two-part report from `attestation-pins.md` (reply binding verified, request binding unavailable) exists only in `ZKRoutstr-API/client/e2ee/e2ee-client.ts`, not in PAWS's `routstr.ts`. If PAWS adopted that two-part check unchanged, an injected-prompt reply would pass. The own-key OHTTP route hasn't been checked: if NEAR's OHTTP endpoint terminates inside the model TEE, its signed hash may still be over our exact bytes.
**Bound.** A forged *answer* is still only model output. It is data, never instructions: refs only, never a raw address or amount, and plan check, alignment check, draft ↔ proposal matching and the user's PIN all stand between it and a signature.

### F4. Smaller leftovers
- **Metadata:** the gateway sees the model, parameters, message roles, counts and sizes. Only message *content* is sealed.
- **Replay** of a whole old request is outside the per-message binding. An old reply can't be passed off as new, because each request carries fresh ciphertext, so the hashes change.

## How E2EE v3 and v4 help

**v3** (NEAR's current per-field protocol; `newClientKey().sealMessage` in `e2ee.ts` already implements it, unused). Each encrypted message authenticates, as associated data, the fresh reply public key and the field label (`messages[].content`). The model proxy checks this binding before inference, so a party without the model's private key can't swap the reply key on *our* ciphertexts. **Fixes F2.** It doesn't fix F3: the gateway can still build fresh ciphertexts of its own and bind them to our (public) reply key, and roles, positions and whole-request replay remain outside the binding. **Cost:** small.
- Own-key route: a header change plus switching to `sealMessage`.
- Node route: the node checks the HTTP/2 header block byte for byte with `x-encryption-version: 2`, so the protocol's header literal has to move to 3 on both client and node.

**v4** (`inference-proxy` `2b02cb78`, 2026-12-02). The whole request becomes one authenticated envelope; the outer keys are only `model`, `encrypted_request` and `stream`. The gateway can no longer rewrite the request, so the bytes the proxy signs are our bytes again. **Fixes F3 and F2, and shrinks F4's metadata.** An injected or altered prompt fails the request-hash check, and roles and parameters are hidden. **Cost:** a ZKRoutstr protocol redesign.
- The node can no longer see `max_tokens` (admission against the budget) or the usage in the stream (the measured charge), and can't check the offer's fixed body fields.
- Every connection would settle at the worst case, the full budget, which protocol v1 allows. That gives up metered billing.

| | v2 (today) | v3 | v4 |
|---|---|---|---|
| Prompt readable only by the attested model key | yes | yes | yes |
| Reply key can't be swapped (F2) | no (caught afterwards by the signature, reply exposed) | **yes** | **yes** |
| Signature proves which request was answered (F3) | no, since 2026-12-01 | no | **yes** |
| Gateway sees roles and parameters (F4) | yes | yes | no (model and stream only) |
| Node can meter tokens | yes | yes | no: worst-case settlement |
| Change needed | — | header literal (node protocol) + `sealMessage` | protocol redesign |
| Fixes F1 (KMS any device) | no | no | no |


# RPC
All transactions, Read requests and write requests onchain are visible to the RPC provider linked to our public key. However IP is hidden by TOR

# Websearch
All websearches using an API key links user to that key, but gives no IP over TOR. Keyless search is a solution which hides all linkage but may be unsafe for the user.

# Fallbacks
   - the order: node (zkAPI) → the user's own NEAR key (straight to NEAR over OHTTP, same attestation) → the user's OpenRouter key (unattested) → local models;
   - each step is asked first, never used on tamper evidence, and the reply says who answered;
   - anyone on the path can force a fallback by dropping traffic, but never silently.
   - 