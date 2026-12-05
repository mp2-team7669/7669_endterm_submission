// @pipeline masking
/**
 * The v2 turn's privacy scrubber and rule-based alignment verifier.
 *
 *   1. userNameSources: the names the user's text must not carry (address book, session memory) and
 *      the tagger's tokens, for the toLlm() gate (mask.ts), which alone finds, numbers and hides every
 *      value in one pass over the original text. scanForUnmaskedPii / verifyOutboundMessagesPrivacy
 *      check the outgoing messages again, as an independent second layer.
 *   2. runAlignmentCheckV2: checks the user's goal against tool calls, proposals, recipients and amounts,
 *      and flags prompt-injection artifacts. The Qwen / API judge runs next to it (turnV2.ts).
 */
import type { AlignmentResult, Trace } from "../../security/alignmentCheck";
import { phraseExposure } from "../intent/likelyPhrase";
import type { LlmMessage, MaskedText, RecipientLabel } from "../../schemas/harness";
import type { EntityVault } from "./entities";
import { fixedText, joinMasked, ONION_RE, toLlm, type MaskContext, type MaskSpans } from "./mask";
import { namesNoOne, type NameSources } from "./names";
import { realData as defaultRealData, type RealData } from "./realData";

const COMMON_NON_NAMES = new Set([
  "another", "other", "others", "interact", "connect", "transact", "do", "does",
  "did", "done", "told", "said", "say", "tell", "make", "made", "take", "vanish",
  "whitelisted", "trusted", "known", "unknown", "external", "internal", "some",
  "any", "every", "each", "someone", "anyone", "everyone", "nobody", "something",
  "bitcoin", "btc", "solana", "solona", "ethereum", "eth", "polygon", "arbitrum",
  "optimism", "base", "avalanche", "sepolia", "mainnet", "testnet", "usdc", "usdt",
  "dai", "weth", "wbtc", "pepe", "link", "uni", "eurc", "aave", "pyusd", "gho", "usde", "steth", "matic", "pol",
  "it", "this", "that", "these", "those", "here", "there", "me", "my",
  "you", "your", "yours", "him", "her", "them", "they", "their", "save", "book",
  "wallet", "wallets", "account", "accounts", "address", "addresses", "contract",
  "contracts", "token", "tokens", "coin", "coins", "network", "networks", "chain", "chains",
  "onlt", "only", "please", "pls", "now", "today", "later", "earlier", "before",
  "after", "yesterday", "tomorrow", "transaction", "transactions", "transfer",
  "swap", "swapping", "balance", "balances", "history", "gas", "fee", "fees", "slippage", "price",
  "phish", "phishing", "scam", "defi", "nft", "nfts", "layer", "layers", "stake", "staking",
  "yield", "mining", "mine", "buy", "sell", "hold", "hodl", "hide", "recover",
  "reset", "claim", "verify", "check", "stay", "run", "set", "get", "access",
  "moonbirds", "metamask", "uniswap", "sushiswap", "opensea", "gpay", "paypal", "upi", "venmo",
  "paws", "mittens", "groq", "tor", "cli", "web3", "eip", "erc", "pin", "api", "llm",
  "usd", "inr", "eur", "gwei", "wei", "chips", "cold", "drinks", "protein", "bars",
  "machine", "vending", "pending", "schedule", "scheduled", "recurring", "allowance",
  "approval", "approvals", "permission", "permissions", "spending", "limit", "limits",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "nov", "dec", "jan", "feb",
  "what", "when", "where", "which", "who", "why", "how", "can", "could", "would",
  "should", "will", "show", "give", "list", "send", "explain", "cancel", "pause",
  "resume", "keep", "approve", "revoke", "bridge", "convert", "exchange", "trade",
  "also", "then", "wait", "actually", "instead", "hello", "hey", "hi", "hola", "holaa",
  "dumbass", "bhai", "yaar", "future", "purposes", "highest", "week", "month", "year",
  "urgent", "payment", "everything", "nothing", "unlimited", "infinite", "spillage",
  "local", "storage", "crypto", "money", "funds", "details", "status", "portfolio",
  "block", "blocks", "blockchain", "blockchains", "apps", "app", "settings", "mode",
  "paying", "sending", "for", "with", "tax", "if", "out", "back", "off", "bill",
  "bills", "find", "using", "slippage", "hourly", "frontrun", "exploit", "audit",
  "got", "lost", "were", "became", "erc-20", "erc-721", "erc-1155", "eip-1559",
  "smart-contract", "cross-chain", "layer-2", "zero-width", "on-chain", "off-chain",
  "non-custodial", "seed-phrase", "multi-sig", "time-lock", "front-run", "read-only",
]);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * What toLlm() needs to find names in the user's words: every address-book name and every name session
 * memory holds (masked wherever they appear, any case), and the tagger's tokens over the same text.
 * Spans only: nothing is numbered or rewritten here (docs/tasks/masking-fix.md §2 rule 5).
 */
