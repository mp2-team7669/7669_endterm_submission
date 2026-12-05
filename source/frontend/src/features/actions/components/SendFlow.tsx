/**
 * Figma Send flow: pick a token → To (address or @contact, with suggestions) + Amount → Continue
 * → Enter your PIN → Sent.
 *
 * Real wallets (`real` set, desktop app): ETH only (the backend sends native ETH). Continue runs
 * send.prepare (balance, nonce, gas, fees, simulation; nothing signed); the PIN dialog shows the
 * real fee and maximum total; Approve checks the PIN, signs, saves the hash and broadcasts once
 * (features/actions/api.ts); the success screen follows the transaction until it confirms.
 * Mock wallets: the demo flow, which only changes the mock balances.
 */
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { shortenAddress } from "@/components/AddressChip";
import { formatAmount, formatUsd, pollFastWhilePending, type BalanceChange, type TokenHolding } from "@/features/wallet";
import type { BatchPreview, SendPreview, SigningReview } from "@/lib/backend";
import { approveBatchPayments, approveSend, ExpiredError, lookupEnsName, prepareBatchPayments, prepareBatchReview, prepareSend, prepareSendReview, watchTx, type RealContext, type SendAsked, type TxOutcome } from "../api";
import { progressLine } from "../format";
import { aboutAmount, cleanAmountInput, formatWeiToEth, isAddress, maxAmount, notWired, parseAmount, toInputValue } from "../format";
import { useContactsStore } from "@/features/contacts";
import { marketGas as GAS, type Contact } from "../mockData";
import { FlowHeader, PinApproval, SuccessView, TokenHero, TokenPicker, type ApprovalSummary } from "./shared";
import { TxResult } from "./TxResult";
import styles from "./actions.module.css";

type Step = "pick" | "form" | "pin" | "done";

interface SendFlowProps {
  tokens: TokenHolding[];
  /** Sending account (real wallets). */
  from: string;
  /** Set for a real wallet: send for real through the backend. */
  real?: RealContext;
  onApply: (changes: BalanceChange[]) => void;
  onClose: () => void;
  /** "Pay a request instead" under the form: opens the pay-request flow. Unset: no link. */
  onPayRequest?: () => void;
  /** Starting text of the To field (address book → Send money). */
  initialTo?: string;
}

