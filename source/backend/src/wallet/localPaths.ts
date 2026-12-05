import { execFileSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const APP_IDENTIFIER = "com.paws.frontend"; // tauri.conf.json "identifier"

/** Same folder as Tauri's app_data_dir(). */
export function appDataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const home = homedir();
  const dataDir =
    platform === "win32"
      ? (env.APPDATA ?? join(home, "AppData", "Roaming"))
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : (env.XDG_DATA_HOME ?? join(home, ".local", "share"));
  return join(dataDir, APP_IDENTIFIER);
}

/** Preserve the location shared by existing transaction leases across PAWS processes. */
export function transactionRoot(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  // The previous override remains a directory alias for processes sharing leases across versions.
  return env.PAWS_TX_DIR || env.PAWS_OWS_VAULT || join(appDataDir(env, platform), "ows-vault");
}

/** Full path, so a same-named tool earlier on PATH (e.g. Git Bash's whoami) is never used. */
function system32(exe: string): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
}

function currentUserSid(): string {
  const out = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(out)?.[1];
  if (!sid) throw new Error("could not determine the current Windows user");
  return sid;
}

/** Owner-only access. On Windows this removes inherited access and grants the current user access. */
export function restrictToOwner(path: string, platform = process.platform): void {
  const isDir = statSync(path).isDirectory();
  if (platform === "win32") {
    const grant = `*${currentUserSid()}:${isDir ? "(OI)(CI)F" : "F"}`; // folder: files inside inherit it
    execFileSync(system32("icacls.exe"), [path, "/inheritance:r", "/grant:r", grant], { stdio: "pipe", windowsHide: true });
  } else {
    chmodSync(path, isDir ? 0o700 : 0o600);
  }
}
