/**
 * Web search, run in the sidecar (bridge.ts "web.search").
 *
 *   1. checkQuery: refuse an address, a tx hash, any long hex, part of a recovery phrase, or a query
 *      over MAX_QUERY ........................................................................ throws
 *   2. the provider: in the app, `searchWith` the one the user chose (their Settings key's service, or a
 *      keyless one); in the terminal, `webSearch` tries the environment's keys, Tavily → Exa → Firecrawl
 *   3. the request with a time limit ............................................. HTTP error / timeout throws
 *   4. keep at most MAX_RESULTS results with an http(s) URL; snippets cut to MAX_SNIPPET
 *
 * Privacy: the query leaves the laptop to the provider. Step 1 keeps the user's own addresses and hashes
 * out of it, so a search can't tie a wallet to a question. Results are untrusted web text: the
 * agent pipeline runs Prompt Guard on them before the model sees them.
 */
import { joinedHex } from "../pipeline/harness/joinedHex";
import { phraseExposure } from "../pipeline/intent/likelyPhrase";
import { scrubSecrets } from "../pipeline/intent/secrets";

export const TAVILY_URL = "https://api.tavily.com/search";
export const EXA_URL = "https://api.exa.ai/search";
export const FIRECRAWL_URL = "https://api.firecrawl.dev/v2/search";
export const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";
export const WIKIPEDIA_URL = "https://en.wikipedia.org/w/api.php";
export const MARGINALIA_URL = "https://api2.marginalia-search.com/search";
export const MAX_QUERY = 200;
export const MAX_RESULTS = 5;
export const FIRECRAWL_LIMIT = 2;
export const MAX_SNIPPET = 500;
export const SEARCH_TIMEOUT_MS = 10_000;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/**
 * TAVILY_API_KEY, read on each call: the environment first, then .env.local (the app's sidecar is
 * started by Tauri without the shell's environment). Never logged or returned.
 */
export function searchApiKey(env: Record<string, string | undefined>, envLocal: () => Record<string, string | undefined>): string | undefined {
  return env.TAVILY_API_KEY?.trim() || envLocal().TAVILY_API_KEY?.trim() || undefined;
}

/**
 * EXA_API_KEY, read on each call: the environment first, then .env.local. Never logged or returned.
 */
export function exaApiKey(env: Record<string, string | undefined>, envLocal: () => Record<string, string | undefined>): string | undefined {
  return env.EXA_API_KEY?.trim() || envLocal().EXA_API_KEY?.trim() || undefined;
}

/**
 * FIRECRAWL_API_KEY, read on each call: the environment first, then .env.local. Never logged or returned.
 */
export function firecrawlApiKey(env: Record<string, string | undefined>, envLocal: () => Record<string, string | undefined>): string | undefined {
  return env.FIRECRAWL_API_KEY?.trim() || envLocal().FIRECRAWL_API_KEY?.trim() || undefined;
}

/** The services a user's own Settings key can be for (one key at a time, kept in the encrypted profile). */
export const KEYED_PROVIDERS = ["tavily", "exa", "firecrawl"] as const;
export type KeyedProvider = (typeof KEYED_PROVIDERS)[number];
/** Services that need no key: less private (no account of the user's, but scraped pages or shared public access) and
 *  their text may be hostile. Used only after the user picks one; results still pass the tool guard and the judge. */
export const KEYLESS_PROVIDERS = ["duckduckgo", "wikipedia", "marginalia"] as const;
export type KeylessProvider = (typeof KEYLESS_PROVIDERS)[number];
export type SearchChoice = { provider: KeyedProvider; apiKey: string } | { provider: KeylessProvider };

export const isKeyedProvider = (p: unknown): p is KeyedProvider => (KEYED_PROVIDERS as readonly unknown[]).includes(p);
export const isKeylessProvider = (p: unknown): p is KeylessProvider => (KEYLESS_PROVIDERS as readonly unknown[]).includes(p);

/** For the warm-up status: no key, the last search failed, or available. */
export type WebSearchStatus = "available" | "no_key" | "error";
export const webSearchStatus = (
  apiKey: string | undefined,
  lastFailed: boolean,
  fallbackApiKey?: string | undefined,
  secondFallbackApiKey?: string | undefined,
): WebSearchStatus => (!apiKey && !fallbackApiKey && !secondFallbackApiKey ? "no_key" : lastFailed ? "error" : "available");

/** The trimmed query, or throws with the reason. Runs before anything is sent. */
export function checkQuery(query: string): string {
  const q = query.trim();
  if (!q) throw new Error("The search query is empty.");
  if (q.length > MAX_QUERY) throw new Error(`The search query is longer than ${MAX_QUERY} characters.`);
  if (/[0-9a-f]{40,}/i.test(q) || joinedHex(q).length) {
    throw new Error("The search query contains an address, a transaction hash or a key; those are never sent to web search.");
  }
  // goal partial-seed-guard: the query leaves the device as written, so never with part of a recovery phrase
  if (phraseExposure(q).level === "block" || scrubSecrets(q).found.length) {
    throw new Error("The search query looks like part of a recovery phrase or a key; it is never sent to web search.");
  }
  return q;
}

