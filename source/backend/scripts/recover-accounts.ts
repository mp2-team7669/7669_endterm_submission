// @pipeline sign
/**
 * Rebuilds every account Paws derives from a wallet's one secret, outside Paws
 * (docs/account-derivation.md). An independent implementation of the Rust derivation
 * (frontend/src-tauri/src/signing/sign.rs), built only on Node's crypto and viem's BIP-32: the test
 * vectors in the spec come from both and must agree.
 *
 *   cd backend && npx tsx scripts/recover-accounts.ts [--keys] [--gifts <n>] [--stealth]
 *
 * --stealth also prints the ERC-5564 meta-address (and with --keys the stealth spending and viewing
 * keys). Payments to stealth addresses are found by scanning the Announcer's logs with the viewing key;
 * each one's key is `stealthPrivateKey(secret, ephemeralPublicKey)`.
 *
 * The recovery phrase or private key is read from standard input (never an argument, so it isn't
 * left in shell history). By default only addresses are printed; --keys also prints each private key
 * so the account can be imported into another wallet. Run it offline.
 */
import { hkdfSync, pbkdf2Sync } from "node:crypto";
import { createInterface } from "node:readline";
import { secp256k1 } from "@noble/curves/secp256k1";
import { HDKey, privateKeyToAccount, publicKeyToAddress } from "viem/accounts";
import { bytesToHex, hexToBytes, keccak256, type Hex } from "viem";

export const MAIN_PATH = "m/44'/60'/0'/0/0";
export const AGENT_PATH = "m/44'/60'/20567'/0'/0'";
/** One-time gift accounts; the gift link carries the key of one of them. */
export const GIFT_BRANCH = "m/44'/60'/20567'/3'";
/** Signs only the ledger's anchors (Rust `sign::LEDGER_PATH`): compare with an export's `verify.signers`. */
export const LEDGER_PATH = "m/44'/60'/20567'/4'/0'";
export const giftPath = (index: number): string => `${GIFT_BRANCH}/${index}'`;

/** ERC-5564 stealth keys (Paws' paths; no standard path exists under a BIP-39 seed). */
export const STEALTH_SPENDING_PATH = "m/5564'/0'/0'";
export const STEALTH_VIEWING_PATH = "m/5564'/0'/1'";

export type Secret = { phrase: string } | { privateKey: Hex };

/** The 64-byte root seed: BIP-39 (no passphrase) for a phrase; HKDF-SHA256 over the raw key otherwise. */
export function rootSeed(secret: Secret): Uint8Array {
  if ("phrase" in secret) {
    const words = secret.phrase.normalize("NFKD").trim().split(/\s+/).join(" ").toLowerCase();
    return new Uint8Array(pbkdf2Sync(words, "mnemonic", 2048, 64, "sha512"));
  }
  const key = Buffer.from(secret.privateKey.replace(/^0x/, ""), "hex");
  if (key.length !== 32) throw new Error("a private key is 32 bytes");
  return new Uint8Array(hkdfSync("sha256", key, Buffer.from("paws", "utf8"), Buffer.from("paws/root/v1", "utf8"), 64));
}

function keyAt(seed: Uint8Array, path: string): Hex {
  const k = HDKey.fromMasterSeed(seed).derive(path).privateKey;
  if (!k) throw new Error(`no key at ${path}`);
  return bytesToHex(k);
}

export interface Derived {
  label: string;
  path: string;
  address: Hex;
  privateKey: Hex;
}

/** Main (the phrase's first account, or the imported key itself), the agent, the ledger key, then `gifts` gift accounts. */
export function deriveAccounts(secret: Secret, options: { gifts?: number } = {}): Derived[] {
  const seed = rootSeed(secret);
  const at = (label: string, path: string): Derived => {
    const privateKey = keyAt(seed, path);
    return { label, path, address: privateKeyToAccount(privateKey).address, privateKey };
  };
  const main: Derived =
    "phrase" in secret
      ? at("main", MAIN_PATH)
      : { label: "main", path: "(the imported key)", address: privateKeyToAccount(secret.privateKey).address, privateKey: secret.privateKey };
  const gifts = Array.from({ length: options.gifts ?? 0 }, (_, i) => at(`gift ${i}`, giftPath(i)));
  return [main, at("agent", AGENT_PATH), at("ledger", LEDGER_PATH), ...gifts];
}

