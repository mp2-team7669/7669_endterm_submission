// @pipeline payment-links
/**
 * "Pay a request": a payment request (v1 or encrypted v2 paws:// link) checked by Rust, then
 * paid with the existing send flow: prepare → Rust's clear-signing review (receiving = the signed
 * receiving address, amount = the payer's choice) → PIN → approveSend with the reviewed digest → watchTx
 * (steps in ../payRequest.ts). Opening a request never prepares or signs; the recipient can't be
 * edited; replay state is tracked via payment_replay_advance.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useContactsStore } from "@/features/contacts";
import { useCurrentAccount, walletApi } from "@/features/wallet";
import { reviewSend, type SendPreview, type SigningReview } from "@/lib/backend";
import { approveSend, ExpiredError, prepareSend, watchTx, type RealContext, type TxOutcome } from "../api";
import { fromVerifiedV1, isOwnRequest, openRequest, payReviewed, reviewPayment, type PayDeps } from "../payRequest";
import {
  advancePaymentReplay,
  formatWei,
  isForAccount,
  isV2PayLink,
  listPaymentRequests,
  listPendingPaymentLinks,
  openPaymentRequest,
  PAY_STATUS,
  parseChosenAmount,
  settlePaymentLink,
  useCreatedPaymentLinksStore,
  verifyPaymentRequest,
  type OpenedPaymentRequest,
  type PaymentRequestStatus,
  type QueuedLink,
  type VerifiedPaymentRequest,
} from "../paymentRequest";
import { CopyButton, DetailRows, FlowHeader, PinApproval, SuccessView } from "./shared";
import styles from "./actions.module.css";

const deps: PayDeps = {
  verify: verifyPaymentRequest,
  open: openPaymentRequest,
  advanceReplay: advancePaymentReplay,
  prepare: prepareSend,
  review: reviewSend,
  approve: approveSend,
};

type Phase = "enter" | "details" | "pin" | "result" | "cancelled";

const statusOf = (o: TxOutcome): string =>
  o.state === "confirmed" ? PAY_STATUS.confirmed : o.state === "reverted" || o.state === "rejected" ? PAY_STATUS.failed : PAY_STATUS.sent;

const WARNING_LABELS: Record<string, string> = {
  v1_unencrypted: "Unencrypted v1 link: anyone who saw this link could read the amount and recipient.",
  unknown_requester: "Unknown requester: this address is not in your saved contacts.",
  seen_before: "You have opened this payment request before.",
  payment_in_progress: "A payment for this request is already in progress.",
  already_paid: "You already paid this request.",
  payer_restricted: "This request is restricted to a specific payer address.",
};

/** The checked request and the amount field. The receiving address is shown, never editable. */
export function PayRequestDetails(props: {
  request: OpenedPaymentRequest | VerifiedPaymentRequest;
  from: string;
  contactName: string | null;
  own: boolean;
  amountText: string;
  awaitingPin: boolean;
  disabled: boolean;
  alreadyPaidConfirmed?: boolean;
  onAlreadyPaidConfirm?: (checked: boolean) => void;
  onAmount: (text: string) => void;
}) {
  const req: OpenedPaymentRequest = "receiving" in props.request ? props.request : fromVerifiedV1(props.request);
  const chosen = parseChosenAmount(props.amountText);
  const resolvedContact = props.contactName ?? req.requesterContact;
  const hasAlreadyPaid = req.warnings.includes("already_paid");

  const rows: { label: string; value: string }[] = [
    { label: "Requested", value: `${req.amount} ${req.asset} (signed by the requester)` },
    { label: "Asset", value: `${req.asset} (native)` },
    { label: "Network", value: `${req.network} (chain id ${req.chainId})` },
    { label: "Requester", value: req.requester },
    ...(req.receiving !== req.requester ? [{ label: "Receiving address", value: req.receiving }] : []),
    {
      label: "Requester check",
      value: resolvedContact
        ? `Saved contact: ${resolvedContact}`
        : "Not in your contacts. Check this address with the person who asked.",
    },
    { label: "Signature", value: req.encrypted ? "Valid v2 (encrypted, signed by requester)" : "Valid v1 (signed by requester)" },
    ...(req.expiresAt !== null ? [{ label: "Expires", value: new Date(req.expiresAt * 1000).toLocaleString() }] : []),
    ...(req.payer ? [{ label: "Restricted payer", value: req.payer }] : []),
    { label: "Request ID", value: req.requestId },
    { label: "Pay from", value: props.from },
    { label: "Network fee", value: "Worked out at review (a plain ETH transfer)" },
  ];

  return (
    <>
      <p className={styles.notice} role="status">
        {props.awaitingPin ? PAY_STATUS.pin : PAY_STATUS.ready}
      </p>
      {req.warnings.length > 0 && (
        <ul className={styles.list} aria-label="Request warnings">
          {req.warnings.map((w) => (
            <li key={w} className={styles.error} role="alert">
              {WARNING_LABELS[w] ?? w}
            </li>
          ))}
        </ul>
      )}
      <DetailRows rows={rows} />
      {props.own ? (
        <p className={styles.error} role="alert">
          This is your own payment request, so it can't be paid from this wallet.
        </p>
      ) : (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="pay-amount">
            Amount to pay
          </label>
          <div className={styles.inputWrap}>
            <input
              id="pay-amount"
              inputMode="decimal"
              autoComplete="off"
              value={props.amountText}
              disabled={props.disabled}
              onChange={(e) => props.onAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-invalid={!chosen.ok}
            />
            <span className={styles.suffix}>ETH</span>
          </div>
          {!chosen.ok && props.amountText !== "" && <p className={styles.error}>{chosen.error}</p>}
          {chosen.ok && chosen.text !== req.amount && (
            <p className={styles.small}>You're paying {chosen.text} ETH of the {req.amount} ETH requested. The request itself doesn't change.</p>
          )}
          {hasAlreadyPaid && props.onAlreadyPaidConfirm && (
            <label className={styles.small} style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
              <input
                type="checkbox"
                checked={Boolean(props.alreadyPaidConfirmed)}
                disabled={props.disabled}
                onChange={(e) => props.onAlreadyPaidConfirm?.(e.target.checked)}
              />
              <span>I understand this request is already paid and want to pay again.</span>
            </label>
          )}
        </div>
      )}
    </>
  );
}

interface PayRequestFlowProps {
  /** The payer's sending account (the selected account). */
  from: string;
  real?: RealContext;
  /** A request link delivered by a paws:// link, with a key that changes for each delivery. */
  incoming?: { code: string; key: string } | null;
  onClose: () => void;
}

export function PayRequestFlow({ from, real, incoming = null, onClose }: PayRequestFlowProps) {
  const [phase, setPhase] = useState<Phase>("enter");
  const [linkText, setLinkText] = useState("");
  const [v2Code, setV2Code] = useState("");
  const [pendingLinks, setPendingLinks] = useState<QueuedLink[]>([]);
  const [myRequests, setMyRequests] = useState<PaymentRequestStatus[]>([]);
  const allSavedCreatedLinks = useCreatedPaymentLinksStore((s) => s.items);
  const savedCreatedLinks = useMemo(
    () => allSavedCreatedLinks.filter((x) => isForAccount(x, from, real?.walletId)),
    [allSavedCreatedLinks, from, real?.walletId],
  );
  const [request, setRequest] = useState<Readonly<OpenedPaymentRequest> | null>(null);
  const [amountText, setAmountText] = useState("");
  const [paidAmount, setPaidAmount] = useState("");
  const [alreadyPaidConfirmed, setAlreadyPaidConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [prepared, setPrepared] = useState<{ preview: SendPreview; review: SigningReview } | null>(null);
  const [outcome, setOutcome] = useState<TxOutcome | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const contacts = useContactsStore((s) => s.contacts);
  const loadContacts = useContactsStore((s) => s.load);
  useEffect(() => void loadContacts().catch(() => {}), [loadContacts]);
  const { currentWallet } = useCurrentAccount();
  const ownAddresses = useMemo(() => [from, ...(currentWallet?.accounts.map((a) => a.address) ?? [])], [from, currentWallet]);

  useEffect(() => {
    setRequest(null);
    setPrepared(null);
    setOutcome(null);
    setError(null);
    setNotice(null);
    setPhase("enter");
  }, [from, real?.walletId]);

  useEffect(() => {
    if (phase !== "enter") return;
    listPendingPaymentLinks()
      .then((rows) => {
        if (mounted.current) setPendingLinks(rows);
      })
      .catch(() => {});
    listPaymentRequests()
      .then((rows) => {
        if (mounted.current) setMyRequests(rows);
      })
      .catch(() => {});
  }, [phase, savedCreatedLinks.length]);

  const inPayment = phase === "pin" || busy || opening || (phase === "result" && outcome?.state === "pending");

  async function open(link: string, code?: string, pendingId?: number) {
    if (inPayment) {
      setNotice("Finish or cancel the current payment before opening another request.");
      return;
    }
    const trimmed = link.trim();
    if (isV2PayLink(trimmed) && !(code ?? "").trim()) {
      setLinkText(trimmed);
      setPhase("enter");
      setError(null);
      setNotice("Enter the five-word code sent with this v2 payment link.");
      return;
    }
    setError(null);
    setNotice(null);
    setOpening(true);
    try {
      const checked = await openRequest(deps, trimmed, code);
      if (!mounted.current) return;
      if (pendingId !== undefined) {
        void settlePaymentLink(pendingId, false).catch(() => false);
        setPendingLinks((prev) => prev.filter((x) => x.id !== pendingId));
      }
      if (request?.requestId === checked.requestId && phase === "details") return;
      setRequest(checked);
      setAmountText(checked.amount);
      setAlreadyPaidConfirmed(false);
      setPrepared(null);
      setOutcome(null);
      setPhase("details");
    } catch (e) {
      if (!mounted.current) return;
      setRequest(null);
      setPhase("enter");
      setError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setOpening(false);
    }
  }

  async function dismissPending(id: number) {
    await settlePaymentLink(id, true).catch(() => false);
    if (mounted.current) setPendingLinks((prev) => prev.filter((x) => x.id !== id));
  }

  const incomingKey = incoming?.key;
  useEffect(() => {
    if (incoming) {
      if (import.meta.env.VITE_PAWS_PHONE) setLinkText(incoming.code); // phone: a scanned link also lands in the text box
      void open(incoming.code);
    }
  }, [incomingKey]); // eslint-disable-line react-hooks/exhaustive-deps -- each delivery once; `open` reads the current state

  const own = request ? isOwnRequest(request, ownAddresses) : false;
  const contact = request ? contacts.find((c) => c.address.toLowerCase() === request.requester.toLowerCase()) : undefined;
  const needsAlreadyPaidConfirm = Boolean(request?.warnings.includes("already_paid")) && !alreadyPaidConfirmed;
  const canReview = Boolean(request) && parseChosenAmount(amountText).ok && !own && !busy && !needsAlreadyPaidConfirm;

  async function startReview() {
    if (!request || !canReview) return;
    if (!real) return void setError("Paying a request needs your desktop wallet.");
    setBusy(true);
    setError(null);
    try {
      const r = await reviewPayment(deps, { walletId: real.walletId, from, request, amountText, ownAddresses });
      if (!mounted.current) return;
      setPrepared({ preview: r.preview, review: r.review });
      setPaidAmount(r.amount);
      setPhase("pin");
    } catch (e) {
      if (mounted.current) setError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function pay(pin: string, onStep: (s: string) => void) {
    if (!real || !prepared || !request) throw new Error("Review the payment again before signing.");
    let out: TxOutcome;
    try {
      out = await payReviewed(deps, { walletId: real.walletId, request, preview: prepared.preview, review: prepared.review, pin, onStep });
    } catch (e) {
      if (!(e instanceof ExpiredError)) throw e;
      setPrepared(null);
      setPhase("details");
      setError("The review expired before you approved it, so nothing was signed. Review it again.");
      return;
    }
    setOutcome(out);
    setPhase("result");
    real.onSettled();
    if (out.state === "pending") {
      void watchTx(
        out,
        (state) => {
          if (!mounted.current) return;
          setOutcome((o) => (o ? { ...o, state } : o));
          if (state === "confirmed" || state === "reverted" || state === "rejected") {
            void advancePaymentReplay(
              request.requester,
              request.requestId,
              state === "confirmed" ? "confirmed" : "failed",
              out.hash,
            ).catch(() => {});
          }
        },
        () => mounted.current,
      );
    }
  }

  function cancel() {
    setPhase("cancelled");
    setPrepared(null);
  }

  if (phase === "result" && outcome) {
    const failed = outcome.state === "reverted" || outcome.state === "rejected";
    return (
      <SuccessView title={statusOf(outcome)} status={outcome.state === "pending" ? "pending" : failed ? "error" : "done"} onDone={onClose}>
        <DetailRows
          rows={[
            { label: "Paid in this transaction", value: `${paidAmount} ETH` },
            { label: "Receiving address", value: request?.receiving ?? "" },
            { label: "Transaction", value: outcome.hash },
          ]}
        />
        {outcome.state === "unclear" && <p className={styles.small}>PAWS couldn't confirm the network received it. Check your history before paying again.</p>}
        {outcome.detail && failed && <p className={styles.error}>{outcome.detail}</p>}
        <p className={styles.small}>This shows this one transaction. It doesn't tell you whether the whole request has been settled.</p>
      </SuccessView>
    );
  }

  if (phase === "cancelled") {
    return (
      <SuccessView title={PAY_STATUS.cancelled} status="error" onDone={onClose}>
        <p className={styles.small}>Nothing was signed or broadcast.</p>
      </SuccessView>
    );
  }

  const showV2Code = isV2PayLink(linkText);

  return (
    <>
      <FlowHeader title="Pay a request" onBack={phase === "details" ? cancel : onClose} />
      <div className={styles.body}>
        {phase === "enter" && (
          <>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="pay-code">
                Payment request
              </label>
              <textarea
                id="pay-code"
                className={styles.textArea}
                rows={4}
                placeholder="Paste a paws://pay/… link"
                autoComplete="off"
                spellCheck={false}
                value={linkText}
                disabled={opening}
                onChange={(e) => setLinkText(e.target.value)}
              />
              <p className={styles.small}>Opening a request only shows it. You pay only after reviewing it and entering your PIN.</p>
            </div>
            {showV2Code && (
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="pay-v2-code">
                  Five-word code
                </label>
                <div className={styles.inputWrap}>
                  <input
                    id="pay-v2-code"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="word1 word2 word3 word4 word5"
                    value={v2Code}
                    disabled={opening}
                    onChange={(e) => setV2Code(e.target.value)}
                  />
                </div>
                <p className={styles.small}>Encrypted v2 links require the five-word code shared separately.</p>
              </div>
            )}
            {pendingLinks.length > 0 && (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>Waiting payment links</span>
                <ul className={styles.list}>
                  {pendingLinks.map((item) => (
                    <li key={item.id} className={styles.networkRow}>
                      <span className={styles.mono} style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>
                        {item.link.slice(0, 36)}…
                      </span>
                      <button type="button" className={styles.secondary} disabled={opening} onClick={() => void open(item.link, v2Code, item.id)}>
                        {opening ? "Opening…" : "Open"}
                      </button>
                      <button type="button" className={styles.secondary} onClick={() => void dismissPending(item.id)}>
                        Dismiss
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {savedCreatedLinks.length > 0 && (
              <div className={styles.field}>
                <div className={styles.modalRow}>
                  <span className={styles.fieldLabel}>Your created payment links</span>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() =>
                      void listPaymentRequests()
                        .then((rows) => {
                          if (mounted.current) setMyRequests(rows);
                        })
                        .catch(() => {})
                    }
                  >
                    Refresh
                  </button>
                </div>
                <ul className={styles.list}>
                  {savedCreatedLinks.map((saved) => {
                    const live = myRequests.find((r) => r.requestId === saved.requestId);
                    const status = live?.status ?? "open";
                    const amountText = live
                      ? `${formatWei(BigInt(live.receivedWei))} / ${formatWei(BigInt(live.amountWei))} ETH`
                      : `${saved.amount} ETH`;
                    return (
                      <li key={saved.requestId} className={styles.field} style={{ padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
                        <DetailRows
                          rows={[
                            { label: "Status", value: status },
                            { label: "Amount", value: amountText },
                          ]}
                        />
                        <div className={styles.field}>
                          <div className={styles.inputWrap}>
                            <input readOnly type="text" value={saved.link} className={styles.mono} aria-label="Created payment link" />
                            <CopyButton text={saved.link} label="Copy link" />
                          </div>
                          <div className={styles.inputWrap}>
                            <input readOnly type="text" value={saved.code} className={styles.mono} aria-label="Created five-word code" />
                            <CopyButton text={saved.code} label="Copy code" />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </>
        )}
        {phase !== "enter" && request && (
          <PayRequestDetails
            request={request}
            from={from}
            contactName={contact?.name ?? null}
            own={own}
            amountText={amountText}
            awaitingPin={phase === "pin"}
            disabled={phase === "pin" || busy}
            alreadyPaidConfirmed={alreadyPaidConfirmed}
            onAlreadyPaidConfirm={setAlreadyPaidConfirmed}
            onAmount={setAmountText}
          />
        )}
        {notice && (
          <p className={styles.small} role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>

      {phase === "enter" ? (
        <>
          {opening && (
            <p className={styles.small} role="status">
              Verifying and decrypting payment request…
            </p>
          )}
          <button
            type="button"
            className={styles.primary}
            disabled={opening || !linkText.trim() || (showV2Code && !v2Code.trim())}
            onClick={() => void open(linkText, v2Code)}
          >
            {opening ? "Opening request…" : "Open request"}
          </button>
        </>
      ) : (
        <>
          <button type="button" className={styles.primary} disabled={!canReview} onClick={() => void startReview()}>
            {busy ? "Checking fees and balance…" : "Review"}
          </button>
          <button type="button" className={styles.secondary} onClick={cancel} disabled={busy}>
            Cancel
          </button>
        </>
      )}

      <PinApproval open={phase === "pin"} review={prepared?.review ?? null} onApprove={pay} onCancel={cancel} />
    </>
  );
}
