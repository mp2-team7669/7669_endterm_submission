// @pipeline verified-reads
/**
 * EVM state loaded only by proof. Every account is checked against the verified state root
 * (eth_getProof's account proof), every storage slot against that account's storage root, and every
 * piece of code against the account's proven code hash. The RPC's own `balance`, `nonce` and slot
 * `value` fields must agree with what the proof says, so a provider can't hand us a proof for one
 * value and a different value beside it. Whatever the RPC doesn't send is fetched by proof when the
 * EVM touches it (`lazy`), never assumed empty.
 */
import { SimpleStateManager } from "@ethereumjs/statemanager";
import { Trie } from "@ethereumjs/trie";
import { type Account, type Address as EjsAddress, bytesToHex as ejsHex, createAccountFromRLP } from "@ethereumjs/util";
import type { Common } from "@ethereumjs/common";
import { fromRlp, getAddress, hexToBigInt, hexToBytes, keccak256, numberToHex, type Hex } from "viem";
import { z } from "zod";

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v): Hex => `0x${v.slice(2)}`);
/** Lower-case address, the key of every map here. */
const lower = (a: string): Hex => `0x${a.slice(2).toLowerCase()}`;
const proofSchema = z.object({
  address: hex,
  balance: hex,
  nonce: hex,
  storageHash: hex,
  codeHash: hex,
  accountProof: z.array(hex),
  storageProof: z.array(z.object({ key: hex, value: hex, proof: z.array(hex) })),
});
export type AccountProof = z.infer<typeof proofSchema>;

const EMPTY_CODE_HASH = keccak256("0x");
/** Root of an empty trie: an account with no storage, where every slot is zero and there is nothing to prove. */
const EMPTY_TRIE_ROOT = keccak256("0x80");
const EMPTY = new Uint8Array(0);

/** Hard limits per call (a hostile contract or RPC can't make one quote load the world). */
export interface StateLimits {
  accounts: number;
  slots: number;
}
export const DEFAULT_STATE_LIMITS: StateLimits = { accounts: 200, slots: 2_000 };

/** Where the state comes from: proofs at this block, and code by hash (cached, checked on use). */
export interface ProofSource {
  /** Unchecked: accept() checks it against the state root. */
  getProof(address: Hex, slots: Hex[], block: Hex): Promise<unknown>;
  getCode(address: Hex, block: Hex): Promise<Hex>;
}
export interface CodeCache {
  get(codeHash: Hex): Uint8Array | undefined;
  set(codeHash: Hex, code: Uint8Array): void;
}

export class LimitError extends Error {}

export interface Entry {
  account: Account | null;
}

/**
 * What has been proven at one state root, shared by every call at that block: a second read of the
 * same account or slot costs nothing. Safe to share because every entry was checked against that root.
 */
export interface BlockStore {
  accounts: Map<string, Entry>;
  slots: Map<string, Uint8Array>;
}
export const newBlockStore = (): BlockStore => ({ accounts: new Map(), slots: new Map() });

const slotKey = (slot: Hex | Uint8Array): Hex => `0x${(typeof slot === "string" ? slot : ejsHex(slot)).slice(2).padStart(64, "0")}`;

export class ProvenState extends SimpleStateManager {
  readonly block: Hex;
  readonly loads = { accounts: 0, slots: 0, code: 0, lazy: 0 };
  /** Every account and slot this call read (what to prefetch next time; evm.ts). */
  readonly touched = new Map<string, Set<Hex>>();
  /** "What if this account were delegated": EIP-7702 delegation markers only (evm.ts checks them). */
  codeOverrides: ReadonlyMap<string, Uint8Array> = new Map();
  private readonly root: Uint8Array;
  private readonly code = new Map<string, Uint8Array>();

  constructor(
    header: { number: bigint; stateRoot: Hex },
    common: Common,
    private readonly source: ProofSource,
    private readonly codeCache: CodeCache,
    private readonly limits: StateLimits = DEFAULT_STATE_LIMITS,
    private readonly store: BlockStore = newBlockStore(),
  ) {
    super({ common });
    this.block = numberToHex(header.number);
    this.root = hexToBytes(header.stateRoot);
  }

  /** Checks one eth_getProof answer against the state root and keeps what it proves. */
  async accept(address: Hex, raw: unknown): Promise<Entry> {
    const p = proofSchema.parse(raw);
    const key = getAddress(address).toLowerCase();
    if (getAddress(p.address).toLowerCase() !== key) throw new Error("The proof is for another account.");
    if (this.loads.accounts >= this.limits.accounts) throw new LimitError("Too many accounts for one call.");
    const leaf = await new Trie({ useKeyHashing: true }).verifyProof(this.root, hexToBytes(lower(key)), p.accountProof.map((n) => hexToBytes(n)));
    const account = leaf === null ? null : createAccountFromRLP(leaf);
    if (hexToBigInt(p.balance) !== (account?.balance ?? 0n) || hexToBigInt(p.nonce) !== (account?.nonce ?? 0n)) {
      throw new Error("The account's balance or nonce disagrees with its proof.");
    }
    const entry = { account };
    this.store.accounts.set(key, entry);
    this.loads.accounts++;
    for (const s of p.storageProof) await this.acceptSlot(key, s, account);
    return entry;
  }

