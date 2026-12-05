import { Icon } from "@/components/Icon";
import { PercentChange } from "@/components/PercentChange";
import { TokenIcon } from "@/components/TokenIcon";
import type { TokenHolding } from "../mockData";
import { formatAmount, formatUsd, valueUsd } from "../portfolio";
import styles from "./TokenList.module.css";

interface TokenListProps {
  tokens: TokenHolding[];
  showNetworks: boolean;
  onToggleNetworks: () => void;
  /** Real wallets: unrealized P&L per symbol ("+$12.40", %). Set → the value column shows P&L and a Total P&L footer. */
  pnl?: Record<string, { text: string; pct: number | null; estimated?: boolean }>;
  /** The account's total unrealized P&L (pnlView's total over the same history), the footer; null: not known, unset: no footer. */
  total?: TotalPnl | null;
}

export type TotalPnl = { text: string; pct: number | null; estimated?: boolean };

/** Token holdings with amount and P&L (mock wallets: USD value and 24h change). The rows scroll; header and footer stay. */
export function TokenList({ tokens, showNetworks, onToggleNetworks, pnl, total }: TokenListProps) {
  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <button type="button" className={styles.networks} aria-pressed={showNetworks} onClick={onToggleNetworks}>
          <Icon name="filter" size={20} />
          {showNetworks ? "Hide networks" : "Show networks"}
        </button>
        {pnl !== undefined && <span className={styles.period}>P&amp;L</span>}
      </div>
      {tokens.length === 0 && (
        <div className={styles.empty}>
          <p className={styles.emptyTitle}>No tokens yet</p>
          <p className={styles.emptyBody}>Tokens you receive on this account will show up here.</p>
        </div>
      )}
      <ul className={styles.rows} hidden={tokens.length === 0}>
        {tokens.map((t) => (
          <li key={t.id} className={styles.row}>
            <span className={styles.name}>
              <TokenIcon symbol={t.symbol} network={showNetworks ? t.network : undefined} size={30} />
              <span>
                {t.name}
                {showNetworks && <span className={styles.network}>on {t.network}</span>}
              </span>
            </span>
            <span className={styles.amount}>
              {formatAmount(t.balance)} {t.symbol}
            </span>
            {/* Real holdings have no price yet: the value column stays empty rather than showing $0. */}
            <span className={styles.value}>
              {pnl !== undefined ? (
                <PnlValue pnl={pnl[t.symbol]} />
              ) : (
                t.priceKnown !== false && (
                  <>
                    <span>{formatUsd(valueUsd(t))}</span>
                    <PercentChange value={t.change24hPct} />
                  </>
                )
              )}
            </span>
          </li>
        ))}
      </ul>
      {pnl !== undefined && total !== undefined && (
        <div className={styles.total}>
          <span>Total P&amp;L</span>
          <span className={styles.value}>
            <PnlValue pnl={total ?? undefined} />
          </span>
        </div>
      )}
    </div>
  );
}

/** One row's P&L, or "—" when its cost or price isn't known; "est." when its cost is partly estimated. */
function PnlValue({ pnl }: { pnl: { text: string; pct: number | null; estimated?: boolean } | undefined }) {
  if (!pnl) return <span className={styles.none}>—</span>;
  return (
    <>
      <span>{pnl.text}</span>
      <span className={styles.pct}>
        {pnl.estimated && <span className={styles.est}>est.</span>}
        {pnl.pct !== null && <PercentChange value={pnl.pct} />}
      </span>
    </>
  );
}
