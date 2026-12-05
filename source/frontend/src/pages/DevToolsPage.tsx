/**
 * Settings → Dev tools (#/settings/dev-tools, dev builds only). Minimal manual UI, connected to the Node backend:
 * wallets (create, import, unlock, accounts, recovery phrase), native ETH sends and
 * DEX-aggregated swaps on Sepolia. No LLM. Every action is a button; all work happens in the Node backend.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import {
  call,
  native,
  recordState,
  type BroadcastResult,
  type Prepared,
  type Quote,
  type SendBroadcast,
  type SendPreview,
  type SendSigned,
  type SendStatus,
  type SignedStep,
  type Status,
  type TrackedTransaction,
  type WalletEntry,
  type WalletView,
} from "@/lib/backend";

const box: CSSProperties = { border: "1px solid #ccc", borderRadius: 6, padding: 12, margin: "12px 0" };
const row: CSSProperties = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "6px 0" };
// Wallet PINs: exactly 4 digits, everywhere (create, import, unlock, reveal).
const pinProps = { type: "password", inputMode: "numeric", autoComplete: "off", style: { width: 120 } } as const; // no maxLength: it would cut pasted text before the non-digits are dropped
const digits = (s: string) => s.replace(/[^0-9]/g, "").slice(0, 4);
const mono: CSSProperties = { fontFamily: "monospace", fontSize: 12, wordBreak: "break-all" };

export default function DevToolsPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [wallets, setWallets] = useState<WalletEntry[]>([]);
  const [open, setOpen] = useState<WalletView | null>(null); // the unlocked wallet being shown
  const [account, setAccount] = useState<string>(""); // selected address
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [txVersion, setTxVersion] = useState(0); // bumped after a send so the history reloads

  /** Runs one button's action with a busy label and error reporting. */
  async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(label);
    setMsg(null);
    try {
      return await fn();
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      setBusy(null);
    }
  }

  const refresh = () =>
    run("Loading", async () => {
      setStatus(await call<Status>("status"));
      setWallets(await call<WalletEntry[]>("wallet.list"));
    });

  useEffect(() => {
    void refresh();
  }, []);

  function show(w: WalletView) {
    setOpen(w);
    if (!w.accounts.some((a) => a.address === account)) setAccount(w.accounts[0]?.address ?? "");
    void call<WalletEntry[]>("wallet.list").then(setWallets, () => {});
  }

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: 16, maxWidth: 900, margin: "0 auto" }}>
      <div style={row}>
        <a href="#/settings">← Settings</a>
        <h2 style={{ margin: 0 }}>Dev tools</h2>
      </div>

      <Network status={status} run={run} onChange={setStatus} />

      {busy && <p>⏳ {busy}…</p>}
      {msg && <p style={{ color: msg.error ? "crimson" : "green", whiteSpace: "pre-wrap" }}>{msg.text}</p>}

      <Wallets wallets={wallets} open={open} run={run} onOpen={show} onClose={() => setOpen(null)} onChanged={refresh} />

      {open && (
        <WalletPanel
          wallet={open}
          account={account}
          onSelect={setAccount}
          run={run}
          onUpdate={show}
          onLocked={() => {
            setOpen(null);
            void refresh();
          }}
        />
      )}

      {status && <Send status={status} wallet={open?.name ?? null} from={open ? account : ""} run={run} setMsg={setMsg} onSent={() => setTxVersion((v) => v + 1)} />}

      {status && <Swap status={status} wallet={open?.name ?? null} from={open ? account : ""} run={run} setMsg={setMsg} txVersion={txVersion} />}
    </div>
  );
}

type Run = <T>(label: string, fn: () => Promise<T>) => Promise<T | undefined>;

// ---------------------------------------------------------------------------

