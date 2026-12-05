/**
 * Help (side menu → Help, Figma "Help"): the tutorial again, plus Support & feedback and What's new,
 * which live inside Help. Mittens on the right answers questions about the wallet.
 */
import { useBackHome } from "@/app/navigation";
import { Icon } from "@/components/Icon";
import { MainLayout } from "@/components/MainLayout";
import { Panel } from "@/components/Panel";
import { ChatPanel } from "@/features/chat";
import { startTutorial } from "@/features/tutorial";
import styles from "./MenuScreen.module.css";

const prompts = ["How do I send money?", "What can Mittens do?", "How is my data kept private?", "What happens if a transaction fails?", "How do I recover my wallet?", "How can I check my transaction history?"];

export default function HelpPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <Panel variant="menu" className={styles.panel} aria-labelledby="help-title">
        <div className={styles.header}>
          <button type="button" className={styles.back} onClick={backHome} aria-label="Back to home">
            <Icon name="back" size={24} strokeWidth={2.2} />
          </button>
          <h1 id="help-title" className={styles.title}>
            Help
          </h1>
        </div>
        <p className={styles.intro}>Find an answer about your wallet or Mittens.</p>

        <ul className={styles.rows}>
          <li>
            <button
              type="button"
              className={styles.row}
              onClick={() => {
                // The tour runs on the home screen.
                backHome();
                startTutorial();
              }}
            >
              <span className={styles.rowText}>
                <span className={styles.rowLabel}>Tutorial</span>
                <span className={styles.rowHelp}>A short tour of the home screen and Mittens.</span>
              </span>
              <Icon name="chevronRight" size={20} />
            </button>
          </li>
          {/* TODO(product): Support & feedback and What's new have no screens yet. */}
          <li>
            <button type="button" className={styles.row} disabled>
              <span className={styles.rowText}>
                <span className={styles.rowLabel}>Support &amp; feedback</span>
                <span className={styles.rowHelp}>Report a problem or tell us what to improve.</span>
              </span>
              <span className={styles.soon}>Coming soon</span>
            </button>
          </li>
          <li>
            <button type="button" className={styles.row} disabled>
              <span className={styles.rowText}>
                <span className={styles.rowLabel}>What&apos;s new</span>
                <span className={styles.rowHelp}>The latest changes to PAWS.</span>
              </span>
              <span className={styles.soon}>Coming soon</span>
            </button>
          </li>
        </ul>
      </Panel>
      <ChatPanel raised suggestions={prompts} />
    </MainLayout>
  );
}
