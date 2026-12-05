/**
 * "New scheduled payment": add a scheduled ETH payment by hand. Two places use it:
 *   - the Scheduled payments screen (top left, `variant="panel"`), empty;
 *   - a Mittens reply in the chat (`variant="card"`), pre-filled with what the agent understood
 *     (`initial`, from formFromPrefill); what the user didn't say stays empty for them to fill.
 *
 * Recipient, amount, how often, the first payment's date and time, an optional number of payments
 * and an optional name. "Review" estimates today's fee (send.prepare; nothing is signed), builds the
 * exact create_schedule input (input.ts) and shows it in the PIN dialog: first payment, limits, fee
 * cap, worst case per payment and when the authorization ends. The PIN then authorizes the
 * schedule's limited signing key once; after that the app pays each occurrence without asking
 * again, within those limits. A locked wallet asks for its PIN first (MainLayout), then reviews.
 */
import { useState, type FormEvent } from "react";
import { formatUnits } from "@paws/core/chain";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { useAccountActions } from "@/components/MainLayout";
import { PinApproval } from "@/features/actions";
import type { SigningReview } from "@/lib/backend";
import { walletApi } from "@/features/wallet";
import { createSchedule, estimatePayment, reviewNewSchedule, type ScheduleView } from "../api";
import { buildScheduleInput, scheduledFees, formError, graceForRecurrence, localInputValue, parseEthWei, RECURRENCES, resolvedRecurrence, type CreateScheduleInput, type ScheduleForm } from "../input";
import styles from "./NewScheduleForm.module.css";

/** The real wallet and account the schedule pays from; null with demo wallets. */
export interface ScheduleOwner {
  walletId: string;
  from: string;
}

interface NewScheduleFormProps {
  owner: ScheduleOwner | null;
  className?: string;
  /** Starting values (the chat's pre-filled schedule). Default: an empty form. */
  initial?: ScheduleForm;
  /** A line above the fields, e.g. why a value from the chat couldn't be used. */
  notice?: string | null;
  /** "panel": the Scheduled payments screen. "card": inside a chat reply. */
  variant?: "panel" | "card";
  /** The schedule was created (PIN approved). */
  onCreated: (schedule: ScheduleView) => void;
  /** The schedule pays an attached invoice: create_schedule carries it for Rust's payee check (§2.2.10). */
  document?: { sessionId: string; docKey: string };
}

// Phone: the screen's form starts folded into its title, with the count and name under "More options".
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

const empty = (): ScheduleForm => ({ recipient: "", amount: "", recurrence: "monthly", customHours: "0", customMinutes: "5", start: localInputValue(new Date(Date.now() + 15 * 60_000)), times: "", label: "" });
const eth = (wei: bigint) => `${formatUnits(wei, 18)} ETH`;

/** What the schedule's grant can't show: how the app runs it. Shown under Rust's review. */
function scheduleNotes(input: CreateScheduleInput, warnings: string[]): string[] {
  const graceSec = Math.round(graceForRecurrence(input.recurrence) / 1000);
  const grace = graceSec >= 60 ? `${Math.round(graceSec / 60)} min` : `${graceSec} sec`;
  return [
    `PAWS sends each payment without asking again while the app is open. One more than ${grace} late is skipped, not sent. Network fee per payment: at most ${eth(BigInt(input.feeCapWei))}.`,
    ...warnings,
  ];
}

