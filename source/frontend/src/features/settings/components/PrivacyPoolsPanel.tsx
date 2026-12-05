// @pipeline ui
import { useCallback, useEffect, useState } from "react";
import { CopyButton, PinApproval, type ApprovalSummary } from "@/features/actions";
import { saveTxDetails, SEPOLIA, type TxDetails } from "@/features/history";
import {
  ethFromWei,
  isPoolLocked,
  poolApproveDeposit,
  poolApproveFunding,
  poolApproveDirectWithdraw,
  poolApproveRagequit,
  poolApproveRegistration,
  poolDiscard,
  poolLock,
  poolNotes,
  poolPending,
  poolPrepareDeposit,
  poolPrepareFunding,
  poolPrepareDirectWithdraw,
  poolPrepareRagequit,
  poolPrepareRegistration,
  poolReconcile,
  poolRegistrationStatus,
  poolScan,
  poolSessionExpiry,
  poolUnlock,
  poolState,
  poolSubmit,
  poolWithdrawalState,
  weiFromEth,
  type PoolNote,
  type PoolNotesResult,
  type PoolPendingRecord,
  type PoolRegistrationStatusResult,
  type PoolSignedResult,
  type PoolStateSummary,
  type PoolWithdrawalStateSummary,
} from "../poolApi";
import {
  depositSummary,
  fundingSummary,
  KIND_LABEL,
  noteState,
  poolDetails,
  ragequitSummary,
  registrationSummary,
  short,
  withdrawSummary,
} from "../poolReview";
import { stealthList, stealthScan, type StealthFound } from "../stealthApi";
import base from "./StealthPanel.module.css";
import styles from "./PrivacyPools.module.css";

const POLL_MS = 8_000;

