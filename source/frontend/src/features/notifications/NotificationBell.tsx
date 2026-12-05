/**
 * Header notification bell: displays unread badge, listens for live `notifications:changed` events
 * from Rust, and shows recent notifications + incoming-monitor catch-up status in a popover.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { BellIcon } from "@/components/icons";
import { Popover } from "@/components/Popover";
import { onNotificationsChanged, onTokenRegistryUpdated } from "@/lib/backendEvents";
import * as api from "./api";
import type { NotificationDeliveryStatus, NotificationItem, UnlistedTokenEntry } from "./api";
import styles from "./NotificationBell.module.css";

function shortAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 6)}...${address.slice(-4)}` : address;
}

function formatTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/**
 * Only show the in-app floating box when the OS banner could not be delivered
 * (e.g. Linux without a notification daemon or native permission denied/retrying),
 * so OS-delivered notifications never double-popup.
 */
export function pickFallbackToast(
  items: NotificationItem[],
  seen: ReadonlySet<string>,
): NotificationItem | null {
  return (
    items.find(
      (n) =>
        n.readAt === null &&
        (n.deliveryState === "failed" || n.deliveryState === "pending") &&
        !seen.has(n.id),
    ) ?? null
  );
}

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unlisted, setUnlisted] = useState<UnlistedTokenEntry[]>([]);
  const [unlistedOpen, setUnlistedOpen] = useState(false);
  const [status, setStatus] = useState<NotificationDeliveryStatus | null>(null);
  const [toast, setToast] = useState<NotificationItem | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevUnreadRef = useRef<number | null>(null);
  const seenToastRef = useRef<Set<string>>(new Set());

  const loadPanel = useCallback(async () => {
    if (!isTauri()) return;
    setLoading(true);
    setError(null);
    try {
      const [list, count, delivery, muted] = await Promise.all([
        api.listNotifications(30),
        api.getUnreadCount(),
        api.getDeliveryStatus().catch(() => null),
        api.listUnlistedTokens().catch(() => [] as UnlistedTokenEntry[]),
      ]);
      setItems(list);
      setUnread(count);
      setStatus(delivery);
      setUnlisted(muted);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    api.getUnreadCount().then(
      (n) => {
        if (!active) return;
        prevUnreadRef.current ??= n;
        setUnread(n);
      },
      () => {},
    );
    const stop = onNotificationsChanged(({ unread: next }) => {
      if (!active) return;
      const prev = prevUnreadRef.current;
      prevUnreadRef.current = next;
      setUnread(next);
      if (open) {
        void loadPanel();
        return;
      }
      if (prev !== null && next > prev) {
        void api.listNotifications(5).then(
          (recent) => {
            if (!active) return;
            const newest = pickFallbackToast(recent, seenToastRef.current);
            if (!newest) return;
            if (seenToastRef.current.size > 100) seenToastRef.current.clear();
            seenToastRef.current.add(newest.id);
            setToast(newest);
          },
          () => {},
        );
      }
    });
    const stopTokens = onTokenRegistryUpdated(() => {
      if (active && open) void loadPanel();
    });
    return () => {
      active = false;
      stop();
      stopTokens();
    };
  }, [open, loadPanel]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 6_000);
    return () => clearTimeout(id);
  }, [toast]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (next) {
        setToast(null);
        void loadPanel();
      }
    },
    [loadPanel],
  );

  const handleRead = async (item: NotificationItem) => {
    if (item.readAt !== null) return;
    try {
      const updated = await api.markNotificationRead(item.id);
      if (updated) {
        setItems((prev) => prev.map((x) => (x.id === item.id ? updated : x)));
        setUnread((n) => Math.max(0, n - 1));
      }
    } catch {
      // ignore transient lock error
    }
  };

  const handleMarkAll = async () => {
    try {
      await api.markAllNotificationsRead();
      const now = Date.now();
      setItems((prev) => prev.map((x) => (x.readAt === null ? { ...x, readAt: now } : x)));
      setUnread(0);
    } catch {
      // ignore transient lock error
    }
  };

  const handleDismiss = async (item: NotificationItem) => {
    try {
      await api.dismissNotification(item.id);
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      if (item.readAt === null) setUnread((n) => Math.max(0, n - 1));
    } catch {
      // ignore transient lock error
    }
  };

  const handleFollowUnlisted = async (entry: UnlistedTokenEntry) => {
    try {
      const symbol = entry.displayAsset.startsWith("0x") || entry.displayAsset === "token" ? null : entry.displayAsset;
      await api.followToken(entry.chainId, entry.address, symbol);
      setUnlisted((prev) => prev.filter((x) => !(x.chainId === entry.chainId && x.address === entry.address)));
    } catch (e) {
      // Not followed (the 200-token limit, locked data): say so; the token stays in the muted list.
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleIgnoreUnlisted = async (entry: UnlistedTokenEntry) => {
    try {
      const next = await api.dismissUnlistedToken(entry.chainId, entry.address);
      setUnlisted(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const behind = status?.monitor.reduce((max, m) => Math.max(max, m.behindBlocks ?? 0), 0) ?? 0;
  const monitorError = status?.monitor.find((m) => m.lastError)?.lastError ?? status?.lastError ?? null;

  useEffect(() => {
    if (!isTauri() || !open || behind <= 0) return;
    const id = setInterval(() => {
      void api.getDeliveryStatus().then(
        (d) => {
          if (d) setStatus(d);
        },
        () => {},
      );
    }, 3_000);
    return () => clearInterval(id);
  }, [open, behind]);

  return (
    <>
      <Popover
        placement="bottom-end"
        triggerClassName={styles.trigger}
        triggerLabel={unread > 0 ? `Notifications (${unread} unread)` : "Notifications"}
        panelClassName={styles.panel}
        onOpenChange={handleOpenChange}
        trigger={
          <>
            <BellIcon size={18} />
            {unread > 0 && <span className={styles.badge}>{unread > 99 ? "99+" : unread}</span>}
          </>
        }
      >
      {() => (
        <>
          <div className={styles.header}>
            <h2 className={styles.heading}>Notifications</h2>
            {unread > 0 && (
              <button type="button" className={styles.clearAll} onClick={handleMarkAll}>
                Mark all read
              </button>
            )}
          </div>
          {behind > 0 && (
            <div className={styles.statusBanner}>
              Scanning incoming transactions ({Math.round(behind)} blocks behind)...
            </div>
          )}
          {monitorError && <div className={styles.errorBanner}>{monitorError}</div>}
          {error && <div className={styles.errorBanner}>{error}</div>}
          {loading && items.length === 0 ? (
            <p className={styles.empty}>Loading...</p>
          ) : items.length === 0 ? (
            <p className={styles.empty}>No notifications yet.</p>
          ) : (
            <ul className={styles.list}>
              {items.map((item) => {
                const isUnread = item.readAt === null;
                return (
                  <li key={item.id} className={isUnread ? `${styles.item} ${styles.itemUnread}` : styles.item}>
                    <button type="button" className={styles.itemBody} onClick={() => void handleRead(item)}>
                      <span className={styles.itemTitleRow}>
                        {isUnread && <span className={styles.dot} aria-hidden="true" />}
                        <span className={styles.itemTitle}>{item.title}</span>
                      </span>
                      <p className={styles.itemMessage}>{item.message}</p>
                      <p className={styles.itemTime}>{formatTime(item.createdAt)}</p>
                    </button>
                    <button
                      type="button"
                      className={styles.dismiss}
                      aria-label={`Dismiss ${item.title}`}
                      onClick={() => void handleDismiss(item)}
                    >
                      ×
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {unlisted.length > 0 && (
            <div className={styles.unlistedSection}>
              <button
                type="button"
                className={styles.unlistedToggle}
                aria-expanded={unlistedOpen}
                onClick={() => setUnlistedOpen((v) => !v)}
              >
                <span>
                  {unlisted.length} unlisted {unlisted.length === 1 ? "token" : "tokens"} muted
                </span>
                <span>{unlistedOpen ? "Hide" : "Review"}</span>
              </button>
              {unlistedOpen && (
                <ul className={styles.unlistedList}>
                  {unlisted.map((entry) => (
                    <li key={`${entry.chainId}:${entry.address}`} className={styles.unlistedItem}>
                      <div className={styles.unlistedInfo}>
                        <span className={styles.unlistedTitle}>
                          {entry.lastAmount} {entry.displayAsset}
                        </span>
                        <span className={styles.unlistedMeta} title={entry.address}>
                          Contract {shortAddress(entry.address)} · {formatTime(entry.seenAt)}
                        </span>
                      </div>
                      <div className={styles.unlistedActions}>
                        <button
                          type="button"
                          className={styles.unlistedAction}
                          onClick={() => void handleFollowUnlisted(entry)}
                        >
                          Follow
                        </button>
                        <button
                          type="button"
                          className={styles.unlistedAction}
                          onClick={() => void handleIgnoreUnlisted(entry)}
                        >
                          Ignore
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
      </Popover>
      {toast && (
        <div className={styles.toast} role="status" aria-live="polite">
          <button
            type="button"
            className={styles.toastBody}
            onClick={() => {
              void handleRead(toast);
              setToast(null);
            }}
          >
            <span className={styles.itemTitleRow}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.itemTitle}>{toast.title}</span>
            </span>
            <p className={styles.itemMessage}>{toast.message}</p>
          </button>
          <button
            type="button"
            className={styles.dismiss}
            aria-label={`Dismiss notification: ${toast.title}`}
            onClick={() => setToast(null)}
          >
            ×
          </button>
        </div>
      )}
    </>
  );
}
