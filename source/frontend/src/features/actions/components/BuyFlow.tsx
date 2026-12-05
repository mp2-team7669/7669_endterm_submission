/**
 * Buy: the Figma "Buy" token list (Popular), then an amount step (not in the prototype yet; same look as
 * Send) → Enter your PIN → Purchase complete. Mock only: no card provider is connected, nothing is charged.
 */
import { useState } from "react";
import { buyableTokens, formatAmount, formatUsd, type BalanceChange, type TokenHolding } from "@/features/wallet";
import { cleanAmountInput, notWired, nowStamp, parseAmount } from "../format";
import { BUY_FEE_PCT } from "../mockData";
import { DetailRows, FlowHeader, PinApproval, SuccessView, TokenHero, TokenPicker } from "./shared";
import styles from "./actions.module.css";

type Step = "pick" | "amount" | "pin" | "done";

const presets = [50, 100, 250, 500];
/** Display only: the amount is not converted, no provider is connected. */
const currencies = ["USD", "INR", "EUR", "GBP"] as const;

export function BuyFlow({ onApply, onClose }: { onApply: (changes: BalanceChange[]) => void; onClose: () => void }) {
  const [step, setStep] = useState<Step>("pick");
  const [token, setToken] = useState<TokenHolding | null>(null);
  const [currency, setCurrency] = useState<(typeof currencies)[number]>("USD");
  const [usdText, setUsdText] = useState("100");
  const [receipt, setReceipt] = useState<{ amount: number; usd: number; date: string; time: string } | null>(null);

  if (step === "pick" || !token) {
    return (
      <TokenPicker
        title="Buy"
        heading="Popular"
        tokens={buyableTokens}
        showBalances={false}
        onBack={onClose}
        onPick={(t) => {
          setToken(t);
          setStep("amount");
        }}
      />
    );
  }

  if (step === "done" && receipt) {
    return (
      <SuccessView title="Purchase complete" onDone={onClose} link={{ label: "View in Transaction history", onClick: () => notWired("Transaction history") }}>
        <p className={styles.sentAmount}>
          +{formatAmount(receipt.amount)} {token.symbol}
        </p>
        <DetailRows
          rows={[
            { label: "Paid", value: formatUsd(receipt.usd) },
            { label: "Date", value: receipt.date },
            { label: "Time", value: receipt.time },
            { label: "Network", value: token.network },
          ]}
        />
      </SuccessView>
    );
  }

  const usd = parseAmount(usdText);
  const fee = (usd * BUY_FEE_PCT) / 100;
  const amount = Math.max(0, usd - fee) / token.priceUsd;

  return (
    <>
      <FlowHeader title={`Buy ${token.symbol}`} onBack={() => setStep("pick")} />
      <div className={styles.body}>
        <TokenHero token={token} />
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="buy-usd">
            Amount ({currency})
          </label>
          <select className={styles.inputWrap} aria-label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value as (typeof currencies)[number])}>
            {currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <div className={styles.inputWrap}>
            <span className={styles.suffix}>$</span>
            <input id="buy-usd" inputMode="decimal" placeholder="0" autoComplete="off" value={usdText} onChange={(e) => setUsdText(cleanAmountInput(e.target.value))} autoFocus />
            <span className={styles.suffix}>{currency}</span>
          </div>
          <div className={styles.chips}>
            {presets.map((p) => (
              <button key={p} type="button" className={styles.chip} aria-pressed={usd === p} onClick={() => setUsdText(String(p))}>
                ${p}
              </button>
            ))}
          </div>
          <p className={styles.muted}>
            You get ≈ {formatAmount(amount)} {token.symbol}
          </p>
        </div>
        <DetailRows
          rows={[
            { label: "Price", value: `1 ${token.symbol} = ${formatUsd(token.priceUsd)}` },
            { label: `Provider fee (${BUY_FEE_PCT}%)`, value: formatUsd(fee) },
            { label: "Pay with", value: "Card · not connected yet" },
          ]}
        />
      </div>
      <button type="button" className={styles.primary} disabled={usd <= 0} onClick={() => setStep("pin")}>
        Continue
      </button>

      <PinApproval
        demo
        open={step === "pin"}
        lines={[`To buy ${formatAmount(amount)} ${token.symbol} for ${formatUsd(usd)}`, `On ${token.network}`]}
        onCancel={() => setStep("amount")}
        onApprove={() => {
          onApply([{ token, delta: amount }]);
          setReceipt({ amount, usd, ...nowStamp() });
          setStep("done");
        }}
      />
    </>
  );
}
