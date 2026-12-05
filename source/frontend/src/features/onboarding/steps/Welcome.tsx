import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { BellIcon, DocumentIcon, GlobeIcon } from "@/components/icons";
import { Toggle } from "@/components/Toggle";
import { useSettingsStore, type Theme } from "@/features/settings/store";
import { paths } from "../flows";
import { useOnboarding } from "../store";
import { Mascot } from "../layout/MascotPanel";
import { PHONE } from "../layout/StepScreen";
import { TermsDialog } from "../components/TermsDialog";
import styles from "../onboarding.module.css";

const THEMES: { value: Theme; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/** A row of the Figma "Before we begin" card: line icon, title, control on the right. */
function Row({ icon, tone, title, children }: { icon: ReactNode; tone: "red" | "indigo" | "green"; title: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.welcomeRow}>
      <span className={`${styles.rowIcon} ${styles[`tone_${tone}`]}`}>{icon}</span>
      <span className={styles.welcomeRowTitle}>{title}</span>
      {children}
    </div>
  );
}

/** "Before we begin": terms must be read to the end and accepted; notifications and language. */
export function Welcome() {
  const navigate = useNavigate();
  const { prefs, setPrefs } = useOnboarding();
  const { theme, set: setSettings } = useSettingsStore();
  const [termsOpen, setTermsOpen] = useState(false);

  return (
    // Three rows: logo and title (bottom-aligned), the card (the vertical centre), Continue (top-aligned).
    <section className={styles.welcome}>
      <header className={styles.welcomeHead}>
        <div className={styles.logo}>
          <Mascot size={PHONE ? 117 : 140} />
          <span className={styles.logoText}>PAWS</span>
        </div>
        <h1 className={styles.welcomeTitle}>Before we begin</h1>
      </header>

      <div className={styles.welcomeCard}>
        <Row
          icon={<DocumentIcon size={24} />}
          tone="red"
          title={
            <button type="button" className={styles.termsLink} onClick={() => setTermsOpen(true)} aria-haspopup="dialog">
              Terms of Use and Privacy Policy
            </button>
          }
        >
          {!prefs.termsAccepted && (
            <span className={styles.welcomeHint}>
              Please click the box at the
              <br />
              end of the <span className={styles.termsWord}>document</span>.
            </span>
          )}
        </Row>

        <Row icon={<BellIcon size={24} />} tone="indigo" title="Notifications and updates">
          <Toggle label="Notifications and updates" checked={prefs.notifications} onChange={(v) => setPrefs({ notifications: v })} />
        </Row>

        <Row icon={<GlobeIcon size={24} />} tone="indigo" title="Theme">
          <select className={styles.select} aria-label="Theme" value={theme} onChange={(e) => setSettings({ theme: e.target.value as Theme })}>
            {THEMES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </Row>
      </div>

      <div className={styles.welcomeFoot}>
        <button className={`${styles.primary} ${styles.welcomeButton}`} disabled={!prefs.termsAccepted} onClick={() => navigate(paths.password)}>
          Continue
        </button>
      </div>
      <TermsDialog open={termsOpen} accepted={prefs.termsAccepted} onClose={() => setTermsOpen(false)} onAccept={(termsAccepted) => setPrefs({ termsAccepted })} />
    </section>
  );
}
