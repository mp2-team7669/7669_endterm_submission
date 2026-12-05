/**
 * Local bridge for RPC, transaction preparation and broadcast, and model calls.
 *
 * The desktop app and terminal talk to this process over stdin/stdout, one JSON object per line.
 * Logs go to stderr. Rust owns wallet management and signing. This process prepares with public
 * sender data and verifies signed bytes before broadcast.
 *
 * The desktop backend_call refuses internal methods. The scheduler always uses the Sepolia RPC
 * regardless of the active network selector.
 *
 * Remote RPC requests go only through Tor (rpcTransport.ts: nothing is sent until Tor is ready, and
 * never over a direct connection); a localhost endpoint (HELIOS / LOCAL modes) stays on this computer.
 * The webview only ever sees RPC URLs as scheme://host/… (they can hold API keys).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { checkoutFile } from "../src/checkoutFile";
import { createPublicClient, encodeFunctionData, getAddress, http, isAddress, isHex, formatUnits, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { sepolia as viemSepolia } from "viem/chains";
import { lookupEns, resolveEns, resolverNotice, reverseEns } from "../src/chain/ens";
import { encodeAggregate3, encodeCall, padAddress, SELECTORS } from "../src/chain/encoding";
import { getChain, SEPOLIA } from "../src/chain/config";
import {
  POOL_ASP_ORIGIN,
  POOL_CONTRACTS,
  POOL_NATIVE_ETH,
  POOL_RELAYER_ORIGIN,
  readPoolAccount,
  readPoolAspCid,
  readPoolCommitmentState,
  readPoolFeeSuggestion,
  readPoolFinalNonce,
  readPoolKeystoreLeaves,
  readPoolNullifierState,
  readPoolReceipt,
  readPoolCallGas,
  readPoolReceiptWithLogs,
  readPoolRootsKnown,
  readPoolScan,
  readPoolState,
  readPoolStateLeaves,
  type PoolReader,
  type TreeCache,
} from "../src/chain/pool";
import { updatePoolTreeCache, type PoolTree } from "../src/chain/poolTreeCache";
import { ensurePinnedArtifacts, IPFS_GATEWAYS, IPFS_HOSTS } from "../src/chain/poolArtifacts";
import { checkAspCid, readAspSnapshot } from "../src/chain/poolAspSnapshot";
import { loadConfig, loadEnvLocal, MODELS_DIR, modelLoaders, ROUTSTR_DIR } from "../cli/paws/context";
import { assertReadMethod } from "../src/chain/readRpc";
import { runAlignmentCheck, Trace } from "../src/security/alignmentCheck";
import { runPromptGuard } from "../src/security/promptGuard";
import { scanDocumentTexts, scanInput } from "../src/pipeline/documents/scan";
import { englishWords } from "../src/pipeline/intent/likelyPhrase";
import { createRpcClient, isLoopbackHost, type RpcClient } from "../src/chain/rpc";
import { redactRpcUrl } from "../src/chain/endpoint";
import { logger } from "../src/utils/logger";
import { createRpcTransport, routeOf, serviceFetcher } from "./rpcTransport";
import { parseScanRequest, scanIncoming, type ProvenAccount } from "../src/chain/incoming";
import { delegatedCredentialsRefusedEvent, insufficientBalanceEvent, minuteBucket, policyViolationEvent } from "../src/notifications/events";
import type { NotificationEventInput } from "../src/schemas/notifications";
import { getReceiptDetails, outcomeOf, statusNow, trackedFromHash } from "../src/chain/watch";
import { findReplacement, type Replacement } from "../src/chain/replacement";
import { broadcastSignedTransfer, sendOnce } from "../src/tx/broadcast";
import { atomicSwapStatus, broadcastBatch, prepareAtomicSwapBatch, prepareBatch, prepareCall, prepareRevoke, verifySignedBatch, type PreparedBatch } from "../src/tx/batch";
import { broadcastRegister, prepareRegister, readAnnouncements, readMetaAddress } from "../src/tx/stealth";
import { broadcastVault, prepareVault } from "../src/tx/vault";
import { prepareEthTransfer, TransferError, type PreparedTransfer } from "../src/tx/send";
import { acceptSignedTransfer, type SignedTransfer } from "../src/tx/sign";
import { broadcastSweep, prepareSweep, sweepBalance, sweepState, txFacts } from "../src/tx/sweep";
import { transactionRoot } from "../src/wallet/localPaths";
import { broadcastRedemption, dispositionOf, prepareRedemption, readFramework, reconcileTransfer } from "../src/schedule/execute";
import { ATOMIC_VENUE_IDS, readCodeHash, readToken } from "../src/swap/atomicPins";
import { DELEGATOR } from "../src/tx/delegator";
import { acquireLease, LeaseBusyError, releaseLease } from "../src/schedule/lease";
import { dueOccurrences, isRecurrence, nextOccurrences, RECURRENCES, type Recurrence, type RecurrenceRule } from "../src/schedule/recurrence";
import { checkSwapPolicy, checkTransferPolicy, Swap, Transfer } from "../src/tx/policy";
import { assertNoDelegatedFields } from "../src/schedule/signing";
import { erc20Abi, getQuote, getToken, MAX_SLIPPAGE_BPS, MULTICALL3, NATIVE_ETH, TOKENS, VENUES, type Quote } from "../src/swap/aggregator";
import { attachSignedStep, broadcastStep, MAX_TX_USD, prepareSwap, publicView, shortError, simulatePreparedSwap, swapSender, transactionState, unsignedStep, type Step } from "../src/swap/execute";
import { EXPLORER, makeClient, RPC_MODES, rpcUrl, rpcUrls, type RpcMode } from "../src/swap/network";
import { BYBIT_REST, BINANCE_REST, COINBASE_REST, createCoinbaseMarket } from "../src/market/coinbase";
import { COINBASE_FX_URL, createFxFeed, FRANKFURTER_FX_BASE } from "../src/market/fx";
import { ChartRange, MarketSourcePreference, MarketSymbol } from "../src/market/schema";
import { BINANCE_ETH_TICKER, BYBIT_ETH_TICKER, COINBASE_TICKER, createPriceFeed } from "../src/prices/feed";
import { checkQuery, DUCKDUCKGO_URL, EXA_URL, exaApiKey, FIRECRAWL_URL, firecrawlApiKey, isKeyedProvider, isKeylessProvider, type KeyedProvider, MARGINALIA_URL, searchApiKey, searchWith, TAVILY_URL, webSearch, webSearchStatus, WIKIPEDIA_URL } from "../src/web/search";
import { llmService } from "../src/llm/service";
import { ZkCredential, ZkFetch } from "../src/llm/routstr";
import { zkPins } from "../src/llm/zkapiPins";
import { endConnection, prepareZk, settleForExit, ZkStepLoop, type ZkChain, type ZkOutcome } from "../src/llm/zkapiFlow";
import { type EscapeReason, OperatorWatch } from "../src/llm/zkapiEscape";
import { NEAR_BASE_URL } from "../src/llm/near";
import { OPENROUTER_BASE_URL } from "../src/llm/openrouter";
import { INTEL_HOSTS } from "../src/llm/dcap";
import { EXIT_REFUSED } from "../src/llm/tor";
import { createCircuits } from "./circuits";
import { createEgressLog, onRoute, routedFetch, routedTor, type Route } from "./egress";
import { createQuoteCache } from "./quoteCache";
import { appliesToAll, createVerifiedFetch, type ReadPolicy } from "./verifiedFetch";
import { createCodeCache } from "../src/verify/codeCache";
import { createConsensus } from "../src/verify/consensus";
import { VERIFY_ENDPOINTS, VERIFY_HOSTS } from "../src/verify/endpoints";
import { createProofProvider } from "../src/verify/proofs";
import { createRecall } from "../src/verify/recall";
import { UNVERIFIED_MESSAGE } from "../src/verify/unverified";
import { createVerifier, HISTORY_REACH, type Verifier } from "../src/verify/verifier";
import { pipelineOptions, toolGuardConfig } from "../src/security/switches";
import { voiceConfig } from "../src/speech/config";
import { reviewEdited, transcribeRecording } from "./voice";
import { createNewsFeed, NEWS_SOURCES } from "../src/news/feed";

console.log = console.error; // keep stdout for protocol messages only
// The same for info/debug logs (utils/logger.ts uses console.info): one non-JSON line on stdout breaks the protocol.
console.info = console.error;
console.debug = console.error;

// Notification events found while handling one request. They travel to Rust on that request's
// reply (`events`); the Rust notification manager validates and stores them. Node never writes
// notifications itself and cannot produce transaction-success events.
const requestEvents = new AsyncLocalStorage<NotificationEventInput[]>();
function emitEvent(make: () => NotificationEventInput) {
  try {
    requestEvents.getStore()?.push(make());
  } catch (e) {
    // an invalid event is dropped, so it never changes the request's own result, but it is a producer
    // bug: say so (the error's name only; its message can carry the event's amounts or addresses)
    logger.warn("notification event dropped", { reason: e instanceof Error ? e.name : typeof e });
  }
}

const vault = transactionRoot();

let mode: RpcMode = "SEPOLIA";
const managed = process.env.PAWS_BROKER_MANAGED === "1";
const development = !managed || process.env.PAWS_BROKER_DEV === "1";
const modeUrls = new Map(RPC_MODES.map((m) => [m, rpcUrls(m)]));
const endpoints = new Map(RPC_MODES.map((m) => [m, modeUrls.get(m)![0]!]));
const sepoliaUrl = appliesToAll(modeUrls.get("SEPOLIA")!);
const configuredUrls = new Set(
  Array.from(modeUrls.values()).flat().map((value) => (URL.canParse(value) ? new URL(value).href : value)),
);
const networkOperation = new AsyncLocalStorage<string>();
const egress = createEgressLog();
const fetchRpc: typeof fetch = async (input, init) => {
  const url = String(input);
  const route = transport.route(url);
  if (!URL.canParse(url) || !configuredUrls.has(new URL(url).href) || (!development && route === "direct-local")) {
    throw new Error("The RPC destination is outside the configured wallet network.");
  }
  const start = Date.now();
  let outcome = "error";
  try {
    const response = await transport.fetch(input, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) throw new Error("RPC redirects are refused.");
    outcome = response.ok ? "response" : "http_error";
    return response;
  } finally {
    egress.record({ service: networkOperation.getStore() ?? "ethereum_rpc", route, elapsedMs: Date.now() - start, outcome });
  }
};
// How RPC requests travel (rpcTransport.ts): remote endpoints only through Tor, localhost directly.
// Only the transport: which endpoint each client below uses does not depend on it. TorJS keeps its
// state next to the wallet vault. Tor starts now when any endpoint in use is remote (always, with the
// public default), else on the first remote request. Its state goes to stderr (the terminal running
// `pnpm dev`); `pnpm transport` shows the same rules from a terminal.
const transportStarted = Date.now();
/** The current request's Tor circuit group (isolationFor), read by the transport for every RPC request. */
const isolation = new AsyncLocalStorage<string>();
const transport = createRpcTransport({
  isolationKey: () => isolation.getStore(),
  mode: process.env.PAWS_RPC_TRANSPORT,
  storageDir: join(dirname(vault), "tor-js"),
  startNow: process.env.PAWS_BROKER_START_IDLE !== "1" && RPC_MODES.some((m) => routeOf("TOR", endpoints.get(m)!) === "tor"),
  onStateChange: (s) => logTransport(`${s.state}${s.state === "ready" ? ` after ${((Date.now() - transportStarted) / 1000).toFixed(1)} s` : ""}${s.error ? ` (${s.error})` : ""}`),
});
process.on("exit", () => transport.close());
function logTransport(text: string) {
  process.stderr.write(`[paws] RPC transport ${transport.mode}: ${text}\n`);
}
{
  const s = transport.status();
  const where =
    transport.mode === "TOR"
      ? `remote https RPC only through Tor, nothing sent until ready, never direct; localhost RPC stays on this computer. Sepolia endpoint: ${transport.route(rpcUrl("SEPOLIA"))}`
      : "every RPC request is refused";
  logTransport(`${s.state}; ${where}${s.error ? ` (${s.error})` : ""}`);
}

