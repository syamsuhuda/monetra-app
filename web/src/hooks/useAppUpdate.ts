import { useCallback, useEffect, useRef, useState } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";

export const UPDATE_RELOAD_GUARD_KEY = "monetra_app_update_reload_guard";
export const DEFAULT_CHECK_THROTTLE_MS = 45_000;
export const DEFAULT_POLL_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_CONTROLLER_CHANGE_FALLBACK_MS = 3_500;
export const DEFAULT_RELOAD_GUARD_WINDOW_MS = 15_000;
export const DEFAULT_VERSION_FETCH_TIMEOUT_MS = 8_000;

interface ReloadGuardRecord {
  buildId: string;
  ts: number;
}

export interface UseAppUpdateOptions {
  currentBuildId?: string;
  throttleMs?: number;
  pollIntervalMs?: number;
  controllerChangeFallbackMs?: number;
  reloadGuardWindowMs?: number;
  versionFetchTimeoutMs?: number;
  onReload?: () => void;
}

export interface UseAppUpdateResult {
  hasUpdate: boolean;
  isModalOpen: boolean;
  isUpdating: boolean;
  remoteBuildId: string | null;
  checkForUpdate: (options?: { force?: boolean }) => Promise<void>;
  applyUpdate: () => Promise<void>;
  dismissTemporarily: () => void;
}

function getDefaultBuildId(): string {
  try {
    return typeof __APP_BUILD_ID__ === "string" ? __APP_BUILD_ID__ : "";
  } catch {
    return "";
  }
}

function readReloadGuard(): ReloadGuardRecord | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(UPDATE_RELOAD_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ReloadGuardRecord>;
    if (typeof parsed.buildId === "string" && typeof parsed.ts === "number") {
      return { buildId: parsed.buildId, ts: parsed.ts };
    }
    return null;
  } catch {
    return null;
  }
}

function writeReloadGuard(record: ReloadGuardRecord): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return;
    window.sessionStorage.setItem(
      UPDATE_RELOAD_GUARD_KEY,
      JSON.stringify(record),
    );
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

function canReloadWithGuard(
  targetBuildId: string,
  now: number,
  windowMs: number,
): boolean {
  const previous = readReloadGuard();
  if (!previous) return true;
  const elapsed = now - previous.ts;
  if (elapsed < 0 || elapsed >= windowMs) return true;
  if (
    previous.buildId === targetBuildId ||
    targetBuildId === "sw-update" ||
    previous.buildId === "sw-update"
  ) {
    return false;
  }
  return true;
}

async function clearAppCachesSafely(): Promise<void> {
  try {
    if (typeof window === "undefined" || !("caches" in window)) return;
    const keys = await window.caches.keys();
    await Promise.all(
      keys
        .filter(
          (key) =>
            key.startsWith("workbox-") || key.toLowerCase().includes("monetra"),
        )
        .map((key) => window.caches.delete(key)),
    );
  } catch {
    // Ignore cache cleanup errors
  }
}

function createTimeoutSignal(timeoutMs: number): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController !== "undefined") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer),
    };
  }
  return { cleanup: () => {} };
}

