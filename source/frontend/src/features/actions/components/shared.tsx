/**
 * Building blocks shared by the Buy / Swap / Send / Receive screens (Figma frames that replace the
 * wallet column when one of the four action tiles is pressed).
 */
import { CopiedTag } from "@/components/CopiedTag";
import { motion } from "@/components/motion";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { TokenIcon } from "@/components/TokenIcon";
import type { SigningReview } from "@/lib/backend";
import { isWrongPinError, recordWrongPinAttempt, resetPinAttempts } from "@/lib/pinLockout";
import { copyText } from "@/lib/clipboard";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import { BucketPicker } from "@/features/buckets";
import { formatAmount, type TokenHolding } from "@/features/wallet";
import { approveLabel, clock, reviewTitle, SigningReviewCard, useRemaining } from "./SigningReview";
import styles from "./actions.module.css";

/** Back arrow + title. "center": title centred (most screens). "start": title next to the arrow (gas fee). */
/** Shown right under every FlowHeader inside it: the phone's Send / Pay a request tabs (mobile/device.tsx). */
export const FlowHeaderSlot = createContext<ReactNode>(null);

export function FlowHeader({ title, onBack, align = "center" }: { title: string; onBack: () => void; align?: "center" | "start" }) {
  const below = useContext(FlowHeaderSlot);
  return (
    <>
      <div className={styles.header} data-align={align}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back">
          <img src={icons.back} alt="" style={square(22)} draggable={false} />
        </button>
        <h2 className={styles.title}>{title}</h2>
        {align === "center" && <span aria-hidden="true" />}
      </div>
      {below}
    </>
  );
}

export function SearchField({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <label className={styles.search}>
      <Icon name="search" size={20} />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} autoFocus={!PHONE_COPY} />
    </label>
  );
}

const matches = (t: TokenHolding, q: string) => {
  const s = q.trim().toLowerCase();
  return !s || t.name.toLowerCase().includes(s) || t.symbol.toLowerCase().includes(s) || t.network.toLowerCase().includes(s);
};

interface TokenPickerProps {
  title: string;
  onBack: () => void;
  /** "Popular" (Buy) or "Your tokens" (Swap / Send). */
  heading: string;
  tokens: TokenHolding[];
  /** Show the held amount on the right. */
  showBalances: boolean;
  onPick: (token: TokenHolding) => void;
}

