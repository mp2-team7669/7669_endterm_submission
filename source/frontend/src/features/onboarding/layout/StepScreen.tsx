import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { icons } from "@/lib/images";
import { stepOf, type Flow } from "../flows";
import { useMascotTip } from "./OnboardingLayout";
import { Mascot } from "./MascotPanel";
import styles from "../onboarding.module.css";

/** Phone build (Figma "Phone / …" frames): a few screens change markup, not just CSS. */
export const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

/**
 * Frame for every step: "← Flow title · Step x of n", the progress bar, the heading and the body.
 * `flow` omitted → no counter (e.g. "Your wallet's ready").
 */
export function StepScreen(props: {
  flow?: Flow;
  backTitle?: string;
  tip?: ReactNode;
  title?: string;
  onBack?: () => void;
  /** The flow title without the back arrow (a step the user can't go back from). */
  noBack?: boolean;
  /** Extra class on the step (e.g. a screen that scales with the window). */
  className?: string;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useMascotTip(props.tip);

  const info = props.flow ? stepOf(props.flow, pathname) : null;
  const backTitle = props.backTitle ?? info?.title;

  return (
    <section className={props.className ? `${styles.step} ${props.className}` : styles.step}>
      {backTitle && (
        <div className={styles.header}>
          <div className={styles.headerRow}>
            {props.noBack ? (
              <span>{backTitle}</span>
            ) : (
              <button type="button" className={styles.back} onClick={props.onBack ?? (() => navigate(-1))}>
                {PHONE ? <span className={styles.backGlyph} aria-hidden>‹</span> : <img src={icons.back} alt="" className={styles.icon} />} {backTitle}
              </button>
            )}
            {info && info.step > 0 && (
              <span>
                Step {info.step} of {info.total}
              </span>
            )}
          </div>
          {info && info.step > 0 && (
            <div className={styles.progress} aria-hidden>
              {Array.from({ length: info.total }, (_, i) => (
                <span key={i} className={i < info.step ? styles.done : undefined} />
              ))}
            </div>
          )}
        </div>
      )}
      {PHONE && props.tip && (
        <div className={styles.unlockHero}>
          <Mascot size={200} />
        </div>
      )}
      {props.title && <h1 className={PHONE ? styles.unlockTitle : styles.title}>{props.title}</h1>}
      {!PHONE && props.tip && (
        <div className={styles.phoneTip}>
          <div>{props.tip}</div>
          {/* Phone frames show only Mittens' head and the crystal: a 72px Mittens cropped to 55px. */}
          <span className={styles.phoneTipCat}>
            <Mascot size={72} />
          </span>
        </div>
      )}
      {props.children}
    </section>
  );
}
