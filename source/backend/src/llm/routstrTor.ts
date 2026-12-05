// @pipeline routstr-node
/**
 * The Routstr route's own Tor (goal 261130-client-side-routstr-node). Node only, in the sidecar.
 *
 * The driver talks to the node over WebSockets (the session, the 2PC and the proof channels), and tor-js has only
 * fetch(): it can't carry them. So this route runs the installed `tor` binary as a private process, the way the
 * prototype's client/tor.sh does: not the system service, its own torrc and an empty defaults torrc (a distribution's
 * may set User= or system paths), its own data directory (mode 700), no SOCKS port, one HTTP CONNECT port on loopback
 * (HTTPTunnelPort). Hostnames go to Tor inside the CONNECT line, so this computer never resolves them.
 *
 * Started on first use, stopped when the sidecar exits, however it ends: the exit handler stops it on a normal exit, and
 * `__OwningControllerProcess` (the sidecar's pid) makes Tor exit by itself when the sidecar is killed or crashes. No tor binary, or no bootstrap within the limit: the route
 * fails closed (and the service falls back to OpenRouter); nothing connects directly. A start stuck on its saved entry
 * guards sets them aside and starts once more (ROUTSTR_TOR_HANDSHAKE_MS). Every other service stays on tor-js (tor.ts).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { logger } from "../utils/logger";
import { transactionRoot } from "../wallet/localPaths";

/** How long a cold start may take to build its first circuit (the prototype waits as long). */
export const ROUTSTR_TOR_BOOTSTRAP_MS = 120_000;
/**
 * A healthy start finishes its first handshake with an entry relay in about a second (measured 2026-12-03: 1 s from an
 * empty folder). One that hasn't by now is stuck on the guards saved in its state file: seen live, three saved guards
 * that took the connection and never answered, so Tor waited on them instead of trying others, and every restart read
 * the same file and waited again.
 */
export const ROUTSTR_TOR_HANDSHAKE_MS = 30_000;
/** After a start fails (fresh guards included), calls fail at once for this long instead of each starting another wait. */
export const ROUTSTR_TOR_RETRY_MS = 30_000;

/** The start was stuck on its saved guards; its folder was set aside, so one more start begins empty. */
class StuckOnGuards extends Error {}

/**
 * Sets the whole data folder aside (kept as data.stuck, replacing an older one), once Tor is gone: it writes its state
 * file on exit. Not only the guards: measured on the folder seen live, fresh guards over its two-hour-old consensus still
 * sat at "Loading relay descriptors" past 120 s, where an empty folder bootstrapped in 10 s (one ~8 MB download).
 */
function setAsideData(data: string): void {
  if (!existsSync(data)) return;
  const aside = `${data}.stuck`;
  rmSync(aside, { recursive: true, force: true });
  renameSync(data, aside);
  logger.warn("[routstr] tor could not reach its saved entry relays; starting again from an empty Tor folder");
}

export interface RoutstrTor {
  /** The loopback CONNECT proxy (http://127.0.0.1:<port>) once Tor has bootstrapped; starts Tor on first use. */
  proxy(): Promise<URL>;
  state(): "stopped" | "starting" | "ready" | "failed";
  close(): void;
}

/**
 * The tor binary: PAWS_TOR_BIN, else the copy `pnpm bootstrap` puts in backend/native/tor (Windows: the Tor Expert
 * Bundle), else Homebrew's on macOS (an app started from Finder doesn't get the shell's PATH), else `tor` on PATH.
 */
export function findTor(nativeDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.PAWS_TOR_BIN) return env.PAWS_TOR_BIN;
  const candidates = [join(nativeDir, "tor", platform === "win32" ? "tor.exe" : "tor")];
  if (platform === "darwin") candidates.push("/opt/homebrew/bin/tor", "/usr/local/bin/tor");
  return candidates.find((c) => existsSync(c)) ?? "tor";
}