  private async acceptSlot(key: string, s: AccountProof["storageProof"][number], account: Account | null) {
    if (this.loads.slots >= this.limits.slots) throw new LimitError("Too many storage slots for one call.");
    const slot = slotKey(s.key);
    let value: Uint8Array = EMPTY;
    if (account && ejsHex(account.storageRoot) !== EMPTY_TRIE_ROOT) {
      const leaf = await new Trie({ useKeyHashing: true }).verifyProof(account.storageRoot, hexToBytes(slot), s.proof.map((n) => hexToBytes(n)));
      if (leaf !== null) {
        const decoded = fromRlp(leaf, "hex");
        if (typeof decoded !== "string") throw new Error("A storage value is not a byte string.");
        value = hexToBytes(decoded);
      }
    }
    const claimed = s.value === "0x" ? 0n : hexToBigInt(s.value);
    if (claimed !== (value.length ? hexToBigInt(ejsHex(value)) : 0n)) throw new Error("A storage value disagrees with its proof.");
    this.store.slots.set(`${key}_${slot}`, value);
    this.loads.slots++;
  }

  private async entry(address: EjsAddress | string): Promise<Entry> {
    const key = lower(address.toString());
    if (!this.touched.has(key)) this.touched.set(key, new Set());
    const known = this.store.accounts.get(key);
    if (known) return known;
    this.loads.lazy++;
    return this.accept(key, await this.source.getProof(getAddress(key), [], this.block));
  }

  /** The proven balance and nonce of one account (absent account: zero). */
  async proven(address: Hex): Promise<{ balance: bigint; nonce: bigint; codeHash: Hex }> {
    const { account } = await this.entry(address);
    return { balance: account?.balance ?? 0n, nonce: account?.nonce ?? 0n, codeHash: account ? ejsHex(account.codeHash) : EMPTY_CODE_HASH };
  }

  /** Of these proven accounts, those whose code isn't cached yet (the prefetch fetches them in one batch). */
  codeWanted(addresses: string[]): { address: Hex; codeHash: Hex }[] {
    const out: { address: Hex; codeHash: Hex }[] = [];
    for (const address of addresses) {
      const account = this.store.accounts.get(lower(address))?.account;
      const codeHash = account ? ejsHex(account.codeHash) : EMPTY_CODE_HASH;
      if (codeHash !== EMPTY_CODE_HASH && !this.codeCache.get(codeHash)) out.push({ address: lower(address), codeHash });
    }
    return out;
  }

  /** Whether this account (and slot) is already proven at this block. */
  has(address: string, slot?: Hex): boolean {
    const key = lower(address);
    return this.store.accounts.has(key) && (slot === undefined || this.store.slots.has(`${key}_${slotKey(slot)}`));
  }

  /** Keeps code only if it hashes to the proven code hash. */
  acceptCode(codeHash: Hex, code: Hex): boolean {
    const bytes = hexToBytes(code);
    if (keccak256(bytes) !== codeHash) return false;
    this.codeCache.set(codeHash, bytes);
    return true;
  }

  override async getAccount(address: EjsAddress): Promise<Account | undefined> {
    const top = this.topAccountStack();
    const k = address.toString();
    if (top.has(k)) return top.get(k);
    const { account } = await this.entry(address);
    return account ? createAccountFromRLP(account.serialize()) : undefined;
  }

  override async getCode(address: EjsAddress): Promise<Uint8Array> {
    const top = this.topCodeStack();
    const k = address.toString();
    const pending = top.get(k);
    if (pending) return pending;
    const key = k.toLowerCase();
    const overridden = this.codeOverrides.get(key);
    if (overridden) return overridden;
    const known = this.code.get(key);
    if (known) return known;
    const { account } = await this.entry(address);
    const codeHash = account ? ejsHex(account.codeHash) : EMPTY_CODE_HASH;
    let code = codeHash === EMPTY_CODE_HASH ? EMPTY : this.codeCache.get(codeHash);
    if (!code) {
      if (!this.acceptCode(codeHash, await this.source.getCode(getAddress(key), this.block))) {
        throw new Error("Contract code does not match its proven code hash.");
      }
      code = this.codeCache.get(codeHash)!;
    }
    this.code.set(key, code);
    this.loads.code++;
    return code;
  }

  override async getStorage(address: EjsAddress, slot: Uint8Array): Promise<Uint8Array> {
    const top = this.topStorageStack();
    const pending = top.get(`${address.toString()}_${ejsHex(slot)}`);
    if (pending) return pending;
    const key = lower(address.toString());
    const s = slotKey(slot);
    const { account } = await this.entry(address);
    this.touched.get(key)?.add(s);
    const known = this.store.slots.get(`${key}_${s}`);
    if (known) return known;
    if (!account) return EMPTY;
    this.loads.lazy++;
    const p = proofSchema.parse(await this.source.getProof(getAddress(key), [s], this.block));
    if (p.storageHash.toLowerCase() !== ejsHex(account.storageRoot).toLowerCase()) throw new Error("The storage root changed between proofs.");
    const sp = p.storageProof[0];
    if (!sp || slotKey(sp.key) !== s) throw new Error("The RPC proved another storage slot.");
    await this.acceptSlot(key, sp, account);
    return this.store.slots.get(`${key}_${s}`) ?? EMPTY;
  }
}
