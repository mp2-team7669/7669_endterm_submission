/**
 * Encrypted local data for the terminal harness: the app's own SQLCipher storage (Rust,
 * frontend/src-tauri/src/storage.rs), run as the `paws-storage` helper and spoken to over
 * stdin/stdout JSON lines. Same code, same profile directory and the same "device" profile as the
 * app, so a transaction sent from the terminal is in the app's history too.
 *
 * The app's rules, kept here:
 *   - local data is opened with the device password (12+ characters) before anything is signed;
 *     signing is refused while it is locked (features/actions/api.ts checkPinAndStorage);
 *   - every signed transaction is saved as `pending` BEFORE broadcast; if that fails, nothing is sent;
 *   - a rejected broadcast becomes `dropped`, a receipt `included` (receipt status 1 or 0), an
 *     unclear result stays `pending` (lib/backend.ts recordState).
 *
 * The device password goes to the helper only over its stdin pipe, never as an argument, and is
 * never kept here. `--no-storage` opens a read-only session without a wallet.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { appDataDir } from "../../src/wallet/localPaths";
import { REPO_ROOT } from "../paws/context";
import type { Platform } from "../../src/platform/types";
import type { ReviewExpectation_Deserialize as ReviewExpectation, SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import type { Args } from "./args";
import { clean } from "./render";
import type { Terminal } from "./terminal";

/** The app's single device profile (frontend/src/features/onboarding/api.ts DEVICE_LOGIN_ID). */
export const DEVICE_LOGIN_ID = "device";
const PASSWORD_MIN = 12; // storage.rs validate_password / onboarding DEVICE_PASSWORD_MIN
const MAX_TRIES = 3;

const TAURI_DIR = join(REPO_ROOT, "frontend", "src-tauri");
export const BUILD_COMMAND = "cargo build --profile harness --bin paws-storage";

/** The helper binary: PAWS_STORAGE_BIN, or the harness profile's build output. */
export function storageBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAWS_STORAGE_BIN ?? join(TAURI_DIR, "target", "harness", process.platform === "win32" ? "paws-storage.exe" : "paws-storage");
}

/** The app's profiles directory (<app data>/com.paws.frontend/profiles), or PAWS_PROFILES_DIR. */
export function profilesDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PAWS_PROFILES_DIR) return env.PAWS_PROFILES_DIR;
  return join(appDataDir(env), "profiles");
}

export class LocalDataError extends Error {
  override name = "LocalDataError";
}

/** The `paws-storage` process. Closing its stdin locks the profile (key zeroized) and ends it. */
export class LocalData {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private nextId = 1;
  private closed = false;
  private readonly exited: Promise<void>;

