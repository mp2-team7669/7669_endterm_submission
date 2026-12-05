// Reproduction (C8): the 10-minute idle lock never fires while the window keeps getting focus events.
//
// At 0f0de0c the only idle lock is the Node bridge's per-wallet PIN session (backend/server/bridge.ts:76-92,
// IDLE_LOCK_MS = 10 min): every wallet call goes through passphraseFor(), which calls remember() and restarts the
// timer. useWalletList (frontend/src/features/wallet/useWalletList.ts) refreshes on every window "focus" event and
// calls wallet.accounts for each unlocked wallet, so each focus (alt-tab, clicking the window, a notification)
// restarts every wallet's 10 minutes. A user who leaves the app open and only switches back to it now and then
// never gets locked out.
//
// How it works: a fake clock replaces setTimeout/clearTimeout/setInterval/Date.now (also on the fake window), and
// the script fires a window "focus" event every minute for 15 minutes, with no mouse or keyboard input at all.
// A control run does the same with no focus events. Each minute it records whether a lock happened.
//   Bridge mode (a checkout whose backend/server/bridge.ts keeps PIN sessions, i.e. 0f0de0c): the checkout's REAL
//   bridge runs in this process on a fake stdin/stdout, exactly the JSON-lines protocol Tauri uses, and the
//   checkout's REAL useWalletList hook is rendered with react-dom (a component that renders nothing, so no DOM is
//   needed). Its backend_call goes through window.__TAURI_INTERNALS__.invoke straight to that bridge. The wallet is
//   a .locked file written with the checkout's own saveWallet() in a temporary vault (PAWS_OWS_VAULT). External
//   pieces faked: the OWS native addon is not built in the checkout, so `ows-node.node` is replaced by one function,
//   listWallets() = [] (no unprotected OWS wallets); nothing that is called here signs. "Locked" = wallet.list
//   reports the wallet unlocked:false, i.e. the bridge dropped the PIN.
//   App-lock mode (a checkout with frontend/src/features/animations/useInactivityLock.ts, added in f1ce6aa6): the
//   REAL useInactivityLock(true) and useWalletList hooks are rendered together, as MainLayout does. Wallet sessions
//   live in Rust there, so the Tauri side is a recording fake (wallet.list / wallet.accounts / wallet.lock /
//   lock_storage). "Locked" = the hook's `locked` turns true and lockAppAndDatabase() locks the wallet and the
//   database.
// Vite build-time values are recreated in memory for imported frontend modules: CSS/asset imports load as empty
// modules and import.meta.env is set as vite.config.ts defines it for the desktop build. No checkout file changes.
// Offline: the bridge is only asked wallet.unlock, wallet.list and wallet.accounts, which read local files.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's frontend/; ../_both.mts)
// Usage (from the PAWS checkout's frontend/ folder, so react and the @/ alias resolve):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (with focus every minute nothing locks within 15 minutes), 0 = not reproduced,
//       2 = could not run.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "frontend");

const argv = process.argv.slice(2);
const ai = argv.indexOf("--paws");
const PAWS = resolve(ai >= 0 && argv[ai + 1] ? argv[ai + 1]! : resolve(process.cwd(), ".."));
const F = PAWS + "/frontend/src/";
const B = PAWS + "/backend/";
const write = process.stdout.write.bind(process.stdout);
const out = (s: string) => void write(s + "\n");
const fail = (s: string) => {
  out(s);
  process.exit(2);
};
if (!existsSync(F + "features/wallet/useWalletList.ts")) fail(`not a PAWS checkout with frontend/src/features/wallet/useWalletList.ts: ${PAWS} (pass --paws <dir>)`);

