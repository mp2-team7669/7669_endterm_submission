/**
 * Side menu → Wallets → Signings: write a text or choose a document, approve with the PIN, and the
 * selected account signs it (off-chain, nothing is sent). The result shows who signed and the
 * signature, each with a copy button, and offers the original file unchanged plus its .sig.txt,
 * saved to Downloads with a note at the bottom right (Open file, Open in folder). Back from the
 * result returns to the empty form; back from the form goes home.
 * Demo wallets (browser preview) can't sign: there is no key to sign with.
 */
import { useRef, useState, type ChangeEvent } from "react";
import { AddressChip } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { SegmentedTabs } from "@/components/SegmentedTabs";
import { CopyButton, PinApproval } from "@/features/actions";
import { useCurrentAccount } from "@/features/wallet";
import { saveToDownloads, type SavedFile } from "@/lib/downloads";
import { MAX_FILE_BYTES, sha256Hex, signatureFileText, signWithPin, type SignRequest, type Signed } from "../api";
import { DownloadToast } from "./DownloadToast";
import styles from "./SigningPanel.module.css";
import { COMPUTER } from "@/lib/phone";

type Kind = "text" | "document";
type Doc = { file: File; sha256: string | null; error: string | null };
interface Result {
  signed: Signed;
  signedAt: Date;
  original: { name: string; data: Blob };
}
interface Approval {
  walletId: string;
  address: string;
  accountName: string;
  request: SignRequest;
  original: Result["original"];
}

const TABS = [
  { value: "text" as const, label: "Text" },
  { value: "document" as const, label: "Document" },
];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SigningPanel({ onBack }: { onBack: () => void }) {
  const { isMock, account, currentWallet } = useCurrentAccount();
  const [kind, setKind] = useState<Kind>("text");
  const [text, setText] = useState("");
  const [doc, setDoc] = useState<Doc | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [saved, setSaved] = useState<SavedFile | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const walletId = currentWallet?.id;
  const request: SignRequest | null =
    kind === "text" ? (text.trim() ? { kind: "text", text } : null) : doc?.sha256 ? { kind: "document", name: doc.file.name, size: doc.file.size, sha256: doc.sha256 } : null;
  const canSign = !isMock && !!walletId && !!account && request !== null;

  async function chooseFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // choosing the same file again still fires
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setDoc({ file, sha256: null, error: `That file is too large (over ${formatSize(MAX_FILE_BYTES)}).` });
      return;
    }
    setDoc({ file, sha256: null, error: null });
    try {
      const sha256 = await sha256Hex(file);
      setDoc((d) => (d?.file === file ? { ...d, sha256 } : d));
    } catch {
      setDoc((d) => (d?.file === file ? { ...d, error: "Couldn't read that file." } : d));
    }
  }

  function review() {
    if (!request || !walletId || !account) return;
    const original = request.kind === "text" ? { name: "message.txt", data: new Blob([request.text], { type: "text/plain;charset=utf-8" }) } : doc ? { name: doc.file.name, data: doc.file } : null;
    if (original) setApproval({ walletId, address: account.address, accountName: account.name, request, original });
  }

  async function approve(pin: string) {
    if (!approval) return;
    const signed = await signWithPin(approval.walletId, pin, approval.address, approval.request);
    setResult({ signed, signedAt: new Date(), original: approval.original });
    setApproval(null);
  }

  function reset() {
    setResult(null);
    setText("");
    setDoc(null);
  }

  return (
    <Panel variant="plain" className={styles.panel} aria-label="Signings">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={result ? reset : onBack} aria-label={result ? "Back to signing" : "Back to home"}>
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>Signings</h1>
      </div>

      {result ? (
        <SignedView result={result} onAgain={reset} onSaved={setSaved} />
      ) : (
        <>
          <div className={styles.body}>
            <SegmentedTabs tabs={TABS} value={kind} onChange={setKind} label="What to sign" idPrefix="signing" />

            <div role="tabpanel" id={`signing-panel-${kind}`} aria-labelledby={`signing-tab-${kind}`} className={styles.field}>
              {kind === "text" ? (
                <label className={styles.field}>
                  <span className={`${styles.fieldLabel} ${styles.strong}`}>Text to sign</span>
                  <textarea className={styles.textarea} value={text} onChange={(e) => setText(e.target.value)} placeholder="Write the text you want to sign" maxLength={4000} rows={5} />
                  <span className={styles.small}>{text.length} / 4000</span>
                </label>
              ) : (
                <>
                  <span className={`${styles.fieldLabel} ${styles.strong}`}>Document to sign</span>
                  <button type="button" className={styles.drop} onClick={() => fileInput.current?.click()}>
                    <Icon name="paperclip" size={22} />
                    {doc ? (
                      <span className={styles.fileLine}>
                        <span className={styles.fileName}>{doc.file.name}</span>
                        <span className={styles.small}>{formatSize(doc.file.size)}</span>
                      </span>
                    ) : (
                      <span>Choose a file</span>
                    )}
                  </button>
                  <input ref={fileInput} type="file" hidden onChange={(e) => void chooseFile(e)} />
                  {doc?.error ? (
                    <p className={styles.error}>{doc.error}</p>
                  ) : doc && !doc.sha256 ? (
                    <p className={styles.small}>Reading the file…</p>
                  ) : (
                    <p className={styles.small}>The file stays on this {COMPUTER}. Its fingerprint (SHA-256), name and size are what gets signed.</p>
                  )}
                </>
              )}
            </div>

            {account && (
              <div className={styles.accountRow}>
                <span className={`${styles.fieldLabel} ${styles.strong}`}>Signing with {account.name}</span>
                <AddressChip address={account.address} />
              </div>
            )}

            <p className={styles.note}>
              <Icon name="info" size={18} />
              Signing is free and happens on this {COMPUTER}: nothing is sent to the network and no funds move.
            </p>
            {isMock && <p className={styles.error}>Demo wallets can't sign. Open a real wallet in the desktop app.</p>}
          </div>

          <button type="button" className={styles.primary} disabled={!canSign} onClick={review}>
            Sign
          </button>
        </>
      )}

      <PinApproval
        open={approval !== null}
        lines={[
          approval?.request.kind === "document" ? `To sign ${approval.request.name}` : "To sign the text above",
          approval ? `with ${approval.accountName}` : "",
          "Nothing is sent and no funds move.",
        ].filter(Boolean)}
        onApprove={approve}
        onCancel={() => setApproval(null)}
      />
      {saved && <DownloadToast key={saved.path} file={saved} onClose={() => setSaved(null)} />}
    </Panel>
  );
}

