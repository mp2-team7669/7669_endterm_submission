// @pipeline zkapi-payment
/**
 * ZKRoutstr-API's E2EE transport: the teammate's routstr-e2ee-server/client/e2ee-client.ts, plus protocol v1's
 * zkAPI mode (ZKRoutstr-API/protocol/README.md). With a zkAPI credential (CU_AUTH = the ApiRequestV2 JSON) it takes
 * the offer the credential binds (--offer-file) and its setup nonce (--nonce-c), checks each receipt's zkapi block
 * against the signed peg and the request's worst case instead of msat rates, asks for NEAR's signature with the
 * connection's sid, and prints one `ZKREQ {…}` line per request for the Rust wallet, which recomputes the
 * connection's charge and verifies serverd's successor. With an sk- credential it behaves as the teammate's client.
 *
 * Dummy client for the E2EE node: one HTTP/2 connection through the node to NEAR AI, with every check PAWS's route
 * makes (Paws backend/src/llm/routstr.ts), using PAWS's own attestation, E2EE and signature code (setup.sh copies it
 * into client/.paws at a pinned commit). Plain fetch instead of Tor: this is a test client.
 *
 *   CU_AUTH=sk-… tsx e2ee-client.ts --node <URL> --node-pubkey <hex> [--model id] [--max-tokens n] --prompt "…" [--prompt "…"]
 *
 * 1. Attest, ourselves (never via the node): NEAR's report for the model, DCAP, pins, GPU evidence. Gives the model
 *    key every message is sealed to, and the gateway's TLS key fingerprint bound in its quote.
 * 2. The node's offer: signed by the pinned node key and naming it, upstream cloud-api.near.ai, "e2ee": true, HTTP/2,
 *    a price for the model.
 * 3. The driver (upstream reference client + driver.patch) in --serve mode, pinned to the attested TLS key.
 * 4. Per prompt: a fresh client key, the message sealed to the model key; the reply counts only if every delta
 *    decrypts, the receipt's billed usage is the usage received, and NEAR's signature over the exact reply bytes
 *    verifies with the attested model key (fetched through the node's /v1/confidential/signature). Whether it also
 *    binds our request is reported, not required: through the gateway it no longer can (inference-proxy 8d7c1ca2).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { schnorr } from "@noble/curves/secp256k1";
import { z } from "zod";
import security from "./.paws/backend/assets/config/paws.security.json" with { type: "json" };
import { attestModel } from "./.paws/backend/src/llm/attest";
import { IntelCollateral } from "./.paws/backend/src/llm/dcap";
import { encryptTo, newClientKey } from "./.paws/backend/src/llm/e2ee";
import { AttestationPins } from "./.paws/backend/src/llm/pinSchema";
import { SignatureResponse, verifyEd25519 } from "./.paws/backend/src/llm/signature";

const UPSTREAM = "cloud-api.near.ai";
const here = new URL(".", import.meta.url).pathname;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Args = z.object({
  node: z.string().regex(/^https?:\/\/[^/\s]+$/),
  "node-pubkey": Hex64,
  model: z.string().min(1),
  "max-tokens": z.coerce.number().int().positive(),
  prompt: z.array(z.string().min(1)).min(1),
  sk: z.string().regex(/^(sk-[0-9a-fA-F]{64}|\{.*\})$/s),
  "offer-file": z.string().optional(),
  "nonce-c": z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const Signed = z.looseObject({ sig_payload: z.string(), sig: z.string().regex(/^[0-9a-fA-F]{128}$/) });
const Offer = z.looseObject({
  notary_pubkey: z.string(),
  upstream_host: z.string(),
  e2ee: z.boolean().optional(),
  http: z.array(z.string()),
  price_list: z.record(z.string(), z.unknown()),
  upstream_models: z.record(z.string(), z.string()).optional(),
  max_tokens_cap: z.number().int().positive(),
  context_lengths: z.record(z.string(), z.number().int().positive()).optional(),
  reserve_margin_tokens: z.number().int().nonnegative().optional(),
  zkapi: z
    .looseObject({
      protocol: z.literal(1),
      peg: z.object({ gwei_per_1k_in: z.number().int(), gwei_per_1k_out: z.number().int(), session_fee_gwei: z.number().int() }),
      prompt_margin_tokens: z.number().int().nonnegative(),
    })
    .optional(),
});
const ZkReceipt = z.looseObject({ n: z.number().int(), charge_gwei: z.number().int(), spent_gwei: z.number().int(), budget_gwei: z.number().int() });
const Usage = z.looseObject({ prompt_tokens: z.number().int(), completion_tokens: z.number().int() });
const Result = z.looseObject({
  n: z.number().int(),
  sid: z.string(),
  status: z.number().int(),
  ttft_ms: z.number().optional(),
  total_ms: z.number().optional(),
  receipt_sig_ok: z.boolean(),
  cost_msats: z.number(),
  request_b64: z.string(),
  response_b64: z.string(),
  receipt: z.looseObject({
    model: z.string().optional(),
    upstream_model: z.string().optional(),
    usage: z.looseObject({ usage: Usage.optional() }).optional(),
    zkapi: ZkReceipt.optional(),
  }),
});
const Chunk = z.looseObject({
  id: z.string().optional(),
  usage: Usage.nullish(),
  choices: z.array(z.looseObject({ delta: z.looseObject({ content: z.string().nullish(), reasoning_content: z.string().nullish() }).optional() })).optional(),
});
const Tcb = z.enum(["UpToDate", "SWHardeningNeeded", "ConfigurationNeeded", "ConfigurationAndSWHardeningNeeded", "OutOfDate", "OutOfDateConfigurationNeeded", "Revoked"]);

const { values } = parseArgs({
  options: {
    node: { type: "string" },
    "node-pubkey": { type: "string" },
    model: { type: "string", default: "z-ai/glm-5.3-flash" },
    "max-tokens": { type: "string", default: "1024" },
    prompt: { type: "string", multiple: true },
    "offer-file": { type: "string" },
    "nonce-c": { type: "string" },
  },
});
const parsedArgs = Args.safeParse({ ...values, node: values.node?.replace(/\/+$/, ""), "node-pubkey": values["node-pubkey"]?.toLowerCase(), sk: process.env.CU_AUTH });
if (!parsedArgs.success) {
  console.error("usage: CU_AUTH=<sk-… | zkAPI credential JSON> e2ee-client.ts --node <URL> --node-pubkey <64 hex> [--model id] [--max-tokens n] [--offer-file f --nonce-c hex] --prompt <text> [--prompt …]");
  process.exit(2);
}
const args = parsedArgs.data;
const zk = args.sk.startsWith("{");
if (zk && (!args["offer-file"] || !args["nonce-c"])) die("a zkAPI credential needs --offer-file (the offer it binds) and --nonce-c");

let failed = false;
const check = (what: string, problem: string | null): boolean => {
  console.log(`  ${problem ? "FAIL" : "ok  "}  ${what}${problem ? `: ${problem}` : ""}`);
  if (problem) failed = true;
  return !problem;
};
/** A declared `never` function, so TypeScript narrows after a call to it. */
function die(why: string): never {
  console.error(`\nstopped: ${why}`);
  process.exit(1);
}

