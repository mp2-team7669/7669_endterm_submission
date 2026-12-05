/**
 * Home screen card: the selected account's scheduled payments, each with Revoke (cancel, after
 * "Revoke <name>?"). "See all" opens the Scheduled payments screen, where new ones are added.
 */
import { describePayment, type ScheduledPayment } from "../model";
import styles from "./ScheduledPaymentsCard.module.css";

interface ScheduledPaymentsCardProps {
  payments: ScheduledPayment[];
  onRevoke: (id: string) => void;
  /** "See all": opens the Scheduled payments screen. */
  onSeeAll?: () => void;
}

/** Compact list of scheduled payments with Revoke. */
export function ScheduledPaymentsCard({ payments, onRevoke, onSeeAll }: ScheduledPaymentsCardProps) {
  return (
    <section className={styles.card} aria-labelledby="scheduled-payments-title">
      <div className={styles.head}>
        <h2 id="scheduled-payments-title" className={styles.title}>
          Scheduled payments
        </h2>
        {onSeeAll && (
          <button type="button" className={styles.seeAll} onClick={onSeeAll}>
            See all
          </button>
        )}
      </div>
      {payments.length === 0 ? (
        <p className={styles.empty}>No scheduled payments.</p>
      ) : (
        <ul className={styles.list}>
          {payments.map((p) => (
            <li key={p.id} className={styles.item}>
              <div className={styles.text}>
                <span className={styles.name}>{p.title}</span>
                <span className={styles.description}>{describePayment(p)}</span>
              </div>
              <div className={styles.actions}>
                <button type="button" className={styles.revoke} onClick={() => onRevoke(p.id)} aria-label={`Revoke ${p.title}`}>
                  Revoke
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
