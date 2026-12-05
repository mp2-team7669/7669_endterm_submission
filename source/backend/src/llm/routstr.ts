// @pipeline routstr-node
/**
 * The LLM route through the PAWS Routstr node (Design C, goal 261130-client-side-routstr-node). Node only, in the sidecar.
 *
 *   client (this) ── Tor (routstrTor.ts, via the gate) ──► node ── HTTPS ──► cloud-api.near.ai
 *
 * The node holds the shared NEAR key and adds it by 2PC-TLS: this client is the TLS client of NEAR's gateway itself,
 * and the node relays ciphertext. On top of that:
 * - Attest before encrypting: the model's attestation (attest.ts) is fetched by THIS client over tor-js, never from the
 *   node. It gives the model key every message is sealed to (E2EE v2, a fresh client key per request) and the
 *   gateway's TLS key fingerprint, bound in the gateway's verified quote.
 * - The driver (upstream's reference client at the pinned commit, with ZKRoutstr-API/protocol/driver.patch) is told that
 *   fingerprint (--tls-pin) and refuses the TLS session unless the gateway's key matches it, before any request byte.
 * - The node's offer is fetched here through Tor and checked against the pinned node key, then handed to the driver
 *   (--offer-file): one offer, and the receipts are checked against it.
 * - A reply is used only if every delta decrypts with our client key, the node's receipt matches the usage we
 *   received at the signed rates, and NEAR's signature over our exact request and the exact reply bytes verifies with
 *   the attested model key (signature.ts), fetched through the node's signature endpoint.
 * - One connection is kept open (HTTP/2 only; the E2EE headers exist only in its header block): opened on llm.warm,
 *   reused for every call, reopened in the background after it closes only if a call ran in the last 5 minutes. The
 *   node closes an idle one after 45 s, and a cold one costs ~18 MB and 35-58 s over Tor (RESULTS.md).
 *
 * Errors: tamper evidence (an offer not signed by the pinned key, a TLS key that is not the attested one after a
 * re-attestation, a receipt that doesn't add up, a reply that doesn't decrypt, a signature that doesn't verify) is
 * "tampered" and never falls back (service.ts); the rest maps to the kinds the LLM loop already handles.
 *
 * Payment: only a zkAPI credential from Rust (zkUse, ZKRoutstr protocol v1: one proof pays for one connection; Rust
 * holds the note and settles each closed connection from the records kept here). There is no shared key: without a
 * note that pays, the call fails here and the caller's fallback order goes on to the user's own keys
 * (fallbackOrder.ts). The credential goes to the driver by environment variable only, and is scrubbed from what it
 * prints. Nothing here logs a prompt, a
 * reply or a credential.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { schnorr } from "@noble/curves/secp256k1";
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import type { LlmErrorKind, LlmRequestWire, LlmResponse } from "../schemas/harness";
import { logger } from "../utils/logger";
import type { AttestationResult } from "./attest";
import { encryptTo, newClientKey } from "./e2ee";
import { openGate, torGet, torTls, type Gate, type RecordEgress } from "./routstrGate";
import type { TLSSocket } from "node:tls";
import type { RoutstrTor } from "./routstrTor";
import { replySignatureProblem } from "./signature";
import { requestWorst, usageCharge, type Terms } from "./zkapiBilling";
import { holdKind, type ZkHoldKind } from "./zkapiFlow";
import { RESERVE_MARGIN_TOKENS, zkPins, type ZkPins } from "./zkapiPins";

/** The only provider host the offer may name and the driver may trust. */
export const ROUTSTR_UPSTREAM_HOST = "cloud-api.near.ai";
/** Waiting for a connection, before the request's own timeout starts. Cold setups over Tor measured 34-89 s (2026-12-03,
 *  two of six past 90 s on a slow Tor day); the node's own setup limit is 600 s. A setup cut here costs nothing. */
export const CONNECT_TIMEOUT_MS = 120_000;
export const SIGNATURE_TIMEOUT_MS = 20_000;
/** NEAR keeps a reply's signature on the replica that served it, and another one answers 404 (the node already asks it
 *  4 times over ~3 s). A 404, a 5xx or a failed fetch is asked again, 2 s then 4 s later: within the sid's
 *  requests + 3 fetches (protocol v1 §5). */
export const SIGNATURE_TRIES = 3;
const SIGNATURE_RETRY_STEP_MS = 2_000;

/** The signature's body, or why there is none after SIGNATURE_TRIES; `get` is one fetch, `wait` the pause between. */
export async function fetchSignature(
  get: () => Promise<{ status: number; body: string }>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ body: string } | { why: string }> {
  let why = "the reply's signature could not be fetched";
  for (let i = 0; i < SIGNATURE_TRIES; i++) {
    if (i > 0) await wait(SIGNATURE_RETRY_STEP_MS * i);
    let got: { status: number; body: string };
    try {
      got = await get();
    } catch {
      why = "the reply's signature could not be fetched";
      continue;
    }
    if (got.status === 200) return { body: got.body };
    why = `the reply's signature was not served (HTTP ${got.status}${errorText(got.body)})`;
    if (got.status !== 404 && got.status < 500) break;
  }
  return { why };
}

/** NEAR's or the node's short error text, for the message only (it tells NEAR's "not found" from the node's). */
function errorText(body: string): string {
  const parsed = z.looseObject({ error: z.unknown().optional(), detail: z.unknown().optional() }).safeParse(parseJson(body));
  const e = parsed.success ? (parsed.data.detail ?? parsed.data.error) : undefined;
  const text = typeof e === "string" ? e : typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : "";
  const clean = text.replace(/[^\x20-\x7e]/g, "").slice(0, 80);
  return clean ? `: ${clean}` : "";
}
/**
 * The node closes a connection idle for its signed offer's `idle_timeout_s` (PROTOCOL-V3 §8.2: after the setup or
 * the last settlement; 45 s on the PAWS node, and at most the offer's `h2.idle_secs`, which NEAR's own ~65 s HTTP/2
 * idle close caps). A close doesn't always reach the client through Tor and Cloudflare, and a request on a closed
 * connection waits out its whole timeout (seen live, 1 Dec). So a connection is closed here REUSE_MARGIN_MS before
 * the node's limit and never reused after: its records go to the settlement, and the next call opens a new one.
 */
export const REUSE_MARGIN_MS = 5_000;
/**
 * zkState retires a paid connection sooner, so the call that follows it (after the pipeline's own steps) still finds
 * it under the reuse limit: otherwise the route would retire it in between, with no credential queued for the next one.
 */
export const RETIRE_MARGIN_MS = 15_000;
/**
 * The fastest setup seen over Tor (35-58 s live). The driver says nothing when its setup ends, so a connection that
 * has not taken a request yet counts as idle from spawn + this: never retired during a normal setup, and still retired
 * before the node's idle close (spawn + setup + idle_timeout_s), since the limits above sit under that.
 */
export const SETUP_MIN_MS = 35_000;
/**
 * The client heartbeat: an open paid connection idle this long (after its first request; before it, the setup may
 * still run and a beat would hold up the user's first request) gets a 1-token request with a fixed text and nothing
 * of the user's, so neither the node (idle_timeout_s) nor NEAR (~65 s HTTP/2) closes it while the app is unlocked. It
 * sits under the node's idle limit less RETIRE_MARGIN_MS (30 s today), past which the next call retires it. Each beat
 * is paid like any request (~1-2 gwei); it stops when the connection ends: the app's lock (zkEnd), its age, a failure.
 */
