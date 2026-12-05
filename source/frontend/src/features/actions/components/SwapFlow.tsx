/**
 * Figma Swap flow: You pay / You get → Select token → quote → Review swap → Confirm swap (modal)
 * → Choose your gas fee → Enter your PIN → Swap complete.
 *
 * Real wallets (`real` set, desktop app): the quote comes from swap.quote (best Uniswap route on
 * Sepolia), refreshed shortly after the amount or tokens change. There is no demo gas-fee step:
 * fees are filled when reviewing each step, capped by the wallet's signed policy, and shown on the
 * review card before you enter your PIN. Approve checks the PIN, approves exactly this amount first
 * when the token needs it, then checks and sends the paired swap (features/actions/api.ts).
 * Mock wallets: the demo flow with mock prices, which only changes the mock balances.
 */
import { useEffect, useRef, useState } from "react";
import { ATOMIC_VENUE_IDS } from "@paws/core/swap/atomicPins";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { TokenIcon } from "@/components/TokenIcon";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import type { Quote } from "@/lib/backend";
import { connectedVenueIds, useConnectedAppsStore } from "@/features/connectedApps";
import { formatAmount, formatUsd, pollFastWhilePending, type BalanceChange, type TokenHolding } from "@/features/wallet";
import { quoteSwap, reviewSwap, signSwapStep, watchTx, type RealContext, type SwapStepReview, type TxOutcome } from "../api";
import { cleanAmountInput, notWired, nowStamp, parseAmount, progressLine, toInputValue } from "../format";
import { gasOptions, marketGas, SWAP_PRICE_IMPACT_PCT, SWAP_SLIPPAGE_PCT, type GasOption } from "../mockData";
import { DetailRows, FlowHeader, PairPill, PinApproval, SuccessView, TokenPicker, type DetailRow } from "./shared";
import { TxResult } from "./TxResult";
import styles from "./actions.module.css";

type Step = "form" | "pickPay" | "pickGet" | "confirm" | "gas" | "pin" | "done";

/** The phone folds the quote details under the rate line. */
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);
/** Real swaps: 0.5% slippage (the backend allows at most 1%). */
const REAL_SLIPPAGE_BPS = 50;

interface SwapFlowProps {
  tokens: TokenHolding[];
  /** Swapping account (real wallets). */
  from: string;
  /** Set for a real wallet: quote and swap for real through the backend. */
  real?: RealContext;
  onApply: (changes: BalanceChange[]) => void;
  onClose: () => void;
}

