import type { TokenPnl } from "@paws/core/portfolio";
import { PercentChange } from "@/components/PercentChange";
import { money, signedMoney } from "../format";
import styles from "./PositionCard.module.css";

interface PositionCardProps {
  pnl: TokenPnl;
  currency: string;
  /** USD → `currency`. */
  rate: number;
}

const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1 ? 4 : 6 });

/** "Your position" on a token's page: holding, average cost, cost, unrealized and realized PnL. */
export function PositionCard({ pnl, currency, rate }: PositionCardProps) {
  const m = (usd: number) => money(usd, currency, rate);
  const s = (usd: number) => signedMoney(usd, currency, rate);
  return (
    <section className={styles.card} aria-labelledby="position-title">
      <div className={styles.head}>
        <h2 id="position-title" className={styles.title}>
          Your position
        </h2>
        <span className={styles.method}>Average cost</span>
      </div>
      <dl className={styles.stats}>
        <div>
          <dt>Holding</dt>
          <dd>
            {amount(pnl.held)} {pnl.token}
            {pnl.price !== null && <span className={styles.muted}> ≈ {m(pnl.held * pnl.price)}</span>}
          </dd>
        </div>
        <div>
          <dt>Avg cost</dt>
          <dd>{pnl.avgCost !== null ? `${m(pnl.avgCost)}${pnl.estimated > 0 ? " (est.)" : ""}` : "—"}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>{pnl.tracked > 0 ? m(pnl.cost) : "—"}</dd>
        </div>
        <div>
          <dt>Unrealized</dt>
          <dd>
            {pnl.unrealized !== null && pnl.tracked > 0 ? (
              <>
                {s(pnl.unrealized)} {pnl.unrealizedPct !== null && <PercentChange value={pnl.unrealizedPct} />}
              </>
            ) : (
              "—"
            )}
          </dd>
        </div>
        <div>
          <dt>Realized</dt>
          <dd>{s(pnl.realized)}</dd>
        </div>
      </dl>
      {pnl.estimated > 0 && (
        <p className={styles.note}>
          {amount(pnl.estimated)} {pnl.token} has an estimated cost: the {pnl.token} price when PAWS first saw this account.
        </p>
      )}
      {pnl.untracked > 0 && (
        <p className={styles.note}>
          {amount(pnl.untracked)} {pnl.token} has no known cost (no price for it), so it isn&apos;t in the P&amp;L.
        </p>
      )}
      <p className={styles.note}>Sepolia, priced as mainnet. Gas fees aren&apos;t included. Not tax advice.</p>
    </section>
  );
}
