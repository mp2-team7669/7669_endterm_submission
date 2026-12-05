// @pipeline ui
/**
 * Locks the app after a while with no mouse, keyboard or touch (Settings → Auto-lock, 10 minutes by default):
 * every wallet and the encrypted database lock at once (lockAppAndDatabase), then the lock screen with Mittens
 * stays up until the user wakes it and goes to enter the device password.
 * The bridge keeps its own fixed 10-minute PIN session (no wallet call for 10 minutes drops the PIN); this setting does
 * not change it, so with 15 or 30 minutes an idle wallet may still ask for its PIN again before the app locks.
 */
import { useCallback, useEffect, useState } from "react";
import { lockAppAndDatabase } from "@/lib/pinLockout";
import { useSettingsStore } from "@/features/settings/store";
const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

export function useInactivityLock(enabled: boolean): { locked: boolean; wake: () => void } {
  const [locked, setLocked] = useState(false);
  const ms = useSettingsStore((s) => s.autoLockMinutes) * 60_000;

  useEffect(() => {
    if (!enabled || locked) return;
    let timer = 0;
    let last = 0;
    const lock = () => {
      setLocked(true);
      // Locked right away: the picture only follows. Navigation waits for the wake-up.
      void lockAppAndDatabase(() => {});
    };
    const reset = () => {
      const now = Date.now();
      if (now - last < 1000) return; // moving the mouse shouldn't restart the timer 60 times a second
      last = now;
      window.clearTimeout(timer);
      timer = window.setTimeout(lock, ms);
    };
    timer = window.setTimeout(lock, ms);
    ACTIVITY.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    return () => {
      window.clearTimeout(timer);
      ACTIVITY.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [enabled, locked, ms]);

  const wake = useCallback(() => {
    setLocked(false);
    window.location.hash = "#/onboarding/unlock";
  }, []);

  return { locked, wake };
}
