// Reproduction (A4): the saved (sample) contacts can never be paid: every one fails the send-side checksum check.
//
// At 0f0de0c the address book starts with 9 sample contacts (frontend/src/features/contacts/mockData.ts:39-47,
// loaded by features/contacts/store.ts). Their addresses are mixed-case but not valid EIP-55 checksums. Send passes
// the contact's address unchanged to send.prepare (SendFlow.tsx:124, features/actions/api.ts prepareSend), and the
// backend's validateRecipient() (backend/src/tx/send.ts:149) refuses it: "Recipient address checksum is wrong".
// So picking any saved contact in Send fails.
// Fixed in 415ba9ee: the sample contacts are gone, contacts come from the encrypted `contacts` table, which stores
// 20 bytes and lists them as lowercase hex (frontend/src-tauri/src/storage/contacts.rs:62,
// format!("0x{}", hex::encode(address))); add_contact parses any-case hex (storage/transactions.rs hex_bytes).
//
// How it works: it imports the checkout's own code: the contacts store, the frontend prepareSend() (its
// backend_call is captured through a fake window.__TAURI_INTERNALS__.invoke, nothing is sent), and the backend's
// validateRecipient(), the check send.prepare runs (prepareEthTransfer). For each contact the app holds, it calls
// prepareSend() as SendFlow does, takes the `to` the bridge would receive, and runs validateRecipient() on it.
//   0f0de0c: the contacts the store starts with (the samples).
//   newer: the store starts empty, so contacts are added through the store's own add() / load(). The Rust storage
//   cannot be run without building the Tauri app, so the fake Tauri side copies ONLY its documented formatting:
//   add_contact = "0x" + exactly 40 hex digits in any case -> 20 bytes; list_contacts = "0x" + lowercase hex.
//   Added: the 9 old sample addresses as they were written, the same 9 checksummed, 3 edge cases and 200
//   pseudo-random addresses (fixed seed) in random letter case.
// A contact refused for any reason other than its checksum (the zero address) is printed and not counted.
// Vite build-time values are recreated in memory (CSS/asset imports as empty modules, import.meta.env as
// vite.config.ts defines it). No checkout file changes. Offline.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's frontend/; ../_both.mts)
// Usage (from the PAWS checkout's frontend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (a contact the app holds is refused at send for its checksum), 0 = not reproduced,
//       2 = could not run.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "frontend");

const argv = process.argv.slice(2);
const ai = argv.indexOf("--paws");
const PAWS = resolve(ai >= 0 && argv[ai + 1] ? argv[ai + 1]! : resolve(process.cwd(), ".."));
const F = PAWS + "/frontend/src/";
const B = PAWS + "/backend/";
const out = (s: string) => void process.stdout.write(s + "\n");
const fail = (s: string): never => {
  out(s);
  process.exit(2);
};
for (const f of [F + "features/contacts/store.ts", F + "features/actions/api.ts", B + "src/tx/send.ts"])
  if (!existsSync(f)) fail(`missing ${f}: not a PAWS checkout with contacts, actions and tx/send.ts (pass --paws <dir>)`);

registerHooks({
  load(url, ctx, next) {
    if (/\.(css|svg|png|jpe?g|gif|webp|woff2?|mp3|wav|riv)(\?.*)?$/.test(url))
      return { format: "module", source: "export default new Proxy({}, { get: (_, k) => (typeof k === 'string' ? k : undefined) });", shortCircuit: true };
    const r = next(url, ctx);
    if (url.startsWith("file://" + F) && r.source && String(r.source).includes("import.meta.env"))
      return { ...r, source: 'import.meta.env = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: "/", VITE_PAWS_PHONE: "" };\n' + String(r.source) };
    return r;
  },
});

// ---- fake Tauri: captures send.prepare; in "storage" mode copies the Rust contacts table's formatting
const rows = new Map<string, { id: string; name: string; bytes: Buffer; chainId: string }>();
let captured: Record<string, any> | null = null;
let n = 0;
const toContact = (r: { id: string; name: string; bytes: Buffer; chainId: string }) =>
  ({ id: r.id, name: r.name, address: `0x${r.bytes.toString("hex")}`, chainId: r.chainId, createdAt: 0, updatedAt: 0 }); // contacts.rs:62
(globalThis as any).window = {
  __TAURI_INTERNALS__: {
    invoke: async (cmd: string, a: Record<string, any> = {}) => {
      if (cmd === "backend_call") {
        captured = { method: a.method, ...JSON.parse(a.params ?? "{}") };
        return JSON.stringify({ id: "x" });
      }
      if (cmd === "add_contact") {
        const m = /^0x([0-9a-fA-F]{40})$/.exec(String(a.address)); // hex_bytes::<20>: "0x" + 40 hex, any case
        if (!m) throw new Error("Address must be 0x followed by 40 hex characters.");
        const r = { id: `id${++n}`, name: a.name, bytes: Buffer.from(m[1]!, "hex"), chainId: a.chainId };
        rows.set(r.id, r);
        return toContact(r);
      }
      if (cmd === "list_contacts") return [...rows.values()].map(toContact);
      if (cmd === "contact_origin_list") return [];
      return null;
    },
  },
};
(globalThis as any).isTauri = true;

