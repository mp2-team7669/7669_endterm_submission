/**
 * The review card for a prepared send or swap: what will happen, what it costs at most, and any
 * warnings, with "Sign and send" / "Sign and swap" and Cancel. Shown in the chat when Mittens
 * prepares a transaction.
 *
 * Everything on it comes from the prepared transaction (the agent's `ReviewCard`, built by code),
 * never from the model's text. Pressing the button only asks for approval: signing needs the PIN.
 *
 * `marks` (from the app agent, see features/chat/fromAgent.ts) add: a strong warning when this chat
 * and the address book disagree about the recipient (both addresses in full), a line for a contact
 * added from chat and not confirmed, "(from your earlier message)" on values taken from earlier in
 * the chat, and the full address whenever any of those apply or the user's always-full-address
 * safety setting is on.
 */
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { ReviewFooter } from "./ReviewFooter";
import styles from "./ReviewCard.module.css";

/** Mirrors `ReviewCard` in backend/src/schemas/harness.ts. Amounts are already formatted. */
export interface ReviewCardData {
  action: "send" | "swap";
  button: "Sign and send" | "Sign and swap";
  /** Null for a swap: the tokens come back to your own account. */
  recipient: { label: "saved contact" | "new address" | "ENS name"; name: string | null; address: string } | null;
  amount: string;
  token: string;
  tokenOut: string | null;
  /** Swap only, with its token: "60.96 USDC". */
  expectedOut: string | null;
  fiatValue: string | null;
  estimatedFee: string | null;
  maxTotal: string | null;
  warnings: { code: string; message: string }[];
  /** The paying account, only when it isn't the selected one (the Agent Account, or another named account). */
  from?: { name: string; address: string };
  /** A payment from an attached invoice: its source line and the address as printed (spec document-attachments §9.4). */
  document?: { docId: string; label: string; crop: string | null };
  /** Several payments in one transaction from the Agent Account (`recipient` is null): the payer and each payment. */
  batch?: { from: string; upgrade: boolean; payments: { name: string | null; address: string; amount: string }[] };
}

/** What the app agent adds to a card. All text is fixed or built by code. */
export interface CardMarks {
  /** Show the recipient's address in full. */
  fullAddress: boolean;
  /** The recipient came from earlier in this chat. */
  recipientFromMemory: boolean;
  /** The recipient's name from earlier in this chat, when the card has none. */
  memoryName: string | null;
  /** The token came from earlier in this chat. */
  tokenFromMemory: boolean;
  /** "Rahul, added from chat on 24 Nov 2026, not confirmed" (PLACEHOLDER(contact-confirm)). */
  origin: string | null;
  /** The strong warning when this chat and the address book disagree, both addresses in full. */
  collision: string[];
}

export const NO_MARKS: CardMarks = { fullAddress: false, recipientFromMemory: false, memoryName: null, tokenFromMemory: false, origin: null, collision: [] };

export const FROM_MEMORY = "(from your earlier message)";

/**
 * ready      waiting for you to sign.
 * pending    sent; waiting for the network (a spinner).
 * confirmed  the network confirmed it (a green tick).
 * failed     rejected or reverted (a red cross; `note` says why).
 * unclear    sent, but not confirmed in time; it may still confirm, and is never signed again.
 * cancelled / expired  nothing was signed.
 */
export type ReviewStatus = "ready" | "pending" | "confirmed" | "failed" | "unclear" | "cancelled" | "expired";

interface ReviewCardProps {
  review: ReviewCardData;
  status: ReviewStatus;
  /** One line about what happened, e.g. "Sent. Waiting for the network to confirm it." */
  note?: string | undefined;
  explorerUrl?: string | null | undefined;
  marks?: CardMarks;
  signDisabledReason?: string | null;
  onConfirmContact?: (() => void) | undefined;
  confirmingContact?: boolean;
  onSign: () => void;
  onCancel: () => void;
}

/** The card's detail rows; empty values are left out. Also used for the PIN dialog's summary. */
export function reviewRows(review: ReviewCardData): { label: string; value: string }[] {
  return [
    review.action === "swap" && review.expectedOut && { label: "You receive about", value: review.expectedOut },
    review.fiatValue && { label: "Value", value: `≈ ${review.fiatValue}` },
    review.estimatedFee && { label: "Network fee", value: `≈ ${review.estimatedFee}` },
    review.maxTotal && { label: "Total at most", value: review.maxTotal },
  ].filter((r): r is { label: string; value: string } => Boolean(r));
}

/** "0x5290…9EE7", or the whole address when the marks ask for it. */
export const shownAddress = (address: string, marks: CardMarks) => (marks.fullAddress ? address : shortenAddress(address, 6, 4));

