/**
 * Crypto news from public RSS feeds, read in the sidecar (bridge "news.latest") through Tor. No key and
 * no account: every request is the same public feed URL for everyone.
 *
 * One primary source and its fallbacks, tried in order: the first that answers with news is shown,
 * with its name, and the ones before it are listed as unavailable. If none answers, the last news that
 * did is returned marked stale. Every feed was checked to answer over Tor without a redirect
 * (the route refuses redirects); CoinDesk and Blockworks redirect, so they aren't here.
 *
 * Feed text is untrusted: only a headline, a link on the source's own site and a date are kept, as
 * plain text, and nothing from a feed is ever sent to the model.
 */
import type { MarketSymbol } from "../market/schema";
import { logger } from "../utils/logger";
import { NewsArticle, NewsFeed, type NewsSourceInfo } from "./schema";

export interface NewsSource extends NewsSourceInfo {
  feed: string;
}

/** The primary source first, then its fallbacks. */
export const NEWS_SOURCES: readonly NewsSource[] = [
  { id: "theblock", name: "The Block", home: "https://www.theblock.co", feed: "https://www.theblock.co/rss.xml" },
  { id: "decrypt", name: "Decrypt", home: "https://decrypt.co", feed: "https://decrypt.co/feed" },
  { id: "cointelegraph", name: "Cointelegraph", home: "https://cointelegraph.com", feed: "https://cointelegraph.com/rss" },
  { id: "thedefiant", name: "The Defiant", home: "https://thedefiant.io", feed: "https://thedefiant.io/api/feed" },
];

const FRESH_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_FEED_CHARS = 4_000_000;
const MAX_ARTICLES = 40;
/** Fewer than this and the source counts as not answering. */
const MIN_ARTICLES = 3;
const MAX_TITLE = 200;

const MENTIONS: [MarketSymbol, RegExp][] = [
  ["ETH", /\b(eth|ether|ethereum)\b/i],
  ["WETH", /\b(weth|wrapped ether)\b/i],
  ["USDC", /\b(usdc|circle)\b/i],
  ["USDT", /\b(usdt|tether)\b/i],
  ["DAI", /\b(dai|makerdao)\b/i],
  ["WBTC", /\b(wbtc|wrapped bitcoin)\b/i],
  // "link" and "uni" are ordinary words: those tickers count only in capitals.
  ["LINK", /\b([Cc]hainlink|CHAINLINK|LINK)\b/],
  ["UNI", /\b([Uu]niswap|UNISWAP|UNI)\b/],
  ["AAVE", /\baave\b/i],
  ["EURC", /\b(eurc|euroc)\b/i],
  ["PYUSD", /\b(pyusd|paypal usd)\b/i],
  ["GHO", /\bgho\b/i],
  ["USDE", /\b(usde|ethena)\b/i],
];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
// Control, zero-width and bidi characters: a headline can't hide or reorder text.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤﻿]/g;

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** An element's text: CDATA unwrapped, entities decoded, tags dropped, one line. */
function text(raw: string): string {
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decode(decode(unwrapped).replace(/<[^>]*>/g, " "))
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function element(block: string, names: string[]): string | null {
  for (const name of names) {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
    if (m?.[1] !== undefined) return text(m[1]);
  }
  return null;
}

/** RSS `<link>text</link>`, or Atom `<link href="..."/>` (the alternate link when marked). */
function link(block: string): string | null {
  const rss = element(block, ["link"]);
  if (rss) return rss;
  const atom = /<link\b[^>]*?href="([^"]+)"[^>]*>/i.exec(block);
  return atom?.[1] ? decode(atom[1]).trim() : null;
}

/** The article's URL if it is https on the source's own site (or a subdomain of it); else null. */
function ownUrl(raw: string | null, source: NewsSource): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  const site = new URL(source.home).hostname.replace(/^www\./, "");
  const host = url.hostname.replace(/^www\./, "");
  if (url.protocol !== "https:" || url.username || url.password || (host !== site && !host.endsWith(`.${site}`))) return null;
  return url.href;
}

/** The articles in an RSS 2.0 or Atom feed, newest first. Items that don't check out are dropped. */
export function parseFeed(xml: string, source: NewsSource): NewsArticle[] {
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  const seen = new Set<string>();
  const articles: NewsArticle[] = [];
  for (const block of blocks) {
    const title = element(block, ["title"])?.slice(0, MAX_TITLE).trim();
    const url = ownUrl(link(block), source);
    if (!title || !url || seen.has(url)) continue;
    seen.add(url);
    const date = Date.parse(element(block, ["pubDate", "published", "updated", "dc:date"]) ?? "");
    const parsed = NewsArticle.safeParse({
      id: url,
      title,
      url,
      publishedAt: Number.isFinite(date) ? date : null,
      symbols: MENTIONS.filter(([, re]) => re.test(title)).map(([s]) => s),
    });
    if (parsed.success) articles.push(parsed.data);
  }
  return articles.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0)).slice(0, MAX_ARTICLES);
}

async function read(source: NewsSource, fetchFn: typeof fetch): Promise<NewsArticle[]> {
  const res = await fetchFn(source.feed, {
    method: "GET",
    // The same generic headers for everyone: nothing about the user or the app.
    headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml", "user-agent": "Mozilla/5.0 (compatible; RSS reader)" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  if (xml.length > MAX_FEED_CHARS) throw new Error("feed too large");
  return parseFeed(xml, source);
}

const info = ({ id, name, home }: NewsSource): NewsSourceInfo => ({ id, name, home });

export function createNewsFeed(opts: { fetch: typeof fetch; sources?: readonly NewsSource[]; now?: () => number }) {
  const sources = opts.sources ?? NEWS_SOURCES;
  const now = opts.now ?? Date.now;
  let last: NewsFeed | null = null;
  let loading: Promise<NewsFeed> | null = null;

  async function load(): Promise<NewsFeed> {
    const unavailable: NewsSourceInfo[] = [];
    for (const source of sources) {
      try {
        const articles = await read(source, opts.fetch);
        if (articles.length >= MIN_ARTICLES) {
          last = NewsFeed.parse({ source: info(source), unavailable, articles, fetchedAt: now(), stale: false });
          return last;
        }
        logger.warn(`[news] ${source.name}: only ${articles.length} usable articles`);
      } catch (e) {
        logger.warn(`[news] ${source.name} didn't answer (${e instanceof Error ? e.message : "error"})`);
      }
      unavailable.push(info(source));
    }
    if (last) return { ...last, stale: true };
    throw new Error("No news source answered. Try again in a minute.");
  }

  return {
    /** The latest news: cached for 10 minutes; one load at a time. */
    async latest(): Promise<NewsFeed> {
      if (last && now() - last.fetchedAt < FRESH_MS) return last;
      loading ??= load().finally(() => {
        loading = null;
      });
      return loading;
    },
  };
}
