// Reproduction: "Only pay people in my address book" is on, and a send to an address that is not a contact still
// goes through (A12).
//
// At 0f0de0c the Settings switch (frontend/src/features/settings/components/SettingsPanel.tsx: "Payments to any other
// address are stopped.") only sets `onlyPayAddressBook` in an in-memory zustand store
// (frontend/src/features/settings/store.ts, default true). Nothing reads it: not the Send flow, not the Node bridge's
// send.prepare (backend/server/bridge.ts), not Rust. Fixed in 354fc4d0: the setting lives in Rust (safety
// preferences), and while it is on, commands::wallet::check_recipient (commands/wallet.rs:215) refuses send.prepare and
// scheduled payments to anything but a saved contact or the wallet's own account, before Node sees the request.
//
// How it works: offline, no network, no real funds.
//   0f0de0c (TS):
//     1. reads the checkout's own settings store: onlyPayAddressBook is on (and is set on again explicitly);
//     2. reads the checkout's own address book store: the recipient is not a saved contact;
//     3. lists every file in frontend/src, backend/src, backend/server, frontend/src-tauri/src that names the setting;
//     4. runs the checkout's own send preparation, prepareEthTransfer() (backend/src/tx/send.ts: what the bridge's
//        "send.prepare" calls), with an in-process fake Sepolia RPC (canned answers, no socket), for 0.001 ETH to the
//        stranger. A prepared transaction back = the send went through to the PIN step.
//   main (Rust): a throwaway profile + wallet (public Hardhat test phrase) + one contact (Bob), compiled from the
//     checkout's Rust files (../_rust-wallet-core/make-core.mjs), then commands::wallet::check_recipient for the same
//     stranger with the setting off (control), with it on (attack), and for Bob / the own account (controls).
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (the stranger is paid with the setting on), 0 = not reproduced (refused), 2 = could not run.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
/** An address-poisoning look-alike nobody saved (no private key known for it). */
const STRANGER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const FROM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // Hardhat test account 0 (public test key)

out(`PAWS checkout: ${PAWS}`);
out(`recipient under test (not a contact): ${STRANGER}\n`);
let vulnerable = false;