export const HEARTBEAT_IDLE_MS = 20_000;
const HEARTBEAT_CHECK_MS = 2_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const HEARTBEAT_TEXT = "Reply with one word: ok";
/** The node ends a connection max_connection_s after it opened (900 s): one this close to it takes no new request, so
 *  a reply (llmTimeoutMs 45 s) is never cut by it; the next call is paid by a new proof. */
export const AGE_MARGIN_MS = 60_000;

/** Within AGE_MARGIN_MS of the node's max_connection_s (none: never), and no request on it. */
export function tooOld(c: { busy: boolean; spawnedAt: number }, now: number, maxConnectionS: number | undefined): boolean {
  return !c.busy && maxConnectionS !== undefined && now - c.spawnedAt > maxConnectionS * 1000 - AGE_MARGIN_MS;
}

/** The user typed this recently: a connection that has taken no request yet waits for their message, not a beat. */
export const TYPING_HOLD_MS = 35_000;

/**
 * A beat is due, with no request on the connection: idle HEARTBEAT_IDLE_MS since its last request; or, before its
 * first (a connection opened at unlock), once its setup can have ended (SETUP_MIN_MS; a beat sent earlier waits in
 * the driver until it ends) and the user has not typed for TYPING_HOLD_MS, so their first message never waits behind it.
 */
export function beatDue(c: { busy: boolean; lastUsed: number; spawnedAt: number }, now: number, typedAt: number): boolean {
  if (c.busy) return false;
  if (c.lastUsed > 0) return now - c.lastUsed >= HEARTBEAT_IDLE_MS;
  return now - c.spawnedAt >= SETUP_MIN_MS && now - typedAt >= TYPING_HOLD_MS;
}

/**
 * Renewal (the app: RoutstrClientOptions.onRenewDue): a paid connection this close to max_connection_s is replaced at
 * a quiet moment, so the new one's ~minute of setup runs while the user reads, not after their next message. A note
 * pays one connection at a time (the next proof needs the old one's successor), so the old one ends first: a message
 * sent during the setup still waits for what is left of it. Past AGE_MARGIN_MS the connection is retired anyway.
 */
export const RENEW_BEFORE_MS = 180_000;
/** Quiet: no request on the connection for this long, and the user not typing (TYPING_HOLD_MS). */
export const RENEW_QUIET_MS = 5_000;
/** A renewal the flow declined (the user started typing) is asked for again after this long. */
const RENEW_ASK_EVERY_MS = 30_000;

export function renewDue(c: { busy: boolean; lastUsed: number; spawnedAt: number }, now: number, typedAt: number, maxConnectionS: number | undefined): boolean {
  if (c.busy || maxConnectionS === undefined || now - c.spawnedAt < maxConnectionS * 1000 - RENEW_BEFORE_MS) return false;
  return now - typedAt >= TYPING_HOLD_MS && now - c.lastUsed >= RENEW_QUIET_MS;
}

/** The node accepts an offer for 600 s (protocol v1 §3): a credential queued longer is dropped, never opened. */
export const ZK_CREDENTIAL_TTL_MS = 540_000;

/**
 * The driver's run folders (the reply ciphertext and receipts) carry the sidecar's pid: `paws-routstr-<pid>-…`. One
 * whose process is gone (a crash, a kill, a power cut: no exit handler ran) is removed when the next sidecar starts;
 * another live sidecar's (the app and the terminal at once) is left alone.
 */