export function NewScheduleForm({ owner, className, initial, notice = null, variant = "panel", onCreated, document }: NewScheduleFormProps) {
  const { requestUnlock } = useAccountActions();
  const [form, setForm] = useState<ScheduleForm>(() => initial ?? empty());
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<{ input: CreateScheduleInput; review: SigningReview; notes: string[] } | null>(null);
  const [expanded, setExpanded] = useState(false);

  const problem = formError(form, Date.now());
  const set = (patch: Partial<ScheduleForm>) => setForm((f) => ({ ...f, ...patch }));

  async function prepare(o: ScheduleOwner) {
    setBusy(true);
    setError(null);
    try {
      const est = await estimatePayment(o.walletId, o.from, form.recipient, form.amount);
      const fees = scheduledFees(BigInt(est.gas), parseEthWei(est.maxFee) ?? 0n, parseEthWei(est.estimatedFee) ?? 0n);
      if (fees === null) throw new Error("Today's fee couldn't be read.");
      const input = buildScheduleInput(form, o.walletId, o.from, fees.feeCapWei, Date.now());
      setReview({ input, review: await reviewNewSchedule(input), notes: scheduleNotes(input, est.warnings) });
    } catch (e) {
      if (walletApi.isLockedError(e)) requestUnlock(o.walletId, () => void prepare(o));
      else setError(walletApi.errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!owner || problem || busy) return;
    void prepare(owner);
  }

  async function approve(pin: string, onStep: (s: string) => void) {
    if (!review?.review.signable) return;
    onStep("Authorizing the schedule…");
    const created = await createSchedule(review.input, review.review.digest, pin, document);
    setReview(null);
    setForm(initial ?? empty());
    setTouched(false);
    onCreated(created);
  }

  const shown = error ?? (touched ? problem : null);
  const disabled = !owner || busy;
  const card = variant === "card";
  const folds = PHONE && !card;
  const extra = (
    <>
      <label className={styles.field}>
        <span className={styles.label}>Number of payments</span>
        <input
          className={styles.input}
          value={form.recurrence === "once" ? "1" : form.times}
          onChange={(e) => set({ times: e.target.value })}
          placeholder="No limit"
          inputMode="numeric"
          disabled={disabled || resolvedRecurrence(form) === "once"}
        />
      </label>
      <label className={`${styles.field} ${styles.wide}`}>
        <span className={styles.label}>Name (optional)</span>
        <input className={styles.input} value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="Rent, savings…" maxLength={64} disabled={disabled} />
      </label>
    </>
  );
  const body = (
    <>
      {folds ? (
        <h2 className={styles.title}>
          <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
            New scheduled payment
            <Icon name="chevronDown" size={20} />
          </button>
        </h2>
      ) : (
        <h2 className={styles.title}>{card ? "Schedule this payment" : "New scheduled payment"}</h2>
      )}
      {notice && <p className={styles.notice}>{notice}</p>}
      <form className={styles.form} onSubmit={submit} noValidate hidden={folds && !expanded}>
        <label className={`${styles.field} ${styles.wide}`}>
          <span className={styles.label}>To</span>
          <input className={styles.input} value={form.recipient} onChange={(e) => set({ recipient: e.target.value })} placeholder="0x…" spellCheck={false} autoComplete="off" disabled={disabled} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Amount</span>
          <span className={styles.inputWrap}>
            <input className={styles.bare} value={form.amount} onChange={(e) => set({ amount: e.target.value })} placeholder="0.001" inputMode="decimal" autoComplete="off" disabled={disabled} />
            <span className={styles.suffix}>ETH</span>
          </span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Repeats</span>
          <select
            className={styles.input}
            value={form.recurrence}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "custom") set({ recurrence: "custom", customHours: form.customHours || "0", customMinutes: form.customMinutes || "5" });
              else set({ recurrence: RECURRENCES.find((r) => r.value === v)?.value ?? "" });
            }}
            disabled={disabled}
          >
            {form.recurrence === "" && (
              <option value="" disabled>
                Choose…
              </option>
            )}
            {RECURRENCES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
            <option value="custom">Custom (hours / min)</option>
          </select>
        </label>
        {form.recurrence === "custom" && (
          <div className={styles.field}>
            <span className={styles.label}>Repeat every</span>
            <div className={styles.customInterval}>
              <span className={styles.inputWrap}>
                <input
                  className={styles.bare}
                  type="number"
                  min={0}
                  max={8760}
                  value={form.customHours}
                  onChange={(e) => set({ customHours: e.target.value })}
                  placeholder="0"
                  aria-label="Custom interval hours"
                  disabled={disabled}
                />
                <span className={styles.suffix}>hr</span>
              </span>
              <span className={styles.inputWrap}>
                <input
                  className={styles.bare}
                  type="number"
                  min={0}
                  max={59}
                  value={form.customMinutes}
                  onChange={(e) => set({ customMinutes: e.target.value })}
                  placeholder="5"
                  aria-label="Custom interval minutes"
                  disabled={disabled}
                />
                <span className={styles.suffix}>min</span>
              </span>
            </div>
          </div>
        )}
        <label className={styles.field}>
          <span className={styles.label}>First payment</span>
          <input className={styles.input} type="datetime-local" value={form.start} min={localInputValue(new Date())} onChange={(e) => set({ start: e.target.value })} disabled={disabled} />
        </label>
        {folds ? (
          <details className={styles.more}>
            <summary>More options</summary>
            {extra}
          </details>
        ) : (
          extra
        )}
        <div className={`${styles.footer} ${styles.wide}`}>
          <p className={shown ? styles.error : styles.hint} role={shown ? "alert" : undefined}>
            {!owner ? "Scheduled payments need a real wallet in the desktop app." : (shown ?? "Sepolia ETH only. You'll review it and enter your PIN.")}
          </p>
          <button type="submit" className={styles.primary} disabled={disabled}>
            {busy ? "Checking…" : "Review"}
          </button>
        </div>
      </form>
      <PinApproval size="md" open={review !== null} review={review?.review ?? null} notes={review?.notes ?? []} onApprove={approve} onCancel={() => setReview(null)} />
    </>
  );
  return card ? (
    <section className={`${styles.card} ${className ?? ""}`} aria-label="Schedule this payment">
      {body}
    </section>
  ) : (
    <Panel variant="warm" className={`${styles.panel} ${className ?? ""}`} aria-label="New scheduled payment">
      {body}
    </Panel>
  );
}