function Network({ status, run, onChange }: { status: Status | null; run: Run; onChange: (s: Status) => void }) {
  if (!status) return null;
  const update = (fn: () => Promise<unknown>) =>
    run("Updating", async () => {
      await fn();
      onChange(await call<Status>("status"));
    });
  return (
    <div style={row}>
      Network:
      <span>{status.mode} (configured at startup)</span>
      <button onClick={() => update(() => call("setPaused", { paused: !status.paused }))} style={{ color: status.paused ? "white" : "crimson", background: status.paused ? "crimson" : undefined }}>
        {status.paused ? "Swaps and sends paused — resume" : "Emergency stop"}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Wallets(props: {
  wallets: WalletEntry[];
  open: WalletView | null;
  run: Run;
  onOpen: (w: WalletView) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { wallets, open, run, onOpen } = props;
  const [unlocking, setUnlocking] = useState<{ name: string } | null>(null);
  const [pass, setPass] = useState("");
  const [form, setForm] = useState<"create" | "import" | null>(null);
  const [newName, setNewName] = useState("");
  const [newPass, setNewPass] = useState("");
  const [newPass2, setNewPass2] = useState("");
  const [importKind, setImportKind] = useState<"mnemonic" | "privateKey">("mnemonic");
  const [secret, setSecret] = useState(""); // recovery phrase or private key; cleared as soon as it's sent

  async function unlock() {
    if (!unlocking || pass.length !== 4) return;
    const w = await run("Unlocking", () => call<WalletView>("wallet.unlock", { name: unlocking.name, passphrase: pass }));
    setPass("");
    if (w) {
      setUnlocking(null);
      onOpen(w);
    }
  }

  async function submit() {
    if (newPass !== newPass2) return run("Checking", () => Promise.reject(new Error("PINs do not match.")));
    const w =
      form === "import"
        ? await run("Importing wallet", () =>
            call<WalletView>("wallet.import", { name: newName, passphrase: newPass, [importKind]: secret }),
          )
        : await run("Creating wallet", () => call<WalletView>("wallet.create", { name: newName, passphrase: newPass }));
    setNewPass("");
    setNewPass2("");
    if (w) {
      setSecret(""); // kept after a failed attempt so a PIN typo doesn't mean retyping 12 words
      setForm(null);
      setNewName("");
      onOpen(w);
    }
  }

  function toggle(f: "create" | "import") {
    setSecret("");
    setForm((cur) => (cur === f ? null : f));
  }

  return (
    <div style={box}>
      <div style={row}>
        <b>Wallets</b>
        <button onClick={() => toggle("create")}>{form === "create" ? "Cancel" : "Create wallet"}</button>
        <button onClick={() => toggle("import")}>{form === "import" ? "Cancel" : "Import wallet"}</button>
        <button onClick={props.onChanged}>Refresh</button>
      </div>

      {form === "import" && (
        <div>
          <div style={row}>
            Import from:
            <label>
              <input type="radio" checked={importKind === "mnemonic"} onChange={() => (setImportKind("mnemonic"), setSecret(""))} /> 12 or 24 words
            </label>
            <label>
              <input type="radio" checked={importKind === "privateKey"} onChange={() => (setImportKind("privateKey"), setSecret(""))} /> private key
            </label>
          </div>
          <div style={row}>
            {importKind === "mnemonic" ? (
              <textarea
                rows={2}
                style={{ width: "100%", fontFamily: "monospace" }}
                placeholder="recovery phrase: words separated by spaces"
                autoComplete="off"
                spellCheck={false}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            ) : (
              <input
                type="password"
                style={{ width: "100%", fontFamily: "monospace" }}
                placeholder="private key (64 hex characters, 0x optional)"
                autoComplete="off"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            )}
          </div>
          <div style={{ color: "#666", fontSize: 13 }}>
            {importKind === "mnemonic"
              ? "Same addresses as MetaMask for this phrase; you can add more accounts."
              : "A private key gives exactly one account (no recovery phrase to add more from)."}{" "}
            It's encrypted with the PIN you choose below and never leaves this computer.
          </div>
        </div>
      )}

      {form && (
        <div style={row}>
          <input placeholder="name (letters, digits, - _ .)" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <input {...pinProps} placeholder="new 4-digit PIN" value={newPass} onChange={(e) => setNewPass(digits(e.target.value))} />
          <input {...pinProps} placeholder="repeat PIN" value={newPass2} onChange={(e) => setNewPass2(digits(e.target.value))} />
          <button disabled={!newName || newPass.length !== 4 || (form === "import" && !secret.trim())} onClick={submit}>
            {form === "import" ? "Import" : "Create"}
          </button>
        </div>
      )}

      {!wallets.length && <p>No wallets yet.</p>}
      {wallets.map((w) => (
        <div key={w.name} style={row}>
          <span style={{ minWidth: 140 }}>
            🔒 {w.name}
          </span>
          {open?.name === w.name ? (
            <button onClick={props.onClose}>Hide</button>
          ) : w.unlocked ? (
            <button onClick={() => run("Opening", () => call<WalletView>("wallet.accounts", { name: w.name })).then((v) => v && onOpen(v))}>Open</button>
          ) : (
            <button
              onClick={() => {
                setPass("");
                setUnlocking({ name: w.name });
              }}
            >
              Unlock
            </button>
          )}
          {unlocking?.name === w.name && (
            <>
              <input
                {...pinProps}
                autoFocus
                placeholder="PIN"
                value={pass}
                onChange={(e) => setPass(digits(e.target.value))}
                onKeyDown={(e) => e.key === "Enter" && unlock()}
              />
              <button disabled={pass.length !== 4} onClick={unlock}>
                OK
              </button>
              <button onClick={() => setUnlocking(null)}>Cancel</button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

function WalletPanel(props: {
  wallet: WalletView;
  account: string;
  onSelect: (a: string) => void;
  run: Run;
  onUpdate: (w: WalletView) => void;
  onLocked: () => void;
}) {
  const { wallet, account, run, onUpdate } = props;
  const [label, setLabel] = useState("");
  const [renaming, setRenaming] = useState<{ index: number; label: string } | null>(null);
  const [phrasePass, setPhrasePass] = useState<string | null>(null);
  const [phrase, setPhrase] = useState<string | null>(null);
  const keyWallet = wallet.kind === "privateKey";
  const secretName = keyWallet ? "private key" : "recovery phrase";
  const [balances, setBalances] = useState<{ symbol: string; balance: string | null }[] | null>(null);

  useEffect(() => {
    setBalances(null);
    setPhrase(null);
  }, [wallet.name, account]);

  return (
    <div style={box}>
      <div style={row}>
        <b>🔓 {wallet.name}</b>
        <button onClick={() => run("Locking", () => call("wallet.lock", { name: wallet.name })).then(props.onLocked)}>Lock</button>
      </div>

      {wallet.accounts.map((a) => (
        <div key={a.index} style={row}>
          <label style={row}>
            <input type="radio" checked={account === a.address} onChange={() => props.onSelect(a.address)} />
            <span style={{ minWidth: 110 }}>
              #{a.index + 1} {a.name}
            </span>
            <span style={mono}>{a.address}</span>
          </label>
          {a.index > 0 &&
            (renaming?.index === a.index ? (
              <>
                <input value={renaming.label} onChange={(e) => setRenaming({ index: a.index, label: e.target.value })} />
                <button
                  onClick={() =>
                    run("Renaming", () => call<WalletView>("wallet.renameAccount", { name: wallet.name, index: a.index, label: renaming.label })).then((w) => {
                      if (w) {
                        setRenaming(null);
                        onUpdate(w);
                      }
                    })
                  }
                >
                  Save
                </button>
              </>
            ) : (
              <button onClick={() => setRenaming({ index: a.index, label: a.name })}>Rename</button>
            ))}
        </div>
      ))}

      {keyWallet ? (
        <div style={{ color: "#666", fontSize: 13 }}>Imported from a private key: this wallet has exactly one account.</div>
      ) : (
        <div style={row}>
          <input placeholder="new account name (optional)" value={label} onChange={(e) => setLabel(e.target.value)} />
          <button
            onClick={() =>
              run("Adding account", () => call<WalletView>("wallet.addAccount", { name: wallet.name, label })).then((w) => {
                if (w) {
                  setLabel("");
                  onUpdate(w);
                }
              })
            }
          >
            Add account
          </button>
        </div>
      )}

      <div style={row}>
        <button disabled={!account} onClick={() => run("Reading balances", () => call<typeof balances>("balances", { address: account })).then((b) => b && setBalances(b))}>
          Show balances
        </button>
        {balances?.map((b) => (
          <span key={b.symbol}>
            {b.symbol}: {b.balance === null ? "?" : Number(b.balance).toLocaleString("en-US", { maximumFractionDigits: 6 })}
          </span>
        ))}
      </div>

      <div style={row}>
        {phrase ? (
          <>
            <span style={{ ...mono, fontSize: 14, background: "#fff3cd", padding: 6 }}>{phrase}</span>
            <button onClick={() => setPhrase(null)}>Hide {secretName}</button>
          </>
        ) : phrasePass === null ? (
          <button onClick={() => setPhrasePass("")}>Show {secretName}</button>
        ) : (
          <>
            <span>Anyone who sees the {secretName} controls this wallet. Re-enter the PIN:</span>
            <input {...pinProps} autoFocus placeholder="PIN" value={phrasePass} onChange={(e) => setPhrasePass(digits(e.target.value))} />
            <button
              disabled={phrasePass.length !== 4}
              onClick={() =>
                run("Revealing", () => call<{ kind: string; value: string }>("wallet.showPhrase", { name: wallet.name, passphrase: phrasePass })).then((p) => {
                  setPhrasePass(null);
                  if (p) setPhrase(p.value);
                })
              }
            >
              Reveal
            </button>
            <button onClick={() => setPhrasePass(null)}>Cancel</button>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Swap(props: { status: Status; wallet: string | null; from: string; run: Run; setMsg: (m: { text: string; error?: boolean }) => void; txVersion: number }) {
  const { status, wallet, from, run } = props;
  const [tokenIn, setTokenIn] = useState("ETH");
  const [tokenOut, setTokenOut] = useState("USDC");
  const [amount, setAmount] = useState("0.001");
  const [slippagePct, setSlippagePct] = useState("0.5");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);

  const params = () => ({ tokenIn, tokenOut, amountIn: amount, slippageBps: Math.round(Number(slippagePct) * 100), from: from || undefined });

  useEffect(() => {
    setQuote(null);
    setPrepared(null);
  }, [tokenIn, tokenOut, amount, slippagePct, from]);

  const getQuote = () => run("Comparing routes", () => call<Quote>("swap.quote", params())).then((q) => q && setQuote(q));

  const prepare = () =>
    run("Preparing and simulating", () => call<Prepared>("swap.prepare", { ...params(), wallet })).then((p) => {
      if (p) {
        setPrepared(p);
        setQuote(p.quote);
      }
      return p;
    });

  /**
   * Sign -> save to tracked_transactions -> broadcast -> record the receipt.
   * Nothing is broadcast unless its hash is saved first (schema/README.md, contract 6).
   */
  async function execute(step: "approve" | "swap") {
    if (!prepared) return;
    const what = step === "approve" ? "Approval" : "Swap";
    const r = await run(`${what}: signing, saving and sending`, async () => {
      const storage = await native<{ unlocked: boolean }>("storage_status");
      if (!storage.unlocked) throw new Error("Unlock local data first (Settings, #/settings) so this transaction is saved to your history. Nothing was sent.");
      const clearReview = await native<{ digest: string; signable: boolean; blockReasons: string[] }>("review_swap_step", { wallet, id: prepared.id, step, expected: null });
      if (!clearReview.signable) throw new Error(clearReview.blockReasons[0] ?? "Blocked by wallet review.");
      const signed = await call<SignedStep>("swap.sign", { id: prepared.id, step, wallet, from, digest: clearReview.digest });
      try {
        await native("track_transaction", { chainId: signed.chainId, txHash: signed.hash, accountAddress: signed.from, nonce: signed.nonce });
      } catch (e) {
        throw new Error(`Not sent: it couldn't be saved to your history (${e instanceof Error ? e.message : e}).`);
      }
      const sent = await call<BroadcastResult>("swap.broadcast", { id: prepared.id, step });
      await recordState(signed.chainId, sent).catch(() => {}); // stays pending; "Check pending" reconciles it
      return sent;
    });
    setHistoryVersion((v) => v + 1);
    if (!r) return;
    const note = r.status === "unknown" ? ` (sending failed: ${r.error}; it may still reach the network, so check before trying again)` : "";
    props.setMsg({ text: `${what} ${r.status}${note}: ${r.explorerUrl}`, error: r.status === "reverted" || r.status === "unknown" });
    if (step === "approve" && r.status === "success") {
      const p = await prepare(); // re-quote and simulate the swap
      if (p) props.setMsg({ text: `Approval confirmed (${r.explorerUrl}). Now sign the swap.` });
    } else setPrepared(null);
  }

  return (
    <div style={box}>
      <b>Swap (best route across {status.venues.join(", ")})</b>
      <div style={row}>
        <input style={{ width: 110 }} value={amount} onChange={(e) => setAmount(e.target.value)} />
        <select value={tokenIn} onChange={(e) => setTokenIn(e.target.value)}>
          {status.tokens.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        →
        <select value={tokenOut} onChange={(e) => setTokenOut(e.target.value)}>
          {status.tokens.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <button
          title="Swap direction"
          onClick={() => {
            setTokenIn(tokenOut);
            setTokenOut(tokenIn);
          }}
        >
          ⇄
        </button>
        slippage
        <input style={{ width: 50 }} value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} />% (max {status.maxSlippageBps / 100}%)
      </div>
      <div style={row}>
        <button onClick={getQuote}>Get quote</button>
        <button disabled={!wallet || !from || status.paused} onClick={prepare} title={!wallet ? "Unlock a wallet and pick an account first" : ""}>
          Prepare swap
        </button>
        {!wallet && <span style={{ color: "#666" }}>Unlock a wallet to swap.</span>}
        {wallet && from && (
          <span style={{ color: "#666" }}>
            from {wallet} <span style={mono}>{from}</span>
          </span>
        )}
      </div>

      {quote && (
        <div>
          <p>
            <b>
              {quote.amountIn} {quote.tokenIn.symbol} → {Number(quote.amountOut).toLocaleString("en-US", { maximumFractionDigits: 6 })} {quote.tokenOut.symbol}
            </b>{" "}
            via <b>{quote.best.name}</b> ({quote.best.pathSymbols.join(" → ")})
            <br />
            {quote.price} · minimum received {Number(quote.minimumAmountOut).toLocaleString("en-US", { maximumFractionDigits: 6 })} {quote.tokenOut.symbol} · price impact{" "}
            {quote.priceImpactPct ?? "?"}%{quote.routes.length > 1 && ` · ${quote.savingsVsWorstPct}% better than the worst route`}
            {quote.allowance && (
              <>
                <br />
                balance {quote.allowance.balance} {quote.tokenIn.symbol}
                {!quote.allowance.hasSufficientBalance && <span style={{ color: "crimson" }}> (not enough)</span>}
                {quote.allowance.needsApproval && " · needs an approval first"}
              </>
            )}
          </p>
          <details>
            <summary>{quote.routes.length} routes compared</summary>
            <table style={{ fontSize: 12, borderCollapse: "collapse" }}>
              <tbody>
                {quote.routes.map((r, i) => (
                  <tr key={i}>
                    <Td>{i === 0 ? "★" : ""}</Td>
                    <Td>{r.name}</Td>
                    <Td>{r.pathSymbols.join(" → ")}</Td>
                    <Td>{Number(r.amountOut).toLocaleString("en-US", { maximumFractionDigits: 6 })}</Td>
                    <Td>{r.diffVsBestPct}%</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </div>
      )}

      {prepared && (
        <div style={{ ...box, background: "#f7f7f7" }}>
          <div>Swap value ≈ ${prepared.valueUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })} (cap ${status.maxTxUsd.toLocaleString("en-US")})</div>
          <div>
            Router: <span style={mono}>{prepared.swap.to}</span>
          </div>
          {prepared.needsApproval && prepared.approve && (
            <div style={row}>
              <button onClick={() => execute("approve")}>
                Step 1: approve exactly {prepared.quote.amountIn} {prepared.quote.tokenIn.symbol}
              </button>
              <span style={{ color: "#666" }}>bounded to this swap, for this router only</span>
            </div>
          )}
          {prepared.simulated ? (
            <div style={row}>
              <button style={{ fontWeight: "bold" }} onClick={() => execute("swap")}>
                {prepared.needsApproval ? "Step 2: " : ""}Sign and send swap
              </button>
              <span style={{ color: "green" }}>simulation passed</span>
            </div>
          ) : (
            <div style={{ color: "#a60" }}>{prepared.simulationError}</div>
          )}
        </div>
      )}

      {from && status.chainId && <History chainId={status.chainId} account={from} version={historyVersion + props.txVersion} run={run} explorer={status.explorer} />}
    </div>
  );
}

// ---------------------------------------------------------------------------

type Sent = { id: string; hash: string; chainId: string; result: SendBroadcast };

/**
 * Native ETH send: prepare (balance, nonce, gas, fees, simulation; nothing signed) -> preview ->
 * one approval -> Rust signs and every field is verified -> hash saved to history -> broadcast once ->
 * confirmations. An unclear broadcast can only re-send the SAME signed bytes.
 */
function Send(props: { status: Status; wallet: string | null; from: string; run: Run; setMsg: (m: { text: string; error?: boolean }) => void; onSent: () => void }) {
  const { status, wallet, from, run, setMsg } = props;
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("0.001");
  const [preview, setPreview] = useState<SendPreview | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [chain, setChain] = useState<SendStatus | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => setPreview(null), [to, amount, from, wallet]);
  useEffect(() => {
    if (!preview) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [preview]);
  const secondsLeft = preview ? Math.max(0, Math.ceil((preview.expiresAt - now) / 1000)) : 0;

  const prepare = () =>
    run("Preparing: balance, nonce, gas, fees and simulation", () => call<SendPreview>("send.prepare", { wallet, from, to: to.trim(), amount: amount.trim() })).then((p) => {
      if (!p) return;
      setPreview(p);
      setSent(null);
      setChain(null);
      setNow(Date.now());
    });

  /** Polls the chain until the send is confirmed, reverted, replaced or dropped (at most 3 minutes). */
  async function track(hash: string, chainId: string) {
    const until = Date.now() + 180_000;
    while (Date.now() < until) {
      const s = await call<SendStatus>("send.status", { hash }).catch(() => null);
      if (s) {
        setChain(s);
        if (s.outcome === "confirmed" || s.outcome === "reverted") {
          await recordState(chainId, { hash, status: s.outcome === "confirmed" ? "success" : "reverted", blockNumber: s.blockNumber, blockHash: s.blockHash }).catch(() => {});
          return props.onSent();
        }
        if (s.outcome === "replaced" || s.outcome === "dropped") return props.onSent();
      }
      await new Promise((done) => setTimeout(done, 4000));
    }
  }

  async function afterBroadcast(s: Sent) {
    setSent(s);
    props.onSent();
    const { status: st, detail, error } = s.result;
    if (st === "rejected") {
      await native("update_tracked_transaction", { chainId: s.chainId, txHash: s.hash, status: "dropped", blockNumber: null, blockHash: null, receiptStatus: null }).catch(() => {});
      return setMsg({ text: `Not broadcast: ${detail}${error ? ` (${error})` : ""}`, error: true });
    }
    if (st === "unknown") return setMsg({ text: `Broadcast unclear: ${detail}`, error: true });
    setMsg({ text: `Broadcast ${st}: pending until it is in a block. ${s.result.explorerUrl}` });
    await track(s.hash, s.chainId);
  }

  /** The approval: sign -> save to tracked_transactions -> broadcast. Nothing is broadcast unless its hash is saved first. */
  async function approve() {
    if (!preview || !wallet) return;
    const p = preview;
    const s = await run("Signing with Rust, saving and sending", async () => {
      const storage = await native<{ unlocked: boolean }>("storage_status");
      if (!storage.unlocked) throw new Error("Unlock local data first (Settings, #/settings) so this transaction is saved to your history. Nothing was signed or sent.");
      const clearReview = await native<{ digest: string; signable: boolean; blockReasons: string[] }>("review_send", { wallet, id: p.id, expected: null });
      if (!clearReview.signable) throw new Error(clearReview.blockReasons[0] ?? "Blocked by wallet review.");
      const signed = await call<SendSigned>("send.sign", { id: p.id, wallet, digest: clearReview.digest });
      try {
        await native("track_transaction", { chainId: signed.chainId, txHash: signed.hash, accountAddress: signed.from, nonce: signed.nonce });
      } catch (e) {
        throw new Error(`Not sent: it couldn't be saved to your history (${e instanceof Error ? e.message : e}).`);
      }
      const result = await call<SendBroadcast>("send.broadcast", { id: p.id });
      return { id: p.id, hash: signed.hash, chainId: signed.chainId, result };
    });
    setPreview(null);
    if (s) await afterBroadcast(s);
  }

  const resend = () =>
    sent &&
    run("Re-sending the same signed transaction", () => call<SendBroadcast>("send.broadcast", { id: sent.id })).then((result) => result && afterBroadcast({ ...sent, result }));

  const describe = (s: SendStatus) =>
    s.outcome === "pending"
      ? "pending (in the mempool, not yet in a block)"
      : s.outcome === "included"
        ? `included in block ${s.blockNumber}, succeeded, ${s.confirmations}/${s.required} confirmations`
        : s.outcome === "confirmed"
          ? `CONFIRMED in block ${s.blockNumber}, succeeded, ${s.confirmations} confirmations`
          : s.outcome === "reverted"
            ? `REVERTED in block ${s.blockNumber}: the ETH did not move, the fee was paid`
            : s.outcome === "replaced"
              ? "REPLACED: another transaction with the same nonce was mined instead"
              : s.outcome === "dropped"
                ? "DROPPED: left the mempool without being mined"
                : "not visible on the network yet";

  return (
    <div style={box}>
      <b>Send ETH (Sepolia)</b>
      <div style={row}>
        to
        <input style={{ ...mono, width: 360 }} placeholder="0x… recipient address" autoComplete="off" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)} />
        <input style={{ width: 100 }} value={amount} onChange={(e) => setAmount(e.target.value)} /> ETH
        <button disabled={!wallet || !from || !to.trim() || status.paused} onClick={prepare} title={!wallet ? "Unlock a wallet and pick an account first" : ""}>
          Prepare send
        </button>
      </div>
      {!wallet ? (
        <div style={{ color: "#666" }}>Unlock a wallet to send.</div>
      ) : (
        from && (
          <div style={{ color: "#666" }}>
            from {wallet} <span style={mono}>{from}</span>
          </div>
        )
      )}

      {preview && (
        <div style={{ ...box, background: "#f7f7f7" }}>
          <div style={{ color: "#666" }}>Check every line. Nothing is signed until you approve.</div>
          <table style={{ fontSize: 13, borderCollapse: "collapse" }}>
            <tbody>
              <Tr k="Network" v={`Sepolia (chain id ${preview.chainId.split(":")[1]})`} />
              <Tr k="From" v={<span style={mono}>{preview.from}</span>} />
              <Tr k="To" v={<span style={mono}>{preview.to}</span>} />
              <Tr k="Amount" v={`${preview.amount} ETH (${preview.amountWei} wei)`} />
              <Tr k="Current balance" v={`${preview.balance} ETH (block ${preview.blockNumber})`} />
              <Tr k="Nonce" v={preview.nonce} />
              <Tr k="Gas limit" v={`${preview.gas} (eth_estimateGas: ${preview.gasEstimate}${preview.gas !== preview.gasEstimate ? ", +20% buffer" : ""})`} />
              <Tr k="Base fee" v={`${preview.baseFeeGwei} gwei (next block)`} />
              <Tr k="Priority fee" v={`${preview.priorityFeeGwei} gwei (from ${preview.tipSource})`} />
              <Tr k="Max fee per gas" v={`${preview.maxFeePerGasGwei} gwei (2 × base fee + priority fee)`} />
              <Tr k="Estimated fee" v={`${preview.estimatedFee} ETH`} />
              <Tr k="Maximum fee" v={`${preview.maxFee} ETH (gas limit × max fee per gas)`} />
              <Tr k="Maximum total" v={<b>{preview.maxTotal} ETH (amount + maximum fee)</b>} />
              <Tr k="Simulation" v={<span style={{ color: "green" }}>passed (eth_call)</span>} />
              <Tr k="Approval ID" v={<span style={mono}>{preview.approvalId}</span>} />
            </tbody>
          </table>
          {preview.warnings.map((w) => (
            <div key={w} style={{ color: "#a60" }}>
              ⚠️ {w}
            </div>
          ))}
          <div style={row}>
            <button style={{ fontWeight: "bold" }} disabled={secondsLeft === 0 || status.paused} onClick={approve}>
              Approve: sign and send {preview.amount} ETH
            </button>
            <button onClick={() => setPreview(null)}>Cancel</button>
            <span style={{ color: secondsLeft ? "#666" : "crimson" }}>
              {secondsLeft ? `${secondsLeft}s left · signs with Rust, then broadcasts once` : "Approval expired: prepare again for fresh fees."}
            </span>
          </div>
        </div>
      )}

      {sent && (
        <div style={{ ...box, background: "#f7f7f7" }}>
          <div>
            Hash <span style={mono}>{sent.hash}</span>
          </div>
          <div>
            Broadcast: <b>{sent.result.status}</b> · {sent.result.detail}
          </div>
          {sent.result.error && <div style={{ color: "#a60" }}>RPC message: {sent.result.error}</div>}
          {sent.result.status === "unknown" && (
            <div style={row}>
              <button onClick={resend}>Re-send the same signed transaction</button>
              <span style={{ color: "#666" }}>same hash and nonce, so it cannot be paid twice</span>
            </div>
          )}
          {chain && (
            <div>
              Chain: <b>{describe(chain)}</b>
              {chain.receipt && ` · gas used ${chain.receipt.gasUsed} × ${chain.receipt.effectiveGasPriceGwei} gwei = actual fee ${chain.receipt.fee} ETH`}
              {chain.warnings.map((w) => (
                <div key={w} style={{ color: "#a60" }}>
                  ⚠️ {w}
                </div>
              ))}
            </div>
          )}
          <div style={mono}>{sent.result.explorerUrl}</div>
        </div>
      )}
    </div>
  );
}

function Tr({ k, v }: { k: string; v: ReactNode }) {
  return (
    <tr>
      <td style={{ padding: "2px 12px 2px 0", color: "#666", whiteSpace: "nowrap" }}>{k}</td>
      <td style={{ padding: "2px 0" }}>{v}</td>
    </tr>
  );
}

// ---------------------------------------------------------------------------

/** This account's rows in tracked_transactions (local encrypted storage). */
function History(props: { chainId: string; account: string; version: number; run: Run; explorer: string }) {
  const { chainId, account, run } = props;
  const [rows, setRows] = useState<TrackedTransaction[] | null>(null);
  const [locked, setLocked] = useState(false);

  async function load() {
    const s = await native<{ unlocked: boolean }>("storage_status").catch(() => ({ unlocked: false }));
    setLocked(!s.unlocked);
    if (s.unlocked) setRows(await native<TrackedTransaction[]>("list_tracked_transactions", { chainId, accountAddress: account }).catch(() => null));
  }

  useEffect(() => {
    void load();
  }, [chainId, account, props.version]);

  const checkPending = () =>
    run("Checking pending transactions", async () => {
      for (const r of rows ?? []) {
        if (r.status !== "pending" && r.status !== "unknown") continue;
        await recordState(chainId, await call<BroadcastResult>("tx.state", { hash: r.txHash }));
      }
      await load();
    });

  const label = (r: TrackedTransaction) =>
    r.status === "included" || r.status === "finalized" ? `${r.status}, ${r.receiptStatus === 1 ? "succeeded" : "reverted"} in block ${r.blockNumber}` : r.status;

  return (
    <div style={{ marginTop: 12 }}>
      <div style={row}>
        <b>Transactions</b>
        {!locked && <button onClick={checkPending}>Check pending</button>}
      </div>
      {locked ? (
        <div style={{ color: "#666" }}>Local data is locked. Unlock it in Settings (#/settings) to see and save transaction history.</div>
      ) : !rows?.length ? (
        <div style={{ color: "#666" }}>None yet for this account.</div>
      ) : (
        rows.map((r) => (
          <div key={r.txHash} style={mono}>
            {new Date(r.createdAt).toLocaleString()} · nonce {r.nonce} · {label(r)} · {props.explorer}/tx/{r.txHash}
          </div>
        ))
      )}
    </div>
  );
}

function Td({ children }: { children: ReactNode }) {
  return <td style={{ padding: "2px 8px", borderBottom: "1px solid #eee" }}>{children}</td>;
}
