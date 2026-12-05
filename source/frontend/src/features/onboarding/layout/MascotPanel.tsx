import type { ReactNode } from "react";
import { mittensDarkMode, mittensDarkModeExcited, mittensKitten, mittensKittenExcited, mittensMaxPrivacy, mittensMaxPrivacyExcited } from "@/lib/images";
import styles from "../onboarding.module.css";

/**
 * Mittens hugging the crystal ("Task4 / White kitten hugging Ethereum").
 * `animated`: swaps between the calm and the excited pose continuously (off for reduced motion).
 */
export function Mascot({ size = 200, animated = false }: { size?: number | string; animated?: boolean }) {
  return (
    <div className={`${styles.mascot} ${animated ? styles.mascotAnimated : ""}`} style={{ width: size, aspectRatio: "1" }} role="img" aria-label="Mittens the kitten hugging an Ethereum crystal">
      <img className={styles.mascotCalm} src={mittensKitten} alt="" draggable={false} />
      {animated && <img className={styles.mascotExcited} src={mittensKittenExcited} alt="" draggable={false} />}
      <img className={styles.mascotDarkMode} src={mittensDarkMode} alt="" draggable={false} />
      {animated && <img className={styles.mascotDarkExcited} src={mittensDarkModeExcited} alt="" draggable={false} />}
      <img className={styles.mascotMaxPrivacy} src={mittensMaxPrivacy} alt="" draggable={false} />
      {animated && <img className={styles.mascotMaxPrivacyExcited} src={mittensMaxPrivacyExcited} alt="" draggable={false} />}
    </div>
  );
}

export function MascotPanel({ tip }: { tip: ReactNode }) {
  return (
    <aside className={styles.mascotPane}>
      <div className={styles.brand}>PAWS</div>
      <div className={styles.mascotStack}>
        {tip && (
          // The bubble's tail (CSS ::after) points down at Mittens, so the tip reads as Mittens speaking.
          <div className={styles.bubble} aria-live="polite">
            {tip}
          </div>
        )}
        {/* Grows with the window, up to the 512px the artwork is drawn at. */}
        <Mascot animated size="min(30vw, 62vh, 400px)" />
      </div>
    </aside>
  );
}