export function useAppUpdate(
  options: UseAppUpdateOptions = {},
): UseAppUpdateResult {
  const currentBuildId = options.currentBuildId ?? getDefaultBuildId();
  const throttleMs = options.throttleMs ?? DEFAULT_CHECK_THROTTLE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const controllerChangeFallbackMs =
    options.controllerChangeFallbackMs ?? DEFAULT_CONTROLLER_CHANGE_FALLBACK_MS;
  const reloadGuardWindowMs =
    options.reloadGuardWindowMs ?? DEFAULT_RELOAD_GUARD_WINDOW_MS;
  const versionFetchTimeoutMs =
    options.versionFetchTimeoutMs ?? DEFAULT_VERSION_FETCH_TIMEOUT_MS;

  const onReloadRef = useRef<() => void>(
    options.onReload ??
      (() => {
        if (typeof window !== "undefined") {
          window.location.reload();
        }
      }),
  );
  onReloadRef.current =
    options.onReload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });

  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const remoteBuildIdRef = useRef<string | null>(null);
  const lastCheckAtRef = useRef<number>(0);
  const inFlightCheckRef = useRef<Promise<void> | null>(null);
  const isUpdatingRef = useRef<boolean>(false);
  const hasReloadedRef = useRef<boolean>(false);
  const wasBackgroundedRef = useRef<boolean>(false);
  const fallbackReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const hadControllerOnMountRef = useRef<boolean>(
    typeof navigator !== "undefined" &&
      "serviceWorker" in navigator &&
      Boolean(navigator.serviceWorker?.controller),
  );

  const [versionMismatch, setVersionMismatch] = useState<boolean>(false);
  const [remoteBuildId, setRemoteBuildId] = useState<string | null>(null);
  const [isDismissedTemporarily, setIsDismissedTemporarily] =
    useState<boolean>(false);
  const [isUpdating, setIsUpdating] = useState<boolean>(false);

  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (registration) {
        registrationRef.current = registration;
      }
    },
    onRegisterError() {
      // Ignore SW registration failure (e.g., private browsing or restricted WebView)
    },
  });

  const hasUpdate = needRefresh || versionMismatch;
  const isModalOpen = hasUpdate && !isDismissedTemporarily;

  const clearFallbackTimer = useCallback(() => {
    if (fallbackReloadTimerRef.current !== null) {
      clearTimeout(fallbackReloadTimerRef.current);
      fallbackReloadTimerRef.current = null;
    }
  }, []);

  const triggerReloadOnce = useCallback(
    (explicitTargetBuildId?: string): boolean => {
      if (hasReloadedRef.current) return false;
      const targetId =
        explicitTargetBuildId ?? remoteBuildIdRef.current ?? "sw-update";
      const now = Date.now();
      if (!canReloadWithGuard(targetId, now, reloadGuardWindowMs)) {
        clearFallbackTimer();
        isUpdatingRef.current = false;
        setIsUpdating(false);
        return false;
      }
      hasReloadedRef.current = true;
      clearFallbackTimer();
      writeReloadGuard({ buildId: targetId, ts: now });
      onReloadRef.current();
      return true;
    },
    [clearFallbackTimer, reloadGuardWindowMs],
  );

  const checkForUpdate = useCallback(
    async (checkOptions?: { force?: boolean }): Promise<void> => {
      if (typeof window === "undefined") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return;
      }

      if (inFlightCheckRef.current) {
        return inFlightCheckRef.current;
      }

      const now = Date.now();
      if (
        !checkOptions?.force &&
        lastCheckAtRef.current > 0 &&
        now - lastCheckAtRef.current < throttleMs
      ) {
        return;
      }

      lastCheckAtRef.current = now;

      const task = (async () => {
        const { signal, cleanup } = createTimeoutSignal(versionFetchTimeoutMs);
        try {
          if (typeof fetch === "function") {
            const response = await fetch(`/version.json?t=${Date.now()}`, {
              method: "GET",
              cache: "no-store",
              headers: { Accept: "application/json" },
              signal,
            });
            if (response.ok) {
              const data = (await response.json()) as { buildId?: unknown };
              const fetchedBuildId =
                typeof data?.buildId === "string" ? data.buildId.trim() : "";
              if (
                fetchedBuildId &&
                currentBuildId &&
                fetchedBuildId !== currentBuildId
              ) {
                remoteBuildIdRef.current = fetchedBuildId;
                setRemoteBuildId(fetchedBuildId);
                setVersionMismatch(true);
              }
            }
          }
        } catch {
          // Ignore offline, aborted, timeout, or non-JSON responses silently
        } finally {
          cleanup();
        }

        try {
          let reg = registrationRef.current;
          if (
            !reg &&
            typeof navigator !== "undefined" &&
            "serviceWorker" in navigator &&
            typeof navigator.serviceWorker?.getRegistration === "function"
          ) {
            reg = (await navigator.serviceWorker.getRegistration()) ?? null;
            if (reg) registrationRef.current = reg;
          }
          if (reg && typeof reg.update === "function") {
            await reg.update();
          }
        } catch {
          // Ignore transient SW update errors
        }
      })();

      inFlightCheckRef.current = task;
      try {
        await task;
      } finally {
        if (inFlightCheckRef.current === task) {
          inFlightCheckRef.current = null;
        }
      }
    },
    [currentBuildId, throttleMs, versionFetchTimeoutMs],
  );

  // Initial check on mount
  useEffect(() => {
    void checkForUpdate({ force: true });
  }, [checkForUpdate]);

  // Listen for SW controllerchange (multi-tab safe & ignores initial SW install)
  useEffect(() => {
    if (
      typeof navigator === "undefined" ||
      !("serviceWorker" in navigator) ||
      typeof navigator.serviceWorker?.addEventListener !== "function"
    ) {
      return;
    }

    const handleControllerChange = () => {
      if (!hadControllerOnMountRef.current) {
        hadControllerOnMountRef.current = true;
        return;
      }
      triggerReloadOnce();
    };

    navigator.serviceWorker.addEventListener(
      "controllerchange",
      handleControllerChange,
    );
    return () => {
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        handleControllerChange,
      );
    };
  }, [triggerReloadOnce]);

  // Active triggers: visibilitychange, focus/blur, online, periodic poll, vite:preloadError
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        wasBackgroundedRef.current = true;
        return;
      }
      if (document.visibilityState === "visible") {
        wasBackgroundedRef.current = false;
        setIsDismissedTemporarily(false);
        void checkForUpdate();
      }
    };

    const handleBlur = () => {
      wasBackgroundedRef.current = true;
    };

    const handleFocus = () => {
      if (wasBackgroundedRef.current) {
        wasBackgroundedRef.current = false;
        setIsDismissedTemporarily(false);
      }
      void checkForUpdate();
    };

    const handleOnline = () => {
      void checkForUpdate();
    };

    const handlePreloadError = (event: Event) => {
      if (typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      setVersionMismatch(true);
      setIsDismissedTemporarily(false);
      void checkForUpdate({ force: true });
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);
    window.addEventListener("vite:preloadError", handlePreloadError);

    const intervalId =
      pollIntervalMs > 0
        ? setInterval(() => {
            if (document.visibilityState === "visible") {
              void checkForUpdate();
            }
          }, pollIntervalMs)
        : null;

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("vite:preloadError", handlePreloadError);
      if (intervalId !== null) {
        clearInterval(intervalId);
      }
    };
  }, [checkForUpdate, pollIntervalMs]);

  useEffect(() => {
    return () => {
      clearFallbackTimer();
    };
  }, [clearFallbackTimer]);

  const dismissTemporarily = useCallback(() => {
    if (isUpdatingRef.current) return;
    setIsDismissedTemporarily(true);
  }, []);

  const applyUpdate = useCallback(async (): Promise<void> => {
    if (isUpdatingRef.current) return;
    isUpdatingRef.current = true;
    setIsUpdating(true);

    const targetId = remoteBuildIdRef.current ?? "sw-update";

    const armFallbackReload = () => {
      clearFallbackTimer();
      fallbackReloadTimerRef.current = setTimeout(() => {
        triggerReloadOnce(targetId);
      }, controllerChangeFallbackMs);
    };

    try {
      let reg = registrationRef.current;
      if (
        !reg &&
        typeof navigator !== "undefined" &&
        "serviceWorker" in navigator &&
        typeof navigator.serviceWorker?.getRegistration === "function"
      ) {
        reg = (await navigator.serviceWorker.getRegistration()) ?? null;
        if (reg) registrationRef.current = reg;
      }

      if (!needRefresh && reg && !reg.waiting && typeof reg.update === "function") {
        try {
          await reg.update();
        } catch {
          // Proceed with fallback reload below
        }
      }

      const hasWaitingSw = Boolean(needRefresh || reg?.waiting);
      if (hasWaitingSw) {
        armFallbackReload();
        try {
          await updateServiceWorker(true);
        } catch {
          // Fall back to direct SKIP_WAITING message below
        }
        if (reg?.waiting && typeof reg.waiting.postMessage === "function") {
          try {
            reg.waiting.postMessage({ type: "SKIP_WAITING" });
          } catch {
            // Ignore postMessage failure; fallback timer will reload
          }
        }
        return;
      }

      // Non-SW mode or no waiting worker: clear precache if present and reload cleanly once
      await clearAppCachesSafely();
      triggerReloadOnce(targetId);
    } catch {
      triggerReloadOnce(targetId);
    }
  }, [
    clearFallbackTimer,
    controllerChangeFallbackMs,
    needRefresh,
    triggerReloadOnce,
    updateServiceWorker,
  ]);

  return {
    hasUpdate,
    isModalOpen,
    isUpdating,
    remoteBuildId,
    checkForUpdate,
    applyUpdate,
    dismissTemporarily,
  };
}
