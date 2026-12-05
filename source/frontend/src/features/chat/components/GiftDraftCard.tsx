import { CopiedTag } from "@/components/CopiedTag";
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { PinApproval } from "@/features/actions";
import { fundAndShareGift, needsGiftRecheck, prepareGiftFunding, recoverGifts, type FundGiftResult } from "@/features/gift";
import { walletApi } from "@/features/wallet";
import type { SendPreview, SigningReview } from "@/lib/backend";
import { explorerTxUrl } from "@/lib/chains";
import { openExternal } from "@/lib/opener";
import type { CreatedGiftDraft, TxFormOwner } from "../types";
import styles from "./TxDraftCard.module.css";

interface GiftDraftRequestInfo {
  amount: string | null;
  protect: boolean;
}

export function GiftDraftCard({
  request,
  owner,
  latest,
  created: initialCreated,
  onCreated,
}: {
  request: GiftDraftRequestInfo;
  owner: TxFormOwner | null;
  latest: boolean;
  created?: CreatedGiftDraft;
  onCreated?: (res: CreatedGiftDraft) => void;
}) {
  const [amount, setAmount] = useState(() => request.amount ?? "");
  const [protect, setProtect] = useState(() => request.protect);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<{ giftAddress: string; preview: SendPreview; review: SigningReview } | null>(null);
  const [pinOpen, setPinOpen] = useState(false);
  const [recheckOpen, setRecheckOpen] = useState(false);
  const [localCreated, setLocalCreated] = useState<CreatedGiftDraft | null>(null);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const created = initialCreated ?? localCreated;

  async function handlePrepare() {
    if (!owner || !latest || busy) return;
    const trimmedAmt = amount.trim();
    if (!trimmedAmt || !/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(trimmedAmt) || !/[1-9]/.test(trimmedAmt)) {
      setError("Enter a valid positive ETH amount.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const prep = await prepareGiftFunding(owner.walletId, owner.from, trimmedAmt);
      setPrepared(prep);
      setPinOpen(true);
    } catch (e) {
      if (needsGiftRecheck(e)) {
        setRecheckOpen(true);
        return;
      }
      setError(walletApi.errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(pin: string, onStep: (s: string) => void) {
    if (!owner || !prepared) return;
    const res: FundGiftResult = await fundAndShareGift(owner.walletId, prepared.preview, pin, onStep, prepared.review.digest, protect);
    setPinOpen(false);
    if (res.outcome.state === "rejected") {
      setError(res.outcome.detail ?? "The network rejected the gift transaction.");
      return;
    }
    const next: CreatedGiftDraft = {
      amount: amount.trim(),
      hash: res.outcome.hash,
      explorerUrl: res.outcome.explorerUrl || explorerTxUrl("eip155:11155111", res.outcome.hash) || "",
      protected: res.shared?.protected ?? protect,
      clearsInSeconds: res.shared?.clearsInSeconds ?? 60,
      ...(res.shareError ? { shareError: res.shareError } : {}),
    };
    setLocalCreated(next);
    onCreated?.(next);
  }

  async function openExplorer(url: string) {
    const r = await openExternal(url);
    setLinkNote(r === "copied" ? "Link copied: paste it in your browser." : r === "failed" ? "Couldn't open the link." : null);
  }

  if (created) {
    return (
      <div className={styles.card}>
        <div className={styles.head}>
          <span className={styles.badge}>Gift created · {created.amount} ETH</span>
        </div>
        <div className={styles.field}>
          {created.shareError ? (
            <p className={styles.error} role="alert">
              Funded, but copying the link failed: {created.shareError}. Open the Gift screen to share it again.
            </p>
          ) : (
            <span className={styles.hint}>
              <CopiedTag /> The link is on your clipboard (clears automatically in {created.clearsInSeconds} s).
              {created.protected ? " 5-word code shown in the secure dialog." : ""}
            </span>
          )}
        </div>
        {created.explorerUrl && (
          <div className={styles.actions}>
            <button type="button" className={styles.submit} onClick={() => void openExplorer(created.explorerUrl)}>
              View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
            </button>
          </div>
        )}
        {linkNote && <p className={styles.hint}>{linkNote}</p>}
      </div>
    );
  }

  const disabled = !latest || busy;

  return (
    <div className={styles.card}>
      <div className={styles.head}>
        <span className={styles.badge}>Gift Draft</span>
        {!latest && <span className={styles.discarded}>Discarded</span>}
      </div>

      <div className={styles.grid}>
        <label className={styles.field}>
          <span className={styles.label}>Amount (ETH)</span>
          <input
            type="text"
            inputMode="decimal"
            className={styles.input}
            value={amount}
            disabled={disabled}
            placeholder="0.001"
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Protection</span>
          <span className={styles.hint} style={{ display: "flex", alignItems: "center", gap: "8px", minHeight: "34px" }}>
            <input type="checkbox" checked={protect} disabled={disabled} onChange={(e) => setProtect(e.target.checked)} />
            5-word code
          </span>
        </label>
      </div>

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <div className={styles.actions}>
        <p className={styles.hint}>
          {latest ? "Sepolia ETH gift. Link is copied to your clipboard after signing." : "Replaced by a newer reply."}
        </p>
        <button type="button" className={styles.submit} disabled={disabled || !owner} onClick={() => void handlePrepare()}>
          {busy ? "Preparing..." : "Review & Sign"}
        </button>
      </div>

      <PinApproval
        open={pinOpen}
        review={prepared?.review ?? null}
        onApprove={handleApprove}
        onCancel={() => setPinOpen(false)}
      />

      <PinApproval
        open={recheckOpen}
        summary={{
          amount: "Gift check",
          caption: "Check which gift accounts this wallet already used",
          rows: [{ label: "Network", value: "Sepolia" }],
          notes: [
            "Before a new gift, PAWS reads its gift accounts on chain so none is ever reused (needed once after creating or restoring a wallet).",
            "Nothing is sent or signed.",
          ],
        }}
        onApprove={async (pin, onStep) => {
          if (!owner) return;
          onStep("Checking your gift accounts on chain…");
          await recoverGifts(owner.walletId, pin);
          setRecheckOpen(false);
          void handlePrepare();
        }}
        onCancel={() => setRecheckOpen(false)}
      />
    </div>
  );
}