// 1. Attestation, fetched by this client from NEAR.
const web = { fetch: (url: string, init?: RequestInit) => fetch(url, init), freshCircuit: () => {}, ready: async () => {}, state: () => "ready" as const, close: () => {} };
console.log(`attesting ${args.model} at ${UPSTREAM} (DCAP, pins, GPUs) …`);
const att = await attestModel(web, args.model, {
  baseUrl: `https://${UPSTREAM}/v1`,
  collateral: new IntelCollateral(web),
  acceptedTcb: z.array(Tcb).parse(security.attestation.acceptedTcb),
  pins: AttestationPins.parse(security.attestation.pins),
});
console.log(`  ${att.detail}`);
const modelKey = att.ok ? att.modelKey : null;
const tlsPin = att.ok ? att.gatewayTlsFingerprint : null;
if (!modelKey || !tlsPin) die("the model or its gateway did not attest, or the gateway's TLS key is not bound");
console.log(`  model key ${modelKey}\n  gateway TLS key sha256 ${tlsPin}`);

// 2. The node's offer (zkAPI: exactly the one the credential binds).
const raw = zk
  ? readFileSync(args["offer-file"] ?? "", "utf8")
  : await fetch(`${args.node}/v1/confidential/offer?v=3`)
      .then((r) => r.text())
      .catch((e: unknown) => die(`the node's offer could not be fetched (${e instanceof Error ? e.message : "error"})`));