const RUN_DIR = /^paws-routstr-(\d+)-/;
const runDirPrefix = () => join(tmpdir(), `paws-routstr-${process.pid}-`);
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists, under another user.
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}
export function sweepStaleRunDirs(dir = tmpdir()): void {
  // Housekeeping only: a temp folder this process can't list (Android's /tmp inside nodejs-mobile) holds none of our
  // run folders, and failing here would take down every model call with it.
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = RUN_DIR.exec(name)?.[1];
    if (pid && !alive(Number(pid))) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

export const RoutstrConfig = z.strictObject({
  url: z.string().regex(/^https:\/\/[^/\s]+$/),
  pubkey: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RoutstrConfig = z.infer<typeof RoutstrConfig>;

const Rates = z.looseObject({ in: z.number(), out: z.number(), cached_in: z.number().optional(), cache_write: z.number().optional() });
const Offer = z.looseObject({
  v: z.literal(3),
  notary_pubkey: z.string(),
  upstream_host: z.string(),
  e2ee: z.boolean().optional(),
  http: z.array(z.string()),
  price_list: z.record(z.string(), Rates),
  upstream_models: z.record(z.string(), z.string()).optional(),
  max_tokens_cap: z.number().int().positive(),
  // The chat suffix's terms (the driver renders it from these) and the zkAPI terms (protocol v1 §3).
  chat: z.looseObject({ cap_keys: z.array(z.string()), fixed_pins: z.array(z.tuple([z.string(), z.unknown()])) }).optional(),
  context_lengths: z.record(z.string(), z.number().int().positive()).optional(),
  reserve_margin_tokens: z.number().int().nonnegative().optional(),
  connection_deposit_msat: z.number().optional(),
  // PROTOCOL-V3 §8.2; the driver refuses an offer without it in node mode (check-offer.ts).
  idle_timeout_s: z.number().int().min(10).max(3600),
  zkapi: z
    .looseObject({
      protocol: z.number(),
      deployment_id: z.string(),
      trusted_deployment_sha256: z.string(),
      peg: z.looseObject({ gwei_per_1k_in: z.number(), gwei_per_1k_out: z.number(), session_fee_gwei: z.number() }),
      prompt_margin_tokens: z.number(),
      max_connection_s: z.number(),
    })
    .optional(),
});
type Offer = z.infer<typeof Offer>;
const SignedOffer = z.looseObject({ sig_payload: z.string(), sig: z.string().regex(/^[0-9a-fA-F]{128}$/) });

const Usage = z.looseObject({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) });
const Receipt = z.looseObject({
  notary_pubkey: z.string(),
  sid: z.string().optional(),
  model: z.string().optional(),
  upstream_model: z.string().optional(),
  usage: z.looseObject({ usage: Usage.optional() }).optional(),
  cost_msats: z.number(),
  zkapi: z.looseObject({ n: z.number().int(), charge_gwei: z.number().int(), spent_gwei: z.number().int(), budget_gwei: z.number().int() }).optional(),
});
const DriverResult = z.looseObject({
  n: z.number().int(),
  sid: z.string(),
  status: z.number().int(),
  receipt_sig_ok: z.boolean(),
  /** From the request's HTTP/2 stream start (after the TLS handshake): first data, and the whole reply. */
  ttft_ms: z.number().optional(),
  total_ms: z.number().optional(),
  request_b64: z.string(),
  response_b64: z.string(),
  receipt: Receipt,
});
type DriverResult = z.infer<typeof DriverResult>;

export const ApiError = z.looseObject({ error: z.looseObject({ type: z.string().nullish(), code: z.string().nullish(), param: z.string().nullish(), message: z.string().nullish() }) });
const FORMAT_WORDS = /response_format|json_schema|structured[ _-]?output|guided[ _-]?(?:json|decoding)/i;

/** Is this 400 about response_format? Decided from the API's error object; its text is only matched, never returned. */
export function isResponseFormatRejection(body: unknown): boolean {
  const e = ApiError.safeParse(body).data?.error;
  if (!e) return false;
  return [e.param, e.code, e.type, e.message].some((v) => typeof v === "string" && FORMAT_WORDS.test(v));
}

/** The node itself could not be reached (not NEAR, not this computer's Tor): evidence for the escape watch. */
class NodeUnreachable extends Error {}

class RouteError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** The signed offer, verified with OUR pinned key (never the key the offer names). */
export function verifyOffer(body: string, pinned: string): { raw: string; offer: Offer } {
  const signed = SignedOffer.safeParse(parseJson(body));
  if (!signed.success) throw new RouteError("tampered", "the node's offer is not signed", false);
  const digest = createHash("sha256").update(signed.data.sig_payload, "utf8").digest();
  if (!schnorr.verify(signed.data.sig, digest, pinned)) throw new RouteError("tampered", "the node's offer is not signed by the pinned node key", false);
  const offer = Offer.safeParse(parseJson(signed.data.sig_payload));
  if (!offer.success) throw new RouteError("unavailable", "the node's offer is not a protocol v3 offer", false);
  if (offer.data.notary_pubkey.toLowerCase() !== pinned) throw new RouteError("tampered", "the node's offer names another node key", false);
  if (offer.data.upstream_host !== ROUTSTR_UPSTREAM_HOST) throw new RouteError("tampered", "the node's offer names another provider host", false);
  if (offer.data.e2ee !== true) throw new RouteError("unavailable", "the node's offer has no e2ee", false);
  if (!offer.data.http.includes("2")) throw new RouteError("unavailable", "the node's offer has no HTTP/2", false);
  return { raw: body, offer: offer.data };
}

/** The offer's id for a PAWS model id (the offer maps its ids to the provider's in upstream_models), or null. */
export function offerModel(offer: Offer, model: string): string | null {
  const id = Object.keys(offer.price_list).find((k) => (offer.upstream_models?.[k] ?? k) === model);
  return id ?? null;
}

/** Why this offer can't carry a zkAPI connection under the pins (protocol v1 §3), or null. Rust checks it too. */
export function zkOfferProblem(offer: Offer, pins: ZkPins): string | null {
  const z = offer.zkapi;
  const t = pins.terms;
  if (!z) return "the node's offer has no zkAPI terms";
  if (offer.notary_pubkey.toLowerCase() !== pins.nodePubkey) return "the node's offer is not the pinned zkAPI node's";
  if (offer.connection_deposit_msat !== 0) return "the node's offer asks for a connection deposit";
  if (z.protocol !== 1) return "the node's offer speaks another zkAPI protocol";
  if (z.deployment_id !== pins.deploymentId || z.trusted_deployment_sha256.toLowerCase() !== pins.deploymentSha256) return "the node's offer names another deployment";
  if (z.peg.gwei_per_1k_in !== t.gweiPer1kIn || z.peg.gwei_per_1k_out !== t.gweiPer1kOut || z.peg.session_fee_gwei !== t.sessionFeeGwei) return "the node's offer bills another peg";
  if (z.prompt_margin_tokens !== t.promptMarginTokens || offer.reserve_margin_tokens !== RESERVE_MARGIN_TOKENS) return "the node's offer has other token margins";
  if (z.max_connection_s !== pins.maxConnectionS || offer.max_tokens_cap !== pins.maxTokensCap) return "the node's offer has other connection limits";
  if (!offer.chat) return "the node's offer has no chat terms";
  return null;
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * The request body's length in bytes as the driver sends it in serve mode (driver.patch serveBody): our JSON without
 * its closing brace, then the chat suffix the offer's `chat` terms define (upstream's renderChatSuffix); no padding.
 * The worst case of a request whose reply is lost is priced from it (protocol v1 §6).
 */
export function requestBodyLen(body: unknown, offer: Offer, id: string, maxTokens: number): number {
  const chat = offer.chat ?? { cap_keys: [], fixed_pins: [] };
  const parts = [`"model":${JSON.stringify(offer.upstream_models?.[id] ?? id)}`];
  for (const k of chat.cap_keys) parts.push(`${JSON.stringify(k)}:${maxTokens}`);
  for (const [k, v] of chat.fixed_pins) parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  return Buffer.byteLength(JSON.stringify(body), "utf8") - 1 + Buffer.byteLength(`,${parts.join(",")}}`, "utf8");
}

/** How a connection pays: a zkAPI credential at the pinned gwei peg. */
export interface ZkPayment {
  terms: Terms;
  worst: number;
  spentBefore: number;
  budget: number;
}

/** Why a receipt doesn't match what we received at the signed price (paws-client.ts rule 3; protocol v1 §6), or null. */
export function receiptProblem(r: DriverResult, expect: { pubkey: string; upstream: string; usage: Record<string, unknown>; pay: ZkPayment }): string | null {
  const receipt = r.receipt;
  const billed = receipt.usage?.usage;
  if (!r.receipt_sig_ok) return "the node's receipt signature did not verify";
  if (receipt.notary_pubkey.toLowerCase() !== expect.pubkey) return "the receipt names another node key";
  if (receipt.sid !== undefined && receipt.sid !== r.sid) return "the receipt names another session";
  if ((receipt.upstream_model ?? receipt.model) !== expect.upstream) return "the receipt names another model";
  if (!billed || billed.prompt_tokens !== expect.usage.prompt_tokens || billed.completion_tokens !== expect.usage.completion_tokens) return "the billed usage is not the usage we received";
  const pay = expect.pay;
  const z = receipt.zkapi;
  if (!z) return "the receipt carries no zkAPI charge";
  if (receipt.cost_msats !== 0) return "a zkAPI receipt charges msat";
  const charge = usageCharge(pay.terms, pay.worst, { promptTokens: billed.prompt_tokens, completionTokens: billed.completion_tokens });
  if (z.charge_gwei !== charge) return "the receipt's charge is not the usage at the pinned peg";
  const fee = pay.spentBefore === 0 ? pay.terms.sessionFeeGwei : 0;
  if (z.spent_gwei !== pay.spentBefore + fee + charge) return "the receipt's running total does not add up";
  if (z.budget_gwei !== pay.budget || z.spent_gwei > z.budget_gwei) return "the receipt names another budget, or spends past it";
  return null;
}

/** A zkAPI credential from Rust (src-tauri/src/zkapi/session.rs): the proof (`ApiRequestV2` JSON), its nonce and budget, and the exact signed offer it binds. */
export const ZkCredential = z.strictObject({
  request: z.string().min(2),
  nonceC: z.string().regex(/^[0-9a-f]{64}$/),
  budgetGwei: z.number().int().positive(),
  offer: z.string().min(2),
});
export type ZkCredential = z.infer<typeof ZkCredential>;

/** One request on a zkAPI connection, as Rust settles it: what was sent and what came back (no content). */
export interface ZkRecord {
  model: string;
  maxTokens: number;
  bodyLen: number;
  /** The reply's HTTP status, or null when no reply arrived. */
  status: number | null;
  usage: { promptTokens: number; completionTokens: number } | null;
}
/** A closed zkAPI connection, for Rust to settle. */
export interface ZkClosed {
  nonceC: string;
  records: ZkRecord[];
  reason: string;
}
/** The GETs Rust may ask for on the node's public gateway (protocol v1 §2). */
export const ZkFetch = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("offer") }),
  z.strictObject({ kind: z.literal("snapshot") }),
  z.strictObject({ kind: z.literal("attestation") }),
  z.strictObject({ kind: z.literal("successor"), nonceC: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.strictObject({ kind: z.literal("evidence"), nullifier: z.string().regex(/^0x[0-9a-f]{1,64}$/) }),
]);
export type ZkFetch = z.infer<typeof ZkFetch>;
const zkPath = (f: ZkFetch): string => {
  switch (f.kind) {
    case "offer":
      return "/v1/confidential/offer?v=3";
    case "snapshot":
      return "/v1/tree/snapshot";
    case "attestation":
      return "/v1/attestation";
    case "successor":
      return `/v2/requests/${f.nonceC}`;
    case "evidence":
      return `/v2/nullifiers/${f.nullifier}/evidence`;
  }
};