  /** `ownProcessGroup` (Unix): Ctrl+C reaches only the CLI, which ends the helper by closing its stdin. */
  constructor(bin = storageBinary(), root = profilesDir(), opts: { ownProcessGroup?: boolean; terminalConfirmation?: boolean } = {}) {
    const { PAWS_OWS_PASSPHRASE: _pin, ...env } = process.env;
    this.child = spawn(bin, [root], { env, stdio: ["pipe", "pipe", "pipe"], detached: opts.ownProcessGroup === true && process.platform !== "win32" });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!p) return;
      if (msg.ok === true) p.ok(msg.result);
      else p.fail(new LocalDataError(typeof msg.error === "string" ? msg.error : "local data error"));
    });
    if (opts.terminalConfirmation) this.child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    else this.child.stderr.resume();
    const stop = (why: string) => {
      this.closed = true;
      for (const p of this.pending.values()) p.fail(new LocalDataError(why));
      this.pending.clear();
    };
    this.child.on("error", (e) => stop(`the local data helper couldn't start (${e.message})`));
    this.exited = new Promise((done) => this.child.once("close", () => done()));
    this.child.on("exit", () => stop("the local data helper stopped"));
  }

  call<T = unknown>(method: string, params: object = {}): Promise<T> {
    if (this.closed) return Promise.reject(new LocalDataError("the local data helper stopped"));
    const id = this.nextId++;
    return new Promise<T>((ok, fail) => {
      this.pending.set(id, { ok: ok as (v: unknown) => void, fail });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  status(): Promise<{ unlocked: boolean; loginId: string | null; profileExists: boolean | null }> {
    return this.call("status", { id: DEVICE_LOGIN_ID });
  }

  /**
   * Locks (the helper zeroizes the key and releases the profile) and ends the helper. Resolves when
   * it has exited, i.e. when the profile's OS lock is free for another process.
   */
  stop(): Promise<void> {
    if (!this.closed) {
      this.child.stdin.end();
      setTimeout(() => this.child.kill(), 5_000).unref();
    }
    return this.exited;
  }
}

// ---- transaction history --------------------------------------------------------------------------

export interface Signed {
  hash: string;
  chainId: string;
  from: string;
  nonce: string | number;
}

/** What a broadcast or a receipt said (lib/backend.ts recordState's input, plus "dropped"). */
export interface TxState {
  hash: string;
  status: "success" | "reverted" | "pending" | "unknown" | "dropped";
  blockNumber?: string | null;
  blockHash?: string | null;
}

export interface TxHistory {
  readonly wallet?: Pick<LocalData, "call">;
  /** Where hashes are saved, for messages. */
  readonly where: string;
  /** Throws when nothing can be saved: then nothing may be signed (the app's rule). */
  ready(): Promise<void>;
  /** Saves a signed transaction as pending. Called BEFORE broadcast; a throw means "don't send". */
  track(kind: string, s: Signed): Promise<void>;
  /** Records what happened (best effort: the hash is already saved). */
  record(chainId: string, r: TxState): Promise<void>;
  /** This account's saved transactions, newest first (null: this history can't list). */
  list(chainId: string, account: string): Promise<TrackedTx[] | null>;
  /**
   * Fetches unsigned bytes once, decodes and reviews them in Rust (`wallet.reviewSend`), and caches
   * signable bytes under `review.digest` for 2 minutes.
   */
  /** `expected`: what Rust must find in the decoded bytes (a payment request's recipient and amount); any difference blocks the review. */
  reviewSend?(p: { wallet: string; id: string; purpose?: "send" | "approve" | "swap"; expected?: ReviewExpectation }): Promise<SigningReview>;
  /**
   * Signs a prepared send or swap step (`purpose`) in the wallet core (paws-storage `wallet.signSend`, the app's own Rust
   * signer: the wallet's key file, its spending policy, the PIN for this one signature) and returns
   * the signed bytes. Absent with --no-storage: the wallet core's key files need the device profile.
   */
  signSend?(p: Partial<PreparedSend> & { wallet: string; pin: string; purpose?: "send" | "approve" | "swap"; digest?: string; id?: string }): Promise<string>;
  /** The device profile's saved settings (prefs.* in paws-storage); absent with --no-storage. */
  readonly preferences?: NonNullable<Platform["preferences"]>;
  close(): void;
}

/** A prepared send as the sidecar describes it to a signer (bridge `internal.send.unsigned`). */
export interface PreparedSend {
  unsigned: string;
  approvalId: string;
  from: string;
  expiresAt: number;
}

export interface TrackedTx {
  chainId: string;
  txHash: string;
  accountAddress: string;
  nonce: string;
  status: string;
  blockNumber: string | null;
  blockHash: string | null;
  receiptStatus: number | null;
  createdAt: number;
  updatedAt: number;
}

export const LOCAL_DATA_LOCKED = "Local data is locked, so nothing was signed. Start the session again and enter your device password.";

/** The app's encrypted history (tracked_transactions in the device profile). */
export function encryptedHistory(data: LocalData): TxHistory {
  return {
    where: "your encrypted local data (the app's history)",
    wallet: data,
    async ready() {
      const s = await data.status().catch(() => null);
      if (!s?.unlocked) throw new LocalDataError(LOCAL_DATA_LOCKED);
    },
    async reviewSend(p) {
      return data.call<SigningReview>("wallet.reviewSend", p);
    },
    async signSend(p) {
      return (await data.call<{ raw: string }>("wallet.signSend", p)).raw;
    },
    async track(_kind, s) {
      try {
        await data.call("track", { chainId: s.chainId, txHash: s.hash, accountAddress: s.from, nonce: String(s.nonce) });
      } catch (e) {
        throw new LocalDataError(`Not sent: it couldn't be saved to your history (${clean(e instanceof Error ? e.message : String(e))}).`);
      }
    },
    async record(chainId, r) {
      if (r.status === "pending") return; // already saved as pending
      const included = r.status === "success" || r.status === "reverted";
      await data
        .call("update", {
          chainId,
          txHash: r.hash,
          status: included ? "included" : r.status === "dropped" ? "dropped" : "unknown",
          ...(included ? { blockNumber: r.blockNumber, blockHash: r.blockHash, receiptStatus: r.status === "success" ? 1 : 0 } : {}),
        })
        .catch(() => {});
    },
    list: (chainId, account) => data.call<TrackedTx[]>("list", { chainId, accountAddress: account }),
    preferences: {
      get: () => data.call("prefs.get"),
      set: async (key, value) => void (await data.call("prefs.set", { key, value })),
      clear: async (key) => void (await data.call("prefs.clear", { key })),
    },
    close: () => void data.stop(),
  };
}

// ---- opening it (the device password step) ----------------------------------------------------------

/** Builds the helper (asks first). The build's output goes to the terminal; nothing is read from it. */
export async function buildStorageHelper(term: Terminal): Promise<boolean> {
  console.log("\nEncrypted local data runs the app's own Rust storage code, which needs a one-time build:");
  console.log(`  ${BUILD_COMMAND}   (in frontend/src-tauri; several minutes; needs a few GB of disk)`);
  if (!(await term.confirm("Build it now?"))) return false;
  const [cmd, ...cargoArgs] = BUILD_COMMAND.split(" ");
  const ok = await new Promise<boolean>((done) => {
    const child = spawn(cmd!, cargoArgs, { cwd: TAURI_DIR, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (e) => {
      console.log(`Couldn't run cargo (${e.message}). Install Rust from https://rustup.rs and try again.`);
      done(false);
    });
    child.on("exit", (code) => done(code === 0));
  });
  return ok && existsSync(storageBinary());
}

const isWrongPassword = (e: unknown) => /unable to unlock/i.test(e instanceof Error ? e.message : String(e));

/**
 * The device password step, as the app's onboarding / Welcome back: create the device profile
 * (password twice) or unlock it (3 tries). Returns the history every signature is saved to.
 * With --no-storage: read-only mode without a profile.
 */
export async function openLocalData(term: Terminal, args: Args, readOnly: () => TxHistory): Promise<TxHistory> {
  if (args.b.has("--no-storage")) {
    console.log("\nRead-only session. Wallet access, signing, and history need the encrypted device profile.");
    return readOnly();
  }
  if (!existsSync(storageBinary()) && !(await buildStorageHelper(term))) {
    throw new LocalDataError(
      `signing needs encrypted local data, like the app, and its helper isn't built. Build it with \`${BUILD_COMMAND}\` in frontend/src-tauri, ` +
        "or start with --no-storage for read-only testing.",
    );
  }
  return encryptedHistory(await unlockLocalData(term));
}

/** The device password step on its own: the open helper (schedules need it, not just the history). */
export async function unlockLocalData(term: Terminal, opts: { ownProcessGroup?: boolean } = {}): Promise<LocalData> {
  if (!existsSync(storageBinary())) {
    throw new LocalDataError(`encrypted local data needs its helper: build it with \`${BUILD_COMMAND}\` in frontend/src-tauri.`);
  }
  const data = new LocalData(storageBinary(), profilesDir(), { ...opts, terminalConfirmation: true });
  try {
    const s = await data.status();
    if (s.profileExists) {
      console.log("\nLocal data is encrypted on this computer. Enter your device password to open it (the same one as the app).");
      for (let i = 1; i <= MAX_TRIES; i++) {
        let password: string | null = await term.askHidden("Device password (Enter to quit): ");
        if (!password) throw new LocalDataError("local data wasn't opened");
        try {
          console.log("Opening…");
          await data.call("unlock", { id: DEVICE_LOGIN_ID, password });
          console.log("Local data is open.");
          return data;
        } catch (e) {
          if (!isWrongPassword(e)) throw e;
          console.log(i < MAX_TRIES ? "That password didn't work. Try again." : "That password didn't work.");
        } finally {
          password = null;
        }
      }
      throw new LocalDataError("three wrong device passwords");
    }
    console.log("\nSet a device password. It encrypts PAWS's local data on this computer (your transaction history and");
    console.log(`schedules) for all your wallets, and the app uses the same one. At least ${PASSWORD_MIN} characters.`);
    for (let i = 0; i < MAX_TRIES; i++) {
      let password: string | null = await term.askHidden("New device password (Enter to quit): ");
      if (!password) throw new LocalDataError("no device password was set");
      try {
        if ([...password].length < PASSWORD_MIN) {
          console.log(`Use at least ${PASSWORD_MIN} characters.`);
          continue;
        }
        if ((await term.askHidden("Repeat it: ")) !== password) {
          console.log("They don't match.");
          continue;
        }
        console.log("Setting it up…");
        await data.call("create", { id: DEVICE_LOGIN_ID, password });
        console.log("Local data is encrypted and open.");
        return data;
      } finally {
        password = null;
      }
    }
    throw new LocalDataError("no device password was set");
  } catch (e) {
    void data.stop();
    if (/close its other app instance|lock the current profile/i.test(e instanceof Error ? e.message : "")) {
      throw new LocalDataError("local data is open in the PAWS app (or another harness session). Close that first: a profile is used by one process at a time.");
    }
    throw e;
  }
}
