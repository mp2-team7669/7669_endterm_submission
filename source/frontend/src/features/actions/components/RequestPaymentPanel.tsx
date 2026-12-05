// @pipeline payment-links
/**
 * "Request a payment" and "My requests" (v2 encrypted payment links).
 * Calls payment_request_create, payment_requests_list, payment_request_status, and payment_request_cancel.
 */
import { useCallback, useEffect, useState } from "react";
import { PIN_LENGTH, PinInput } from "@/components/PinInput";
import { QrCode } from "@/components/QrCode";
import { SegmentedTabs } from "@/components/SegmentedTabs";
import { walletApi } from "@/features/wallet";
import {
  cancelPaymentRequest,
  createPaymentRequest,
  getPaymentRequestStatus,
  isForAccount,
  listPaymentRequests,
  parseChosenAmount,
  useCreatedPaymentLinksStore,
  type CreatedPaymentRequest,
  type PaymentRequestStatus,
} from "../paymentRequest";
import { CopyButton, DetailRows } from "./shared";
import styles from "./actions.module.css";

const EXPIRY_OPTIONS = [
  { label: "1 hour", secs: 3600 },
  { label: "24 hours", secs: 86400 },
  { label: "3 days", secs: 3 * 86400 },
  { label: "7 days", secs: 7 * 86400 },
] as const;

