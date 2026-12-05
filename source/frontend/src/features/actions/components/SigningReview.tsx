// @pipeline sign
/**
 * What the user is about to sign, from Rust's clear-signing review (`SigningReview`): every value
 * here was decoded from the exact bytes the PIN will sign, never from the draft or the model.
 *
 * Read top to bottom: the verb and the number, then who it goes to (the security block: its colour
 * and border follow how much the wallet knows about the address), what the wallet checked against
 * your request, what the contract locks in, and the change to each balance. The decoded fields
 * (ERC-7730) are folded away under "Details". A failed check is not one item among others: it
 * replaces the card with what you asked for next to what the bytes would do.
 *
 * `compact` is the chat's version of the same review: headline, recipient and checks only.
 */
import { useEffect, useState, type ReactNode } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import type { SigningReview } from "@/lib/backend";
import styles from "./SigningReview.module.css";

type Review = SigningReview;
type Effect = Review["effects"][number];
type Counterparty = Review["context"]["counterparties"][number];
type Match = NonNullable<Review["youAsked"]>["matches"][number];

const SEPOLIA = 11_155_111;
/** The phone shows the summary first and folds the rest (full address, checks, balances). */
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** Rust's fixed note on the fee effect (`fee_effect` in signing/review/mod.rs); the fee gets its own row. */
const FEE_NOTE = "network fee, at most";

/** Shown before an amount that is not exact. */
const CERTAINTY: Record<Effect["certainty"], string | null> = { exact: null, guaranteed_minimum: "at least", quoted: "about" };

const APPROVE: Record<Review["kind"], string> = {
  send: "Sign and send",
  swap_approve: "Allow and continue",
  swap: "Sign and swap",
  batch: "Sign and send all",
  schedule_grant: "Approve schedule",
};
const TITLE: Record<Review["kind"], string> = {
  send: "Approve payment",
  swap_approve: "Approve token allowance",
  swap: "Approve swap",
  batch: "Approve batch payment",
  schedule_grant: "Approve schedule",
};

/** The approval button's words for this kind of review. */
export const approveLabel = (r: Review) => APPROVE[r.kind];
/** The approval window's title for this kind of review. */
export const reviewTitle = (r: Review) => TITLE[r.kind];

/** Milliseconds left before the review expires (ticks every second); null when it has no expiry. */
export function useRemaining(expiresAtMs: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAtMs === null) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [expiresAtMs]);
  return expiresAtMs === null ? null : Math.max(0, expiresAtMs - now);
}

