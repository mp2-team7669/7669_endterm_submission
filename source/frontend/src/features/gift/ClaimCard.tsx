// @pipeline sign
/**
 * Claim card for an opened `paws://gift/v1/...` (or legacy `#`) link (deep link, clipboard, or manual paste).
 *
 * Rust holds the key; the card receives only an opaque `claimId`, unlocks sealed links with the
 * 5-word code, reads the balance from the chain, restricts destinations to this wallet's plain
 * index accounts, and signs the sweep only on explicit PIN approval.
 */
import { useEffect, useId, useRef, useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { formatWeiToEth, PinApproval, SuccessView, type ApprovalSummary } from "@/features/actions";
import { useHoldingsStore, walletApi } from "@/features/wallet";
import type { ClaimDone, ClaimOpened, ClaimView } from "@/lib/backend";
import { openExternal } from "@/lib/opener";
import { claimGift, explorerTxUrl, getClaimView, unlockGiftClaim } from "./api";
import styles from "./gift.module.css";

export interface ClaimDestination {
  index: number;
  name: string;
  address: string;
}

interface ClaimCardProps {
  claim: ClaimOpened;
  walletId: string | null;
  /** Only the wallet's own plain index accounts (never the agent or a stranger). */
  accounts: ClaimDestination[];
  defaultTo?: string;
  onOpenSent?: () => void;
  onSettled?: () => void;
  onClose: () => void;
}

type ViewState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; view: ClaimView };

