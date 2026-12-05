/**
 * Figma "Scheduled payments" list (side menu → Scheduled payments), with the account's real schedules.
 *
 * Upcoming: each schedule with its next payment, amount and a Revoke menu: "Pause autopay" (or
 * "Resume autopay") and "Cancel autopay"; cancelling asks "Revoke <name>?" first (RevokeDialog,
 * owned by the page). There is no Edit: a schedule's limits were approved with the PIN, so a change
 * is a new schedule (cancel this one, add a new one). Past payments: what already ran, or didn't.
 *
 * Pause / resume go to the backend through schedulesStore, which then reloads the list. Resuming needs the
 * wallet's PIN: it restarts payments without a new review (SG-09).
 */
import { useCallback, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { PinApproval } from "@/features/actions";
import { useDismiss } from "@/hooks/useDismiss";
import { useSchedulesStore } from "@/store/schedulesStore";
import type { PastPayment, ScheduledPayment } from "../model";
import styles from "./SchedulesPanel.module.css";

// Phone: the new-payment form sits under the list (mobile/pages.tsx).
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

interface SchedulesPanelProps {
  payments: ScheduledPayment[];
  past: PastPayment[];
  loading: boolean;
  error: string | null;
  className?: string;
  /** Shows the back arrow and the "Scheduled payments" heading; the desktop page draws its own above the cards. */
  onBack?: () => void;
  /** "Cancel autopay": the page asks "Revoke <name>?" before cancelling it. */
  onRevoke: (id: string) => void;
  /** Emergency freeze: calls `grants.freeze` to invalidate all schedule grants on-chain. */
  onFreezeAll?: (() => void) | undefined;
}

const OUTCOME: Record<PastPayment["outcome"], { text: string; icon: "check" | "close" | null; className: string }> = {
  completed: { text: "Completed", icon: "check", className: styles.completed ?? "" },
  sending: { text: "Sending", icon: null, className: styles.sending ?? "" },
  not_sent: { text: "Not sent", icon: "close", className: styles.notSent ?? "" },
};

export function SchedulesPanel({ payments, past, loading, error, className, onBack, onRevoke, onFreezeAll }: SchedulesPanelProps) {
  return (
    <Panel variant="menu" className={`${styles.panel} ${className ?? ""}`} aria-label="Upcoming and past payments">
      {onBack && <SchedulesHeader onBack={onBack} onFreezeAll={onFreezeAll} />}

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <section aria-labelledby="upcoming-title" className={styles.section}>
        <h2 id="upcoming-title" className={styles.sectionTitle}>
          Upcoming
        </h2>
        {payments.length === 0 ? (
          <p className={styles.empty}>{loading ? "Loading…" : `No scheduled payments. Add one ${PHONE ? "below" : "above"}, or ask Mittens.`}</p>
        ) : (
          <ul className={styles.list}>
            {payments.map((p) => (
              <li key={p.id}>
                <UpcomingRow payment={p} onRevoke={onRevoke} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="past-title" className={styles.section}>
        <h2 id="past-title" className={styles.sectionTitle}>
          Past payments
        </h2>
        {past.length === 0 ? (
          <p className={styles.empty}>No payments have run yet.</p>
        ) : (
          <ul className={styles.list}>
            {past.map((p) => {
              const o = OUTCOME[p.outcome];
              return (
                <li key={p.id} className={styles.row}>
                  <span className={styles.nameBlock}>
                    <span className={styles.name}>{p.title}</span>
                    <span className={styles.sub}>{p.reason ? `${p.date} · ${p.reason}` : p.date}</span>
                  </span>
                  <span className={o.className}>
                    {o.icon && <Icon name={o.icon} size={16} strokeWidth={2.4} />} {o.text}
                  </span>
                  <span className={styles.pastAmount}>
                    {p.amount} {p.token}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </Panel>
  );
}

/** Back arrow, "Scheduled payments" and the emergency "Freeze all". */
export function SchedulesHeader({ onBack, onFreezeAll }: { onBack: () => void; onFreezeAll?: (() => void) | undefined }) {
  return (
    <div className={styles.header}>
      <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
        <Icon name="back" size={24} strokeWidth={2.2} />
      </button>
      <h1 id="schedules-title" className={styles.title}>
        Scheduled payments
      </h1>
      {onFreezeAll && (
        <button type="button" className={styles.freezeButton} onClick={onFreezeAll} title="Freeze all scheduled grants on-chain">
          Freeze all
        </button>
      )}
    </div>
  );
}

/** "Rent · Next: 1 Dec, 09:00 · every month to 0x12ab…cdef · 0.01 ETH · Revoke". */
function UpcomingRow({ payment: p, onRevoke }: { payment: ScheduledPayment; onRevoke: (id: string) => void }) {
  const pause = useSchedulesStore((s) => s.pause);
  const resume = useSchedulesStore((s) => s.resume);
  const [menuOpen, setMenuOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useDismiss(menuRef, menuOpen, useCallback(() => setMenuOpen(false), []));

  const sub = p.blocked ? `Stopped: ${p.blocked}` : p.paused ? "Autopay paused" : `Next: ${p.nextLabel}`;
  return (
    <div className={`${styles.row} ${p.paused || p.blocked ? styles.paused : ""}`} aria-label={p.title}>
      <span className={styles.nameBlock}>
        <span className={styles.name}>
          {p.title}
          {p.paused && <span className={styles.pausedTag}>Paused</span>}
          {p.blocked && <span className={styles.pausedTag}>Stopped</span>}
        </span>
        <span className={styles.sub}>{sub}</span>
        <span className={styles.sub}>{p.recurrence}</span>
      </span>

      <span className={styles.amount}>
        {p.amount} {p.token}
      </span>

      <span className={styles.actions}>
        <div className={styles.menuWrap} ref={menuRef}>
          <button type="button" className={styles.revoke} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)} aria-label={`Revoke ${p.title}`}>
            Revoke
          </button>
          {menuOpen && (
            <div role="menu" className={styles.menu}>
              {!p.blocked && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    if (p.paused) setResuming(true);
                    else void pause(p.id);
                  }}
                >
                  {p.paused ? "Resume autopay" : "Pause autopay"}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className={styles.danger}
                onClick={() => {
                  setMenuOpen(false);
                  onRevoke(p.id);
                }}
              >
                Cancel autopay
              </button>
            </div>
          )}
        </div>
      </span>
      <PinApproval
        open={resuming}
        lines={[`Resume ${p.title}`, `${p.amount} ${p.token}, ${p.recurrence}`]}
        onApprove={async (pin) => {
          await resume(p.id, pin);
          setResuming(false);
        }}
        onCancel={() => setResuming(false)}
      />
    </div>
  );
}
