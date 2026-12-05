// @pipeline sign
/**
 * Gift screen inside ActionPanel: create + share a gift link in one PIN approval, claim a gift
 * from the clipboard (or pending OS-opened link), and manage/take back gifts this wallet funded.
 */
import { CopiedTag } from "@/components/CopiedTag";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { SegmentedTabs } from "@/components/SegmentedTabs";
import { Toggle } from "@/components/Toggle";
import {
  cleanAmountInput,
  ExpiredError,
  FlowHeader,
  formatWeiToEth,
  parseAmount,
  PinApproval,
  TokenHero,
  type ApprovalSummary,
  type RealContext,
} from "@/features/actions";
import { formatAmount, formatUsd, useCurrentAccount, walletApi, type TokenHolding } from "@/features/wallet";
import type { ClaimDone, ClaimOpened, ClaimedGiftView, GiftShared, GiftView, SendPreview, SigningReview } from "@/lib/backend";
import { openExternal } from "@/lib/opener";
import {
  claimGiftFromClipboard,
  explorerTxUrl,
  formatGiftDate,
  giftAmountLabel,
  giftIsOpen,
  giftPrivacyCopy,
  giftStatusLabel,
  isGiftStaleUnclaimed,
  listClaimedGifts,
  listGifts,
  listOpenClaims,
  openGiftLink,
  needsGiftRecheck,
  prepareGiftFunding,
  shareGiftAgain,
  takeBackGift,
} from "./api";
import { ClaimCard } from "./ClaimCard";
import { useGiftJobStore } from "./giftJob";
import styles from "./gift.module.css";

type GiftTab = "create" | "claim" | "history";

const tabs: { value: GiftTab; label: string }[] = [
  { value: "create", label: "Send gift" },
  { value: "claim", label: "Claim" },
  { value: "history", label: "My gifts" },
];

type HistoryPinAction = { kind: "shareAgain"; gift: GiftView } | { kind: "takeBack"; gift: GiftView };

interface GiftFlowProps {
  tokens: TokenHolding[];
  from: string;
  real?: RealContext;
  onClose: () => void;
}

const FALLBACK_ETH: TokenHolding = { id: "eth", name: "Ethereum", symbol: "ETH", network: "Sepolia", balance: 0, priceUsd: 0, change24hPct: 0, priceKnown: false };

