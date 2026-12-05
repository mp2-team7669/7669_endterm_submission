/**
 * A draft from Mittens with its way to approval: shows the compact Rust clear-signing review card
 * inline once reviewed (falling back to the prepared ReviewCard when offline/demo), then opens the
 * PIN dialog (features/actions PinApproval), then signs (../sign.ts). Under the review: the paying account's
 * balance after this transaction, from the review's own effects (../balanceAfter.ts).
 */
import { useEffect, useState } from "react";
import { approveLabel, PinApproval, prepareSend, SigningReviewCard } from "@/features/actions";
import { useContactsStore } from "@/features/contacts";
import { call, type SigningReview } from "@/lib/backend";
import { balancesAfter, type BalanceAfter } from "../balanceAfter";
import { reviewDraft, signDraft, type SignableDraft, type SignResult } from "../sign";
import { NO_MARKS, ReviewCard, type CardMarks, type ReviewCardData, type ReviewStatus } from "./ReviewCard";
import cardStyles from "./ReviewCard.module.css";
import { ReviewFooter } from "./ReviewFooter";

interface DraftApprovalProps {
  review: ReviewCardData;
  status: ReviewStatus;
  note?: string | undefined;
  explorerUrl?: string | null | undefined;
  marks?: CardMarks;
  /** The prepared transaction and the wallet it was prepared for; null for demo replies. */
  signable: { draft: SignableDraft; wallet: string; document?: { sessionId: string; docKey: string } } | null;
  signDisabledReason?: string | null;
  /** Re-prepare a send draft right before signing (e.g. later items in a batch after an earlier tx advanced the nonce). */
  refreshBeforeSign?: boolean;
  onResult: (result: SignResult) => void;
}

const isFresh = (r: SigningReview | null) =>
  r !== null && (r.expiresAtMs === null || r.expiresAtMs > Date.now() + 3_000);