function weiToEth(weiStr: string): string {
  const wei = BigInt(weiStr);
  const whole = wei / 1_000_000_000_000_000_000n;
  const frac = (wei % 1_000_000_000_000_000_000n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export function RequestPaymentPanel({ walletId, address }: { walletId: string; address: string }) {
  const [tab, setTab] = useState<"create" | "mine">("create");
  const [amount, setAmount] = useState("");
  const [validitySecs, setValiditySecs] = useState<number>(86400);
  const [payer, setPayer] = useState("");
  const [pinOpen, setPinOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedPaymentRequest | null>(null);

  const [requests, setRequests] = useState<PaymentRequestStatus[]>([]);
  const [loadingMine, setLoadingMine] = useState(false);
  const savedLinks = useCreatedPaymentLinksStore((s) => s.items);

  const loadMine = useCallback(async () => {
    setLoadingMine(true);
    setError(null);
    try {
      setRequests(await listPaymentRequests());
    } catch (e) {
      setError(walletApi.errorMessage(e));
    } finally {
      setLoadingMine(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "mine") void loadMine();
  }, [tab, loadMine]);

  const parsedAmt = parseChosenAmount(amount);
  const validPayer = !payer.trim() || /^0x[0-9a-fA-F]{40}$/.test(payer.trim());

  async function handleCreate() {
    if (!parsedAmt.ok || !validPayer || pin.length !== PIN_LENGTH || busy) return;
    setBusy(true);
    setError(null);
    const enteredPin = pin;
    setPin("");
    try {
      const res = await createPaymentRequest({
        wallet: walletId,
        address,
        amount: parsedAmt.text,
        validitySecs,
        ...(payer.trim() ? { payer: payer.trim() } : {}),
        pin: enteredPin,
      });
      useCreatedPaymentLinksStore.getState().add(res, walletId);
      setCreated(res);
      setPinOpen(false);
    } catch (e) {
      setError(walletApi.errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function refreshOne(requestId: string) {
    try {
      const updated = await getPaymentRequestStatus(requestId);
      setRequests((prev) => prev.map((r) => (r.requestId === requestId ? updated : r)));
    } catch (e) {
      setError(walletApi.errorMessage(e));
    }
  }

  async function cancelOne(requestId: string) {
    try {
      await cancelPaymentRequest(requestId);
      await refreshOne(requestId);
    } catch (e) {
      setError(walletApi.errorMessage(e));
    }
  }

  return (
    <div className={styles.body}>
      <SegmentedTabs
        tabs={[
          { value: "create", label: "Request a payment" },
          { value: "mine", label: "My requests" },
        ]}
        value={tab}
        onChange={setTab}
        label="Payment requests"
        idPrefix="pay-req-tab"
      />

      {tab === "create" && !created && (
        <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="req-amount">
              Amount (ETH)
            </label>
            <div className={styles.inputWrap}>
              <input
                id="req-amount"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.001"
                value={amount}
                disabled={busy}
                aria-invalid={!parsedAmt.ok && amount !== ""}
                onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              />
              <span className={styles.suffix}>ETH</span>
            </div>
            {!parsedAmt.ok && amount !== "" && <p className={styles.error}>{parsedAmt.error}</p>}
          </div>

          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="req-expiry">
              Expires in
            </label>
            <div className={styles.inputWrap}>
              <select id="req-expiry" value={validitySecs} disabled={busy} onChange={(e) => setValiditySecs(Number(e.target.value))}>
                {EXPIRY_OPTIONS.map((o) => (
                  <option key={o.secs} value={o.secs}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="req-payer">
              Restrict to payer (optional 0x address)
            </label>
            <div className={styles.inputWrap}>
              <input
                id="req-payer"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="0x… (leave blank for anyone with the link & code)"
                value={payer}
                disabled={busy}
                aria-invalid={!validPayer}
                onChange={(e) => setPayer(e.target.value)}
              />
            </div>
            {!validPayer && <p className={styles.error}>Enter a valid 0x address or leave blank.</p>}
          </div>

          {!pinOpen ? (
            <button
              type="button"
              className={styles.primary}
              disabled={!parsedAmt.ok || !validPayer || busy}
              onClick={() => {
                setError(null);
                setPinOpen(true);
              }}
            >
              Create request link
            </button>
          ) : (
            <div className={styles.field}>
              {busy ? (
                <p className={styles.small} role="status">
                  Signing and creating encrypted payment link…
                </p>
              ) : (
                <PinInput label="Enter your PIN to sign the request" value={pin} onChange={setPin} autoFocus />
              )}
              <div className={styles.modalRow}>
                <button type="button" className={styles.primary} disabled={pin.length !== PIN_LENGTH || busy} onClick={() => void handleCreate()}>
                  {busy ? "Creating…" : "Sign & create"}
                </button>
                <button type="button" className={styles.secondary} disabled={busy} onClick={() => { setPin(""); setPinOpen(false); }}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {tab === "create" && created && (
        <div className={styles.field}>
          <p className={styles.notice} role="status">
            Payment request created. Send the code another way (e.g. a different chat or in person) — the code is shown once only.
          </p>
          <DetailRows
            rows={[
              { label: "Amount", value: `${created.amount} ETH` },
              { label: "Receiving address", value: created.receiving },
              { label: "Expires", value: new Date(created.expiresAt * 1000).toLocaleString() },
            ]}
          />
          <label className={styles.fieldLabel} htmlFor="created-link">
            Payment link
          </label>
          <textarea id="created-link" readOnly rows={3} className={styles.textArea} value={created.link} />
          <div className={styles.modalRow}>
            <CopyButton text={created.link} label="Copy link" />
          </div>
          <QrCode text={created.link} label="QR code of the payment link" />
          <label className={styles.fieldLabel} htmlFor="created-code">
            Five-word code (shown once only)
          </label>
          <div className={styles.inputWrap}>
            <input id="created-code" readOnly type="text" value={created.code} className={styles.mono} />
            <CopyButton text={created.code} label="Copy code" />
          </div>
          <p className={styles.small}>Send the link and this five-word code separately.</p>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              setCreated(null);
              setAmount("");
              setPayer("");
            }}
          >
            Create another request
          </button>
        </div>
      )}

      {tab === "mine" && (
        <div className={styles.field}>
          <div className={styles.modalRow}>
            <span className={styles.fieldLabel}>Your payment requests</span>
            <button type="button" className={styles.secondary} disabled={loadingMine} onClick={() => void loadMine()}>
              {loadingMine ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {requests.length === 0 ? (
            <p className={styles.small}>{loadingMine ? "Loading…" : "No payment requests yet."}</p>
          ) : (
            <ul className={styles.list}>
              {requests
                .filter((r) => {
                  const known = savedLinks.find((x) => x.requestId === r.requestId);
                  return !known || isForAccount(known, address, walletId);
                })
                .map((r) => {
                  const saved = savedLinks.find((x) => x.requestId === r.requestId && isForAccount(x, address, walletId));
                return (
                  <li key={r.requestId} className={styles.field} style={{ padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
                    <DetailRows
                      rows={[
                        { label: "Status", value: r.status },
                        { label: "Received / Requested", value: `${weiToEth(r.receivedWei)} / ${weiToEth(r.amountWei)} ETH${r.overpaid ? " (overpaid)" : ""}` },
                        { label: "Receiving address", value: r.receiving },
                        { label: "Expires", value: new Date(r.expiresAt * 1000).toLocaleString() },
                        { label: "Payments", value: r.payments.length ? r.payments.map((p) => `${weiToEth(p.amountWei)} ETH (${p.confirmed ? "confirmed" : "pending"})`).join(", ") : "None yet" },
                      ]}
                    />
                    {saved && (
                      <div className={styles.field}>
                        <div className={styles.inputWrap}>
                          <input readOnly type="text" value={saved.link} className={styles.mono} aria-label="Payment link" />
                          <CopyButton text={saved.link} label="Copy link" />
                        </div>
                        <div className={styles.inputWrap}>
                          <input readOnly type="text" value={saved.code} className={styles.mono} aria-label="Five-word code" />
                          <CopyButton text={saved.code} label="Copy code" />
                        </div>
                      </div>
                    )}
                    <div className={styles.modalRow}>
                      <button type="button" className={styles.secondary} onClick={() => void refreshOne(r.requestId)}>
                        Check status
                      </button>
                      {(r.status === "open" || r.status === "partial" || r.status === "confirming") && (
                        <button type="button" className={styles.secondary} onClick={() => void cancelOne(r.requestId)}>
                          Cancel request
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