/** Figma "Buy" / "Send" / "Select token": search plus a list of tokens with their network. */
export function TokenPicker({ title, onBack, heading, tokens, showBalances, onPick }: TokenPickerProps) {
  const [query, setQuery] = useState("");
  const shown = tokens.filter((t) => matches(t, query));
  return (
    <>
      <FlowHeader title={title} onBack={onBack} />
      <SearchField value={query} onChange={setQuery} placeholder={import.meta.env.VITE_PAWS_PHONE ? "Search tokens" : "Search token name or paste address"} label="Search tokens" />
      <div className={styles.body}>
        <p className={styles.sectionLabel}>{heading}</p>
        {shown.length === 0 ? (
          <p className={styles.empty}>{tokens.length === 0 ? "No tokens on this account yet." : `No tokens match “${query}”.`}</p>
        ) : (
          <ul className={styles.list}>
            {shown.map((t) => (
              <li key={t.id}>
                <button type="button" className={styles.tokenRow} onClick={() => onPick(t)}>
                  <TokenIcon symbol={t.symbol} network={t.network} size={32} />
                  <span className={styles.tokenText}>
                    <span className={styles.tokenName}>
                      {t.name}
                      <span className={styles.tokenSymbol}>{t.symbol}</span>
                    </span>
                    <span className={styles.tokenNetwork}>on {t.network}</span>
                  </span>
                  {showBalances && (
                    <span className={styles.tokenBalance}>
                      {formatAmount(t.balance)} {t.symbol}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

/** Token logo with symbol and network, centred at the top of Send / Buy amount screens. */
export function TokenHero({ token }: { token: TokenHolding }) {
  return (
    <div className={styles.tokenHero}>
      <TokenIcon symbol={token.symbol} network={token.network} size={52} />
      <span className={styles.heroSymbol}>{token.symbol}</span>
      <span className={styles.heroNetwork}>on {token.network}</span>
    </div>
  );
}

export type DetailRow = { label: string; value: ReactNode; tone?: "positive" };

export function DetailRows({ rows }: { rows: DetailRow[] }) {
  return (
    <dl className={styles.details}>
      {rows.map((r) => (
        <div key={r.label} className={styles.detailRow}>
          <dt>{r.label}</dt>
          <dd className={r.tone === "positive" ? styles.positive : undefined}>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const PIN_LENGTH = 4;

/** What's being approved, as a card: "0.0001 ETH", "to Alice · 0x111…1111", then labelled rows. */
export interface ApprovalSummary {
  amount: string;
  caption: string;
  rows: DetailRow[];
  /** Short notes from the backend (e.g. a warning about the recipient). */
  notes?: string[];
}

interface PinApprovalProps {
  open: boolean;
  /** Lines under the title, e.g. "To swap 0.1 ETH for DAI", "Gas fee $0.42, about 30 sec". Used when there's no `summary`. */
  lines?: string[];
  /** Real transactions: a summary card instead of plain lines. */
  summary?: ApprovalSummary;
  /**
   * Rust's clear-signing review of the exact bytes the PIN signs. Shown instead of `summary`. When it
   * is not signable the PIN field is hidden: the dialog only explains why and closes.
   */
  review?: SigningReview | null;
  /** Lines from the app (not the transaction), shown under `review`, e.g. an address-book collision. */
  notes?: string[];
  /**
   * Called with the PIN. Real wallets return a promise that checks the PIN, signs and sends; a
   * rejection keeps the dialog open with its message. Demo flows ignore the PIN.
   */
  onApprove: (pin: string, onStep: (step: string) => void, bucketId?: string) => void | Promise<void>;
  /** Offer "Bucket (Optional)": the picked id is the third argument of `onApprove`, to file the payment under it. Payments only. */
  buckets?: boolean;
  onCancel: () => void;
  /** Demo wallets: any four digits approve and nothing is signed (says so under the PIN). */
  demo?: boolean;
  /** Dialog width; "md" for long summaries (a scheduled payment's limits). Default "sm". */
  size?: "sm" | "md";
}

/**
 * Figma "Enter your PIN" approval. Real wallets: the PIN is checked by the backend and the
 * transaction is signed and sent while the dialog shows each step. Demo: any four digits approve.
 * The PIN is cleared as soon as it is submitted, right or wrong.
 */
export function PinApproval({ open, lines = [], summary, review = null, notes = [], onApprove, onCancel, demo = false, size = "sm", buckets = false }: PinApprovalProps) {
  const [pin, setPin] = useState("");
  const [bucketId, setBucketId] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const remaining = useRemaining(open && review?.signable ? review.expiresAtMs : null);
  const expired = remaining === 0;
  useEffect(() => {
    if (open) {
      setPin("");
      setBucketId(null);
      setError(null);
      setStep(null);
    }
  }, [open, review?.digest]);

  const complete = pin.length === PIN_LENGTH;

  async function approve() {
    if (!complete || busy) return;
    const entered = pin;
    setPin("");
    setError(null);
    setBusy(true);
    try {
      await onApprove(entered, setStep, buckets && !demo && bucketId ? bucketId : undefined);
      resetPinAttempts();
    } catch (e) {
      if (!demo && isWrongPinError(e)) {
        const res = await recordWrongPinAttempt();
        if (res.locked) {
          onCancel();
          return;
        }
        setError(`That PIN didn't work. ${res.remaining} ${res.remaining === 1 ? "attempt" : "attempts"} left before the app locks.`);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
      setStep(null);
    }
  }

  const reviewNotes = notes.map((n) => (
    <p key={n} className={styles.approvalNote} role="note">
      {n}
    </p>
  ));

  const modalSize = review && size === "sm" ? "md" : size;

  if (review && !review.signable) {
    return (
      <Modal open={open} size={modalSize} onClose={onCancel} title="Not signed" icon={<Icon name="lock" size={22} strokeWidth={2} />}>
        <SigningReviewCard review={review} />
        {reviewNotes}
        <button type="button" className={styles.secondary} onClick={onCancel}>
          Close
        </button>
      </Modal>
    );
  }

  return (
    <Modal open={open} size={modalSize} onClose={() => !busy && onCancel()} title={review ? reviewTitle(review) : "Enter your PIN"} icon={<Icon name="lock" size={22} strokeWidth={2} />} showClose={Boolean(import.meta.env.VITE_PAWS_PHONE)}>
      {review ? (
        <>
          <SigningReviewCard review={review} />
          {reviewNotes}
        </>
      ) : summary ? (
        <div className={styles.approvalCard}>
          <p className={styles.approvalAmount}>{summary.amount}</p>
          <p className={styles.approvalCaption}>{summary.caption}</p>
          <DetailRows rows={summary.rows} />
          {summary.notes?.map((n) => (
            <p key={n} className={styles.approvalNote}>
              {n.length > 140 ? `${n.slice(0, 137)}…` : n}
            </p>
          ))}
        </div>
      ) : (
        <div className={styles.pinLines}>
          {lines.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      )}
      <form
        className={styles.pinForm}
        onSubmit={(e) => {
          e.preventDefault();
          void approve();
        }}
      >
        <div className={styles.pinGrid} data-buckets={buckets && !demo}>
          <div className={styles.pinLeft}>
        <div className={styles.pinRow}>
          <label className={styles.pinBoxes}>
            <span className="visually-hidden">4-digit PIN</span>
            <input
              className={styles.pinInput}
              type={visible ? "text" : "password"}
              inputMode="numeric"
              autoComplete="off"
              maxLength={PIN_LENGTH}
              value={pin}
              disabled={busy}
              onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, PIN_LENGTH))}
              autoFocus
            />
            {Array.from({ length: PIN_LENGTH }, (_, i) => (
              <span key={i} className={styles.pinBox} data-active={i === Math.min(pin.length, PIN_LENGTH - 1)} aria-hidden="true">
                {pin[i] ? (visible ? pin[i] : "•") : ""}
              </span>
            ))}
          </label>
          <button type="button" className={styles.iconButton} onClick={() => setVisible((v) => !v)} aria-label={visible ? "Hide PIN" : "Show PIN"}>
            <Icon name={visible ? "eyeOff" : "eye"} size={20} />
          </button>
        </div>
        <button type="button" className={styles.textLink} onClick={() => console.info("[ui-only] Forgot PIN is not connected yet")}>
          Forgot PIN?
        </button>
        {demo && <p className={styles.demoNote}>Demo: any 4 digits approve. Nothing is signed or sent.</p>}
        {busy && step && (
          <p className={styles.small} role="status">
            {step}
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {remaining !== null && !busy && (
          <p className={expired ? styles.error : styles.small} role={expired ? "alert" : undefined}>
            {expired ? "This review expired. Close and prepare again." : `Review valid for ${clock(remaining)}`}
          </p>
        )}
          </div>
          {buckets && !demo && (
            <div className={styles.pinRight}>
              <BucketPicker value={bucketId} onChange={setBucketId} disabled={busy} />
            </div>
          )}
        </div>
        <button type="submit" className={styles.primary} disabled={!complete || busy || expired}>
          {busy ? "Working…" : review ? approveLabel(review) : "Approve"}
        </button>
        <button type="button" className={styles.secondary} onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </form>
    </Modal>
  );
}

/** A ring and a few sparks fly out of the green tick once. */
function Burst() {
  return (
    <>
      <motion.span
        className={styles.ring}
        initial={{ scale: 1, opacity: 0.6 }}
        animate={{ scale: 2.2, opacity: 0 }}
        transition={{ duration: 0.7, ease: "easeOut", delay: 0.15 }}
      />
      {Array.from({ length: 8 }, (_, i) => (
        <motion.span
          key={i}
          className={styles.spark}
          initial={{ x: 0, y: 0, opacity: 1, scale: 1 }}
          animate={{ x: Math.cos((i / 8) * 2 * Math.PI) * 54, y: Math.sin((i / 8) * 2 * Math.PI) * 54, opacity: 0, scale: 0.3 }}
          transition={{ duration: 0.8, ease: "easeOut", delay: 0.2 }}
        />
      ))}
    </>
  );
}

interface SuccessViewProps {
  title: string;
  children?: ReactNode;
  onDone: () => void;
  link?: { label: string; onClick: () => void };
  /** "pending": a spinner while waiting for the network; "error": a red cross. Default: green tick. */
  status?: "done" | "pending" | "error";
}

/** Green tick, title, summary, Done. ("Swap complete", "Sent", "Purchase complete".) */
export function SuccessView({ title, children, onDone, link, status = "done" }: SuccessViewProps) {
  return (
    <div className={styles.success}>
      <div className={styles.successBody}>
        <motion.span
          className={styles.check}
          data-status={status}
          aria-hidden
          initial={{ scale: 0.4, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 380, damping: 16 }}
        >
          {status === "pending" ? <span className={styles.spinner} /> : <Icon name={status === "error" ? "close" : "check"} size={28} strokeWidth={2.6} />}
          {status === "done" && <Burst />}
        </motion.span>
        <h2 className={styles.successTitle} role="status">
          {title}
        </h2>
        {children}
      </div>
      <div className={styles.successActions}>
        <button type="button" className={styles.primary} onClick={onDone} autoFocus>
          Done
        </button>
        {link && (
          <button type="button" className={styles.textLink} onClick={link.onClick}>
            {link.label}
          </button>
        )}
      </div>
    </div>
  );
}

/** "◆ 0.1 ETH → ● 343.12 DAI" pill. */
export function PairPill({ from, to }: { from: { symbol: string; amount: number }; to: { symbol: string; amount: number } }) {
  return (
    <div className={styles.pair}>
      <TokenIcon symbol={from.symbol} size={26} />
      <span>
        {formatAmount(from.amount)} {from.symbol}
      </span>
      <Icon name="arrowUp" size={18} strokeWidth={2.4} style={{ transform: "rotate(90deg)" }} />
      <TokenIcon symbol={to.symbol} size={26} />
      <span>
        {formatAmount(to.amount)} {to.symbol}
      </span>
    </div>
  );
}

/** Small copy button that turns into a tick for a moment. */
const PHONE_COPY = Boolean(import.meta.env.VITE_PAWS_PHONE);

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className={styles.iconButton}
      style={PHONE_COPY ? { position: "relative" } : undefined}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(text)) setCopied(true);
      }}
    >
      {PHONE_COPY ? (
        <>
          <img src={icons.copy} alt="" style={square(18)} draggable={false} />
          {copied && (
            <span style={{ position: "absolute", right: 0, top: "calc(100% + 4px)", zIndex: 20 }}>
              <CopiedTag />
            </span>
          )}
        </>
      ) : copied ? (
        <CopiedTag />
      ) : (
        <img src={icons.copy} alt="" style={square(18)} draggable={false} />
      )}
    </button>
  );
}
