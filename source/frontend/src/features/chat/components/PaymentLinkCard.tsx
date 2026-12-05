import { useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { PIN_LENGTH, PinInput } from "@/components/PinInput";
import { QrCode } from "@/components/QrCode";
import { createPaymentRequest, useCreatedPaymentLinksStore, type CreatedPaymentRequest } from "@/features/actions/paymentRequest";
import { walletApi } from "@/features/wallet";
import type { TxFormOwner } from "../types";
import { CopyButton } from "./CopyButton";
import styles from "./TxDraftCard.module.css";

interface PaymentLinkRequestInfo {
  recipient: string;
  accountName: string;
  amount: string;
  chainId: number;
  network: string;
  asset: string;
}

export function PaymentLinkCard({
  request,
  owner,
  latest,
  created: initialCreated,
  onCreated,
}: {
  request: PaymentLinkRequestInfo;
  owner: TxFormOwner | null;
  latest: boolean;
  created?: CreatedPaymentRequest;
  onCreated?: (res: CreatedPaymentRequest) => void;
}) {
  const [pinOpen, setPinOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localCreated, setLocalCreated] = useState<CreatedPaymentRequest | null>(null);
  const created = initialCreated ?? localCreated;

  async function handleCreate() {
    if (!owner || !latest || pin.length !== PIN_LENGTH || busy) return;
    setBusy(true);
    setError(null);
    const enteredPin = pin;
    setPin("");
    try {
      const res = await createPaymentRequest({
        wallet: owner.walletId,
        address: request.recipient,
        amount: request.amount,
        pin: enteredPin,
      });
      useCreatedPaymentLinksStore.getState().add(res, owner.walletId);
      setLocalCreated(res);
      onCreated?.(res);
      setPinOpen(false);
    } catch (e) {
      setError(walletApi.errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className={styles.card}>
        <div className={styles.head}>
          <span className={styles.badge}>Payment link created</span>
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Payment link</span>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", wordBreak: "break-all" }}>
            <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.8125rem", flex: 1 }}>{created.link}</span>
            <CopyButton text={created.link} label="Copy payment link" />
          </div>
          <QrCode text={created.link} label="QR code of the payment link" />
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Five-word code (shown once)</span>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <strong style={{ fontFamily: "var(--font-mono)", fontSize: "0.9375rem", flex: 1 }}>{created.code}</strong>
            <CopyButton text={created.code} label="Copy five-word code" />
          </div>
          <span className={styles.hint}>Send the code another way — never in the same message as the link.</span>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.card}>
      <div className={styles.head}>
        <span className={styles.badge}>
          Request {request.amount} {request.asset}
        </span>
        {!latest && <span className={styles.discarded}>Discarded</span>}
      </div>
      <div className={styles.field}>
        <span className={styles.label}>Receiving account</span>
        <span className={styles.hint}>
          {request.accountName} ({shortenAddress(request.recipient)}) · {request.network}
        </span>
      </div>

      {!pinOpen || !latest ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primary}
            disabled={!latest || !owner || busy}
            onClick={() => {
              setError(null);
              setPinOpen(true);
            }}
          >
            Sign &amp; create link
          </button>
        </div>
      ) : (
        <div className={styles.field}>
          {busy ? (
            <span className={styles.hint} role="status">
              Signing and creating encrypted payment link…
            </span>
          ) : (
            <>
              <span className={styles.label}>Enter PIN to sign payment request</span>
              <PinInput value={pin} onChange={setPin} autoFocus onComplete={() => void handleCreate()} />
            </>
          )}
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={pin.length !== PIN_LENGTH || busy} onClick={() => void handleCreate()}>
              {busy ? "Creating…" : "Create link"}
            </button>
            <button
              type="button"
              className={styles.option}
              disabled={busy}
              onClick={() => {
                setPinOpen(false);
                setPin("");
                setError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && <p className={styles.error}>{error}</p>}
    </div>
  );
}
