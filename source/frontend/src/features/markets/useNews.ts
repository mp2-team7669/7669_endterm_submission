/**
 * The News column's data. Desktop app: RSS headlines read by the sidecar over Tor
 * (backend/src/news/feed.ts), from the first source that answers: the primary or one of its fallbacks.
 * Browser preview: the sample news.
 */
import { useEffect, useState } from "react";
import type { NewsFeed } from "@paws/core/news";
import { walletApi } from "@/features/wallet";
import { getNews } from "./api";
import { mockNews, type NewsItem } from "./mockData";

/** The sidecar caches for 10 minutes too, so this only picks up its next load. */
const REFRESH_MS = 10 * 60_000;

/** Where the shown news came from, for the line under the title. */
export type NewsOrigin =
  | { kind: "sample" }
  | { kind: "live"; source: string; unavailable: string[]; stale: boolean; fetchedAt: number };

export type NewsState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; items: NewsItem[]; origin: NewsOrigin };

function fromFeed(feed: NewsFeed): NewsState {
  return {
    status: "ready",
    items: feed.articles.map((a) => ({ id: a.id, source: feed.source.name, publishedAt: a.publishedAt, title: a.title, url: a.url, symbols: a.symbols })),
    origin: { kind: "live", source: feed.source.name, unavailable: feed.unavailable.map((s) => s.name), stale: feed.stale, fetchedAt: feed.fetchedAt },
  };
}

export function useNews(): NewsState {
  const live = walletApi.hasBackend();
  const [state, setState] = useState<NewsState>(live ? { status: "loading" } : { status: "ready", items: mockNews, origin: { kind: "sample" } });

  useEffect(() => {
    if (!live) return;
    let current = true;
    const load = () =>
      getNews()
        .then(fromFeed)
        .catch((e: unknown): NewsState => ({ status: "error", message: walletApi.errorMessage(e) }))
        // A failed refresh keeps the news already shown.
        .then((next) => current && setState((prev) => (next.status === "error" && prev.status === "ready" ? prev : next)));
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [live]);

  return state;
}
