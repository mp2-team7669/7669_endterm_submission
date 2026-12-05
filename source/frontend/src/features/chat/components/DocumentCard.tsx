// @pipeline documents
/**
 * An attached invoice (spec docs/tasks/document-attachments.md §9.3): what was read from it, as Rust's checked
 * display card (payee name, the full payee address in groups of four, amount, due date, invoice number), and Pay /
 * Schedule for due date / Dismiss. Pay and Schedule send ordinary chat messages; nothing is drafted or signed here.
 * The address and amount as the invoice itself draws them (Rust's crops) sit under the text, in a fixed-height frame
 * labelled as the invoice's pixels, so the user can compare what PAWS read (goal 261201-findings-fixes, D-1).
 * An invoice PAWS can't pay (another network or currency) shows its network, why, and only Dismiss (goal
 * 261201-doc-networks; Rust refuses such a payment too).
 * Text is always rendered as text, never as HTML.
 */
import { Icon } from "@/components/Icon";
import { NETWORK_NAMES } from "@paws/core/documents/payable";
import type { PickedCard } from "@/lib/documents";
import { groupAddress } from "./ContactCard";
import styles from "./ContactCard.module.css";

interface DocumentCardProps {
  text: string;
  card: PickedCard | null;
  dismissed: boolean;
  busy: boolean;
  onPay: () => void;
  onSchedule: () => void;
  onDismiss: () => void;
}

export function DocumentCard({ text, card, dismissed, busy, onPay, onSchedule, onDismiss }: DocumentCardProps) {
  return (
    <section className={styles.card} data-status={dismissed ? "dismissed" : "pending"} aria-label="Attached invoice">
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name="paperclip" size={16} />
        </span>
        <span className={styles.kicker}>Attached invoice</span>
      </header>
      <p>{text}</p>
      {card && (
        <dl>
          {card.payeeName && (
            <div>
              <dt>From</dt>
              <dd>{card.payeeName}</dd>
            </div>
          )}
          <div>
            <dt>Pay to</dt>
            <dd className={styles.address}>{card.payeeAddress.startsWith("0x") ? groupAddress(card.payeeAddress) : card.payeeAddress}</dd>
          </div>
          <div>
            <dt>Amount</dt>
            <dd>
              {card.amount} {card.unit}
            </dd>
          </div>
          {(card.crops.address || card.crops.amount) && (
            <div>
              <dt>On the invoice</dt>
              <dd>
                {card.crops.address && <img className={styles.crop} src={card.crops.address} alt="The payee address as printed on the invoice" />}
                {card.crops.amount && <img className={styles.crop} src={card.crops.amount} alt="The amount as printed on the invoice" />}
              </dd>
            </div>
          )}
          <div>
            <dt>Network</dt>
            <dd>{card.network ? NETWORK_NAMES[card.network] : card.cannotPay ? "Not stated" : "Not stated (paying on Sepolia)"}</dd>
          </div>
          {card.dueDate && (
            <div>
              <dt>Due</dt>
              <dd>{card.dueDate}</dd>
            </div>
          )}
          {card.invoiceNo && (
            <div>
              <dt>Invoice</dt>
              <dd>{card.invoiceNo}</dd>
            </div>
          )}
        </dl>
      )}
      {card?.cannotPay && !dismissed && (
        <p className={styles.warning} role="note">
          {card.cannotPay}
        </p>
      )}
      {dismissed ? (
        <p className={styles.result}>Dismissed.</p>
      ) : (
        <div className={styles.buttons}>
          {!card?.cannotPay && (
            <button type="button" className={styles.primary} onClick={onPay} disabled={busy}>
              Pay
            </button>
          )}
          {card?.dueDate && !card.cannotPay && (
            <button type="button" className={styles.secondary} onClick={onSchedule} disabled={busy}>
              Schedule for due date
            </button>
          )}
          <button type="button" className={styles.secondary} onClick={onDismiss} disabled={busy}>
            Dismiss
          </button>
        </div>
      )}
    </section>
  );
}
