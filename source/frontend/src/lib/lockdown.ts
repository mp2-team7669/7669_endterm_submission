/**
 * The webview behaves like a desktop app, not a browser tab (docs/tasks/pipeline-improvements.md
 * Part C). Installed first in main.tsx, in release and dev builds alike.
 *
 *   - browser shortcuts: reload, devtools, view source, print, save, find, zoom, full screen, history, downloads,
 *     open file, new window / tab,
 *     back / forward (keys, Backspace outside inputs, the mouse's back / forward buttons)
 *   - Ctrl+wheel and pinch zoom
 *   - the context menu, except in text fields (paste still works there)
 *   - window.open, window.print and execCommand("print"): no-ops
 *   - dropping files on the webview (it would navigate to file://). Tauri's native drag and drop takes window drops
 *     first and hands them to Rust (an invoice PDF, commands/documents.rs); this stays as the backstop
 *   - links that leave the app go to openExternal() (the opener plugin), never through the webview
 * Text selection stays on: people copy addresses and hashes.
 *
 * The Rust side (src-tauri/src/lockdown.rs) blocks navigation away from the app and, on Windows,
 * WebView2's own shortcuts and menus. A blocked shortcut fires SHORTCUT_BLOCKED, which
 * components/ShortcutNotice.tsx shows as a short "Reload is turned off in PAWS." notice.
 * Escape hatch for developers: PAWS_ALLOW_DEVTOOLS=1 in a debug
 * build makes Rust set window.__PAWS_ALLOW_DEVTOOLS__, which leaves the devtools keys and the context
 * menu alone. Release builds never set it.
 *
 * The decisions are pure functions over small event-like shapes, tested in Node (lockdown.test.ts).
 */
import { openExternal } from "./opener";
import { DEV_TOOLS } from "./devSteps";

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** Enough of an element to tell a text field. */
export interface TargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

const TEXT_INPUTS = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);

/** A place where typing, pasting and the context menu belong. */
export function isTextField(t: TargetLike | null | undefined): boolean {
  if (!t) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return true;
  return tag === "INPUT" && TEXT_INPUTS.has((t.type ?? "").toLowerCase());
}

const DEVTOOLS_SHIFT_KEYS = new Set(["i", "j", "c"]);
/** Ctrl / Cmd + key → the browser function it would run. */
const MOD_KEYS: Record<string, string> = {
  r: "Reload",
  u: "View source",
  p: "Print",
  s: "Save page",
  f: "Find",
  g: "Find",
  n: "New window",
  t: "New tab",
  h: "History",
  j: "Downloads",
  o: "Open file",
  "+": "Zoom",
  "-": "Zoom",
  "=": "Zoom",
  _: "Zoom",
  "0": "Zoom",
  "[": "Back",
  "]": "Forward",
};
/** Blocked, but pressed by accident too often to say so: Backspace outside a text field. */
export const SILENT_SHORTCUT = "Back (Backspace)";

/**
 * The browser function a key combination would run, when the app doesn't have it ("Reload",
 * "Developer tools"…); null when the key is the app's.
 */
export function blockedShortcut(e: KeyLike, inTextField: boolean, allowDevtools = false): string | null {
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  const devtools = key === "f12" || (mod && e.shiftKey && DEVTOOLS_SHIFT_KEYS.has(key)) || (e.metaKey && e.altKey && key === "i");
  if (devtools) return allowDevtools ? null : "Developer tools";
  if (key === "f5") return "Reload";
  if (key === "f11") return "Full screen";
  if (mod && Object.hasOwn(MOD_KEYS, key)) return MOD_KEYS[key] ?? null;
  if (e.altKey && key === "arrowleft") return "Back";
  if (e.altKey && key === "arrowright") return "Forward";
  return key === "backspace" && !inTextField ? SILENT_SHORTCUT : null; // back, in some webviews
}

/** True when the key combination is a browser function the app doesn't have. */
export const isBlockedKey = (e: KeyLike, inTextField: boolean, allowDevtools = false): boolean => blockedShortcut(e, inTextField, allowDevtools) !== null;

/** The window event that tells the UI a shortcut was blocked (components/ShortcutNotice.tsx); detail: the label. */
export const SHORTCUT_BLOCKED = "paws:shortcut-blocked";