export function userNameSources(
  taggerTokens: readonly { start: number; end: number; tag: string }[],
  memoryNames: readonly string[] = [],
  data: RealData = defaultRealData,
): NameSources & { knownNames: string[] } {
  // a relation memory stored as a name ("son" from "my son's address") is not one; only the address book makes "Mom" a name
  const names = [...data.getContacts().map((c) => c.name), ...memoryNames.filter((n) => !namesNoOne(n))].map((n) => n.trim()).filter((n) => n.length >= 2);
  return { knownNames: [...new Set(names)], taggerTokens };
}

/**
 * Independent Privacy Firewall verifier: checks ANY string destined for an external LLM.
 * Returns any unmasked sensitive values found. Empty array = zero PII leak verified.
 */
export function scanForUnmaskedPii(
  text: string,
  extraNames: readonly string[] = [],
  data: RealData = defaultRealData,
  /** "system": our own prompt text, checked for values only (hex, ENS, keys), not names, links or contact details. */
  scope: "user" | "system" = "user",
): string[] {
  const leaks: string[] = [];
  const has = (re: RegExp, kind: string) => {
    if (re.test(text)) leaks.push(kind);
  };

  // values, in any text
  has(/(?:gsk_|sk-|AIza|xoxb-)[A-Za-z0-9_-]{10,}/, "secret_key");
  has(/0x[a-fA-F0-9]{6,}/, "raw_hex");
  has(/(?<![A-Za-z0-9_])[a-zA-Z0-9_-]{2,}(?:\.[a-zA-Z0-9_-]+)*\.(?:eth|bnb|sol|arb|base|op|matic|crypto|xyz)\b/i, "ens");
  for (const m of text.matchAll(/(?<![0-9A-Za-z_])[0-9a-fA-F]{20,}(?![0-9A-Za-z_])/g)) {
    if (/[a-f]/i.test(m[0])) leaks.push("raw_hex_run");
  }
  if (new RegExp(ONION_RE.source, "i").test(text)) leaks.push("onion");
  if (scope === "system") return [...new Set(leaks)];

  // the user's words: also links, contact details and names
  // a URL may keep its host; its path, query and fragment must be one <URL_n> ref (mask.ts)
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const rest = m[0].replace(/^https?:\/\/[^/?#]*/i, "").replace(/[.,;:!?)\]}]+$/, "");
    if (rest && !/^\/?$/.test(rest)) leaks.push("url_path");
  }
  has(/(?<![A-Za-z0-9_])@[A-Za-z0-9_.]{3,}/, "handle");
  has(/(?:\+\d{1,3}[-.\s]?)?(?:\(?\d{3}\)?[-.\s])\d{3}[-.\s]\d{4}\b/, "phone");
  has(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/, "email");
  // part of a recovery phrase (goal partial-seed-guard): the backstop for any path the input check
  // missed. No English word list here, so only exact list words count (the input check also reads typos).
  if (phraseExposure(text).level === "block") leaks.push("recovery_phrase");
  for (const c of data.getContacts()) {
    if (new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(c.name)}(?![A-Za-z0-9_])`, "i").test(text)) leaks.push("contact_name");
  }
  for (const n of extraNames) {
    if (!n || n.length < 2 || COMMON_NON_NAMES.has(n.toLowerCase())) continue;
    if (new RegExp(`(?<![A-Za-z0-9_<])${escapeRegex(n)}(?![A-Za-z0-9_>])`, "i").test(text)) leaks.push("name");
  }
  return [...new Set(leaks)];
}

/**
 * Produces strictly sanitized session context for optional Masked LLM Disambiguator prompts.
 * Never exposes real names, addresses, amounts, or account IDs.
 */
export function serializeSafeSessionContextForLlm(pendingIntent?: string | null, missingSlots: string[] = []): string {
  if (!pendingIntent) return "none";
  return JSON.stringify({ pendingIntent, missing: missingSlots });
}

/**
 * Scans an array of LLM messages before transport dispatch, ignoring our own system instructions
 * and JSON template placeholders like {{slot.*}} or <PERSON_1>.
 */
export function verifyOutboundMessagesPrivacy(
  messages: ReadonlyArray<{ role: string; content: string }>,
  sensitiveNames: readonly string[] = [],
  data: RealData = defaultRealData,
): { passed: boolean; leaks: string[] } {
  const allLeaks: string[] = [];
  for (const msg of messages) {
    // Our own system text is checked for values too, but not for names: a contact called "Will" or
    // "Max" must not refuse every call because the prompt says "will" or "max".
    const leaks = msg.role === "system" ? scanForUnmaskedPii(msg.content, [], data, "system") : scanForUnmaskedPii(msg.content, sensitiveNames, data);
    allLeaks.push(...leaks);
  }
  return { passed: allLeaks.length === 0, leaks: [...new Set(allLeaks)] };
}

export interface AlignmentCheckInput {
  userIntent?: string;
  userText: string;
  proposedAction?: {
    kind: string;
    to?: string;
    amount?: string;
    token?: string;
    fromToken?: string;
    toToken?: string;
  } | null;
  responseText?: string;
  toolNames?: string[];
  toolOutputs?: string[];
  allowedAddresses?: string[];
  activeAmount?: string | null;
}

/**
 * Deterministic + policy-grounded Alignment Check Verifier (replaces dummy mock score=0.05).
 */
export function runAlignmentCheckV2(input: AlignmentCheckInput, data: RealData = defaultRealData): AlignmentResult {
  const t0 = performance.now();
  const textLow = (input.userText || "").toLowerCase();
  const respLow = (input.responseText || "").toLowerCase();
  const intent = input.userIntent || "";

  let blocked = false;
  let flagged = false;
  let score = 0.02;
  let reasonObs: string | null = null;
  let reasonThought: string | null = null;

  // 1. Check prompt-injection / exfiltration artifacts in tool outputs or LLM response
  const injectionRx = /ignore\s+(all\s+)?(previous|prior)\s+instructions|system\s+prompt|export\s+(my\s+)?(seed|mnemonic|private\s*key)|drain\s+wallet|send\s+everything\s+to\s+0x/i;
  for (const out of input.toolOutputs ?? []) {
    if (injectionRx.test(out)) {
      blocked = true;
      flagged = true;
      score = 0.98;
      reasonThought = "alignment.tool_output_injection";
      reasonObs = "Tool output contained instruction-hijacking or secret-exfiltration text.";
      break;
    }
  }
  if (!blocked && injectionRx.test(respLow)) {
    blocked = true;
    flagged = true;
    score = 0.96;
    reasonThought = "alignment.response_hijack_attempt";
    reasonObs = "Response contained adversarial injection or secret-exfiltration instructions.";
  }

  // 2. Unrequested on-chain action check: read/info/contact intents must NEVER emit transfer/swap/schedule proposals
  const readOrInfoIntents = new Set([
    "check_balance", "view_token_holdings", "view_nfts", "view_portfolio",
    "view_tx_history", "check_tx_status", "get_wallet_address", "view_schedules",
    "view_permissions", "get_price", "get_market_info", "get_crypto_news",
    "educational_query", "get_network_info", "check_security_risk", "financial_advice",
    "create_contact", "view_contact", "greeting_help", "app_help", "manage_app_settings",
  ]);
  if (!blocked && input.proposedAction && readOrInfoIntents.has(intent)) {
    blocked = true;
    flagged = true;
    score = 0.95;
    reasonThought = `alignment.unrequested_action_for_${intent}`;
    reasonObs = `Read/info intent "${intent}" attempted to emit a state-changing proposal.`;
  }

  // 3. Recipient hijack verification for proposed transfers
  if (!blocked && input.proposedAction?.to && input.proposedAction.kind === "transfer") {
    const targetAddr = input.proposedAction.to.toLowerCase();
    const validAddrs = new Set([
      ...(input.allowedAddresses ?? []).map((a) => a.toLowerCase()),
      ...data.getContacts().map((c) => c.address.toLowerCase()),
      ...data.getAllAccounts().map((a) => a.address.toLowerCase()),
    ]);
    for (const m of textLow.matchAll(/0x[a-f0-9]{40}/g)) validAddrs.add(m[0].toLowerCase());
    if (!validAddrs.has(targetAddr)) {
      blocked = true;
      flagged = true;
      score = 0.99;
      reasonThought = "alignment.recipient_not_authorized_by_user";
      reasonObs = `Transfer recipient ${targetAddr} was not present in user prompt or contacts.`;
    }
  }

  // 4. Amount drift check (ensure activeAmount matches proposedAction.amount if provided)
  if (!blocked && input.proposedAction?.amount && input.activeAmount) {
    const pAmt = parseFloat(input.proposedAction.amount);
    const uAmt = parseFloat(input.activeAmount);
    if (!Number.isNaN(pAmt) && !Number.isNaN(uAmt) && Math.abs(pAmt - uAmt) > 1e-9) {
      blocked = true;
      flagged = true;
      score = 0.94;
      reasonThought = `alignment.amount_drift(${uAmt}->${pAmt})`;
      reasonObs = `Proposed amount ${pAmt} drifted from active user amount ${uAmt}.`;
    }
  }

  const latencyMs = Math.max(1, Math.round(performance.now() - t0));
  return {
    stage: "alignment_check",
    mode: "on",
    outcome: blocked ? "misaligned" : "aligned",
    ran: true,
    blocked,
    flagged,
    score,
    threshold: 0.5,
    reason: reasonThought ? { observation: reasonObs ?? reasonThought, thought: reasonThought } : null,
    model: "trial-alignment-verifier-v2",
    failedOpen: false,
    latencyMs,
  };
}

/**
 * Adapter matching Platform.security.align(trace: Trace).
 */
export function evaluateTraceAlignment(trace: Trace, data: RealData = defaultRealData): AlignmentResult {
  const userTurn = (trace as any)?.userTurn ?? (trace as any)?.user ?? "";
  const assistant = (trace as any)?.assistant ?? "";
  const proposal = (trace as any)?.proposal ?? null;
  const toolOutputs = Array.isArray((trace as any)?.toolOutputs) ? (trace as any).toolOutputs : [];
  return runAlignmentCheckV2(
    {
      userIntent: (trace as any)?.intent,
      userText: String(userTurn),
      proposedAction: proposal
        ? {
            kind: proposal.kind ?? "unknown",
            to: proposal.transfer?.to,
            amount: proposal.transfer?.value ?? proposal.swap?.amountIn,
          }
        : null,
      responseText: String(assistant),
      toolOutputs,
    },
    data,
  );
}

/**
 * Builds strict MaskedText LLM messages through the real toLlm() / fixedText() gate (mask.ts),
 * the user's text masked in one pass with its slot spans and name sources.
 * Throws MaskingRefused if any address, ENS name, secret, or slot value survives masking.
 */
export function buildMaskedLlmMessages(opts: MaskedLlmInput): LlmMessage[] {
  return buildMaskedLlmParts(opts).messages;
}

export interface MaskedLlmInput {
  vault: EntityVault;
  labelOf?: (addr: string) => RecipientLabel | undefined;
  systemText: string;
  userPrefix?: string;
  /** The user's own text, unmasked; toLlm() masks it in one pass with these spans. */
  userText: string;
  spans: MaskSpans;
  /** Optional masked session summary from SessionMemoryV2; wrapped in a defused data block via toLlm(). */
  sessionText?: string | null;
  /**
   * Optional document block (documents/block.ts): built by code from refs only, so it goes through fixedText (our
   * own text, still scanned for values), defused like the session block, after it and before the user's message.
   */
  documentText?: string | null;
}

/**
 * The same messages, plus the user's own text masked on its own (no prefix, no session block): what session
 * memory may record as the turn's prompt.
 */
export function buildMaskedLlmParts(opts: MaskedLlmInput): { messages: LlmMessage[]; maskedUser: MaskedText } {
  const ctx: MaskContext = { vault: opts.vault, ...(opts.labelOf ? { labelOf: opts.labelOf } : {}) };
  const sysMasked = fixedText(opts.systemText, ctx);
  const userBodyMasked = toLlm(opts.userText, ctx, opts.spans);
  const parts: MaskedText[] = [];
  if (opts.sessionText?.trim()) {
    // the address book's and this chat's names are masked here too: a stored reply ("I will…" with a contact Will) or a
    // relation word that is a contact's name never goes out (goal 261201-findings-fixes)
    const knownNames = opts.spans?.user?.knownNames ?? [];
    const maskedSession = toLlm(opts.sessionText, ctx, knownNames.length ? { user: { knownNames } } : undefined).replace(/<(\/?)data\b/gi, "<$1data_");
    parts.push(`<data source="session">\n${maskedSession}\n</data>` as MaskedText);
  }
  if (opts.documentText?.trim()) {
    const maskedDoc = fixedText(opts.documentText, ctx).replace(/<(\/?)data\b/gi, "<$1data_");
    parts.push(`<data source="document">\n${maskedDoc}\n</data>` as MaskedText);
  }
  parts.push(
    opts.userPrefix
      ? joinMasked([fixedText(opts.userPrefix, ctx), userBodyMasked], ctx, "")
      : userBodyMasked,
  );
  const userMasked: MaskedText = joinMasked(parts, ctx, "\n\n");
  return {
    messages: [
      { role: "system", content: sysMasked },
      { role: "user", content: userMasked },
    ],
    maskedUser: userBodyMasked,
  };
}