/** A zkAPI connection's running account. */
interface ZkConnection {
  nonceC: string;
  budget: number;
  terms: Terms;
  spent: number;
  records: ZkRecord[];
}

/** The streamed reply (SSE): the chat id, the sealed content deltas in order, and the usage event. */
export function readStream(body: string): { id: string | null; sealed: string[]; usage: Record<string, unknown> | null } {
  let id: string | null = null;
  let usage: Record<string, unknown> | null = null;
  const sealed: string[] = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const chunk = parseJson(line.slice(6));
    if (!chunk || typeof chunk !== "object") continue;
    const c = chunk as { id?: unknown; choices?: { delta?: { content?: unknown } }[]; usage?: unknown };
    if (typeof c.id === "string") id ??= c.id;
    for (const choice of c.choices ?? []) if (typeof choice.delta?.content === "string" && choice.delta.content !== "") sealed.push(choice.delta.content);
    if (c.usage && typeof c.usage === "object") usage = c.usage as Record<string, unknown>;
  }
  return { id, sealed, usage };
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Connection.stale: never while a request is on it; before its first, idle from the earliest end of its setup. */
export function idleTooLong(c: { busy: boolean; lastUsed: number; spawnedAt: number }, now: number, limit: number): boolean {
  if (c.busy) return false;
  return now - (c.lastUsed || c.spawnedAt + SETUP_MIN_MS) > limit;
}

type SendOutcome = { kind: "result"; r: DriverResult } | { kind: "closed"; reason: string } | { kind: "timeout" };

/** One open connection: the driver process in serve mode, its gate and its private run folder. */
class Connection {
  readonly closed: Promise<string>;
  /** When a request last ended on this connection (unset before the first). */
  private lastUsed = 0;
  private readonly spawnedAt = Date.now();
  /** A request is on the driver: the connection is in use, however long the reply takes. */
  private busy = false;
  /** When the driver last took a request (its "request read" line); 0 before the first, while it is still in setup. */
  takenAt = 0;
  /** Closed by PAWS (a cut, a retired idle connection), not by the driver or the node. */
  private closedHere = false;
  private closedReason: string | null = null;
  private onLine: ((line: string) => void) | null = null;
  private readonly child: ChildProcess;