const bridgeSrc = existsSync(B + "server/bridge.ts") ? readFileSync(B + "server/bridge.ts", "utf8") : "";
const BRIDGE_MODE = /IDLE_LOCK_MS/.test(bridgeSrc) && /"wallet\.accounts"/.test(bridgeSrc) && /function remember\(/.test(bridgeSrc);
const APP_LOCK_MODE = existsSync(F + "features/animations/useInactivityLock.ts");
if (!BRIDGE_MODE && !APP_LOCK_MODE) fail("found no idle lock to test: neither the bridge PIN session (IDLE_LOCK_MS + remember) nor useInactivityLock.ts");

// ---- Vite's build-time values (in memory) and, in bridge mode, the missing OWS native addon
const ADDON = B + "native/ows-node.node";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === ADDON || spec.endsWith("/native/ows-node.node")) return { url: pathToFileURL(ADDON).href, format: "commonjs", shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === pathToFileURL(ADDON).href) return { format: "commonjs", source: "module.exports = { listWallets: () => [] };", shortCircuit: true };
    if (/\.(css|svg|png|jpe?g|gif|webp|woff2?|mp3|wav|riv)(\?.*)?$/.test(url))
      return { format: "module", source: "export default new Proxy({}, { get: (_, k) => (typeof k === 'string' ? k : undefined) });", shortCircuit: true };
    const r = next(url, ctx);
    if (url.startsWith("file://" + F) && r.source && String(r.source).includes("import.meta.env"))
      return { ...r, source: 'import.meta.env = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: "/", VITE_PAWS_PHONE: "" };\n' + String(r.source) };
    return r;
  },
});
if (BRIDGE_MODE && !existsSync(ADDON)) {
  const realExists = fs.existsSync;
  (fs as any).existsSync = (p: fs.PathLike) => (String(p) === ADDON ? true : realExists(p));
  syncBuiltinESMExports();
}

// ---- fake window (an EventTarget) and the Tauri transport
type Invoke = (cmd: string, args: Record<string, any>) => Promise<unknown>;
let transport: Invoke = async () => null;
const pending = new Set<Promise<unknown>>();
const win: any = new EventTarget();
win.location = { hash: "#/" };
win.HTMLIFrameElement = class HTMLIFrameElement {};
win.document = Object.assign(new EventTarget(), { nodeType: 9, nodeName: "#document", activeElement: null, body: null, defaultView: win });
win.__TAURI_INTERNALS__ = {
  invoke: (cmd: string, args: Record<string, any> = {}) => {
    const p = transport(cmd, args);
    pending.add(p);
    p.finally(() => pending.delete(p)).catch(() => {});
    return p;
  },
};
(globalThis as any).window = win;
(globalThis as any).isTauri = true;

// ---- fake clock
const real = { setTimeout, clearTimeout, setInterval, clearInterval, now: Date.now };
let now = real.now();
const START = now;
let nextId = 1;
const timers = new Map<number, { at: number; fn: (...a: any[]) => void; args: any[]; every?: number }>();
class Handle {
  constructor(readonly id: number) {}
  unref() { return this; }
  ref() { return this; }
  hasRef() { return true; }
  refresh() { return this; }
  [Symbol.toPrimitive]() { return this.id; }
}
const idOf = (h: unknown) => (h instanceof Handle ? h.id : Number(h));
function installClock() {
  const fakeSet = (fn: any, ms = 0, ...args: any[]) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args });
    return new Handle(id);
  };
  const fakeInterval = (fn: any, ms = 0, ...args: any[]) => {
    const id = nextId++;
    const every = Math.max(1, Number(ms) || 0);
    timers.set(id, { at: now + every, fn, args, every });
    return new Handle(id);
  };
  const fakeClear = (h: unknown) => void timers.delete(idOf(h));
  Object.assign(globalThis, { setTimeout: fakeSet, clearTimeout: fakeClear, setInterval: fakeInterval, clearInterval: fakeClear });
  Object.assign(win, { setTimeout: fakeSet, clearTimeout: fakeClear, setInterval: fakeInterval, clearInterval: fakeClear });
  Date.now = () => now;
}
/** Lets real async work (bridge replies, scrypt, React commits) finish while the fake clock stands still. */
async function settle() {
  let quiet = 0;
  for (let n = 0; n < 20000 && quiet < 30; n++) {
    await new Promise((r) => setImmediate(r));
    if (pending.size) {
      quiet = 0;
      await Promise.allSettled([...pending]);
    } else quiet++;
  }
}
async function advance(ms: number) {
  const target = now + ms;
  for (;;) {
    let due: [number, { at: number; fn: (...a: any[]) => void; args: any[]; every?: number }] | undefined;
    for (const e of timers) if (e[1].at <= target && (!due || e[1].at < due[1].at)) due = e;
    if (!due) break;
    const [id, t] = due;
    now = t.at;
    if (t.every) t.at += t.every;
    else timers.delete(id);
    t.fn(...t.args);
    await settle();
  }
  now = target;
}
const mins = () => Math.round((now - START) / 60_000);