function SignedView({ result, onAgain, onSaved }: { result: Result; onAgain: () => void; onSaved: (file: SavedFile) => void }) {
  const { signed, signedAt, original } = result;
  const sigName = `${Array.from(original.name).slice(0, 192).join("")}.sig.txt`;
  const [error, setError] = useState<string | null>(null);

  async function save(name: string, data: Blob) {
    setError(null);
    try {
      const file = await saveToDownloads(name, data);
      if (file) onSaved(file);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <>
      <div className={styles.body}>
        <p className={styles.done}>
          <Icon name="check" size={22} strokeWidth={2.4} />
          Signed
        </p>

        <div className={styles.card}>
          <div className={styles.valueRow}>
            <span className={styles.fieldLabel}>Signed by</span>
            <span className={styles.mono}>{signed.signer}</span>
            <CopyButton text={signed.signer} label="Copy signer address" />
          </div>
          <div className={styles.valueRow}>
            <span className={styles.fieldLabel}>Signature</span>
            <span className={styles.mono}>{signed.signature}</span>
            <CopyButton text={signed.signature} label="Copy signature" />
          </div>
        </div>

        <div className={styles.downloads}>
          <button type="button" className={styles.download} onClick={() => void save(original.name, original.data)}>
            <Icon name="download" size={20} />
            <span className={styles.fileName}>{original.name}</span>
          </button>
          <button type="button" className={styles.download} onClick={() => void save(sigName, new Blob([signatureFileText(signed, original.name, signedAt)], { type: "text/plain;charset=utf-8" }))}>
            <Icon name="download" size={20} />
            <span className={styles.fileName}>{sigName}</span>
          </button>
        </div>
        {error && <p className={styles.error}>{error}</p>}
        <p className={styles.small}>
          {original.name} is unchanged. {sigName} holds only the signature and the exact text that was signed, not the file itself: keep the two together so anyone can check who signed it.
        </p>
      </div>

      <button type="button" className={styles.primary} onClick={onAgain}>
        Sign something else
      </button>
    </>
  );
}