export function SwapFlow({ tokens, from, real, onApply, onClose }: SwapFlowProps) {
  const [step, setStep] = useState<Step>("form");
  const [payId, setPayId] = useState(() => tokens.find((t) => t.symbol === (real?.isAgent ? "USDC" : "ETH"))?.id ?? tokens[0]?.id);
  const [getId, setGetId] = useState(() => tokens.find((t) => t.symbol === (real?.isAgent ? "ETH" : real ? "USDC" : "DAI"))?.id ?? tokens.find((t) => t.symbol !== "ETH")?.id ?? tokens[1]?.id);
  const [amountText, setAmountText] = useState("");
  const [gas, setGas] = useState<GasOption>(marketGas);
  const [receipt, setReceipt] = useState<{ pay: number; get: number; date: string; time: string } | null>(null);
  // Real wallets
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TxOutcome | null>(null);
  /** The live status while the swap is pending (progressLine), from the 4-second checks. */
  const [progress, setProgress] = useState<string | null>(null);
  /** Rust's review of the step the next PIN signs (the token approval, then the swap). */
  const [stepReview, setStepReview] = useState<SwapStepReview | null>(null);
  /** True once the approval went through: the PIN dialog now shows step 2, the swap. */
  const [afterApproval, setAfterApproval] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const mounted = useRef(true);
  // Set on every mount: React's StrictMode (dev) mounts, unmounts and mounts again, so a ref that
  // was only cleared on unmount would stay false and every backend reply would be dropped.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const apps = useConnectedAppsStore((s) => s.apps);
  const venues = connectedVenueIds(apps);
  const connectedVenues = real?.isAgent ? venues.filter((venue) => ATOMIC_VENUE_IDS.some((id) => id === venue)) : venues;
  const connectedVenuesKey = connectedVenues.join(",");
  const pay = tokens.find((t) => t.id === payId);
  const get = tokens.find((t) => t.id === getId);
  const amount = parseAmount(amountText);
  const isWrapUnwrap = Boolean(pay && get && ((pay.symbol === "ETH" && get.symbol === "WETH") || (pay.symbol === "WETH" && get.symbol === "ETH")));

  // Real quote: 500 ms after the last change; a newer request wins. Keyed on the inputs only (not
  // on the `real` object), so unrelated re-renders don't restart it.
  const quoteSeq = useRef(0);
  const isReal = Boolean(real);
  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    if (!isReal || !pay || !get || amount <= 0) {
      setQuoting(false);
      return;
    }
    if (!isWrapUnwrap && connectedVenues.length === 0) {
      setQuoting(false);
      setQuoteError("No swap apps are connected. Connect Uniswap, SushiSwap, or PancakeSwap in Connected apps.");
      return;
    }
    const seq = ++quoteSeq.current;
    setQuoting(true);
    const t = setTimeout(() => {
      quoteSwap({ tokenIn: pay.symbol, tokenOut: get.symbol, amountIn: amountText.trim(), slippageBps: REAL_SLIPPAGE_BPS, venues: connectedVenues }, from)
        .then((q) => seq === quoteSeq.current && mounted.current && setQuote(q))
        .catch((e: unknown) => seq === quoteSeq.current && mounted.current && setQuoteError(e instanceof Error ? e.message : String(e)))
        .finally(() => seq === quoteSeq.current && mounted.current && setQuoting(false));
    }, 500);
    return () => clearTimeout(t);
  }, [isReal, pay?.symbol, get?.symbol, amountText, amount, from, connectedVenuesKey, isWrapUnwrap]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pay || !get) {
    return (
      <>
        <FlowHeader title="Swap" onBack={onClose} />
        <p className={styles.empty}>You need at least two tokens on this account to swap.</p>
      </>
    );
  }

  // Demo numbers (mock prices) or the real quote.
  const out = real ? (quote ? Number(quote.amountOut) : 0) : amount * (pay.priceUsd / get.priceUsd);
  const rate = amount > 0 ? out / amount : real ? 0 : pay.priceUsd / get.priceUsd;
  const minReceived = real ? (quote ? Number(quote.minimumAmountOut) : 0) : out * (1 - SWAP_SLIPPAGE_PCT / 100);
  const tooMuch = amount > pay.balance;
  const notEnough = real && quote?.allowance ? !quote.allowance.hasSufficientBalance : false;
  const canReview = amount > 0 && !tooMuch && !notEnough && (!real || (quote !== null && !quoting));

  const flip = () => {
    setPayId(get.id);
    setGetId(pay.id);
    setAmountText(out > 0 ? toInputValue(out) : "");
  };

  const pick = (side: "pay" | "get") => (t: TokenHolding) => {
    const other = side === "pay" ? get : pay;
    if (t.id === other.id) flip();
    else (side === "pay" ? setPayId : setGetId)(t.id);
    setStep("form");
  };

  if (step === "pickPay" || step === "pickGet") {
    return <TokenPicker title="Select token" heading={real ? "Tokens on Sepolia" : "Your tokens"} tokens={tokens} showBalances onBack={() => setStep("form")} onPick={pick(step === "pickPay" ? "pay" : "get")} />;
  }

  if (step === "gas" && !real) {
    return (
      <>
        <FlowHeader title="Choose your gas fee" onBack={() => setStep("confirm")} align="start" />
        <div className={styles.body}>
          <div className={styles.gasList} role="radiogroup" aria-label="Gas fee">
            {gasOptions.map((g) => (
              <button key={g.id} type="button" role="radio" aria-checked={g.id === gas.id} className={styles.gasOption} onClick={() => setGas(g)}>
                <span className={styles.gasText}>
                  <span className={styles.gasName}>{g.label}</span>
                  <span className={styles.gasEta}>{g.eta}</span>
                </span>
                <span className={styles.gasCost}>
                  <span className={styles.gasUsd}>{formatUsd(g.usd)}</span>
                  <span className={styles.gasEth}>{g.eth.toFixed(6)} ETH</span>
                </span>
                <span className={styles.radio} aria-hidden="true" />
              </button>
            ))}
          </div>
          <div className={styles.totalRow}>
            <span>Total</span>
            <span>
              {formatAmount(amount)} {pay.symbol} plus {formatUsd(gas.usd)} gas
            </span>
          </div>
          <button type="button" className={styles.primary} onClick={() => setStep("pin")}>
            Continue
          </button>
        </div>
      </>
    );
  }

  if (step === "done" && real && outcome && receipt) {
    return (
      <TxResult outcome={outcome} kind="swap" progress={progress} onDone={onClose}>
        {(!outcome.atomicSwap || outcome.state === "confirmed") && <PairPill from={{ symbol: pay.symbol, amount: receipt.pay }} to={{ symbol: get.symbol, amount: receipt.get }} />}
        <DetailRows
          rows={[
            { label: "Date", value: receipt.date },
            { label: "Time", value: receipt.time },
            { label: "Network", value: "Sepolia" },
          ]}
        />
      </TxResult>
    );
  }

  if (step === "done" && receipt) {
    return (
      <SuccessView title="Swap complete" onDone={onClose} link={{ label: "View in Transaction history", onClick: () => notWired("Transaction history") }}>
        <PairPill from={{ symbol: pay.symbol, amount: receipt.pay }} to={{ symbol: get.symbol, amount: receipt.get }} />
        <DetailRows
          rows={[
            { label: "Date", value: receipt.date },
            { label: "Time", value: receipt.time },
            { label: "Gas fee", value: formatUsd(gas.usd) },
            { label: "Network", value: pay.network },
          ]}
        />
      </SuccessView>
    );
  }

  const quoteRows: DetailRow[] = real
    ? quote
      ? [
          { label: "Expected output", value: `${formatAmount(out)} ${get.symbol}` },
          { label: "Price impact", value: quote.priceImpactPct === null ? "Unknown" : `${quote.priceImpactPct}%`, tone: "positive" as const },
          { label: `Minimum received (${REAL_SLIPPAGE_BPS / 100}% slippage)`, value: `${formatAmount(minReceived)} ${get.symbol}` },
          {
            label: quote.routes.length > 1 ? `Best route (${quote.routes.length} checked)` : "Route",
            value: `${quote.best.name} · ${quote.best.pathSymbols.join(" → ")}${quote.savingsVsWorstPct > 0 ? ` (+${quote.savingsVsWorstPct.toFixed(2)}% vs worst)` : ""}`,
          },
          {
            label: "Estimated gas",
            value:
              quote.best.estimatedGasUsd !== undefined
                ? `~${quote.best.estimatedGas.toLocaleString()} gas (~${formatUsd(quote.best.estimatedGasUsd)})`
                : `~${quote.best.estimatedGas.toLocaleString()} gas`,
          },
          ...(quote.allowance?.needsApproval ? [{ label: "Token approval", value: `${amountText.trim()} ${pay.symbol} allowance required. Review shows how it will be granted.` }] : []),
          { label: "Network fee", value: stepReview ? `at most ${stepReview.review.maxFeeEth} ETH` : "Shown on the review card before signing" },
        ]
      : []
    : [
        { label: "Expected output", value: `${formatAmount(out)} ${get.symbol}` },
        { label: "Price impact", value: `${SWAP_PRICE_IMPACT_PCT}%`, tone: "positive" as const },
        { label: `Minimum received (${SWAP_SLIPPAGE_PCT}% slippage)`, value: `${formatAmount(minReceived)} ${get.symbol}` },
        { label: "Gas fee", value: `about ${formatUsd(gas.usd)}` },
      ];

  const priceKnown = pay.priceKnown !== false;

  const swapRequest = () => ({ tokenIn: pay.symbol, tokenOut: get.symbol, amountIn: amountText.trim(), slippageBps: REAL_SLIPPAGE_BPS, venues: connectedVenues });

  /** Prepares the swap and has Rust review its first step before the PIN dialog opens. */
  async function startReview() {
    if (!real) return;
    setReviewing(true);
    setReviewError(null);
    try {
      const first = await reviewSwap(real.walletId, from, swapRequest());
      if (!mounted.current) return;
      setStepReview(first);
      setAfterApproval(false);
      setStep("pin");
    } catch (e) {
      if (mounted.current) setReviewError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setReviewing(false);
    }
  }

  function closePin() {
    setStep("form");
    setStepReview(null);
    setAfterApproval(false);
  }

  return (
    <>
      <FlowHeader title="Swap" onBack={onClose} />
      <div className={styles.body}>
        <div className={styles.swapStack}>
          <div className={styles.swapBox}>
            <label className={styles.boxLabel} htmlFor="swap-pay">
              You pay
            </label>
            <div className={styles.boxRow}>
              <input
                id="swap-pay"
                className={styles.amountInput}
                inputMode="decimal"
                placeholder="0.00"
                autoComplete="off"
                value={amountText}
                onChange={(e) => setAmountText(cleanAmountInput(e.target.value))}
                aria-invalid={tooMuch || notEnough}
                autoFocus
              />
              <TokenSelect token={pay} onClick={() => setStep("pickPay")} label="Token to pay with" />
            </div>
            <div className={styles.boxMeta}>
              <span>{priceKnown ? `≈ ${formatUsd(amount * pay.priceUsd)}` : "On Sepolia"}</span>
              <span>
                Balance: {formatAmount(pay.balance)} {pay.symbol}{" "}
                {/* Real ETH: no Max, the network fee has to fit too. */}
                {!(real && pay.symbol === "ETH") && (
                  <button type="button" className={styles.max} onClick={() => setAmountText(real && pay.balanceText ? pay.balanceText : toInputValue(pay.balance))}>
                    Max
                  </button>
                )}
              </span>
            </div>
          </div>
          <button type="button" className={styles.flip} onClick={flip} aria-label="Swap the two tokens">
            <img src={icons.swapArrows} alt="" style={square(18)} draggable={false} />
          </button>
          <div className={styles.swapBox}>
            <span className={styles.boxLabel}>You get</span>
            <div className={styles.boxRow}>
              <output className={styles.amountInput} aria-label="Amount you get">
                {out > 0 ? formatAmount(out) : <span className={styles.placeholder}>{real && quoting ? "…" : "0.00"}</span>}
              </output>
              <TokenSelect token={get} onClick={() => setStep("pickGet")} label="Token to get" />
            </div>
          </div>
        </div>
        {tooMuch && <p className={styles.error}>That's more {pay.symbol} than you have.</p>}
        {notEnough && !tooMuch && <p className={styles.error}>Not enough {pay.symbol} for this swap.</p>}
        {real && quoting && amount > 0 && <p className={styles.small}>Finding the best route…</p>}
        {real && quoteError && (
          <p className={styles.error} role="alert">
            {quoteError}
          </p>
        )}
        {amount > 0 && out > 0 && (
          <>
            {PHONE ? (
              <details className={styles.quoteFold}>
                <summary className={styles.rate}>
                  1 {pay.symbol} = {formatAmount(rate)} {get.symbol}
                  <Icon name="chevronDown" size={16} />
                </summary>
                <DetailRows rows={quoteRows} />
              </details>
            ) : (
              <>
                <p className={styles.rate}>
                  1 {pay.symbol} = {formatAmount(rate)} {get.symbol}
                </p>
                <DetailRows rows={quoteRows} />
              </>
            )}
          </>
        )}
      </div>
      {real && reviewError && (
        <p className={styles.error} role="alert">
          {reviewError}
        </p>
      )}
      <button type="button" className={styles.primary} disabled={!canReview || reviewing} onClick={() => (real ? void startReview() : setStep("confirm"))}>
        {reviewing ? "Checking the transaction…" : "Review swap"}
      </button>

      {!real && (
        <Modal open={step === "confirm"} onClose={() => setStep("form")} title="Confirm swap" showClose>
          <PairPill from={{ symbol: pay.symbol, amount }} to={{ symbol: get.symbol, amount: out }} />
          <DetailRows rows={quoteRows} />
          <button type="button" className={styles.primary} onClick={() => setStep("gas")}>
            Confirm swap
          </button>
        </Modal>
      )}

      <PinApproval
        open={step === "pin"}
        demo={!real}
        review={real ? (stepReview?.review ?? null) : null}
        notes={real && stepReview ? stepNotes(stepReview.step, afterApproval) : []}
        lines={real ? undefined : [`To swap ${formatAmount(amount)} ${pay.symbol} for ${get.symbol}`, `Gas fee ${formatUsd(gas.usd)}, ${gas.eta.toLowerCase()}`]}
        onCancel={closePin}
        onApprove={async (pin, onStep) => {
          if (real) {
            if (!stepReview?.review.signable) return;
            // As soon as the swap is signed and saved, show "Swapping…" and poll balances fast.
            // Meanwhile its status is checked every 4 s for the live line, until the network settles
            // it (the bridge's own answer, or these checks if that answer was still "pending").
            let stopFast: (() => void) | null = null;
            let settled = false;
            const showPending = (pending: TxOutcome) => {
              stopFast = pollFastWhilePending();
              setOutcome(pending);
              setReceipt({ pay: amount, get: out, ...nowStamp() });
              setStep("done");
              void watchTx(
                pending,
                (state, s, actualSwapOutput) => {
                  if (!mounted.current || settled) return;
                  if (state === "pending") setProgress(progressLine(s));
                  else {
                    settled = true;
                    if (actualSwapOutput !== undefined) setReceipt((r) => r && { ...r, get: Number(actualSwapOutput) });
                    setOutcome((o) => (o ? { ...o, state } : o));
                    real.onSettled();
                  }
                },
                () => mounted.current && !settled,
              ).then(() => {
                if (mounted.current && !settled && pending.atomicSwap) {
                  setOutcome((o) => o && { ...o, state: "unclear" });
                }
              });
            };
            try {
              const r = await signSwapStep(real.walletId, from, swapRequest(), stepReview, pin, onStep, showPending);
              if (r.kind === "next") {
                // Step 2: the dialog stays open on the fresh swap's review, for a second PIN.
                if (mounted.current) {
                  setStepReview(r.next);
                  setAfterApproval(true);
                }
                return;
              }
              const result = r.outcome;
              if (!mounted.current || settled) return;
              // Still pending: the 4-second checks keep going and settle it.
              if (result.state !== "pending" && !(result.atomicSwap && result.state === "unclear")) settled = true;
              setOutcome(result);
              setReceipt((r) => r ?? { pay: amount, get: out, ...nowStamp() });
              setStep("done");
            } finally {
              (stopFast as (() => void) | null)?.();
              real.onSettled();
            }
            return;
          }
          onApply([
            { token: pay, delta: -amount },
            { token: get, delta: out },
          ]);
          setReceipt({ pay: amount, get: out, ...nowStamp() });
          setStep("done");
        }}
      />
    </>
  );
}

/** Where the user is in a swap that needs a token approval first. */
function stepNotes(step: SwapStepReview["step"], afterApproval: boolean): string[] {
  if (step === "approve") return ["Step 1 of 2. Once the approval confirms, you'll check the swap and enter your PIN again."];
  return afterApproval ? ["Approval confirmed. Step 2 of 2: check the swap and enter your PIN again."] : [];
}

function TokenSelect({ token, onClick, label }: { token: TokenHolding; onClick: () => void; label: string }) {
  return (
    <button type="button" className={styles.tokenSelect} onClick={onClick} aria-label={`${label}: ${token.symbol} on ${token.network}`}>
      <TokenIcon symbol={token.symbol} network={token.network} size={26} />
      <span>{token.symbol}</span>
      <Icon name="chevronDown" size={16} strokeWidth={2.2} />
    </button>
  );
}
