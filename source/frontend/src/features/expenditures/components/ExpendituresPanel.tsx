// @pipeline ui
/**
 * Expenditures (side menu): what you spent on, per spending bucket, in the style of a phone's Screen Time.
 * Pick Week, Month or Year (and step back through earlier ones); each bar is a day or month, stacked by
 * bucket. Tap a bar to see just that day or month. Below, the buckets ranked; a bucket's payment count opens
 * its transactions here, in this frame. Figures come from Rust (features/buckets getSpendingByCategory): only
 * confirmed, categorised ETH sends count. Opened from Transaction history (its "Expenditures" button).
 */
import { useEffect, useMemo, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { BucketIcon, getSpendingByCategory, listBucketTransactions, listBuckets } from "@/features/buckets";
import { SEPOLIA, TxList } from "@/features/history";
import { useCurrentAccount } from "@/features/wallet";
import { ethSpend, formatEth, mergeSpend, PERIODS, rangeLabel, slotsFor, sumWei, type BucketSpend, type PeriodKind } from "../periods";
import { sampleSpend } from "../sample";
import { PieChart3D } from "./PieChart3D";
import styles from "./ExpendituresPanel.module.css";

/** One colour per bucket, in the bucket list's order (custom buckets cycle). */
const COLORS = ["#e07a5f", "#3d85c6", "#81b29a", "#e9c46a", "#9b72cf", "#f4a261", "#5fb3b3", "#8d99ae"];

/** A bucket opened from its payment count: its name and the hashes of its transactions in the shown range. */
type OpenBucket = { name: string; hashes: Set<string> | null; error: string };

export function ExpendituresPanel({ onBack, backLabel = "Back to home" }: { onBack: () => void; backLabel?: string }) {
  const { isMock, account } = useCurrentAccount();
  const address = isMock || !isTauri() ? null : (account?.address ?? null);
  const [kind, setKind] = useState<PeriodKind>("week");
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [loaded, setPerSlot] = useState<BucketSpend[][] | null>(null);
  const [error, setError] = useState("");
  const [testData, setTestData] = useState(false);
  const [view, setView] = useState<"bars" | "pie">("bars");
  const [bucket, setBucket] = useState<OpenBucket | null>(null);

  const slots = useMemo(() => slotsFor(kind, offset), [kind, offset]);
  // After a period change the old bars are still held for one render; they only count when they fit the new slots.
  const sampleOn = testData || !address;
  const sample = useMemo(() => sampleSpend(slots), [slots]);
  const perSlot = sampleOn ? sample : loaded && loaded.length === slots.length ? loaded : null;

  useEffect(() => {
    listBuckets(true)
      .then((b) => setOrder(b.map((x) => x.id)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    setPicked(null);
    setPerSlot(null);
    setError("");
    if (!address || testData) return;
    let active = true;
    Promise.all(slots.map((s) => getSpendingByCategory(SEPOLIA, address, { fromMs: s.fromMs, toMs: s.toMs }).then(ethSpend))).then(
      (rows) => active && setPerSlot(rows),
      (e: unknown) => active && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      active = false;
    };
  }, [address, slots, testData]);

  // Colours follow the bucket list's order; without it (test data in the preview) the order the buckets first appear.
  const colorIds = order.length > 0 ? order : [...new Set((perSlot ?? []).flat().map((r) => r.bucketId))];
  const colorOf = (bucketId: string) => COLORS[Math.max(0, colorIds.indexOf(bucketId)) % COLORS.length]!;
  const totals = perSlot?.map(sumWei) ?? [];
  const max = totals.reduce((m, t) => (t > m ? t : m), 0n);
  const shownRows = perSlot ? (picked === null ? mergeSpend(perSlot) : mergeSpend([perSlot[picked] ?? []])) : [];
  const shownTotal = sumWei(shownRows);
  const top = shownRows[0]?.wei ?? 0n;
  const average = perSlot && picked === null && perSlot.length > 0 ? sumWei(perSlot.flat()) / BigInt(perSlot.length) : null;
  const caption = picked !== null ? (slots[picked]?.title ?? "") : kind === "year" ? "Monthly average" : "Daily average";

  function openBucket(bucketId: string, name: string) {
    const range = picked !== null ? slots[picked] : { fromMs: slots[0]?.fromMs, toMs: slots[slots.length - 1]?.toMs };
    setBucket({ name, hashes: address ? null : new Set(), error: "" });
    if (!address || !range) return;
    // shortcut: first 200 payments of the bucket in this range (the command's page limit); page further if buckets grow.
    listBucketTransactions(SEPOLIA, address, bucketId, { fromMs: range.fromMs, toMs: range.toMs }, { limit: 200, offset: 0 }).then(
      (txs) => setBucket((b) => b && { ...b, hashes: new Set(txs.map((t) => t.txHash.toLowerCase())) }),
      (e: unknown) => setBucket((b) => b && { ...b, hashes: new Set(), error: e instanceof Error ? e.message : String(e) }),
    );
  }

  if (bucket) {
    const { hashes } = bucket;
    return (
      <Panel variant="menu" className={styles.panel} aria-label={`Expenditures: ${bucket.name}`}>
        <div className={styles.header}>
          <button type="button" className={styles.back} onClick={() => setBucket(null)} aria-label="Back to expenditures">
            <Icon name="back" size={24} strokeWidth={2.2} />
          </button>
          <h1 className={styles.title}>{bucket.name}</h1>
        </div>
        {bucket.error ? (
          <p className={styles.empty}>Couldn't load this bucket: {bucket.error}</p>
        ) : !hashes ? (
          <p className={styles.empty}>Loading…</p>
        ) : (
          <TxList filter={(t) => hashes.has(t.txHash.toLowerCase())} emptyText={sampleOn ? "Test data has no transactions." : "No payments in this bucket here."} />
        )}
      </Panel>
    );
  }

  return (
    <Panel variant="menu" className={styles.panel} aria-label="Expenditures">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label={backLabel}>
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>Expenditures</h1>
      </div>

      <div className={styles.segments} role="tablist" aria-label="Time period">
        {PERIODS.map((p) => (
          <button key={p.kind} type="button" role="tab" aria-selected={kind === p.kind} className={styles.segment} onClick={() => (setKind(p.kind), setOffset(0))}>
            {p.label}
          </button>
        ))}
      </div>

      <div className={styles.range}>
        <button type="button" className={styles.step} aria-label="Earlier" onClick={() => setOffset((o) => o + 1)}>
          <Icon name="chevronRight" size={18} strokeWidth={2.4} className={styles.flip} />
        </button>
        <span>{rangeLabel(kind, slots)}</span>
        <button type="button" className={styles.step} aria-label="Later" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - 1))}>
          <Icon name="chevronRight" size={18} strokeWidth={2.4} />
        </button>
      </div>

      <div className={styles.testRow}>
        <button type="button" className={styles.testToggle} aria-pressed={sampleOn} disabled={!address} onClick={() => setTestData((t) => !t)}>
          Test data {sampleOn ? "on" : "off"}
        </button>
        {sampleOn && <span className={styles.caption}>Made-up numbers, not your spending.</span>}
      </div>

      <div className={styles.scroll}>
        {error ? (
          <p className={styles.empty}>Couldn't load your spending: {error}</p>
        ) : !perSlot ? (
          <p className={styles.empty}>Loading…</p>
        ) : (
          <>
            <div className={styles.summaryRow}>
              <div className={styles.summary}>
                <span className={styles.caption}>{caption}</span>
                <strong className={styles.total}>{formatEth(picked === null ? (average ?? 0n) : shownTotal)} ETH</strong>
                {picked === null && <span className={styles.caption}>{formatEth(shownTotal)} ETH in total</span>}
              </div>

              <div className={styles.views} role="tablist" aria-label="Chart type">
                {(["bars", "pie"] as const).map((v) => (
                  <button key={v} type="button" role="tab" aria-selected={view === v} className={styles.view} onClick={() => setView(v)}>
                    {v === "bars" ? "Bar graph" : "Pie chart"}
                  </button>
                ))}
              </div>
            </div>

            {view === "bars" && (
            <div className={styles.chart} role="group" aria-label="Spending per bar">
              {slots.map((s, i) => {
                const rows = perSlot[i] ?? [];
                const height = max === 0n ? 0 : Number((totals[i]! * 1000n) / max) / 10;
                return (
                  <button
                    key={s.fromMs}
                    type="button"
                    className={styles.column}
                    aria-pressed={picked === i}
                    aria-label={`${s.title}: ${formatEth(totals[i]!)} ETH`}
                    onClick={() => setPicked(picked === i ? null : i)}
                  >
                    <span className={styles.bar} style={{ height: `${height}%` }} data-dim={picked !== null && picked !== i}>
                      {rows.map((r) => (
                        <span key={r.bucketId} style={{ flexGrow: Number(r.wei / 1_000_000_000n) || 1, background: colorOf(r.bucketId) }} />
                      ))}
                    </span>
                    <span className={styles.tick}>{s.label}</span>
                  </button>
                );
              })}
            </div>
            )}

            {view === "pie" && <PieChart3D rows={shownRows} colorOf={colorOf} />}

            {shownRows.length === 0 ? (
              <p className={styles.empty}>No categorised spending here. Pick a bucket when you approve a payment.</p>
            ) : (
              <ul className={styles.list}>
                {shownRows.map((r) => (
                  <li key={r.bucketId} className={styles.item}>
                    <span className={styles.glyph}>
                      <BucketIcon icon={r.icon} />
                    </span>
                    <span className={styles.itemBody}>
                      <span className={styles.itemHead}>
                        <span>{r.name}</span>
                        <span>{formatEth(r.wei)} ETH</span>
                      </span>
                      <span className={styles.track}>
                        <span className={styles.fill} style={{ width: `${top === 0n ? 0 : Number((r.wei * 1000n) / top) / 10}%`, background: colorOf(r.bucketId) }} />
                      </span>
                      <button type="button" className={styles.count} onClick={() => openBucket(r.bucketId, r.name)} aria-label={`Show the ${r.name} payments`}>
                        {r.count} {r.count === 1 ? "payment" : "payments"}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