/** The mouse's back (3) and forward (4) buttons. */
export const isBackForwardButton = (button: number): boolean => button === 3 || button === 4;

/** The context menu stays only in text fields (copy / paste), unless a developer turned devtools on. */
export const blocksContextMenu = (target: TargetLike | null | undefined, allowDevtools = false): boolean => !allowDevtools && !isTextField(target);

/**
 * What a click on a link does: stay in the app, open in the user's browser, or nothing. `appUrl` is
 * the page's URL. Compared by scheme and host, because a tauri:// URL's `origin` is the string "null".
 */
export function linkAction(href: string, appUrl: string): "app" | "external" | "block" {
  let url: URL;
  let app: URL;
  try {
    app = new URL(appUrl);
    url = new URL(href, app);
  } catch {
    return "block";
  }
  if (url.protocol === app.protocol && url.host === app.host) return "app";
  return url.protocol === "https:" || url.protocol === "http:" ? "external" : "block";
}

declare global {
  interface Window {
    /** Set by Rust only in a debug build with PAWS_ALLOW_DEVTOOLS=1. */
    __PAWS_ALLOW_DEVTOOLS__?: boolean;
  }
}

const debugLog = (what: string) => {
  if (import.meta.env.DEV) console.warn(`lockdown: ${what} is disabled in PAWS`);
};

let installed = false;

export function installLockdown(): void {
  if (installed) return;
  installed = true;
  const win = window;
  const doc = document;
  // Rust is the gate: it sets this only in a debug build (and a page can't run its own scripts: CSP).
  // TODO(devtools): remove the dev-build override (DEV_TOOLS: dev builds and shipped test builds) before committing.
  const allowDevtools = DEV_TOOLS || win.__PAWS_ALLOW_DEVTOOLS__ === true;
  const asTarget = (t: EventTarget | null): TargetLike | null => (t instanceof HTMLElement ? t : null);
  const capture = { capture: true };

  win.addEventListener("keydown", (e) => {
    const blocked = blockedShortcut(e, isTextField(asTarget(e.target)), allowDevtools);
    if (!blocked) return;
    e.preventDefault();
    e.stopPropagation();
    if (blocked !== SILENT_SHORTCUT && !e.repeat) win.dispatchEvent(new CustomEvent(SHORTCUT_BLOCKED, { detail: blocked }));
  }, capture);
  win.addEventListener("contextmenu", (e) => {
    if (blocksContextMenu(asTarget(e.target), allowDevtools)) e.preventDefault();
  }, capture);
  for (const type of ["mousedown", "mouseup", "auxclick"] as const) {
    win.addEventListener(type, (e) => {
      if (isBackForwardButton(e.button)) e.preventDefault();
    }, capture);
  }
  win.addEventListener("wheel", (e) => {
    if (e.ctrlKey) e.preventDefault();
  }, { capture: true, passive: false });
  for (const type of ["gesturestart", "gesturechange"]) win.addEventListener(type, (e) => e.preventDefault(), { capture: true, passive: false });

  // Drops: the webview accepts none (a dropped invoice reaches Rust from the OS, never through here).
  for (const type of ["dragover", "drop"] as const) doc.addEventListener(type, (e) => e.preventDefault(), capture);

  // Links: in-app ones navigate as usual; anything else goes to the user's browser or nowhere.
  const onLink = (e: MouseEvent) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    const action = linkAction(href, win.location.href);
    if (action === "app" && e.type === "click") return;
    e.preventDefault();
    if (action === "external" && e.type === "click") void openExternal(new URL(href, win.location.href).href);
  };
  doc.addEventListener("click", onLink, capture);
  doc.addEventListener("auxclick", onLink, capture);

  win.open = () => {
    debugLog("window.open");
    return null;
  };
  win.print = () => debugLog("window.print");
  const execCommand = doc.execCommand.bind(doc);
  doc.execCommand = (command: string, showUI?: boolean, value?: string) => {
    if (command.toLowerCase() === "print") {
      debugLog('execCommand("print")');
      return false;
    }
    return execCommand(command, showUI, value);
  };
}
