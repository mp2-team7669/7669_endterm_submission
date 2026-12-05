import { FadeIn, FigmaStage, maxPrivacyClip, moodData, useAppLook, useMaxPrivacyPlaying } from "@/features/animations";
import { mittensDarkMode, mittensKitten, mittensKittenExcited, mittensMaxPrivacy } from "@/lib/images";
import styles from "./MittensHero.module.css";

/**
 * Greeting shown before the first message. Mittens perks up (excited pose) on hover.
 * `mood`: while you speak or type, the big Mittens listens or leans in (Figma animations).
 * `showArt={false}`: text only, as on the menu screens (Accounts & Wallets, Settings) in Figma.
 */
export function MittensHero({ showArt = true, mood: wanted = null }: { showArt?: boolean; mood?: "listening" | "curious" | null }) {
  const { dark, maxPrivacy } = useAppLook();
  const mood = maxPrivacy ? null : wanted; // the Maximum privacy Mittens stays still...
  const spy = useMaxPrivacyPlaying(); // ...except for the clip that plays once when the switch turns on
  const dressing = maxPrivacy && spy.playing;
  return (
    <div className={showArt || mood || dressing ? styles.hero : `${styles.hero} ${styles.noArt}`}>
      <div className={!showArt && (mood || dressing) ? `${styles.inner} ${styles.stacked}` : styles.inner}>
        <h1 className={styles.greeting}>
          <span className={styles.line}>Hi, I'm Mittens!</span>
          <span className={styles.line}>How can I help with</span>
          <span className={styles.line}>your wallet today?</span>
        </h1>
        {(showArt || mood || dressing) && (
          <div
            className={styles.art}
            role="img"
            aria-label="Mittens the kitten hugging an Ethereum crystal"
            data-mood={mood ?? (dressing ? "max" : undefined)}
          >
            {dressing && (
              <FadeIn key={`clip-${spy.run}`} ms={300} style={{ position: "absolute", inset: 0, maskImage: "radial-gradient(circle at 50% 56%, #000 52%, transparent 70%)", WebkitMaskImage: "radial-gradient(circle at 50% 56%, #000 52%, transparent 70%)" }}>
                {/* The cat part of the full-screen Figma frame, sized and placed like the still Maximum privacy Mittens (scale 0.76, 6% down) it hands over to. */}
                <FigmaStage style={{ position: "absolute", inset: 0 }} data={maxPrivacyClip} crop={{ x: 476, y: 158, w: 830, h: 830 }} once onEnd={spy.finish} />
              </FadeIn>
            )}
            {mood && (
              <FadeIn key={mood} ms={250} style={{ position: "absolute", inset: 0 }}>
                <FigmaStage style={{ position: "absolute", inset: 0 }} data={moodData(mood, dark)} />
              </FadeIn>
            )}
            <img
              className={styles.calm}
              src={mittensKitten}
              alt=""
              draggable={false}
            />
            <img
              className={styles.excited}
              src={mittensKittenExcited}
              alt=""
              draggable={false}
            />
            <img className={styles.darkMode} src={mittensDarkMode} alt="" draggable={false} />
            <img className={styles.maxPrivacy} src={mittensMaxPrivacy} alt="" draggable={false} />
          </div>
        )}
      </div>
    </div>
  );
}