/** How to install tor here, for the "not installed" error. */
export function torInstallHint(platform: NodeJS.Platform = process.platform, osRelease = readOsRelease()): string {
  if (platform === "darwin") return "brew install tor";
  if (platform === "win32") return "pnpm bootstrap (downloads the Tor Expert Bundle into backend\\native\\tor), or set PAWS_TOR_BIN to a tor.exe";
  const ids = /^(?:ID|ID_LIKE)=(.*)$/gm;
  const distro = [...osRelease.matchAll(ids)].map((m) => m[1]!.replace(/"/g, "")).join(" ");
  if (/\b(fedora|rhel|centos)\b/.test(distro)) return "sudo dnf install tor";
  if (/\b(debian|ubuntu)\b/.test(distro)) return "sudo apt install tor";
  if (/\barch\b/.test(distro)) return "sudo pacman -S tor";
  if (/\b(suse|opensuse)\b/.test(distro)) return "sudo zypper install tor";
  if (/\balpine\b/.test(distro)) return "sudo apk add tor";
  return "install tor with your package manager, or set PAWS_TOR_BIN";
}

function readOsRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

/** The route's Tor data directory, next to the tor-js cache. */
export function routstrTorDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAWS_ROUTSTR_TOR_DIR ?? join(dirname(transactionRoot(env)), "routstr-tor");
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
};

/**
 * This process's Tor folder. Tor locks its data directory, so two PAWS processes (the app and the terminal) can't
 * share one: the first takes the shared folder (its cached consensus makes restarts fast), any other uses
 * `instances/<pid>`. Folders of processes that are gone are removed.
 */
export function ownDir(shared: string): string {
  mkdirSync(shared, { recursive: true, mode: 0o700 });
  const instances = join(shared, "instances");
  if (existsSync(instances)) {
    for (const name of readdirSync(instances)) if (!alive(Number(name))) rmSync(join(instances, name), { recursive: true, force: true });
  }
  const ownerFile = join(shared, "owner");
  const owner = existsSync(ownerFile) ? Number(readFileSync(ownerFile, "utf8").trim()) : NaN;
  if (Number.isInteger(owner) && owner !== process.pid && alive(owner)) return join(instances, String(process.pid));
  writeFileSync(ownerFile, String(process.pid), { mode: 0o600 });
  return shared;
}

/** A free loopback port (the kernel picks it; Tor binds it a moment later). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const port = address && typeof address === "object" ? address.port : 0;
      s.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

export function createRoutstrTor(opts: { dir?: string; torBin?: string; bootstrapMs?: number; handshakeMs?: number; retryMs?: number } = {}): RoutstrTor {
  let child: ChildProcess | undefined;
  let starting: Promise<URL> | undefined;
  let state: ReturnType<RoutstrTor["state"]> = "stopped";
  /** The last failed start, and until when calls get it back at once. */
  let failed: { error: unknown; until: number } | undefined;

  /** `instance`: this process's own folder, never the shared one (a stopped process's tor still holds its lock). */
  const start = async (instance = false): Promise<URL> => {
    const shared = opts.dir ?? routstrTorDir();
    const dir = instance ? join(shared, "instances", String(process.pid)) : ownDir(shared);
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const port = await freePort();
    const torrc = join(dir, "torrc");
    const defaults = join(dir, "defaults-torrc");
    writeFileSync(
      torrc,
      // __OwningControllerProcess: Tor checks that this pid is alive and exits when it isn't, so a killed sidecar
      // never leaves an orphaned tor (its own exit handler doesn't run on SIGKILL or a crash).
      [`DataDirectory ${data}`, "SocksPort 0", `HTTPTunnelPort 127.0.0.1:${port}`, `__OwningControllerProcess ${process.pid}`, "Log notice stdout", ""].join("\n"),
      { mode: 0o600 },
    );
    writeFileSync(defaults, "", { mode: 0o600 });

    const proc = spawn(opts.torBin ?? "tor", ["--defaults-torrc", defaults, "-f", torrc], { stdio: ["ignore", "pipe", "ignore"] });
    child = proc;
    return await new Promise<URL>((resolve, reject) => {
      const bootstrapMs = opts.bootstrapMs ?? ROUTSTR_TOR_BOOTSTRAP_MS;
      const handshakeMs = opts.handshakeMs ?? ROUTSTR_TOR_HANDSHAKE_MS;
      const fail = (why: string) => {
        clearTimeout(timer);
        clearTimeout(handshake);
        proc.kill();
        reject(new Error(why));
      };
      const timer = setTimeout(() => fail(`tor did not bootstrap within ${bootstrapMs / 1000} s`), bootstrapMs);
      const handshake = setTimeout(() => {
        clearTimeout(timer);
        proc.removeAllListeners("exit");
        proc.once("exit", () => {
          setAsideData(data);
          reject(new StuckOnGuards(`tor could not finish a handshake with its entry relays within ${handshakeMs / 1000} s`));
        });
        proc.kill();
      }, handshakeMs);
      proc.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "ENOENT" ? `tor is not installed (${torInstallHint()})` : `tor could not start (${e.code ?? e.name})`));
      // A crashed or killed process's tor lives on for up to 15 s (it polls __OwningControllerProcess), holding the
      // shared folder's lock: this tor gives up after 5 s, and the route starts again in this process's own folder.
      let locked = false;
      proc.once("exit", (code) => {
        if (!locked || instance) return fail(`tor exited (code ${code ?? "?"})`);
        clearTimeout(timer);
        clearTimeout(handshake);
        logger.info("[routstr] a stopped process's tor still holds the shared Tor folder; starting in this process's own");
        resolve(start(true));
      });
      // Tor's notice log carries no request data; only its lock warning and bootstrap line are read.
      createInterface({ input: proc.stdout! }).on("line", (line) => {
        if (line.includes("another Tor process is running with the same data directory")) locked = true;
        // 15%: "Handshake with a relay done". Past it, a slow start is the download, not the guards.
        if (Number(/Bootstrapped (\d+)%/.exec(line)?.[1] ?? 0) >= 15) clearTimeout(handshake);
        if (!line.includes("Bootstrapped 100%")) return;
        clearTimeout(timer);
        proc.removeAllListeners("exit");
        proc.once("exit", (code) => {
          logger.warn(`[routstr] tor exited (code ${code ?? "?"}); the route restarts it on next use`);
          if (child === proc) {
            child = undefined;
            starting = undefined;
            state = "stopped";
          }
        });
        resolve(new URL(`http://127.0.0.1:${port}`));
      });
    });
  };

  const close = () => {
    child?.kill();
    child = undefined;
    starting = undefined;
    state = "stopped";
  };
  process.once("exit", close);

  return {
    // Stuck on its saved guards: one more start with fresh ones. A start that fails anyway is given back at once for
    // retryMs, so the payment steps and the chat get the reason now instead of each waiting through another start.
    proxy() {
      if (failed && Date.now() < failed.until) return Promise.reject(failed.error);
      if (!starting) {
        state = "starting";
        starting = start()
          .catch((e: unknown) => (e instanceof StuckOnGuards ? start() : Promise.reject(e)))
          .then(
            (url) => {
              state = "ready";
              failed = undefined;
              return url;
            },
            (e: unknown) => {
              state = "failed";
              starting = undefined;
              failed = { error: e, until: Date.now() + (opts.retryMs ?? ROUTSTR_TOR_RETRY_MS) };
              throw e;
            },
          );
      }
      return starting;
    },
    state: () => state,
    close,
  };
}