// Verified reads (src/verify): balances, nonces, receipts, headers and eth_call answered from proofs
// against the Ethereum consensus, for the remote Sepolia endpoint. Proof requests go through the same
// Tor transport (on the circuit of the account the request concerns), only to the fixed hosts in
// VERIFY_ENDPOINTS, and into the same egress log. Loopback endpoints (Anvil, Helios) are not verified.
const verifyRoute: Route = { service: "verify", hosts: VERIFY_HOSTS, protocol: "https:", route: "tor" };
const fetchVerify: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  onRoute(url, verifyRoute);
  const once = async () => {
    const start = Date.now();
    let outcome = "error";
    try {
      const response = await transport.fetch(url, { ...init, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        outcome = "redirect_refused";
        throw new Error("Redirects are refused.");
      }
      outcome = response.ok ? "response" : "http_error";
      return response;
    } finally {
      egress.record({ service: "verify", route: "tor", elapsedMs: Date.now() - start, outcome });
    }
  };
  // A request that fails on the way, or that this exit is refused for (403, 429), is sent once more:
  // the transport has already moved this circuit group to a new circuit. Answers are proof-checked, so
  // a repeat can't change what is believed; the beacon API has no second source to fall back to.
  try {
    const response = await once();
    if (!EXIT_REFUSED.has(response.status) && response.status < 500) return response;
  } catch (e) {
    if (init?.signal?.aborted || (e instanceof Error && e.message === "Redirects are refused.")) throw e;
  }
  return once();
};
let verifierStart: Promise<Verifier> | null = null;
let verifierState: Verifier | null = null;
const proofs = createProofProvider({ urls: VERIFY_ENDPOINTS.rpcs, fetch: fetchVerify, hedgeMs: 8_000, timeoutMs: 35_000 });
function startVerifier(): Promise<Verifier> {
  verifierStart ??= (async () => {
    const storageDir = join(dirname(vault), "verify");
    const consensus = await createConsensus({ endpoints: VERIFY_ENDPOINTS, fetch: fetchVerify, rpc: proofs.call, storageDir });
    // Calls naming only these (listed contracts and tokens) may be remembered on disk (recall.ts).
    const publicAddresses = new Set(
      [MULTICALL3, ...TOKENS.map((t) => t.address), ...VENUES.flatMap((v) => [v.router, v.weth, ...(v.quoter ? [v.quoter] : [])])]
        .filter((a) => a !== NATIVE_ETH)
        .map((a) => a.toLowerCase()),
    );
    verifierState = createVerifier({
      consensus,
      proofs,
      codeCache: createCodeCache(join(storageDir, "code")),
      upstream: proofs.call,
      recall: createRecall({ file: join(storageDir, "recall.json") }),
      publicAddresses,
    });
    return verifierState;
  })();
  // a failed start is retried on the next read
  verifierStart.catch(() => {
    verifierStart = null;
  });
  return verifierStart;
}
/** Display reads may fall back to the RPC's answer (labelled); everything else fails closed. */
const readPolicy = new AsyncLocalStorage<ReadPolicy>();
/** English words for the mistyped-seed-phrase check in the document scan (the app's tokenizer, read once). */
let documentEnglishWords: Promise<ReadonlySet<string> | undefined> | null = null;
function documentEnglish(): Promise<ReadonlySet<string> | undefined> {
  documentEnglishWords ??= readFile(checkoutFile("backend/assets/models/tokenizer_v2.json", new URL("../assets/models/tokenizer_v2.json", import.meta.url)), "utf8")
    .then((t) => englishWords(JSON.parse(t)), () => undefined);
  return documentEnglishWords;
}

const DISPLAY_METHODS = new Set(["balances", "internal.network.read", "internal.chain.scan", "internal.stealth.announcements"]);
/** The methods of display reads that used the RPC's answer, for the request in progress. */
const unverifiedReads = new AsyncLocalStorage<string[]>();
let unverifiedTotal = 0;
let lightClientEnabled = true;
/** Display reads that used the RPC's answer, per JSON-RPC method (network.health). */
const fallbackByMethod = new Map<string, number>();
const verifiedSepoliaOptions = {
  upstream: fetchRpc,
  verifier: startVerifier,
  applies: (url: string) => sepoliaUrl(url) && transport.route(url) === "tor",
  policy: () => readPolicy.getStore() ?? "signing",
  onUnverified: (method: string) => {
    unverifiedTotal++;
    fallbackByMethod.set(method, (fallbackByMethod.get(method) ?? 0) + 1);
    unverifiedReads.getStore()?.push(method);
  },
} satisfies Parameters<typeof createVerifiedFetch>[0];
const fetchChain = createVerifiedFetch({ ...verifiedSepoliaOptions, enabled: () => lightClientEnabled });
const fetchAtomicSwap = createVerifiedFetch({ ...verifiedSepoliaOptions, policy: () => "signing" });
/** Whether reads on the selected endpoint are verified (the remote Sepolia endpoint only). */
const verifiedMode = () => mode === "SEPOLIA" && transport.route(endpoints.get("SEPOLIA")!) === "tor";

function loopbackForkActive(): boolean {
  if (!development || mode !== "SEPOLIA") return false;
  if (process.env.PAWS_POOL_UNVERIFIED_FORK !== "1") return false;
  const endpoint = endpoints.get("SEPOLIA");
  return !!endpoint && URL.canParse(endpoint) && isLoopbackHost(new URL(endpoint).hostname);
}

async function poolVerifier(): Promise<PoolReader> {
  if (loopbackForkActive()) {
    const rpc = createRpcClient(modeUrls.get("SEPOLIA")!, { fetch: fetchChain, timeoutMs: 60_000 });
    return {
      request(method, params) {
        if (method === "eth_getBlockByNumber" && (params[0] === "finalized" || params[0] === "safe")) {
          return rpc.request(method, ["latest", params[1] ?? false]);
        }
        return rpc.request(method, params);
      },
    };
  }
  if (!verifiedMode() || !lightClientEnabled) {
    throw new Error("Privacy pool reads require Sepolia over Tor with the light client enabled.");
  }
  await transport.whenReady();
  return startVerifier();
}

function poolServiceBase(defaultOrigin: string, loopbackEnv: string | undefined): string {
  if (loopbackForkActive() && loopbackEnv && URL.canParse(loopbackEnv)) {
    const parsed = new URL(loopbackEnv);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHost(parsed.hostname)) {
      return loopbackEnv.replace(/\/$/, "");
    }
  }
  return defaultOrigin;
}

async function poolRawFetch(
  routeKey: "poolArtifacts" | "poolAsp" | "poolRelay",
  url: string,
  init: RequestInit,
  loopbackEnv: string | undefined,
): Promise<Response> {
  if (loopbackForkActive() && loopbackEnv && URL.canParse(loopbackEnv) && URL.canParse(url)) {
    const parsed = new URL(url);
    const expected = new URL(loopbackEnv);
    if (parsed.origin === expected.origin && isLoopbackHost(parsed.hostname)) {
      return globalThis.fetch(url, { ...init, redirect: "manual" });
    }
  }
  await transport.whenReady();
  return routedFetch(routes[routeKey], egress, serviceTor)(url, init);
}