export async function webSearch(
  query: string,
  /** `fetch` is required: the bridge passes its Tor route (server/egress.ts), so search never goes direct. */
  opts: { apiKey: string | undefined; fallbackApiKey?: string | undefined; firecrawlApiKey?: string | undefined; fetch: typeof fetch; timeoutMs?: number },
): Promise<SearchResult[]> {
  const q = checkQuery(query);
  if (!opts.apiKey && !opts.fallbackApiKey && !opts.firecrawlApiKey) {
    throw new Error("Web search is off (no TAVILY_API_KEY, EXA_API_KEY or FIRECRAWL_API_KEY).");
  }
  const timeoutMs = opts.timeoutMs ?? SEARCH_TIMEOUT_MS;

  const attempts: Array<() => Promise<SearchResult[]>> = [];
  if (opts.apiKey) attempts.push(() => searchTavily(q, opts.apiKey!, opts.fetch, timeoutMs));
  if (opts.fallbackApiKey) attempts.push(() => searchExa(q, opts.fallbackApiKey!, opts.fetch, timeoutMs));
  if (opts.firecrawlApiKey) attempts.push(() => searchFirecrawl(q, opts.firecrawlApiKey!, opts.fetch, timeoutMs));

  let lastErr: unknown;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** One provider, no fallback: the app's path, where the user chose the provider (their Settings key or a keyless one). */
export async function searchWith(query: string, choice: SearchChoice, opts: { fetch: typeof fetch; timeoutMs?: number }): Promise<SearchResult[]> {
  const q = checkQuery(query);
  const t = opts.timeoutMs ?? SEARCH_TIMEOUT_MS;
  switch (choice.provider) {
    case "tavily":
      return searchTavily(q, choice.apiKey, opts.fetch, t);
    case "exa":
      return searchExa(q, choice.apiKey, opts.fetch, t);
    case "firecrawl":
      return searchFirecrawl(q, choice.apiKey, opts.fetch, t);
    case "duckduckgo":
      return searchDuckDuckGo(q, opts.fetch, t);
    case "wikipedia":
      return searchWikipedia(q, opts.fetch, t);
    case "marginalia":
      return searchMarginalia(q, opts.fetch, t);
  }
}

/** fetch with the time limit; a timeout, an unreachable host or a non-2xx answer throws a fixed message. */
async function send(doFetch: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error("Web search did not answer in time.");
    throw new Error("Web search could not be reached.");
  }
  if (!res.ok) throw new Error(`Web search failed (HTTP ${res.status}).`);
  return res;
}

/** DuckDuckGo's no-JavaScript page, scraped: result links are DuckDuckGo redirects carrying the target in `uddg`. */
async function searchDuckDuckGo(q: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const res = await send(doFetch, DUCKDUCKGO_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ q }).toString(),
  }, timeoutMs);
  return parseDuckDuckGo(await res.text()).slice(0, MAX_RESULTS);
}

export function parseDuckDuckGo(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  for (const [, attrs = "", inner = ""] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const cls = /\bclass="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const last = out[out.length - 1];
    if (/\bresult__a\b/.test(cls)) {
      const url = duckDuckGoTarget(/\bhref="([^"]*)"/.exec(attrs)?.[1] ?? "");
      if (url) out.push({ title: plainText(inner).slice(0, 200), url: url.slice(0, 500), snippet: "" });
    } else if (/\bresult__snippet\b/.test(cls) && last) {
      last.snippet = plainText(inner).slice(0, MAX_SNIPPET);
    }
  }
  return out;
}

/** The real target of a result link, or null (an ad, a DuckDuckGo-internal link, anything not http(s)). */
function duckDuckGoTarget(href: string): string | null {
  let u: URL;
  try {
    u = new URL(decodeEntities(href), "https://html.duckduckgo.com");
  } catch {
    return null;
  }
  const target = u.hostname.endsWith("duckduckgo.com") ? u.searchParams.get("uddg") : u.href;
  return target && /^https?:\/\//i.test(target) ? target : null;
}

async function searchWikipedia(q: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const params = new URLSearchParams({ action: "query", list: "search", format: "json", utf8: "1", srlimit: String(MAX_RESULTS), srsearch: q });
  // Wikimedia asks API clients to name themselves: a generic name, nothing about the user.
  const res = await send(doFetch, `${WIKIPEDIA_URL}?${params}`, { headers: { "user-agent": "PAWS-wallet/1.0" } }, timeoutMs);
  const body = (await res.json().catch(() => null)) as { query?: { search?: unknown } } | null;
  const list: unknown[] = Array.isArray(body?.query?.search) ? body.query.search : [];
  return list
    .flatMap((r): SearchResult[] => {
      if (!r || typeof r !== "object") return [];
      const { title, snippet } = r as Record<string, unknown>;
      if (typeof title !== "string" || !title) return [];
      const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
      return [{ title: title.slice(0, 200), url: url.slice(0, 500), snippet: typeof snippet === "string" ? plainText(snippet).slice(0, MAX_SNIPPET) : "" }];
    })
    .slice(0, MAX_RESULTS);
}

