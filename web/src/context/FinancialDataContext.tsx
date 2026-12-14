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
  persistHideBalance,
  readInitialHideBalance,
} from "../lib/privacyStorage";

const FOREGROUND_SYNC_THROTTLE_MS = 5_000;

interface FinancialDataContextValue {
  dataVersion: number;
  notifyDataChanged: () => void;
  isBalanceHidden: boolean;
  toggleBalanceHidden: () => void;
}

const FinancialDataContext = createContext<FinancialDataContextValue | null>(
  null,
);

export function FinancialDataProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [dataVersion, setDataVersion] = useState(0);
  const [isBalanceHidden, setIsBalanceHidden] = useState<boolean>(
    readInitialHideBalance,
  );
  const lastForegroundSyncRef = useRef<number>(0);

  const notifyDataChanged = useCallback(() => {
    setDataVersion((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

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
  }, [notifyDataChanged]);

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
