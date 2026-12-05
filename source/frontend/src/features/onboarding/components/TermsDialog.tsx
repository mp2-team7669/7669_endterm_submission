import { Modal } from "@/components/Modal";
import styles from "../onboarding.module.css";
import { COMPUTER } from "@/lib/phone";

/**
 * TODO: real Terms of Use and Privacy Policy. These sections are placeholders so the dialog can be
 * built and tested; legal text replaces them before release.
 */
const SECTIONS = [
  { title: "1. About PAWS", body: `PAWS is a self-custody wallet. Your keys stay on this ${COMPUTER}, encrypted with your PIN; we never hold your funds.` },
  { title: "2. Your responsibilities", body: "Keep your recovery words and PIN safe. Anyone with your recovery words can take your funds, and we cannot recover them for you." },
  { title: "3. Mittens, the assistant", body: "Mittens can explain things and prepare transactions, but every transaction needs your approval before it is signed or sent." },
  { title: "4. Networks and fees", body: "Transactions are sent to public blockchains. Network fees are paid to the network, not to PAWS, and sent transactions can't be reversed." },
  { title: "5. Privacy", body: "Wallet data is stored locally and encrypted. Requests to blockchain nodes reveal your addresses to those nodes." },
  { title: "6. Notifications", body: "If you turn on notifications and updates, PAWS checks for new versions and may show alerts about your wallet activity." },
  { title: "7. Changes to these terms", body: "We may update these terms. If we do, you'll be asked to review and accept them again before continuing." },
];

interface TermsDialogProps {
  open: boolean;
  accepted: boolean;
  onClose: () => void;
  onAccept: (accepted: boolean) => void;
}

/**
 * "Terms of Use and Privacy Policy" pop-up. Title, text and tick box scroll as one page, so the box
 * is only reachable at the end of the text; ticking it accepts and closes.
 */
export function TermsDialog({ open, accepted, onClose, onAccept }: TermsDialogProps) {
  return (
    <Modal open={open} onClose={onClose} title="Terms of Use and Privacy Policy" size="lg" showClose>
      <div className={styles.termsBody}>
        <p className={styles.termsDraft}>Draft placeholder text. The final terms will replace it.</p>
        {SECTIONS.map((s) => (
          <section key={s.title}>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
          </section>
        ))}
        <label className={`${styles.check} ${styles.termsCheck}`}>
          <input
            type="checkbox"
            checked={accepted}
            onChange={(e) => {
              onAccept(e.target.checked);
              if (e.target.checked) onClose();
            }}
          />
          <span>I have read and agree to the Terms of Use and Privacy Policy.</span>
        </label>
      </div>
    </Modal>
  );
}