console.log("node offer:");
const signed = Signed.safeParse(JSON.parse(raw));
const sigOk = signed.success && schnorr.verify(signed.data.sig, createHash("sha256").update(signed.data.sig_payload).digest(), args["node-pubkey"]);
if (!check("signed by the pinned node key", sigOk ? null : "no") || !signed.success) die("the offer is not the pinned node's");
const offer = Offer.parse(JSON.parse(signed.data.sig_payload));
check("names the pinned node key", offer.notary_pubkey.toLowerCase() === args["node-pubkey"] ? null : offer.notary_pubkey);
check(`upstream_host is ${UPSTREAM}`, offer.upstream_host === UPSTREAM ? null : offer.upstream_host);
check('"e2ee": true', offer.e2ee === true ? null : "absent");
check('http lists "2"', offer.http.includes("2") ? null : JSON.stringify(offer.http));
if (zk) check("a protocol v1 zkapi block", offer.zkapi ? null : "absent");
const id = Object.keys(offer.price_list).find((k) => (offer.upstream_models?.[k] ?? k) === args.model);
check(`prices ${args.model}`, id ? null : `not in ${Object.keys(offer.price_list).join(", ")}`);
if (failed || !id) die("the offer does not meet the client's terms");
const upstreamId = offer.upstream_models?.[id] ?? id;
const maxTokens = Math.min(args["max-tokens"], offer.max_tokens_cap);

// 3. The driver, in serve mode, given the offer we checked and the attested TLS key.
const runs = join(here, "runs", `e2ee-${Date.now()}`);
mkdirSync(runs, { recursive: true });
writeFileSync(join(runs, "offer.json"), raw, { mode: 0o600 });
// The driver and its helpers as Server/ fetched and built them (protocol/driver.patch applied).
const crypto = join(here, "..", "..", "Server", "routstr-confidential", "crypto");
const bin = (n: string) => join(crypto, "target", "release", n);
const driver = spawn(
  process.execPath,
  ["--experimental-strip-types", "src/driver.ts", "--serve", "--node", args.node, "--node-pubkey", args["node-pubkey"], "--trusted-host", UPSTREAM,
    "--offer-file", join(runs, "offer.json"), "--tls-pin", tlsPin, "--model", id, "--max-tokens", String(maxTokens), "--http", "2", "--runs-dir", runs,
    ...(zk ? ["--nonce-c", args["nonce-c"] ?? ""] : []),
    // Tests only (ZKRoutstr-API/Server/tests): extra driver flags, e.g. `--adv silent-2pc`.
    ...(process.env.ZKROUTSTR_DRIVER_ARGS ?? "").split(/\s+/).filter(Boolean)],
  {
    cwd: join(crypto, "client"),
    // The credential by environment only (command lines are readable by other users).
    env: { PATH: process.env.PATH, CU_PROVER: bin("cu-prover"), CU_2PC: bin("cu-2pc"), CU_AUTH: args.sk },
    stdio: ["pipe", "pipe", "inherit"],
  },
);
const results: string[] = [];
let wake: (() => void) | undefined;
let closed = "";
createInterface({ input: driver.stdout }).on("line", (l) => {
  const line = l.split(args.sk).join("sk-<REDACTED>");
  if (line.startsWith("RESULT ")) results.push(line.slice(7));
  else if (line.startsWith("CLOSED ")) closed = line.slice(7);
  else console.log(`  [driver] ${line.slice(0, 200)}`);
  wake?.();
});
driver.on("exit", () => {
  closed ||= '{"reason":"the driver exited"}';
  wake?.();
});
async function nextResult(): Promise<z.infer<typeof Result> | null> {
  while (!results.length && !closed) await new Promise<void>((r) => (wake = r));
  const line = results.shift();
  return line === undefined ? null : Result.parse(JSON.parse(line));
}