if (core === "ts") {
  // 1. the setting
  const { useSettingsStore } = await importFrontend(PAWS, "features/settings/store.ts");
  out(`--- 1. Settings store (frontend/src/features/settings/store.ts): onlyPayAddressBook default = ${useSettingsStore.getState().onlyPayAddressBook}`);
  useSettingsStore.getState().set({ onlyPayAddressBook: true });
  const on = useSettingsStore.getState().onlyPayAddressBook === true;
  out(`  set({ onlyPayAddressBook: true }) -> ${useSettingsStore.getState().onlyPayAddressBook}   ("Only pay people in my address book": ON)`);
  // 2. the address book
  const { useContactsStore } = await importFrontend(PAWS, "features/contacts/store.ts");
  const contacts: { name: string; address: string }[] = useContactsStore.getState().contacts;
  const isContact = contacts.some((c) => c.address.toLowerCase() === STRANGER.toLowerCase());
  out(`--- 2. Address book store (frontend/src/features/contacts/store.ts): ${contacts.length} contacts; recipient is ${isContact ? "a contact" : "NOT a contact"}`);
  // 3. who reads the setting
  const g = spawnSync("grep", ["-rlE", "onlyPayAddressBook|only_contacts|onlyContacts", "frontend/src", "backend/src", "backend/server", "frontend/src-tauri/src"], { cwd: PAWS, encoding: "utf8" });
  const readers = g.stdout.trim().split("\n").filter(Boolean);
  out(`--- 3. Files naming the setting anywhere in the app: ${readers.join(", ") || "(none)"}`);
  const sendPathReads = readers.filter((f) => !/features\/settings\/(store\.ts|components\/SettingsPanel\.tsx)$/.test(f));
  out(`  outside the Settings store and its switch: ${sendPathReads.length ? sendPathReads.join(", ") : "none: the Send flow, the bridge and Rust never read it"}`);
  // 4. the send preparation the bridge runs
  const send = await import(`${PAWS}/backend/src/tx/send.ts`);
  const { getChain, SEPOLIA } = await import(`${PAWS}/backend/src/chain/config.ts`);
  const chain = getChain(SEPOLIA);
  const asked: string[] = [];
  const hex = (n: bigint) => "0x" + n.toString(16);
  const base = 1_000_000_000n;
  const fake = {
    async request(method: string, params?: unknown[]): Promise<any> {
      asked.push(method);
      switch (method) {
        case "eth_chainId": return hex(BigInt(chain.numericId));
        case "net_version": return String(chain.numericId);
        case "eth_getBlockByNumber": return { number: "0x100", baseFeePerGas: hex(base) };
        case "eth_getBalance": return hex(10n ** 18n);
        case "eth_getTransactionCount": return "0x0";
        case "eth_getCode": return "0x";
        case "eth_feeHistory": return { oldestBlock: "0xf7", baseFeePerGas: Array(11).fill(hex(base)), gasUsedRatio: Array(10).fill(0.5), reward: Array(10).fill([hex(base)]) };
        case "eth_maxPriorityFeePerGas": return hex(base);
        case "eth_estimateGas": return "0x5208";
        case "eth_call": return "0x";
        default: throw new Error(`fake RPC: unexpected ${method} ${JSON.stringify(params)}`);
      }
    },
  };
  out(`--- 4. prepareEthTransfer() (backend/src/tx/send.ts; bridge.ts "send.prepare" calls it) for 0.001 ETH -> ${STRANGER}, fake offline RPC`);
  let prepared = false;
  try {
    const p = await send.prepareEthTransfer({ rpc: fake, chain }, { from: FROM, to: STRANGER, amount: "0.001" });
    prepared = true;
    out(`  PREPARED: to ${p.tx.to}, value ${p.tx.value} wei, gas ${p.tx.gas}, approvalId ${String(p.approvalId).slice(0, 18)}…  -> next step is the PIN dialog`);
    out(`  warnings: ${JSON.stringify(p.warnings)}`);
  } catch (e) {
    out(`  refused: ${e instanceof Error ? `${(e as { code?: string }).code ?? ""} ${e.message}` : String(e)}`);
  }
  out(`  RPC methods asked: ${[...new Set(asked)].join(", ")} (no address-book or setting lookup)`);
  if (!on || isContact) {
    out(`\nRESULT: could not run: the setting is not on or the recipient is a contact, so the test is not meaningful`);
    process.exit(2);
  }
  vulnerable = prepared && sendPathReads.length === 0;
} else {
  const bin = rustCore(PAWS);
  const tmp = mkdtempSync(join(tmpdir(), "paws-a12-"));
  let rows: Record<string, any>[];
  try {
    rows = runCore(bin, "only-contacts-toggle", [tmp, STRANGER]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const r of rows) {
    if (r.step) out(`--- ${r.step}${r.own_account ? `: own account ${r.own_account}` : ""}${r.contact ? `: ${r.contact.name} ${r.contact.address}` : ""}`);
    if (r.check) out(`--- check_recipient(main, ${r.to}) [${r.check}] (only_contacts=${r.only_contacts}): ${r.result}`);
  }
  const s = rows.find((r) => r.summary)?.summary;
  if (!s || s.stranger_off !== true || s.bob_on !== true || s.own_on !== true) {
    out(`\nRESULT: could not run: a control case did not behave as expected (${JSON.stringify(s)})`);
    process.exit(2);
  }
  out(`  (commands/backend.rs runs this check for every "send.prepare" before Node; commands/schedules.rs for schedules)`);
  vulnerable = s.stranger_on === true;
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: with \"Only pay people in my address book\" on, a send to a non-contact goes through" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
