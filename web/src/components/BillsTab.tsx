import { useCallback, useEffect, useState } from "react";
import { useFinancialData } from "../context/FinancialDataContext";
import { ApiError, fetchManagedWallets } from "../lib/api";
import type { WebTransactionWallet } from "../types/chat";
import { DebtsSubTab } from "./DebtsSubTab";
import { RecurringBillsSubTab } from "./RecurringBillsSubTab";

export type BillsSubTabKey = "bills" | "debts";

interface BillsTabProps {
  token: string;
  onUnauthorized: () => void;
  initialSubTab?: BillsSubTabKey;
  initialPayDebtId?: string | null;
  urgentDebtCount?: number;
  onConsumedPayIntent?: () => void;
  onRemindersChanged?: () => void;
}

export function BillsTab({
  token,
  onUnauthorized,
  initialSubTab = "bills",
  initialPayDebtId,
  urgentDebtCount = 0,
  onConsumedPayIntent,
  onRemindersChanged,
}: BillsTabProps) {
  const { dataVersion } = useFinancialData();
  const [subTab, setSubTab] = useState<BillsSubTabKey>(initialSubTab);
  const [wallets, setWallets] = useState<WebTransactionWallet[]>([]);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  const loadWallets = useCallback(async () => {
    try {
      const res = await fetchManagedWallets(token, onUnauthorized, false);
      setWallets(
        res.wallets
          .filter((w) => !w.isArchived)
          .map((w) => ({
            id: w.id,
            name: w.name,
            balance: w.currentBalance,
            isEmergencyFund: w.isEmergencyFund,
            lastReconciledAt: w.lastReconciledAt,
            isDefault: w.isDefault,
          })),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      // Ignore transient wallet preload failure; sub-tabs handle empty wallet list gracefully
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void loadWallets();
  }, [loadWallets, dataVersion]);

  return (
    <div className="animate-view-enter relative flex min-h-0 flex-1 flex-col bg-[#F7F9FC] dark:bg-[#0B1120]">
      <header className="shrink-0 bg-[#F7F9FC] px-4 pb-3 pt-4 dark:bg-[#0B1120]">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
            Tagihan
          </h1>
        </div>

        <div
          role="tablist"
          aria-label="Sub-menu tagihan dan pinjaman"
          className="mt-3 grid grid-cols-2 gap-1 rounded-2xl border border-slate-200/80 bg-white/80 p-1 dark:border-slate-800 dark:bg-slate-900/80"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "bills"}
            onClick={() => setSubTab("bills")}
            className={`min-h-[38px] cursor-pointer touch-manipulation rounded-xl py-1.5 text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              subTab === "bills"
                ? "bg-emerald-600 text-white shadow-sm dark:bg-emerald-500 dark:text-slate-950"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            }`}
          >
            Tagihan
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "debts"}
            onClick={() => setSubTab("debts")}
            className={`relative flex min-h-[38px] cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              subTab === "debts"
                ? "bg-emerald-600 text-white shadow-sm dark:bg-emerald-500 dark:text-slate-950"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            }`}
          >
            <span>Pinjaman</span>
            {urgentDebtCount > 0 && (
              <span
                className={`flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums ${
                  subTab === "debts"
                    ? "bg-white/25 text-white dark:bg-slate-950/20 dark:text-slate-950"
                    : "bg-rose-600 text-white"
                }`}
                aria-label={`${urgentDebtCount} pinjaman butuh perhatian`}
              >
                {urgentDebtCount}
              </span>
            )}
          </button>
        </div>
      </header>

      {subTab === "debts" ? (
        <DebtsSubTab
          token={token}
          wallets={wallets}
          onUnauthorized={onUnauthorized}
          initialPayDebtId={initialPayDebtId}
          onConsumedInitialPayDebtId={onConsumedPayIntent}
          onRemindersChanged={onRemindersChanged}
        />
      ) : (
        <RecurringBillsSubTab
          token={token}
          wallets={wallets}
          onUnauthorized={onUnauthorized}
        />
      )}
    </div>
  );
}