/** Marginalia's API with its shared "public" key (rate limited across everyone who uses it). */
async function searchMarginalia(q: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const params = new URLSearchParams({ query: q, count: String(MAX_RESULTS) });
  const res = await send(doFetch, `${MARGINALIA_URL}?${params}`, { headers: { "API-Key": "public" } }, timeoutMs);
  const body = (await res.json().catch(() => null)) as { results?: unknown } | null;
  const results: unknown[] = Array.isArray(body?.results) ? body.results : [];
  return results
    .flatMap((r): SearchResult[] => {
      if (!r || typeof r !== "object") return [];
      const { title, url, description } = r as Record<string, unknown>;
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
      return [{ title: typeof title === "string" ? title.slice(0, 200) : "", url: url.slice(0, 500), snippet: typeof description === "string" ? description.slice(0, MAX_SNIPPET) : "" }];
    })
    .slice(0, MAX_RESULTS);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (!k.startsWith("#")) return ENTITIES[k] ?? "";
    const code = k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** HTML fragment → plain text (tags dropped, entities decoded, whitespace collapsed). Shown as text, never as HTML. */
function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

async function searchTavily(q: string, apiKey: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const res = await send(doFetch, TAVILY_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query: q, search_depth: "basic", max_results: MAX_RESULTS, include_answer: false, include_raw_content: false, include_images: false }),
  }, timeoutMs);

  const body = (await res.json().catch(() => null)) as { results?: unknown } | null;
  const results = Array.isArray(body?.results) ? body.results : [];
  return results.flatMap(toResult).slice(0, MAX_RESULTS);
}

async function searchExa(q: string, apiKey: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const res = await send(doFetch, EXA_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ query: q, type: "auto", numResults: MAX_RESULTS, contents: { highlights: true } }),
  }, timeoutMs);

  const body = (await res.json().catch(() => null)) as { results?: unknown } | null;
  const results = Array.isArray(body?.results) ? body.results : [];
  return results.flatMap(toExaResult).slice(0, MAX_RESULTS);
}

async function searchFirecrawl(q: string, apiKey: string, doFetch: typeof fetch, timeoutMs: number): Promise<SearchResult[]> {
  const res = await send(doFetch, FIRECRAWL_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query: q, limit: FIRECRAWL_LIMIT }),
  }, timeoutMs);

  const body = (await res.json().catch(() => null)) as { success?: unknown; data?: unknown } | null;
  if (body?.success === false) throw new Error("Web search failed.");
  const data = body?.data;
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { web?: unknown }).web)
      ? (data as { web: unknown[] }).web
      : [];
  return list.flatMap(toFirecrawlResult).slice(0, FIRECRAWL_LIMIT);
}

function cleanMarkdown(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function toResult(r: unknown): SearchResult[] {
  if (!r || typeof r !== "object") return [];
  const { title, url, content } = r as Record<string, unknown>;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
  return [{ title: typeof title === "string" ? title.slice(0, 200) : "", url: url.slice(0, 500), snippet: typeof content === "string" ? content.slice(0, MAX_SNIPPET) : "" }];
}

function toFirecrawlResult(r: unknown): SearchResult[] {
  if (!r || typeof r !== "object") return [];
  const { title, metadata, url, description, markdown } = r as Record<string, unknown>;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
  const metaTitle = metadata && typeof metadata === "object" ? (metadata as { title?: unknown }).title : undefined;
  const resolvedTitle = typeof title === "string" ? title : typeof metaTitle === "string" ? metaTitle : "";
  const rawSnippet = typeof description === "string" ? description : typeof markdown === "string" ? cleanMarkdown(markdown) : "";
  return [{ title: resolvedTitle.slice(0, 200), url: url.slice(0, 500), snippet: rawSnippet.slice(0, MAX_SNIPPET) }];
}

function toExaResult(r: unknown): SearchResult[] {
  if (!r || typeof r !== "object") return [];
  const { title, url, highlights, text } = r as Record<string, unknown>;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
  const rawSnippet = Array.isArray(highlights)
    ? highlights.filter((h): h is string => typeof h === "string").join(" ")
    : typeof text === "string"
      ? text
      : "";
  return [{ title: typeof title === "string" ? title.slice(0, 200) : "", url: url.slice(0, 500), snippet: rawSnippet.slice(0, MAX_SNIPPET) }];
}