  constructor(
    readonly offer: Offer,
    readonly tlsPin: string,
    readonly proxy: URL,
    readonly isolation: string,
    readonly zk: ZkConnection,
    private readonly gate: Gate,
    private readonly runs: string,
    spawnArgs: { driverDir: string; args: string[]; env: NodeJS.ProcessEnv; credential: string },
    /** The first request taken (the node served the whole setup), or the driver gone before that. */
    private readonly onSetup: (outcome: "served" | "closed_by_node" | "closed_here") => void = () => {},
  ) {
    this.child = spawn(process.execPath, ["--use-env-proxy", "--experimental-strip-types", "src/driver.ts", ...spawnArgs.args], {
      cwd: join(spawnArgs.driverDir, "routstr-confidential", "crypto", "client"),
      env: spawnArgs.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const scrub = (l: string) => l.split(spawnArgs.credential).join("<CREDENTIAL>");
    let resolveClosed: (reason: string) => void = () => {};
    this.closed = new Promise((r) => (resolveClosed = r));
    const end = (reason: string) => {
      if (this.closedReason !== null) return;
      this.closedReason = reason;
      if (this.takenAt === 0) this.onSetup(this.closedHere ? "closed_here" : "closed_by_node");
      resolveClosed(reason);
      void this.gate.close();
      rmSync(this.runs, { recursive: true, force: true });
    };
    createInterface({ input: this.child.stdout! }).on("line", (raw) => {
      const line = scrub(raw);
      if (line.startsWith("CLOSED ")) {
        const reason = z.looseObject({ reason: z.string() }).safeParse(parseJson(line.slice(7))).data?.reason ?? "closed";
        end(reason);
        return;
      }
      if (!line.startsWith("RESULT ")) logger.debug(`[routstr] driver: ${line.slice(0, 300)}`);
      this.onLine?.(line);
    });
    createInterface({ input: this.child.stderr! }).on("line", (raw) => logger.debug(`[routstr] driver: ${scrub(raw).slice(0, 300)}`));
    this.child.once("exit", (code) => end(`the driver exited (code ${code ?? "?"})`));
    this.child.once("error", (e) => end(`the driver could not start (${e.name})`));
  }

  get open(): boolean {
    return this.closedReason === null;
  }

  /** Idle within `margin` of the node's idle timeout (its offer's): the node has closed it, or will before a request
   *  gets through. Never while a request is on it; before its first request, idle counts from the earliest end of its
   *  setup (SETUP_MIN_MS). */
  stale(now: number, margin = REUSE_MARGIN_MS): boolean {
    const c = { busy: this.busy, lastUsed: this.lastUsed, spawnedAt: this.spawnedAt };
    return idleTooLong(c, now, this.offer.idle_timeout_s * 1000 - margin) || tooOld(c, now, this.offer.zkapi?.max_connection_s);
  }

  beatDue(now: number, typedAt: number): boolean {
    return beatDue({ busy: this.busy, lastUsed: this.lastUsed, spawnedAt: this.spawnedAt }, now, typedAt);
  }

  renewDue(now: number, typedAt: number): boolean {
    return renewDue({ busy: this.busy, lastUsed: this.lastUsed, spawnedAt: this.spawnedAt }, now, typedAt, this.offer.zkapi?.max_connection_s);
  }

  /** One request line; the connection timer runs until the driver takes it (`onTaken`), then the request's own. */
  send(line: string, requestMs: number, onTaken?: () => void): Promise<SendOutcome> {
    this.busy = true;
    return new Promise((resolve) => {
      let timer = setTimeout(() => finish({ kind: "timeout" }), CONNECT_TIMEOUT_MS);
      let done = false;
      const finish = (o: SendOutcome) => {
        if (done) return;
        done = true;
        this.busy = false;
        this.lastUsed = Date.now();
        clearTimeout(timer);
        this.onLine = null;
        if (o.kind === "timeout") this.close();
        resolve(o);
      };
      this.onLine = (l) => {
        if (/serve: request \d+ read$/.test(l)) {
          if (this.takenAt === 0) this.onSetup("served");
          this.takenAt = Date.now();
          onTaken?.();
          clearTimeout(timer);
          timer = setTimeout(() => finish({ kind: "timeout" }), requestMs);
          return;
        }
        if (!l.startsWith("RESULT ")) return;
        const r = DriverResult.safeParse(parseJson(l.slice(7)));
        finish(r.success ? { kind: "result", r: r.data } : { kind: "closed", reason: "the driver printed a malformed result" });
      };
      void this.closed.then((reason) => finish({ kind: "closed", reason }));
      this.child.stdin!.write(`${line}\n`);
    });
  }

  /** On the sidecar's exit: the driver stops and its run folder goes now (the child's own exit event won't come). */
  dispose(): void {
    this.child.kill();
    rmSync(this.runs, { recursive: true, force: true });
  }

  close(): void {
    this.closedHere = true;
    this.child.kill();
  }
}

export interface RoutstrClientOptions {
  /** PAWS_ROUTSTR_URL / _PUBKEY, read on each call (from the environment or .env.local). */
  config: () => { url?: string; pubkey?: string };
  /** The cached attestation check (near.ts), fetched by this client itself over tor-js. */
  attestation: (model: string) => Promise<AttestationResult>;
  /** Drops a model's cached check (a 421, a TLS key that is not the attested one). */
  dropAttestation: (model: string) => void;
  /** Moves the attestation's Tor client (tor-js) to a new circuit: one retry after a network failure (a bad exit). */
  freshCircuit?: () => void;
  tor: RoutstrTor;
  /** backend/native/routstr (scripts/build-routstr.mjs). */
  driverDir: string;
  record?: RecordEgress;
  now?: () => number;
  /** ZKRoutstr protocol v1's pins (zkapiPins.ts); null without them (no zkAPI). */
  zkPins?: () => ZkPins | null;
  /** A paid connection starts opening (~a minute over Tor), is open, or failed to open: for the app's progress line
   *  and the escape watch (zkapiEscape.ts). */
  onConnection?: (state: ConnectionEvent) => void;
  /** The open paid connection is due for renewal (renewDue): the app answers with llm.prepare {renew}, whose flow
   *  ends it (zkRenew) and pays the next. Unset (the terminal): connections are replaced only when a call needs one. */
  onRenewDue?: () => void;
}

/**
 * opening: a paid connection is being set up. open: the node served the whole setup (the driver took a request).
 * closed: the open connection ended (the lock, its age, a renewal, idle, a failure); the next call opens another.
 * node_failed: the node didn't: unreachable through Tor, or the driver ended before its first request. failed: it
 * ended for a reason on this side (attestation, the route's own Tor, a pin, closed here before use).
 */
export type ConnectionEvent = "opening" | "open" | "closed" | "failed" | "node_failed";

export interface RoutstrState {
  configured: boolean;
  connection: "closed" | "opening" | "open";
  detail?: string;
  lastCall?: CallTimings;
  /** Why the zkAPI note can't pay the next call, and since when (ms) this process has seen it so. */
  hold?: { kind: ZkHoldKind; since: number };
}
/** Where an answered call's time went: the attestation (cached or fetched), the connection (reused, or opened with
 *  2PC-TLS), the request (the node, NEAR and the model's generation) and NEAR's signature fetch. */
export interface CallTimings {
  attestMs: number;
  connectMs: number;
  requestMs: number;
  signatureMs: number;
  /** Inside requestMs: until the driver took the request (its 2PC setup on a new connection), and the driver's own
   *  first-data and total times from the request's stream start (after the TLS handshake). */
  armMs?: number;
  ttftMs?: number;
  streamMs?: number;
}

/** One request on the connection, E2EE to the model key, recorded for Rust's settlement whatever comes back. */
async function exchange(
  conn: Connection,
  modelKey: string,
  id: string,
  messages: readonly { role: string; content: string }[],
  maxTokens: number,
  timeoutMs: number,
  extra: Record<string, unknown>,
  onTaken?: () => void,
): Promise<{ out: SendOutcome; client: ReturnType<typeof newClientKey>; recorded: ZkRecord }> {
  const client = newClientKey();
  const body = { messages: messages.map((m) => ({ role: m.role, content: encryptTo(modelKey, m.content) })), temperature: 0, ...extra };
  const line = JSON.stringify({ model: id, max_tokens: maxTokens, body, e2ee: { client_pub: client.publicHex, model_pub: modelKey } });
  const bodyLen = requestBodyLen(body, conn.offer, id, maxTokens);
  const out = await conn.send(line, timeoutMs, onTaken);
  const recorded: ZkRecord = { model: id, maxTokens, bodyLen, status: null, usage: null };
  conn.zk.records.push(recorded);
  if (out.kind === "result") {
    const sentLen = Buffer.from(out.r.request_b64, "base64").length;
    if (sentLen !== bodyLen) logger.warn(`[routstr] the driver sent ${sentLen} body bytes, not the ${bodyLen} computed`);
    recorded.bodyLen = sentLen;
    recorded.status = out.r.status;
  }
  return { out, client, recorded };
}

/** A 2xx reply's usage into its record, and the node's receipt checked against it and the budget: the problem or null. */
function billReceipt(conn: Connection, pubkey: string, id: string, recorded: ZkRecord, r: DriverResult, usage: Record<string, unknown>): string | null {
  const billed = Usage.safeParse(usage).data;
  if (billed) recorded.usage = { promptTokens: billed.prompt_tokens, completionTokens: billed.completion_tokens };
  const zk = conn.zk;
  const worst = requestWorst(zk.terms, { contextLength: conn.offer.context_lengths?.[id] ?? 0, maxTokens: recorded.maxTokens, bodyLen: recorded.bodyLen });
  const bad = receiptProblem(r, { pubkey, upstream: conn.offer.upstream_models?.[id] ?? id, usage, pay: { terms: zk.terms, worst, spentBefore: zk.spent, budget: zk.budget } });
  if (!bad && r.receipt.zkapi) zk.spent = r.receipt.zkapi.spent_gwei;
  return bad;
}

export class RoutstrClient {
  private conn: Connection | null = null;
  private opening: Promise<Connection> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastError: string | undefined;
  /** Per model: did it refuse response_format (then plain JSON in the text from now on)? */
  private readonly plainJson = new Set<string>();
  private readonly now: () => number;
  private readonly record: RecordEgress;
  /** The credential the next connection is paid with (zkUse), and the closed zkAPI connections Rust hasn't taken. */
  private credential: ZkCredential | null = null;
  private credentialAt = 0;
  /** The nonce of the paid connection being opened, so zkState counts it as open meanwhile. */
  private openingZk: string | null = null;
  private lastCall: CallTimings | undefined;
  /** Why the profile's note can't pay right now (zkapiFlow.ts), for the error the fallback question shows. */
  private noteHold: string | null = null;
  private noteHoldSince = 0;
  /** When llm.prepare last said the user is typing (Date.now()). */
  private typedAt = -Infinity;
  private readonly zkClosed: ZkClosed[] = [];

  constructor(private readonly opts: RoutstrClientOptions) {
    this.now = opts.now ?? Date.now;
    this.record = opts.record ?? (() => {});
    sweepStaleRunDirs();
    process.once("exit", () => this.conn?.dispose());
  }

  private config(): RoutstrConfig | null {
    const c = this.opts.config();
    const parsed = RoutstrConfig.safeParse({ url: c.url?.trim().replace(/\/+$/, ""), pubkey: c.pubkey?.trim().toLowerCase() });
    return parsed.success ? parsed.data : null;
  }

  state(): RoutstrState {
    return {
      configured: this.config() !== null,
      connection: this.conn?.open ? "open" : this.opening ? "opening" : "closed",
      ...(this.lastError ? { detail: this.lastError } : {}),
      ...(this.lastCall ? { lastCall: this.lastCall } : {}),
      ...(this.noteHold !== null ? { hold: { kind: holdKind(this.noteHold), since: this.noteHoldSince } } : {}),
    };
  }

  /** Starts the route's Tor, and opens a queued credential's connection in the background (llm.warm, llm.prepare):
   *  nothing is sent but the setup. `typing`: the user is writing a message (the heartbeat waits for it). */
  warm(model: string, typing = false): void {
    const cfg = this.config();
    if (!cfg) return;
    if (typing) this.typedAt = Date.now();
    void this.opts.tor.proxy().catch(() => {});
    if (!this.credential || this.conn?.open || this.opening) return;
    void this.connection(cfg, model).catch((e: unknown) => {
      this.lastError = e instanceof Error ? e.message.slice(0, 300) : "error";
      logger.warn(`[routstr] warm-up: ${this.lastError}`);
    });
  }

  complete(req: LlmRequestWire): Promise<LlmResponse> {
    const t0 = performance.now();
    const fail = (kind: LlmErrorKind, message: string, retryable: boolean, status?: number): LlmResponse => ({
      ok: false,
      error: { kind, retryable, message: message.slice(0, 300), ...(status === undefined ? {} : { status }) },
      latencyMs: Math.round(performance.now() - t0),
    });
    // The last check before anything leaves the device, whatever the route's state.
    for (const m of req.messages) {
      // our system prompt is checked for values, not for part of a phrase (scanLeftovers: ownText)
      const leaks = scanLeftovers(m.content, undefined, [], { ownText: m.role === "system" });
      if (leaks.length) return Promise.resolve(fail("refused_unmasked", `refused to send unmasked ${leaks.join(", ")}`, false));
    }
    const cfg = this.config();
    if (!cfg) return Promise.resolve(fail("auth", "the Routstr node is not configured (PAWS_ROUTSTR_URL, PAWS_ROUTSTR_PUBKEY in .env.local)", false));
    // Only the note pays the node: without a proof for this call (or an open paid connection), nothing is sent and
    // the caller's fallback order goes on (the user's own NEAR AI key, then OpenRouter, each asked first).
    if (!this.credential && !this.conn?.open && !this.opening) {
      const why = this.noteHold === null ? "no zkAPI note pays the Routstr node" : `your zkAPI note can't pay this reply: ${this.noteHold}`;
      return Promise.resolve(fail(this.noteHold === null ? "unavailable" : "quota", why, false));
    }
    // One request at a time on the one connection (the LLM loop's calls are sequential anyway).
    const run = this.queue.then(async () => {
      // TLS sessions opened ahead for the reply's signature; whatever is left unused is closed with the call.
      const early: Promise<TLSSocket | null>[] = [];
      try {
        return await this.run(req, cfg, t0, fail, early);
      } finally {
        for (const s of early) void s.then((sock) => sock?.destroy());
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(
    req: LlmRequestWire,
    cfg: RoutstrConfig,
    t0: number,
    fail: (kind: LlmErrorKind, message: string, retryable: boolean, status?: number) => LlmResponse,
    early: Promise<TLSSocket | null>[],
  ): Promise<LlmResponse> {
    let resent = false;
    let pinRetried = false;
    const took: CallTimings = { attestMs: 0, connectMs: 0, requestMs: 0, signatureMs: 0 };
    let mark = performance.now();
    const lap = (k: keyof CallTimings) => {
      const n = performance.now();
      took[k] += Math.round(n - mark);
      mark = n;
    };
    for (;;) {
      try {
        const att = await this.attested(req.model);
        lap("attestMs");
        let conn = await this.connection(cfg, req.model);
        if (conn.tlsPin !== att.gatewayTlsFingerprint) {
          // The gateway's attested TLS key changed since the connection was opened: a new connection, pinned to it.
          conn.close();
          await conn.closed;
          conn = await this.connection(cfg, req.model);
        }
        lap("connectMs");
        const id = offerModel(conn.offer, req.model);
        if (!id) return fail("unavailable", `the node does not serve ${req.model}`, false);
        const useFormat = req.responseSchema !== undefined && !this.plainJson.has(req.model);
        const maxTokens = Math.min(req.maxTokens ?? conn.offer.max_tokens_cap, conn.offer.max_tokens_cap);
        const format = useFormat ? { response_format: { type: "json_schema", json_schema: { name: "paws_plan", strict: false, schema: req.responseSchema } } } : {};
        const sentAt = Date.now();
        // Once the driver takes the request (its setup done), the signature's Tor stream and TLS handshake are made
        // while NEAR generates the reply: the fetch then costs one round trip instead of three.
        let sigTls: Promise<TLSSocket | null> | null = null;
        const sendOn = conn;
        const { out, client, recorded } = await exchange(conn, att.modelKey, id, req.messages, maxTokens, req.timeoutMs, format, () => {
          sigTls = torTls(sendOn.proxy, cfg.url, sendOn.isolation, this.record, SIGNATURE_TIMEOUT_MS).catch(() => null);
          early.push(sigTls);
        });
        lap("requestMs");
        if (out.kind === "result") {
          took.armMs = conn.takenAt >= sentAt ? conn.takenAt - sentAt : 0;
          took.ttftMs = out.r.ttft_ms;
          took.streamMs = out.r.total_ms;
        }

        if (out.kind === "timeout") {
          // The cut killed the driver; wait for its exit, so its records are queued and the retry is paid by a new proof
          // instead of finding this connection still marked open (seen live: the retry failed on the dying driver).
          await conn.closed;
          return fail("timeout", "no reply in time from the Routstr node", true);
        }
        if (out.kind === "closed") {
          if (/tls_pin_mismatch/.test(out.reason)) {
            if (pinRetried) return fail("tampered", "the provider's TLS key is not the attested gateway's, after a fresh attestation", false);
            pinRetried = true;
            this.opts.dropAttestation(req.model);
            continue;
          }
          if (/REFUSED|refused|402/.test(out.reason)) return fail("unavailable", `the node refused the request (${out.reason.slice(0, 120)})`, false);
          return fail("network", `the connection to the node closed (${out.reason.slice(0, 120)})`, true);
        }

        const r = out.r;
        const response = Buffer.from(r.response_b64, "base64");
        if (r.status < 200 || r.status >= 300) {
          // Every error head closes the connection; a resend opens a new one.
          const body = parseJson(response.toString("utf8"));
          if (r.status === 421 && !resent) {
            resent = true;
            this.opts.dropAttestation(req.model);
            continue;
          }
          if (r.status === 400 && useFormat && !resent && isResponseFormatRejection(body)) {
            resent = true;
            this.plainJson.add(req.model);
            logger.info(`[llm] ${req.model}: plain JSON in the text (response_format refused)`);
            continue;
          }
          const type = ApiError.safeParse(body).data?.error.type ?? null;
          const what = `HTTP ${r.status}${type ? ` ${type}` : ""}`;
          if (r.status === 401 || r.status === 403) return fail("auth", `NEAR refused the node's key (${what})`, false, r.status);
          if (r.status === 402) return fail("quota", `no credits left on the node's key (${what})`, false, r.status);
          if (r.status === 421) return fail("unavailable", `the attested model key is no longer served (${what})`, true, r.status);
          if (r.status === 429) return type === "service_overloaded" ? fail("unavailable", `the model is overloaded (${what})`, true, r.status) : fail("rate_limited", `rate limited (${what})`, true, r.status);
          if (r.status >= 500) return fail("unavailable", `the model service failed (${what})`, true, r.status);
          return fail("bad_request", `the request was refused (${what})`, false, r.status);
        }

        const stream = readStream(response.toString("utf8"));
        if (!stream.usage) return fail("tampered", "the reply carries no usage event", false);
        let content = "";
        try {
          content = stream.sealed.map((s) => client.open(s)).join("");
        } catch {
          this.opts.dropAttestation(req.model);
          return fail("tampered", "the reply failed decryption (not encrypted to our per-request key)", false);
        }
        const upstream = conn.offer.upstream_models?.[id] ?? id;
        const bad = billReceipt(conn, cfg.pubkey, id, recorded, r, stream.usage);
        if (bad) return fail("tampered", bad, false);
        if (!stream.id) return fail("tampered", "the reply has no id to fetch its signature by", false);
        const unsigned = await this.signatureProblem(cfg, conn, r.sid, stream.id, upstream, { request: Buffer.from(r.request_b64, "base64"), response, modelKey: att.modelKey }, sigTls);
        lap("signatureMs");
        this.lastCall = took;
        const s = (ms = 0) => `${(ms / 1000).toFixed(1)} s`;
        logger.info(`[routstr] call: attest ${s(took.attestMs)} · connect ${s(took.connectMs)} · request ${s(took.requestMs)} (setup ${s(took.armMs)}, first data ${s(took.ttftMs)}) · signature ${s(took.signatureMs)}`);
        if (unsigned) {
          if (unsigned.kind === "tampered") this.opts.dropAttestation(req.model);
          return fail(unsigned.kind, unsigned.why, false);
        }
        if (content === "") return fail("unavailable", "the model returned no text", true);
        const usage = Usage.safeParse(stream.usage).data;
        return {
          ok: true,
          content,
          model: upstream,
          latencyMs: Math.round(performance.now() - t0),
          ...(usage ? { usage: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens } } : {}),
          via: { route: "node", ...(r.receipt.zkapi ? { chargeGwei: r.receipt.zkapi.charge_gwei } : {}), timings: took },
        };
      } catch (e) {
        if (e instanceof RouteError) {
          this.lastError = e.message;
          return fail(e.kind, e.message, e.retryable);
        }
        // A bug guard: no request text in the message.
        return fail("network", `the Routstr route failed (${e instanceof Error ? e.name : "error"})`, true);
      }
    }
  }

  /** For Rust (internal.zkapi.use): the next connection is paid with this credential, on exactly its offer. */
  zkUse(cred: ZkCredential): void {
    this.noteHold = null;
    this.credential = cred;
    this.credentialAt = this.now();
  }

  /** zkapiFlow.ts: why the note can't pay the next call, or null (no note, or it pays). */
  zkHold(reason: string | null): void {
    // Since when: kept while the same kind of hold repeats, so "waiting since 03:14" doesn't move with each retry.
    if (reason !== null && (this.noteHold === null || holdKind(this.noteHold) !== holdKind(reason))) this.noteHoldSince = this.now();
    this.noteHold = reason;
  }

  /** For Rust (internal.zkapi.state): the open paid connection's nonce, whether a credential waits, and the closed
   *  paid connections to settle. They stay queued until Rust confirms it kept their records (zkRecorded). */
  async zkState(): Promise<{ open: string | null; queued: boolean; closed: ZkClosed[] }> {
    // A paid connection idle past the node's timeout is over: close it so its records are queued below and the next
    // call is paid by a new proof, instead of being sent on a connection the node has closed.
    await this.retireStale(RETIRE_MARGIN_MS);
    // A credential whose offer is about to expire would be refused at setup: drop it (never sent, so never reserved;
    // the flow forgets it on serverd's 404 and proves again).
    if (this.credential && this.now() - this.credentialAt > ZK_CREDENTIAL_TTL_MS) this.credential = null;
    const open = (this.conn?.open && this.conn.zk.nonceC) || this.openingZk;
    return { open: open || null, queued: this.credential !== null, closed: [...this.zkClosed] };
  }

  /** Closes the open connection if it has been idle past the node's timeout, and waits until it is closed. */
  private async retireStale(margin = REUSE_MARGIN_MS): Promise<void> {
    const conn = this.conn;
    if (!conn?.open || !conn.stale(this.now(), margin)) return;
    conn.close();
    await conn.closed;
    // The close handler (openConnection) queued its records first: it was registered before this wait.
  }

  /** Ends the open paid connection (a session's exit): its records are queued for Rust before the process goes. */
  async zkEnd(): Promise<void> {
    const conn = this.conn;
    if (!conn?.open) return;
    conn.close();
    await conn.closed;
  }

  /** The flow's renewal: ends the open paid connection if it is still due for renewal (the user may have started
   *  typing since it was asked for); whether it did. */
  async zkRenew(): Promise<boolean> {
    const conn = this.conn;
    if (!conn?.open || !conn.renewDue(this.now(), this.typedAt)) return false;
    logger.info("[routstr] renewing the paid connection before the node's age limit");
    conn.close();
    await conn.closed;
    return true;
  }

  /** For Rust (internal.zkapi.recorded): the closed connection's records are in the journal; drop them here. */
  zkRecorded(nonceC: string): void {
    const i = this.zkClosed.findIndex((c) => c.nonceC === nonceC);
    if (i >= 0) this.zkClosed.splice(i, 1);
  }

  /** For Rust (internal.zkapi.fetch): one GET on the node's public gateway over the route's Tor, on its own circuit. */
  async zkFetch(f: ZkFetch): Promise<{ status: number; body: string }> {
    const cfg = this.config();
    if (!cfg) throw new Error("the Routstr node is not configured");
    return torGet(await this.opts.tor.proxy(), `${cfg.url}${zkPath(f)}`, randomUUID(), this.record);
  }

  /** For Rust (internal.zkapi.clearance): POST /v2/withdraw/clearance with a kind-2 ownership proof (protocol v1 §8). */
  async zkClearance(body: string): Promise<{ status: number; body: string }> {
    const cfg = this.config();
    if (!cfg) throw new Error("the Routstr node is not configured");
    return torGet(await this.opts.tor.proxy(), `${cfg.url}/v2/withdraw/clearance`, randomUUID(), this.record, 60_000, body);
  }

  /** The model's passed attestation with the gateway's TLS key bound, or a RouteError. */
  private async attested(model: string): Promise<AttestationResult & { modelKey: string; gatewayTlsFingerprint: string }> {
    let att = await this.opts.attestation(model);
    // The report or Intel's collateral could not be fetched: often one Tor exit's DNS. One retry on a new circuit,
    // before the service falls back (it falls back on the first network error, so the loop's own retry never comes).
    if (!att.ok && att.transient && this.opts.freshCircuit) {
      this.opts.freshCircuit();
      att = await this.opts.attestation(model);
    }
    if (!att.ok) throw new RouteError(att.transient ? "network" : "attestation", `model attestation failed: ${att.detail}`, att.transient);
    if (!att.modelKey || !att.gatewayTlsFingerprint) throw new RouteError("attestation", "the gateway's TLS key is not bound in its attestation", false);
    return { ...att, modelKey: att.modelKey, gatewayTlsFingerprint: att.gatewayTlsFingerprint };
  }

  /** The open connection, a new one on the queued credential (concurrent callers share one opening), or a RouteError:
   *  a reopen (an error head, a new TLS pin) needs a new proof. */
  private async connection(cfg: RoutstrConfig, model: string): Promise<Connection> {
    await this.retireStale();
    if (this.conn?.open) return this.conn;
    if (this.opening) return this.opening;
    const cred = this.credential;
    if (!cred) throw new RouteError("unavailable", "the paid connection closed during this call; the next call is paid by a new proof", true);
    // Reported as opening from the moment the credential is taken, through attestation and Tor: otherwise zkState
    // would show neither a credential nor a connection, and a flow running meanwhile would forget it (serverd's 404,
    // nothing reserved yet) and prove another, leaving this connection unknown to Rust's journal.
    this.credential = null;
    this.openingZk = cred.nonceC;
    this.tell("opening");
    // "open" comes from the connection itself, once the node served its setup (openWith).
    this.opening = this.openConnection(cfg, model, cred)
      .catch((e: unknown) => {
        this.tell(e instanceof NodeUnreachable ? "node_failed" : "failed");
        throw e instanceof NodeUnreachable ? new RouteError("network", e.message, true) : e;
      })
      .finally(() => {
        this.opening = null;
        this.openingZk = null;
      });
    return this.opening;
  }

  private tell(state: ConnectionEvent): void {
    this.opts.onConnection?.(state);
  }

  private async openConnection(cfg: RoutstrConfig, model: string, cred: ZkCredential): Promise<Connection> {
    const att = await this.attested(model);
    let proxy: URL;
    try {
      proxy = await this.opts.tor.proxy();
    } catch (e) {
      throw new RouteError("network", `the route's Tor: ${e instanceof Error ? e.message : "failed"}`, true);
    }
    // A new circuit group per connection: the node can't link one connection's Tor exit to another's.
    const isolation = randomUUID();
    return this.openWith(cfg, model, att, proxy, isolation, cred);
  }

  private async openWith(
    cfg: RoutstrConfig,
    model: string,
    att: AttestationResult & { modelKey: string; gatewayTlsFingerprint: string },
    proxy: URL,
    isolation: string,
    cred: ZkCredential,
  ): Promise<Connection> {
    const credential = cred.request;
    // The credential runs on exactly the offer it binds (Rust fetched and checked it).
    const { raw, offer } = verifyOffer(cred.offer, cfg.pubkey);
    const pins = (this.opts.zkPins ?? zkPins)();
    const problem = pins ? zkOfferProblem(offer, pins) : "this checkout has no zkAPI pins";
    if (problem || !pins) throw new RouteError("tampered", problem ?? "no zkAPI pins", false);
    const zk: ZkConnection = { nonceC: cred.nonceC, budget: cred.budgetGwei, terms: pins.terms, spent: 0, records: [] };
    const id = offerModel(offer, model);
    if (!id) throw new RouteError("unavailable", `the node does not serve ${model}`, false);

    const runs = mkdtempSync(runDirPrefix());
    const offerFile = join(runs, "offer.json");
    writeFileSync(offerFile, raw, { mode: 0o600 });
    let gate: Gate;
    try {
      gate = await openGate(proxy, `${new URL(cfg.url).hostname}:443`, isolation, this.record);
    } catch (e) {
      rmSync(runs, { recursive: true, force: true });
      throw new NodeUnreachable(`the node: ${e instanceof Error ? e.message.slice(0, 160) : "unreachable"}`);
    }
    const bin = (name: string) => join(this.opts.driverDir, "target", "release", process.platform === "win32" ? `${name}.exe` : name);
    const conn = new Connection(offer, att.gatewayTlsFingerprint, proxy, isolation, zk, gate, runs, {
      driverDir: this.opts.driverDir,
      credential,
      // The driver's whole environment: no other key of the sidecar reaches upstream code. CU_TRACE=1 (diagnostics):
      // a timestamp per control frame, its type only, into the debug log (PAWS_DEBUG=1).
      env: {
        PATH: process.env.PATH ?? "", CU_PROVER: bin("cu-prover"), CU_2PC: bin("cu-2pc"), CU_AUTH: credential, HTTPS_PROXY: gate.url, HTTP_PROXY: gate.url, NODE_USE_ENV_PROXY: "1",
        ...(process.env.CU_TRACE === "1" ? { CU_TRACE: "1" } : {}),
      },
      args: [
        "--serve",
        "--node", cfg.url,
        "--node-pubkey", cfg.pubkey,
        "--trusted-host", ROUTSTR_UPSTREAM_HOST,
        "--offer-file", offerFile,
        "--tls-pin", att.gatewayTlsFingerprint,
        "--model", id,
        "--max-tokens", String(offer.max_tokens_cap),
        "--http", "2",
        "--runs-dir", runs,
        "--nonce-c", zk.nonceC,
      ],
    }, (outcome) => this.tell(outcome === "served" ? "open" : outcome === "closed_by_node" ? "node_failed" : "failed"));
    this.conn = conn;
    this.lastError = undefined;
    let renewAsked = -Infinity;
    const heartbeat = setInterval(() => {
      if (this.conn !== conn || !conn.open) return;
      const now = Date.now();
      if (this.opts.onRenewDue && now - renewAsked >= RENEW_ASK_EVERY_MS && conn.renewDue(now, this.typedAt)) {
        renewAsked = now;
        this.opts.onRenewDue();
      }
      if (!conn.beatDue(now, this.typedAt)) return;
      const beat = this.queue.then(() => this.beat(conn, model, cfg.pubkey));
      this.queue = beat.catch(() => {});
    }, HEARTBEAT_CHECK_MS);
    heartbeat.unref();
    void conn.closed.then((reason) => {
      clearInterval(heartbeat);
      // The proof's budget (the deployment's request_charge_cap) against what the node's receipts say was spent.
      logger.info(`[routstr] connection closed (${reason.slice(0, 120)}): ${zk.records.length} requests, ${zk.spent} of ${zk.budget} gwei spent`);
      if (this.conn === conn) {
        this.conn = null;
        this.tell("closed");
      }
      this.zkClosed.push({ nonceC: zk.nonceC, records: zk.records, reason: reason.slice(0, 300) });
    });
    return conn;
  }

  /** One heartbeat (HEARTBEAT_IDLE_MS): paid and billed like any request, its reply unread and unsigned (nothing of it
   *  is used). Quiet: a failed beat leaves the connection to its usual ends, a receipt that doesn't add up closes it. */
  private async beat(conn: Connection, model: string, pubkey: string): Promise<void> {
    // Checked again: a call queued before this beat may have used or closed the connection.
    if (this.conn !== conn || !conn.open || !conn.beatDue(Date.now(), this.typedAt) || conn.stale(this.now(), RETIRE_MARGIN_MS)) return;
    const id = offerModel(conn.offer, model);
    const att = await this.opts.attestation(model);
    if (!id || !att.ok || !att.modelKey || att.gatewayTlsFingerprint !== conn.tlsPin) return;
    const { out, recorded } = await exchange(conn, att.modelKey, id, [{ role: "user", content: HEARTBEAT_TEXT }], 1, HEARTBEAT_TIMEOUT_MS, {});
    if (out.kind !== "result") return void logger.info(`[routstr] heartbeat: ${out.kind}`);
    const stream = readStream(Buffer.from(out.r.response_b64, "base64").toString("utf8"));
    const bad = out.r.status === 200 ? (stream.usage ? billReceipt(conn, pubkey, id, recorded, out.r, stream.usage) : "no usage event") : null;
    if (bad) {
      logger.warn(`[routstr] heartbeat: ${bad}; the connection is closed`);
      conn.close();
    }
  }

  /** NEAR's signature over our exact request and the exact reply, from the node's endpoint; null when it verifies. */
  private async signatureProblem(
    cfg: RoutstrConfig,
    conn: Connection,
    sid: string,
    chatId: string,
    upstream: string,
    expect: { request: Uint8Array; response: Uint8Array; modelKey: string },
    ready: Promise<TLSSocket | null> | null,
  ): Promise<{ kind: LlmErrorKind; why: string } | null> {
    // The connection's sid: the node serves a signature only to a caller that holds a session (protocol v1 §5).
    const path = `/v1/confidential/signature/${encodeURIComponent(chatId)}?model=${encodeURIComponent(upstream)}&signing_algo=ed25519&sid=${encodeURIComponent(sid)}`;
    // The first try on the session opened ahead (if it is still open), any retry on a new one.
    let first = ready;
    const got = await fetchSignature(async () => {
      const tls = first ? await first : null;
      first = null;
      return torGet(conn.proxy, `${cfg.url}${path}`, conn.isolation, this.record, SIGNATURE_TIMEOUT_MS, undefined, tls);
    });
    if ("why" in got) return { kind: "unavailable", why: got.why };
    const why = replySignatureProblem(parseJson(got.body), { model: upstream, ...expect });
    return why ? { kind: "tampered", why } : null;
  }
}
