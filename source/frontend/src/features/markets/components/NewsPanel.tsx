/**
 * Figma "News" column (Markets) and "<token> news" (a token's page): where the news came from, then per
 * article its source, time, headline, "Read ↗" (the article in the user's browser) and "Ask Mittens"
 * (hands the headline to the chat), then "Load more news".
 */
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { mittensKitten } from "@/lib/images";
import { timeAgo, type NewsItem } from "../mockData";
import type { NewsOrigin, NewsState } from "../useNews";
import styles from "./NewsPanel.module.css";

const PAGE = 4;

interface NewsPanelProps {
  title: string;
  news: NewsState;
  onRead: (item: NewsItem) => void;
  /** Hands the headline to the chat; without it there is no Ask button. */
  onAsk?: (item: NewsItem) => void;
}

/** "From The Block · updated 2m ago", naming any source that didn't answer before it. */
function originText(origin: NewsOrigin): string {
  if (origin.kind === "sample") return "Sample news (browser preview)";
  const skipped = origin.unavailable.length ? `${origin.unavailable.join(", ")} didn't answer, so this is from ${origin.source}` : `From ${origin.source}`;
  if (origin.stale) return `No news source answered just now. Showing ${origin.source} from ${timeAgo(origin.fetchedAt)}.`;
  return `${skipped} · updated ${timeAgo(origin.fetchedAt)}`;
}

export function NewsPanel({ title, news, onRead, onAsk }: NewsPanelProps) {
  const [shown, setShown] = useState(PAGE);
  const items = news.status === "ready" ? news.items : [];
  const visible = items.slice(0, shown);

  return (
    <Panel variant="warm" className={styles.panel} aria-labelledby="news-title">
      <h2 id="news-title" className={styles.title}>
        {title}
      </h2>
      {news.status === "loading" && <p className={styles.empty}>Loading news over Tor…</p>}
      {news.status === "error" && <p className={styles.empty}>{news.message}</p>}
      {news.status === "ready" && (
        <p className={styles.origin} data-testid="news-origin">
          {originText(news.origin)}
        </p>
      )}
      {news.status === "ready" && items.length === 0 && <p className={styles.empty}>No news for this token yet.</p>}
      {visible.length > 0 && (
        <ul className={styles.list}>
          {visible.map((n) => (
            <li key={n.id} className={styles.card}>
              <div className={styles.meta}>
                <span>{n.source}</span>
                {n.publishedAt !== null && <span>{timeAgo(n.publishedAt)}</span>}
              </div>
              <p className={styles.headline}>{n.title}</p>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.read}
                  onClick={() => onRead(n)}
                  disabled={n.url === null}
                  title={n.url ? `Opens ${n.source} in your browser (not through Tor)` : "Sample news has no article"}
                >
                  Read <Icon name="arrowUpRight" size={14} strokeWidth={2.2} />
                </button>
                {onAsk && (
                  <button type="button" className={styles.ask} onClick={() => onAsk(n)}>
                    <img src={mittensKitten} alt="" className={styles.askIcon} draggable={false} />
                    Ask Mittens
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {shown < items.length && (
        <button type="button" className={styles.more} onClick={() => setShown((s) => s + PAGE)}>
          Load more news
        </button>
      )}
    </Panel>
  );
}
