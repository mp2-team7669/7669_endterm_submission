import { isTauri } from "@tauri-apps/api/core";
import { native } from "./backend";

/** A file saved to Downloads by the desktop app (SavedFile in backend/src/platform/bindings.ts). */
export interface SavedFile {
  path: string;
  name: string;
  folder: string;
  /** False for anything but a PDF: it can only be shown in its folder. */
  canOpen: boolean;
}

function base64Of(data: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
    reader.onerror = () => reject(new Error("Couldn't read the file."));
    reader.readAsDataURL(data);
  });
}

/**
 * Saves a file to the user's Downloads folder (desktop app; never overwrites, adds " (1)").
 * The browser preview has no file system access: it uses a normal browser download and returns null.
 */
export async function saveToDownloads(name: string, data: Blob): Promise<SavedFile | null> {
  if (isTauri()) return native<SavedFile>("save_download", { name, dataBase64: await base64Of(data) });
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return null;
}

/** Opens a file saved by saveToDownloads with its default app. */
export const openSaved = (file: SavedFile) => native<null>("open_download", { path: file.path });

/** Shows a file saved by saveToDownloads selected in its folder. */
export const showSaved = (file: SavedFile) => native<null>("show_download", { path: file.path });
