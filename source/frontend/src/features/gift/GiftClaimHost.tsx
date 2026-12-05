// @pipeline sign
/**
 * App-wide host for OS-opened `paws://gift/v1#...` links (`gift://opened`, `gift://refused`,
 * and cold-start links parked in `gift_open_claims`).
 */
import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { useCurrentAccount, useHoldingsStore } from "@/features/wallet";
import type { ClaimOpened } from "@/lib/backend";
import { onGiftOpened, onGiftRefused } from "@/lib/backendEvents";
import { hasGiftBackend, listOpenClaims } from "./api";
import { ClaimCard } from "./ClaimCard";
import styles from "./gift.module.css";

function mergeClaim(queue: ClaimOpened[], next: ClaimOpened): ClaimOpened[] {
  const existing = queue.find((c) => c.claimId === next.claimId);
  if (existing) return queue;
  return [...queue, next];
}

export function GiftClaimHost() {
  const { isMock, account, currentWallet } = useCurrentAccount();
  const loadHoldings = useHoldingsStore((s) => s.load);
  const [queue, setQueue] = useState<ClaimOpened[]>([]);
  const [refusedReason, setRefusedReason] = useState<string | null>(null);

  useEffect(() => {
    if (!hasGiftBackend()) return;
    let active = true;
    void listOpenClaims()
      .then((claims) => {
        if (!active || claims.length === 0) return;
        setQueue((q) => claims.reduce(mergeClaim, q));
      })
      .catch(() => {});
    const stopOpened = onGiftOpened((claim) => setQueue((q) => mergeClaim(q, claim)));
    const stopRefused = onGiftRefused((reason) => setRefusedReason(reason));
    return () => {
      active = false;
      stopOpened();
      stopRefused();
    };
  }, []);

  const activeClaim = queue[0] ?? null;
  const walletId = !isMock && currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  const accounts = !isMock && currentWallet ? currentWallet.accounts : [];

  function dismissActive() {
    if (!activeClaim) return;
    setQueue((q) => q.filter((c) => c.claimId !== activeClaim.claimId));
  }

  return (
    <>
      <Modal open={activeClaim !== null} onClose={dismissActive} title="Claim gift" size="sm" showClose>
        {activeClaim && (
          <ClaimCard
            key={activeClaim.claimId}
            claim={activeClaim}
            walletId={walletId}
            accounts={accounts}
            defaultTo={account?.address}
            onSettled={() => {
              if (account?.address) void loadHoldings(account.address);
            }}
            onClose={dismissActive}
          />
        )}
      </Modal>
      <Modal open={refusedReason !== null} onClose={() => setRefusedReason(null)} title="Couldn't open gift link" size="sm">
        <div className={styles.card}>
          <p className={styles.error} role="alert">
            {refusedReason}
          </p>
          <button type="button" className={styles.primary} onClick={() => setRefusedReason(null)} autoFocus>
            OK
          </button>
        </div>
      </Modal>
    </>
  );
}