export function ClaimCard({ claim, walletId, accounts, defaultTo, onOpenSent, onSettled, onClose }: ClaimCardProps) {
  const codeId = useId();
  const destId = useId();
  const [unlocked, setUnlocked] = useState(!claim.needsCode);
  const [code, setCode] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [viewState, setViewState] = useState<ViewState>({ status: "loading" });
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedTo, setSelectedTo] = useState(() => defaultTo && accounts.some((a) => a.address === defaultTo) ? defaultTo : (accounts[0]?.address ?? ""));
  const [pinOpen, setPinOpen] = useState(false);
  const [done, setDone] = useState<ClaimDone | null>(null);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setUnlocked(!claim.needsCode);
    setCode("");
    setUnlockError(null);
    setDone(null);
    setLinkNote(null);
    setPinOpen(false);
  }, [claim.claimId, claim.needsCode]);

  useEffect(() => {
    if (accounts.some((a) => a.address === selectedTo)) return;
    setSelectedTo(defaultTo && accounts.some((a) => a.address === defaultTo) ? defaultTo : (accounts[0]?.address ?? ""));
  }, [accounts, defaultTo, selectedTo]);

  useEffect(() => {
    if (!unlocked) return;
    let active = true;
    setViewState({ status: "loading" });
    getClaimView(claim.claimId, walletId)
      .then((view) => {
        if (active && mounted.current) setViewState({ status: "ready", view });
      })
      .catch((e) => {
        if (active && mounted.current) setViewState({ status: "error", message: walletApi.errorMessage(e) });
      });
    return () => {
      active = false;
    };
  }, [claim.claimId, unlocked, reloadTick, walletId]);

  async function unlock() {
    const trimmed = code.trim();
    if (!trimmed || unlocking) return;
    setUnlocking(true);
    setUnlockError(null);
    try {
      await unlockGiftClaim(claim.claimId, trimmed);
      if (!mounted.current) return;
      setCode("");
      setUnlocked(true);
    } catch (e) {
      if (mounted.current) setUnlockError(walletApi.errorMessage(e));
    } finally {
      if (mounted.current) setUnlocking(false);
    }
  }

  if (!unlocked) {
    return (
      <form
        className={styles.card}
        onSubmit={(e) => {
          e.preventDefault();
          void unlock();
        }}
      >
        <div className={styles.noticeCard}>
          <strong>Protected gift</strong>
          <p>Enter the 5-word gift code to unlock it. Ask the sender for the words separately from the link.</p>
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={codeId}>
            5-word gift code
          </label>
          <div className={styles.inputWrap}>
            <input
              id={codeId}
              type="text"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              placeholder="word1 word2 word3 word4 word5"
              value={code}
              disabled={unlocking}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
            />
          </div>
        </div>
        {unlockError && (
          <p className={styles.error} role="alert">
            {unlockError}
          </p>
        )}
        <button type="submit" className={styles.primary} disabled={!code.trim() || unlocking}>
          {unlocking ? "Checking code…" : "Unlock gift"}
        </button>
        <button type="button" className={styles.secondary} onClick={onClose} disabled={unlocking}>
          Cancel
        </button>
      </form>
    );
  }

  if (viewState.status === "loading") {
    return (
      <div className={styles.card}>
        <p className={styles.muted} role="status">
          Reading gift balance on Sepolia…
        </p>
        <button type="button" className={styles.secondary} onClick={onClose}>
          Cancel
        </button>
      </div>
    );
  }

  if (viewState.status === "error") {
    return (
      <div className={styles.card}>
        <p className={styles.error} role="alert">
          {viewState.message}
        </p>
        <button type="button" className={styles.primary} onClick={() => setReloadTick((t) => t + 1)}>
          Try again
        </button>
        <button type="button" className={styles.secondary} onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  const { view } = viewState;
  const amountEth = formatWeiToEth(view.balanceWei, 8);
  const target = accounts.find((a) => a.address === selectedTo) ?? accounts[0] ?? null;

  if (done) {
    return (
      <SuccessView title="Gift claimed" onDone={onClose}>
        <p className={styles.claimAmount}>{amountEth} ETH</p>
        {target && (
          <p className={styles.sub}>
            Swept into {target.name} · <span className={styles.mono}>{shortenAddress(target.address)}</span>
          </p>
        )}
        <p className={styles.small} role="status">
          Network fee came out of the gift. Transaction <span className={styles.mono}>{shortenAddress(done.hash, 8, 6)}</span>
        </p>
        <button
          type="button"
          className={styles.explorerLink}
          onClick={async () => {
            const r = await openExternal(explorerTxUrl(done.hash));
            setLinkNote(r === "copied" ? "Link copied: paste it in your browser." : r === "failed" ? "Couldn't open the link." : null);
          }}
        >
          View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
        </button>
        {linkNote && <p className={styles.small}>{linkNote}</p>}
      </SuccessView>
    );
  }

  const summary: ApprovalSummary | undefined = target
    ? {
        amount: `${amountEth} ETH`,
        caption: `Sweep gift into ${target.name} · ${shortenAddress(target.address)}`,
        rows: [
          { label: "Gift account", value: shortenAddress(view.address) },
          { label: "Network", value: "Sepolia" },
          { label: "Network fee", value: "Paid from the gift" },
        ],
        notes: ["Signs a full-balance sweep with the gift key so everything after gas lands in your account."],
      }
    : undefined;

  return (
    <>
      <ClaimViewBody
        view={view}
        walletId={walletId}
        accounts={accounts}
        selectedAddress={target?.address ?? ""}
        destId={destId}
        onSelectAddress={setSelectedTo}
        onRefresh={() => setReloadTick((t) => t + 1)}
        onClaim={() => setPinOpen(true)}
        onOpenSent={onOpenSent}
        onClose={onClose}
      />

      <PinApproval
        open={pinOpen}
        summary={summary}
        onCancel={() => setPinOpen(false)}
        onApprove={async (pin, onStep) => {
          if (!walletId || !target) throw new Error("Open a wallet first.");
          onStep("Checking PIN and sweeping gift…");
          const res = await claimGift(claim.claimId, walletId, target.address, pin);
          if (!mounted.current) return;
          setDone(res);
          setPinOpen(false);
          onSettled?.();
          void useHoldingsStore.getState().load(target.address);
        }}
      />
    </>
  );
}

interface ClaimViewBodyProps {
  view: ClaimView;
  walletId: string | null;
  accounts: ClaimDestination[];
  selectedAddress: string;
  destId: string;
  onSelectAddress: (address: string) => void;
  onRefresh: () => void;
  onClaim: () => void;
  onOpenSent?: () => void;
  onClose: () => void;
}

export function ClaimViewBody({
  view,
  walletId,
  accounts,
  selectedAddress,
  destId,
  onSelectAddress,
  onRefresh,
  onClaim,
  onOpenSent,
  onClose,
}: ClaimViewBodyProps) {
  const amountEth = formatWeiToEth(view.balanceWei, 8);

  if (view.ownGift) {
    const resolved = view.resolvedStatus;
    const heading =
      resolved === "claimed"
        ? "Already claimed"
        : resolved === "taken_back"
          ? "Already taken back"
          : resolved === "funding_failed"
            ? "Never funded"
            : resolved === "broadcast_unknown"
              ? "Funding not confirmed"
              : resolved === "swept"
                ? "Already swept"
                : "Your own gift";
    const copy =
      resolved === "claimed"
        ? "Someone already claimed this gift from this wallet. Check Sent gifts for details."
        : resolved === "taken_back"
          ? "You already returned this gift back to your main account."
          : resolved === "funding_failed"
            ? "Its funding never went through, so this link opens an empty gift. Nothing was sent."
            : resolved === "broadcast_unknown"
              ? "The network hasn't confirmed this gift's funding yet. Check Sent gifts again in a moment."
              : resolved === "swept"
                ? "This gift was already swept, but after a restore PAWS can't tell whether it was claimed or taken back."
                : "You created this gift from this wallet. Use Sent gifts → Take back to return it to your main account.";
    return (
      <div className={styles.card}>
        {!resolved && <p className={styles.claimAmount}>{view.empty ? "0 ETH" : `${amountEth} ETH waiting`}</p>}
        <p className={styles.small}>
          Gift account <span className={styles.mono}>{shortenAddress(view.address)}</span>
        </p>
        <div className={styles.noticeCard} role={resolved ? "status" : "alert"}>
          <strong>{heading}</strong>
          <p>{copy}</p>
        </div>
        {onOpenSent && (
          <button type="button" className={styles.primary} onClick={onOpenSent}>
            Go to Sent gifts
          </button>
        )}
        <button type="button" className={onOpenSent ? styles.secondary : styles.primary} onClick={onClose} autoFocus={!onOpenSent}>
          Close
        </button>
      </div>
    );
  }

  if (view.resolvedStatus === "claim_pending") {
    return (
      <div className={styles.card}>
        <p className={styles.small}>Your claim was sent and is waiting for the network to confirm it. It shows under Claimed gifts once it does.</p>
        <div className={styles.actionsRow}>
          <button type="button" className={styles.secondary} onClick={onRefresh}>
            Check again
          </button>
          <button type="button" className={styles.primary} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    );
  }

  if (view.resolvedStatus === "claimed_by_you") {
    return (
      <div className={styles.card}>
        <p className={styles.small}>
          Gift account <span className={styles.mono}>{shortenAddress(view.address)}</span>
        </p>
        <div className={styles.noticeCard} role="status">
          <strong>Already claimed</strong>
          <p>You already claimed this gift into this wallet. Check My gifts → Claimed gifts for details.</p>
        </div>
        {onOpenSent && (
          <button type="button" className={styles.primary} onClick={onOpenSent}>
            Go to My gifts
          </button>
        )}
        <button type="button" className={onOpenSent ? styles.secondary : styles.primary} onClick={onClose} autoFocus={!onOpenSent}>
          Close
        </button>
      </div>
    );
  }

  if (view.resolvedStatus === "swept") {
    return (
      <div className={styles.card}>
        <p className={styles.small}>
          Gift account <span className={styles.mono}>{shortenAddress(view.address)}</span>
        </p>
        <div className={styles.noticeCard} role="status">
          <strong>Already claimed or taken back</strong>
          <p>This one-time gift account has already been swept on Sepolia, so this link can no longer be claimed.</p>
        </div>
        <button type="button" className={styles.primary} onClick={onClose} autoFocus>
          Close
        </button>
      </div>
    );
  }

  if (view.empty) {
    return (
      <div className={styles.card}>
        <p className={styles.small}>
          Gift account <span className={styles.mono}>{shortenAddress(view.address)}</span>
        </p>
        <p className={styles.muted} role="status">
          No ETH on this gift account yet — either the funding transaction is still confirming on Sepolia, or this gift was already claimed or taken back.
        </p>
        <button type="button" className={styles.primary} onClick={onRefresh}>
          Check again
        </button>
        <button type="button" className={styles.secondary} onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  return (
    <div className={styles.card}>
      <p className={styles.claimAmount}>{amountEth} ETH waiting</p>
      <p className={styles.sub}>
        From gift account <span className={styles.mono}>{shortenAddress(view.address)}</span>. Gas is paid from the gift itself, so you need 0 ETH first.
      </p>

      {!walletId || accounts.length === 0 ? (
        <p className={styles.error} role="alert">
          Open a wallet first to choose which account receives this gift.
        </p>
      ) : (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={destId}>
            Receive into account
          </label>
          <select id={destId} className={styles.select} value={selectedAddress} onChange={(e) => onSelectAddress(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.address} value={a.address}>
                {a.name} ({shortenAddress(a.address)})
              </option>
            ))}
          </select>
        </div>
      )}

      <div className={styles.noticeCard}>
        <p>Public on chain: claiming links this gift account to your receiving address.</p>
      </div>

      <button type="button" className={styles.primary} disabled={!walletId || accounts.length === 0} onClick={onClaim}>
        Claim gift
      </button>
      <button type="button" className={styles.secondary} onClick={onClose}>
        Cancel
      </button>
    </div>
  );
}
