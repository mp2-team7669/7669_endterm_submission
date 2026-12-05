// Reproduction: the account-name dialog accepts names that the wallet backend then rejects (C5).
//
// "Add account" / "Rename" open NameDialog (frontend/src/features/wallet/components/NameDialog.tsx). Its validator
// only checks: not empty, at most 32 characters (UTF-16 units), not already taken. The backend's rule is stricter:
// letters, digits, space, '_', '.', '-' only (0f0de0c: LABEL_RE in backend/src/wallet/accounts.ts:19; main: Rust
// validate_label in frontend/src-tauri/src/wallet/store.rs:186-194). So "Mom's" or "💰" pass the dialog, the user
// confirms, and the save fails afterwards; the reopened dialog shows the old name.
//
// How it works: offline, no network. For each test name it runs BOTH validators of the checkout:
//   * dialog: renders the checkout's own NameDialog component (react-dom/server) with the name filled in, and reads
//     whether its confirm button is enabled (`disabled={!!error || busy}`: enabled = the dialog's validator accepts);
//   * backend: adds an account with that label to a throwaway wallet through the checkout's own code:
//       0f0de0c (TS core): createWallet + addAccount (backend/src/wallet/ows.ts, accounts.ts) on OWS, vault in a temp dir;
//       main (Rust core): commands::wallet::manage "wallet.create" + "wallet.addAccount", compiled from the checkout's
//       Rust files by ../_rust-wallet-core/make-core.mjs (no Tauri; see ../_wallet-helpers.mts and the README).
// A MISMATCH is a name the dialog accepts and the backend rejects. Controls: "Savings" (both accept), "" and a 33-letter
// name (the dialog refuses).
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (some name passes the dialog and fails in the backend), 0 = not reproduced,
//       2 = could not run (not a checkout, build failed, or a control misbehaved).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");
import { importFrontend, runCore, rustCore, useOwsAddon, walletCore } from "../_wallet-helpers.mts";

const argv = process.argv.slice(2);
const i = argv.indexOf("--paws");
const PAWS = resolve(i >= 0 && argv[i + 1] ? argv[i + 1]! : resolve(process.cwd(), ".."));
const out = (s: string) => process.stdout.write(s + "\n");
const core = walletCore(PAWS);
const DIALOG = "frontend/src/features/wallet/components/NameDialog.tsx";
if (core === "unknown") {
  out(`not a PAWS checkout with a wallet core this script knows: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}

const NAMES = [
  { name: "Savings", note: "control: plain name" },
  { name: "Mom's", note: "apostrophe" },
  { name: "💰", note: "emoji" },
  { name: "Café ☕", note: "letter with accent + emoji" },
  { name: "Rent/Bills", note: "slash" },
  { name: "", note: "control: empty" },
  { name: "x".repeat(33), note: "control: 33 characters" },
];

// ---- 1. the dialog's validator: the checkout's own component
const { NameDialog } = await importFrontend(PAWS, "features/wallet/components/NameDialog.tsx");
const { renderToStaticMarkup } = await import(`${PAWS}/frontend/node_modules/react-dom/server.node.js`);
const g = (globalThis as Record<string, any>).React; // set by importFrontend: the checkout's own React
function dialogAccepts(name: string): boolean {
  const html: string = renderToStaticMarkup(
    g.createElement(NameDialog, { open: true, title: "Add an account", label: "Account name", initial: name, confirmLabel: "Add", taken: ["Account 1"], onCancel() {}, onConfirm() {} }),
  );
  const button = /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0];
  if (!button) throw new Error("NameDialog rendered no submit button");
  return !/\sdisabled(=|\s|>)/.test(button);
}

// ---- 2. the backend's validator: add an account with that label, through the checkout's own wallet code
type Backend = { accepted: boolean; detail: string };
const backend = new Map<string, Backend>();
const labels = NAMES.map((n) => n.name);
out(`PAWS checkout: ${PAWS}`);
out(`wallet core: ${core === "ts" ? "TypeScript (backend/src/wallet/ows.ts + accounts.ts, on OWS)" : "Rust (frontend/src-tauri/src/wallet/store.rs via commands/wallet.rs)"}`);
out(`dialog: ${DIALOG} (rendered with react-dom/server; confirm button enabled = dialog accepts)\n`);
const tmp = mkdtempSync(join(tmpdir(), "paws-c5-"));
try {
  if (core === "ts") {
    const addon = useOwsAddon(PAWS);
    out(`OWS addon: ${addon}`);
    const ows = await import(`${PAWS}/backend/src/wallet/ows.ts`);
    const accounts = await import(`${PAWS}/backend/src/wallet/accounts.ts`);
    const vault = join(tmp, "ows-vault");
    const w = await ows.createWallet("audit", "1234", vault);
    out(`throwaway wallet 'audit' (PIN 1234) in ${vault}: ${w.accounts.find((a: { chainId: string }) => a.chainId.startsWith("eip155:"))?.address}\n`);
    for (const label of labels) {
      try {
        const a = await accounts.addAccount("audit", "1234", { name: label, vaultPath: vault });
        backend.set(label, { accepted: true, detail: `added account #${a.index} '${a.name}'` });
      } catch (e) {
        backend.set(label, { accepted: false, detail: e instanceof Error ? e.message : String(e) });
      }
    }
  } else {
    const bin = rustCore(PAWS);
    const rows = runCore(bin, "account-name-dialog-mismatch", [tmp, JSON.stringify(labels)]);
    const created = rows.find((r) => r.step === "wallet.create");
    out(`throwaway wallet 'audit' (PIN 1234) via manage("wallet.create"): ${created?.wallet?.accounts?.[0]?.address}\n`);
    for (const r of rows.filter((r) => "label" in r)) {
      backend.set(r.label, r.accepted ? { accepted: true, detail: `added account #${r.added?.index} '${r.added?.name}'` } : { accepted: false, detail: r.error });
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- 3. compare
let vulnerable = false;
let controlsOk = true;
for (const n of NAMES) {
  const d = dialogAccepts(n.name);
  const b = backend.get(n.name);
  if (!b) {
    out(`no backend result for ${JSON.stringify(n.name)}`);
    process.exit(2);
  }
  const mismatch = d && !b.accepted;
  out(`--- ${JSON.stringify(n.name)} (${n.note})`);
  out(`  dialog:  ${d ? "accepts (Add button enabled)" : "refuses (Add button disabled)"}`);
  out(`  backend: ${b.accepted ? "accepts" : "rejects"}: ${b.detail}`);
  out(`  -> ${mismatch ? "MISMATCH: the dialog lets it through, the save fails" : d === b.accepted ? "consistent" : "dialog stricter (fine)"}`);
  if (n.note.startsWith("control: plain") && !(d && b.accepted)) controlsOk = false;
  if ((n.note === "control: empty" || n.note.startsWith("control: 33")) && d) controlsOk = false;
  if (!n.note.startsWith("control") && mismatch) vulnerable = true;
}
if (!controlsOk) {
  out(`\nRESULT: could not run: a control case did not behave as expected, so the validators are not what this script expects`);
  process.exit(2);
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: the account-name dialog accepts names that the backend rejects" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
