/**
 * Figma "Transaction history": All / By you / By Mittens / Scheduled tabs, transactions grouped by
 * day, with failed / pending / dropped / replaced tags. Clicking a row shows its on-chain details
 * (the tracked_transactions fields). Real data for the selected account on Sepolia (features/history/api.ts);
 * empty in the browser preview.
 */
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { shortenAddress } from "@/components/AddressChip";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon, type IconName } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { chainLogo, chainName, explorerTxUrl } from "@/lib/chains";
import { copyText } from "@/lib/clipboard";
import { onNotificationsChanged } from "@/lib/backendEvents";
import { openExternal } from "@/lib/opener";
import { square } from "@/lib/scale";
import { useCurrentAccount } from "@/features/wallet";
import {
  isRecentPending,
  isUnverifiedAtomicSwap,
  listHistory,
  refreshPendingRow,
  SEPOLIA,
  type TxDetails,
  type TxInitiator,
  type TxRecord,
} from "../api";
import styles from "./TransactionHistoryPanel.module.css";

const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

type Tab = "all" | "you" | "mittens" | "scheduled";

const tabs: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "you", label: "By you" },
  { id: "mittens", label: "By Mittens" },
  { id: "scheduled", label: "Scheduled" },
];

const subtitle: Record<TxInitiator, string> = { you: "By you", mittens: "By Mittens", scheduled: "Past scheduled", received: "Received" };
const kindIcon: Record<TxDetails["kind"], IconName> = { send: "arrowUpRight", swap: "swap", approve: "check", receive: "arrowDownLeft" };

/** Rows without saved details (scheduled payments, or a details save that failed) show only what the chain row has. */
function titleOf(d: TxDetails | null): string {
  if (!d) return "Transaction";
  if (d.kind === "receive") return `Received from ${shortenAddress(d.recipient)}`;
  if (d.kind === "send") return `Sent to ${shortenAddress(d.recipient)}`;
  if (d.kind === "swap") return d.received ? `Swapped ${d.token} for ${d.received.token}` : `Swapped ${d.token}`;
  return `Approved ${d.token} for a swap`;
}

/** Amounts are shown exactly as saved (decimal strings). An approval moves nothing, so no sign. */
const amountOf = (d: TxDetails) => `${d.kind === "approve" ? "" : d.kind === "receive" ? "+" : "−"}${d.amount} ${d.token}`;

/** Failed / pending / dropped / replaced tag; none for a successful transaction. */
function statusTag(t: TxRecord): { label: string; tone: "bad" | "wait" | "muted" } | null {
  if (t.receiptStatus === 0) return { label: "Failed", tone: "bad" };
  if (t.status === "pending" || t.status === "unknown") return { label: "Pending", tone: "wait" };
  if (t.status === "dropped") return { label: "Dropped", tone: "muted" };
  if (t.status === "replaced") return { label: "Replaced", tone: "muted" };
  if (t.details?.atomicSwap && !t.details.received) return { label: "Output unverified", tone: "wait" };
  return null;
}

function statusText(t: TxRecord): string {
  if (t.receiptStatus === 0) return "Failed (reverted)";
  if (t.receiptStatus === 1 && t.details?.atomicSwap && !t.details.received) return "Included. Swap output unverified.";
  return { unknown: "Unknown", pending: "Pending", included: "Included", finalized: "Confirmed", dropped: "Dropped", replaced: "Replaced by a newer transaction" }[t.status];
}

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString("en-GB", d.getFullYear() === today.getFullYear() ? { day: "numeric", month: "long" } : { day: "numeric", month: "long", year: "numeric" });
}

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase();

interface TransactionHistoryPanelProps {
  onBack: () => void;
  /** Shows the "Expenditures" button in the filter row; the page opens the expenditures view in place. */
  onOpenExpenditures?: () => void;
}

