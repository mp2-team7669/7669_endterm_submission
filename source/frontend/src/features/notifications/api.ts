/**
 * Notification commands and live updates from Rust (src-tauri/src/commands/notifications.rs).
 * The only file in this feature that calls native(). Empty / no-op in the browser preview.
 */
import { isTauri } from "@tauri-apps/api/core";
import { mergeFollowed } from "@paws/core/chain";
import { native } from "@/lib/backend";

/** Mirrored from Rust `storage::notifications::NotificationView`. */
export interface NotificationItem {
  id: string;
  type: string;
  category: string;
  priority: string;
  title: string;
  message: string;
  networkId: string | null;
  walletAddress: string | null;
  txHash: string | null;
  resourceType: string | null;
  resourceId: string | null;
  metadata: string;
  createdAt: number | null;
  readAt: number | null;
  dismissedAt: number | null;
  deliveryState: string;
}

/** Mirrored from Rust `commands::notifications::NotificationDeliveryStatus`. */
export interface NotificationDeliveryStatus {
  nativeEnabled: boolean;
  nativePermission: "granted" | "denied" | "prompt" | "unavailable" | null;
  counts: { pending: number; delivered: number; skipped: number; failed: number };
  bufferedWhileLocked: number;
  lastError: string | null;
  monitor: {
    chainId: string;
    accounts: number;
    headBlock: number | null;
    behindBlocks: number | null;
    lastScanAt: number | null;
    lastError: string | null;
  }[];
  note: string;
}

/** Mirrored from Rust `notifications::NotificationPreferences`. */
export interface NotificationPreferences {
  nativeEnabled: boolean;
  transaction: boolean;
  receive: boolean;
  schedule: boolean;
  swap: boolean;
  security: boolean;
  price: boolean;
}

export async function listNotifications(limit = 30): Promise<NotificationItem[]> {
  if (!isTauri()) return [];
  return native<NotificationItem[]>("list_notifications", { filter: { limit } });
}

export async function getUnreadCount(): Promise<number> {
  if (!isTauri()) return 0;
  return native<number>("get_unread_count", { category: null });
}

export async function markNotificationRead(id: string): Promise<NotificationItem | null> {
  if (!isTauri()) return null;
  return native<NotificationItem>("mark_notification_read", { id });
}

export async function markAllNotificationsRead(): Promise<number> {
  if (!isTauri()) return 0;
  return native<number>("mark_all_notifications_read", { category: null });
}

export async function dismissNotification(id: string): Promise<NotificationItem | null> {
  if (!isTauri()) return null;
  return native<NotificationItem>("dismiss_notification", { id });
}

export async function getDeliveryStatus(): Promise<NotificationDeliveryStatus | null> {
  if (!isTauri()) return null;
  return native<NotificationDeliveryStatus>("get_notification_delivery_status");
}

/**
 * Asks the OS for permission to show notifications (the phone: Android 13+ asks at runtime, and only from the app's own
 * screen). Prompts only when the user hasn't answered yet; then the notifications waiting for it are shown.
 */
export async function requestPermission(): Promise<NotificationDeliveryStatus["nativePermission"]> {
  if (!isTauri()) return null;
  return native<NonNullable<NotificationDeliveryStatus["nativePermission"]>>("request_notification_permission");
}

export async function getPreferences(): Promise<NotificationPreferences | null> {
  if (!isTauri()) return null;
  return native<NotificationPreferences>("get_notification_preferences");
}

export async function updatePreferences(preferences: NotificationPreferences): Promise<NotificationPreferences | null> {
  if (!isTauri()) return null;
  return native<NotificationPreferences>("update_notification_preferences", { preferences });
}

/** Mirrored from Rust `storage::notifications::FollowedTokenEntry`. */
export interface FollowedTokenEntry {
  chainId: string;
  address: string;
  symbol: string | null;
  decimals: number | null;
}

/** Mirrored from Rust `storage::notifications::FollowedTokenRef`. */
export interface FollowedTokenRef {
  chainId: string;
  address: string;
}

/** Mirrored from Rust `storage::notifications::FollowedTokensConfig`. */
export interface FollowedTokensConfig {
  added: FollowedTokenEntry[];
  removed: FollowedTokenRef[];
}

/** Mirrored from Rust `storage::notifications::UnlistedTokenEntry`. */
export interface UnlistedTokenEntry {
  chainId: string;
  address: string;
  displayAsset: string;
  lastAmount: string;
  sender: string;
  txHash: string;
  seenAt: number;
}

/** Effective token entry shown in the unified Followed tokens list. */
export interface EffectiveToken {
  chainId: string;
  address: string;
  symbol: string;
  name?: string;
  decimals: number | null;
  source: "default" | "custom";
}

/** Combines curated defaults with persisted user additions/removals for a chain via shared chain/mergeFollowed. */
export function resolveFollowedTokens(
  chainId: string,
  config: FollowedTokensConfig | null | undefined,
): EffectiveToken[] {
  return mergeFollowed(chainId, config ?? { added: [], removed: [] }).map((t) => ({
    chainId,
    address: t.address,
    symbol: t.symbol,
    ...(t.name ? { name: t.name } : {}),
    decimals: t.decimals,
    source: t.source,
  }));
}

export async function getFollowedTokens(): Promise<FollowedTokensConfig> {
  if (!isTauri()) return { added: [], removed: [] };
  return native<FollowedTokensConfig>("get_followed_tokens");
}

export async function followToken(
  chainId: string,
  address: string,
  symbol?: string | null,
  decimals?: number | null,
): Promise<FollowedTokensConfig | null> {
  if (!isTauri()) return null;
  const trimmedSymbol = symbol?.trim() || null;
  return native<FollowedTokensConfig>("follow_token", {
    chainId,
    address,
    symbol: trimmedSymbol,
    decimals: decimals ?? null,
  });
}

export async function unfollowToken(
  chainId: string,
  address: string,
): Promise<FollowedTokensConfig | null> {
  if (!isTauri()) return null;
  return native<FollowedTokensConfig>("unfollow_token", { chainId, address });
}

export async function listUnlistedTokens(): Promise<UnlistedTokenEntry[]> {
  if (!isTauri()) return [];
  return native<UnlistedTokenEntry[]>("list_unlisted_tokens");
}

export async function dismissUnlistedToken(
  chainId: string,
  address: string,
): Promise<UnlistedTokenEntry[]> {
  if (!isTauri()) return [];
  return native<UnlistedTokenEntry[]>("dismiss_unlisted_token", { chainId, address });
}