export function GiftFlow({ tokens, from, real, onClose }: GiftFlowProps) {
  const amountId = useId();
  const { currentWallet, account } = useCurrentAccount();
  const [tab, setTab] = useState<GiftTab>("create");

  // Create gift state
  const ethToken = tokens.find((t) => t.symbol === "ETH") ?? FALLBACK_ETH;
  const [amountText, setAmountText] = useState("");
  const [protect, setProtect] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<{ giftAddress: string; preview: SendPreview; review: SigningReview } | null>(null);
  const [pinOpen, setPinOpen] = useState(false);
  const [recheckOpen, setRecheckOpen] = useState(false);

  // Claim state
  const linkId = useId();
  const [openClaims, setOpenClaims] = useState<ClaimOpened[]>([]);
  const [selectedClaim, setSelectedClaim] = useState<ClaimOpened | null>(null);
  const [clipboardBusy, setClipboardBusy] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [pastedLink, setPastedLink] = useState("");
  const [showLink, setShowLink] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);

  // History ("My gifts": sent + claimed) state
  const [gifts, setGifts] = useState<GiftView[]>([]);
  const [claimedGifts, setClaimedGifts] = useState<ClaimedGiftView[]>([]);
  const [giftsLoading, setGiftsLoading] = useState(false);
  const [giftsError, setGiftsError] = useState<string | null>(null);
  const [pinAction, setPinAction] = useState<HistoryPinAction | null>(null);
  const [reshared, setReshared] = useState<GiftShared | null>(null);
  const [takenBack, setTakenBack] = useState<{ index: number; done: ClaimDone } | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setPrepared(null);
    setPrepareError(null);
  }, [amountText, from, protect]);

  const reloadHistory = useCallback(async () => {
    if (!real) return;
    setGiftsLoading(true);
    setGiftsError(null);
    try {
      const [sent, claimed] = await Promise.all([listGifts(real.walletId), listClaimedGifts(real.walletId)]);
      if (mounted.current) {
        setGifts(sent);
        setClaimedGifts(claimed);
      }
    } catch (e) {
      if (mounted.current) setGiftsError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setGiftsLoading(false);
    }
  }, [real]);

  const refreshClaims = useCallback(async () => {
    try {
      const rows = await listOpenClaims();
      if (mounted.current) setOpenClaims(rows);
    } catch {
      // keep existing list when backend isn't reachable
    }
  }, []);

  useEffect(() => {
    if (!real) return;
    if (tab === "history") void reloadHistory();
    if (tab === "claim") void refreshClaims();
  }, [tab, real, reloadHistory, refreshClaims]);

  if (!real) {
    return (
      <>
        <FlowHeader title="Gift" onBack={onClose} />
        <div className={styles.body}>
          <div className={styles.noticeCard}>
            <strong>Desktop app required</strong>
            <p>Gift links derive keys, copy links privately to your clipboard, and sweep on chain using your local wallet core in the desktop app.</p>
          </div>
        </div>
        <button type="button" className={styles.primary} onClick={onClose}>
          Done
        </button>
      </>
    );
  }

  const walletId = real.walletId;
  const onSettled = real.onSettled;
  const plainAccounts = currentWallet?.accounts ?? [];
  const privacy = giftPrivacyCopy(protect);

  const amount = parseAmount(amountText);
  const tooMuch = amount > ethToken.balance;
  const canContinue = amount > 0 && !tooMuch && !preparing;
  const priceKnown = ethToken.priceKnown !== false;

  async function startCreateReview() {
    if (!canContinue) return;
    setPreparing(true);
    setPrepareError(null);
    try {
      const next = await prepareGiftFunding(walletId, from, amountText);
      if (!mounted.current) return;
      setPrepared(next);
      setPinOpen(true);
    } catch (e) {
      // Restore recovery hasn't run (or the next gift account is used): the PIN runs the check, then Continue again.
      if (needsGiftRecheck(e)) {
        if (mounted.current) setRecheckOpen(true);
        return;
      }
      if (mounted.current) setPrepareError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setPreparing(false);
    }
  }

  async function approveCreate(pin: string, onStep: (s: string) => void) {
    if (!prepared) throw new Error("Gift transaction is not prepared.");
    try {
      onStep("Checking your PIN…");
      await useGiftJobStore.getState().startFund({
        walletId,
        preview: prepared.preview,
        pin,
        reviewedDigest: prepared.review.digest,
        protect,
        onSettled,
      });
      if (!mounted.current) return;
      setPinOpen(false);
      onClose();
    } catch (e) {
      if (e instanceof ExpiredError) {
        const refreshed = await prepareGiftFunding(walletId, from, amountText);
        if (mounted.current) setPrepared(refreshed);
      }
      throw e;
    }
  }

  async function openFromClipboard() {
    if (clipboardBusy || pasteBusy) return;
    setClipboardBusy(true);
    setClipboardError(null);
    setPasteError(null);
    try {
      const opened = await claimGiftFromClipboard();
      if (mounted.current) setSelectedClaim(opened);
    } catch (e) {
      if (mounted.current) setClipboardError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setClipboardBusy(false);
    }
  }

  async function openFromPaste() {
    const trimmed = pastedLink.trim();
    if (!trimmed || pasteBusy || clipboardBusy) return;
    setPasteBusy(true);
    setPasteError(null);
    setClipboardError(null);
    try {
      const opened = await openGiftLink(trimmed);
      if (!mounted.current) return;
      setPastedLink("");
      setShowLink(false);
      setSelectedClaim(opened);
    } catch (e) {
      if (mounted.current) setPasteError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setPasteBusy(false);
    }
  }

  const historyPinSummary: ApprovalSummary | undefined = pinAction
    ? pinAction.kind === "shareAgain"
      ? {
          amount: giftAmountLabel(pinAction.gift.amountWei, (w) => formatWeiToEth(w, 8)),
          caption: `Copy link again · ${shortenAddress(pinAction.gift.address)}`,
          rows: [
            { label: "Gift", value: `#${pinAction.gift.index + 1}` },
            { label: "Protection", value: pinAction.gift.protected === false ? "Bearer link (no code)" : "New 5-word code dialog" },
          ],
          notes: ["Derives this gift's link locally from your root key and clears the clipboard after 60 s."],
        }
      : {
          amount: giftAmountLabel(pinAction.gift.amountWei, (w) => formatWeiToEth(w, 8)),
          caption: `Take back gift #${pinAction.gift.index + 1} to main`,
          rows: [
            { label: "Gift account", value: shortenAddress(pinAction.gift.address) },
            { label: "Network", value: "Sepolia" },
            { label: "Network fee", value: "Paid from the gift" },
          ],
          notes: ["Sweeps any remaining balance back to your wallet's main account."],
        }
    : undefined;

  return (
    <>
      <FlowHeader title="Gift" onBack={onClose} />
      <div className={styles.tabs}>
        <SegmentedTabs
          tabs={tabs}
          value={tab}
          onChange={(next) => {
            setTab(next);
            setClipboardError(null);
          }}
          label="Gift sections"
          idPrefix="gift-tabs"
        />
      </div>

      <div className={styles.body} role="tabpanel" id={`gift-tabs-panel-${tab}`} aria-labelledby={`gift-tabs-tab-${tab}`}>
        {tab === "create" && (
          <>
            <TokenHero token={ethToken} />
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor={amountId}>
                Gift amount (ETH only)
              </label>
              <div className={styles.inputWrap}>
                <input
                  id={amountId}
                  inputMode="decimal"
                  placeholder="0"
                  autoComplete="off"
                  value={amountText}
                  onChange={(e) => setAmountText(cleanAmountInput(e.target.value))}
                  aria-invalid={tooMuch}
                />
                <span className={styles.suffix}>ETH</span>
              </div>
              <div className={styles.hint}>
                <span>{formatAmount(ethToken.balance)} ETH available (claimer gas comes from the gift)</span>
              </div>
              {tooMuch && <p className={styles.error}>That&apos;s more ETH than you have.</p>}
              {priceKnown && amount > 0 && <p className={styles.muted}>≈ {formatUsd(amount * ethToken.priceUsd)}</p>}
            </div>

            <div className={styles.toggleRow}>
              <div className={styles.toggleCopy}>
                <span className={styles.toggleTitle}>Protect with a 5-word code</span>
                <span className={styles.toggleHint}>
                  {protect ? "PAWS shows a 5-word code in a native dialog to send separately." : "Off: bearer link — anyone who opens the link can claim it."}
                </span>
              </div>
              <Toggle checked={protect} onChange={setProtect} label="Protect with a 5-word code" />
            </div>

            <div className={styles.noticeCard}>
              <p>
                <strong>{privacy.warning}</strong>
              </p>
              <p>{privacy.publicInfo}</p>
              <p>{privacy.privateInfo}</p>
            </div>

            {prepareError && (
              <p className={styles.error} role="alert">
                {prepareError}
              </p>
            )}
          </>
        )}

        {tab === "claim" && (
          selectedClaim ? (
            <ClaimCard
              claim={selectedClaim}
              walletId={walletId}
              accounts={plainAccounts}
              defaultTo={account?.address}
              onOpenSent={() => {
                setSelectedClaim(null);
                setTab("history");
              }}
              onSettled={onSettled}
              onClose={() => {
                setSelectedClaim(null);
                void refreshClaims();
              }}
            />
          ) : (
            <GiftClaimEntry
              linkId={linkId}
              pastedLink={pastedLink}
              showLink={showLink}
              clipboardBusy={clipboardBusy}
              clipboardError={clipboardError}
              pasteBusy={pasteBusy}
              pasteError={pasteError}
              openClaims={openClaims}
              onPastedLinkChange={(value) => {
                setPastedLink(value);
                if (pasteError) setPasteError(null);
              }}
              onToggleShowLink={() => setShowLink((v) => !v)}
              onClaimFromClipboard={() => void openFromClipboard()}
              onOpenPastedLink={() => void openFromPaste()}
              onSelectClaim={setSelectedClaim}
            />
          )
        )}

        {tab === "history" && (
          <GiftHistoryBody
            gifts={gifts}
            claimedGifts={claimedGifts}
            accounts={plainAccounts}
            loading={giftsLoading}
            error={giftsError}
            reshared={reshared}
            takenBack={takenBack}
            onShareAgain={(gift) => setPinAction({ kind: "shareAgain", gift })}
            onTakeBack={(gift) => setPinAction({ kind: "takeBack", gift })}
            onOpenExplorer={(hash) => void openExternal(explorerTxUrl(hash))}
          />
        )}
      </div>

      {tab === "create" && (
        <button type="button" className={styles.primary} disabled={!canContinue} onClick={() => void startCreateReview()}>
          {preparing ? "Checking fees and balance…" : "Continue"}
        </button>
      )}

      <PinApproval
        open={pinOpen}
        review={prepared?.review ?? null}
        onCancel={() => setPinOpen(false)}
        onApprove={approveCreate}
      />

      <PinApproval
        open={recheckOpen}
        summary={{
          amount: "Gift check",
          caption: "Check which gift accounts this wallet already used",
          rows: [{ label: "Network", value: "Sepolia" }],
          notes: [
            "Before a new gift, PAWS reads its gift accounts on chain so none is ever reused (needed once after creating or restoring a wallet).",
            "Nothing is sent or signed.",
          ],
        }}
        onCancel={() => setRecheckOpen(false)}
        onApprove={async (pin, onStep) => {
          onStep("Checking your PIN…");
          await useGiftJobStore.getState().startRecheck({ walletId, pin, onSettled });
          if (!mounted.current) return;
          setRecheckOpen(false);
          onClose();
        }}
      />

      <PinApproval
        open={pinAction !== null}
        summary={historyPinSummary}
        onCancel={() => setPinAction(null)}
        onApprove={async (pin, onStep) => {
          if (!pinAction) throw new Error("Nothing selected.");
          if (pinAction.kind === "shareAgain") {
            onStep("Deriving gift link…");
            const shared = await shareGiftAgain(walletId, pinAction.gift.index, pin);
            if (!mounted.current) return;
            setReshared(shared);
            setTakenBack(null);
            setPinAction(null);
          } else {
            onStep("Sweeping unclaimed gift back to main…");
            const done = await takeBackGift(walletId, pinAction.gift.index, pin);
            if (!mounted.current) return;
            setTakenBack({ index: pinAction.gift.index, done });
            setReshared(null);
            setPinAction(null);
            onSettled();
            void reloadHistory();
          }
        }}
      />
    </>
  );
}

