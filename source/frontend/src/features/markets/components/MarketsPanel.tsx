/**
 * Figma "Markets" (side menu → Markets and news): search, network tabs and a sortable table of
 * tokens with price, 24h / 7d / 30d change, 24h volume and age. A row opens the token's page.
 * Ethereum and PAWS's five tokens only for now; Coinbase data (useMarketTokens.ts). Coinbase has no
 * market cap or FDV, so those columns aren't shown.
 */
import { useMemo, useState } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { TokenIcon } from "@/components/TokenIcon";
import { useMarketStore } from "@/store/marketStore";
import { formatCompactUsd, formatPct, formatPrice, marketNetworks, pctTone, type MarketToken } from "../mockData";
import type { MarketTokens } from "../useMarketTokens";
import styles from "./MarketsPanel.module.css";

const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

type SortKey = "token" | "price" | "24h" | "7d" | "30d" | "volume" | "age";

const columns: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: "token", label: "Token", numeric: false },
  { key: "price", label: "Price", numeric: true },
  { key: "24h", label: "24h", numeric: true },
  { key: "7d", label: "7d", numeric: true },
  { key: "30d", label: "30d", numeric: true },
  { key: "volume", label: "24h volume", numeric: true },
  { key: "age", label: "Age", numeric: true },
];

const sortValue: Record<Exclude<SortKey, "token">, (t: MarketToken) => number | null> = {
  price: (t) => t.priceUsd,
  "24h": (t) => t.change["24h"],
  "7d": (t) => t.change["7d"],
  "30d": (t) => t.change["30d"],
  volume: (t) => t.volume24hUsd,
  age: (t) => t.ageYears,
};

/** Unknown values ("—") sort last in either direction. */
function byValue(key: Exclude<SortKey, "token">, desc: boolean) {
  return (a: MarketToken, b: MarketToken) => {
    const x = sortValue[key](a);
    const y = sortValue[key](b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return desc ? y - x : x - y;
  };
}

const SOURCE_NOTE: Record<MarketToken["source"], string> = {
  coinbase: "Coinbase",
  bybit: "Bybit",
  binance: "Binance",
  peg: "Coinbase",
  sample: "sample data",
};

interface MarketsPanelProps {
  data: MarketTokens;
  onBack: () => void;
  onOpen: (symbol: string) => void;
}

export function MarketsPanel({ data, onBack, onOpen }: MarketsPanelProps) {
  const [query, setQuery] = useState("");
  const [network, setNetwork] = useState<string>(marketNetworks[0]);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "volume", desc: true });
  const preferredSource = useMarketStore((s) => s.preferredSource);
  const refreshing = useMarketStore((s) => s.refreshing);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const tokens = data.status === "ready" ? data.tokens : [];
    const shown = tokens.filter((t) => t.networks.includes(network) && (!q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q)));
    const key = sort.key;
    const compare = key === "token" ? (a: MarketToken, b: MarketToken) => (sort.desc ? -1 : 1) * a.name.localeCompare(b.name) : byValue(key, sort.desc);
    return [...shown].sort(compare);
  }, [data, query, network, sort]);
  const source = data.status === "ready" ? data.tokens[0]?.source : undefined;

  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "token" }));

  return (
    <Panel variant="warm" className={styles.panel} aria-labelledby="markets-title">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 id="markets-title" className={styles.title}>
          Markets
        </h1>
        <div className={styles.sourceSwitch}>
          {refreshing && (
            <span className={styles.refreshBadge} role="status" aria-label="Refreshing market data">
              <span className={styles.spinner} aria-hidden />
              Refreshing…
            </span>
          )}
        </div>
      </div>

      <label className={styles.search}>
        <Icon name="search" size={18} />
        <input type="search" placeholder="Search any token" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search tokens" />
      </label>

      {PHONE && (
        // Phone: the table shows Token, Price and 24h only (the rest is on the token's page); every sort stays here.
        <label className={styles.sortBy}>
          <span>Sort by</span>
          <select value={`${sort.key}:${sort.desc ? "desc" : "asc"}`} onChange={(e) => {
            const [key, dir] = e.target.value.split(":");
            const col = columns.find((c) => c.key === key);
            if (col) setSort({ key: col.key, desc: dir === "desc" });
          }}>
            {columns.flatMap((c) => [
              <option key={`${c.key}:desc`} value={`${c.key}:desc`}>
                {c.label} {c.numeric ? "(high to low)" : "(Z to A)"}
              </option>,
              <option key={`${c.key}:asc`} value={`${c.key}:asc`}>
                {c.label} {c.numeric ? "(low to high)" : "(A to Z)"}
              </option>,
            ])}
          </select>
        </label>
      )}

      <div className={styles.tabs} role="tablist" aria-label="Network">
        {marketNetworks.map((n) => (
          <button key={n} type="button" role="tab" aria-selected={network === n} className={network === n ? `${styles.tab} ${styles.tabOn}` : styles.tab} onClick={() => setNetwork(n)}>
            {n}
          </button>
        ))}
      </div>

      <div className={refreshing ? `${styles.tableWrap} ${styles.tableRefreshing}` : styles.tableWrap} aria-busy={refreshing}>
        <table className={styles.table}>
          <thead>
            <tr>
              {columns.map((c) => {
                const active = sort.key === c.key;
                return (
                  <th key={c.key} scope="col" className={c.numeric ? styles.num : undefined} aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}>
                    <button type="button" className={active ? `${styles.sortBtn} ${styles.sortOn}` : styles.sortBtn} onClick={() => sortBy(c.key)}>
                      {c.label}
                      {active && (
                        <span className={styles.caret} aria-hidden>
                          {sort.desc ? "▾" : "▴"}
                        </span>
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.symbol} className={styles.row} tabIndex={0} onClick={() => onOpen(t.symbol)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(t.symbol))} aria-label={`${t.name}, ${formatPrice(t.priceUsd)}`}>
                <td>
                  <span className={styles.token}>
                    <TokenIcon symbol={t.symbol} size={28} />
                    <span className={styles.tokenText}>
                      <span className={styles.tokenName}>{t.name}</span>
                      <span className={styles.tokenSymbol}>{t.symbol}</span>
                    </span>
                  </span>
                </td>
                <td className={`${styles.num} ${styles.price}`}>{formatPrice(t.priceUsd)}</td>
                <td className={`${styles.num} ${styles[pctTone(t.change["24h"])]}`}>{formatPct(t.change["24h"])}</td>
                <td className={`${styles.num} ${styles[pctTone(t.change["7d"])]}`}>{formatPct(t.change["7d"])}</td>
                <td className={`${styles.num} ${styles[pctTone(t.change["30d"])]}`}>{formatPct(t.change["30d"])}</td>
                <td className={styles.num}>{formatCompactUsd(t.volume24hUsd)}</td>
                <td className={styles.num}>{t.ageYears}y</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.status === "loading" && <p className={styles.empty}>Loading prices from {preferredSource === "bybit" ? "Bybit" : "Coinbase"}…</p>}
        {data.status === "error" && <p className={styles.empty}>Couldn't load prices: {data.message}</p>}
        {data.status === "ready" && rows.length === 0 && <p className={styles.empty}>No tokens match “{query}”.</p>}
      </div>

      <div className={styles.footer}>
        <span>
          {rows.length} token{rows.length === 1 ? "" : "s"}
        </span>
        <span>Prices in USD{source && ` · ${SOURCE_NOTE[source]}`}</span>
      </div>
    </Panel>
  );
}