const { useContactsStore } = await import(F + "features/contacts/store.ts");
const { prepareSend } = await import(F + "features/actions/api.ts");
const { validateRecipient } = await import(B + "src/tx/send.ts");
const { getAddress } = await import(B + "node_modules/viem/_esm/index.js").catch(() => import("viem"));
if (!useContactsStore || typeof prepareSend !== "function" || typeof validateRecipient !== "function") fail("contacts store, prepareSend or validateRecipient not found");

const FROM = "0x52908400098527886E0F7030069857D2E4169EE7";
type Contact = { name: string; address: string };
async function sendCheck(c: Contact): Promise<{ ok: boolean; checksum: boolean; msg: string; to: string }> {
  captured = null;
  await prepareSend("main", FROM, c.address, "0.001"); // as SendFlow does with the picked contact
  const to = String(captured?.to);
  try {
    const r = validateRecipient(to, FROM);
    return { ok: true, checksum: false, msg: `accepted as ${r.to}`, to };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, checksum: /checksum/i.test(msg), msg, to };
  }
}

out(`PAWS checkout: ${PAWS}`);
const seeded: Contact[] = useContactsStore.getState().contacts;
const sampleFile = existsSync(F + "features/contacts/mockData.ts");
out(`sample contacts file (features/contacts/mockData.ts): ${sampleFile ? "present" : "gone"}; contacts the store starts with: ${seeded.length}\n`);

let checksumRefused = 0;
let total = 0;
if (seeded.length > 0) {
  out("--- the contacts the app starts with, each picked in Send");
  for (const c of seeded) {
    const r = await sendCheck(c);
    total++;
    if (r.checksum) checksumRefused++;
    out(`  ${c.name.padEnd(8)} ${c.address}  ->  ${r.ok ? "OK" : "REFUSED"}: ${r.msg}`);
  }
} else {
  const store = useContactsStore.getState();
  if (typeof store.add !== "function" || typeof store.load !== "function") fail("the store starts empty and has no add()/load() to drive");
  const OLD = [
    "0x5C7d2E41aB09f3C8e6D1b47A9c03E52f8B6aE9D0", "0x22Fa91c0E7b3D58e4A16f2B9C07d3E81a5B27A13", "0xB80c3e17D2a9F64B05e8C1d73A2f9E40b6D51C6E",
    "0x4D2171B49d4B3C9BF53CCE6b3B2C1D6fFBda8C10", "0x7E5eCeb97572C9Afae9D23Ad5a4fd1F2BCaa2B9F", "0xC13bDfCe228fF219ECFe9cFb0eb5D3f169475A7E",
    "0x9A1a4cE12B3bC1A612dd272Bd1C37EEC1CCc44B2", "0xB07ccf25ecB84dB8dbFc742547F70fC589041D3C", "0x2C830C4B3bD026Dc4E8bDbf33feff9243a8f7A6D",
  ];
  let seed = 0x5eed;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const randomAddr = () => "0x" + Array.from({ length: 40 }, () => { const ch = "0123456789abcdef"[Math.floor(rnd() * 16)]!; return rnd() < 0.5 ? ch.toUpperCase() : ch; }).join("");
  const inputs: { label: string; address: string }[] = [
    ...OLD.map((a, i) => ({ label: `old sample ${i + 1} as written`, address: a })),
    ...OLD.map((a, i) => ({ label: `old sample ${i + 1} checksummed`, address: getAddress(a.toLowerCase()) })),
    { label: "all f", address: "0x" + "F".repeat(40) },
    { label: "digits only", address: "0x" + "1234567890".repeat(4) },
    { label: "zero address", address: "0x" + "0".repeat(40) },
    ...Array.from({ length: 200 }, (_, i) => ({ label: `random ${i + 1}`, address: randomAddr() })),
  ];
  let addRefused = 0;
  for (const [i, x] of inputs.entries()) {
    try {
      await store.add({ name: `${x.label} #${i}`, address: x.address, chainId: "eip155:11155111" });
    } catch (e) {
      addRefused++;
      out(`  add refused: ${x.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await useContactsStore.getState().load(); // read back from the (fake) table, as the Address book does
  const held: Contact[] = useContactsStore.getState().contacts;
  out(`--- ${inputs.length} addresses added through the store (refused by add_contact: ${addRefused}); read back: ${held.length} contacts`);
  out(`  stored form, e.g.: ${inputs[0]!.address} -> ${held.find((c) => c.name.startsWith(inputs[0]!.label))?.address}`);
  const other: string[] = [];
  for (const c of held) {
    const r = await sendCheck(c);
    total++;
    if (r.checksum) checksumRefused++;
    if (c.name.startsWith("old sample") || ["all f", "digits only", "zero address"].some((p) => c.name.startsWith(p)))
      out(`  ${c.name.replace(/ #\d+$/, "").padEnd(28)} ${c.address}  ->  ${r.ok ? "OK" : "REFUSED"}: ${r.msg}`);
    if (!r.ok && !r.checksum) other.push(`${c.name}: ${r.msg}`);
  }
  const randomOk = held.filter((c) => c.name.startsWith("random")).length;
  out(`  random addresses: ${randomOk} held, every one sent through the same check (refusals are listed below)`);
  if (other.length) out(`  refused for another reason (not the finding): ${other.join("; ")}`);
}

out(`\ncontacts refused at send for their checksum: ${checksumRefused}/${total}`);
out(`RESULT: ${checksumRefused > 0 ? `VULNERABLE: ${checksumRefused} of ${total} saved contacts can't be paid ("Recipient address checksum is wrong")` : "NOT REPRODUCED"}`);
process.exit(checksumRefused > 0 ? 1 : 0);
