import { CountUp } from "@/components/CountUp";
import { PercentChange } from "@/components/PercentChange";
import styles from "./BalanceSummary.module.css";

function formatFiat(value: number, currency: string): string {
  const code = currency.trim().toUpperCase() || "USD";
  const locale = code === "INR" ? "en-IN" : "en-US";
  return `${new Intl.NumberFormat(locale, { style: "currency", currency: code }).format(value)} ${code}`;
}

interface BalanceSummaryProps {
  eth: string;
  usdValue: number;
  currency?: string;
  change24hPct: number;
  /** False: no price source yet (real wallets), so no USD value or change is shown. */
  usdKnown?: boolean;
  /** "Loading balances…" / "Couldn't read balances: …" (real wallets). */
  status?: string | null;
}

/** "0.00 ETH" with the portfolio value (in the selected currency) and 24h change below it. */
export function BalanceSummary({ eth, usdValue, currency = "USD", change24hPct, usdKnown = true, status = null }: BalanceSummaryProps) {
  return (
    <div className={styles.summary} data-tutorial="balance">
      <p className={styles.amount}>
        <CountUp text={eth} /> <span className={styles.unit}>ETH</span>
      </p>
      <p className={styles.sub}>
        {status ? (
          <span className={styles.note}>{status}</span>
        ) : usdKnown ? (
          <>
            <span>{formatFiat(usdValue, currency)}</span>
            <PercentChange value={change24hPct} />
          </>
        ) : (
          <span className={styles.note}>On Sepolia · prices not available yet</span>
        )}
      </p>
    </div>
  );
}