interface GiftHistoryBodyProps {
  gifts: GiftView[];
  claimedGifts: ClaimedGiftView[];
  accounts?: { name: string; address: string }[];
  loading?: boolean;
  error?: string | null;
  reshared?: GiftShared | null;
  takenBack?: { index: number; done: ClaimDone } | null;
  onShareAgain: (gift: GiftView) => void;
  onTakeBack: (gift: GiftView) => void;
  onOpenExplorer: (hash: string) => void;
}

function accountLabel(accounts: { name: string; address: string }[], address: string): string {
  const lower = address.toLowerCase();
  const match = accounts.find((a) => a.address.toLowerCase() === lower);
  return match ? `${match.name} · ${shortenAddress(address)}` : shortenAddress(address);
}

export function GiftHistoryBody({
  gifts,
  claimedGifts,
  accounts = [],
  loading = false,
  error = null,
  reshared = null,
  takenBack = null,
  onShareAgain,
  onTakeBack,
  onOpenExplorer,
}: GiftHistoryBodyProps) {
  return (
    <div className={styles.card}>
      {reshared && (
        <div className={styles.statusBox} role="status">
          <p>
            <CopiedTag /> The link for <span className={styles.mono}>{shortenAddress(reshared.address)}</span> is on your clipboard (clears in{" "}
            {reshared.clearsInSeconds} s).
          </p>
          {reshared.protected && <p>A fresh 5-word code was shown. Share it separately from the link.</p>}
        </div>
      )}
      {takenBack && (
        <div className={styles.statusBox} role="status">
          <p>
            <strong>Take-back submitted</strong> for gift #{takenBack.index + 1} (<span className={styles.mono}>{shortenAddress(takenBack.done.hash, 8, 6)}</span>).
          </p>
          <button type="button" className={styles.explorerLink} onClick={() => onOpenExplorer(takenBack.done.hash)}>
            View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
          </button>
        </div>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <p className={styles.muted} role="status">
          Loading gifts…
        </p>
      ) : (
        <>
          <section className={styles.field}>
            <h3 className={styles.sectionTitle}>Sent gifts</h3>
            {gifts.length === 0 ? (
              <p className={styles.muted}>No gifts sent from this wallet yet.</p>
            ) : (
              <ul className={styles.list}>
                {gifts.map((g) => {
                  const closed = !giftIsOpen(g.status);
                  const stale = !closed && isGiftStaleUnclaimed(g);
                  const statusLabel = giftStatusLabel(g.status);
                  return (
                    <li key={g.index} className={styles.giftItem}>
                      <div className={styles.giftTop}>
                        <span className={styles.giftAmount}>{giftAmountLabel(g.amountWei, (w) => formatWeiToEth(w, 8))}</span>
                        <div className={styles.giftBadges}>
                          <span className={styles.badge}>{g.protected === null ? "Code unknown" : g.protected ? "5-word code" : "Bearer"}</span>
                          <span className={styles.badge} data-tone={closed ? "done" : stale ? "warn" : undefined}>
                            {statusLabel}
                          </span>
                        </div>
                      </div>
                      <div className={styles.giftMeta}>
                        <span>Gift #{g.index + 1}</span>
                        <span>{formatGiftDate(g.createdAt)}</span>
                        <span className={styles.mono}>{shortenAddress(g.address)}</span>
                      </div>
                      {stale && <p className={styles.giftReminder}>Unclaimed after 7 days — you can take it back anytime.</p>}
                      {!closed && (
                        <div className={styles.actionsRow}>
                          <button type="button" className={styles.chipButton} onClick={() => onShareAgain(g)}>
                            Copy link again
                          </button>
                          <button
                            type="button"
                            className={`${styles.chipButton} ${styles.chipButtonDanger}`}
                            onClick={() => onTakeBack(g)}
                          >
                            Take back
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className={styles.field}>
            <h3 className={styles.sectionTitle}>Claimed gifts</h3>
            {claimedGifts.length === 0 ? (
              <p className={styles.muted}>No gifts claimed in this wallet yet.</p>
            ) : (
              <ul className={styles.list}>
                {claimedGifts.map((c) => (
                  <li key={c.claimTxHash} className={styles.giftItem}>
                    <div className={styles.giftTop}>
                      <span className={styles.giftAmount}>{formatWeiToEth(c.amountWei, 8)} ETH</span>
                      <div className={styles.giftBadges}>
                        <span className={styles.badge}>{c.protected ? "5-word code" : "Bearer"}</span>
                        <span className={styles.badge} data-tone="done">
                          Claimed
                        </span>
                      </div>
                    </div>
                    <div className={styles.giftMeta}>
                      <span>{formatGiftDate(c.claimedAt)}</span>
                      <span>Into {accountLabel(accounts, c.toAddress)}</span>
                      <span className={styles.mono}>From {shortenAddress(c.address)}</span>
                    </div>
                    <div className={styles.actionsRow}>
                      <button type="button" className={styles.explorerLink} onClick={() => onOpenExplorer(c.claimTxHash)}>
                        View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

interface GiftClaimEntryProps {
  linkId: string;
  pastedLink: string;
  showLink: boolean;
  clipboardBusy: boolean;
  clipboardError: string | null;
  pasteBusy: boolean;
  pasteError: string | null;
  openClaims: ClaimOpened[];
  onPastedLinkChange: (value: string) => void;
  onToggleShowLink: () => void;
  onClaimFromClipboard: () => void;
  onOpenPastedLink: () => void;
  onSelectClaim: (claim: ClaimOpened) => void;
}

export function GiftClaimEntry({
  linkId,
  pastedLink,
  showLink,
  clipboardBusy,
  clipboardError,
  pasteBusy,
  pasteError,
  openClaims,
  onPastedLinkChange,
  onToggleShowLink,
  onClaimFromClipboard,
  onOpenPastedLink,
  onSelectClaim,
}: GiftClaimEntryProps) {
  return (
    <div className={styles.card}>
      <div className={styles.noticeCard}>
        <strong>Claim a gift link</strong>
        <p>Click a paws://gift/v1/... link, copy it and read from your clipboard in Rust, or paste a gift link below if your chat app does not support links.</p>
      </div>
      <button type="button" className={styles.primary} disabled={clipboardBusy || pasteBusy} onClick={onClaimFromClipboard}>
        {clipboardBusy ? "Reading clipboard…" : "Claim from clipboard"}
      </button>
      {clipboardError && (
        <p className={styles.error} role="alert">
          {clipboardError}
        </p>
      )}
      <form
        className={styles.field}
        onSubmit={(e) => {
          e.preventDefault();
          onOpenPastedLink();
        }}
      >
        <label className={styles.fieldLabel} htmlFor={linkId}>
          Or paste a gift link
        </label>
        <div className={styles.inputWrap}>
          <input
            id={linkId}
            type={showLink ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            placeholder="paws://gift/v1/..."
            value={pastedLink}
            disabled={pasteBusy}
            onChange={(e) => onPastedLinkChange(e.target.value)}
          />
          <button
            type="button"
            className={styles.revealBtn}
            onClick={onToggleShowLink}
            aria-label={showLink ? "Hide gift link" : "Show gift link"}
          >
            {showLink ? "Hide" : "Show"}
          </button>
        </div>
        {pasteError && (
          <p className={styles.error} role="alert">
            {pasteError}
          </p>
        )}
        <button type="submit" className={styles.chipButton} disabled={!pastedLink.trim() || clipboardBusy || pasteBusy}>
          {pasteBusy ? "Opening gift link…" : "Open gift link"}
        </button>
      </form>
      {openClaims.length > 0 && (
        <div className={styles.field}>
          <p className={styles.small}>Waiting opened links</p>
          <ul className={styles.list}>
            {openClaims.map((c) => (
              <li key={c.claimId} className={styles.giftItem}>
                <div className={styles.giftTop}>
                  <span className={styles.giftAmount}>Opened gift</span>
                  <span className={styles.badge}>{c.needsCode ? "Code required" : "Ready"}</span>
                </div>
                <button type="button" className={styles.chipButton} onClick={() => onSelectClaim(c)}>
                  Review &amp; claim
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