export function DraftApproval({ review, status, note, explorerUrl = null, marks = NO_MARKS, signable, signDisabledReason = null, refreshBeforeSign = false, onResult }: DraftApprovalProps) {
  const [pinOpen, setPinOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [signing, setSigning] = useState<SigningReview | null>(null);
  const [activeDraft, setActiveDraft] = useState<SignableDraft | null>(signable?.draft ?? null);
  const [confirmingContact, setConfirmingContact] = useState(false);

  useEffect(() => {
    setActiveDraft(signable?.draft ?? null);
  }, [signable?.draft]);

  const contacts = useContactsStore((s) => s.contacts);
  const origins = useContactsStore((s) => s.origins);
  const loadContacts = useContactsStore((s) => s.load);
  const confirmOrigin = useContactsStore((s) => s.confirmOrigin);

  useEffect(() => {
    if (marks.origin && contacts.length === 0) void loadContacts();
  }, [marks.origin, contacts.length, loadContacts]);

  const recipientAddr = review.recipient?.address.toLowerCase();
  const matchingContact = recipientAddr ? contacts.find((c) => c.address.toLowerCase() === recipientAddr) : undefined;
  const isAlreadyConfirmed = matchingContact ? origins[matchingContact.id]?.confirmedAt != null : false;
  const effectiveMarks = isAlreadyConfirmed ? { ...marks, origin: null } : marks;

  async function handleConfirmContact() {
    if (!matchingContact || confirmingContact) return;
    setConfirmingContact(true);
    try {
      await confirmOrigin(matchingContact.id);
    } finally {
      setConfirmingContact(false);
    }
  }

  const wallet = signable?.wallet;
  const draftId = signable?.draft.preview.id;
  useEffect(() => {
    let active = true;
    if (!signable || status !== "ready" || signable.draft.preview.expiresAt < Date.now() + 3_000) return;
    void reviewDraft(signable.wallet, signable.draft, review).then(
      (res) => {
        if (active && res.kind === "review") setSigning(res.review);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [wallet, draftId, status]); // eslint-disable-line react-hooks/exhaustive-deps

  // The paying account's balances, read once per review; a failed read just leaves the line out.
  const [after, setAfter] = useState<BalanceAfter[]>([]);
  const payer = signing?.from;
  const effects = signing?.effects;
  useEffect(() => {
    let active = true;
    setAfter([]);
    if (!payer || !effects?.length || status !== "ready") return;
    void call<{ symbol: string; balance: string | null }[]>("balances", { address: payer }).then(
      (b) => {
        if (active) setAfter(balancesAfter(effects, b));
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [payer, effects, status]);

  async function sign() {
    if (signDisabledReason || reviewing) return;
    if (!signable) {
      onResult({ status: "confirmed", note: "Demo: nothing was signed or sent." });
      return;
    }
    const baseDraft = activeDraft ?? signable.draft;
    const needsRePrepare = refreshBeforeSign && baseDraft.kind === "send" && !signable.document;
    if (!needsRePrepare && isFresh(signing) && baseDraft.preview.expiresAt >= Date.now() + 3_000) {
      setPinOpen(true);
      return;
    }
    setReviewing(true);
    try {
      let draftToReview: SignableDraft = baseDraft;
      if (needsRePrepare && baseDraft.kind === "send") {
        const fresh = await prepareSend(signable.wallet, baseDraft.preview.from, baseDraft.preview.to, baseDraft.preview.amount);
        draftToReview = { kind: "send", preview: fresh };
        setActiveDraft(draftToReview);
      }
      const checked = await reviewDraft(signable.wallet, draftToReview, review);
      if (checked.kind === "expired") {
        onResult({ status: "expired" });
        return;
      }
      setSigning(checked.review);
      setPinOpen(true);
    } catch (e) {
      onResult({ status: "failed", note: e instanceof Error ? e.message : String(e) });
    } finally {
      setReviewing(false);
    }
  }

  async function approve(pin: string, onStep: (s: string) => void, bucketId?: string) {
    if (!signable || !signing?.signable) return;
    const currentDraft = activeDraft ?? signable.draft;
    const submitted = (pending: SignResult) => {
      setPinOpen(false);
      onResult(pending);
    };
    // A wrong PIN throws here, and the dialog stays open showing why.
    const result = await signDraft(signable.wallet, currentDraft, pin, onStep, submitted, signing.digest, signable.document, bucketId ? { bucketId } : {});
    setPinOpen(false);
    onResult(result);
  }

  /** Closing a blocked review marks the card as not sent, with Rust's reason. */
  function closePin() {
    setPinOpen(false);
    if (signing && !signing.signable) onResult({ status: "failed", note: signing.blockReasons[0] ?? "PAWS stopped this before signing." });
  }

  return (
    <>
      {signing ? (
        <section className={cardStyles.card} data-status={status} aria-label="Review transaction">
          {effectiveMarks.collision.length > 0 && (
            <div className={cardStyles.collision} role="alert">
              {effectiveMarks.collision.map((l) => (
                <p key={l}>{l}</p>
              ))}
            </div>
          )}
          <SigningReviewCard review={signing} compact />
          {after.length > 0 && (
            <dl className={cardStyles.rows} aria-label="Balance after this transaction">
              {after.map((b) => (
                <div key={b.asset} className={cardStyles.row}>
                  <dt>{b.asset} left after this</dt>
                  <dd>{b.after.startsWith("-") ? `not enough: short by ${b.after.slice(1)} ${b.asset}` : `${b.atLeast ? "at least " : ""}${b.after} ${b.asset}`}</dd>
                </div>
              ))}
            </dl>
          )}
          {effectiveMarks.origin && (
            <div className={cardStyles.originRow}>
              <p className={cardStyles.origin} role="note">
                {effectiveMarks.origin}
              </p>
              {matchingContact && (
                <button type="button" className={cardStyles.confirmContact} onClick={() => void handleConfirmContact()} disabled={confirmingContact}>
                  {confirmingContact ? "Confirming…" : "Confirm contact"}
                </button>
              )}
            </div>
          )}
          <ReviewFooter
            status={status}
            note={note}
            explorerUrl={explorerUrl}
            button={signing.signable ? approveLabel(signing) : "Blocked"}
            signDisabledReason={!signing.signable ? (signing.blockReasons[0] ?? "PAWS stopped this before signing.") : signDisabledReason}
            onSign={sign}
            onCancel={() => onResult({ status: "cancelled" })}
          />
        </section>
      ) : (
        <ReviewCard
          review={review}
          status={status}
          note={note}
          explorerUrl={explorerUrl}
          marks={effectiveMarks}
          signDisabledReason={signDisabledReason}
          onConfirmContact={matchingContact && effectiveMarks.origin ? () => void handleConfirmContact() : undefined}
          confirmingContact={confirmingContact}
          onSign={sign}
          onCancel={() => onResult({ status: "cancelled" })}
        />
      )}
      <PinApproval open={pinOpen} buckets={(activeDraft ?? signable?.draft)?.kind !== "swap"} review={signing} notes={[...effectiveMarks.collision, ...(effectiveMarks.origin ? [effectiveMarks.origin] : [])]} onApprove={approve} onCancel={closePin} />
    </>
  );
}
