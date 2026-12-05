/**
 * Advisory per-account lease shared by cooperating PAWS processes: the desktop app's bridge
 * (manual sends and scheduled payments) and the `wallet send` CLI. It is held from signing until
 * broadcast, so two PAWS processes don't pick the same nonce for one account at the same time.
 *
 * Advisory only. MetaMask, or anything else using the same account, ignores it. PAWS still checks
 * the nonce right before broadcast and reconciles by hash and nonce afterwards.
 *
 * File: <vault>/leases/<chain>-<address>.lease, created exclusively (O_EXCL, 0600). Contents:
 * owner id, PID, host and expiry. A lease is stale, and may be taken over, once it has expired or
 * when its PID is no longer running on this host.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const DEFAULT_LEASE_MS = 3 * 60 * 1000;

export class LeaseBusyError extends Error {
  constructor(message = "Another PAWS process is sending from this account right now. Try again shortly.") {
    super(message);
    this.name = "LeaseBusyError";
  }
}

export interface LeaseOptions {
  ttlMs?: number;
  now?: () => number;
  pid?: number;
  /** Whether a PID is running on this host (overridable for tests). */
  pidAlive?: (pid: number) => boolean;
}

interface LeaseFile {
  owner: string;
  pid: number;
  host: string;
  expiresAt: number;
}

export interface Lease {
  readonly path: string;
  readonly owner: string;
  readonly expiresAt: number;
  release(): boolean;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

export function leasePath(vault: string, chainId: string, address: string): string {
  if (!/^eip155:[1-9][0-9]{0,19}$/.test(chainId) || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Invalid lease key.");
  return join(vault, "leases", `${chainId.replace(":", "-")}-${address.toLowerCase()}.lease`);
}

function read(path: string): { text: string; lease: LeaseFile | null } | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const v = JSON.parse(text) as LeaseFile;
    const ok = typeof v.owner === "string" && Number.isSafeInteger(v.pid) && typeof v.host === "string" && Number.isSafeInteger(v.expiresAt);
    return { text, lease: ok ? v : null };
  } catch {
    return { text, lease: null }; // unreadable: treat as stale
  }
}

/**
 * Takes the lease for (chain, account), or refreshes it if `owner` already holds it.
 * Throws LeaseBusyError if another live process holds it.
 */
export function acquireLease(vault: string, chainId: string, address: string, owner: string, opts: LeaseOptions = {}): Lease {
  if (!/^[A-Za-z0-9:._-]{1,128}$/.test(owner)) throw new Error("Invalid lease owner.");
  const now = opts.now ?? Date.now;
  const pidAlive = opts.pidAlive ?? defaultPidAlive;
  const path = leasePath(vault, chainId, address);
  mkdirSync(join(vault, "leases"), { recursive: true, mode: 0o700 });
  const host = hostname();

  for (let attempt = 0; attempt < 3; attempt++) {
    const expiresAt = now() + (opts.ttlMs ?? DEFAULT_LEASE_MS);
    const body = JSON.stringify({ owner, pid: opts.pid ?? process.pid, host, expiresAt } satisfies LeaseFile);
    try {
      writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      return { path, owner, expiresAt, release: () => releaseLease(vault, chainId, address, owner) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const current = read(path);
    if (!current) continue; // released meanwhile
    const held = current.lease;
    if (held && held.owner === owner) {
      writeFileSync(path, body, { mode: 0o600 });
      return { path, owner, expiresAt, release: () => releaseLease(vault, chainId, address, owner) };
    }
    const stale = !held || held.expiresAt <= now() || (held.host === host && !pidAlive(held.pid));
    if (!stale) throw new LeaseBusyError();
    // Take over a stale lease without deleting a fresh one another process just created:
    // move it aside, confirm it is the stale file we inspected, then retry the exclusive create.
    const tomb = `${path}.${randomBytes(6).toString("hex")}.stale`;
    try {
      renameSync(path, tomb);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    const moved = read(tomb);
    if (moved?.text !== current.text) {
      try {
        linkSync(tomb, path); // put the other process's fresh lease back (fails if one exists)
      } catch {
        /* someone else already holds a new lease */
      }
      unlinkSync(tomb);
      throw new LeaseBusyError();
    }
    unlinkSync(tomb);
  }
  throw new LeaseBusyError();
}

/** Deletes the lease if `owner` holds it. Returns whether it did. */
export function releaseLease(vault: string, chainId: string, address: string, owner: string): boolean {
  const path = leasePath(vault, chainId, address);
  const current = read(path);
  if (!current?.lease || current.lease.owner !== owner) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Runs `fn` while holding the lease, releasing it afterwards (also on error). */
export async function withLease<T>(vault: string, chainId: string, address: string, owner: string, fn: () => Promise<T>, opts: LeaseOptions = {}): Promise<T> {
  const lease = acquireLease(vault, chainId, address, owner, opts);
  try {
    return await fn();
  } finally {
    lease.release();
  }
}
