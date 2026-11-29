export const OTP_RETRY_STORAGE_KEYS = {
  reset_pin: "monetra_otp_retry_at_reset_pin",
  change_pin: "monetra_otp_retry_at_change_pin",
  change_email_old: "monetra_otp_retry_at_change_email_old",
  change_email_new: "monetra_otp_retry_at_change_email_new",
} as const;

export const PIN_LOCKOUT_STORAGE_KEY = "monetra_pin_lockout_until";

export interface MinimalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultStorage(): MinimalStorageLike | undefined {
  return (globalThis as { localStorage?: MinimalStorageLike }).localStorage;
}

export function computeRemainingSeconds(
  targetMs: number | null,
  nowMs: number = Date.now(),
): number {
  if (!targetMs || !Number.isFinite(targetMs)) return 0;
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
}

export function formatCountdownClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatCountdownHuman(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) {
    return `${safe} detik`;
  }
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}d`;
}

export function readStoredRetryAt(
  storageKey: string,
  storage?: MinimalStorageLike,
  nowMs: number = Date.now(),
): number | null {
  try {
    const target = storage ?? getDefaultStorage();
    if (!target) return null;
    const raw = target.getItem(storageKey);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= nowMs) {
      target.removeItem(storageKey);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function persistRetryAt(
  storageKey: string,
  targetMs: number | null,
  storage?: MinimalStorageLike,
): void {
  try {
    const target = storage ?? getDefaultStorage();
    if (!target) return;
    if (!targetMs || !Number.isFinite(targetMs) || targetMs <= Date.now()) {
      target.removeItem(storageKey);
    } else {
      target.setItem(storageKey, String(targetMs));
    }
  } catch {
    // Ignore storage errors
  }
}

export function resolveRetryTargetMs(
  input: {
    retryAt?: string;
    retryAfterSeconds?: number;
    cooldownSeconds?: number;
  },
  nowMs: number = Date.now(),
): number | null {
  if (input.retryAt) {
    const parsed = Date.parse(input.retryAt);
    if (!Number.isNaN(parsed) && parsed > nowMs) {
      return parsed;
    }
  }
  const secs = input.retryAfterSeconds ?? input.cooldownSeconds ?? 0;
  if (Number.isFinite(secs) && secs > 0) {
    return nowMs + Math.ceil(secs) * 1000;
  }
  return null;
}
