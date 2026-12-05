import { useCallback, useEffect, useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { PinApproval, approveSend } from "@/features/actions";
import { call, reviewSend, type SendPreview, type SigningReview } from "@/lib/backend";
import { copyText } from "@/lib/clipboard";
import { getAgentStatus, type AgentAccountStatus } from "../api";
import type { ScheduleOwner } from "./NewScheduleForm";
import styles from "./AgentAccountCard.module.css";

function formatEthBalance(wei: string): string {
  try {
    const v = BigInt(wei);
    if (v <= 0n) return "0 ETH";
    const whole = v / 1_000_000_000_000_000_000n;
    const frac = (v % 1_000_000_000_000_000_000n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
    return `${whole}${frac ? `.${frac}` : ""} ETH`;
  } catch {
    return "0 ETH";
  }
}

export function AgentAccountCard({ owner }: { owner: ScheduleOwner | null }) {
  const [status, setStatus] = useState<AgentAccountStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [topUpOpen, setTopUpOpen] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState("0.01");
  const [preparing, setPreparing] = useState(false);
  const [topUpError, setTopUpError] = useState<string | null>(null);
  const [pendingSend, setPendingSend] = useState<{ preview: SendPreview; review: SigningReview } | null>(null);

  const load = useCallback(async () => {
    if (!owner) {
      setStatus(null);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setStatus(await getAgentStatus(owner.walletId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [owner]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCopy() {
    if (!status) return;
    if (await copyText(status.address)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  }

  async function handlePrepareTopUp() {
    if (!owner || !status || preparing) return;
    const amt = topUpAmount.trim();
    if (!/^\d+(\.\d{1,18})?$/.test(amt) || Number(amt) <= 0) {
      setTopUpError("Enter a valid ETH amount greater than 0.");
      return;
    }
    setPreparing(true);
    setTopUpError(null);
    try {
      const preview = await call<SendPreview>("send.prepare", {
        wallet: owner.walletId,
        from: owner.from,
        to: status.address,
        amount: amt,
      });
      const review = await reviewSend(owner.walletId, preview.id, {
        recipient: { value: status.address, source: "Send screen" },
        amount: { value: amt, source: "Send screen" },
        token: { value: "ETH", source: "Send screen" },
      });
      setPendingSend({ preview, review });
      setTopUpOpen(false);
    } catch (e) {
      setTopUpError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreparing(false);
    }
  }

  async function handleApproveTopUp(pin: string, onStep: (s: string) => void) {
    if (!owner || !pendingSend) return;
    await approveSend(owner.walletId, pendingSend.preview, pin, onStep, "you", pendingSend.review.digest);
    setPendingSend(null);
    void load();
  }

  if (!owner) return null;

  return (
    <div className={styles.card} aria-label="Agent account">
      <div className={styles.topRow}>
        <div className={styles.titleGroup}>
          <span className={styles.title}>Agent account</span>
          {status && (
            <span className={styles.badge} data-enabled={status.enabled}>
              {status.enabled ? "Enabled" : "Not enabled"}
            </span>
          )}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.refreshBtn} onClick={() => void load()} disabled={loading} aria-label="Refresh agent account">
            {loading ? "Refreshing…" : "Refresh"}
          </button>
          <button type="button" className={styles.topUpBtn} onClick={() => { setTopUpError(null); setTopUpOpen(true); }} disabled={!status}>
            Top up
          </button>
        </div>
      </div>

      {error ? (
        <p className={styles.error}>{error}</p>
      ) : status ? (
        <div className={styles.details}>
          <div className={styles.detailItem}>
            <span className={styles.label}>Balance</span>
            <span className={styles.balance}>{formatEthBalance(status.balanceWei)}</span>
          </div>
          <div className={styles.detailItem}>
            <span className={styles.label}>Address</span>
            <span className={styles.addressRow}>
              <span className={styles.address} title={status.address}>
                {shortenAddress(status.address)}
              </span>
              <button type="button" className={styles.copyBtn} onClick={() => void handleCopy()} aria-label="Copy agent address">
                <Icon name="copy" size={16} />
              </button>
              {copied && <CopiedTag />}
            </span>
          </div>
        </div>
      ) : (
        <p className={styles.muted}>{loading ? "Loading agent account…" : "Unlock your wallet to view agent account details."}</p>
      )}

      <Modal
        open={topUpOpen}
        onClose={() => !preparing && setTopUpOpen(false)}
        title="Top up Agent account"
        description={status ? `Send Sepolia ETH from your main account to ${status.address}.` : ""}
      >
        <div className={styles.presets}>
          {["0.005", "0.01", "0.05"].map((p) => (
            <button key={p} type="button" className={styles.presetBtn} data-active={topUpAmount === p} onClick={() => setTopUpAmount(p)}>
              {p} ETH
            </button>
          ))}
        </div>
        <label className={styles.inputLabel}>
          Amount (ETH)
          <input className={styles.input} type="text" inputMode="decimal" value={topUpAmount} onChange={(e) => setTopUpAmount(e.target.value)} placeholder="0.01" />
        </label>
        {topUpError && <p className={styles.error}>{topUpError}</p>}
        <div className={styles.modalActions}>
          <button type="button" className={styles.cancelBtn} onClick={() => setTopUpOpen(false)} disabled={preparing}>
            Cancel
          </button>
          <button type="button" className={styles.primaryBtn} onClick={() => void handlePrepareTopUp()} disabled={preparing}>
            {preparing ? "Preparing…" : "Continue"}
          </button>
        </div>
      </Modal>

      <PinApproval
        size="md"
        open={pendingSend !== null}
        review={pendingSend?.review ?? null}
        notes={["Funding your Agent account from your Main account."]}
        onApprove={handleApproveTopUp}
        onCancel={() => setPendingSend(null)}
      />
    </div>
  );
}
