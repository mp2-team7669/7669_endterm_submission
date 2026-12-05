import { useEffect, useState } from "react";
import { Icon } from "@/components/Icon";
import { useCurrentAccount } from "@/features/wallet";
import { getSpendingByCategory, getSpendingSummary, listBucketTransactions, listBuckets, type Bucket, type BucketTransaction, type CategoryTotal, type SpendingSummary } from "../api";

const CHAIN = "eip155:11155111"; // Sepolia, the only network for now
const card = { border: "1px solid var(--paws-border)", borderRadius: 12, background: "var(--paws-surface-strong)", color: "var(--paws-text)", font: "inherit" } as const;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Phone: what this account spent per category (confirmed sends only), and the transactions behind each. */
export function SpendingPanel({ onBack }: { onBack: () => void }) {
  const { isMock, account } = useCurrentAccount();
  const address = isMock ? null : (account?.address ?? null);
  const [data, setData] = useState<{ summary: SpendingSummary; categories: CategoryTotal[]; buckets: Bucket[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [txs, setTxs] = useState<BucketTransaction[] | null>(null);

  useEffect(() => {
    if (!address) return;
    let live = true;
    Promise.all([getSpendingSummary(CHAIN, address), getSpendingByCategory(CHAIN, address), listBuckets()]).then(
      ([summary, categories, buckets]) => live && setData({ summary, categories, buckets }),
      (e: unknown) => live && setError(msg(e)),
    );
    return () => {
      live = false;
    };
  }, [address]);

  useEffect(() => {
    setTxs(null);
    if (!address || !open) return;
    let live = true;
    listBucketTransactions(CHAIN, address, open, {}, { limit: 50, offset: 0 }).then(
      (t) => live && setTxs(t),
      (e: unknown) => live && setError(msg(e)),
    );
    return () => {
      live = false;
    };
  }, [address, open]);

  return (
    <div style={{ display: "grid", gap: 16, fontFamily: "var(--paws-font)", color: "var(--paws-text)" }}>
      <header style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button type="button" onClick={onBack} aria-label="Back to menu" style={{ display: "grid", placeItems: "center", width: 44, height: 44, padding: 0, border: 0, borderRadius: 8, background: "transparent", color: "inherit" }}>
          <Icon name="back" size={24} strokeWidth={2} />
        </button>
        <h1 style={{ margin: 0, font: "700 24px/30px var(--paws-font)" }}>Spending</h1>
      </header>
      {!address && <p style={{ color: "var(--paws-muted)" }}>Open a wallet to see its spending.</p>}
      {error && <p role="alert" style={{ color: "var(--paws-danger)" }}>{error}</p>}
      {address && !data && !error && <p style={{ color: "var(--paws-muted)" }}>Loading…</p>}
      {data && (
        <>
          <section style={{ ...card, padding: 16, display: "grid", gap: 4 }}>
            <span style={{ color: "var(--paws-muted)", font: "500 14px/18px var(--paws-font)" }}>Confirmed spending, categorised</span>
            {data.summary.totals.length === 0 ? (
              <strong style={{ font: "700 28px/34px var(--paws-font)" }}>Nothing yet</strong>
            ) : (
              data.summary.totals.map((t) => (
                <strong key={t.token} style={{ font: "700 28px/34px var(--paws-font)" }}>
                  {t.total} {t.token}
                </strong>
              ))
            )}
            <span style={{ color: "var(--paws-muted)", font: "400 14px/18px var(--paws-font)" }}>
              {data.summary.successfulTransactions} confirmed {data.summary.successfulTransactions === 1 ? "send" : "sends"}
              {data.summary.unknownAmountTransactions > 0 ? `, ${data.summary.unknownAmountTransactions} without a recorded amount` : ""}
            </span>
          </section>
          <section style={{ display: "grid", gap: 8 }}>
            {data.buckets.map((b) => {
              const mine = data.categories.filter((c) => c.bucketId === b.id);
              const isOpen = open === b.id;
              return (
                <div key={b.id} style={{ ...card, overflow: "hidden" }}>
                  <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : b.id)} style={{ all: "unset", boxSizing: "border-box", width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "14px 16px", cursor: "pointer" }}>
                    <span style={{ font: "600 17px/22px var(--paws-font)" }}>{b.name}</span>
                    <span style={{ color: "var(--paws-muted)", font: "500 16px/20px var(--paws-font)" }}>{mine.length === 0 ? "—" : mine.map((c) => `${c.total} ${c.token}`).join(" · ")}</span>
                  </button>
                  {isOpen && (
                    <ul style={{ margin: 0, padding: "0 16px 12px", listStyle: "none", display: "grid", gap: 8 }}>
                      {txs === null && <li style={{ color: "var(--paws-muted)" }}>Loading…</li>}
                      {txs?.length === 0 && <li style={{ color: "var(--paws-muted)" }}>No transactions in this category.</li>}
                      {txs?.map((t) => (
                        <li key={t.txHash} style={{ display: "flex", justifyContent: "space-between", gap: 12, font: "400 15px/20px var(--paws-font)" }}>
                          <span>{t.amount ? `${t.amount} ${t.token ?? ""}` : "Amount not recorded"}</span>
                          <span style={{ color: t.countsAsSpending ? "var(--paws-success)" : "var(--paws-muted)" }}>{t.outcome}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
