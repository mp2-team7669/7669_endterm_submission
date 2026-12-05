import { useEffect, useRef, useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { prepareSend } from "@/features/actions";
import { DraftApproval, followTx, type ReviewCardData, type ReviewStatus, type SignableDraft, type SignResult } from "@/features/approval";
import { useContactsStore } from "@/features/contacts";
import { call, type Prepared } from "@/lib/backend";
import { explorerTxUrl } from "@/lib/chains";
import type { TxFormOwner, TxFormPrefill } from "../types";
import styles from "./TxDraftCard.module.css";
import sepoliaTokens from "@paws/core/swap/sepolia.json";

/** The approved tokens, from the one list the swap aggregator and Rust's signer read. */
const VERIFIED_TOKENS = sepoliaTokens.tokens.filter((t) => t.verified).map((t) => t.symbol);
const isEthAddress = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v.trim());

interface PreparedCardState {
  review: ReviewCardData;
  signable: { draft: SignableDraft; wallet: string };
  status: ReviewStatus;
  note?: string;
  explorerUrl?: string;
}

export function TxDraftCard({
  prefill,
  missing,
  owner,
  latest,
}: {
  prefill: TxFormPrefill;
  missing: string[];
  owner: TxFormOwner | null;
  latest: boolean;
}) {
  const contacts = useContactsStore((s) => s.contacts);
  const loadContacts = useContactsStore((s) => s.load);

  useEffect(() => {
    if (contacts.length === 0) void loadContacts();
  }, [contacts.length, loadContacts]);

  const [recipientInput, setRecipientInput] = useState(
    () => prefill.recipient?.name ?? prefill.recipient?.address ?? "",
  );
  const [recipOpen, setRecipOpen] = useState(false);
  const [amount, setAmount] = useState(() => prefill.amount ?? "");
  const [token, setToken] = useState(() => prefill.token ?? "");
  const [fromToken, setFromToken] = useState(() => prefill.fromToken ?? "");
  const [toToken, setToToken] = useState(() => prefill.toToken ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<PreparedCardState | null>(null);
  const mountedRef = useRef(true);
  const followingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (prepared) {
    const handleResult = (r: SignResult) => {
      if (r.status === "ready") {
        followingRef.current = false;
        setPrepared({
          review: r.review,
          signable: { draft: r.draft, wallet: prepared.signable.wallet },
          status: "ready",
          note: r.note,
        });
        return;
      }
      const nextUrl =
        r.outcome?.explorerUrl || (r.outcome?.hash ? explorerTxUrl(r.outcome.chainId || "eip155:11155111", r.outcome.hash) : undefined) || undefined;
      setPrepared((prev) => {
        if (!prev) return prev;
        if (prev.status === "confirmed" || prev.status === "failed") return prev;
        return { ...prev, status: r.status, ...(r.note ? { note: r.note } : {}), ...(nextUrl ? { explorerUrl: nextUrl } : {}) };
      });
      if (r.status === "pending" && r.outcome && !followingRef.current) {
        followingRef.current = true;
        void followTx(r.outcome, prepared.signable.draft.preview.from, handleResult, () => mountedRef.current).finally(() => {
          followingRef.current = false;
        });
      }
    };
    return (
      <DraftApproval
        review={prepared.review}
        status={!latest && prepared.status === "ready" ? "cancelled" : prepared.status}
        note={prepared.note}
        explorerUrl={prepared.explorerUrl}
        signable={prepared.signable}
        onResult={handleResult}
      />
    );
  }

  const disabled = !latest || busy;
  const recipQuery = recipientInput.trim().toLowerCase();
  const matchingContacts = contacts.filter(
    (c) => !recipQuery || c.name.toLowerCase().includes(recipQuery) || c.address.toLowerCase().includes(recipQuery),
  );

  async function handlePrepare() {
    if (!owner) {
      setError("Select an account first to prepare this transaction.");
      return;
    }
    setError(null);
    const trimmedAmt = amount.trim();
    if (!trimmedAmt || !/^\d+(\.\d+)?$/.test(trimmedAmt) || Number(trimmedAmt) <= 0) {
      setError("Enter a valid positive amount.");
      return;
    }

    const sender = owner.name ? { from: { name: owner.name, address: owner.from } } : {};
    setBusy(true);
    try {
      if (prefill.op === "send") {
        const rawRecip = recipientInput.trim();
        if (!rawRecip) {
          setError("Enter a recipient address, ENS name, or saved contact.");
          return;
        }
        const chosenTok = (token.trim() || "ETH").toUpperCase();
        let toAddr = rawRecip;
        let recipLabel: "saved contact" | "ENS name" | "new address" = "new address";
        let recipName: string | null = null;

        const contactMatch = contacts.find(
          (c) => c.name.toLowerCase() === rawRecip.toLowerCase() || c.address.toLowerCase() === rawRecip.toLowerCase(),
        );
        if (prefill.recipient && rawRecip === (prefill.recipient.name ?? prefill.recipient.address)) {
          toAddr = prefill.recipient.address;
          recipLabel = prefill.recipient.label;
          recipName = prefill.recipient.name;
        } else if (contactMatch) {
          toAddr = contactMatch.address;
          recipLabel = "saved contact";
          recipName = contactMatch.name;
        } else if (/\.eth$/i.test(rawRecip)) {
          const resolved = await call<string | null>("network.resolveEns", { name: rawRecip });
          if (!resolved) {
            setError(`Could not resolve ${rawRecip}. Enter a 0x address instead.`);
            return;
          }
          toAddr = resolved;
          recipLabel = "ENS name";
          recipName = rawRecip;
        } else if (!isEthAddress(rawRecip)) {
          setError("Enter a valid 0x address, .eth name, or saved contact.");
          return;
        }

        if (toAddr.toLowerCase() === owner.from.toLowerCase()) {
          setError("Destination matches your active sender wallet. Choose a different recipient.");
          return;
        }

        const policyCheck = await call<{ ok: boolean; violations: { rule: string; message: string }[] }>(
          "security.checkPolicy",
          { op: "send", to: toAddr, amount: trimmedAmt, token: chosenTok, chainId: 11155111 },
        );
        if (!policyCheck.ok) {
          setError(policyCheck.violations.map((v) => v.message).join(" "));
          return;
        }

        const preview = await prepareSend(owner.walletId, owner.from, toAddr, trimmedAmt, chosenTok, true);
        setPrepared({
          review: {
            action: "send",
            button: "Sign and send",
            recipient: { label: recipLabel, name: recipName, address: preview.to },
            amount: trimmedAmt,
            token: chosenTok,
            tokenOut: null,
            expectedOut: null,
            fiatValue: null,
            estimatedFee: `${preview.estimatedFee} ETH`,
            maxTotal: chosenTok === "ETH" ? `${preview.maxTotal} ETH` : `${trimmedAmt} ${chosenTok} + ${preview.maxFee} ETH fee`,
            warnings: [],
            ...sender,
          },
          signable: { draft: { kind: "send", preview }, wallet: owner.walletId },
          status: "ready",
        });
      } else {
        const src = fromToken.trim().toUpperCase();
        const dst = toToken.trim().toUpperCase();
        if (!src || !dst) {
          setError("Select both From and To tokens.");
          return;
        }
        if (src === dst) {
          setError("From and To tokens must be different.");
          return;
        }
        const policyCheck = await call<{ ok: boolean; violations: { rule: string; message: string }[] }>(
          "security.checkPolicy",
          { op: "swap", tokenIn: src, tokenOut: dst, amountIn: trimmedAmt, slippageBps: prefill.slippageBps ?? 100, chainId: 11155111 },
        );
        if (!policyCheck.ok) {
          setError(policyCheck.violations.map((v) => v.message).join(" "));
          return;
        }
        const swap = await call<Prepared>("swap.prepare", {
          wallet: owner.walletId,
          from: owner.from,
          tokenIn: src,
          tokenOut: dst,
          amountIn: trimmedAmt,
          slippageBps: prefill.slippageBps ?? 100,
          enforcePolicy: true,
        });
        setPrepared({
          review: {
            action: "swap",
            button: "Sign and swap",
            recipient: null,
            amount: swap.quote.amountIn,
            token: swap.quote.tokenIn.symbol,
            tokenOut: swap.quote.tokenOut.symbol,
            expectedOut: `${swap.quote.amountOut} ${swap.quote.tokenOut.symbol}`,
            fiatValue: null,
            estimatedFee: null,
            maxTotal: null,
            warnings: [],
            ...sender,
          },
          signable: { draft: { kind: "swap", preview: swap }, wallet: owner.walletId },
          status: "ready",
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${styles.card}${!latest ? ` ${styles.discarded}` : ""}`} data-testid="tx-draft-card">
      <div className={styles.header}>
        <p className={styles.title}>{prefill.op === "send" ? "Send Draft" : "Swap Draft"}</p>
        <span className={styles.badge}>{latest ? "Draft" : "Discarded"}</span>
      </div>
      {owner?.name && (
        <p className={styles.hint} data-testid="tx-draft-from">
          From {owner.name === "Agent Account" ? "your Agent Account" : owner.name} · {shortenAddress(owner.from)}
        </p>
      )}

      <div className={styles.fields}>
        {prefill.op === "send" ? (
          <>
            <label className={styles.field}>
              <span className={styles.label}>Recipient</span>
              <input
                type="text"
                className={styles.input}
                value={recipientInput}
                disabled={disabled}
                placeholder="0x address, ENS, or contact"
                autoComplete="off"
                onFocus={() => setRecipOpen(true)}
                onBlur={() => setTimeout(() => setRecipOpen(false), 150)}
                onChange={(e) => {
                  setRecipientInput(e.target.value);
                  setRecipOpen(true);
                }}
              />
              {recipOpen && !disabled && matchingContacts.length > 0 && (
                <ul className={styles.dropdown} role="listbox" aria-label="Saved contacts">
                  {matchingContacts.slice(0, 6).map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className={styles.dropdownItem}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setRecipientInput(c.name);
                          setRecipOpen(false);
                        }}
                      >
                        <span className={styles.contactName}>{c.name}</span>
                        <span className={styles.contactAddr}>{shortenAddress(c.address)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </label>

            <label className={styles.field}>
              <span className={styles.label}>Amount</span>
              <input
                type="text"
                inputMode="decimal"
                className={styles.input}
                value={amount}
                disabled={disabled}
                placeholder={missing.includes("amount") ? "Enter amount" : "0.001"}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>

            <label className={styles.field}>
              <span className={styles.label}>Token</span>
              <select
                className={styles.input}
                value={token}
                disabled={disabled}
                onChange={(e) => setToken(e.target.value)}
              >
                <option value="">Select token (ETH)</option>
                {VERIFIED_TOKENS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <label className={styles.field}>
              <span className={styles.label}>From Token</span>
              <select
                className={styles.input}
                value={fromToken}
                disabled={disabled}
                onChange={(e) => setFromToken(e.target.value)}
              >
                <option value="">Select token</option>
                {VERIFIED_TOKENS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>

            <label className={styles.field}>
              <span className={styles.label}>To Token</span>
              <select
                className={styles.input}
                value={toToken}
                disabled={disabled}
                onChange={(e) => setToToken(e.target.value)}
              >
                <option value="">Select token</option>
                {VERIFIED_TOKENS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>

            <label className={styles.field}>
              <span className={styles.label}>Amount</span>
              <input
                type="text"
                inputMode="decimal"
                className={styles.input}
                value={amount}
                disabled={disabled}
                placeholder="Enter amount"
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
          </>
        )}
      </div>

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <div className={styles.actions}>
        <p className={styles.hint}>
          {latest
            ? "Fill in the missing fields (policy & Clear Signing checks run on submit), or reply in chat."
            : "Replaced by a newer reply."}
        </p>
        <button type="button" className={styles.submit} disabled={disabled} onClick={() => void handlePrepare()}>
          {busy ? "Preparing..." : "Review & Sign"}
        </button>
      </div>
    </div>
  );
}