/** "1:52" */
export const clock = (ms: number) => {
  const s = Math.ceil(ms / 1_000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

interface Headline {
  verb: string;
  amount: string;
  small?: string;
}

/** The verb and the number, from the template Rust chose and its decoded arguments. */
function headline(r: Review): Headline | null {
  const a = r.sentence.args;
  const amt = (amount?: string, token?: string) => (amount && token ? `${amount} ${token}` : null);
  switch (r.sentence.templateId) {
    case "send_eth":
    case "send_erc20": {
      const amount = amt(a.amount, a.token);
      return amount ? { verb: "You're sending", amount } : null;
    }
    case "erc20_approve": {
      const amount = amt(a.amount, a.token);
      return amount ? { verb: "You're allowing up to", amount, small: "to be spent by the contract below" } : null;
    }
    case "wrap_eth":
      return a.amount ? { verb: "You're wrapping", amount: `${a.amount} ETH`, small: "into WETH" } : null;
    case "unwrap_weth":
      return a.amount ? { verb: "You're unwrapping", amount: `${a.amount} WETH`, small: "into ETH" } : null;
    case "batch_transfer":
      return a.totals ? { verb: "You're sending, all or nothing", amount: a.totals, small: `to ${a.count ?? "several"} recipients` } : null;
    case "schedule_grant": {
      const amount = amt(a.amount, a.token);
      return amount ? { verb: "You're scheduling", amount, ...(a.cadence ? { small: a.cadence } : {}) } : null;
    }
    default:
      return null;
  }
}

interface Pair {
  pay: string;
  maximumInput: boolean;
  minOut: string;
  quoted: string | null;
}

/** The decoded input amount or cap, and the minimum output enforced by calldata. */
function swapPair(r: Review): Pair | null {
  const { templateId, args } = r.sentence;
  const maximumInput = templateId === "atomic_swap";
  if (!maximumInput && templateId !== "swap_exact_in") return null;

  const input = maximumInput ? args.maximumIn : args.amountIn;
  const minimumOutput = maximumInput ? args.minimumOut : args.minOut;
  if (!input || !args.tokenIn || !minimumOutput || !args.tokenOut) return null;

  const quote = r.effects.find((e) => e.certainty === "quoted");
  return {
    pay: `${input} ${args.tokenIn}`,
    maximumInput,
    minOut: `${minimumOutput} ${args.tokenOut}`,
    quoted: quote ? `${quote.delta.replace(/^\+/, "")} ${quote.asset}` : null,
  };
}

export function SigningReviewCard({ review, compact = false }: { review: Review; compact?: boolean }) {
  if (!review.signable || review.level === "blocked") return <Blocked review={review} compact={compact} />;

  const head = headline(review);
  const pair = swapPair(review);
  const matched = review.youAsked?.matches.filter((m) => m.status === "matched") ?? [];
  const summaries = new Set(review.context.counterparties.map((c) => c.summary));
  const extraNotes = review.context.notes.filter((n) => !summaries.has(n));

  return (
    <section className={styles.card} data-level={review.level} data-compact={compact || undefined} aria-label="What you are signing">
      <div className={styles.top}>
        <span className={styles.level} data-level={review.level}>
          {review.level === "permission" && <Icon name="lock" size={12} strokeWidth={2.6} />}
          {review.levelLabel}
        </span>
        {compact && (
          <span className={styles.seal}>
            <Icon name="check" size={12} strokeWidth={3} />
            Checked by your wallet
          </span>
        )}
      </div>

      {pair ? (
        <SwapSides pair={pair} />
      ) : head ? (
        <div>
          <p className={styles.verb}>{head.verb}</p>
          <p className={styles.hero}>
            {head.amount}
            {head.small && <small>{head.small}</small>}
          </p>
        </div>
      ) : null}
      <p className={styles.sentence} data-lead={!head && !pair ? true : undefined}>
        {review.sentence.text}
      </p>

      {review.kind === "batch" && review.payments.length > 0 ? <Payees review={review} compact={compact} /> : <PartyFor review={review} />}

      {(!PHONE || compact) && matched.length > 0 && <Checks matches={matched} caption={!compact} />}

      {!compact && review.limits && review.limits.items.length > 0 && (
        <div className={styles.grant}>
          <span className={styles.grantTitle}>{review.limits.title}</span>
          <ul>
            {review.limits.items.map((item) => (
              <li key={item}>
                <Icon name="check" size={14} strokeWidth={2.6} />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          {review.limits.footer && <p className={styles.footnote}>{review.limits.footer}</p>}
        </div>
      )}

      {!PHONE && !compact && <Dates review={review} />}

      {(review.warnings.length > 0 || extraNotes.length > 0) && (
        <ul className={styles.soft}>
          {[...review.warnings, ...extraNotes].map((w) => (
            <li key={w}>
              <Icon name="info" size={14} />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}

      {PHONE && !compact ? (
        <>
          <FeeLine review={review} />
          <Fold label="Checks and balances">
            {matched.length > 0 && <Checks matches={matched} caption />}
            <Dates review={review} />
            <Ledger review={review} hideSwapSides={pair !== null} />
          </Fold>
        </>
      ) : compact ? (
        <FeeLine review={review} />
      ) : (
        <Ledger review={review} hideSwapSides={pair !== null} />
      )}
      {!compact && <Details review={review} />}
    </section>
  );
}

/** A failed check takes over: what you asked next to what the bytes would do, and why it stopped. */
function Blocked({ review, compact }: { review: Review; compact: boolean }) {
  const matches = review.youAsked?.matches ?? [];
  const mismatched = matches.filter((m) => m.status === "mismatch");
  return (
    <section className={styles.card} data-level="blocked" data-compact={compact || undefined} aria-label="What you are signing">
      <div className={styles.blockedHead} role="alert">
        <p className={styles.blockedTitle}>
          <Icon name="close" size={18} strokeWidth={2.6} />
          Not signed
        </p>
        <p>
          {mismatched.length > 0
            ? "The transaction doesn't match what you asked for, so your wallet won't sign it. Nothing has been sent."
            : "Your wallet won't sign this. Nothing has been sent."}
        </p>
        {review.blockReasons.length > 0 && (
          <ul>
            {review.blockReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
      </div>
      <p className={styles.sentence}>{review.sentence.text}</p>
      {mismatched.length > 0 && (
        <dl className={styles.diff}>
          {mismatched.map((m) => (
            <div key={m.field}>
              <dt>{fieldName(m.field)}</dt>
              <dd>
                <span>You asked: {m.expected}</span>
                <span className={styles.bad}>It would: {m.decoded}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {matches.length > 0 && <Checks matches={matches} caption={false} />}
      {!compact && <Details review={review} />}
    </section>
  );
}

const FIELD_NAMES: Record<string, string> = { recipient: "Recipient", spender: "Spender", token: "Token", tokenOut: "You get", amount: "Amount" };
const fieldName = (f: string) => FIELD_NAMES[f] ?? f;

function SwapSides({ pair }: { pair: Pair }) {
  return (
    <div className={styles.pair}>
      <div className={styles.side}>
        <span className={styles.sideLabel}>{pair.maximumInput ? "You pay up to" : "You pay"}</span>
        <span className={styles.sideValue}>{pair.pay}</span>
        {!pair.maximumInput && <span className={styles.cert}>exact</span>}
      </div>
      <Icon name="arrowRight" size={18} />
      <div className={styles.side}>
        <span className={styles.sideLabel}>You get at least</span>
        <span className={styles.sideValue}>{pair.minOut}</span>
        <span className={styles.cert}>{pair.maximumInput ? "if the swap succeeds" : "locked in"}</span>
        {pair.quoted && <span className={styles.sideNote}>about {pair.quoted} (quote)</span>}
      </div>
    </div>
  );
}

type Trust = "self" | "contact" | "unconfirmed" | "contract" | "unknown_contract" | "new";

function trustOf(c: Counterparty, review: Review): Trust {
  if (c.kind === "self_account") return "self";
  if (c.kind === "saved_contact") return c.contactOriginNote ? "unconfirmed" : "contact";
  if (c.kind === "contract") return review.details.contract?.unknown ? "unknown_contract" : "contract";
  return "new";
}

const TAG: Record<Trust, string> = {
  self: "Your account",
  contact: "Saved contact",
  unconfirmed: "Not confirmed",
  contract: "Pinned contract",
  unknown_contract: "Unknown contract",
  new: "New address",
};

/** These show the whole address, chunked, because nothing the wallet knows vouches for it. */
const LOUD: ReadonlySet<Trust> = new Set(["new", "unconfirmed", "unknown_contract"]);

const history = (c: Counterparty) =>
  c.historyCount === 0
    ? "Never paid before"
    : `Paid ${c.historyCount} time${c.historyCount === 1 ? "" : "s"}${c.lastTxAtMs ? ` · last on ${day.format(c.lastTxAtMs)}` : ""}`;

/** Who the money goes to (or, for an approval, who may spend it). A swap back to you shows your account. */
function PartyFor({ review }: { review: Review }) {
  const cp = review.context.counterparties[0];
  if (cp) return <Party cp={cp} review={review} />;
  if (review.kind !== "swap") return null;
  return <Party cp={{ address: review.from, kind: "self_account", contactName: null, historyCount: 0, summary: "" }} review={review} note="What you get comes back to this account." />;
}

function Party({ cp, review, note }: { cp: Counterparty; review: Review; note?: string }) {
  const trust = trustOf(cp, review);
  const loud = LOUD.has(trust);
  // ensName is set only by the wallet's own ENS lookup (Rust), never by the caller
  const name = cp.contactName ?? cp.ensName ?? (trust === "self" ? "Your account" : trust === "new" ? "New address" : shortenAddress(cp.address, 6, 4));
  const sub =
    trust === "new"
      ? `${cp.ensName ? "ENS name, checked by your wallet · " : ""}Not in your contacts · ${history(cp).toLowerCase()}`
      : trust === "unconfirmed"
        ? (cp.contactOriginNote ?? "")
        : trust === "contract"
          ? "Checked against PAWS's pinned descriptor"
          : trust === "unknown_contract"
            ? "PAWS has no description of this contract"
            : trust === "contact"
              ? history(cp)
              : (note ?? "");

  return (
    <div className={styles.party} data-trust={trust}>
      <div className={styles.partyRow}>
        <span className={styles.avatar} data-trust={trust} aria-hidden="true">
          {trust === "new" || trust === "unknown_contract" ? "?" : name.trim().charAt(0).toUpperCase()}
        </span>
        <div className={styles.partyName}>
          <span>{name}</span>
          {!loud && <span className={styles.short}>{shortenAddress(cp.address, 6, 4)}</span>}
        </div>
        <span className={styles.tag} data-trust={trust}>
          {trust === "new" && cp.historyCount === 0 ? "First time" : TAG[trust]}
        </span>
      </div>
      {sub && <p className={styles.partySub}>{sub}</p>}
      {PHONE && loud ? (
        <Fold label="Check the full address">
          <Chunked address={cp.address} />
          {trust === "new" && <Callout />}
        </Fold>
      ) : (
        <>
          {loud && <Chunked address={cp.address} />}
          {trust === "new" && <Callout />}
        </>
      )}
    </div>
  );
}

const Callout = () => (
  <p className={styles.callout}>
    <Icon name="info" size={15} />
    <span>Check the boxed groups with the person you're paying, over a call or a message, not by copying from a chat. Payments can't be reversed.</span>
  </p>
);

/** A phone-only fold, closed by default, styled like "Details from the transaction". */
function Fold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className={`${styles.details} ${styles.fold}`}>
      <summary>
        <Icon name="chevronRight" size={14} />
        {label}
      </summary>
      {children}
    </details>
  );
}

/** The whole address in groups of four, the first and last two boxed, so it can be read aloud and compared. */
function Chunked({ address }: { address: string }) {
  const hex = address.replace(/^0x/i, "");
  const groups = hex.match(/.{1,4}/g) ?? [hex];
  return (
    <p className={styles.chunked} aria-label={address}>
      {groups.map((g, i) => (
        <span key={i} data-key={i < 2 || i >= groups.length - 2 || undefined}>
          {i === 0 ? `0x${g}` : g}
        </span>
      ))}
    </p>
  );
}

function Payees({ review, compact }: { review: Review; compact: boolean }) {
  const byAddress = new Map(review.context.counterparties.map((c) => [c.address.toLowerCase(), c]));
  return (
    <ul className={styles.payees}>
      {review.payments.map((p, i) => {
        const cp = byAddress.get(p.address.toLowerCase());
        const trust: Trust = cp ? trustOf(cp, review) : "new";
        const name = cp?.contactName ?? (trust === "new" ? "New address" : shortenAddress(p.address, 6, 4));
        return (
          <li key={`${p.address}:${i}`} data-trust={trust}>
            <span className={styles.avatar} data-trust={trust} aria-hidden="true">
              {trust === "new" ? "?" : name.charAt(0).toUpperCase()}
            </span>
            <span className={styles.partyName}>
              <span>{name}</span>
              <span className={styles.short}>{LOUD.has(trust) && !compact ? p.address : shortenAddress(p.address, 6, 4)}</span>
            </span>
            <span className={styles.payeeAmount}>
              {p.amount} {p.token}
              <span className={styles.tag} data-trust={trust}>
                {TAG[trust]}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** "You asked" values Rust found in the bytes, as chips. */
function Checks({ matches, caption }: { matches: Match[]; caption: boolean }) {
  return (
    <div>
      <ul className={styles.checks}>
        {matches.map((m) => (
          <li key={m.field} data-status={m.status}>
            <Icon name={m.status === "matched" ? "check" : "close"} size={12} strokeWidth={3} />
            {m.summary.replace(/\s*[✓✗].*$/, "")}
          </li>
        ))}
      </ul>
      {caption && <p className={styles.footnote}>Checked by your wallet against the transaction it will sign.</p>}
    </div>
  );
}

function Dates({ review }: { review: Review }) {
  const dates = review.scheduleDatesMs.filter((t): t is number => t !== null);
  if (dates.length === 0) return null;
  return (
    <div>
      <span className={styles.label}>Payment dates ({dates.length})</span>
      <ul className={styles.dates}>
        {dates.map((t) => (
          <li key={t}>{day.format(t)}</li>
        ))}
      </ul>
    </div>
  );
}

const sentenceCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Each balance change Rust decoded, then the fee. A swap's two sides are already shown above. */
function Ledger({ review, hideSwapSides }: { review: Review; hideSwapSides: boolean }) {
  const effects = review.effects.filter((e) => e.note !== FEE_NOTE && !(hideSwapSides && (e.direction === "in" || e.certainty !== "exact" || e.asset === review.sentence.args.tokenIn)));
  const fee = review.maxFeeWei !== "0";
  if (effects.length === 0 && !fee) return null;
  return (
    <div className={styles.ledger}>
      <span className={styles.label}>Your balances</span>
      <dl>
        {effects.map((e) => {
          const signed = /^[+-]/.test(e.delta);
          return (
            <div key={`${e.asset}:${e.note}:${e.delta}`}>
              <dt>
                <span>{e.asset}</span>
                {e.note && <small>{sentenceCase(e.note)}</small>}
              </dt>
              <dd data-direction={e.direction}>
                {CERTAINTY[e.certainty] && <em>{CERTAINTY[e.certainty]} </em>}
                <span>{signed ? `${e.delta} ${e.asset}` : e.delta}</span>
              </dd>
            </div>
          );
        })}
        {fee && (
          <div>
            <dt>
              <span>Network fee</span>
              <small>Maximum gas reserve</small>
            </dt>
            <dd className={styles.ledgerFee}>{`at most ${review.maxFeeEth} ETH`}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function FeeLine({ review }: { review: Review }) {
  if (review.maxFeeWei === "0") return null;
  return <p className={styles.footnote}>Network fee at most {review.maxFeeEth} ETH</p>;
}

/** The decoded transaction (ERC-7730 fields) and the network, folded away. */
function Details({ review }: { review: Review }) {
  const { details } = review;
  const rows: { label: string; value: string; note?: string | null; flagged?: boolean }[] = [
    ...(details.contract
      ? [
          {
            label: "Contract",
            value: `${details.contract.name} · ${shortenAddress(details.contract.address, 6, 4)}`,
            note: details.contract.unknown ? "Unknown contract: shown as raw data" : "Checked against PAWS's pinned descriptor",
            flagged: details.contract.unknown,
          },
        ]
      : []),
    ...details.fields.map((f) => ({ label: f.label, value: f.value, note: f.sourceNote, flagged: f.flagged })),
    { label: "From", value: review.from },
    { label: "Network", value: review.chainId === SEPOLIA ? "Sepolia" : `Chain ${review.chainId}` },
  ];

  return (
    <details className={styles.details}>
      <summary>
        <Icon name="chevronRight" size={14} />
        Details from the transaction
      </summary>
      <dl className={styles.fields}>
        {rows.map((r) => (
          <div key={r.label} className={styles.field} data-flagged={r.flagged || undefined}>
            <dt>{r.label}</dt>
            <dd>
              {r.value}
              {r.note && <small>{r.note}</small>}
            </dd>
          </div>
        ))}
      </dl>
      {details.rawCalldataHex && <pre className={styles.raw}>{details.rawCalldataHex}</pre>}
    </details>
  );
}