export function SendFlow({ tokens, from, real, onApply, onClose, onPayRequest, initialTo = "" }: SendFlowProps) {
  const [step, setStep] = useState<Step>("pick");
  const [tokenId, setTokenId] = useState<string | null>(null);
  const [toText, setToText] = useState(initialTo);
  const [recipients, setRecipients] = useState<Contact[]>([]);
  const [amountText, setAmountText] = useState("");
  const [ensState, setEnsState] = useState<{ looking: boolean; error: string | null }>({ looking: false, error: null });
  const toInputRef = useRef<HTMLInputElement>(null);
  // Suggestions come from the address book, so contacts added there show up here too.
  const savedContacts = useContactsStore((s) => s.contacts);
  const loadContacts = useContactsStore((s) => s.load);
  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);
  const [sent, setSent] = useState<{ amount: number; symbol: string } | null>(null);
  // Real wallets
  const [preview, setPreview] = useState<SendPreview | null>(null);
  const [batchPreview, setBatchPreview] = useState<BatchPreview | null>(null);
  const [topUpPreview, setTopUpPreview] = useState<SendPreview | null>(null);
  const [reviewedDigest, setReviewedDigest] = useState<string | null>(null);
  /** Rust's clear-signing review shown in the PIN dialog; the PIN signs only its digest. */
  const [signingReview, setSigningReview] = useState<SigningReview | null>(null);
  const showReview = (rev: SigningReview) => {
    setSigningReview(rev);
    setReviewedDigest(rev.signable ? rev.digest : null);
  };
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TxOutcome | null>(null);
  /** The live status while the send is pending (progressLine), from the 4-second checks. */
  const [progress, setProgress] = useState<string | null>(null);
  const mounted = useRef(true);
  // Set on every mount: React's StrictMode (dev) mounts, unmounts and mounts again, so a ref that
  // was only cleared on unmount would stay false and every backend reply would be dropped.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const token = tokens.find((t) => t.id === tokenId);
  const held = tokens.filter((t) => t.balance > 0);
  // The backend sends native ETH only.
  const sendable = real ? held.filter((t) => t.symbol === "ETH") : held;

  // Any change to the form invalidates a real preview.
  useEffect(() => {
    setPreview(null);
    setBatchPreview(null);
    setTopUpPreview(null);
    setReviewedDigest(null);
    setSigningReview(null);
    setPrepareError(null);
  }, [toText, recipients, amountText, tokenId]);

  if (step === "pick" || !token) {
    return (
      <TokenPicker
        title="Send"
        heading={real ? "Your tokens (only ETH can be sent for now)" : "Your tokens"}
        tokens={sendable}
        showBalances
        onBack={onClose}
        onPick={(t) => {
          setTokenId(t.id);
          setStep("form");
        }}
      />
    );
  }

  const isBatch = recipients.length > 1;
  const primaryRecipient = recipients[0] ?? null;
  const recipientNames = recipients.map((r) => (r.name && r.name !== "Address" ? r.name : shortenAddress(r.address))).join(", ");

  if (step === "done" && real && outcome && primaryRecipient) {
    return (
      <TxResult outcome={outcome} kind="send" progress={progress} onDone={onClose}>
        <p className={styles.sentAmount}>
          {amountText.trim()} {token.symbol}
          {isBatch ? " each" : ""}
        </p>
        <p className={styles.sentTo}>{isBatch ? `To ${recipients.length} recipients (${recipientNames})` : `To ${primaryRecipient.name}`}</p>
        {!isBatch && <p className={styles.mono}>{shortenAddress(primaryRecipient.address)}</p>}
      </TxResult>
    );
  }

  if (step === "done" && sent && primaryRecipient) {
    return (
      <SuccessView title="Sent" onDone={onClose} link={{ label: "View on block explorer", onClick: () => notWired("block explorer") }}>
        <p className={styles.sentAmount}>
          {formatAmount(sent.amount)} {sent.symbol}
          {isBatch ? " each" : ""}
        </p>
        <p className={styles.sentTo}>{isBatch ? `To ${recipients.length} recipients (${recipientNames})` : `To ${primaryRecipient.name}`}</p>
        {!isBatch && <p className={styles.mono}>{shortenAddress(primaryRecipient.address)}</p>}
      </SuccessView>
    );
  }

  const amount = parseAmount(amountText);
  const totalAmount = amount * Math.max(1, recipients.length);
  const tooMuch = totalAmount > token.balance;
  const query = toText.trim().replace(/^@/, "").toLowerCase();
  const suggestions = toText.trim()
    ? savedContacts
        .map((c): Contact => ({ handle: `@${c.name}`, name: c.name, address: c.address }))
        .filter(
          (c) =>
            !recipients.some((r) => r.address.toLowerCase() === c.address.toLowerCase()) &&
            (c.name.toLowerCase().startsWith(query) || c.address.toLowerCase().startsWith(toText.trim().toLowerCase())),
        )
    : [];
  const typedAddress = isAddress(toText) && !recipients.some((r) => r.address.toLowerCase() === toText.trim().toLowerCase());
  const typedEns = !!real && /^\S+\.eth$/i.test(toText.trim());
  const canContinue = recipients.length > 0 && amount > 0 && !tooMuch && !preparing;
  const priceKnown = token.priceKnown !== false;

  function addRecipient(c: Contact) {
    setRecipients((prev) => (prev.some((r) => r.address.toLowerCase() === c.address.toLowerCase()) ? prev : [...prev, c]));
    setToText("");
    toInputRef.current?.focus();
  }

  /** Looks the typed ENS name up (Rust's network gate, then ENS's Universal Resolver over verified reads). */
  async function addEns() {
    const name = toText.trim();
    setEnsState({ looking: true, error: null });
    try {
      const address = await lookupEnsName(name);
      if (!mounted.current) return;
      if (address) addRecipient({ handle: "", name, address, ens: name });
      setEnsState({ looking: false, error: address ? null : `${name} has no address on Sepolia, or PAWS can't confirm it.` });
    } catch (e) {
      if (mounted.current) setEnsState({ looking: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function removeRecipient(address: string) {
    setRecipients((prev) => prev.filter((r) => r.address.toLowerCase() !== address.toLowerCase()));
    toInputRef.current?.focus();
  }

  /** The single send as typed: Rust blocks the review if the bytes pay anyone or anything else. */
  const singleAsked = (): SendAsked => {
    const r = recipients[0]!;
    return { to: r.ens ?? r.address, amount: amountText.trim(), token: "ETH", savedContact: !r.ens && r.name !== "Address" };
  };
  /** The automatic top-up of the user's own agent account, before a batch. */
  const topUpAsked = (to: string, amount: string): SendAsked => ({ to, amount, token: "ETH", savedContact: false });

  async function continueReal() {
    if (!real || recipients.length === 0) return;
    setPreparing(true);
    setPrepareError(null);
    try {
      if (isBatch) {
        try {
          const bp = await prepareBatchPayments(real.walletId, recipients, token!.symbol, amountText);
          const rev = await prepareBatchReview(real.walletId, bp.id, token!.symbol);
          if (!mounted.current) return;
          setBatchPreview(bp);
          setTopUpPreview(null);
          showReview(rev);
        } catch (batchErr) {
          const msg = batchErr instanceof Error ? batchErr.message : String(batchErr);
          const m = /The agent account (0x[a-fA-F0-9]{40}) needs at least ([0-9.]+) ETH more/.exec(msg);
          if (!m) throw batchErr;
          const agentAddr = m[1]!;
          const shortfall = parseFloat(m[2]!);
          if (!Number.isFinite(shortfall) || shortfall <= 0) throw batchErr;
          const topUpEth = (Math.ceil((shortfall + 0.002) * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, "");
          const tu = await prepareSend(real.walletId, from, agentAddr, topUpEth);
          const rev = await prepareSendReview(real.walletId, tu.id, topUpAsked(agentAddr, topUpEth));
          if (!mounted.current) return;
          setTopUpPreview(tu);
          setBatchPreview(null);
          showReview(rev);
        }
      } else {
        const p = await prepareSend(real.walletId, from, recipients[0]!.address, amountText);
        const rev = await prepareSendReview(real.walletId, p.id, singleAsked());
        if (!mounted.current) return;
        setPreview(p);
        showReview(rev);
      }
      setStep("pin");
    } catch (e) {
      if (mounted.current) setPrepareError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setPreparing(false);
    }
  }

  async function approveReal(pin: string, onStep: (s: string) => void, bucketId?: string) {
    if (!real || recipients.length === 0) return;
    // The PIN dialog only offers a PIN for a signable review, so its digest is set here.
    if (!reviewedDigest) throw new Error("Review the transaction again before signing.");
    const app = bucketId ? { bucketId } : {};
    try {
      const out = isBatch
        ? await (async () => {
            const bp = batchPreview;
            const batchDigest: string | undefined = bp ? reviewedDigest : undefined;
            if (!bp && topUpPreview) {
              onStep("Topping up agent account…");
              const topUpOut = await approveSend(real.walletId, topUpPreview, pin, onStep, "you", reviewedDigest);
              if (topUpOut.state === "rejected" || topUpOut.state === "reverted") {
                throw new Error(topUpOut.detail ?? "Agent account top-up failed, so the batch was not sent.");
              }
              if (topUpOut.state === "pending") {
                onStep("Waiting for top-up to confirm…");
                const finalState = await new Promise<TxOutcome["state"]>((resolve) => {
                  void watchTx(
                    topUpOut,
                    (state) => {
                      if (state !== "pending") resolve(state);
                    },
                    () => mounted.current,
                  ).then(() => resolve("confirmed"), () => resolve("unclear"));
                });
                if (finalState !== "confirmed") {
                  throw new Error("Top-up did not confirm in time, so the batch was not sent.");
                }
                // Let load-balanced Sepolia RPCs catch up to the confirmed block before simulating batch.
                await new Promise((r) => setTimeout(r, 2500));
              }
              // The PIN approved the top-up only. The batch gets its own review on screen and its own PIN: a
              // PIN never signs payees and amounts the user hasn't seen.
              onStep("Preparing batch payment…");
              const prepared = await prepareBatchPayments(real.walletId, recipients, token!.symbol, amountText);
              const rev = await prepareBatchReview(real.walletId, prepared.id, token!.symbol);
              if (mounted.current) {
                setBatchPreview(prepared);
                setTopUpPreview(null);
                showReview(rev);
              }
              throw new Error("The agent account was topped up. Check the batch payment above and enter your PIN to send it.");
            }
            if (!bp || !batchDigest) throw new Error("Batch is not prepared.");
            const batchMeta = {
              amountTotal: String(totalAmount),
              token: token!.symbol,
              recipientLabel: `${recipients.length} recipients (${recipientNames})`,
            };
            try {
              return await approveBatchPayments(real.walletId, bp, batchMeta, pin, onStep, "you", batchDigest, app);
            } catch (batchSendErr) {
              const msg = batchSendErr instanceof Error ? batchSendErr.message : String(batchSendErr);
              if (!/balance changed since it was prepared/i.test(msg)) throw batchSendErr;
              onStep("Balance updated — refreshing batch…");
              const refreshed = await prepareBatchPayments(real.walletId, recipients, token!.symbol, amountText);
              const rev = await prepareBatchReview(real.walletId, refreshed.id, token!.symbol);
              if (mounted.current) {
                setBatchPreview(refreshed);
                showReview(rev);
              }
              throw new Error("Your balance changed, so the batch was prepared again. Check it above and enter your PIN to send it.");
            }
          })()
        : await (async () => {
            if (!preview) throw new Error("Send is not prepared.");
            return approveSend(real.walletId, preview, pin, onStep, "you", reviewedDigest, undefined, undefined, app);
          })();
      setOutcome(out);
      setStep("done");
      real.onSettled();
      if (out.state === "pending") {
        // "Sending…" with its live status until it's confirmed; balances poll fast meanwhile.
        const stopFast = pollFastWhilePending();
        void watchTx(
          out,
          (state, s) => {
            if (!mounted.current) return;
            setOutcome((o) => (o ? { ...o, state } : o));
            setProgress(progressLine(s));
            if (state !== "pending") real.onSettled();
          },
          () => mounted.current,
        ).finally(stopFast);
      }
    } catch (e) {
      if (e instanceof ExpiredError) {
        if (isBatch) {
          if (topUpPreview && !batchPreview) {
            const tu = await prepareSend(real.walletId, from, topUpPreview.to, topUpPreview.amount);
            const tuRev = await prepareSendReview(real.walletId, tu.id, topUpAsked(topUpPreview.to, topUpPreview.amount));
            setTopUpPreview(tu);
            showReview(tuRev);
          } else {
            const bp = await prepareBatchPayments(real.walletId, recipients, token!.symbol, amountText);
            const bpRev = await prepareBatchReview(real.walletId, bp.id, token!.symbol);
            setBatchPreview(bp);
            showReview(bpRev);
          }
        } else {
          const p = await prepareSend(real.walletId, from, recipients[0]!.address, amountText);
          const pRev = await prepareSendReview(real.walletId, p.id, singleAsked());
          setPreview(p);
          showReview(pRev);
        }
      }
      throw e;
    }
  }

  const realSummary: ApprovalSummary | undefined = isBatch
    ? batchPreview
      ? {
          amount: `${formatAmount(totalAmount)} ${token.symbol}`,
          caption: `${amountText.trim()} ${token.symbol} each → ${recipientNames}`,
          rows: [
            { label: "Network", value: "Sepolia" },
            { label: "Recipients", value: `${batchPreview.payments.length}` },
            { label: "Fee reserve", value: `≈ ${aboutAmount(formatWeiToEth(batchPreview.feeReserveWei))} ETH` },
            { label: "Mode", value: batchPreview.kind === "upgrade" ? "Batch + account upgrade" : "Batch (all-or-nothing)" },
          ],
          notes: ["All recipients are paid in a single atomic batch transaction from your agent account."],
        }
      : topUpPreview
        ? {
            amount: `${formatAmount(totalAmount)} ${token.symbol} + ${topUpPreview.amount} ETH top-up`,
            caption: `Auto top-up agent (${shortenAddress(topUpPreview.to)}) → batch to ${recipientNames}`,
            rows: [
              { label: "Network", value: "Sepolia" },
              { label: "Agent top-up", value: `${topUpPreview.amount} ETH (from ${shortenAddress(from)})` },
              { label: "Top-up fee", value: `${Number(topUpPreview.estimatedFee) < 0.000001 ? "" : "≈ "}${aboutAmount(topUpPreview.estimatedFee)} ETH` },
              { label: "Batch recipients", value: `${recipients.length}` },
            ],
            notes: ["Your agent account will be topped up first, then all recipients will be paid in one atomic batch."],
          }
        : undefined
    : preview
      ? {
          amount: `${preview.amount} ETH`,
          caption: primaryRecipient && primaryRecipient.name !== "Address" ? `to ${primaryRecipient.name} · ${shortenAddress(preview.to)}` : `to ${shortenAddress(preview.to)}`,
          rows: [
            { label: "Network", value: "Sepolia" },
            { label: "Network fee", value: `${Number(preview.estimatedFee) < 0.000001 ? "" : "≈ "}${aboutAmount(preview.estimatedFee)} ETH` },
            { label: "Total at most", value: `${maxAmount(preview.maxTotal, 6)} ETH` },
          ],
          notes: preview.warnings,
        }
      : undefined;

  return (
    <>
      <FlowHeader title="Send" onBack={() => setStep("pick")} />
      <div className={styles.body}>
        <TokenHero token={token} />

        <div className={styles.field}>
          <span className={styles.fieldLabel} id="send-to-label">
            To
          </span>
          <div className={`${styles.inputWrap} ${styles.recipientsWrap}`} onClick={() => toInputRef.current?.focus()}>
            {recipients.map((r) => {
              const label = r.name && r.name !== "Address" ? r.name : shortenAddress(r.address);
              return (
                <span key={r.address} className={styles.recipientChip} title={r.address}>
                  <span className={styles.recipientChipLabel}>{label}</span>
                  <button
                    type="button"
                    className={styles.chipRemove}
                    aria-label={`Remove ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeRecipient(r.address);
                    }}
                  >
                    <Icon name="close" size={12} strokeWidth={2.4} />
                  </button>
                </span>
              );
            })}
            <input
              ref={toInputRef}
              aria-labelledby="send-to-label"
              placeholder={recipients.length > 0 ? "Add another recipient…" : import.meta.env.VITE_PAWS_PHONE ? "Address or contact name" : "Enter an address or contact name"}
              autoComplete="off"
              value={toText}
              onChange={(e) => {
                setToText(e.target.value);
                setEnsState({ looking: false, error: null });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && typedEns && !ensState.looking) {
                  e.preventDefault();
                  void addEns();
                } else if (e.key === "Enter" && typedAddress) {
                  e.preventDefault();
                  addRecipient({ handle: "", name: "Address", address: toText.trim() });
                } else if (e.key === "Enter" && suggestions.length === 1) {
                  e.preventDefault();
                  addRecipient(suggestions[0]!);
                } else if (e.key === "Backspace" && toText === "" && recipients.length > 0) {
                  removeRecipient(recipients[recipients.length - 1]!.address);
                }
              }}
              autoFocus
            />
            <button
              type="button"
              className={styles.iconButton}
              aria-label="Address book"
              onClick={(e) => {
                e.stopPropagation();
                setToText("@");
                toInputRef.current?.focus();
              }}
            >
              <Icon name="contact" size={20} />
            </button>
          </div>
          {(suggestions.length > 0 || typedAddress || typedEns) && (
            <ul className={styles.suggestions} aria-label="Contacts">
              {typedEns && (
                <li>
                  <button type="button" className={styles.suggestion} disabled={ensState.looking} onClick={() => void addEns()}>
                    <span className={styles.avatar}>ENS</span>
                    <span>{ensState.looking ? "Looking up…" : "Look up this ENS name"}</span>
                    <span className={styles.mono}>{toText.trim()}</span>
                  </button>
                </li>
              )}
              {typedAddress && (
                <li>
                  <button type="button" className={styles.suggestion} onClick={() => addRecipient({ handle: "", name: "Address", address: toText.trim() })}>
                    <span className={styles.avatar}>0x</span>
                    <span>Use this address</span>
                    <span className={styles.mono}>{shortenAddress(toText.trim())}</span>
                  </button>
                </li>
              )}
              {suggestions.map((c) => (
                <li key={c.handle}>
                  <button type="button" className={styles.suggestion} onClick={() => addRecipient(c)}>
                    <span className={styles.avatar}>{c.name[0]}</span>
                    <span className={styles.recipientName}>{c.handle}</span>
                    <span className={styles.mono}>{shortenAddress(c.address)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {ensState.error && <p className={styles.error}>{ensState.error}</p>}
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="send-amount">
            {isBatch ? "Amount (each)" : "Amount"}
          </label>
          <div className={styles.inputWrap}>
            <input id="send-amount" inputMode="decimal" placeholder="0" autoComplete="off" value={amountText} onChange={(e) => setAmountText(cleanAmountInput(e.target.value))} aria-invalid={tooMuch} />
            <span className={styles.suffix}>{token.symbol}</span>
          </div>
          <div className={styles.hint}>
            <span>
              {formatAmount(token.balance)} {token.symbol} available
            </span>
            {/* Real wallets: Max leaves room for the network fee, so it's left out (send.prepare checks the total). */}
            {!real && (
              <button type="button" className={styles.max} onClick={() => setAmountText(toInputValue(token.balance / Math.max(1, recipients.length)))}>
                Max
              </button>
            )}
          </div>
          {isBatch && amount > 0 && (
            <p className={styles.muted}>
              Total: {formatAmount(totalAmount)} {token.symbol} ({amountText.trim()} {token.symbol} × {recipients.length} recipients)
            </p>
          )}
          {tooMuch && <p className={styles.error}>That's more {token.symbol} than you have.</p>}
          {priceKnown && <p className={styles.muted}>≈ {formatUsd(totalAmount * token.priceUsd)}</p>}
          {!real && amount > 0 && <p className={styles.small}>Gas fee about {formatUsd(GAS.usd)}</p>}
          {real && <p className={styles.small}>{isBatch ? "Batch fee and simulation are checked when you continue." : "The network fee is worked out when you continue."}</p>}
        </div>
        {prepareError && (
          <p className={styles.error} role="alert">
            {prepareError}
          </p>
        )}
      </div>
      <button type="button" className={styles.primary} disabled={!canContinue} onClick={() => (real ? void continueReal() : setStep("pin"))}>
        {preparing ? "Checking fees and balance…" : "Continue"}
      </button>
      {onPayRequest && (
        <button type="button" className={styles.secondary} onClick={onPayRequest}>
          Pay a request instead
        </button>
      )}

      <PinApproval
        open={step === "pin"}
        buckets
        demo={!real}
        summary={real ? realSummary : undefined}
        review={real ? signingReview : null}
        lines={
          real
            ? undefined
            : [
                isBatch
                  ? `To send ${formatAmount(amount)} ${token.symbol} each (${formatAmount(totalAmount)} ${token.symbol} total) to ${recipientNames}`
                  : `To send ${formatAmount(amount)} ${token.symbol} to ${primaryRecipient?.name ?? ""}`,
                `Gas fee about ${formatUsd(GAS.usd)}`,
              ]
        }
        onCancel={() => setStep("form")}
        onApprove={(pin, onStep, bucketId) => {
          if (real) return approveReal(pin, onStep, bucketId);
          onApply([{ token, delta: -totalAmount }]);
          setSent({ amount, symbol: token.symbol });
          setStep("done");
        }}
      />
    </>
  );
}
