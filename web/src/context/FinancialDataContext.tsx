import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ApiError,
  fetchSyncState,
  type SyncStateResponse,
} from "../lib/api/client";
import {
  persistHideBalance,
  readInitialHideBalance,
} from "../lib/privacyStorage";

const FOREGROUND_SYNC_THROTTLE_MS = 5_000;
const SYNC_POLL_INTERVAL_MS = 5_000;
const SYNC_WAKE_COOLDOWN_MS = 1_200;
const SYNC_MAX_BACKOFF_MS = 30_000;
const SYNC_BROADCAST_CHANNEL = "monetra-sync-v1";

export type SyncDomainScope = "all" | "finance" | "chat" | "settings";

interface FinancialDataContextValue {
  dataVersion: number;
  financeVersion?: number;
  chatVersion?: number;
  settingsVersion?: number;
  isBackgroundRefreshing?: boolean;
  notifyDataChanged: (scope?: SyncDomainScope) => void;
  isBalanceHidden: boolean;
  toggleBalanceHidden: () => void;
}

interface BroadcastSyncMessage {
  type: "data-changed";
  scope: SyncDomainScope;
  ts: number;
}

const FinancialDataContext = createContext<FinancialDataContextValue | null>(
  null,
);

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

export function FinancialDataProvider({
  children,
  authToken,
  onUnauthorized,
}: {
  children: ReactNode;
  authToken?: string | null;
  onUnauthorized?: () => void;
}) {
  const [dataVersion, setDataVersion] = useState(0);
  const [financeVersion, setFinanceVersion] = useState(0);
  const [chatVersion, setChatVersion] = useState(0);
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [isBackgroundRefreshing, setIsBackgroundRefreshing] = useState(false);
  const [isBalanceHidden, setIsBalanceHidden] = useState<boolean>(
    readInitialHideBalance,
  );

  const lastForegroundSyncRef = useRef<number>(0);
  const lastWakeCheckAtRef = useRef<number>(0);
  const baselineRef = useRef<SyncStateResponse | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const pendingFollowUpRef = useRef<boolean>(false);
  const pendingBaselineOnlyRef = useRef<boolean>(false);
  const stoppedRef = useRef<boolean>(false);
  const failureCountRef = useRef<number>(0);
  const syncSeqRef = useRef<number>(0);
  const latestAppliedSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const broadcastRef = useRef<BroadcastChannel | null>(null);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;
  const authTokenRef = useRef(authToken);
  authTokenRef.current = authToken;

  const applyVersionBump = useCallback(
    (scope: SyncDomainScope, shouldBroadcast: boolean) => {
      if (scope === "all" || scope === "finance") {
        setFinanceVersion((prev) => prev + 1);
      }
      if (scope === "all" || scope === "chat") {
        setChatVersion((prev) => prev + 1);
      }
      if (scope === "all" || scope === "settings") {
        setSettingsVersion((prev) => prev + 1);
      }
      if (scope !== "chat") {
        setDataVersion((prev) => prev + 1);
      }
      if (shouldBroadcast && broadcastRef.current) {
        try {
          const msg: BroadcastSyncMessage = {
            type: "data-changed",
            scope,
            ts: Date.now(),
          };
          broadcastRef.current.postMessage(msg);
        } catch {
          // Ignore BroadcastChannel serialization/closure errors
        }
      }
    },
    [],
  );

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const canPollNow = useCallback((): boolean => {
    if (!authTokenRef.current || stoppedRef.current) return false;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return false;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return false;
    }
    return true;
  }, []);

  const scheduleNextPollRef = useRef<((delayMs?: number) => void) | null>(null);

  const runSyncCheck = useCallback(
    async (options?: { baselineOnly?: boolean; bypassCooldown?: boolean }) => {
      const token = authTokenRef.current;
      if (!token || stoppedRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return;
      }

      if (inFlightRef.current) {
        pendingFollowUpRef.current = true;
        if (options?.baselineOnly) {
          pendingBaselineOnlyRef.current = true;
        }
        return;
      }

      clearPollTimer();
      inFlightRef.current = true;
      setIsBackgroundRefreshing(true);

      const seq = ++syncSeqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const baselineOnly = Boolean(options?.baselineOnly);

      try {
        const nextState = await fetchSyncState(
          token,
          () => {
            stoppedRef.current = true;
            clearPollTimer();
            onUnauthorizedRef.current?.();
          },
          controller.signal,
        );

        // Discard out-of-order or aborted/logged-out responses
        if (
          controller.signal.aborted ||
          stoppedRef.current ||
          seq < latestAppliedSeqRef.current ||
          authTokenRef.current !== token
        ) {
          return;
        }
        latestAppliedSeqRef.current = seq;
        failureCountRef.current = 0;

        const prev = baselineRef.current;
        baselineRef.current = nextState;

        if (prev && !baselineOnly) {
          const financeChanged = nextState.financeVersion !== prev.financeVersion;
          const chatChanged = nextState.chatVersion !== prev.chatVersion;
          const settingsChanged = nextState.settingsVersion !== prev.settingsVersion;

          if (financeChanged) {
            setFinanceVersion((v) => v + 1);
          }
          if (chatChanged) {
            setChatVersion((v) => v + 1);
          }
          if (settingsChanged) {
            setSettingsVersion((v) => v + 1);
          }
          if (financeChanged || settingsChanged) {
            setDataVersion((v) => v + 1);
          }
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          isAbortError(err) ||
          stoppedRef.current ||
          seq < latestAppliedSeqRef.current
        ) {
          return;
        }
        if (err instanceof ApiError && err.status === 401) {
          stoppedRef.current = true;
          clearPollTimer();
          return;
        }
        failureCountRef.current += 1;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        inFlightRef.current = false;
        setIsBackgroundRefreshing(false);

        if (!stoppedRef.current && canPollNow()) {
          if (pendingFollowUpRef.current) {
            const followUpBaselineOnly = pendingBaselineOnlyRef.current;
            pendingFollowUpRef.current = false;
            pendingBaselineOnlyRef.current = false;
            void runSyncCheck({ baselineOnly: followUpBaselineOnly });
          } else {
            const backoffDelay =
              failureCountRef.current === 0
                ? SYNC_POLL_INTERVAL_MS
                : Math.min(
                    SYNC_MAX_BACKOFF_MS,
                    SYNC_POLL_INTERVAL_MS * 2 ** failureCountRef.current,
                  );
            scheduleNextPollRef.current?.(backoffDelay);
          }
        }
      }
    },
    [canPollNow, clearPollTimer],
  );

  const scheduleNextPoll = useCallback(
    (delayMs: number = SYNC_POLL_INTERVAL_MS) => {
      clearPollTimer();
      if (!canPollNow()) return;
      pollTimerRef.current = window.setTimeout(() => {
        pollTimerRef.current = null;
        void runSyncCheck();
      }, delayMs);
    },
    [canPollNow, clearPollTimer, runSyncCheck],
  );
  scheduleNextPollRef.current = scheduleNextPoll;

  const notifyDataChanged = useCallback(
    (scope: SyncDomainScope = "all") => {
      applyVersionBump(scope, true);
      if (authTokenRef.current && !stoppedRef.current && canPollNow()) {
        // Refresh server fingerprint baseline so local mutation doesn't trigger a duplicate reload
        void runSyncCheck({ baselineOnly: true });
      }
    },
    [applyVersionBump, canPollNow, runSyncCheck],
  );

  // Cross-tab BroadcastChannel sync for instant updates on the same browser
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(SYNC_BROADCAST_CHANNEL);
    broadcastRef.current = channel;

    const handleMessage = (event: MessageEvent<BroadcastSyncMessage>) => {
      const payload = event.data;
      if (!payload || payload.type !== "data-changed") return;
      applyVersionBump(payload.scope || "all", false);
      if (authTokenRef.current && !stoppedRef.current && canPollNow()) {
        void runSyncCheck({ baselineOnly: true });
      }
    };

    channel.addEventListener("message", handleMessage);
    return () => {
      channel.removeEventListener("message", handleMessage);
      channel.close();
      if (broadcastRef.current === channel) {
        broadcastRef.current = null;
      }
    };
  }, [applyVersionBump, canPollNow, runSyncCheck]);

  // Lifecycle-aware polling + coalesced wake-up (or standalone foreground throttle when authToken is absent)
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    if (!authToken) {
      // Standalone mode (used by unit tests without authToken): preserve existing throttled foreground bump
      const triggerForegroundSync = () => {
        const now = Date.now();
        if (now - lastForegroundSyncRef.current < FOREGROUND_SYNC_THROTTLE_MS) {
          return;
        }
        lastForegroundSyncRef.current = now;
        notifyDataChanged();
      };

      const handleVisibilityChange = () => {
        if (document.visibilityState === "visible") {
          triggerForegroundSync();
        }
      };

      const handleWindowFocus = () => {
        triggerForegroundSync();
      };

      document.addEventListener("visibilitychange", handleVisibilityChange);
      window.addEventListener("focus", handleWindowFocus);
      return () => {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener("focus", handleWindowFocus);
      };
    }

    stoppedRef.current = false;
    baselineRef.current = null;
    failureCountRef.current = 0;
    pendingFollowUpRef.current = false;
    pendingBaselineOnlyRef.current = false;
    latestAppliedSeqRef.current = syncSeqRef.current;

    const triggerWakeSync = (resetBackoff: boolean = false) => {
      if (stoppedRef.current) return;
      if (resetBackoff) {
        failureCountRef.current = 0;
      }
      const now = Date.now();
      if (now - lastWakeCheckAtRef.current < SYNC_WAKE_COOLDOWN_MS) {
        return;
      }
      lastWakeCheckAtRef.current = now;
      if (canPollNow()) {
        void runSyncCheck();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerWakeSync(false);
      } else {
        clearPollTimer();
        abortRef.current?.abort();
      }
    };

    const handleWindowFocus = () => {
      triggerWakeSync(false);
    };

    const handleOnline = () => {
      triggerWakeSync(true);
    };

    const handleOffline = () => {
      clearPollTimer();
      abortRef.current?.abort();
    };

    // Initial baseline capture on authenticated mount
    if (canPollNow()) {
      void runSyncCheck({ baselineOnly: true });
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      stoppedRef.current = true;
      clearPollTimer();
      abortRef.current?.abort();
      abortRef.current = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [authToken, canPollNow, clearPollTimer, notifyDataChanged, runSyncCheck]);

  const toggleBalanceHidden = useCallback(() => {
    setIsBalanceHidden((prev) => {
      const next = !prev;
      persistHideBalance(next);
      return next;
    });
  }, []);

  return (
    <FinancialDataContext.Provider
      value={{
        dataVersion,
        financeVersion,
        chatVersion,
        settingsVersion,
        isBackgroundRefreshing,
        notifyDataChanged,
        isBalanceHidden,
        toggleBalanceHidden,
      }}
    >
      {children}
    </FinancialDataContext.Provider>
  );
}

export function useFinancialData(): FinancialDataContextValue {
  const ctx = useContext(FinancialDataContext);
  if (!ctx) {
    throw new Error(
      "useFinancialData must be used inside FinancialDataProvider",
    );
  }
  return ctx;
}

export function useOptionalFinancialData(): FinancialDataContextValue | null {
  return useContext(FinancialDataContext);
}
