import { useCallback, useEffect, useState } from "react";
import {
  computeRemainingSeconds,
  formatCountdownClock,
  formatCountdownHuman,
  persistRetryAt,
  readStoredRetryAt,
  resolveRetryTargetMs,
} from "../lib/countdownUtils";

export function useRealTimeCountdown(
  storageKey: string,
  onExpire?: () => void,
) {
  const [targetMs, setTargetMs] = useState<number | null>(() =>
    readStoredRetryAt(storageKey),
  );
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() =>
    computeRemainingSeconds(readStoredRetryAt(storageKey)),
  );

  const syncNow = useCallback(
    (activeTarget: number | null) => {
      if (!activeTarget) {
        setRemainingSeconds(0);
        return;
      }
      const next = computeRemainingSeconds(activeTarget);
      setRemainingSeconds(next);
      if (next <= 0) {
        setTargetMs(null);
        persistRetryAt(storageKey, null);
        onExpire?.();
      }
    },
    [storageKey, onExpire],
  );

  useEffect(() => {
    if (!targetMs) return;
    syncNow(targetMs);

    const intervalId = window.setInterval(() => {
      syncNow(targetMs);
    }, 250);

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        syncNow(targetMs);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [targetMs, syncNow]);

  const startFromServer = useCallback(
    (meta: {
      retryAt?: string;
      retryAfterSeconds?: number;
      cooldownSeconds?: number;
    }) => {
      const nextTarget = resolveRetryTargetMs(meta);
      if (!nextTarget) return;
      persistRetryAt(storageKey, nextTarget);
      setTargetMs(nextTarget);
      setRemainingSeconds(computeRemainingSeconds(nextTarget));
    },
    [storageKey],
  );

  const clear = useCallback(() => {
    persistRetryAt(storageKey, null);
    setTargetMs(null);
    setRemainingSeconds(0);
  }, [storageKey]);

  return {
    remainingSeconds,
    isActive: remainingSeconds > 0,
    clockLabel: formatCountdownClock(remainingSeconds),
    humanLabel: formatCountdownHuman(remainingSeconds),
    startFromServer,
    clear,
  };
}