async function poolServiceJson(
  routeKey: "poolArtifacts" | "poolAsp" | "poolRelay",
  url: string,
  init: RequestInit,
  loopbackEnv: string | undefined,
  attempts: number,
): Promise<unknown> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await poolRawFetch(routeKey, url, { ...init, signal: AbortSignal.timeout(25_000) }, loopbackEnv);
      if (EXIT_REFUSED.has(response.status) || response.status >= 500) {
        await response.body?.cancel();
        if (!loopbackForkActive()) serviceTor.freshCircuit();
        lastError = new Error(`Service ${routeKey} answered HTTP ${response.status}.`);
        continue;
      }
      if (!response.ok) {
        const txt = await response.text();
        throw new Error(`Service ${routeKey} answered HTTP ${response.status}: ${txt.slice(0, 160)}`);
      }
      return await response.json();
    } catch (e) {
      lastError = e;
      if (!loopbackForkActive()) serviceTor.freshCircuit();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** The provider's gas estimate for a pool call, on the sender's own circuit. */
async function poolCallGas(target: "entrypoint" | "vault", from: Address, data: Hex, value: Hex) {
  if (loopbackForkActive()) return readPoolCallGas(await poolVerifier(), target, from, data, value);
  await transport.whenReady();
  return isolation.run(circuits.group(from), () =>
    readPoolCallGas({ request: (method, params) => proofs.call(method, params) }, target, from, data, value));
}

const poolTreeDir = join(dirname(vault), "verify", "pool-trees");
const poolTreeJobs = new Map<PoolTree, Promise<TreeCache>>();
const POOL_TREE_SYNC_BLOCKS = 25_000;

async function finalizedPoolBlock(verifier: PoolReader): Promise<number> {
  const header = await verifier.request("eth_getBlockByNumber", ["finalized", false]) as { number: Hex };
  return Number(BigInt(header.number));
}

function updatePoolTree(kind: PoolTree, finalized: number, target: number): Promise<TreeCache> {
  const read = kind === "state" ? readPoolStateLeaves : readPoolKeystoreLeaves;
  if (loopbackForkActive()) {
    return read(createRpcClient(modeUrls.get("SEPOLIA")!, { fetch: fetchChain, timeoutMs: 60_000 }), target);
  }
  const update = () => updatePoolTreeCache(poolTreeDir, kind, { request: proofs.call }, finalized, target);
  const previous = poolTreeJobs.get(kind);
  const job = previous ? previous.then(update, update) : update();
  poolTreeJobs.set(kind, job);
  return job.finally(() => {
    if (poolTreeJobs.get(kind) === job) poolTreeJobs.delete(kind);
  });
}

let refreshingPoolTrees = false;
async function refreshPoolTrees() {
  // Keep background RPC off until pool use creates the cache directory.
  if (refreshingPoolTrees || paused || !lightClientEnabled || !verifiedMode() || !existsSync(poolTreeDir)) return;
  refreshingPoolTrees = true;
  try {
    const finalized = await finalizedPoolBlock(await poolVerifier());
    for (const kind of ["state", "keystore"] as const) {
      if (!poolTreeJobs.has(kind)) {
        await updatePoolTreeCache(poolTreeDir, kind, { request: proofs.call }, finalized, finalized, POOL_TREE_SYNC_BLOCKS);
      }
    }
  } finally {
    refreshingPoolTrees = false;
  }
}

let client: PublicClient = makeClient(mode, { fetchFn: fetchChain });
let paused = false;

// ---- quotes kept warm (quoteCache.ts) -----------------------------------------
// While someone is looking at a quote, the head is kept at most ~20 s old and the quote recomputed on
// each new head, on its own account's circuit, so the review card doesn't wait. A swap's minimum output
// is always set on a head at most QUOTE_FRESH_MS old (swap.prepare), never on a cached quote.
const QUOTE_FRESH_MS = 24_000;
type QuoteParams = Parameters<typeof getQuote>[1];
const quotes = createQuoteCache<QuoteParams, Quote>({ compute: (params) => getQuote(client, params, { ratesUsd: snapshotRatesUsd() }), head: () => verifierState?.headNumber() ?? null });
/**
 * The scanner's quiet-batch check (chain/incoming.ts): an account's balance, nonce and code at a block,
 * proven by the verifier on that account's circuit, or null (not verifying, or the proof failed; then
 * the scan downloads the blocks as before). Never the RPC's unproven answer.
 */
const provenAccount: ProvenAccount = async (account, block) => {
  if (!verifiedMode()) return null;
  const tag = `0x${block.toString(16)}`;
  const v = verifierState;
  const head = v?.headNumber() ?? null;
  // Within EIP-2935's provable window (~27 h): strictly use verified EIP-1186 eth_getProof.
  if (lightClientEnabled && v && head !== null && head - block <= HISTORY_REACH) {
    try {
      const [balance, nonce, code] = await isolation.run(circuits.group(account), () =>
        Promise.all([v.request("eth_getBalance", [account, tag]), v.request("eth_getTransactionCount", [account, tag]), v.request("eth_getCode", [account, tag])]),
      );
      return { balance: BigInt(String(balance)), nonce: BigInt(String(nonce)), hasCode: String(code) !== "0x" };
    } catch {
      return null;
    }
  }
  // Older backlog (> HISTORY_REACH, where scanIncoming would already fall back to unverified full
  // blocks): query balance/nonce/code over this account's isolated Tor circuit so quiet 1000-block
  // stretches skip full-block downloads if the RPC has historical state (returns null if pruned).
  const rpc = scheduledRpc();
  try {
    const [balance, nonce, code] = await isolation.run(circuits.group(account), () =>
      Promise.all([
        rpc.request<string>("eth_getBalance", [account, tag]),
        rpc.request<string>("eth_getTransactionCount", [account, tag]),
        rpc.request<string>("eth_getCode", [account, tag]),
      ]),
    );
    return { balance: BigInt(String(balance)), nonce: BigInt(String(nonce)), hasCode: String(code) !== "0x" };
  } catch {
    return null;
  }
};

/** When the app last asked about a sent transaction (send.status, tx.state): it is being followed. */
let statusAskedAt = 0;
/** One step of the app's background loop: keep the head fresh enough, recompute watched quotes on a new head. */
async function keepWarm() {
  if (!verifiedMode()) return;
  const v = await startVerifier();
  const age = v.headAgeMs();
  // A followed transaction needs a recent head for its confirmations to move; incoming monitoring
  // also reads eth_blockNumber through the verifier, so keep the head within ~1 Sepolia block.
  const following = Date.now() - statusAskedAt < 120_000;
  if (age === null || age > 10_000 || (quotes.watching() && age > 20_000)) await v.refreshHead();
  // status checks also read the finalized block: keep it proven while a transaction is followed
  if (following) await isolation.run(circuits.isolationFor("send.status", {}), () => v.request("eth_getBlockByNumber", ["finalized", false])).catch(() => {});
  for (const q of quotes.stale().slice(0, 4)) {
    const group = circuits.isolationFor("swap.quote", q.params.user ? { from: q.params.user } : {});
    readPolicy.run("signing", () => isolation.run(group, q.refresh)).catch(() => {});
  }
}

// Every non-RPC service goes through Tor on its own circuit, reaches only its own hosts and is recorded
// in the same egress log (egress.ts). They share the RPC transport's Tor client (serviceFetcher): one
// client, one set of guards and one state folder for the whole bridge, each service on its own circuits.
const serviceTor = serviceFetcher(transport);
// The app's bridge starts it now, so prices and market data don't wait on a cold Tor at first use. Tests
// and the CLI (PAWS_BROKER_START_IDLE) start it on first use. A failed start is retried on the next call.
if (managed && process.env.PAWS_BROKER_START_IDLE !== "1") serviceTor.ready().catch(() => {});
const host = (url: string) => new URL(url).hostname;
const routes = {
  // NEAR attestation and Intel collateral; the node route logs as "routstr", the fallback as "openrouter".
  llm: { service: "llm", hosts: new Set([host(NEAR_BASE_URL), ...INTEL_HOSTS]), protocol: "https:", route: "tor" },
  openrouter: { service: "openrouter", hosts: new Set([host(OPENROUTER_BASE_URL)]), protocol: "https:", route: "tor" },
  search: { service: "web_search", hosts: new Set([TAVILY_URL, EXA_URL, FIRECRAWL_URL, DUCKDUCKGO_URL, WIKIPEDIA_URL, MARGINALIA_URL].map(host)), protocol: "https:", route: "tor" },
  market: { service: "market", hosts: new Set([host(COINBASE_REST), host(BYBIT_REST), host(BINANCE_REST)]), protocol: "https:", route: "tor" },
  // The one route with a direct fallback: Coinbase's public ETH ticker, when Tor fails (DECISION(price-direct-fallback)).
  prices: { service: "prices", hosts: new Set([host(COINBASE_TICKER), host(BYBIT_ETH_TICKER), host(BINANCE_ETH_TICKER)]), protocol: "https:", route: "tor", directFallbackHosts: new Set([host(COINBASE_TICKER)]) },
  fx: { service: "fx", hosts: new Set([host(COINBASE_FX_URL), host(FRANKFURTER_FX_BASE)]), protocol: "https:", route: "tor" },
  news: { service: "news", hosts: new Set(NEWS_SOURCES.map((s) => host(s.feed))), protocol: "https:", route: "tor" },
  poolArtifacts: { service: "pool_artifacts", hosts: IPFS_HOSTS, protocol: "https:", route: "tor" },
  poolAsp: { service: "pool_asp", hosts: new Set([host(POOL_ASP_ORIGIN)]), protocol: "https:", route: "tor" },
  poolRelay: { service: "pool_relay", hosts: new Set([host(POOL_RELAYER_ORIGIN)]), protocol: "https:", route: "tor" },
} satisfies Record<string, Route>;
/** How long the first price.get waits for the first ticker before answering without it. */
const PRICE_WAIT_MS = 3_000;
const fetchPrices = routedFetch(routes.prices, egress, serviceTor);
// Markets screens: Coinbase REST, cached (market/coinbase.ts)
const market = createCoinbaseMarket({ fetch: routedFetch(routes.market, egress, serviceTor) });
const prices = createPriceFeed({
  getTicker: async () => {
    const response = await fetchPrices(COINBASE_TICKER, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Coinbase answered HTTP ${response.status}`);
    return response.json();
  },
  getFallbackTicker: async () => {
    const response = await fetchPrices(BYBIT_ETH_TICKER, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Bybit answered HTTP ${response.status}`);
    return response.json();
  },
  getBinanceTicker: async () => {
    const response = await fetchPrices(BINANCE_ETH_TICKER, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Binance answered HTTP ${response.status}`);
    return response.json();
  },
  // The other live tokens (WBTC, LINK, UNI, AAVE, EURC): the market route's cached tickers, Tor only.
  getQuotes: (symbols) => market.quotes(symbols),
  onUpdate: (list) => reply({ event: "price", data: { prices: list } }),
});
const fx = createFxFeed({ fetch: routedFetch(routes.fx, egress, serviceTor) });
// Markets screens: RSS headlines, a primary source and its fallbacks (news/feed.ts)
const news = createNewsFeed({ fetch: routedFetch(routes.news, egress, serviceTor) });

function snapshotRatesUsd(): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const p of prices.snapshot()) {
    const n = p.usd !== null ? Number(p.usd) : NaN;
    if (Number.isFinite(n) && n > 0) out[p.symbol] = n;
  }
  return out;
}

async function resolveSwapRatesUsd(): Promise<Partial<Record<string, number>>> {
  prices.start();
  let rates = snapshotRatesUsd();
  if (!rates.ETH) {
    await prices.ready(PRICE_WAIT_MS);
    rates = snapshotRatesUsd();
  }
  if (!rates.ETH) {
    try {
      const ov = await market.overview();
      for (const r of ov.rows) rates[r.symbol] = r.priceUsd;
    } catch {
      // fall back to static rates if all live feeds are unreachable
    }
  }
  return rates;
}

type Params = Record<string, unknown>;
function str(p: Params, key: string): string {
  const v = p[key];
  if (typeof v !== "string" || !v) throw new Error(`Missing '${key}'.`);
  return v;
}

function int(p: Params, key: string): number {
  const v = p[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Error(`'${key}' must be an integer.`);
  return v;
}
function addr(p: Params, key: string): Address {
  const v = str(p, key);
  if (!isAddress(v)) throw new Error(`'${key}' is not an address.`);
  return getAddress(v);
}
function notPaused() {
  if (paused) throw new Error("Emergency stop is on: swaps and sends are paused.");
}
function optInt(p: Params, key: string): number | undefined {
  return p[key] === undefined || p[key] === null ? undefined : int(p, key);
}
/** Wei as a canonical decimal string (never a JS number). */
function wei(p: Params, key: string): bigint {
  const v = str(p, key);
  if (!/^(0|[1-9][0-9]{0,38})$/.test(v)) throw new Error(`'${key}' must be a decimal wei string.`);
  return BigInt(v);
}
function hexParam(p: Params, key: string): Hex {
  const v = str(p, key);
  if (!/^0x[0-9a-fA-F]*$/.test(v)) throw new Error(`'${key}' must be 0x-prefixed hex.`);
  return v as Hex;
}
function rule(p: Params): RecurrenceRule {
  const recurrence = str(p, "recurrence");
  if (!isRecurrence(recurrence)) throw new Error("Unknown recurrence.");
  return { recurrence, startLocal: str(p, "startLocal"), timezone: str(p, "timezone"), anchorDay: optInt(p, "anchorDay") };
}

// ---- native ETH sends ---------------------------------------------------------
// Prepared (and then signed) sends live here until broadcast; the webview only ever gets public data.

/** Prepared (then signed) batch payments, until broadcast (tx/batch.ts; Rust signs them). */
const batches = new Map<string, { prepared: PreparedBatch; signed?: { raw: Hex; hash: Hex }; broadcasting?: boolean }>();
const sends = new Map<string, { wallet: string; prepared: PreparedTransfer; signed?: SignedTransfer }>();
/**
 * What this process broadcast, by hash: if the hash disappears (sped up, cancelled, replaced from another wallet),
 * send.status looks for the mined transaction with its nonce (DECISION(doc-speedup-detection)). Memory only.
 */
const broadcasted = new Map<string, { from: string; nonce: bigint; to: string; value: bigint; data: string; at: number }>();
const SEPOLIA_SLOT_MS = 12_000;

/** The mined transaction that used a vanished hash's nonce, on the sender's own circuit; null if we didn't send it. */
async function replacementOf(rpc: RpcClient, hash: string): Promise<Replacement | null> {
  const sent = broadcasted.get(hash.toLowerCase());
  if (!sent) return null;
  return isolation.run(circuits.group(sent.from), async (): Promise<Replacement> => {
    try {
      const head = BigInt(String(await rpc.request("eth_blockNumber", [])));
      const back = BigInt(Math.ceil((Date.now() - sent.at) / SEPOLIA_SLOT_MS)) + 16n; // margin for slow slots and clocks
      return await findReplacement(rpc, { ...sent, fromBlock: head > back ? head - back : 0n });
    } catch {
      return { kind: "unknown" };
    }
  });
}
const sepolia = getChain(SEPOLIA);
/** PAWS's RPC client on the selected network; tx/send.ts and tx/broadcast.ts check the chain id themselves. */
const sendRpc = () => createRpcClient(modeUrls.get(mode)!, { fetch: fetchChain });
async function atomicSwapEndpoint(): Promise<string> {
  const endpoint = endpoints.get(mode)!;
  if (mode === "LOCAL" && isLoopbackHost(new URL(endpoint).hostname)) return endpoint;
  if (!verifiedMode() || !lightClientEnabled) throw new Error("Atomic swaps require verified Sepolia reads.");
  try {
    await (await startVerifier()).fresh(QUOTE_FRESH_MS);
  } catch {
    throw new Error(UNVERIFIED_MESSAGE);
  }
  return endpoint;
}
/** Scheduled payments: always the Sepolia endpoint, never the selector's HELIOS/LOCAL modes. */
const scheduledRpc = () => createRpcClient(modeUrls.get("SEPOLIA")!, { fetch: fetchChain });
// Tor circuit groups (circuits.ts): each RPC request runs under the account it concerns.
const circuits = createCircuits({ batch: (id) => batches.get(id)?.prepared.from, send: (id) => sends.get(id)?.prepared.from, swap: swapSender });
// The app keeps verification warm from the start: prove a head, run one public quote (no account; the
// same for every user, on the public circuit) so the quote contracts' code and touched sets are cached
// before the first real swap, then keep the head fresh and watched quotes current.
if (managed && process.env.PAWS_BROKER_START_IDLE !== "1" && verifiedMode()) {
  const tick = () => keepWarm().catch(() => {});
  const warmup = { tokenIn: "ETH", tokenOut: "USDC", amountIn: "0.001", slippageBps: 50 };
  transport
    .whenReady()
    .then(() => startVerifier())
    .then((v) => v.refreshHead())
    .then(() => readPolicy.run("signing", () => isolation.run(circuits.isolationFor("swap.quote", {}), () => getQuote(client, warmup))))
    .catch(() => {})
    .finally(tick);
  setInterval(tick, 12_000).unref();
}
/** The same RPC client, but every request under `account`'s circuit group (the scanner's per-account lookups). */
function underAccount(rpc: RpcClient): (account: string) => RpcClient {
  return (account) => ({ request: (method, params) => isolation.run(circuits.group(account), () => rpc.request(method, params)) });
}

/** What the review shows for a prepared batch (and what a frontend renders): amounts as decimal strings. */
function batchView(b: PreparedBatch) {
  const str = (v: bigint) => v.toString();
  return {
    id: b.id,
    from: b.from,
    kind: b.kind,
    expiresAt: b.expiresAt,
    nonce: b.nonce,
    snapshot: { block: str(b.snapshot.block), balances: Object.fromEntries(Object.entries(b.snapshot.balances).map(([k, v]) => [k, str(v)])) },
    feeReserveWei: str(b.feeReserveWei),
    payments: b.payments.map((x) => ({ to: x.to, asset: x.asset, amount: str(x.amount), how: x.how })),
    totals: Object.fromEntries(Object.entries(b.totals).map(([k, v]) => [k, str(v)])),
    publicRecipients: b.publicRecipients,
    allOrNothing: true,
  };
}

async function checkSendPolicyInput(p: { to?: unknown; amount?: unknown; token?: unknown; chainId?: unknown }) {
  const policy = securityStages().config.policy;
  const parsed = Transfer.safeParse({
    to: p.to,
    value: p.amount,
    ...(typeof p.token === "string" && p.token.trim() && p.token.trim().toUpperCase() !== "ETH"
      ? { token: p.token.trim().toUpperCase() }
      : {}),
    chainId: typeof p.chainId === "number" ? p.chainId : sepolia.numericId,
  });
  if (!parsed.success) {
    return { ok: false, violations: [{ rule: "invalid_amount", message: parsed.error.issues[0]?.message ?? "Invalid transfer parameters." }] };
  }
  const violations = checkTransferPolicy(parsed.data, policy);
  if (violations.length === 0 && !policy.allowContractCalls) {
    const code = await sendRpc().request("eth_getCode", [parsed.data.to, "latest"]).catch(() => null);
    if (typeof code === "string" && code !== "0x" && code !== "0x0") {
      violations.push({ rule: "contract_call", message: "Contract recipients are not allowed by your active policy." });
    }
  }
  return { ok: violations.length === 0, violations };
}

function checkSwapPolicyInput(p: { tokenIn?: unknown; tokenOut?: unknown; amountIn?: unknown; slippageBps?: unknown; chainId?: unknown }) {
  const policy = securityStages().config.policy;
  const parsed = Swap.safeParse({
    tokenIn: p.tokenIn,
    tokenOut: p.tokenOut,
    amountIn: p.amountIn,
    slippageBps: typeof p.slippageBps === "number" ? p.slippageBps : 100,
    chainId: typeof p.chainId === "number" ? p.chainId : sepolia.numericId,
  });
  if (!parsed.success) {
    return { ok: false, violations: [{ rule: "invalid_amount", message: parsed.error.issues[0]?.message ?? "Invalid swap parameters." }] };
  }
  const violations = checkSwapPolicy(parsed.data, policy);
  return { ok: violations.length === 0, violations };
}

const rpcMethods = new Set([
  "balances", "send.prepare", "send.broadcast", "send.status", "swap.quote",
  "swap.prepare", "swap.simulate", "swap.broadcast", "tx.state", "internal.network.read",
  "internal.batch.prepare", "internal.batch.prepareRevoke", "internal.batch.prepareCall", "internal.batch.prepareSwap", "internal.atomicSwap.readPins", "batch.broadcast",
  "internal.network.resolveEns", "internal.ens.lookup", "internal.ens.reverse", "internal.grant.state", "internal.schedule.prepareRedemption", "internal.tx.broadcast",
  "internal.chain.scan", "internal.swap.unsigned", "internal.swap.attachSigned",
  "internal.tx.reconcile", "internal.stealth.meta", "internal.stealth.announcements",
  "internal.stealth.prepareRegister", "internal.stealth.broadcastRegister",
  "internal.zkapi.prepareVault", "internal.zkapi.broadcastVault",
]);
// Wallet holdings and their reorg recovery use recent numbered blocks. Require a head
// we actually observed at this endpoint before accepting a numbered tag from the UI.
const observedHeads = new Map<string, bigint>();
function scopedBlock(p: Params): string {
  const tag = str(p, "block");
  if (!tag.startsWith("0x")) return tag;
  const head = observedHeads.get(endpoints.get(mode)!);
  const height = BigInt(tag);
  if (head === undefined || height > head || head - height > 512n) {
    throw new Error("That block is outside the recent wallet RPC window.");
  }
  return tag;
}

const checkedEndpoints = new Map<string, Promise<void>>();
function verifyChain(rpc: ReturnType<typeof sendRpc>, endpoint: string): Promise<void> {
  let check = checkedEndpoints.get(endpoint);
  if (!check) {
    check = rpc.request<string>("eth_chainId").then((chain) => {
      if (chain !== "0xaa36a7") throw new Error("The configured RPC endpoint is not Sepolia.");
    }).catch((error: unknown) => {
      checkedEndpoints.delete(endpoint);
      throw error;
    });
    checkedEndpoints.set(endpoint, check);
  }
  return check;
}

/** Lease owner ids (src/schedule/lease.ts): one per manual send / scheduled task. */
const manualLeaseOwner = (id: string) => `bridge-${process.pid}-${id}`;
const scheduledLeaseOwner = (taskId: string) => `scheduler-${taskId}`;
const eth = (wei: bigint) => formatUnits(wei, 18);
const gwei = (wei: bigint) => formatUnits(wei, 9);

function swapStep(p: Params): Step {
  const step = str(p, "step");
  if (step !== "approve" && step !== "swap") throw new Error("step must be 'approve' or 'swap'.");
  return step;
}

/** A prepared, unsigned, unexpired send for this wallet (`id`, `wallet` params), or a clear error. */
function preparedSend(p: Params): { wallet: string; prepared: PreparedTransfer; signed?: SignedTransfer } {
  const s = sends.get(str(p, "id"));
  if (!s || s.prepared.expiresAt < Date.now()) throw new Error("Unknown or expired send. Prepare it again.");
  if (s.signed) throw new Error("This send is already signed: broadcast it, or prepare a new one.");
  if (str(p, "wallet") !== s.wallet) throw new Error("This send was prepared for another wallet.");
  return s;
}

function sendView(id: string, p: PreparedTransfer) {
  return {
    id,
    chainId: p.chain.chainId,
    from: p.from,
    to: p.token ? p.token.recipient : p.tx.to,
    amount: p.token ? p.token.amount : eth(p.tx.value),
    amountWei: p.token ? p.token.amountRaw.toString() : p.tx.value.toString(),
    ...(p.token ? { token: p.token.symbol, tokenAddress: p.token.address, tokenDecimals: p.token.decimals } : {}),
    balance: eth(p.balance),
    blockNumber: p.blockNumber.toString(),
    nonce: p.tx.nonce,
    gas: p.tx.gas.toString(),
    gasEstimate: p.gasEstimate.toString(),
    baseFeeGwei: gwei(p.fees.baseFeePerGas),
    priorityFeeGwei: gwei(p.tx.maxPriorityFeePerGas),
    maxFeePerGasGwei: gwei(p.tx.maxFeePerGas),
    tipSource: p.fees.tipSource,
    estimatedFee: eth(p.estimatedFee),
    maxFee: eth(p.maxFee),
    maxTotal: eth(p.maxTotal),
    approvalId: p.approvalId,
    warnings: p.warnings,
    expiresAt: p.expiresAt,
  };
}

// ---- security stages (steps 2 and 7) ------------------------------------------
// Same config file and model loading as the `pnpm paws` CLI (cli/paws/context.ts). Loaded on first
// use, so a broken paws.security.json only affects security calls, not wallets or sends.
// PAWS_SECURITY_CONFIG points at another config file (like the CLI's --config).

let security: { config: ReturnType<typeof loadConfig>["config"]; models: ReturnType<typeof modelLoaders> } | undefined;
function securityStages() {
  if (!security) {
    const { config } = loadConfig({ config: process.env.PAWS_SECURITY_CONFIG });
    security = { config, models: modelLoaders(config) };
  }
  return security;
}

/** Whether the last web search failed (for the warm-up status; a refused query doesn't count). */
let searchFailed = false;
const tavilyKey = () => searchApiKey(process.env, loadEnvLocal);
const exaKey = () => exaApiKey(process.env, loadEnvLocal);
const firecrawlKey = () => firecrawlApiKey(process.env, loadEnvLocal);
/** The app's web search key from Settings (memory here; Rust keeps it in the encrypted profile) and its service. The
 *  app's bridge (managed) reads no search key from the environment or .env.local: this is its only one. */
let searchKeyOverride: { provider: KeyedProvider; apiKey: string } | undefined;

let openRouterKeyOverride: string | undefined;
/** The user's own NEAR AI key from Settings (memory only), else NEARAI_API_KEY: the node route's first fallback. */
let nearKeyOverride: string | undefined;
const nearKey = () => nearKeyOverride ?? process.env.NEARAI_API_KEY ?? loadEnvLocal().NEARAI_API_KEY;

/** The vault views the ZKRoutstr client reads (protocol v1 §4 pin checks, §8 note status). */
const VAULT_READS: Record<string, ReturnType<typeof parseAbi>> = {
  stateSigningKeyX: parseAbi(["function stateSigningKeyX() view returns (uint256)"]),
  stateSigningKeyY: parseAbi(["function stateSigningKeyY() view returns (uint256)"]),
  noteRecord: parseAbi(["function noteRecord(uint32 noteId) view returns (uint256 leaf, uint8 status)"]),
};

/** The node route's zkAPI surface (internal.zkapi.*). */
function zkRoute() {
  const zk = llmSidecarService().zk();
  if (!zk) throw new Error("The Routstr node route is not available in this process.");
  return zk;
}

/** The pinned vault: the only contract internal.zkapi.prepareVault / broadcastVault touch. */
function zkVault(): string {
  const pins = zkPins();
  if (!pins) throw new Error("This checkout has no ZKRoutstr pins.");
  return pins.vault;
}

/** The chain reads of the zkAPI pin checks, over the Tor RPC transport like every other read. */
const zkChain: ZkChain = {
  chainId: () => sendRpc().request<string>("eth_chainId"),
  code: (address) => sendRpc().request<string>("eth_getCode", [address, "latest"]),
  vault: (call) => sendRpc().request<string>("eth_call", [{ to: zkPins()!.vault, data: encodeFunctionData({ abi: VAULT_READS[call]! }) }, "latest"]),
};

/** Evidence against the operator; the app asks the user whether to escape (the escape itself needs the PIN in Rust). */
const operatorWatch = new OperatorWatch();
function offerEscape(reason: EscapeReason | null): void {
  if (reason) reply({ event: "zkapi-escape-offer", data: { reason } });
}

/** The app's zkAPI step loop (commands/zkapi.rs drives it before each llm.complete, before a Withdraw, and when the app locks; the note
 *  stays in Rust). */
const zkSteps = new ZkStepLoop(async (wallet, kind) => {
  if (kind === "end") return endConnection(zkRoute(), wallet);
  if (kind === "settle") return settleForExit(zkRoute(), wallet);
  const pins = zkPins();
  const out: ZkOutcome = pins ? await prepareZk(zkRoute(), wallet, zkChain, pins, { renew: kind === "renew" }) : { mode: "unpaid", reason: "this checkout has no ZKRoutstr pins" };
  offerEscape(operatorWatch.flow(out));
  return out;
});

function llmSidecarService() {
  return llmService({
    tor: routedTor(routes.llm, egress, serviceTor),
    openRouterTor: routedTor(routes.openrouter, egress, serviceTor),
    routstrConfig: () => {
      const env = { ...loadEnvLocal(), ...process.env };
      return { url: env.PAWS_ROUTSTR_URL, pubkey: env.PAWS_ROUTSTR_PUBKEY };
    },
    routstrDir: ROUTSTR_DIR,
    record: (e) => egress.record(e),
    nearApiKey: nearKey,
    openRouterApiKey: () => openRouterKeyOverride ?? process.env.OPENROUTER_API_KEY ?? loadEnvLocal().OPENROUTER_API_KEY,
    webSearch: () => (managed ? webSearchStatus(searchKeyOverride?.apiKey, searchFailed) : webSearchStatus(tavilyKey(), searchFailed, exaKey(), firecrawlKey())),
    modelsDir: MODELS_DIR,
    models: () => {
      const m = pipelineOptions(securityStages().config).models;
      return [...new Set([m.main, m.fallback])];
    },
    // from paws.security.json only, never from a bridge parameter
    acceptedTcb: () => securityStages().config.attestation?.acceptedTcb,
    pins: () => securityStages().config.attestation?.pins,
    onFallback: (info) => reply({ event: "llm-fallback", data: { provider: info.via, kind: info.kind, reason: info.reason } }),
    onConnection: (state) => {
      reply({ event: "llm-connection", data: { state } });
      offerEscape(operatorWatch.connection(state));
    },
    onRenewDue: () => reply({ event: "llm-renew", data: {} }),
  });
}

// ---- methods ----------------------------------------------------------------

const methods: Record<string, (p: Params) => unknown> = {
  status: async () => ({
    mode,
    chainId: await client.getChainId().then((id) => `eip155:${id}`, () => null),
    modes: RPC_MODES,
    rpcUrl: redactRpcUrl(rpcUrl(mode)), // scheme://host/… only: a provider URL can hold an API key
    paused,
    explorer: EXPLORER,
    maxSlippageBps: MAX_SLIPPAGE_BPS,
    maxTxUsd: MAX_TX_USD,
    tokens: TOKENS.map((t) => t.symbol),
    venues: VENUES.map((v) => v.name),
    // TOR | INVALID, its state, and whether each RPC endpoint in use goes through Tor (not localhost)
    transport: {
      ...transport.status(),
      selectedRpcViaTor: transport.route(rpcUrl(mode)) === "tor",
      scheduledRpcViaTor: transport.route(rpcUrl("SEPOLIA")) === "tor",
    },
  }),

  setMode: (p) => {
    if (!development) throw new Error("The wallet RPC endpoint is fixed at startup.");
    const m = str(p, "mode") as RpcMode;
    if (!RPC_MODES.includes(m)) throw new Error(`Unknown mode '${m}'.`);
    mode = m;
    client = makeClient(mode, { fetchFn: fetchChain });
    return { mode, rpcUrl: redactRpcUrl(rpcUrl(mode)) };
  },

  setPaused: (p) => {
    paused = p.paused === true;
    return { paused };
  },

  // chain
  balances: async (p) => {
    const owner = addr(p, "address");
    const out = await Promise.all(
      TOKENS.map((t) => unverifiedReads.run([], async () => {
        try {
          const raw =
            t.address === NATIVE_ETH
              ? await client.getBalance({ address: owner })
              : await client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
          return { symbol: t.symbol, balance: formatUnits(raw, t.decimals), verified: (unverifiedReads.getStore() ?? []).length === 0 };
        } catch (e) {
          return { symbol: t.symbol, balance: null, error: shortError(e) };
        }
      })),
    );
    return out;
  },

  // native ETH sends: prepare (nothing signed) -> sign + verify -> app saves the hash -> broadcast once
  "send.prepare": async (p) => {
    notPaused();
    // A manual send never carries a scheduled payment's credentials (src/schedule/signing.ts)
    try {
      assertNoDelegatedFields(p);
    } catch (e) {
      emitEvent(() => delegatedCredentialsRefusedEvent());
      throw e;
    }
    const wallet = str(p, "wallet");
    const from = addr(p, "from");
    for (const [k, v] of sends) if (!v.signed && v.prepared.expiresAt < Date.now()) sends.delete(k);
    let prepared: PreparedTransfer;
    const token = typeof p.token === "string" && p.token.trim() ? p.token.trim() : undefined;
    if (p.enforcePolicy === true) {
      const check = await checkSendPolicyInput({ to: str(p, "to"), amount: str(p, "amount"), token, chainId: sepolia.numericId });
      if (!check.ok) throw new Error(check.violations.map((v) => v.message).join(" "));
    }
    try {
      prepared = await prepareEthTransfer({ rpc: sendRpc(), chain: sepolia }, { from, to: str(p, "to"), amount: str(p, "amount"), ...(token ? { token } : {}) });
    } catch (e) {
      if (e instanceof TransferError && e.code === "INSUFFICIENT_ETH") {
        emitEvent(() => insufficientBalanceEvent("transaction", { chainId: sepolia.chainId, from, ref: String(minuteBucket()) }));
      }
      throw e;
    }
    const id = randomUUID();
    sends.set(id, { wallet, prepared });
    return sendView(id, prepared);
  },

  // Signing happens in Rust (frontend/src-tauri/src/commands/signing.rs, internal.send.* below), never
  // here: Node's OWS send.sign was removed once swaps moved too.

  // Step 2: final checks, then broadcast exactly the signed bytes. Never re-signs.
  "send.broadcast": async (p) => {
    statusAskedAt = Date.now(); // the app follows it next: have a fresh head and the finalized block ready
    notPaused();
    const id = str(p, "id");
    const s = sends.get(id);
    if (!s?.signed) throw new Error("Nothing signed for this send. Sign it first.");
    let r: Awaited<ReturnType<typeof broadcastSignedTransfer>>;
    try {
      r = await broadcastSignedTransfer(sendRpc(), sepolia, s.signed);
    } catch (e) {
      if (e instanceof TransferError && e.code === "PRECHECK_FAILED") {
        sends.delete(id);
        releaseLease(vault, s.signed.chain.chainId, s.signed.from, manualLeaseOwner(id));
      }
      throw e;
    }
    const t = s.signed.tx;
    if (t.to && t.nonce !== undefined) {
      broadcasted.set(r.hash.toLowerCase(), { from: s.signed.from, nonce: BigInt(t.nonce), to: t.to, value: t.value ?? 0n, data: t.data ?? "0x", at: Date.now() });
    }
    if (r.status !== "unknown") {
      sends.delete(id); // an unclear result may be re-sent: same bytes, same hash
      releaseLease(vault, s.signed.chain.chainId, s.signed.from, manualLeaseOwner(id));
    }
    return { ...r, explorerUrl: `${EXPLORER}/tx/${r.hash}` };
  },

  // Receipt and confirmations of a sent transaction
  "send.status": async (p) => {
    statusAskedAt = Date.now();
    const hash = str(p, "hash");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("'hash' is not a transaction hash.");
    const rpc = sendRpc();
    const base = { required: sepolia.confirmations, confirmations: 0, blockNumber: null, blockHash: null, warnings: [] as string[], receipt: null };
    const tracked = await trackedFromHash(rpc, sepolia, hash);
    if (!tracked) {
      const replacement = await replacementOf(rpc, hash);
      return { ...base, outcome: replacement && replacement.kind !== "unmined" ? "replaced" : "unknown", ...(replacement ? { replacement } : {}) };
    }
    const { tx, status } = await statusNow({ rpc, chain: sepolia }, tracked);
    const outcome = outcomeOf(status);
    const replacement = outcome === "replaced" || outcome === "dropped" ? await replacementOf(rpc, hash) : null;
    const r = await getReceiptDetails(rpc, hash);
    return {
      ...base,
      outcome,
      ...(replacement ? { replacement } : {}),
      confirmations: status.confirmations,
      blockNumber: status.blockNumber,
      blockHash: tx.blockHash,
      warnings: status.warnings,
      receipt: r && { gasUsed: r.gasUsed.toString(), effectiveGasPriceGwei: gwei(r.effectiveGasPrice), fee: eth(r.fee) },
    };
  },

  // swaps
  "swap.quote": async (p) => {
    const venues = Array.isArray(p.venues) ? p.venues.filter((x): x is string => typeof x === "string") : undefined;
    await resolveSwapRatesUsd();
    return quotes.get({
      tokenIn: str(p, "tokenIn"),
      tokenOut: str(p, "tokenOut"),
      amountIn: str(p, "amountIn"),
      slippageBps: Number(p.slippageBps),
      ...(p.from ? { user: addr(p, "from") } : {}),
      ...(venues ? { venues } : {}),
    });
  },

  "swap.prepare": async (p) => {
    notPaused();
    str(p, "wallet");
    const from = addr(p, "from");
    const venues = Array.isArray(p.venues) ? p.venues.filter((x): x is string => typeof x === "string") : undefined;
    // The minimum output is set here: on a verified head at most QUOTE_FRESH_MS old, never a cached quote.
    if (verifiedMode()) {
      try {
        await (await startVerifier()).fresh(QUOTE_FRESH_MS);
      } catch {
        throw new Error(UNVERIFIED_MESSAGE);
      }
    }
    if (p.enforcePolicy === true) {
      const check = checkSwapPolicyInput({
        tokenIn: str(p, "tokenIn"),
        tokenOut: str(p, "tokenOut"),
        amountIn: str(p, "amountIn"),
        slippageBps: Number(p.slippageBps),
        chainId: sepolia.chainId,
      });
      if (!check.ok) throw new Error(check.violations.map((v) => v.message).join(" "));
    }
    const prepared = await prepareSwap(client, {
      tokenIn: str(p, "tokenIn"),
      tokenOut: str(p, "tokenOut"),
      amountIn: str(p, "amountIn"),
      slippageBps: Number(p.slippageBps),
      from,
      ...(venues ? { venues } : {}),
    }, { ratesUsd: await resolveSwapRatesUsd() });
    if (prepared.quote.allowance && !prepared.quote.allowance.hasSufficientBalance) {
      emitEvent(() => insufficientBalanceEvent("swap", { chainId: sepolia.chainId, from, ref: prepared.id }));
    }
    return publicView(prepared);
  },

  "swap.simulate": async (p) => {
    notPaused();
    str(p, "wallet");
    return simulatePreparedSwap(client, str(p, "id"));
  },

  // Step 1 of sending: sign only. The app saves the hash to tracked_transactions, then broadcasts.
  // Broadcast what the wallet core signed (internal.swap.attachSigned) and wait for the receipt
  "swap.broadcast": async (p) => {
    statusAskedAt = Date.now(); // the app follows it next: have a fresh head and the finalized block ready
    notPaused();
    const step = swapStep(p);
    const owner = manualLeaseOwner(`${str(p, "id")}-${step}`);
    const r = await broadcastStep(client, str(p, "id"), step, (from) => releaseLease(vault, sepolia.chainId, from, owner));
    return { ...r, explorerUrl: `${EXPLORER}/tx/${r.hash}` };
  },

  // Read-only JSON-RPC for the agent worker (its fetch() is blocked by the webview CSP).
  // Same node and mode as everything else here; anything that isn't a read is refused.
  "rpc.read": (p) => {
    assertReadMethod(p.method);
    if (p.params !== undefined && !Array.isArray(p.params)) throw new Error("'params' must be an array.");
    return sendRpc().request(p.method, (p.params as unknown[] | undefined) ?? []);
  },

  // Web search for the agent's web.search tool. The query is checked again here (no addresses, hashes or keys).
  //   app (managed): `provider` is the user's choice for this chat: "keyed" (the Settings key's service) or a keyless one
  //   terminal: no provider; the environment's keys, Tavily → Exa → Firecrawl, off without any
  "web.search": async (p) => {
    const query = checkQuery(str(p, "query"));
    const fetch = routedFetch(routes.search, egress, serviceTor);
    const provider = p.provider;
    const keyed = provider === "keyed";
    try {
      let results;
      if (keyed) {
        if (!searchKeyOverride) throw new Error("No web search key is set in Settings.");
        results = await searchWith(query, searchKeyOverride, { fetch });
      } else if (isKeylessProvider(provider)) {
        results = await searchWith(query, { provider }, { fetch });
      } else if (provider !== undefined || managed) {
        throw new Error("Choose a web search provider.");
      } else {
        results = await webSearch(query, { apiKey: tavilyKey(), fallbackApiKey: exaKey(), firecrawlApiKey: firecrawlKey(), fetch });
      }
      if (provider === undefined || keyed) searchFailed = false;
      return results;
    } catch (e) {
      if (keyed || (provider === undefined && (tavilyKey() || exaKey() || firecrawlKey()))) searchFailed = true;
      throw e;
    }
  },
  // The web search key from Settings and its service; "" clears it. Rust saves it in the encrypted profile first.
  "web.setSearchKey": (p) => {
    const raw = typeof p.key === "string" ? p.key.trim() : "";
    if (raw && !isKeyedProvider(p.provider)) throw new Error("Unknown web search service.");
    searchKeyOverride = raw && isKeyedProvider(p.provider) ? { provider: p.provider, apiKey: raw } : undefined;
    searchFailed = false;
    return { ok: true, webSearchKey: searchKeyOverride?.provider ?? null };
  },

  // Desktop voice input (server/voice.ts): the webview's 16 kHz WAV → Whisper Base → the review the user checks
  // (Spanish: the original plus its checked English). Text only: the chat sends it through its normal path.
  "voice.transcribe": (p) => transcribeRecording(p.wav, voiceConfig(MODELS_DIR)),
  "voice.review": (p) => reviewEdited(p.text, p.language, voiceConfig(MODELS_DIR)),

  // Latest USD prices of ETH, WETH, USDT, USDC, DAI. The first call opens the price socket.
  "price.get": async () => {
    prices.start();
    await prices.ready(PRICE_WAIT_MS);
    return { prices: prices.snapshot() };
  },
  "fx.rates": (p) => fx.rates(typeof p.currency === "string" ? p.currency : "USD"),

  // Markets screens: price, 24h / 7d / 30d / 6m / 1y change and 24h volume of the five tokens
  // (USDC and DAI at the $1 peg: Coinbase has no USD market for them), and one token's chart.
  "market.overview": (p) => market.overview(p.source ? { source: MarketSourcePreference.parse(p.source) } : undefined),
  "news.latest": () => news.latest(),
  "market.history": (p) => market.history(MarketSymbol.parse(p.symbol), ChartRange.parse(p.range), p.source ? { source: MarketSourcePreference.parse(p.source) } : undefined),

  // Security stages for the agent worker. A missing model fails open (reported, never blocks).
  "network.health": () => ({
    transport: { ...transport.status(), selectedRpcViaTor: transport.route(endpoints.get(mode)!) === "tor" },
    audit: egress.entries(),
    privacy: { lightClient: lightClientEnabled },
    totals: egress.totals(),
    verify: {
      state: verifierState ? "running" : verifierStart ? "starting" : "not started",
      ...verifierState?.status(),
      unverifiedDisplayReads: unverifiedTotal,
      fallbacksByMethod: Object.fromEntries(fallbackByMethod),
    },
  }),
  "internal.network.read": (p) => {
    const rpc = sendRpc();
    switch (p.operation) {
      case "chainId": return rpc.request("eth_chainId");
      case "head": return rpc.request<string>("eth_blockNumber").then((head) => {
        if (!/^0x[0-9a-f]+$/.test(head)) throw new Error("The configured RPC returned an invalid block number.");
        observedHeads.set(endpoints.get(mode)!, BigInt(head));
        return head;
      });
      case "tip": return rpc.request("eth_maxPriorityFeePerGas");
      case "block": return rpc.request("eth_getBlockByNumber", [scopedBlock(p), false]);
      case "balance": return rpc.request("eth_getBalance", [addr(p, "account"), scopedBlock(p)]);
      case "nonce": return rpc.request("eth_getTransactionCount", [addr(p, "account"), scopedBlock(p)]);
      case "recipientCode": return rpc.request("eth_getCode", [addr(p, "address"), scopedBlock(p)]);
      case "transaction": return rpc.request("eth_getTransactionByHash", [str(p, "hash")]);
      case "receipt": return rpc.request("eth_getTransactionReceipt", [str(p, "hash")]);
      // ZKRoutstr pin checks and note status (src-tauri/src/zkapi): three view functions of the pinned vault only.
      case "zkapiVault": {
        const pins = zkPins();
        if (!pins) throw new Error("This checkout has no ZKRoutstr pins.");
        const call = VAULT_READS[str(p, "call")];
        if (!call) throw new Error("Unsupported vault read.");
        const data = call === VAULT_READS.noteRecord ? encodeFunctionData({ abi: call, args: [int(p, "noteId")] }) : encodeFunctionData({ abi: call });
        return rpc.request("eth_call", [{ to: pins.vault, data }, "latest"]);
      }
      case "tokenBalances": {
        if (!Array.isArray(p.tokens) || p.tokens.length === 0 || p.tokens.length > 32) throw new Error("Invalid token balance scope.");
        const callData = encodeCall(SELECTORS.balanceOf, [padAddress(addr(p, "account"))]);
        const calls = p.tokens.map((row: unknown) => {
          if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string"
              || !isAddress(row[0]) || typeof row[1] !== "boolean") throw new Error("Invalid token balance scope.");
          return { target: row[0], allowFailure: row[1], callData };
        });
        return rpc.request("eth_call", [{ to: sepolia.multicall3, data: encodeAggregate3(calls) }, scopedBlock(p)]);
      }
      default: throw new Error("Unsupported wallet read operation.");
    }
  },
  "internal.network.resolveEns": (p) => resolveEns(sendRpc(), str(p, "name")),
  // The wallet core's own ENS checks for a review (commands/signing.rs): verified like every signing
  // read, so a lookup that can't be proven fails instead of answering from the RPC.
  "internal.ens.lookup": async (p) => {
    const rpc = sendRpc();
    const [found, notice] = await Promise.all([lookupEns(rpc, str(p, "name")), resolverNotice(rpc)]);
    return { ...found, notice };
  },
  "internal.ens.reverse": async (p) => ({ name: await reverseEns(sendRpc(), addr(p, "address")) }),
  "internal.pool.state": async () => readPoolState(await poolVerifier()),
  // Withdrawals prove against the newest verified roots: the ASP posts a new root every few minutes and
  // a proof must use a current one, so a finalized root (~13 min old) is usually stale. A reorg can only
  // make the relay refuse the proof; the light client still verifies the header.
  "internal.pool.withdrawalRoots": async () => readPoolState(await poolVerifier(), undefined, "latest", true),
  "internal.pool.withdrawalFullState": async () => readPoolState(await poolVerifier(), undefined, "latest", true, true),
  "internal.pool.ragequitState": async () => readPoolState(await poolVerifier(), undefined, "finalized", false, true),
  "internal.pool.ensureArtifacts": async () => ({
    dir: await ensurePinnedArtifacts(
      join(dirname(vault), "pool-artifacts"),
      async (url) => {
        await transport.whenReady();
        return routedFetch(routes.poolArtifacts, egress, serviceTor)(url, { signal: AbortSignal.timeout(60_000) });
      },
      process.env.PAWS_POOL_ARTIFACTS,
    ),
  }),
  "internal.pool.aspPublicKey": async () => {
    const base = poolServiceBase(POOL_ASP_ORIGIN, process.env.PAWS_POOL_TEST_ASP_URL);
    const data = await poolServiceJson("poolAsp", `${base}/public-key`, { method: "GET" }, process.env.PAWS_POOL_TEST_ASP_URL, 4);
    const pk = typeof (data as { publicKey?: unknown })?.publicKey === "string" ? (data as { publicKey: string }).publicKey : "";
    if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("Invalid ASP public key response.");
    return { publicKey: pk.toLowerCase() };
  },
  "internal.pool.depositDraft": async (p) => {
    const sender = addr(p, "sender");
    const verifier = await poolVerifier();
    const run = () => Promise.all([
      readPoolState(verifier, undefined, "latest"),
      readPoolFeeSuggestion(verifier),
    ]).then(async ([snapshot, fees]) => ({
      snapshot,
      fees,
      ...await readPoolAccount(verifier, sender, snapshot.blockNumber, snapshot.blockHash),
    }));
    if (loopbackForkActive()) return run();
    const draft = await isolation.run(circuits.group(sender), run);
    await mkdir(poolTreeDir, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
      logger.warn("Pool tree refresh could not be enabled", { reason: error instanceof Error ? error.name : "unknown" });
    });
    return draft;
  },
  "internal.pool.ragequitDraft": async (p) => {
    const sender = addr(p, "sender");
    const verifier = await poolVerifier();
    const run = () => Promise.all([
      readPoolState(verifier, undefined, "finalized", false, true),
      readPoolFeeSuggestion(verifier),
    ]).then(async ([snapshot, fees]) => ({
      snapshot,
      fees,
      ...await readPoolAccount(verifier, sender, snapshot.blockNumber, snapshot.blockHash),
    }));
    return loopbackForkActive() ? run() : isolation.run(circuits.group(sender), run);
  },
  "internal.pool.simulateDeposit": async (p) => {
    notPaused();
    const from = addr(p, "from");
    const verifier = await poolVerifier();
    const run = async () => {
      const snapshot = await readPoolState(verifier, undefined, "latest");
      const result = await verifier.request("eth_call", [{
        from, to: snapshot.entrypoint.address, data: hexParam(p, "data"), value: hexParam(p, "value"), gas: hexParam(p, "gas"),
      }, "0x" + snapshot.blockNumber.toString(16)]);
      if (typeof result !== "string") throw new Error("Unexpected Entrypoint deposit simulation result.");
      return snapshot;
    };
    return loopbackForkActive() ? run() : isolation.run(circuits.group(from), run);
  },
  // The provider's gas estimate, unverified: Rust caps it and shows the resulting maximum fee, and the
  // verified simulation above still runs with the signed limit before broadcast.
  "internal.pool.estimateDeposit": async (p) => {
    notPaused();
    const from = addr(p, "from");
    return poolCallGas("entrypoint", from, hexParam(p, "data"), hexParam(p, "value"));
  },
  "internal.pool.estimateWithdraw": async (p) => {
    notPaused();
    const from = addr(p, "from");
    return poolCallGas("vault", from, hexParam(p, "data"), "0x0");
  },
  "internal.pool.simulateWithdraw": async (p) => {
    notPaused();
    const from = addr(p, "from");
    const verifier = await poolVerifier();
    const run = async () => {
      const snapshot = await readPoolState(verifier, undefined, "latest", true);
      const result = await verifier.request("eth_call", [{
        from, to: snapshot.vault.address, data: hexParam(p, "data"), gas: hexParam(p, "gas"),
      }, "0x" + snapshot.blockNumber.toString(16)]);
      if (result !== "0x") throw new Error("Unexpected PoolVault withdrawal simulation result.");
      return snapshot;
    };
    return loopbackForkActive() ? run() : isolation.run(circuits.group(from), run);
  },
  "internal.pool.simulateRagequit": async (p) => {
    notPaused();
    const from = addr(p, "from");
    const verifier = await poolVerifier();
    const snapshot = await readPoolState(verifier, undefined, "latest", false, true);
    const result = await verifier.request("eth_call", [{
      from, to: snapshot.vault.address, data: hexParam(p, "data"), gas: hexParam(p, "gas"),
    }, "0x" + snapshot.blockNumber.toString(16)]);
    if (result !== "0x") throw new Error("Unexpected PoolVault ragequit simulation result.");
    return snapshot;
  },
  "internal.pool.scan": async (p) =>
    readPoolScan(await poolVerifier(), scheduledRpc(), int(p, "fromBlock"), int(p, "toBlock")),
  "internal.pool.receiptWithLogs": async (p) => {
    const verifier = await poolVerifier();
    const hash = hexParam(p, "hash");
    return loopbackForkActive()
      ? readPoolReceiptWithLogs(verifier, hash)
      : isolation.run(circuits.group(`pool.receipt:${hash}`), () => readPoolReceiptWithLogs(verifier, hash));
  },
  "internal.pool.commitmentState": async (p) => {
    const verifier = await poolVerifier();
    const commitment = hexParam(p, "commitment");
    const tag = p.tag === "latest" ? "latest" : "finalized";
    return loopbackForkActive()
      ? readPoolCommitmentState(verifier, commitment, tag)
      : isolation.run(circuits.group("pool.commitment"), () => readPoolCommitmentState(verifier, commitment, tag));
  },
  "internal.pool.nullifierSpent": async (p) => {
    const verifier = await poolVerifier();
    const nullifier = hexParam(p, "nullifier");
    const tag = p.tag === "latest" ? "latest" : "finalized";
    return loopbackForkActive()
      ? readPoolNullifierState(verifier, nullifier, tag)
      : isolation.run(circuits.group("pool.nullifier"), () => readPoolNullifierState(verifier, nullifier, tag));
  },
  "internal.pool.rootsKnown": async (p) => {
    const verifier = await poolVerifier();
    return readPoolRootsKnown(verifier, hexParam(p, "stateRoot"), hexParam(p, "keystoreRoot"));
  },
  "internal.pool.aspSnapshot": async (p) => {
    const reader = await poolVerifier();
    const cid = checkAspCid(await readPoolAspCid(reader, int(p, "blockNumber"), hexParam(p, "root")));
    for (const gateway of IPFS_GATEWAYS) {
      try {
        const response = await poolRawFetch("poolArtifacts", gateway + "/" + cid, {
          signal: AbortSignal.timeout(25_000),
        }, undefined);
        return { leaves: await readAspSnapshot(response, cid) };
      } catch {
        serviceTor.freshCircuit();
      }
    }
    throw new Error("The ASP registry's snapshot could not be authenticated or retrieved over Tor.");
  },
  "internal.pool.refreshTrees": refreshPoolTrees,
  "internal.pool.treeLeaves": async (p) => {
    const kind = str(p, "kind");
    if (kind === "asp") {
      const base = poolServiceBase(POOL_ASP_ORIGIN, process.env.PAWS_POOL_TEST_ASP_URL);
      const url = `${base}/association-set/leaves?chainId=11155111&entrypoint=${POOL_CONTRACTS.entrypoint}`;
      const data = await poolServiceJson("poolAsp", url, { method: "GET" }, process.env.PAWS_POOL_TEST_ASP_URL, 3);
      const rawLeaves = (data as { leaves?: unknown })?.leaves;
      if (!Array.isArray(rawLeaves)) throw new Error("Invalid ASP leaves payload.");
      return {
        kind: "asp",
        leaves: rawLeaves.map((v) => {
          if (typeof v !== "string" && typeof v !== "number") throw new Error("Invalid ASP leaf.");
          return `0x${BigInt(v).toString(16).padStart(64, "0")}`;
        }),
      };
    }
    if (kind !== "state" && kind !== "keystore") throw new Error("Invalid pool tree kind.");
    const targetBlock = int(p, "blockNumber");
    const finalized = await finalizedPoolBlock(await poolVerifier());
    // Both the cached prefix and the live tail are checked against the verified root in Rust.
    const next = await updatePoolTree(kind, finalized, targetBlock);
    return { kind, blockNumber: next.blockNumber, leaves: next.leaves };
  },
  "internal.pool.withdrawalQuote": async (p) => {
    const recipient = addr(p, "recipient");
    const amount = str(p, "amount");
    if (!/^[1-9][0-9]*$/.test(amount)) throw new Error("Invalid withdrawal quote amount.");
    const base = poolServiceBase(POOL_RELAYER_ORIGIN, process.env.PAWS_POOL_TEST_RELAY_URL);
    return poolServiceJson(
      "poolRelay",
      `${base}/v1/quote/evm/11155111/receive`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          asset: POOL_NATIVE_ETH,
          commit: true,
          recipient,
          extraGas: false,
          amount,
          inputs: 1,
          outputs: 1,
        }),
      },
      process.env.PAWS_POOL_TEST_RELAY_URL,
      4,
    );
  },
  "internal.pool.submitRelay": async (p) => {
    notPaused();
    await poolVerifier();
    if (!p.payload || typeof p.payload !== "object") throw new Error("Missing relay payload.");
    const base = poolServiceBase(POOL_RELAYER_ORIGIN, process.env.PAWS_POOL_TEST_RELAY_URL);
    const url = `${base}/v1/relay/evm/11155111/withdrawal`;
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(p.payload),
      signal: AbortSignal.timeout(30_000),
    };
    const response = await poolRawFetch("poolRelay", url, init, process.env.PAWS_POOL_TEST_RELAY_URL);
    const text = await response.text();
    if (!response.ok) throw new Error(`Relayer rejected withdrawal HTTP ${response.status}: ${text.slice(0, 200)}`);
    let parsed: { txHash?: unknown } = {};
    try { parsed = JSON.parse(text); } catch { /* handled below */ }
    if (typeof parsed.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(parsed.txHash)) {
      throw new Error("Relayer answered without a transaction hash.");
    }
    return { status: "submitted", txHash: parsed.txHash.toLowerCase() };
  },
  "internal.pool.registration": async (p) => {
    const query = {
      address: addr(p, "address"),
      leaf: hexParam(p, "leaf"),
      viewingKey: hexParam(p, "viewingKey"),
      nullifyingKeyHash: hexParam(p, "nullifyingKeyHash"),
    };
    // Latest, like deposits: a funding or step 1 shows as soon as it is in a verified block.
    return readPoolState(await poolVerifier(), query, "latest");
  },
  "internal.pool.registrationDraft": async (p) => {
    const query = {
      address: addr(p, "address"),
      leaf: hexParam(p, "leaf"),
      viewingKey: hexParam(p, "viewingKey"),
      nullifyingKeyHash: hexParam(p, "nullifyingKeyHash"),
    };
    const verifier = await poolVerifier();
    const snapshot = await readPoolState(verifier, query, "latest");
    return { snapshot, ...await readPoolAccount(verifier, query.address, snapshot.blockNumber, snapshot.blockHash) };
  },
  "internal.pool.receipt": async (p) => readPoolReceipt(await poolVerifier(), hexParam(p, "hash")),
  "internal.pool.finalNonce": async (p) => readPoolFinalNonce(await poolVerifier(), addr(p, "address")),
  "internal.pool.simulateRegistration": async (p) => {
    notPaused();
    const verifier = await poolVerifier();
    const snapshot = await readPoolState(verifier, undefined, "latest");
    const result = await verifier.request("eth_call", [{
      from: addr(p, "from"), to: snapshot.registry.address, data: hexParam(p, "data"), gas: hexParam(p, "gas"),
    }, "0x" + snapshot.blockNumber.toString(16)]);
    if (result !== "0x") throw new Error("Unexpected Keystore simulation result.");
    return snapshot;
  },
  "internal.pool.broadcast": async (p) => {
    notPaused();
    await poolVerifier();
    const rpc = scheduledRpc();
    await verifyChain(rpc, endpoints.get("SEPOLIA")!);
    notPaused();
    return sendOnce(rpc, hexParam(p, "raw"), hexParam(p, "hash"));
  },
  // Stealth addresses (tx/stealth.ts; Rust decides, signing/stealth.rs). A contact's meta-address is a
  // signing read (verified), on that contact's circuit; announcements are fetched whole, on the public
  // circuit, filtered by nothing of the user's.
  // With the light client off, the remote RPC's answer is unproven, and a lying RPC could hand over its own
  // meta-address for the contact; a stealth send pays whoever owns it, so the read is refused (audit M-10). A
  // loopback endpoint (HELIOS / LOCAL) is this computer's own node. Rust still has to refuse to send without it.
  "internal.stealth.meta": async (p) => {
    if (verifiedMode() && !lightClientEnabled) throw new Error("A stealth payment needs verified reads. Turn the light client back on to look up a stealth address.");
    return { meta: await readMetaAddress(sendRpc(), addr(p, "address")) };
  },
  "internal.stealth.announcements": async (p) => {
    const range = (k: string) => {
      const v = str(p, k);
      if (!/^[0-9]{1,12}$/.test(v)) throw new Error(`'${k}' must be a block number.`);
      return BigInt(v);
    };
    return readAnnouncements(sendRpc(), range("fromBlock"), range("toBlock"));
  },
  // Main registers the wallet's meta-address (ERC-6538); Rust checks the exact call and signs.
  "internal.stealth.prepareRegister": async (p) => {
    notPaused();
    return prepareRegister(sendRpc(), addr(p, "from"), hexParam(p, "meta"), Boolean(p.allowHighGas));
  },
  "internal.stealth.broadcastRegister": async (p) => {
    notPaused();
    return broadcastRegister(sendRpc(), addr(p, "from"), hexParam(p, "raw"));
  },
  "security.config": () => securityStages().config,
  "security.checkPolicy": async (p) => {
    const op = p.op;
    if (op === "send") return checkSendPolicyInput(p);
    if (op === "swap") return checkSwapPolicyInput(p);
    throw new Error("Unknown policy check operation.");
  },
  "privacy.lightClient": (p) => {
    if ("enabled" in p && typeof p.enabled === "boolean") lightClientEnabled = p.enabled;
    return { enabled: lightClientEnabled };
  },

  "security.guard": async (p) => {
    const { config, models } = securityStages();
    const stage = p.stage;
    if (stage !== "prompt_guard_input" && stage !== "prompt_guard_tool_output") throw new Error("Unknown guard stage.");
    if (typeof p.text !== "string") throw new Error("'text' must be a string.");
    const isTool = stage === "prompt_guard_tool_output";
    const r = await runPromptGuard(
      isTool ? models.toolGuard : models.guard,
      p.text,
      stage,
      config.switches[stage],
      isTool ? toolGuardConfig(config) : config.promptGuard,
    );
    if (r.blocked) emitEvent(() => policyViolationEvent(stage));
    // The model's own load or run error (never the text): why the guard went unchecked.
    if (r.failedOpen && r.error) logger.warn("prompt guard failed open", { stage, error: r.error.slice(0, 200) });
    return r;
  },

  // @pipeline documents
  // D7 for paws-docreader (Rust only: backend_call refuses internal.*). Fails closed: Prompt Guard always runs here,
  // whatever the switches say, and a guard that can't run refuses the document (D12). The texts are never logged.
  "internal.document.scan": async (p) => {
    const texts = scanInput(p);
    if (!texts) return { ok: false, code: "doc.scan_unavailable" };
    const { config, models } = securityStages();
    return scanDocumentTexts(
      texts,
      async (text) => {
        const r = await runPromptGuard(models.guard, text, "prompt_guard_input", "on", config.promptGuard);
        return r.ran && !r.failedOpen ? { flagged: r.flagged } : null;
      },
      await documentEnglish(),
    );
  },

  "security.align": async (p) => {
    const { config, models } = securityStages();
    const trace = Trace.safeParse(p.trace);
    if (!trace.success) throw new Error("'trace' is not a valid agent trace.");
    const r = await runAlignmentCheck(models.judge, trace.data, config.switches.alignment_check, config.alignmentCheck);
    if (r.blocked) emitEvent(() => policyViolationEvent("alignment"));
    return r;
  },

  // Step 6: NEAR AI Cloud over Tor (src/llm). The API key is read here only, from the environment or
  // .env.local, and never logged or returned. Never falls back to direct HTTPS.
  "llm.complete": (p) => llmSidecarService().complete(p),
  "llm.warm": () => llmSidecarService().warm(),
  "llm.status": () => ({ ...llmSidecarService().status(), webSearchKey: searchKeyOverride?.provider ?? null }),
  // The user unlocked local data or started typing (`typing: true`): Rust has just paid the next connection with the
  // note (commands/backend.rs), so the warm-up opens it now and the reply does not wait for the setup. llm.warm (at
  // start-up) never pays.
  "llm.prepare": (p) => llmSidecarService().prepare(undefined, p.typing === true),
  "llm.clearContext": () => llmSidecarService().clearLocalContext(),
  // ZKRoutstr (Rust only: backend_call refuses internal.*). Rust holds the note and proves; Node fetches from the node's
  // gateway over the route's Tor and pays the next connection with the credential (src/llm/routstr.ts).
  "internal.zkapi.state": () => zkRoute().zkState(),
  "internal.zkapi.use": (p) => {
    zkRoute().zkUse(ZkCredential.parse(p));
    return { ok: true };
  },
  "internal.zkapi.fetch": (p) => zkRoute().zkFetch(ZkFetch.parse(p)),
  "internal.zkapi.end": () => zkRoute().zkEnd().then(() => ({ ok: true })),
  "internal.zkapi.renew": () => zkRoute().zkRenew(),
  "internal.zkapi.hold": (p) => {
    zkRoute().zkHold(p.reason === null ? null : str(p, "reason").slice(0, 200));
    return { ok: true };
  },
  "internal.zkapi.recorded": (p) => {
    zkRoute().zkRecorded(str(p, "nonceC"));
    return { ok: true };
  },
  "internal.zkapi.clearance": (p) => zkRoute().zkClearance(JSON.stringify(p.body ?? null)),
  // The vault's transactions: Rust built the call and checks this envelope before signing (signing/vault_check.rs).
  "internal.zkapi.prepareVault": (p) => {
    notPaused();
    return prepareVault(sendRpc(), zkVault(), addr(p, "from"), hexParam(p, "data"), BigInt(str(p, "value")));
  },
  "internal.zkapi.broadcastVault": (p) => {
    notPaused();
    return broadcastVault(sendRpc(), zkVault(), addr(p, "from"), hexParam(p, "raw"));
  },
  "internal.zkapi.step": (p) =>
    zkSteps.step(p.start === true ? { start: true, kind: p.end === true ? "end" : p.settle === true ? "settle" : p.renew === true ? "renew" : "pay" } : typeof p.error === "string" ? { error: p.error.slice(0, 300) } : { result: p.result }),
  "llm.setNearKey": (p) => {
    const raw = typeof p.key === "string" ? p.key.trim() : "";
    nearKeyOverride = raw.length > 0 ? raw : undefined;
    return { ok: true, nearKeyConfigured: Boolean(nearKey()?.trim()) };
  },
  "llm.setOpenRouterKey": (p) => {
    const raw = typeof p.key === "string" ? p.key.trim() : "";
    openRouterKeyOverride = raw.length > 0 ? raw : undefined;
    return { ok: true, openRouterKeyConfigured: Boolean(openRouterKeyOverride ?? process.env.OPENROUTER_API_KEY ?? loadEnvLocal().OPENROUTER_API_KEY) };
  },

  // Local models (node-llama-cpp)
  "models.list": () => llmSidecarService().listLocalModels(),
  "models.systemInfo": () => llmSidecarService().getSystemSpecs(),
  "models.download": async (p) => {
    const id = str(p, "id");
    return llmSidecarService().downloadLocalModel(id, (info) => {
      reply({ event: "model-download", data: { id, ...info } });
    });
  },
  "models.cancelDownload": (p) => llmSidecarService().cancelLocalModelDownload(str(p, "id")),
  "models.select": (p) => {
    const id = typeof p?.id === "string" && p.id.trim() ? p.id.trim() : null;
    return llmSidecarService().selectLocalModel(id);
  },
  "models.delete": (p) => {
    const id = str(p, "id");
    return llmSidecarService().deleteLocalModel(id);
  },

  // The emergency stop, read-only, for the harness prechecks.
  "pause.status": () => ({ paused }),

  // Reconcile a tracked transaction with the chain
  "tx.state": (p) => {
    statusAskedAt = Date.now();
    const hash = str(p, "hash");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("'hash' is not a transaction hash.");
    return transactionState(client, hash as Hex);
  },

  "swap.atomicStatus": async (p) => {
    statusAskedAt = Date.now();
    const endpoint = await atomicSwapEndpoint().catch(() => null);
    if (!endpoint) return atomicSwapStatus(null, p);
    const rpc = createRpcClient(endpoint, { fetch: fetchAtomicSwap });
    const onSepolia = await verifyChain(rpc, endpoint).then(() => true, () => false);
    return atomicSwapStatus(onSepolia ? rpc : null, p);
  },

  // ---- internal: only the native scheduler calls these (the webview's backend_call refuses them) ----

  "internal.status": () => ({ paused, supported: true }), // scheduled payments sign in Rust: no platform dependency

  // Price alerts (Rust: src-tauri/src/notifications/price_alerts.rs, goal 261130-price-alerts): the same
  // feed, FX rates and chart the screens use (public requests, the same for everyone, over Tor). The
  // alerts themselves stay in Rust; nothing about them is sent.
  "internal.price.get": async (p) => {
    prices.start();
    await prices.ready(PRICE_WAIT_MS);
    const inr = Array.isArray(p.currencies) && p.currencies.includes("INR") ? await fx.rates("INR").then((r) => r.rates.INR ?? null, () => null) : null;
    return { prices: prices.snapshot(), fx: inr === null ? null : { INR: inr } };
  },
  "internal.market.history": (p) => market.history(MarketSymbol.parse(p.symbol), ChartRange.parse(p.range)),

  // Occurrence instants (Intl + IANA zone), computed here so Rust needs no time-zone database
  "internal.schedule.next": (p) => nextOccurrences(rule(p), int(p, "fromIndex"), int(p, "count"), optInt(p, "notAfter")),
  "internal.schedule.due": (p) =>
    dueOccurrences(rule(p), {
      fromIndex: int(p, "fromIndex"),
      now: int(p, "now"),
      graceMs: int(p, "graceMs"),
      paused: p.paused === true,
      notAfter: optInt(p, "notAfter"),
      limit: optInt(p, "limit"),
    }),

  // Lane B, before Rust signs a schedule's grants: the agent's grant nonce, the pinned contracts' code
  // hashes and the DelegationManager's pause state, at one block, on verified reads. Rust judges them.
  "internal.grant.state": async (p) => {
    const r = await readFramework({ rpc: scheduledRpc(), chain: sepolia }, p);
    return { block: String(r.block), paused: r.paused, codeHashes: r.codeHashes, ...(r.nonce !== undefined ? { nonce: String(r.nonce) } : {}) };
  },

  // A scheduled payment: the session key's redemption of the schedule's grant, with Rust's exact
  // calldata (nonce, gas proved on verified state, fees; the fee cap checked) for the wallet core to
  // check against the grant and sign (signing/schedule_check.rs). Nothing is signed here. Every answer
  // carries the framework report (Rust refuses a paused manager or unpinned code, even when this
  // failed). The account lease is held until internal.tx.broadcast or internal.schedule.release.
  "internal.schedule.prepareRedemption": async (p) => {
    const taskId = str(p, "taskId");
    const from = addr(p, "from");
    const owner = scheduledLeaseOwner(taskId);
    let report: { paused: boolean | null; codeHashes: Record<string, Hex> } | undefined;
    try {
      notPaused();
      acquireLease(vault, sepolia.chainId, from, owner);
      const prepared = await prepareRedemption({ rpc: scheduledRpc(), chain: sepolia }, p);
      report = { paused: prepared.report.paused, codeHashes: prepared.report.codeHashes };
      if (!prepared.tx) return { ok: true, ...report };
      return { ok: true, ...report, unsigned: prepared.unsigned, approvalId: prepared.approvalId, nonce: String(prepared.tx.nonce) };
    } catch (e) {
      releaseLease(vault, sepolia.chainId, from, owner);
      return { ok: false, ...report, ...(paused ? { disposition: "retry", code: "PAUSED", message: "Emergency stop is on." } : dispositionOf(e)) };
    }
  },

  // The wallet core refused to sign what internal.schedule.prepareRedemption made: give the account lease back.
  "internal.schedule.release": (p) => {
    releaseLease(vault, sepolia.chainId, addr(p, "from"), scheduledLeaseOwner(str(p, "taskId")));
    return null;
  },

  // Broadcast bytes Rust saved before (first send or a re-send after an unclear result). Never signs.
  "internal.tx.broadcast": async (p) => {
    const from = addr(p, "from");
    const hash = hexParam(p, "hash");
    const owner = scheduledLeaseOwner(str(p, "taskId"));
    if (paused) return { status: "not-sent", hash, detail: "Emergency stop is on: nothing was broadcast." };
    try {
      acquireLease(vault, sepolia.chainId, from, owner);
    } catch (e) {
      if (e instanceof LeaseBusyError) return { status: "not-sent", hash, detail: e.message };
      throw e;
    }
    try {
      return await broadcastRedemption(scheduledRpc(), sepolia, { raw: hexParam(p, "raw"), hash, from });
    } finally {
      releaseLease(vault, sepolia.chainId, from, owner);
    }
  },

  // Incoming payments: one bounded, read-only scan batch. Rust keeps cursors and results.
  "internal.chain.scan": async (p) => {
    const chainId = str(p, "chainId");
    if (chainId !== sepolia.chainId) throw new Error(`Incoming monitoring is not available for ${chainId} in this version.`);
    if (verifiedMode() && lightClientEnabled && verifierState && (verifierState.headAgeMs() ?? Infinity) > sepolia.blockTimeMs) {
      await verifierState.refreshHead().catch(() => {});
    }
    const rpc = scheduledRpc();
    return scanIncoming(rpc, sepolia, parseScanRequest(p), underAccount(rpc), provenAccount);
  },

  // Read-only: where a sent (or possibly sent) transaction stands, by hash and by nonce
  // ---- app sends signed in Rust (frontend/src-tauri/src/commands/signing.rs) ----------------------------
  // internal.*: the webview can't call these (backend.rs refuses the prefix). The PIN never comes here.

  // What Rust signs: the prepared send's exact unsigned bytes and their approval id.
  "internal.send.unsigned": (p) => {
    notPaused();
    const s = preparedSend(p);
    return { unsigned: s.prepared.unsignedSerialized, approvalId: s.prepared.approvalId, from: s.prepared.from, expiresAt: s.prepared.expiresAt };
  },

  // Gift links (research/scopes/25-gift-links.md): Rust holds the gift key; Node only reads the gift
  // account, builds the unsigned sweep for Rust to check and sign, and broadcasts the signed bytes once.
  "internal.gift.balance": async (p) => ({ balanceWei: await sweepBalance(sendRpc(), addr(p, "address")) }),
  "internal.gift.state": async (p) => sweepState(sendRpc(), addr(p, "address")),
  "internal.gift.txFacts": async (p) => txFacts(sendRpc(), hexParam(p, "hash")),
  "internal.gift.prepareSweep": async (p) => {
    notPaused();
    return prepareSweep(sendRpc(), addr(p, "from"), addr(p, "to"));
  },
  "internal.gift.broadcast": async (p) => {
    notPaused();
    return broadcastSweep(sendRpc(), addr(p, "from"), hexParam(p, "raw"));
  },

  // A swap step's exact unsigned transaction (nonce, gas and fees filled once, here) for Rust to sign.
  "internal.swap.unsigned": async (p) => {
    notPaused();
    return unsignedStep(client, str(p, "id"), swapStep(p));
  },

  // Rust's signature for that step: verified here too (every field, the approval id, the sender).
  "internal.swap.attachSigned": async (p) => {
    notPaused();
    const raw = str(p, "raw");
    if (!isHex(raw)) throw new Error("'raw' must be hex.");
    const owner = manualLeaseOwner(`${str(p, "id")}-${swapStep(p)}`);
    return attachSignedStep(str(p, "id"), swapStep(p), raw, (from) => acquireLease(vault, sepolia.chainId, from, owner));
  },

  // ---- batch payments (tx/batch.ts): only Rust calls internal.batch.*, with recipients it resolved ----
  "internal.batch.prepare": async (p) => {
    notPaused();
    for (const [k, b] of batches) if (!b.signed && b.prepared.expiresAt < Date.now()) batches.delete(k);
    const prepared = await prepareBatch({ rpc: sendRpc(), chain: sepolia }, p);
    batches.set(prepared.id, { prepared });
    return batchView(prepared);
  },
  // What the chain holds now for every listed token, atomic router and the delegator, at one verified
  // block: for scripts/atomic-pins.ts, whose output a person reviews before it becomes the pins.
  "internal.atomicSwap.readPins": async () => {
    const rpc = createRpcClient(await atomicSwapEndpoint(), { fetch: fetchAtomicSwap });
    const block = await rpc.request<string>("eth_blockNumber");
    const routers = VENUES.filter((v) => (ATOMIC_VENUE_IDS as readonly string[]).includes(v.id));
    const [tokens, contracts] = await Promise.all([
      Promise.all(TOKENS.filter((t) => t.address !== NATIVE_ETH).map(async (t) => ({ name: t.symbol, ...(await readToken(rpc, t.address, block)) }))),
      Promise.all([...routers.map((v) => ({ name: v.name, address: v.router })), { name: "account delegator", address: DELEGATOR }].map(async (c) => ({ ...c, codeHash: await readCodeHash(rpc, c.address, block) }))),
    ]);
    return { chainId: 11155111, block, tokens, contracts };
  },
  "internal.batch.prepareSwap": async (p) => {
    notPaused();
    str(p, "wallet");
    const from = addr(p, "from");
    // Rust already checked the pair, the amount and the policy; these are Node's own checks of the same.
    const listedIn = getToken(str(p, "tokenIn"));
    const tokenOut = getToken(str(p, "tokenOut"))?.symbol;
    if (!listedIn || listedIn.address === NATIVE_ETH || !tokenOut) throw new Error("An atomic swap sells a listed token for another listed token or ETH.");
    const tokenIn = listedIn.symbol;
    if (p.venues !== undefined && !Array.isArray(p.venues)) throw new Error("'venues' must be a list.");
    const venues = ATOMIC_VENUE_IDS.filter((id) => p.venues === undefined || (p.venues as unknown[]).includes(id));
    if (!venues.length) throw new Error("Connect Uniswap or SushiSwap to use atomic swaps.");
    const amountIn = str(p, "amountIn");
    if (!new RegExp(`^\\d+(?:\\.\\d{1,${listedIn.decimals}})?$`).test(amountIn)) {
      throw new Error(`Enter a ${tokenIn} amount with up to ${listedIn.decimals} decimal places.`);
    }
    if (p.enforcePolicy === true) {
      const check = checkSwapPolicyInput({ tokenIn, tokenOut, amountIn, slippageBps: p.slippageBps, chainId: sepolia.numericId });
      if (!check.ok) throw new Error(check.violations.map((v) => v.message).join(" "));
    }
    const endpoint = await atomicSwapEndpoint();
    const quoteClient = createPublicClient({ chain: viemSepolia, transport: http(endpoint, { timeout: 15_000, retryCount: 0, fetchFn: fetchAtomicSwap }) });
    const quote = await getQuote(quoteClient, { tokenIn, tokenOut, amountIn, slippageBps: int(p, "slippageBps"), user: from, venues });
    const prepared = await prepareAtomicSwapBatch({ rpc: createRpcClient(endpoint, { fetch: fetchAtomicSwap }), chain: sepolia }, from, quote);
    const swap = prepared.atomicSwap?.swap;
    if (!swap) throw new Error("The atomic swap was not prepared.");
    for (const [key, b] of batches) if (!b.signed && b.prepared.expiresAt < Date.now()) batches.delete(key);
    batches.set(prepared.id, { prepared });
    return {
      ...batchView(prepared), execution: "atomic", quote, valueUsd: Number(quote.amountIn) * quote.tokenIn.rate_usd,
      needsApproval: false, approve: null, swap: { ...swap, value: swap.value.toString() }, simulated: true, simulationError: null,
    };
  },
  // Undoing an account's batch upgrade; signed (internal.batch.unsigned / attachSigned) and
  // broadcast (batch.broadcast) like a batch.
  "internal.batch.prepareRevoke": async (p) => {
    notPaused();
    for (const [k, b] of batches) if (!b.signed && b.prepared.expiresAt < Date.now()) batches.delete(k);
    const prepared = await prepareRevoke({ rpc: sendRpc(), chain: sepolia }, p);
    batches.set(prepared.id, { prepared });
    return batchView(prepared);
  },
  // The agent's own calls Rust built (Lane B: disabling a schedule's grants, or the freeze); signed
  // and broadcast like a batch.
  "internal.batch.prepareCall": async (p) => {
    notPaused();
    for (const [k, b] of batches) if (!b.signed && b.prepared.expiresAt < Date.now()) batches.delete(k);
    const prepared = await prepareCall({ rpc: sendRpc(), chain: sepolia }, p);
    batches.set(prepared.id, { prepared });
    return batchView(prepared);
  },
  // The exact bytes and the snapshot Rust works the amounts out from.
  "internal.batch.unsigned": (p) => {
    const b = batches.get(str(p, "id"));
    if (!b) throw new Error("This batch isn't prepared any more. Prepare it again.");
    if (b.prepared.expiresAt < Date.now()) throw new Error("This batch's approval expired. Prepare it again with a fresh snapshot.");
    const { prepared } = b;
    return {
      unsigned: prepared.unsigned,
      approvalId: prepared.approvalId,
      from: prepared.from,
      expiresAt: prepared.expiresAt,
      snapshot: { block: prepared.snapshot.block.toString(), balances: Object.fromEntries(Object.entries(prepared.snapshot.balances).map(([k, v]) => [k, v.toString()])) },
    };
  },
  // Rust's signed bytes, checked here too before they're held for broadcast.
  "internal.batch.attachSigned": async (p) => {
    notPaused();
    const b = batches.get(str(p, "id"));
    if (!b) throw new Error("This batch isn't prepared any more. Prepare it again.");
    const raw = hexParam(p, "raw");
    const { hash } = await verifySignedBatch(b.prepared, raw);
    // the account's nonce is this batch's until it is broadcast (as for a send; schedules wait)
    acquireLease(vault, sepolia.chainId, b.prepared.from, manualLeaseOwner(str(p, "id")));
    b.signed = { raw, hash };
    return { hash, from: b.prepared.from, nonce: b.prepared.nonce, chainId: sepolia.chainId, kind: b.prepared.kind };
  },
  // Exactly the signed bytes, once, after the last checks (the whole batch must still succeed now).
  "batch.broadcast": async (p) => {
    notPaused();
    const id = str(p, "id");
    const b = batches.get(id);
    if (!b?.signed) throw new Error("Nothing signed for this batch. Sign it first.");
    if (b.broadcasting) throw new Error("This transaction is already being broadcast. Check its status by hash.");
    const done = () => {
      batches.delete(id);
      releaseLease(vault, sepolia.chainId, b.prepared.from, manualLeaseOwner(id));
    };
    b.broadcasting = true;
    try {
      const rpc = b.prepared.atomicSwap ? createRpcClient(await atomicSwapEndpoint(), { fetch: fetchAtomicSwap }) : sendRpc();
      const r = await broadcastBatch(rpc, sepolia, b.prepared, b.signed);
      if (b.prepared.atomicSwap || r.status !== "unknown") done();
      return { ...r, explorerUrl: `${EXPLORER}/tx/${r.hash}` };
    } catch (e) {
      if (e instanceof TransferError && e.code === "PRECHECK_FAILED") done(); // discarded: prepare again
      throw e;
    } finally {
      b.broadcasting = false;
    }
  },

  // Rust's signature for a prepared send: verified here too (every field, the approval id, the sender),
  // then held for send.broadcast exactly like a send.sign result. Never re-signed.
  "internal.send.attachSigned": async (p) => {
    notPaused();
    const id = str(p, "id");
    const s = preparedSend(p);
    const raw = str(p, "raw");
    if (!isHex(raw)) throw new Error("'raw' must be hex.");
    const signed = await acceptSignedTransfer(s.prepared, raw);
    const from = s.prepared.from;
    // Held until broadcast, so a `wallet send` in another PAWS process can't take the same nonce
    acquireLease(vault, s.prepared.chain.chainId, from, manualLeaseOwner(id));
    s.signed = signed;
    return { hash: s.signed.hash, chainId: s.prepared.chain.chainId, nonce: String(s.signed.tx.nonce), from };
  },

  "internal.tx.reconcile": (p) => {
    const nonce = str(p, "nonce");
    if (!/^(0|[1-9][0-9]{0,77})$/.test(nonce)) throw new Error("'nonce' must be a decimal string.");
    const rpc = p.rpc === "selected" ? sendRpc() : scheduledRpc();
    return reconcileTransfer(rpc, sepolia, { hash: hexParam(p, "hash"), from: addr(p, "from"), nonce: BigInt(nonce) });
  },
};

// ---- protocol loop ----------------------------------------------------------

// The phone's embedded Node (nodejs-mobile) runs inside the app's own process, so Rust hands it a pipe pair
// instead of stdio, and the bridge must never call process.exit there (it would end the whole app).
const embeddedIn = process.env.PAWS_BRIDGE_IN_FD;
const embeddedOut = process.env.PAWS_BRIDGE_OUT_FD;
const output = embeddedOut ? createWriteStream("", { fd: Number(embeddedOut) }) : process.stdout;
const exit = () => {
  if (!embeddedOut) process.exit(0);
};

function reply(msg: object) {
  output.write(JSON.stringify(msg, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
}

let inFlight = 0;
let closing = false;
const rl = createInterface({ input: embeddedIn ? createReadStream("", { fd: Number(embeddedIn) }) : process.stdin });
rl.on("line", async (line) => {
  let id: unknown = null;
  const events: NotificationEventInput[] = [];
  inFlight++;
  try {
    const req = JSON.parse(line) as { id: unknown; method: string; params?: Params };
    id = req.id;
    if (managed && req.method === "rpc.read") throw new Error("Use the wallet network policy for RPC reads.");
    const fn = Object.hasOwn(methods, req.method) ? methods[req.method] : undefined;
    if (!fn) throw new Error(`Unknown method '${req.method}'.`);
    const policy: ReadPolicy = DISPLAY_METHODS.has(req.method) ? "display" : "signing";
    const result = await requestEvents.run(events, () => readPolicy.run(policy, () => networkOperation.run(req.method, () => isolation.run(circuits.isolationFor(req.method, req.params ?? {}), async () => {
      if (managed && rpcMethods.has(req.method)) {
        const scheduled = req.method === "internal.grant.state" || req.method === "internal.schedule.prepareRedemption" || req.method === "internal.tx.broadcast"
          || req.method === "internal.chain.scan" || (req.method === "internal.tx.reconcile" && req.params?.rpc !== "selected");
        const endpoint = endpoints.get(scheduled ? "SEPOLIA" : mode)!;
        await verifyChain(scheduled ? scheduledRpc() : sendRpc(), endpoint);
      }
      return fn(req.params ?? {});
    }))));
    reply({ id, ok: true, result: result ?? null, ...(events.length ? { events } : {}) });
  } catch (e) {
    reply({ id, ok: false, error: shortError(e), ...(events.length ? { events } : {}) });
  } finally {
    if (--inFlight === 0 && closing) exit();
  }
});
// The app went away: finish what's running, then exit
rl.on("close", () => {
  closing = true;
  if (inFlight === 0) exit();
});
