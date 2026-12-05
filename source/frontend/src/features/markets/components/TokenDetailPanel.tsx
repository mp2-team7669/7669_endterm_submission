/**
 * Figma token page ("USD Coin"): name and price with today's change, 1D / 1M / 6M / 1Y change
 * tiles, the price chart with its range buttons, Buy and Swap, then About with market cap (when known), 24h
 * volume and the networks it's on. Coinbase candles for the chart (useMarketTokens.ts); a pegged
 * stablecoin has no USD market on Coinbase, so it gets a note instead of a chart.
 */
import { useState, type ReactNode } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { TokenIcon } from "@/components/TokenIcon";
import { networks as networkLogos } from "@/lib/images";
import { chartRanges, formatCompactUsd, formatPct, formatPrice, pctTone, type ChartRange, type MarketToken } from "../mockData";
import { useTokenHistory } from "../useMarketTokens";
import { PriceChart } from "./PriceChart";
import styles from "./TokenDetailPanel.module.css";

interface TokenDetailPanelProps {
  token: MarketToken;
  onBack: () => void;
  onBuy: () => void;
  onSwap: () => void;
  /** The current account's position in this token (features/portfolio), shown under the price. */
  position?: ReactNode;
}

const tiles: { label: string; key: keyof MarketToken["change"] }[] = [
  { label: "1D", key: "24h" },
  { label: "1M", key: "30d" },
  { label: "6M", key: "6m" },
  { label: "1Y", key: "1y" },
];

export function TokenDetailPanel({ token, onBack, onBuy, onSwap, position }: TokenDetailPanelProps) {
  const [range, setRange] = useState<ChartRange>("1W");
  const history = useTokenHistory(token, range);
  // Stablecoins move in hundredths of a cent: show 4 decimals so the chart means something.
  const chartPrice = (n: number) => (token.stable ? `$${n.toFixed(4)}` : formatPrice(n));
  const today = token.change["24h"];
  const logoFor = (name: string) => networkLogos.find((n) => n.name === name)?.logo;

  return (
    <Panel variant="warm" className={styles.panel} aria-labelledby="token-title">
      <div className={styles.top}>
        <div className={styles.identity}>
          <button type="button" className={styles.back} onClick={onBack} aria-label="Back to Markets">
            <Icon name="back" size={22} strokeWidth={2.2} />
          </button>
          <TokenIcon symbol={token.symbol} size={36} />
          <h1 id="token-title" className={styles.name}>
            {token.name} <span className={styles.symbol}>{token.symbol}</span>
          </h1>
        </div>
        <div className={styles.tiles}>
          {tiles.map((t) => (
            <div key={t.label} className={styles.tile}>
              <span className={styles.tileLabel}>{t.label}</span>
              <span className={styles[pctTone(token.change[t.key])]}>{formatPct(token.change[t.key])}</span>
            </div>
          ))}
        </div>
      </div>

      <p className={styles.price}>
        {formatPrice(token.priceUsd)} {today !== null && <span className={`${styles.today} ${styles[pctTone(today)]}`}>{formatPct(today)} today</span>}
      </p>

      {position}

      {history.status === "ready" && history.points.length > 1 ? (
        <PriceChart points={history.points} range={range} formatPrice={chartPrice} label={`${token.name} price over ${range}`} />
      ) : (
        <p className={styles.chartNote} role="status">
          {history.status === "loading"
            ? "Loading chart…"
            : history.status === "error"
              ? `Couldn't load the chart: ${history.message}`
              : history.status === "pegged"
                ? `Coinbase has no ${token.symbol}/USD market, so ${token.symbol} is shown at its $1 peg.`
                : "No trades in this range."}
        </p>
      )}

      <div className={styles.ranges} role="tablist" aria-label="Chart range">
        {chartRanges.map((r) => (
          <button key={r} type="button" role="tab" aria-selected={range === r} className={range === r ? `${styles.range} ${styles.rangeOn}` : styles.range} onClick={() => setRange(r)}>
            {r}
          </button>
        ))}
      </div>

      <div className={styles.buttons}>
        <button type="button" className={styles.buy} onClick={onBuy}>
          <Icon name="plus" size={16} strokeWidth={2.4} /> Buy
        </button>
        <button type="button" className={styles.swap} onClick={onSwap}>
          <Icon name="swap" size={16} strokeWidth={2.2} /> Swap
        </button>
      </div>

      <section className={styles.about} aria-labelledby="about-title">
        <h2 id="about-title" className={styles.aboutTitle}>
          About {token.name}
        </h2>
        <p className={styles.aboutText}>{token.about}</p>
        <dl className={styles.stats}>
          {token.marketCapUsd !== null && (
            <div>
              <dt>Market cap</dt>
              <dd>{formatCompactUsd(token.marketCapUsd)}</dd>
            </div>
          )}
          <div>
            <dt>24h volume</dt>
            <dd>{formatCompactUsd(token.volume24hUsd)}</dd>
          </div>
          <div>
            <dt>Available on</dt>
            <dd className={styles.nets}>
              {token.networks.map((n) => {
                const logo = logoFor(n);
                return logo ? <img key={n} src={logo} alt={n} title={n} draggable={false} /> : <span key={n}>{n}</span>;
              })}
            </dd>
          </div>
        </dl>
      </section>
    </Panel>
  );
}
