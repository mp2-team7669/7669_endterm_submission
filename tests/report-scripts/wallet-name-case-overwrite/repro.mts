// Reproduction: creating wallet "Main" while "main" exists overwrites main's key file on a case-insensitive disk (A7).
//
// At 0f0de0c a wallet is <vault>/wallets/<name>.locked (backend/src/wallet/ows.ts). makeProtected() refuses a name
// only if listWallets() has exactly the same string (`w.name === name`, case-sensitive), then saveWallet() renames a
// temp file onto "Main.locked". On a case-insensitive filesystem (Windows and macOS defaults) that IS "main.locked":
// main's encrypted recovery phrase is replaced by the new wallet's, under the new PIN. Without a backup, main's funds
// are lost. Fixed as a side effect of the Rust cutover e80ba165: store.rs new_wallet() asks the filesystem whether
// the key file exists (`if exists(dir, name)`, store.rs:431), and on such a disk "Main.json" finds "main.json".
//
// How it works: offline, no network. It makes a REAL case-insensitive filesystem without root: a 64 MB FAT image
// (mkfs.vfat) attached and mounted through udisks (udisksctl loop-setup / mount), and checks that probe.txt and
// PROBE.TXT are the same file. Then, with throwaway wallets on that mount and the checkout's own code:
//   0f0de0c (TS core): createWallet("main", PIN 1234), createWallet("Main", PIN 5678), then openWallet("main") with
//     PIN 1234 and with 5678 (backend/src/wallet/ows.ts, OWS addon, PAWS_OWS_VAULT-style vault on the mount).
//   main (Rust core): commands::wallet::manage "wallet.create" main/1234, "wallet.create" Main/5678,
//     "wallet.unlock" main/1234, compiled from the checkout's Rust files (../_rust-wallet-core/make-core.mjs; the
//     device profile root is on the mount).
// Each run lists the wallet files with SHA-256 before and after creating "Main".
// VULNERABLE = "Main" was created and main's key file changed, so main no longer opens with its PIN/its address is gone.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Needs mkfs.vfat and udisksctl (a desktop session's udisks allows loop mounts for the logged-in user).
// Exit: 1 = VULNERABLE (main's key replaced), 0 = not reproduced (refused, main intact), 2 = could not run.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");
import { caseInsensitiveDir, isCaseInsensitive, runCore, rustCore, useOwsAddon, walletCore } from "../_wallet-helpers.mts";

