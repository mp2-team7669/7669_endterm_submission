// Reproduction: a saved contact's address can be changed without the wallet PIN (OPEN on main 23852de7).
//
// Whoever can drive an unlocked session (someone at the unlocked computer, or script running in the webview) can
// rewrite "Bob" to their own address; the user's next "pay Bob" goes to them. No PIN is asked, and there is no
// "this contact's address changed" warning. On main this also gets past "Only pay people in my address book"
// (354fc4d0): the attacker's address is now a saved contact.
//   0f0de0c: contacts are an in-memory zustand store (frontend/src/features/contacts/store.ts, "a reload resets it");
//     `update(id, patch)` is a plain setter, no PIN, no backend. Send's "To" suggestions read the same store.
//   main: contacts are in the encrypted local database, through the Tauri commands add_contact / update_contact
//     (frontend/src-tauri/src/commands/contacts.rs). They need unlocked local storage, but take no PIN parameter.
//
// How it works: offline, no network.
//   0f0de0c (TS): the checkout's own contacts store: pick a saved contact, call update(id, { address: attacker }),
//     read the store back.
//   main (Rust): a throwaway device profile and wallet "main" with PIN 1234 (then locked), "only pay saved contacts"
//     on, then the app's own #[tauri::command] functions add_contact("Bob"), update_contact(Bob -> attacker),
//     list_contacts, and check_recipient(attacker) before/after, compiled from the checkout's Rust files
//     (../_rust-wallet-core/make-core.mjs). The PIN is never passed: the commands have no parameter for it.
// Also prints the update function's signature from the checkout's source.
// VULNERABLE = the address was replaced without any PIN.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (address changed with no PIN), 0 = not reproduced (a PIN is required), 2 = could not run.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");
import { importFrontend, runCore, rustCore, walletCore } from "../_wallet-helpers.mts";

const argv = process.argv.slice(2);
const i = argv.indexOf("--paws");
const PAWS = resolve(i >= 0 && argv[i + 1] ? argv[i + 1]! : resolve(process.cwd(), ".."));
const out = (s: string) => process.stdout.write(s + "\n");
const core = walletCore(PAWS);
if (core === "unknown") {
  out(`not a PAWS checkout with a wallet core this script knows: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const ATTACKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"; // Hardhat test account 4 (public): stands in for the attacker
/** The source lines that declare a function, from `start` to the line containing `end`. */
function signature(file: string, start: RegExp, end: RegExp): string {
  const lines = readFileSync(`${PAWS}/${file}`, "utf8").split("\n");
  const a = lines.findIndex((l) => start.test(l));
  if (a < 0) return `(not found in ${file})`;
  let b = a;
  while (b < lines.length - 1 && !end.test(lines[b]!)) b++;
  return lines.slice(a, b + 1).map((l, k) => `    ${file}:${a + k + 1}: ${l.trim()}`).join("\n");
}

out(`PAWS checkout: ${PAWS}`);
out(`attacker's address: ${ATTACKER}\n`);
let vulnerable = false;

if (core === "ts") {
  const file = "frontend/src/features/contacts/store.ts";
  out(`--- contacts store: ${file}`);
  out(signature(file, /^\s*update: \(id/, /=>/));
  const { useContactsStore } = await importFrontend(PAWS, "features/contacts/store.ts");
  const s = useContactsStore.getState();
  const bob = s.contacts[0];
  if (!bob) {
    out("no saved contact in the store");
    process.exit(2);
  }
  out(`--- saved contact before: ${bob.name} ${bob.address} (id ${bob.id})`);
  out(`--- update("${bob.id}", { address: attacker })   [no PIN: the setter takes (id, patch); arity ${s.update.length}]`);
  s.update(bob.id, { address: ATTACKER });
  const after = useContactsStore.getState().contacts.find((c: { id: string }) => c.id === bob.id);
  out(`--- saved contact after:  ${after?.name} ${after?.address}`);
  vulnerable = after?.address === ATTACKER && s.update.length === 2;
  out(`  (frontend/src/features/actions/components/SendFlow.tsx suggests recipients from this same store)`);
} else {
  const file = "frontend/src-tauri/src/commands/contacts.rs";
  out(`--- Tauri commands: ${file}`);
  out(signature(file, /^pub async fn add_contact\(/, /\) -> Result/));
  out(signature(file, /^pub async fn update_contact\(/, /\) -> Result/));
  const bin = rustCore(PAWS);
  const tmp = mkdtempSync(join(tmpdir(), "paws-cpin-"));
  let rows: Record<string, any>[];
  try {
    rows = runCore(bin, "contact-edit-no-pin", [tmp, ATTACKER]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const r of rows) {
    if (r.summary) continue;
    const extra = r.contact ? `: ${r.contact.name} ${r.contact.address} (id ${r.contact.id})` : r.contacts ? `: ${r.contacts.map((c: any) => `${c.name} ${c.address}`).join(", ")}` : r.result !== undefined ? `: ${typeof r.result === "string" ? r.result : `${r.result.name} ${r.result.address}`}` : "";
    out(`--- ${r.step}${extra}`);
  }
  const s = rows.find((r) => r.summary)?.summary;
  if (!s || s.attacker_refused_before !== true) {
    out(`\nRESULT: could not run: the control (attacker refused before the edit) did not hold: ${JSON.stringify(s)}`);
    process.exit(2);
  }
  vulnerable = s.edited_without_pin === true;
  if (s.attacker_allowed_after) out(`  -> with "only pay saved contacts" ON, a send to the attacker is now allowed: the edit turned the attacker into "Bob"`);
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: a saved contact's address was changed without the wallet PIN" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
