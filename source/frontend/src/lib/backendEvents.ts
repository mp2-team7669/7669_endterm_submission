import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ClaimOpened } from "./backend";

function subscribe<T>(event: string, handler: (data: T) => void): () => void {
  if (!isTauri()) return () => {};
  const stop = listen<T>(event, (e) => handler(e.payload));
  return () => void stop.then((unlisten) => unlisten());
}

/**
 * Listens to an event the Node backend pushes (Rust forwards allowlisted ones as `backend://<name>`,
 * frontend/src-tauri/src/commands/backend.rs). Returns a function that stops listening.
 */
export function onBackendEvent(name: string, handler: (data: unknown) => void): () => void {
  return subscribe<unknown>(`backend://${name}`, handler);
}

/** Fired by Rust when an OS `paws://gift/…` link is accepted as a pending claim (never contains the link). */
export function onGiftOpened(handler: (claim: ClaimOpened) => void): () => void {
  return subscribe<ClaimOpened>("gift://opened", handler);
}

/** Fired by Rust when an OS `paws://gift/…` link is malformed and refused. */
export function onGiftRefused(handler: (reason: string) => void): () => void {
  return subscribe<string>("gift://refused", handler);
}

/** Fired by Rust when notification records or unread count change. */
export function onNotificationsChanged(handler: (payload: { unread: number }) => void): () => void {
  return subscribe<{ unread: number }>("notifications:changed", handler);
}

/** Fired by Rust when the user's followed or unlisted token registry changes. */
export function onTokenRegistryUpdated(handler: () => void): () => void {
  return subscribe<unknown>("token_registry_updated", () => handler());
}
