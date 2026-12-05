/**
 * The news the Markets screens show (bridge "news.latest"). Browser-safe: the frontend validates the
 * bridge's reply with these too.
 */
import { z } from "zod";
import { MarketSymbol } from "../market/schema";

export const NewsSourceInfo = z.object({
  id: z.string().min(1),
  /** Shown in the UI, e.g. "The Block". */
  name: z.string().min(1),
  home: z.string().url(),
});
export type NewsSourceInfo = z.infer<typeof NewsSourceInfo>;

export const NewsArticle = z.object({
  /** The article's URL, which is unique within a feed. */
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  /** https, on the source's own site. */
  url: z.string().url().startsWith("https://"),
  /** Unix ms; null when the feed gave no usable date. */
  publishedAt: z.number().int().nullable(),
  /** PAWS's tokens the headline mentions; empty = general news. */
  symbols: z.array(MarketSymbol),
});
export type NewsArticle = z.infer<typeof NewsArticle>;

export const NewsFeed = z.object({
  /** Where every article came from. */
  source: NewsSourceInfo,
  /** Sources tried before it, in order, that didn't answer with news. */
  unavailable: z.array(NewsSourceInfo),
  articles: z.array(NewsArticle).min(1),
  fetchedAt: z.number().int(),
  /** No source answered just now: this is the last news that did. */
  stale: z.boolean(),
});
export type NewsFeed = z.infer<typeof NewsFeed>;
