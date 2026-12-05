import { useEffect, useState } from "react";

export const MAX_PASSWORD_ATTEMPTS = 3;
export const PASSWORD_COOLDOWN_MS = 60_000;

let failedAttempts = 0;
let cooldownUntil = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

export function passwordCooldownRemainingMs(now = Date.now()): number {
  return Math.max(0, cooldownUntil - now);
}

export function passwordCooldownSeconds(now = Date.now()): number {
  return Math.ceil(passwordCooldownRemainingMs(now) / 1000);
}

export function getFailedPasswordAttempts(): number {
  return failedAttempts;
}

/**
 * Records a failed device-password attempt. Once 3+ failed attempts have occurred,
 * enforces a 1-minute (60s) cooldown after each failed attempt.
 */
export function recordFailedPasswordAttempt(now = Date.now()): { cooldownMs: number; attempts: number } {
  failedAttempts += 1;
  if (failedAttempts >= MAX_PASSWORD_ATTEMPTS) {
    cooldownUntil = now + PASSWORD_COOLDOWN_MS;
    notify();
    return { cooldownMs: PASSWORD_COOLDOWN_MS, attempts: failedAttempts };
  }
  notify();
  return { cooldownMs: 0, attempts: failedAttempts };
}

export function resetPasswordAttempts(): void {
  failedAttempts = 0;
  cooldownUntil = 0;
  notify();
}

/** Live remaining cooldown in whole seconds (ticks every second while active). */
export function usePasswordCooldown(): number {
  const [seconds, setSeconds] = useState(() => passwordCooldownSeconds());

  useEffect(() => {
    const sync = () => setSeconds(passwordCooldownSeconds());
    listeners.add(sync);
    sync();
    if (passwordCooldownRemainingMs() <= 0) {
      return () => {
        listeners.delete(sync);
      };
    }
    const id = setInterval(sync, 500);
    return () => {
      clearInterval(id);
      listeners.delete(sync);
    };
  }, [seconds > 0]);

  return seconds;
}