// ---- React: the checkout's own react / react-dom, rendering a component that renders nothing
const req = createRequire(F + "main.tsx");
const React = (await import(pathToFileURL(req.resolve("react")).href)).default;
const { createRoot } = await import(pathToFileURL(req.resolve("react-dom/client")).href);
function fakeContainer() {
  const doc = win.document;
  return Object.assign(new EventTarget(), { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: doc, childNodes: [], firstChild: null, removeChild() {}, appendChild() {} });
}
async function mount(useHooks: () => void) {
  const root = createRoot(fakeContainer());
  root.render(React.createElement(() => (useHooks(), null)));
  await settle();
  return root;
}

out(`PAWS checkout: ${PAWS}`);
out(`idle locks found: ${[BRIDGE_MODE && "bridge PIN session (backend/server/bridge.ts IDLE_LOCK_MS, remember())", APP_LOCK_MODE && "app lock (features/animations/useInactivityLock.ts)"].filter(Boolean).join(" + ")}`);
out(`timeline: fake clock, 15 minutes, no mouse/keyboard input; "focus" = a window focus event every minute\n`);

const results: { name: string; focus: boolean; lockedAt: number | null }[] = [];

// ============================================================ bridge mode (per-wallet PIN session in Node)
if (BRIDGE_MODE) {
  const vault = mkdtempSync(join(tmpdir(), "paws-idle-vault-"));
  process.env.PAWS_OWS_VAULT = vault;
  const stdin = new PassThrough();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  let buf = "";
  process.stdout.write = ((chunk: any, ...rest: any[]) => {
    buf += String(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const msg = JSON.parse(line);
        const w = waiting.get(msg.id);
        if (w) {
          waiting.delete(msg.id);
          msg.ok ? w.ok(msg.result) : w.no(new Error(msg.error));
        }
      } catch {
        /* not a protocol line */
      }
    }
    const cb = rest.find((x) => typeof x === "function");
    if (cb) cb();
    return true;
  }) as any;
  const calls: string[] = [];
  let rid = 0;
  const bridgeCall = (method: string, params: object) =>
    new Promise((ok, no) => {
      const id = ++rid;
      waiting.set(id, { ok, no });
      stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  transport = async (cmd, args) => {
    if (cmd !== "backend_call") return null;
    calls.push(args.method);
    return JSON.stringify(await bridgeCall(args.method, JSON.parse(args.params ?? "{}")));
  };
  try {
    const { saveWallet } = await import(B + "src/wallet/ows.ts");
    await import(B + "server/bridge.ts");
    const { call } = await import(F + "lib/backend.ts");
    const { useWalletList } = await import(F + "features/wallet/useWalletList.ts");
    installClock();
    const ADDR = "0x52908400098527886E0F7030069857D2E4169EE7";

    for (const focus of [false, true]) {
      const name = focus ? "focusme" : "control";
      await saveWallet({ v: 1, ows: { id: `id-${name}`, name, created_at: new Date(now).toISOString(), accounts: [{ chain_id: "eip155:11155111", address: ADDR, derivation_path: "m/44'/60'/0'/0/0" }] }, accounts: [] }, "1234", vault);
      out(`--- bridge PIN session, ${focus ? "focus event every minute" : "control: no focus events"} (wallet '${name}')`);
      await call("wallet.unlock", { name, passphrase: "1234" }); // the PIN entered on Welcome back
      calls.length = 0;
      let nothingOpen = 0;
      const root = await mount(() => useWalletList(() => void nothingOpen++));
      const t0 = now;
      let lockedAt: number | null = null;
      const row: string[] = [];
      for (let m = 1; m <= 15; m++) {
        await advance(60_000);
        if (focus) {
          win.dispatchEvent(new Event("focus"));
          await settle();
        }
        const list = (await call("wallet.list")) as { name: string; unlocked: boolean }[];
        const unlocked = list.find((w) => w.name === name)?.unlocked;
        if (!unlocked && lockedAt === null) lockedAt = Math.round((now - t0) / 60_000);
        row.push(`${m}:${unlocked ? "open" : "LOCKED"}`);
      }
      root.unmount();
      await settle();
      const accounts = calls.filter((c) => c === "wallet.accounts").length;
      out(`  minute by minute: ${row.join(" ")}`);
      out(`  wallet.accounts calls from useWalletList: ${accounts}; "nothing open" (sent to Welcome back): ${nothingOpen}`);
      out(`  -> ${lockedAt === null ? "NEVER LOCKED in 15 minutes" : `locked at minute ${lockedAt}`}`);
      results.push({ name: "bridge PIN session", focus, lockedAt });
      // lock it before the next run so its timer doesn't matter
      await call("wallet.lock", { name }).catch(() => {});
    }
  } catch (e) {
    rmSync(vault, { recursive: true, force: true });
    fail(`could not run the bridge: ${e instanceof Error ? e.message : String(e)}`);
  }
  rmSync(vault, { recursive: true, force: true });
}

// ============================================================ app-lock mode (useInactivityLock, f1ce6aa6)
if (APP_LOCK_MODE) {
  const { useInactivityLock } = await import(F + "features/animations/useInactivityLock.ts");
  const { useWalletList } = await import(F + "features/wallet/useWalletList.ts");
  installClock();
  for (const focus of [false, true]) {
    const log: string[] = [];
    let open = true;
    transport = async (cmd, args) => {
      if (cmd === "backend_call") {
        const method = args.method as string;
        log.push(method);
        if (method === "wallet.list") return JSON.stringify([{ name: "main", protected: true, unlocked: open }]);
        if (method === "wallet.accounts") {
          if (!open) throw new Error("Wallet 'main' is locked. Unlock it first.");
          return JSON.stringify({ name: "main", kind: "mnemonic", accounts: [{ index: 0, name: "Account 1", address: "0x52908400098527886E0F7030069857D2E4169EE7" }] });
        }
        if (method === "wallet.lock") {
          open = false;
          return JSON.stringify(null);
        }
        return JSON.stringify(null);
      }
      log.push(cmd);
      if (/lock_storage/.test(cmd)) return null;
      return null;
    };
    out(`--- app lock (useInactivityLock + useWalletList, as MainLayout), ${focus ? "focus event every minute" : "control: no focus events"}`);
    let locked = false;
    const root = await mount(() => {
      locked = useInactivityLock(true).locked;
      useWalletList(() => {});
    });
    const t0 = now;
    let lockedAt: number | null = null;
    const row: string[] = [];
    for (let m = 1; m <= 15; m++) {
      await advance(60_000);
      if (focus) {
        win.dispatchEvent(new Event("focus"));
        await settle();
      }
      if (locked && lockedAt === null) lockedAt = Math.round((now - t0) / 60_000);
      row.push(`${m}:${locked ? "LOCKED" : "open"}`);
    }
    root.unmount();
    await settle();
    out(`  minute by minute: ${row.join(" ")}`);
    out(`  focus refreshes (wallet.accounts): ${log.filter((c) => c === "wallet.accounts").length}; wallet.lock: ${log.filter((c) => c === "wallet.lock").length}; database lock (${log.filter((c) => /lock_storage/.test(c)).join(",") || "none"})`);
    out(`  -> ${lockedAt === null ? "NEVER LOCKED in 15 minutes" : `locked at minute ${lockedAt}`}`);
    results.push({ name: "app lock", focus, lockedAt });
  }
}

const withFocus = results.filter((r) => r.focus);
const vulnerable = withFocus.length > 0 && withFocus.every((r) => r.lockedAt === null);
const controlsLock = results.filter((r) => !r.focus).every((r) => r.lockedAt !== null);
out(`\ncontrols (no focus) locked as designed: ${controlsLock ? "yes" : "NO"}`);
out(`RESULT: ${vulnerable ? "VULNERABLE: with a focus event every minute and no input, nothing locks within 15 minutes" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
