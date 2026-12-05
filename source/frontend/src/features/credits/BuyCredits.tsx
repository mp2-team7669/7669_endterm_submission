// @pipeline zkapi-payment
import { useState, type FormEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { formatUsd } from "@/features/wallet";
import { priceOf, useMarketStore } from "@/store/marketStore";
import { useCreditsStore } from "./creditsStore";
import { CREDITS_PER_ETH, CREDITS_PER_MESSAGE, creditsFor, ethToGwei, MIN_DEPOSIT_GWEI, TIERS } from "./tiers";
import styles from "./CreditsModals.module.css";
import page from "./BuyCredits.module.css";

type TierId = (typeof TIERS)[number]["id"];

/** An ETH amount in dollars at the live ETH price; empty while no price is known. */
export function useUsd(): (eth: number) => string {
  const ethUsd = useMarketStore((s) => priceOf(s, "ETH"));
  return (eth) => (ethUsd ? formatUsd(eth * ethUsd) : "");
}

/** The three tiers as cards: on the page (`selected` unset, the best value stands out) and in the top-up dialog. */
export function TierCards({ selected, disabled, onPick }: { selected?: TierId; disabled?: boolean; onPick: (id: TierId) => void }) {
  const usd = useUsd();
  return (
    <div className={styles.tiers}>
      {TIERS.map((t) => {
        const credits = t.credits;
        const dollars = usd(Number(t.eth));
        const marked = selected ? selected === t.id : "best" in t;
        return (
          <button key={t.id} type="button" className={`${styles.tier} ${marked ? styles.tierSelected : ""}`} disabled={disabled} onClick={() => onPick(t.id)}>
            <span className={styles.tierTop}>
              <span className={styles.tierName}>{t.name}</span>
              {"best" in t && <span className={styles.badge}>Best value</span>}
            </span>
            <span className={styles.tierEth}>
              {t.eth} ETH <span className={styles.tierUsd}>{dollars && `≈ ${dollars}`}</span>
            </span>
            <span className={styles.tierCredits}>{credits.toLocaleString("en-US")} credits</span>
            <span className={styles.tierSub}>≈ {Math.round(credits / CREDITS_PER_MESSAGE).toLocaleString("en-US")} messages</span>
          </button>
        );
      })}
    </div>
  );
}

/** Why a typed amount can't be paid, or null when it can (empty counts as "not yet", not an error). */
export function amountProblem(text: string): string | null {
  if (!text.trim()) return null;
  const gwei = ethToGwei(text);
  if (gwei === null) return "Enter an amount in ETH, like 0.002.";
  return gwei < MIN_DEPOSIT_GWEI ? "The smallest top-up is 0.001 ETH." : null;
}

/** AI agents and payments → "Buy credits": a tier or a custom amount opens the top-up dialog on its PIN step. */
export function BuyCredits() {
  const { state, openTopUp } = useCreditsStore();
  const [custom, setCustom] = useState("");
  // Rust holds one AI balance per profile: a top-up needs the current one withdrawn first (commands/zkapi.rs deposit).
  const blocked = isTauri() && state.kind !== "none";
  const problem = amountProblem(custom);
  const credits = ethToGwei(custom) === null ? null : creditsFor(Number(custom));

  function submit(e: FormEvent) {
    e.preventDefault();
    if (custom.trim() && !problem) openTopUp(custom.trim());
  }

  return (
    <section className={page.box} aria-labelledby="buy-credits-title">
      <h2 id="buy-credits-title" className={page.heading}>
        Buy credits
      </h2>
      <TierCards disabled={blocked} onPick={(id) => openTopUp(TIERS.find((t) => t.id === id)?.eth)} />
      <form className={styles.boxRow} onSubmit={submit}>
        <label htmlFor="custom-eth">Custom amount</label>
        <span className={page.customRight}>
          <span className={styles.customInputWrap}>
            <span>ETH</span>
            <input
              id="custom-eth"
              type="text"
              inputMode="decimal"
              placeholder="Enter amount"
              className={styles.customInput}
              value={custom}
              disabled={blocked}
              onChange={(e) => setCustom(e.target.value)}
            />
          </span>
          {custom.trim() && !problem ? (
            <button type="submit" className={page.buy}>
              Buy {credits?.toLocaleString("en-US")} credits
            </button>
          ) : (
            <span className={styles.tierSub}>≈ {CREDITS_PER_ETH.toLocaleString("en-US")} credits per ETH</span>
          )}
        </span>
      </form>
      {problem && (
        <p className={styles.error} role="alert">
          {problem}
        </p>
      )}
      {blocked && <p className={styles.lead}>You can buy credits again once your current AI balance is withdrawn: PAWS keeps one balance at a time.</p>}
    </section>
  );
}

/** PLACEHOLDER(credits-per-message): the design's averages, not measured. */
const PER_MESSAGE = [
  { model: "NEAR AI (default)", value: `≈ ${CREDITS_PER_MESSAGE}`, kind: "" },
  { model: "OpenRouter", value: "Your own key", kind: "" },
  { model: "Local models (Llama, Qwen)", value: "Free", kind: page.free },
];

export function CreditsPerMessage() {
  return (
    <section className={page.box} aria-labelledby="per-message-title">
      <h2 id="per-message-title" className={page.heading}>
        Credits per message (average)
      </h2>
      <table className={page.table}>
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Credits / message</th>
          </tr>
        </thead>
        <tbody>
          {PER_MESSAGE.map((r) => (
            <tr key={r.model}>
              <td>{r.model}</td>
              <td className={r.kind}>{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.lead}>Placeholder prices for the prototype. A long prompt or reply can use more.</p>
    </section>
  );
}
