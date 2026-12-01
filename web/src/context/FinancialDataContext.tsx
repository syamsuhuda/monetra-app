import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import {
  persistHideBalance,
  readInitialHideBalance,
} from "../lib/privacyStorage";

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

  const notifyDataChanged = useCallback(() => {
    setDataVersion((prev) => prev + 1);
  }, []);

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
