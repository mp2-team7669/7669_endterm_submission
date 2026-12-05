import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { copyText } from "./clipboard";

/**
 * Opens a link in the user's browser (desktop app: Tauri's opener plugin, allowed only for
 * https://sepolia.etherscan.io/* in capabilities/default.json). Elsewhere, or if opening fails,
 * the link is copied instead. Resolves "opened" or "copied" (or "failed").
 */
export async function openExternal(url: string): Promise<"opened" | "copied" | "failed"> {
  if (isTauri()) {
    try {
      await openUrl(url);
      return "opened";
    } catch {
      // not allowed or no browser: fall through to copying
    }
  }
  return (await copyText(url)) ? "copied" : "failed";
}
