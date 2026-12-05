// @pipeline ui
/**
 * Settings → Recovery phrase: shows the selected wallet's 12 or 24 words again after the wallet's PIN.
 * Warnings first, then a "nobody is watching" tick and the PIN. The backend (`wallet.showPhrase`) decrypts
 * them; here they live only in this component's state, can't be selected or copied, hide on their own after
 * 60 seconds and are dropped when the screen closes or the wallet changes.
 */
import { useEffect, useState, type SyntheticEvent } from "react";
import { PinInput, PIN_LENGTH } from "@/components/PinInput";
import { isWrongPinError, recordWrongPinAttempt, resetPinAttempts } from "@/lib/pinLockout";
import { useCurrentAccount, walletApi } from "@/features/wallet";
import { showPhrase } from "../phraseApi";
import styles from "./PhraseSection.module.css";
import { COMPUTER } from "@/lib/phone";

const AUTO_HIDE_S = 60;
const block = (e: SyntheticEvent) => e.preventDefault();

export function PhraseSection() {
  const { currentWallet, isMock } = useCurrentAccount();
  const name = currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  const [seen, setSeen] = useState(false);
  const [pin, setPin] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [left, setLeft] = useState(AUTO_HIDE_S);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Words are never kept past the wallet they belong to, a hide, or this screen closing.
  useEffect(() => {
    setWords(null);
    setPin("");
    setSeen(false);
    setError("");
    return () => setWords(null);
  }, [name]);

  useEffect(() => {
    if (!words) return;
    setLeft(AUTO_HIDE_S);
    const timer = setInterval(() => setLeft((s) => s - 1), 1000);
    return () => clearInterval(timer);
  }, [words]);

  useEffect(() => {
    if (words && left <= 0) setWords(null);
  }, [words, left]);

  if (isMock || !currentWallet || !name) {
    return <p className={styles.note}>Open the PAWS desktop app with a wallet to see its recovery phrase.</p>;
  }
  if (currentWallet.kind === "privateKey") {
    return <p className={styles.note}>This wallet was imported from a private key, so it has no recovery phrase.</p>;
  }

  async function reveal() {
    if (!name || pin.length !== PIN_LENGTH || busy) return;
    const entered = pin;
    setPin("");
    setBusy(true);
    setError("");
    try {
      setWords(await showPhrase(name, entered));
      resetPinAttempts();
    } catch (e) {
      if (isWrongPinError(e)) {
        const res = await recordWrongPinAttempt();
        setError(res.locked ? "Too many wrong PIN attempts. The app is locked." : `That PIN didn't work. ${res.remaining} ${res.remaining === 1 ? "attempt" : "attempts"} left before the app locks.`);
      } else {
        setError(walletApi.errorMessage(e));
      }
    } finally {
      setBusy(false);
    }
  }

  if (words) {
    return (
      <div className={styles.section}>
        <div className={styles.head}>
          <span className={styles.note}>
            {words.length} words for {currentWallet.name}. Hiding in {left}s.
          </span>
          <button type="button" className={styles.button} onClick={() => setWords(null)}>
            Hide
          </button>
        </div>
        <ol className={styles.grid} onCopy={block} onCut={block} onDragStart={block} onContextMenu={block}>
          {words.map((w, i) => (
            <li key={i} className={styles.word}>
              <span className={styles.index}>{String(i + 1).padStart(2, "0")}</span> {w}
            </li>
          ))}
        </ol>
        <p className={styles.note}>Write them on paper. Do not take a screenshot or copy them anywhere on this {COMPUTER}.</p>
      </div>
    );
  }

  return (
    <div className={styles.section}>
      <ul className={styles.warnings}>
        <li>Anyone who has these words can take all the money in {currentWallet.name}, from anywhere.</li>
        <li>PAWS and Mittens will never ask you for them, in chat or anywhere else.</li>
        <li>If you lose them and this {COMPUTER}, there is no way to get the wallet back.</li>
        <li>Never type them into a website, send them in a message or save a picture of them.</li>
      </ul>
      <label className={styles.check}>
        <input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} />
        <span>I understand. No one can see my screen right now.</span>
      </label>
      {seen && (
        <>
          <PinInput label={`PIN for ${currentWallet.name}`} value={pin} onChange={setPin} onComplete={() => void reveal()} invalid={Boolean(error)} />
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button type="button" className={styles.primary} disabled={busy || pin.length !== PIN_LENGTH} onClick={() => void reveal()}>
            {busy ? "Checking…" : "Show my words"}
          </button>
        </>
      )}
    </div>
  );
}