export function ReviewCard({ review, status, note, explorerUrl = null, marks = NO_MARKS, signDisabledReason = null, onConfirmContact, confirmingContact = false, onSign, onCancel }: ReviewCardProps) {
  const swap = review.action === "swap";
  const rows = reviewRows(review);

  return (
    <section className={styles.card} data-status={status} aria-label={swap ? "Review swap" : "Review send"}>
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name={swap ? "swap" : "arrowUpRight"} size={18} strokeWidth={2} />
        </span>
        <span className={styles.kicker}>{swap ? "Review swap" : "Review send"}</span>
      </header>

      {marks.collision.length > 0 && (
        <div className={styles.collision} role="alert">
          {marks.collision.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      )}

      <p className={styles.amount}>
        {review.amount} {review.token}
        {swap && review.tokenOut && <span className={styles.arrow}> → {review.tokenOut}</span>}
      </p>
      {marks.tokenFromMemory && <p className={styles.memory}>Token {FROM_MEMORY}</p>}
      {review.document && (
        <div className={styles.document} role="note">
          <p>{review.document.label}</p>
          {review.document.crop && <img src={review.document.crop} alt="The payee address as printed on the invoice" />}
        </div>
      )}
      {review.from && !review.batch && <Sender from={review.from} marks={marks} />}
      {review.recipient && <Recipient recipient={review.recipient} marks={marks} />}
      {review.batch && <BatchPayments batch={review.batch} marks={marks} />}
      {marks.origin && (
        <div className={styles.originRow}>
          <p className={styles.origin} role="note">
            {marks.origin}
          </p>
          {onConfirmContact && (
            <button type="button" className={styles.confirmContact} onClick={onConfirmContact} disabled={confirmingContact}>
              {confirmingContact ? "Confirming…" : "Confirm contact"}
            </button>
          )}
        </div>
      )}

      <dl className={styles.rows}>
        {rows.map((r) => (
          <div key={r.label} className={styles.row}>
            <dt>{r.label}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>

      {review.warnings.length > 0 && (
        <ul className={styles.warnings}>
          {review.warnings.map((w) => (
            <li key={`${w.code}:${w.message}`}>
              <Icon name="info" size={16} />
              <span>{w.message}</span>
            </li>
          ))}
        </ul>
      )}

      <ReviewFooter status={status} note={note} explorerUrl={explorerUrl} button={review.button} signDisabledReason={signDisabledReason} onSign={onSign} onCancel={onCancel} />
    </section>
  );
}

/** "to Priya · 0x5290…9EE7" with what kind of recipient it is (saved contact, new address, ENS name). */
function Recipient({ recipient, marks }: { recipient: NonNullable<ReviewCardData["recipient"]>; marks: CardMarks }) {
  const name = recipient.name ?? marks.memoryName;
  const address = shownAddress(recipient.address, marks);
  return (
    <p className={styles.recipient}>
      <span>to {name ?? address}</span>
      {name && <span className={styles.mono}>{address}</span>}
      <span className={styles.badge} data-new={recipient.label === "new address"}>
        {recipient.label}
      </span>
      {marks.recipientFromMemory && <span className={styles.memory}>{FROM_MEMORY}</span>}
    </p>
  );
}

/** "from your Agent Account · 0xAB12…34CD": the payer, when it isn't the selected account. */
function Sender({ from, marks }: { from: NonNullable<ReviewCardData["from"]>; marks: CardMarks }) {
  return (
    <p className={styles.recipient}>
      <span>from {from.name === "Agent Account" ? "your Agent Account" : from.name}</span>
      <span className={styles.mono}>{shownAddress(from.address, marks)}</span>
    </p>
  );
}

/** A batch: "from your Agent Account · 0xAB12…34CD", then each payment with its own recipient. */
function BatchPayments({ batch, marks }: { batch: NonNullable<ReviewCardData["batch"]>; marks: CardMarks }) {
  return (
    <>
      <p className={styles.recipient}>
        <span>from your Agent Account</span>
        <span className={styles.mono}>{shownAddress(batch.from, marks)}</span>
        {batch.upgrade && (
          <span className={styles.badge} data-new="true">
            first batch: upgrades the account
          </span>
        )}
      </p>
      <ol className={styles.payments}>
        {batch.payments.map((p, i) => (
          <li key={`${i}:${p.address}`} className={styles.recipient}>
            <span>
              {p.amount} to {p.name ?? shownAddress(p.address, marks)}
            </span>
            {p.name && <span className={styles.mono}>{shownAddress(p.address, marks)}</span>}
          </li>
        ))}
      </ol>
    </>
  );
}