export function TransactionHistoryPanel({ onBack, onOpenExpenditures }: TransactionHistoryPanelProps) {
  const [tab, setTab] = useState<Tab>("all");

  return (
    <Panel variant="menu" className={styles.panel} aria-label="Transaction history">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>Transaction history</h1>
      </div>

      <div className={styles.filterRow}>
        {PHONE ? (
          // Phone: four tabs don't fit the width, so the filter is one dropdown showing the active choice.
          <label className={styles.filter}>
            <span>Show</span>
            <select value={tab} onChange={(e) => setTab(tabs.find((t) => t.id === e.target.value)?.id ?? "all")}>
              {tabs.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className={styles.tabs} role="tablist" aria-label="Filter transactions">
            {tabs.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={styles.tab} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        )}
        {onOpenExpenditures && (
          <button type="button" className={styles.expenditures} onClick={onOpenExpenditures}>
            Expenditures
          </button>
        )}
      </div>

      <TxList filter={(t) => tab === "all" || t.details?.initiator === tab} tabpanel={!PHONE} />
    </Panel>
  );
}

interface TxListProps {
  /** Which of the account's transactions to show; all of them when omitted. */
  filter?: (t: TxRecord) => boolean;
  emptyText?: string;
  tabpanel?: boolean;
}

/**
 * The selected account's transactions on Sepolia, grouped by day, each opening its on-chain details.
 * Shared by Transaction history, a contact's page (Address book) and a bucket (Expenditures).
 */
export function TxList({ filter, emptyText = "No transactions here yet.", tabpanel = false }: TxListProps) {
  const [searchParams] = useSearchParams();
  const targetTx = searchParams.get("tx")?.toLowerCase() ?? null;
  const [openHash, setOpenHash] = useState<string | null>(null);
  const { isMock, account } = useCurrentAccount();
  const address = isMock ? null : (account?.address ?? null);
  const [rows, setRows] = useState<TxRecord[]>([]);
  const [checkingHashes, setCheckingHashes] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows([]);
    setCheckingHashes(new Set());
    setError(null);
    if (!address) return;
    let active = true;
    const refresh = () => {
      listHistory(SEPOLIA, address).then(
        (r) => {
          if (!active) return;
          setRows(r);
          if (targetTx) {
            const idx = r.findIndex((row) => row.txHash.toLowerCase() === targetTx);
            if (idx >= 0) {
              const hit = r[idx]!;
              setOpenHash(`${hit.txHash}-${hit.details?.kind ?? "tx"}-${idx}`);
            }
          }
          const cutoff = Date.now() - 24 * 60 * 60 * 1000;
          const swaps = r.filter(isUnverifiedAtomicSwap).slice(0, 3);
          const pending = r.filter((row) => isRecentPending(row, cutoff));
          const toCheck = [...swaps, ...pending];
          if (toCheck.length === 0) return;
          setCheckingHashes(new Set(toCheck.map((row) => row.txHash)));
          for (const row of toCheck) {
            void refreshPendingRow(SEPOLIA, row).then((updated) => {
              if (!active) return;
              setCheckingHashes((prev) => {
                if (!prev.has(row.txHash)) return prev;
                const next = new Set(prev);
                next.delete(row.txHash);
                return next;
              });
              if (updated) {
                setRows((prev) => prev.map((x) => (x.txHash === row.txHash ? updated : x)));
              }
            });
          }
        },
        (e: unknown) => active && setError(e instanceof Error ? e.message : String(e)),
      );
    };
    refresh();
    const stop = onNotificationsChanged(() => {
      if (active) refresh();
    });
    return () => {
      active = false;
      stop();
    };
  }, [address]);

  const shown = [...rows].sort((a, b) => b.createdAt - a.createdAt).filter((t) => !filter || filter(t));
  const groups: { label: string; items: TxRecord[] }[] = [];
  for (const t of shown) {
    const label = dayLabel(t.createdAt);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(t);
    else groups.push({ label, items: [t] });
  }

  return (
    <div className={styles.scroll} role={tabpanel ? "tabpanel" : undefined}>
      {error ? <p className={styles.empty}>Couldn't load your transactions: {error}</p> : groups.length === 0 && <p className={styles.empty}>{emptyText}</p>}
      {groups.map((g) => (
        <section key={g.label} className={styles.group}>
          <h2 className={styles.day}>{g.label}</h2>
          <ul className={styles.list}>
            {g.items.map((t, idx) => {
              const rowKey = `${t.txHash}-${t.details?.kind ?? "tx"}-${idx}`;
              return (
                <TxRow
                  key={rowKey}
                  tx={t}
                  checking={checkingHashes.has(t.txHash)}
                  open={openHash === rowKey}
                  onToggle={() => setOpenHash(openHash === rowKey ? null : rowKey)}
                />
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function TxRow({ tx, checking, open, onToggle }: { tx: TxRecord; checking: boolean; open: boolean; onToggle: () => void }) {
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const tag = statusTag(tx);
  const logo = chainLogo(tx.chainId);
  const d = tx.details;
  const explorerUrl = explorerTxUrl(tx.chainId, tx.txHash);

  async function openExplorer() {
    if (!explorerUrl) return;
    const r = await openExternal(explorerUrl);
    setLinkNote(r === "copied" ? "Link copied: paste it in your browser." : r === "failed" ? "Couldn't open the link." : null);
  }
  return (
    <li className={styles.card} data-open={open}>
      <button type="button" className={styles.row} onClick={onToggle} aria-expanded={open}>
        <span className={styles.icon} data-kind={d?.kind} aria-hidden="true">
          <Icon name={d ? kindIcon[d.kind] : "arrowUpRight"} size={18} strokeWidth={2} />
        </span>
        <span className={styles.text}>
          <span className={styles.rowTitle}>{titleOf(d)}</span>
          <span className={styles.subtitle} data-initiator={d?.initiator}>
            {d ? subtitle[d.initiator] : "Details not saved"}
          </span>
        </span>
        <span className={styles.tag}>
          {tag && (
            <span className={styles.tagText} data-tone={tag.tone}>
              {checking ? (
                <span className={styles.spinner} aria-hidden="true" />
              ) : (
                tag.tone === "bad" && <Icon name="close" size={13} strokeWidth={2.6} />
              )}
              {tag.label}
            </span>
          )}
        </span>
        <span className={styles.right}>
          {d && (
            <span className={styles.amount} data-kind={d.kind} data-muted={tag !== null && tag.tone !== "wait"}>
              {amountOf(d)}
            </span>
          )}
          <span className={styles.time}>{timeOf(tx.createdAt)}</span>
        </span>
      </button>

      {open && (
        <dl className={styles.details}>
          <div>
            <dt>Status</dt>
            <dd>{statusText(tx)}</dd>
          </div>
          {d && (
            <div>
              <dt>{d.kind === "approve" ? "Spender" : d.kind === "swap" ? "Received by" : d.kind === "receive" ? "From" : "To"}</dt>
              <dd className={styles.mono}>{shortenAddress(d.recipient)}</dd>
            </div>
          )}
          {d?.received && (
            <div>
              <dt>Quoted to receive</dt>
              <dd>
                {d.received.amount} {d.received.token}
              </dd>
            </div>
          )}
          <div>
            <dt>Network</dt>
            <dd className={styles.network}>
              {logo && <img src={logo} alt="" style={square(16)} draggable={false} />}
              {chainName(tx.chainId)}
            </dd>
          </div>
          <div>
            <dt>Transaction hash</dt>
            <dd className={styles.hash}>
              <span className={styles.mono}>{shortenAddress(tx.txHash, 10, 8)}</span>
              <CopyHash hash={tx.txHash} />
            </dd>
          </div>
          <div>
            <dt>Block</dt>
            <dd className={styles.mono}>{tx.blockNumber ?? "Not included"}</dd>
          </div>
          <div>
            <dt>Nonce</dt>
            <dd className={styles.mono}>{tx.nonce}</dd>
          </div>
          <div>
            <dt>Account</dt>
            <dd className={styles.mono}>{shortenAddress(tx.accountAddress)}</dd>
          </div>
          {explorerUrl && (
            <div className={styles.explorerRow}>
              <button type="button" className={styles.explorerLink} onClick={() => void openExplorer()}>
                View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
              </button>
              {linkNote && <span className={styles.linkNote}>{linkNote}</span>}
            </div>
          )}
        </dl>
      )}
    </li>
  );
}

function CopyHash({ hash }: { hash: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <>
      <button type="button" className={styles.copy} aria-label="Copy transaction hash" onClick={async () => (await copyText(hash)) && setCopied(true)}>
        <Icon name="copy" size={14} strokeWidth={1.8} />
      </button>
      {copied && <CopiedTag />}
    </>
  );
}