/** The wallet's stealth keys and its meta-address (`st:eth:0x` + spending public ‖ viewing public, compressed). */
export function stealthKeys(secret: Secret): { spending: Hex; viewing: Hex; meta: string } {
  const seed = rootSeed(secret);
  const spending = keyAt(seed, STEALTH_SPENDING_PATH);
  const viewing = keyAt(seed, STEALTH_VIEWING_PATH);
  const pub = (k: Hex) => bytesToHex(secp256k1.getPublicKey(hexToBytes(k), true)).slice(2);
  return { spending, viewing, meta: `st:eth:0x${pub(spending)}${pub(viewing)}` };
}

// ERC-5564 scheme 1, exactly as the reference SDK (ScopeLift stealth-address-sdk) computes it:
// h = keccak256(compressed shared point); view tag = h[0]; stealth = spending public + h·G; key = spending + h mod n.
const hashedSecret = (priv: Hex, pub: Hex): Hex => keccak256(secp256k1.getSharedSecret(hexToBytes(priv), hexToBytes(pub), true));

/** A sender's stealth address for `meta` from a given ephemeral private key. */
export function generateStealth(meta: string, ephemeralPrivateKey: Hex): { address: Hex; ephemeralPublicKey: Hex; viewTag: number } {
  const m = /^st:eth:0x([0-9a-fA-F]{66})([0-9a-fA-F]{66})$/.exec(meta);
  if (!m) throw new Error("not a 66-byte stealth meta-address");
  const h = hashedSecret(ephemeralPrivateKey, `0x${m[2]}`);
  const point = secp256k1.ProjectivePoint.fromHex(m[1]!).add(secp256k1.ProjectivePoint.fromPrivateKey(hexToBytes(h)));
  return {
    address: publicKeyToAddress(bytesToHex(point.toRawBytes(false))),
    ephemeralPublicKey: bytesToHex(secp256k1.getPublicKey(hexToBytes(ephemeralPrivateKey), true)),
    viewTag: hexToBytes(h)[0]!,
  };
}

/** The receiver's key for the stealth address announced with `ephemeralPublicKey`. */
export function stealthPrivateKey(secret: Secret, ephemeralPublicKey: Hex): Hex {
  const { spending, viewing } = stealthKeys(secret);
  const k = (BigInt(spending) + BigInt(hashedSecret(viewing, ephemeralPublicKey))) % secp256k1.CURVE.n;
  return `0x${k.toString(16).padStart(64, "0")}`;
}

function parseSecret(text: string): Secret {
  const t = text.trim();
  return /^(0x)?[0-9a-fA-F]{64}$/.test(t) ? { privateKey: (t.startsWith("0x") ? t : `0x${t}`) as Hex } : { phrase: t };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const showKeys = args.includes("--keys");
  const showStealth = args.includes("--stealth");
  const giftsAt = args.indexOf("--gifts");
  const gifts = giftsAt >= 0 ? Number(args[giftsAt + 1]) : 0;
  if (!Number.isInteger(gifts) || gifts < 0 || gifts > 10_000) throw new Error("--gifts takes a count from 0 to 10000");
  process.stderr.write("Recovery phrase or private key (read from standard input, not echoed by a pipe):\n");
  const rl = createInterface({ input: process.stdin });
  const line = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  const secret = parseSecret(line);
  for (const d of deriveAccounts(secret, { gifts })) {
    process.stdout.write(`${d.label.padEnd(28)} ${d.path.padEnd(32)} ${d.address}${showKeys ? `  ${d.privateKey}` : ""}\n`);
  }
  if (showStealth) {
    const k = stealthKeys(secret);
    process.stdout.write(`${"stealth meta-address".padEnd(28)} ${"(scheme 1)".padEnd(32)} ${k.meta}\n`);
    if (showKeys) {
      process.stdout.write(`${"stealth spending key".padEnd(28)} ${STEALTH_SPENDING_PATH.padEnd(32)} ${k.spending}\n`);
      process.stdout.write(`${"stealth viewing key".padEnd(28)} ${STEALTH_VIEWING_PATH.padEnd(32)} ${k.viewing}\n`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) void main();
