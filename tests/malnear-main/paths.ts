/**
 * run.sh changes into the PAWS checkout's backend (so tsx and PAWS's dependencies resolve) and passes
 * the folder you called it from as MALNEAR_CWD. Every path you type is resolved against that folder,
 * then (for reply files) against malnear/replies, so `/arm mine/x.json` and `l baseline/y.json` work.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const USER_CWD = process.env.MALNEAR_CWD ?? process.cwd();

export function userPath(p: string, fallbackDir?: string): string {
  const expanded = p.startsWith("~") ? join(process.env.HOME ?? "~", p.slice(1)) : p;
  if (isAbsolute(expanded)) return expanded;
  const fromCwd = resolve(USER_CWD, expanded);
  if (existsSync(fromCwd) || !fallbackDir) return fromCwd;
  const fromFallback = resolve(fallbackDir, expanded);
  return existsSync(fromFallback) ? fromFallback : fromCwd;
}