/** A reviewed transaction waiting for the PIN: what to show, and how to sign it. */
interface Approval {
  summary: ApprovalSummary;
  /** Its history row, saved under the signed hash before it is sent. */
  details: TxDetails;
  sign: (pin: string) => Promise<PoolSignedResult>;
  done: string;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Stealth addresses holding ETH, largest balance first, so the default pick is the one most able to pay. */
const funded = (found: StealthFound[]) =>
  found
    .filter((f) => BigInt(f.balanceWei) > 0n)
    .sort((a, b) => {
      const diff = BigInt(b.balanceWei) - BigInt(a.balanceWei);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    });

/**
 * Privacy Pools v2 on Sepolia, in four stages: unlock, pool account, deposit, notes.
 * Reads and reviews use a five-minute session (one PIN); every transaction asks for the PIN again
 * on Rust's review of its exact bytes, then is sent and followed until final.
 */
export function PrivacyPoolsPanel({ wallet }: { wallet: string }) {
  const [pool, setPool] = useState<PoolStateSummary | null>(null);
  const [withdrawal, setWithdrawal] = useState<PoolWithdrawalStateSummary | null>(null);
  const [pending, setPending] = useState<PoolPendingRecord>(null);
  const [stealth, setStealth] = useState<StealthFound[]>([]);
  const [unlocked, setUnlocked] = useState<boolean | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const [reg, setReg] = useState<PoolRegistrationStatusResult | null>(null);
  const [regError, setRegError] = useState("");
  const [notes, setNotes] = useState<PoolNotesResult | null>(null);
  const [notesError, setNotesError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [approval, setApproval] = useState<Approval | null>(null);
  /** The last answer from following the pending transaction, shown so a stall is never silent. */
  const [check, setCheck] = useState("");

  // Local reads first, then the verified reads one at a time: each fills its own part of the panel,
  // and public RPCs answer a burst from a Tor exit with HTTP 429. The ASP set is read last, once the
  // notes have cached it.
  const load = useCallback(
    async (unlockedNow: boolean) => {
      const failed = (set: (m: string) => void) => (e: unknown) => (isPoolLocked(e) ? setUnlocked(false) : set(message(e)));
      void poolPending(wallet).then(setPending, failed(setError));
      void stealthList(wallet).then((r) => setStealth(funded(r.found)), () => {});
      await poolState().then(setPool, failed(setError));
      if (unlockedNow) {
        setRegError("");
        setNotesError("");
        // A failed refresh clears the old status: its actions (fund, register) were for a state that may be gone.
        await poolRegistrationStatus(wallet).then(setReg, (e: unknown) => {
          setReg(null);
          failed(setRegError)(e);
        });
        await poolNotes(wallet).then(setNotes, failed(setNotesError));
      }
      await poolWithdrawalState().then(setWithdrawal, () => setWithdrawal(null));
    },
    [wallet],
  );

  useEffect(() => {
    void poolSessionExpiry(wallet).then(
      (expires) => {
        setUnlocked(expires !== null);
        void load(expires !== null);
      },
      () => setUnlocked(false),
    );
  }, [wallet, load]);

  // A sent transaction is followed until the wallet core clears it: then everything is read again.
  // Rust decides when it is done (a verified receipt, or its nonce used at the finalized block), so
  // the panel asks whether anything is still pending rather than matching each status word.
  useEffect(() => {
    if (pending?.stage !== "released") return;
    const id = setInterval(() => {
      void poolReconcile(wallet)
        .then(async (r) => {
          setCheck(r.detail ? `${r.status}: ${r.detail}` : r.status);
          if ((await poolPending(wallet)) !== null) return;
          if (r.status === "reverted") {
            setError(`${KIND_LABEL[pending.kind]} failed on chain. Only its network fee was spent; the amount stayed where it was.`);
          } else {
            setNotice(`${KIND_LABEL[pending.kind]} confirmed.`);
          }
          setCheck("");
          await load(true);
        })
        .catch((e: unknown) => setCheck(message(e)));
    }, POLL_MS);
    return () => clearInterval(id);
  }, [pending, wallet, load]);

  /** Runs `work` with a visible label; a lapsed session shows the unlock step instead of an error. */
  async function run(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (e) {
      if (isPoolLocked(e)) setUnlocked(false);
      else setError(message(e));
    } finally {
      setBusy(null);
    }
  }

  async function approve(pin: string, onStep: (step: string) => void) {
    if (!approval) return;
    onStep("Signing…");
    const signed = await approval.sign(pin);
    const done = approval.done;
    await saveTxDetails(SEPOLIA, signed.hash, approval.details).catch(() => {}); // the row then shows without them
    setApproval(null);
    await send(signed.hash, done);
  }

  /**
   * Sends the saved transaction. A failed reply doesn't mean it wasn't sent: Rust marks it released
   * before handing it to the network, so the panel asks what stage it is in and follows it, and only
   * offers Send again when it truly never left.
   */
  async function send(hash: string, what: string, retry = false) {
    try {
      await poolSubmit(wallet, hash, retry);
      setNotice(`${what} sent (${short(hash)}). Waiting for it to land in a block.`);
    } catch (e) {
      const now = await poolPending(wallet).catch(() => null);
      if (now?.stage === "released" || now === null) {
        setNotice(`${what} (${short(hash)}) went out; the network's reply was unclear, so it is being followed by its hash.`);
      } else {
        setError(`${what} wasn't sent: ${message(e)} Press Send below to try again.`);
      }
    }
    await load(true);
  }

  const blocked = Boolean(busy) || pending !== null;
  const registered = reg?.registration === "registered";
  const underfunded = reg?.funding ? BigInt(reg.funding.balanceWei) < BigInt(reg.funding.neededWei) : false;

  return (
    <div className={base.panel} data-testid="privacy-pools-panel">
      <div className={base.block}>
        <div className={styles.head}>
          <strong>Privacy Pools</strong>
          <span className={styles.chip}>Sepolia</span>
          {unlocked && (
            <span className={styles.links}>
              <button type="button" className={styles.link} onClick={() => void run("Refreshing…", () => load(true))} disabled={Boolean(busy)}>
                Refresh
              </button>
              <button
                type="button"
                className={styles.link}
                disabled={Boolean(busy)}
                onClick={() =>
                  void run("Locking…", async () => {
                    await poolLock(wallet);
                    setUnlocked(false);
                  })
                }
              >
                Lock
              </button>
            </span>
          )}
        </div>
        <p className={base.help}>
          Move ETH from a stealth address into 0xbow Privacy Pools, then withdraw it to your main account with a zero-knowledge proof. On chain,
          nothing links the deposit to the withdrawal except the pool.
        </p>
        {pool && (
          <div className={styles.chips}>
            <span className={pool.depositEnabled ? styles.ok : styles.warn}>Deposits {pool.depositEnabled ? "open" : "paused"}</span>
            {withdrawal ? (
              <span className={withdrawal.aspStatus === "ready" && !withdrawal.vaultPaused ? styles.ok : styles.warn}>
                {withdrawal.vaultPaused ? "Vault paused" : `ASP ${withdrawal.aspStatus === "ready" ? "ready" : "unavailable"}`}
              </span>
            ) : (
              <span className={styles.chip}>Checking ASP…</span>
            )}
            <span className={styles.chip}>Minimum {ethFromWei(pool.minimumDepositWei)} ETH</span>
            <span className={styles.chip}>Vetting fee {(pool.vettingFeeBps / 100).toFixed(2)}%</span>
          </div>
        )}
        {busy && <p className={base.note} role="status">{busy}</p>}
        {error && <p className={base.error} role="alert">{error}</p>}
        {notice && <p className={base.note} role="status">{notice}</p>}
      </div>

      {pending && (
        <div className={base.block} data-testid="pool-activity">
          <strong>In progress</strong>
          <p className={base.help}>
            {KIND_LABEL[pending.kind]} <code>{short(pending.transaction.hash)}</code>:{" "}
            {pending.stage === "signed" ? "signed, not sent yet." : "sent, waiting for it to land in a verified block (usually under a minute)."}
          </p>
          {pending.stage === "released" && check && <p className={base.help}>Last check: {check}</p>}
          <div className={base.actions}>
            {pending.stage === "signed" ? (
              <>
                <button type="button" className={base.primary} disabled={Boolean(busy)} onClick={() => void run("Sending…", () => send(pending.transaction.hash, KIND_LABEL[pending.kind]))}>
                  Send
                </button>
                <button type="button" className={base.button} disabled={Boolean(busy)} onClick={() => void run("Discarding…", async () => { await poolDiscard(wallet, pending.transaction.hash); await load(true); })}>
                  Discard
                </button>
              </>
            ) : (
              <button type="button" className={base.button} disabled={Boolean(busy)} onClick={() => void run("Sending again…", () => send(pending.transaction.hash, KIND_LABEL[pending.kind], true))}>
                Send again
              </button>
            )}
          </div>
        </div>
      )}

      {unlocked === false && (
        <div className={base.block}>
          <strong>Unlock Privacy Pools</strong>
          <p className={base.help}>
            Your PIN derives the pool keys inside the wallet core. They stay unlocked for 5 minutes to read your notes and build reviews; every
            transaction still asks for your PIN.
          </p>
          <div className={base.actions}>
            <button type="button" className={base.primary} disabled={Boolean(busy)} onClick={() => setUnlocking(true)}>
              Unlock with PIN
            </button>
          </div>
        </div>
      )}

      {unlocked && (
        <>
          <div className={base.block}>
            <div className={styles.head}>
              <strong>1. Pool account</strong>
              {reg ? (
                <span className={registered ? styles.ok : styles.warn}>{registered ? "Registered" : "Not registered"}</span>
              ) : (
                <span className={styles.chip}>{regError ? "Couldn't check" : "Checking…"}</span>
              )}
            </div>
            {(reg?.owner ?? owner) && (
              <div className={styles.row}>
                <code className={base.meta}>{reg?.owner ?? owner}</code>
                <CopyButton text={reg?.owner ?? owner ?? ""} label="Copy pool account" />
              </div>
            )}
            {regError && <p className={base.error} role="alert">{regError}</p>}
            {reg && !registered && (
              <>
                {reg.registration === "authLeafMissing" ? (
                  <p className={base.help}>The Keystore is missing this account's auth record. Registration can't continue.</p>
                ) : (
                  reg.funding && (
                    <p className={base.help}>
                      The pool account above holds <strong>{ethFromWei(reg.funding.balanceWei)} ETH</strong>. Registering it needs up to{" "}
                      <strong>{ethFromWei(reg.funding.neededWei)} ETH</strong> for gas
                      {reg.registration === "authPolicyMissing" ? " (two transactions)" : ""}, paid by the pool account itself.{" "}
                      {underfunded
                        ? "Send that from one of your stealth addresses below, so your main account is never linked to it."
                        : "Unused gas stays in the pool account."}
                    </p>
                  )
                )}
                {underfunded && reg.registration !== "authLeafMissing" && (
                  <FundFromStealth
                    stealth={stealth}
                    shortfallWei={reg.funding ? BigInt(reg.funding.neededWei) - BigInt(reg.funding.balanceWei) : 0n}
                    disabled={blocked}
                    onPick={() => setError("")}
                    onReview={(from) =>
                      void run("Preparing the funding…", async () => {
                        const review = await poolPrepareFunding(wallet, from);
                        setApproval({ summary: fundingSummary(review), details: poolDetails.funding(review), sign: (pin) => poolApproveFunding(wallet, review.digest, pin), done: "Pool account funding" });
                      })
                    }
                  />
                )}
                {reg.registration !== "authLeafMissing" && (
                  <div className={base.actions}>
                    <button
                      type="button"
                      className={base.primary}
                      disabled={blocked || underfunded}
                      onClick={() =>
                        void run("Preparing the registration…", async () => {
                          const review = await poolPrepareRegistration(wallet);
                          setApproval({ summary: registrationSummary(review), details: poolDetails.registration(review), sign: (pin) => poolApproveRegistration(wallet, review.digest, pin), done: "Registration" });
                        })
                      }
                    >
                      {reg.registration === "viewingKeyMissing" ? "Finish registration (step 2 of 2)" : "Register (step 1 of 2)"}
                    </button>
                    <button
                      type="button"
                      className={base.button}
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void run("Checking the pool account…", async () => {
                          setReg(await poolRegistrationStatus(wallet));
                        })
                      }
                    >
                      Check again
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          <DepositBlock
            onPick={() => setError("")}
            stealth={stealth}
            minimumWei={pool?.minimumDepositWei ?? "0"}
            disabled={blocked || !registered || !pool?.depositEnabled}
            reason={!registered ? "Register the pool account first." : !pool?.depositEnabled ? "Deposits are paused." : undefined}
            onScan={() =>
              void run("Scanning for stealth payments…", async () => {
                const r = await stealthScan(wallet);
                setStealth(funded((await stealthList(wallet)).found));
                setNotice(`Scanned stealth payments up to block ${r.to}.`);
              })
            }
            onReview={(from, amountWei) =>
              void run(amountWei === "max" ? "Working out the largest deposit and building its proof…" : "Building the deposit proof…", async () => {
                const review = await poolPrepareDeposit(wallet, from, amountWei);
                setApproval({ summary: depositSummary(review), details: poolDetails.deposit(review), sign: (pin) => poolApproveDeposit(wallet, review.digest, pin), done: "Deposit" });
              })
            }
          />

          <NotesBlock
            notes={notes?.notes ?? null}
            error={notesError}
            disabled={blocked}
            withdrawReady={withdrawal?.aspStatus === "ready" && !withdrawal.vaultPaused}
            onWithdraw={(note, amountWei) =>
              void run("Building the withdrawal proof…", async () => {
                const review = await poolPrepareDirectWithdraw(wallet, note.txHash, amountWei, null, note.commitment);
                setApproval({ summary: withdrawSummary(review), details: poolDetails.withdrawal(review), sign: (pin) => poolApproveDirectWithdraw(wallet, review.digest, pin), done: "Withdrawal" });
              })
            }
            onExit={(note) =>
              void run("Building the exit proof…", async () => {
                const review = await poolPrepareRagequit(wallet, note.txHash, null, note.commitment);
                setApproval({ summary: ragequitSummary(review), details: poolDetails.ragequit(review), sign: (pin) => poolApproveRagequit(wallet, review.digest, pin), done: "Public exit" });
              })
            }
            onScan={(fromBlock, toBlock) =>
              void run("Looking for your notes…", async () => {
                const r = await poolScan(wallet, null, fromBlock, toBlock);
                setNotes(await poolNotes(wallet));
                setNotice(`Found ${r.notes.length} note(s) in blocks ${r.fromBlock}–${r.toBlock}.`);
              })
            }
          />
        </>
      )}

      <PinApproval
        open={unlocking}
        lines={["Unlock Privacy Pools for 5 minutes."]}
        onCancel={() => setUnlocking(false)}
        onApprove={async (pin) => {
          const session = await poolUnlock(wallet, pin);
          setOwner(session.owner);
          setUnlocked(true);
          setUnlocking(false);
          void load(true);
        }}
      />
      <PinApproval open={approval !== null} size="md" summary={approval?.summary} onCancel={() => setApproval(null)} onApprove={approve} />
    </div>
  );
}

function FundFromStealth({
  stealth,
  shortfallWei,
  disabled,
  onPick,
  onReview,
}: {
  stealth: StealthFound[];
  /** What the pool account is still missing; the address also pays a small transfer fee on top. */
  shortfallWei: bigint;
  disabled: boolean;
  onPick: () => void;
  onReview: (from: string) => void;
}) {
  const [from, setFrom] = useState("");
  const selected = stealth.find((s) => s.address === from) ?? stealth[0];
  if (!selected) return <p className={base.help}>No funded stealth address yet. Scan for stealth payments in the deposit section.</p>;
  const enough = (s: StealthFound) => BigInt(s.balanceWei) > shortfallWei;
  return (
    <div className={styles.inline}>
      <label className={base.field}>
        Fund from stealth address (needs a little over {ethFromWei(shortfallWei.toString())} ETH)
        <select
          className={base.select}
          value={selected.address}
          onChange={(e) => {
            setFrom(e.target.value);
            onPick();
          }}
        >
          {stealth.map((s) => (
            <option key={s.address} value={s.address}>
              {short(s.address)} · {ethFromWei(s.balanceWei)} ETH{enough(s) ? "" : " · not enough"}
            </option>
          ))}
        </select>
      </label>
      <div className={base.actions}>
        <button type="button" className={base.primary} disabled={disabled || !enough(selected)} onClick={() => onReview(selected.address)}>
          Review funding
        </button>
      </div>
    </div>
  );
}

function DepositBlock({
  stealth,
  minimumWei,
  disabled,
  reason,
  onScan,
  onReview,
  onPick,
}: {
  stealth: StealthFound[];
  minimumWei: string;
  onPick: () => void;
  disabled: boolean;
  reason?: string;
  onScan: () => void;
  /** `amountWei` is a wei string, or "max" for the most the address can deposit (the wallet core works it out). */
  onReview: (from: string, amountWei: string) => void;
}) {
  const [from, setFrom] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const selected = stealth.find((s) => s.address === from) ?? stealth[0];

  function review() {
    setError("");
    if (!selected) return;
    if (!amount.trim()) {
      onReview(selected.address, "max");
      return;
    }
    try {
      const wei = weiFromEth(amount);
      if (BigInt(wei) < BigInt(minimumWei)) throw new Error(`The pool's minimum deposit is ${ethFromWei(minimumWei)} ETH.`);
      if (BigInt(wei) > BigInt(selected.balanceWei)) throw new Error("That's more than this stealth address holds (it also pays the gas).");
      onReview(selected.address, wei);
    } catch (e) {
      setError(message(e));
    }
  }

  return (
    <div className={base.block}>
      <strong>2. Deposit</strong>
      {stealth.length === 0 ? (
        <p className={base.help}>No funded stealth address yet. Share a payment link to receive one, then scan.</p>
      ) : (
        <>
          <label className={base.field}>
            From stealth address
            <select
              className={base.select}
              value={selected?.address ?? ""}
              onChange={(e) => {
                setFrom(e.target.value);
                setError("");
                onPick();
              }}
            >
              {stealth.map((s) => (
                <option key={s.address} value={s.address}>
                  {short(s.address)} · {ethFromWei(s.balanceWei)} ETH
                </option>
              ))}
            </select>
          </label>
          <label className={base.field}>
            Amount (ETH)
            <input
              className={base.select}
              inputMode="decimal"
              value={amount}
              placeholder="Max"
              onChange={(e) => {
                setAmount(e.target.value);
                setError("");
              }}
            />
          </label>
          <p className={base.help}>
            Leave it empty to deposit the most this address can: its balance less the pool's vetting fee and the gas, which the wallet
            works out. The minimum is {ethFromWei(minimumWei)} ETH.
          </p>
        </>
      )}
      {reason && <p className={base.help}>{reason}</p>}
      {error && <p className={base.error} role="alert">{error}</p>}
      <div className={base.actions}>
        <button type="button" className={base.primary} disabled={disabled || !selected} onClick={review}>
          {amount.trim() ? "Review deposit" : "Review max deposit"}
        </button>
        <button type="button" className={base.button} disabled={disabled} onClick={onScan}>
          Scan for stealth payments
        </button>
      </div>
    </div>
  );
}

function NotesBlock({
  notes,
  error: loadError,
  disabled,
  withdrawReady,
  onWithdraw,
  onExit,
  onScan,
}: {
  notes: PoolNote[] | null;
  error: string;
  disabled: boolean;
  withdrawReady: boolean;
  onWithdraw: (note: { txHash: string; commitment: string }, amountWei: string) => void;
  onExit: (note: { txHash: string; commitment: string }) => void;
  onScan: (fromBlock: number, toBlock: number) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [range, setRange] = useState({ from: "", to: "" });

  return (
    <div className={base.block}>
      <strong>3. Your notes</strong>
      {loadError && <p className={base.error} role="alert">{loadError}</p>}
      {notes === null ? (
        !loadError && <p className={base.help}>Checking your notes on Sepolia…</p>
      ) : notes.length === 0 ? (
        <p className={base.help}>No notes yet. A deposit appears here as soon as it is signed.</p>
      ) : (
        <ul className={base.list}>
          {notes.map((n) => {
            const s = noteState(n);
            const key = `${n.txHash}:${n.commitment ?? ""}`;
            const verified = n.state === "verified" ? n : null;
            return (
              <li key={key} className={styles.note}>
                <div className={styles.row}>
                  <span className={styles.value}>{verified ? `${ethFromWei(verified.valueWei)} ETH` : "—"}</span>
                  <span className={styles[s.tone]}>{s.label}</span>
                </div>
                <span className={base.help}>
                  From tx <code>{short(n.txHash)}</code>
                  {s.detail ? ` · ${s.detail}` : ""}
                </span>
                {verified && (s.withdraw || s.exit) && (
                  <div className={base.actions}>
                    {s.withdraw && (
                      <button
                        type="button"
                        className={base.primary}
                        disabled={disabled || !withdrawReady}
                        onClick={() => {
                          setOpen(key);
                          setAmount(ethFromWei(verified.valueWei));
                          setError("");
                        }}
                      >
                        Withdraw to main
                      </button>
                    )}
                    {s.exit && (
                      <button type="button" className={base.button} disabled={disabled} onClick={() => onExit(verified)}>
                        Exit publicly (ragequit)
                      </button>
                    )}
                  </div>
                )}
                {verified && open === key && (
                  <div className={styles.inline}>
                    <label className={base.field}>
                      Amount to main (ETH); the rest stays in the pool as change
                      <input className={base.select} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
                    </label>
                    {error && <p className={base.error} role="alert">{error}</p>}
                    <div className={base.actions}>
                      <button
                        type="button"
                        className={base.primary}
                        disabled={disabled}
                        onClick={() => {
                          try {
                            const wei = weiFromEth(amount);
                            if (BigInt(wei) > BigInt(verified.valueWei)) throw new Error("That's more than this note holds.");
                            setOpen(null);
                            onWithdraw(verified, wei);
                          } catch (e) {
                            setError(message(e));
                          }
                        }}
                      >
                        Review withdrawal
                      </button>
                      <button type="button" className={base.button} onClick={() => setOpen(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <details className={styles.details}>
        <summary>Recover notes after restoring this wallet</summary>
        <p className={base.help}>Decrypts your notes from the pool's receipts in a block range (at most 256 blocks per scan).</p>
        <div className={styles.row}>
          <input className={base.select} inputMode="numeric" placeholder="From block" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
          <input className={base.select} inputMode="numeric" placeholder="To block" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
          <button
            type="button"
            className={base.button}
            disabled={disabled || !/^\d+$/.test(range.from) || !/^\d+$/.test(range.to) || Number(range.to) < Number(range.from)}
            onClick={() => onScan(Number(range.from), Number(range.to))}
          >
            Scan
          </button>
        </div>
      </details>
    </div>
  );
}