const argv = process.argv.slice(2);
const i = argv.indexOf("--paws");
const PAWS = resolve(i >= 0 && argv[i + 1] ? argv[i + 1]! : resolve(process.cwd(), ".."));
const out = (s: string) => process.stdout.write(s + "\n");
const core = walletCore(PAWS);
if (core === "unknown") {
  out(`not a PAWS checkout with a wallet core this script knows: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16);
function listing(dir: string): string[] {
  if (!existsSync(dir)) return ["(no folder)"];
  return readdirSync(dir)
    .filter((f) => !f.startsWith(".tmp"))
    .sort()
    .map((f) => `${f}  sha256:${sha(join(dir, f))}…`);
}

out(`PAWS checkout: ${PAWS}`);
out(`wallet core: ${core === "ts" ? "TypeScript (backend/src/wallet/ows.ts, on OWS)" : "Rust (frontend/src-tauri/src/wallet/store.rs via commands/wallet.rs)"}`);
// Build first (Rust), so the mount is held only while the wallets are made.
const bin = core === "rust" ? rustCore(PAWS) : "";
const ci = caseInsensitiveDir();
let vulnerable = false;
try {
  out(`case-insensitive filesystem: ${ci.describe}`);
  if (!isCaseInsensitive(ci.dir)) {
    out("probe: probe.txt and PROBE.TXT are different files: this filesystem is NOT case-insensitive, test invalid");
    process.exit(2);
  }
  out("probe: probe.txt written, PROBE.TXT exists -> case-insensitive, like Windows/macOS defaults\n");

  if (core === "ts") {
    out(`OWS addon: ${useOwsAddon(PAWS)}`);
    const ows = await import(`${PAWS}/backend/src/wallet/ows.ts`);
    const vault = join(ci.dir, "ows-vault");
    const wallets = join(vault, "wallets");
    const evm = (s: { accounts: { chainId: string; address: string }[] }) => s.accounts.find((a) => a.chainId.startsWith("eip155:"))?.address;
    const main = await ows.createWallet("main", "1234", vault);
    const mainAddr = evm(main);
    out(`--- 1. createWallet("main", PIN 1234): address ${mainAddr}`);
    const before = listing(wallets);
    out(`  files: ${before.join(" | ")}`);
    out(`--- 2. createWallet("Main", PIN 5678)  [the attack]`);
    let created = false;
    try {
      const w = await ows.createWallet("Main", "5678", vault);
      created = true;
      out(`  created: address ${evm(w)}`);
    } catch (e) {
      out(`  refused: ${e instanceof Error ? e.message : String(e)}`);
    }
    const after = listing(wallets);
    out(`  files: ${after.join(" | ")}`);
    out(`--- 3. open "main" again`);
    let mainOpensAsBefore = false;
    for (const pin of ["1234", "5678"]) {
      try {
        const c = await ows.openWallet("main", pin, vault);
        const a = c.ows.accounts.find((x: { chain_id: string }) => x.chain_id.startsWith("eip155:"))?.address;
        out(`  openWallet("main", PIN ${pin}): opens; OWS wallet name '${c.ows.name}', address ${a}${a === mainAddr ? " (main's)" : " (NOT main's)"}`);
        if (pin === "1234" && a === mainAddr) mainOpensAsBefore = true;
      } catch (e) {
        out(`  openWallet("main", PIN ${pin}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    vulnerable = created && (!mainOpensAsBefore || before.join() !== after.join());
    out(`\n  main's address ${mainAddr} ${mainOpensAsBefore ? "still opens with PIN 1234" : "can no longer be opened with its PIN: its key file now holds the 'Main' wallet"}`);
  } else {
    const rows = runCore(bin, "wallet-name-case-overwrite", [ci.dir]);
    const get = (s: string) => rows.find((r) => r.step === s) ?? {};
    const files = (r: Record<string, any>) =>
      (r.listing?.files ?? []).map((f: { file: string; sha256: string }) => `${f.file}  sha256:${f.sha256.slice(0, 16)}…`).join(" | ");
    const c1 = get("create main (PIN 1234)");
    out(`--- 1. manage("wallet.create", main, PIN 1234): ${c1.ok ? `address ${c1.address}` : `failed: ${c1.error}`}`);
    out(`  files (${get("files before").listing?.dir}): ${files(get("files before"))}`);
    const c2 = get("create Main (PIN 5678)");
    out(`--- 2. manage("wallet.create", Main, PIN 5678)  [the attack]`);
    out(`  ${c2.ok ? `created: address ${c2.address}` : `refused: ${c2.error}`}`);
    out(`  files: ${files(get("files after"))}`);
    const u = get("unlock main (PIN 1234)");
    out(`--- 3. manage("wallet.unlock", main, PIN 1234): ${u.ok ? `opens, address ${u.address}${u.address === c1.address ? " (main's)" : " (NOT main's)"}` : `fails: ${u.error}`}`);
    out(`  wallet.list: ${JSON.stringify(get("wallet.list").result)}`);
    const unchanged = files(get("files before")) === files(get("files after"));
    vulnerable = !!c2.ok || !u.ok || u.address !== c1.address || !unchanged;
    out(`\n  wallet files ${unchanged ? "unchanged" : "CHANGED"} by the attempt; main ${u.ok && u.address === c1.address ? "still opens with PIN 1234 at its own address" : "was damaged"}`);
  }
} finally {
  ci.cleanup();
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: creating \"Main\" replaced the key file of the existing wallet \"main\"" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