// 4. The requests, one after another on the one connection.
for (const prompt of args.prompt) {
  const client = newClientKey();
  driver.stdin.write(
    JSON.stringify({
      model: id,
      max_tokens: maxTokens,
      body: { messages: [{ role: "user", content: encryptTo(modelKey, prompt) }], temperature: 0 },
      e2ee: { client_pub: client.publicHex, model_pub: modelKey },
    }) + "\n",
  );
  const r = await nextResult();
  if (!r) die(`the connection closed before a reply: ${closed}`);
  console.log(`\nrequest ${r.n} (session ${r.sid.slice(0, 12)}…): HTTP ${r.status}, first byte ${r.ttft_ms} ms, all ${r.total_ms} ms`);
  const request = Buffer.from(r.request_b64, "base64");
  const response = Buffer.from(r.response_b64, "base64");
  if (r.status < 200 || r.status >= 300) {
    check("a 2xx reply", `HTTP ${r.status}: ${response.toString("utf8").slice(0, 300)}`);
    continue;
  }
  // The stream: the chat id, every sealed delta (answer and reasoning), the usage event.
  let chatId = "";
  let usage: z.infer<typeof Usage> | null = null;
  const sealed: { content: string[]; reasoning_content: string[] } = { content: [], reasoning_content: [] };
  for (const line of response.toString("utf8").split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const c = Chunk.parse(JSON.parse(line.slice(6)));
    chatId ||= c.id ?? "";
    usage = c.usage ?? usage;
    for (const ch of c.choices ?? []) {
      if (ch.delta?.content) sealed.content.push(ch.delta.content);
      if (ch.delta?.reasoning_content) sealed.reasoning_content.push(ch.delta.reasoning_content);
    }
  }
  let answer = "";
  let reasoning = "";
  let decrypts: string | null = null;
  try {
    answer = sealed.content.map((s) => client.open(s)).join("");
    reasoning = sealed.reasoning_content.map((s) => client.open(s)).join("");
  } catch {
    decrypts = "a delta is not sealed to our per-request key";
  }
  check(`${sealed.content.length + sealed.reasoning_content.length} deltas decrypt with our per-request key`, decrypts);
  const billed = r.receipt.usage?.usage;
  check("the receipt's signature verifies (node key)", r.receipt_sig_ok ? null : "no");
  check(
    `billed usage = received usage (${usage?.prompt_tokens} in, ${usage?.completion_tokens} out; ${zk ? `${r.receipt.zkapi?.charge_gwei} gwei` : `${r.cost_msats} msat`})`,
    usage && billed?.prompt_tokens === usage.prompt_tokens && billed.completion_tokens === usage.completion_tokens ? null : JSON.stringify(billed),
  );
  if (zk) {
    // Protocol v1 section 6: the request's charge at the signed peg, never above its worst case (from body_len).
    const z1 = offer.zkapi;
    const context = offer.context_lengths?.[id];
    const charged = r.receipt.zkapi;
    const bodyLen = request.length;
    let expected: number | null = null;
    if (z1 && context && usage) {
      const worst = Math.ceil(
        (Math.min(context, bodyLen + z1.prompt_margin_tokens) * z1.peg.gwei_per_1k_in +
          (maxTokens + (offer.reserve_margin_tokens ?? 0)) * z1.peg.gwei_per_1k_out) / 1000,
      );
      const cost = Math.ceil((usage.prompt_tokens * z1.peg.gwei_per_1k_in + usage.completion_tokens * z1.peg.gwei_per_1k_out) / 1000);
      expected = Math.min(cost, worst);
    }
    check(`the receipt's zkapi charge is the usage at the signed peg (${expected} gwei)`, charged && expected !== null && charged.charge_gwei === expected ? null : JSON.stringify(charged ?? null));
    check("no msat charge on a zkAPI connection", r.cost_msats === 0 ? null : `${r.cost_msats} msat`);
    console.log(`ZKREQ ${JSON.stringify({ n: r.n, status: r.status, model: id, max_tokens: maxTokens, body_len: bodyLen, prompt_tokens: usage?.prompt_tokens ?? null, completion_tokens: usage?.completion_tokens ?? null, charge_gwei: charged?.charge_gwei ?? null, spent_gwei: charged?.spent_gwei ?? null })}`);
  }
  check(`the receipt names ${upstreamId}`, (r.receipt.upstream_model ?? r.receipt.model) === upstreamId ? null : String(r.receipt.upstream_model));
  const sigRes = await fetch(
    `${args.node}/v1/confidential/signature/${encodeURIComponent(chatId)}?model=${encodeURIComponent(upstreamId)}&signing_algo=ed25519&sid=${r.sid}`,
  );
  const sigBody: unknown = await sigRes.json().catch(() => null);
  // NEAR signs "<model>:<sha256 request>:<sha256 reply>". The reply part is checked hard. The request part is only
  // reported: since inference-proxy 8d7c1ca2 (2026-12-01) the proxy signs the body the gateway re-serialized, which no
  // client can reproduce over field-level E2EE (docs/decisions/attestation-pins.md, § 2026-12-03).
  const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const sig = SignatureResponse.safeParse(sigBody);
  const parts = sig.success ? /^(.*):([0-9a-f]{64}):([0-9a-f]{64})$/.exec(sig.data.text) : null;
  const bare = (h: string) => h.replace(/^0x/, "").toLowerCase();
  check(
    `NEAR's signature: the attested model key signed exactly the reply bytes we received, for ${upstreamId}`,
    !sigRes.ok ? `HTTP ${sigRes.status}`
      : !sig.success || !parts ? "the reply's signature is missing or malformed"
      : bare(sig.data.signing_address) !== bare(modelKey) ? "signed by another key than the attested model key"
      : parts[1] !== upstreamId ? `signed for another model (${parts[1]})`
      : parts[3] !== hex(response) ? "signed over other reply bytes than we received"
      : !verifyEd25519(bare(modelKey), Buffer.from(sig.data.text, "utf8"), bare(sig.data.signature)) ? "the signature does not verify with the attested model key"
      : null,
  );
  if (parts && parts[2] === hex(request)) console.log("  ok    NEAR's signature also binds our exact request");
  else if (parts) console.log(`  note  NEAR's signature does not bind our request (it signs the gateway's re-serialized body since inference-proxy 8d7c1ca2): signed ${parts[2].slice(0, 16)}…, ours ${hex(request).slice(0, 16)}…`);
  if (reasoning) console.log(`[reasoning] ${reasoning.trim()}`);
  console.log(`[answer] ${answer.trim() || "(none: out of tokens?)"}`);
}

driver.stdin.end();
await new Promise((r) => driver.once("exit", r));
console.log(`\nconnection closed: ${closed}\n${failed ? "SOME CHECKS FAILED" : "all checks passed"}`);
if (zk) console.log(`ZKCLOSED ${closed}`);
process.exit(failed ? 1 : 0);
