import { describe, expect, it } from "vitest";
import {
  computeRemainingSeconds,
  formatCountdownClock,
  formatCountdownHuman,
  OTP_RETRY_STORAGE_KEYS,
  persistRetryAt,
  readStoredRetryAt,
  resolveRetryTargetMs,
} from "./countdownUtils";

describe("Real-Time OTP Countdown Utilities (countdownUtils.ts)", () => {
  it("formats seconds < 60s and minutes:seconds >= 60s accurately", () => {
    expect(formatCountdownClock(45)).toBe("00:45");
    expect(formatCountdownHuman(45)).toBe("45 detik");

    expect(formatCountdownClock(2294)).toBe("38:14");
    expect(formatCountdownHuman(2294)).toBe("38m 14d");

    expect(formatCountdownClock(0)).toBe("00:00");
    expect(formatCountdownHuman(0)).toBe("0 detik");
  });

  it("persists retryAt timestamp in localStorage and cleans up cleanly at 0 / expiry", () => {
    const store = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    const now = Date.now();
    const target = now + 45_000;
    persistRetryAt(OTP_RETRY_STORAGE_KEYS.reset_pin, target, storageMock);
    expect(store.get(OTP_RETRY_STORAGE_KEYS.reset_pin)).toBe(String(target));

    const restored = readStoredRetryAt(
      OTP_RETRY_STORAGE_KEYS.reset_pin,
      storageMock,
      now,
    );
    expect(restored).toBe(target);
    expect(computeRemainingSeconds(restored, now)).toBe(45);

    // Once time reaches or passes target, remaining is 0 and key is removed
    expect(computeRemainingSeconds(restored, target)).toBe(0);
    expect(
      readStoredRetryAt(OTP_RETRY_STORAGE_KEYS.reset_pin, storageMock, target),
    ).toBeNull();
    expect(store.has(OTP_RETRY_STORAGE_KEYS.reset_pin)).toBe(false);
  });

  it("resolves targetMs from retryAt ISO or fallback seconds", () => {
    const now = Date.UTC(2026, 10, 20, 10, 0, 0);
    const isoTarget = new Date(now + 120_000).toISOString();

    expect(resolveRetryTargetMs({ retryAt: isoTarget }, now)).toBe(
      now + 120_000,
    );
    expect(resolveRetryTargetMs({ retryAfterSeconds: 42 }, now)).toBe(
      now + 42_000,
    );
    expect(resolveRetryTargetMs({ cooldownSeconds: 60 }, now)).toBe(
      now + 60_000,
    );
  });
});
