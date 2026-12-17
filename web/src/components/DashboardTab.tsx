import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDownRight,
  ArrowUpRight,
  Calendar,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Flame,
  HandCoins,
  Loader2,
  PiggyBank,
  Plus,
  Scale,
  Settings,
  Star,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { EXPENSE_CATEGORIES } from "../constants/categories";
import { useFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  deleteBudget,
  fetchDashboard,
  fetchDashboardAnalytics,
  fetchManagedWallets,
  toFriendlyErrorMessage,
  upsertBudget,
} from "../lib/api";
import { formatPercentId, formatRupiah } from "../lib/currency";
import type {
  DashboardAnalyticsResponse,
  DashboardBudgetItem,
  DashboardTrendMode,
  WebDashboardResponse,
} from "../types/chat";
import { AuditReconcileSheet } from "./audit/AuditReconcileSheet";
import { BreakdownDonutChart } from "./dashboard/BreakdownDonutChart";
import { CashflowBarChart } from "./dashboard/CashflowBarChart";
import { EmergencyFundCard } from "./dashboard/EmergencyFundCard";
import { SafeToSpendCard } from "./dashboard/SafeToSpendCard";
import { ExportCsvSheet } from "./ExportCsvSheet";
import { PeriodPickerSheet } from "./PeriodPickerSheet";
import { WalletManagerSheet } from "./WalletManager";
import { computeWalletFreshness } from "../utils/freshness";

export interface DashboardTabProps {
  token: string;
  onUnauthorized: () => void;
  onGoToChatWithPrompt: (prompt: string) => void;
  onGoToDebts?: (debtId?: string) => void;
  onGoToHistory?: () => void;
  onOpenSettings?: () => void;
  onOpenExport?: () => void;
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MONTH_FULL_ID = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
];
const MONTH_SHORT_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

function getCurrentWibMonth(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}`;
}

function shiftMonth(month: string, delta: number): string {
  const [yStr, mStr] = month.split("-");
  const d = new Date(
    Date.UTC(Number.parseInt(yStr, 10), Number.parseInt(mStr, 10) - 1 + delta, 1),
  );
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function formatMonthLabel(month: string): string {
  const [yStr, mStr] = month.split("-");
  const mIdx = Number.parseInt(mStr, 10) - 1;
  return `${MONTH_FULL_ID[mIdx] ?? mStr} ${yStr}`;
}

function formatDueDateShort(ymd: string): string {
  const parts = ymd.split("-");
  if (parts.length !== 3) return ymd;
  const day = Number.parseInt(parts[2], 10);
  const mIdx = Number.parseInt(parts[1], 10) - 1;
  return `${day} ${MONTH_SHORT_ID[mIdx] ?? parts[1]} ${parts[0]}`;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || /aborted/i.test(err.message))
  );
}

export function DashboardTab({
  token,
  onUnauthorized,
  onGoToChatWithPrompt,
  onGoToDebts,
  onGoToHistory,
  onOpenSettings,
  onOpenExport,
}: DashboardTabProps) {
  const {
    dataVersion,
    notifyDataChanged,
    isBalanceHidden,
    toggleBalanceHidden,
  } = useFinancialData();
  const currentWibMonth = getCurrentWibMonth();

  const [month, setMonth] = useState<string>(() => currentWibMonth);
  const [trendMode, setTrendMode] = useState<DashboardTrendMode>("6m");
  const [analyticsTab, setAnalyticsTab] = useState<"trend" | "expense" | "wallet">("trend");
  const [isPickerOpen, setIsPickerOpen] = useState<boolean>(false);
  const [isAuditSheetOpen, setIsAuditSheetOpen] = useState<boolean>(false);
  const [isWalletManagerOpen, setIsWalletManagerOpen] = useState<boolean>(false);
  const [isLocalExportOpen, setIsLocalExportOpen] = useState<boolean>(false);
  const [defaultWalletId, setDefaultWalletId] = useState<string | null>(null);
  const [showAllBudgets, setShowAllBudgets] = useState<boolean>(false);

  const [dataState, setDataState] = useState<{
    requestedMonth: string;
    value: WebDashboardResponse;
  } | null>(null);
  const [analyticsState, setAnalyticsState] = useState<{
    requestedMonth: string;
    value: DashboardAnalyticsResponse;
  } | null>(null);
  const [isLoadingDashboard, setIsLoadingDashboard] = useState<boolean>(true);
  const [isLoadingAnalytics, setIsLoadingAnalytics] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [budgetModal, setBudgetModal] = useState<{
    mode: "create" | "edit";
    existing?: DashboardBudgetItem;
  } | null>(null);

  const dashboardSeqRef = useRef(0);
  const analyticsSeqRef = useRef(0);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const analyticsAbortRef = useRef<AbortController | null>(null);

  const loadBaseDashboard = useCallback(async () => {
    dashboardAbortRef.current?.abort();
    const controller = new AbortController();
    dashboardAbortRef.current = controller;

    const seq = ++dashboardSeqRef.current;
    const requestedMonth = month;
    setIsLoadingDashboard(true);
    setErrorMsg(null);
    try {
      const res = await fetchDashboard(
        token,
        requestedMonth,
        onUnauthorized,
        controller.signal,
      );
      if (seq !== dashboardSeqRef.current) return;
      setDataState({ requestedMonth, value: res });
    } catch (err) {
      if (seq !== dashboardSeqRef.current || isAbortError(err)) return;
      if (err instanceof ApiError && err.status === 401) return;
      setErrorMsg(
        toFriendlyErrorMessage(err, "Ada gangguan sebentar, coba lagi ya."),
      );
    } finally {
      if (seq === dashboardSeqRef.current) {
        setIsLoadingDashboard(false);
      }
    }
  }, [token, month, onUnauthorized]);

  const loadAnalytics = useCallback(async () => {
    analyticsAbortRef.current?.abort();
    const controller = new AbortController();
    analyticsAbortRef.current = controller;

    const seq = ++analyticsSeqRef.current;
    const requestedMonth = month;
    setIsLoadingAnalytics(true);
    try {
      const res = await fetchDashboardAnalytics(
        token,
        { month: requestedMonth, trendMode },
        onUnauthorized,
        controller.signal,
      );
      if (seq !== analyticsSeqRef.current) return;
      setAnalyticsState({ requestedMonth, value: res });
    } catch (err) {
      if (seq !== analyticsSeqRef.current || isAbortError(err)) return;
      if (err instanceof ApiError && err.status === 401) return;
      // Only show error banner if base dashboard also didn't load
      setErrorMsg((prev) =>
        prev ??
        toFriendlyErrorMessage(err, "Ada gangguan sebentar memuat grafik."),
      );
    } finally {
      if (seq === analyticsSeqRef.current) {
        setIsLoadingAnalytics(false);
      }
    }
  }, [token, month, trendMode, onUnauthorized]);

  useEffect(() => {
    void loadBaseDashboard();
    return () => {
      dashboardAbortRef.current?.abort();
    };
  }, [loadBaseDashboard, dataVersion]);

  useEffect(() => {
    void loadAnalytics();
    return () => {
      analyticsAbortRef.current?.abort();
    };
  }, [loadAnalytics, dataVersion]);

  useEffect(() => {
    let active = true;
    fetchManagedWallets(token, onUnauthorized, false)
      .then((res) => {
        if (active) setDefaultWalletId(res.defaultWalletId);
      })
      .catch(() => {
        // Non-blocking fallback when wallets endpoint is not mocked in unit tests
      });
    return () => {
      active = false;
    };
  }, [token, onUnauthorized, dataVersion]);

  // Only consume responses belonging to the currently selected month to prevent cross-month stale mixing
  const data = dataState?.requestedMonth === month ? dataState.value : null;
  const analytics =
    analyticsState?.requestedMonth === month ? analyticsState.value : null;

  // Prefer server WIB today when available so client clock drift cannot lock or unlock future months
  const serverTodayWib = analyticsState?.value.safeToSpend?.todayWib;
  const effectiveCurrentWibMonth =
    serverTodayWib && /^\d{4}-\d{2}-\d{2}$/.test(serverTodayWib)
      ? serverTodayWib.slice(0, 7)
      : currentWibMonth;

  const canGoNextMonth = month < effectiveCurrentWibMonth;
  const mask = (value: string) => (isBalanceHidden ? "•••••••" : value);

  const kpis = analytics?.kpis ?? null;
  const displayTotalBalance = kpis?.totalBalance ?? data?.totalBalance ?? 0;
  const displayIncome = kpis?.monthlyIncome ?? data?.cashflow.totalIncome ?? 0;
  const displayExpense =
    kpis?.monthlyExpense ?? data?.cashflow.totalExpense ?? 0;
  const displayNetCashflow = kpis?.netCashflow ?? displayIncome - displayExpense;
  const displayBurnRate = kpis?.dailyBurnRate ?? data?.dailyBurnRate ?? 0;
  const displayProjectedExpense = kpis?.projectedMonthlyExpense ?? null;

  const sortedBudgets = useMemo(() => {
    if (!data?.budgets) return [];
    return [...data.budgets].sort(
      (a, b) => b.percentage - a.percentage || b.spent - a.spent,
    );
  }, [data?.budgets]);

  const visibleBudgets = showAllBudgets
    ? sortedBudgets
    : sortedBudgets.slice(0, 3);

  const fallbackExpenseByCategory = useMemo(
    () => ({
      totalExpense: data?.cashflow.totalExpense ?? 0,
      items: (data?.categoryBreakdown ?? []).map((item) => ({
        categoryId: item.category.toLowerCase(),
        categoryName: item.category,
        amount: item.amount,
        percent: item.percentage,
        transactionCount: 1,
      })),
    }),
    [data],
  );

  const fallbackBalanceByWallet = useMemo(() => {
    const positiveWallets = (data?.wallets ?? []).filter((w) => w.balance > 0);
    const totalPos = positiveWallets.reduce((s, w) => s + w.balance, 0);
    return {
      totalPositiveBalance: totalPos,
      items: positiveWallets
        .sort((a, b) => b.balance - a.balance)
        .map((w) => ({
          walletId: w.id,
          walletName: w.name,
          balance: w.balance,
          percent:
            totalPos > 0 ? Math.round((w.balance / totalPos) * 1000) / 10 : 0,
        })),
    };
  }, [data]);

  const sortedWallets = useMemo(() => {
    if (!data?.wallets) return [];
    return [...data.wallets].sort((a, b) => {
      const aPos = a.balance > 0 ? 1 : 0;
      const bPos = b.balance > 0 ? 1 : 0;
      if (aPos !== bPos) return bPos - aPos;
      if (b.balance !== a.balance) return b.balance - a.balance;
      const aDef =
        Boolean(a.isDefault) || (defaultWalletId !== null && a.id === defaultWalletId)
          ? 1
          : 0;
      const bDef =
        Boolean(b.isDefault) || (defaultWalletId !== null && b.id === defaultWalletId)
          ? 1
          : 0;
      return bDef - aDef;
    });
  }, [data?.wallets, defaultWalletId]);

  const displayedWallets = sortedWallets.slice(0, 4);

  const isInitialLoading = isLoadingDashboard && !data && !analytics;
  const hasSafeToSpend = Boolean(analytics?.safeToSpend);

  return (
    <div className="animate-view-enter relative flex min-h-0 flex-1 flex-col bg-monetra-lightBg dark:bg-monetra-darkBg">
      {/* Clean Header: Title (left) | Period Pill + Mobile Settings (right) */}
      <header className="shrink-0 border-b border-monetra-lightBorder bg-monetra-lightBg px-4 py-3 sm:px-6 lg:px-8 dark:border-monetra-darkBorder dark:bg-monetra-darkBg">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3">
          <h1 className="truncate text-xl font-extrabold tracking-tight text-[#0F0F12] sm:text-2xl dark:text-[#FAFAFA]">
            Dashboard
          </h1>

          <div className="flex shrink-0 items-center gap-2">
            {/* Sleek Monochrome Period Selector Pill */}
            <div className="flex items-center gap-0.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
              <button
                type="button"
                aria-label="Bulan sebelumnya"
                onClick={() => setMonth((m) => shiftMonth(m, -1))}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] active:scale-95 dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setIsPickerOpen(true)}
                aria-label="Pilih bulan dan tahun"
                className="inline-flex min-h-[32px] min-w-[104px] touch-manipulation items-center justify-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold tabular-nums text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
              >
                <Calendar
                  className="h-3.5 w-3.5 shrink-0 text-[#52525B] dark:text-[#A1A1AA]"
                  aria-hidden="true"
                />
                <span className="truncate">{formatMonthLabel(month)}</span>
              </button>
              <button
                type="button"
                aria-label="Bulan berikutnya"
                disabled={!canGoNextMonth}
                onClick={() => {
                  if (canGoNextMonth) setMonth((m) => shiftMonth(m, 1));
                }}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Mobile-only Settings shortcut (Desktop uses Left Sidebar) */}
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                aria-label="Buka pengaturan"
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-95 lg:hidden dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
              >
                <Settings className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Scrollable Wide Responsive Workspace (extra bottom clearance for global FAB) */}
      <div className="flex-1 overflow-x-hidden overflow-y-auto px-4 pb-36 pt-4 sm:px-6 lg:px-8 lg:pb-24 lg:pt-6">
        <div className="mx-auto w-full max-w-6xl space-y-4">
          {errorMsg && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/45 dark:text-rose-200">
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="whitespace-pre-line break-words">{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  void loadBaseDashboard();
                  void loadAnalytics();
                }}
                className="shrink-0 font-bold underline"
              >
                Coba Lagi
              </button>
            </div>
          )}

          {isInitialLoading ? (
            <div className="space-y-5 lg:grid lg:grid-cols-12 lg:gap-5 lg:space-y-0">
              <div className="h-44 animate-pulse rounded-3xl bg-monetra-lightCard lg:col-span-7 dark:bg-monetra-darkCard" />
              <div className="h-44 animate-pulse rounded-3xl bg-monetra-lightCard lg:col-span-5 dark:bg-monetra-darkCard" />
              <div className="grid grid-cols-2 gap-3 lg:col-span-12 lg:grid-cols-4">
                <div className="h-24 animate-pulse rounded-2xl bg-monetra-lightCard dark:bg-monetra-darkCard" />
                <div className="h-24 animate-pulse rounded-2xl bg-monetra-lightCard dark:bg-monetra-darkCard" />
                <div className="hidden h-24 animate-pulse rounded-2xl bg-monetra-lightCard lg:block dark:bg-monetra-darkCard" />
                <div className="hidden h-24 animate-pulse rounded-2xl bg-monetra-lightCard lg:block dark:bg-monetra-darkCard" />
              </div>
              <div className="h-64 animate-pulse rounded-3xl bg-monetra-lightCard lg:col-span-7 dark:bg-monetra-darkCard" />
              <div className="h-64 animate-pulse rounded-3xl bg-monetra-lightCard lg:col-span-5 dark:bg-monetra-darkCard" />
            </div>
          ) : (
            (data || analytics) && (
              <div className="flex flex-col gap-4 lg:grid lg:grid-cols-12 lg:items-start lg:gap-5">
                {/* 1. Compact Open-Canvas Hero Balance + 3 Quick Actions (No Catat) */}
                <section
                  aria-label="Saldo Utama dan Aksi Cepat"
                  className="min-w-0 py-0.5 lg:col-span-12"
                >
                  <div className="lg:flex lg:items-end lg:justify-between lg:gap-8">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2 lg:justify-start lg:gap-3">
                        <span className="text-xs font-semibold tracking-wide text-[#52525B] dark:text-[#A1A1AA]">
                          Total Uang di Dompet
                        </span>
                        <button
                          type="button"
                          aria-label={
                            isBalanceHidden
                              ? "Tampilkan saldo"
                              : "Sembunyikan saldo"
                          }
                          onClick={toggleBalanceHidden}
                          className="flex h-9 w-9 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] active:scale-95 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                        >
                          {isBalanceHidden ? (
                            <EyeOff className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>

                      <div
                        className={`mt-1 text-4xl font-extrabold leading-none tracking-[-0.035em] tabular-nums sm:text-[44px] ${
                          !isBalanceHidden && displayTotalBalance < 0
                            ? "text-rose-700 dark:text-rose-400"
                            : "text-[#0F0F12] dark:text-[#FAFAFA]"
                        }`}
                      >
                        {mask(formatRupiah(displayTotalBalance))}
                      </div>
                    </div>

                    {/* Row of 3 Proportional Quick Actions (Dompet, Cocokkan, Ekspor) */}
                    <div
                      aria-label="Aksi cepat"
                      className="mt-4 grid grid-cols-3 gap-2 lg:mt-0 lg:w-[320px] lg:shrink-0"
                    >
                      <button
                        type="button"
                        data-testid="open-wallet-manager-btn"
                        onClick={() => setIsWalletManagerOpen(true)}
                        aria-label="Kelola dompet"
                        className="flex min-h-[44px] touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                      >
                        <Wallet className="h-4 w-4 shrink-0" strokeWidth={2} aria-hidden="true" />
                        <span className="truncate">Dompet</span>
                      </button>

                      <button
                        type="button"
                        data-testid="open-audit-reconcile-btn"
                        onClick={() => setIsAuditSheetOpen(true)}
                        aria-label="Cocokkan saldo"
                        className="flex min-h-[44px] touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                      >
                        <Scale className="h-4 w-4 shrink-0" strokeWidth={2} aria-hidden="true" />
                        <span className="truncate">Cocokkan</span>
                      </button>

                      <button
                        type="button"
                        data-testid="open-export-btn"
                        onClick={() => {
                          if (onOpenExport) {
                            onOpenExport();
                          } else {
                            setIsLocalExportOpen(true);
                          }
                        }}
                        aria-label="Ekspor laporan"
                        className="flex min-h-[44px] touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                      >
                        <Download className="h-4 w-4 shrink-0" strokeWidth={2} aria-hidden="true" />
                        <span className="truncate">Ekspor</span>
                      </button>
                    </div>
                  </div>

                  {/* Compact 3-Column Metric Strip (Bersih, Masuk, Keluar) */}
                  <div className="mt-4 grid grid-cols-3 gap-2 border-y border-monetra-lightBorder py-3 text-xs dark:border-monetra-darkBorder">
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                        Bersih
                      </div>
                      <div
                        className={`mt-0.5 truncate text-xs font-extrabold tabular-nums sm:text-sm ${
                          !isBalanceHidden &&
                          (data?.netWorth?.netWorth ?? displayTotalBalance) < 0
                            ? "text-rose-700 dark:text-rose-400"
                            : "text-[#0F0F12] dark:text-[#FAFAFA]"
                        }`}
                      >
                        {mask(
                          formatRupiah(
                            data?.netWorth?.netWorth ?? displayTotalBalance,
                          ),
                        )}
                      </div>
                    </div>

                    <div className="min-w-0 border-l border-monetra-lightBorder pl-2.5 dark:border-monetra-darkBorder">
                      <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                        Masuk
                      </div>
                      <div className="mt-0.5 truncate text-xs font-extrabold tabular-nums text-emerald-700 sm:text-sm dark:text-emerald-400">
                        {isBalanceHidden
                          ? "•••••••"
                          : `+${formatRupiah(displayIncome)}`}
                      </div>
                      {kpis && kpis.incomeMomDeltaPercent !== null && (
                        <span
                          data-testid="income-mom-badge"
                          className={`mt-1 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                            kpis.incomeMomDeltaPercent >= 0
                              ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                              : "bg-rose-50 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300"
                          }`}
                        >
                          {kpis.incomeMomDeltaPercent >= 0 ? (
                            <ArrowUpRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <ArrowDownRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          )}
                          <span className="truncate">
                            {kpis.incomeMomDeltaPercent >= 0 ? "↑" : "↓"}{" "}
                            {formatPercentId(
                              Math.abs(kpis.incomeMomDeltaPercent),
                            )}{" "}
                            vs bln lalu
                          </span>
                        </span>
                      )}
                    </div>

                    <div className="min-w-0 border-l border-monetra-lightBorder pl-2.5 dark:border-monetra-darkBorder">
                      <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                        Keluar
                      </div>
                      <div className="mt-0.5 truncate text-xs font-extrabold tabular-nums text-rose-700 sm:text-sm dark:text-rose-400">
                        {isBalanceHidden
                          ? "•••••••"
                          : `-${formatRupiah(displayExpense)}`}
                      </div>
                      {kpis && kpis.expenseMomDeltaPercent !== null && (
                        <span
                          data-testid="expense-mom-badge"
                          className={`mt-1 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                            kpis.expenseMomDeltaPercent <= 0
                              ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                              : "bg-amber-50 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300"
                          }`}
                        >
                          {kpis.expenseMomDeltaPercent <= 0 ? (
                            <ArrowDownRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <ArrowUpRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          )}
                          <span className="truncate">
                            {kpis.expenseMomDeltaPercent <= 0 ? "↓" : "↑"}{" "}
                            {formatPercentId(
                              Math.abs(kpis.expenseMomDeltaPercent),
                            )}{" "}
                            vs bln lalu
                          </span>
                        </span>
                      )}
                    </div>
                  </div>

                  {data?.netWorth &&
                    (data.netWorth.totalReceivable > 0 ||
                      data.netWorth.totalPayable > 0) && (
                      <p className="mt-2 text-[11px] font-medium tabular-nums text-[#63636E] dark:text-[#8A8A94]">
                        Dipinjam teman{" "}
                        {mask(formatRupiah(data.netWorth.totalReceivable))} ·
                        Utangku{" "}
                        {mask(formatRupiah(data.netWorth.totalPayable))}
                      </p>
                    )}
                </section>

                {/* 2. Compact Smart-Sorted Wallets (Positive First, No Edge Clipping) */}
                {data && sortedWallets.length > 0 && (
                  <section
                    data-testid="wallet-strip-section"
                    aria-label="Isi Dompetmu"
                    className="min-w-0 lg:col-span-12"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h2 className="text-xs font-bold uppercase tracking-wider text-[#63636E] dark:text-[#8A8A94]">
                        Isi Dompetmu
                      </h2>
                      <button
                        type="button"
                        data-testid="view-all-wallets-btn"
                        onClick={() => setIsWalletManagerOpen(true)}
                        className="inline-flex min-h-[32px] touch-manipulation items-center gap-0.5 rounded-full px-2 text-xs font-bold tabular-nums text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                      >
                        <span>Lihat semua ({sortedWallets.length})</span>
                        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                      {displayedWallets.map((w) => {
                        const freshness = computeWalletFreshness(
                          w.lastReconciledAt,
                        );
                        const isDefault =
                          Boolean(w.isDefault) ||
                          (defaultWalletId !== null && w.id === defaultWalletId);
                        const dotClass =
                          freshness.status === "fresh"
                            ? "bg-emerald-500"
                            : freshness.status === "stale"
                              ? "bg-amber-500"
                              : "bg-zinc-400";
                        return (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => setIsAuditSheetOpen(true)}
                            className="min-w-0 touch-manipulation rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-3 text-left transition-colors hover:border-black/20 active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:hover:border-white/20"
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="truncate text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
                                {w.name}
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                {w.isEmergencyFund && (
                                  <span className="inline-flex items-center rounded-full bg-monetra-lightMuted px-1.5 py-0.5 text-[10px] font-bold text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                                    Darurat
                                  </span>
                                )}
                                {isDefault && !w.isEmergencyFund && (
                                  <span className="inline-flex items-center gap-0.5 rounded-full bg-monetra-lightMuted px-1.5 py-0.5 text-[10px] font-bold text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                                    <Star
                                      className="h-2.5 w-2.5 fill-current"
                                      aria-hidden="true"
                                    />
                                    Utama
                                  </span>
                                )}
                              </div>
                            </div>
                            <div
                              data-testid={`wallet-card-balance-${w.id}`}
                              className={`mt-2 truncate text-sm font-extrabold tracking-tight tabular-nums sm:text-base ${
                                !isBalanceHidden && w.balance < 0
                                  ? "text-rose-700 dark:text-rose-400"
                                  : "text-[#0F0F12] dark:text-[#FAFAFA]"
                              }`}
                            >
                              {mask(formatRupiah(w.balance))}
                            </div>
                            <div className="mt-1 inline-flex max-w-full items-center gap-1.5 text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
                                aria-hidden="true"
                              />
                              <span className="truncate">{freshness.label}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* 3. Unified Financial Health Hub (Safe-to-Spend + Cashflow + Burn Rate + Active Debts) */}
                <section
                  aria-label="Ringkasan Kesehatan Keuangan"
                  className="min-w-0 overflow-hidden rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard lg:col-span-12 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
                >
                  <div
                    className={
                      hasSafeToSpend
                        ? "divide-y divide-monetra-lightBorder lg:grid lg:grid-cols-12 lg:divide-x lg:divide-y-0 dark:divide-monetra-darkBorder"
                        : ""
                    }
                  >
                    {/* Safe-to-Spend Daily Allowance */}
                    {analytics?.safeToSpend && (
                      <div className="min-w-0 lg:col-span-5">
                        <SafeToSpendCard
                          safeToSpend={analytics.safeToSpend}
                          isBalanceHidden={isBalanceHidden}
                          embedded
                        />
                      </div>
                    )}

                    {/* Cashflow, Burn Rate & Active Debt Stack */}
                    <div
                      className={`min-w-0 divide-y divide-monetra-lightBorder dark:divide-monetra-darkBorder ${
                        hasSafeToSpend ? "lg:col-span-7" : ""
                      }`}
                    >
                      <div className="grid grid-cols-2 divide-x divide-monetra-lightBorder dark:divide-monetra-darkBorder">
                        {/* Arus Kas Bersih & Savings Rate */}
                        <div className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#52525B] dark:text-[#A1A1AA]">
                            <PiggyBank
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="truncate">Arus Kas Bersih</span>
                          </div>
                          <div
                            data-testid="net-cashflow-value"
                            className={`mt-2 truncate text-base font-extrabold tracking-tight tabular-nums sm:text-xl ${
                              !isBalanceHidden && displayNetCashflow < 0
                                ? "text-rose-700 dark:text-rose-400"
                                : "text-emerald-700 dark:text-emerald-400"
                            }`}
                          >
                            {isBalanceHidden
                              ? "•••••••"
                              : `${displayNetCashflow > 0 ? "+" : ""}${formatRupiah(displayNetCashflow)}`}
                          </div>
                          <div className="mt-2">
                            {kpis && kpis.savingsRatePercent !== null ? (
                              <span
                                data-testid="savings-rate-badge"
                                className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                                  kpis.savingsRatePercent >= 0
                                    ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                                    : "bg-rose-50 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300"
                                }`}
                              >
                                {kpis.savingsRatePercent >= 0
                                  ? `Hemat ${formatPercentId(kpis.savingsRatePercent)}`
                                  : `Defisit ${formatPercentId(Math.abs(kpis.savingsRatePercent))}`}
                              </span>
                            ) : (
                              <span className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                                Belum ada pemasukan
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Burn Rate Harian & Proyeksi */}
                        <div className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#52525B] dark:text-[#A1A1AA]">
                            <Flame
                              className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                              aria-hidden="true"
                            />
                            <span className="truncate">Laju Belanja</span>
                          </div>
                          <div
                            data-testid="burn-rate-value"
                            className="mt-2 truncate text-base font-extrabold tracking-tight tabular-nums text-[#0F0F12] sm:text-xl dark:text-[#FAFAFA]"
                          >
                            {mask(`${formatRupiah(displayBurnRate)}/hari`)}
                          </div>
                          <div className="mt-2 truncate text-[11px] font-medium tabular-nums text-[#63636E] dark:text-[#8A8A94]">
                            {displayProjectedExpense !== null ? (
                              <span data-testid="projected-expense-value">
                                {kpis?.isEarlyMonthProjection
                                  ? `Est. awal bln (fluktuatif): ${mask(formatRupiah(displayProjectedExpense))}`
                                  : `Est. akhir bln: ${mask(formatRupiah(displayProjectedExpense))}`}
                              </span>
                            ) : (
                              <span>
                                Rata-rata {kpis?.totalDaysInMonth ?? 30} hari
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Active Debt & Receivable Row */}
                      {kpis && (
                        <button
                          type="button"
                          data-testid="debt-summary-card"
                          onClick={() => onGoToDebts?.()}
                          className="flex w-full min-w-0 touch-manipulation items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-monetra-lightMuted/70 active:bg-monetra-lightMuted sm:px-5 dark:hover:bg-monetra-darkMuted/70 dark:active:bg-monetra-darkMuted"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
                              <HandCoins
                                className="h-4 w-4 shrink-0"
                                aria-hidden="true"
                              />
                              <span>Utang &amp; Piutang Aktif</span>
                              {kpis.activeDebtSummary.activeCount > 0 && (
                                <span className="rounded-full bg-monetra-lightMuted px-2 py-0.5 text-[10px] font-bold tabular-nums text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                                  {kpis.activeDebtSummary.activeCount}
                                </span>
                              )}
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
                              <div>
                                <span className="text-[#63636E] dark:text-[#8A8A94]">
                                  Utangku:{" "}
                                </span>
                                <span className="font-bold text-rose-700 dark:text-rose-400">
                                  {mask(
                                    formatRupiah(
                                      kpis.activeDebtSummary.totalOwedByMe,
                                    ),
                                  )}
                                </span>
                              </div>
                              <div>
                                <span className="text-[#63636E] dark:text-[#8A8A94]">
                                  Piutang:{" "}
                                </span>
                                <span className="font-bold text-emerald-700 dark:text-emerald-400">
                                  {mask(
                                    formatRupiah(
                                      kpis.activeDebtSummary.totalOwedToMe,
                                    ),
                                  )}
                                </span>
                              </div>
                              {kpis.activeDebtSummary.nearestDueDate && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                                  <CalendarClock
                                    className="h-3.5 w-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    Jatuh tempo terdekat:{" "}
                                    {formatDueDateShort(
                                      kpis.activeDebtSummary.nearestDueDate,
                                    )}
                                  </span>
                                </span>
                              )}
                            </div>
                          </div>
                          <ChevronRight
                            className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                            aria-hidden="true"
                          />
                        </button>
                      )}
                    </div>
                  </div>
                </section>

                {/* 4. Adaptive Emergency Fund (Slim Banner when unset, Compact Card when active) */}
                {analytics?.emergencyFund && (
                  <div className="min-w-0 lg:col-span-12">
                    <EmergencyFundCard
                      token={token}
                      emergencyFund={analytics.emergencyFund}
                      isBalanceHidden={isBalanceHidden}
                      onUnauthorized={onUnauthorized}
                      onOpenWalletManager={() => setIsWalletManagerOpen(true)}
                      onTargetUpdated={() => notifyDataChanged()}
                    />
                  </div>
                )}

                {/* 5. Unified Tabbed Analytics Card (Tabs on Mobile, Side-by-Side on Desktop) */}
                <section
                  data-testid="unified-analytics-card"
                  aria-label="Analitik Keuangan"
                  className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 sm:p-5 lg:col-span-12 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
                >
                  {/* Mobile Tab Switcher */}
                  <div className="mb-4 flex items-center justify-between gap-2 lg:hidden">
                    <h2 className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                      Analitik
                    </h2>
                    <div
                      role="tablist"
                      aria-label="Tab grafik analitik"
                      className="inline-flex rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
                    >
                      {(
                        [
                          { id: "trend", label: "Tren" },
                          { id: "expense", label: "Pengeluaran" },
                          { id: "wallet", label: "Dompet" },
                        ] as const
                      ).map((tab) => {
                        const isSelected = analyticsTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={isSelected}
                            onClick={() => setAnalyticsTab(tab.id)}
                            className={`min-h-[32px] touch-manipulation rounded-full px-3 py-1 text-[11px] font-bold transition-colors ${
                              isSelected
                                ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                                : "text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
                            }`}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Mobile Active Tab Panel */}
                  <div className="lg:hidden">
                    {analyticsTab === "trend" ? (
                      <CashflowBarChart
                        data={analytics?.cashflowTrend ?? []}
                        trendMode={trendMode}
                        onTrendModeChange={setTrendMode}
                        isLoading={isLoadingAnalytics}
                        isBalanceHidden={isBalanceHidden}
                        embedded
                      />
                    ) : (
                      <BreakdownDonutChart
                        expenseByCategory={
                          analytics?.expenseByCategory ?? fallbackExpenseByCategory
                        }
                        balanceByWallet={
                          analytics?.balanceByWallet ?? fallbackBalanceByWallet
                        }
                        monthLabel={formatMonthLabel(month)}
                        isLoading={isLoadingAnalytics && !data}
                        isBalanceHidden={isBalanceHidden}
                        onGoToChatWithPrompt={onGoToChatWithPrompt}
                        embedded
                        controlledMode={analyticsTab}
                        hideModeToggle
                      />
                    )}
                  </div>

                  {/* Desktop Side-by-Side Bento Charts */}
                  <div className="hidden lg:grid lg:grid-cols-12 lg:divide-x lg:divide-monetra-lightBorder dark:lg:divide-monetra-darkBorder">
                    <div className="min-w-0 lg:col-span-7 lg:pr-5">
                      <CashflowBarChart
                        data={analytics?.cashflowTrend ?? []}
                        trendMode={trendMode}
                        onTrendModeChange={setTrendMode}
                        isLoading={isLoadingAnalytics}
                        isBalanceHidden={isBalanceHidden}
                        embedded
                      />
                    </div>
                    <div className="min-w-0 lg:col-span-5 lg:pl-5">
                      <BreakdownDonutChart
                        expenseByCategory={
                          analytics?.expenseByCategory ?? fallbackExpenseByCategory
                        }
                        balanceByWallet={
                          analytics?.balanceByWallet ?? fallbackBalanceByWallet
                        }
                        monthLabel={formatMonthLabel(month)}
                        isLoading={isLoadingAnalytics && !data}
                        isBalanceHidden={isBalanceHidden}
                        onGoToChatWithPrompt={onGoToChatWithPrompt}
                        embedded
                      />
                    </div>
                  </div>
                </section>

                {/* 6. Budget Monitoring (Compact Full Width) */}
                <section className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 sm:p-5 lg:col-span-12 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                      Pantauan Budget
                    </h2>
                    <button
                      type="button"
                      onClick={() => setBudgetModal({ mode: "create" })}
                      className="inline-flex min-h-[34px] touch-manipulation items-center gap-1 rounded-full bg-[#0F0F12] px-3.5 py-1.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Atur Batas</span>
                    </button>
                  </div>

                  {sortedBudgets.length === 0 ? (
                    <div className="mt-3.5 rounded-2xl border border-dashed border-monetra-lightBorder bg-monetra-lightMuted px-4 py-6 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                      <p className="text-xs font-medium text-[#52525B] dark:text-[#A1A1AA]">
                        Belum ada batas pengeluaran bulanan. Atur budget agar
                        belanja lebih terkontrol.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="mt-3.5 grid grid-cols-1 gap-3 lg:grid-cols-2">
                        {visibleBudgets.map((b) => {
                          const isOver =
                            b.status === "exceeded" ||
                            b.remaining < 0 ||
                            (b.percentage >= 100 && b.remaining <= 0);
                          const isWarn =
                            !isOver &&
                            (b.percentage >= 80 || b.status === "warning");
                          const barColor = isOver
                            ? "bg-rose-500"
                            : isWarn
                              ? "bg-amber-500"
                              : "bg-[#0F0F12] dark:bg-[#FAFAFA]";
                          const barWidth = `${Math.min(Math.max(b.percentage, 0), 100)}%`;
                          const displayPercent = !Number.isFinite(b.percentage)
                            ? "0"
                            : b.remaining > 0 && Math.round(b.percentage) >= 100
                              ? "99"
                              : b.percentage.toFixed(0);

                          return (
                            <button
                              key={b.id}
                              type="button"
                              onClick={() =>
                                setBudgetModal({ mode: "edit", existing: b })
                              }
                              className="w-full touch-manipulation rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted/75 p-4 text-left transition-colors hover:border-black/20 hover:bg-monetra-lightMuted active:scale-[0.99] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/75 dark:hover:border-white/20 dark:hover:bg-monetra-darkMuted"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                                  {b.category}
                                </span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {!isOver && !isWarn && (
                                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                                      Aman
                                    </span>
                                  )}
                                  {isWarn && (
                                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900 dark:bg-amber-950/70 dark:text-amber-300">
                                      Hampir mentok
                                    </span>
                                  )}
                                  {isOver && (
                                    <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800 dark:bg-rose-950/70 dark:text-rose-300">
                                      Lewat batas
                                    </span>
                                  )}
                                  <span className="text-xs font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                                    {displayPercent}%
                                  </span>
                                </div>
                              </div>

                              <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                                <div
                                  className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                                  style={{ width: barWidth }}
                                />
                              </div>

                              <div className="mt-2 flex items-center justify-between text-[11px] tabular-nums text-[#63636E] dark:text-[#8A8A94]">
                                <span>
                                  {mask(formatRupiah(b.spent))} /{" "}
                                  {mask(formatRupiah(b.monthlyLimit))}
                                </span>
                                <span
                                  className={
                                    b.remaining < 0
                                      ? "font-bold text-rose-700 dark:text-rose-400"
                                      : "font-semibold text-[#0F0F12] dark:text-[#FAFAFA]"
                                  }
                                >
                                  {b.remaining >= 0
                                    ? `Sisa ${mask(formatRupiah(b.remaining))}`
                                    : `Lebih ${mask(formatRupiah(Math.abs(b.remaining)))}`}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>

                      {sortedBudgets.length > 3 && (
                        <button
                          type="button"
                          onClick={() => setShowAllBudgets((v) => !v)}
                          className="mt-3 min-h-[40px] w-full rounded-2xl border border-monetra-lightBorder py-2 text-center text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                        >
                          {showAllBudgets
                            ? "Tampilkan 3 teratas"
                            : `Lihat semua (${sortedBudgets.length} kategori)`}
                        </button>
                      )}
                    </>
                  )}
                </section>
              </div>
            )
          )}
        </div>
      </div>

      {/* Budget Create / Edit Bottom Sheet */}
      {budgetModal && data && (
        <BudgetFormSheet
          mode={budgetModal.mode}
          existing={budgetModal.existing}
          existingBudgets={data.budgets}
          token={token}
          onUnauthorized={onUnauthorized}
          onClose={() => setBudgetModal(null)}
          onSaved={() => {
            setBudgetModal(null);
            notifyDataChanged();
          }}
        />
      )}

      <PeriodPickerSheet
        isOpen={isPickerOpen}
        mode="month"
        selectedMonth={month}
        onSelectMonth={(nextMonth) => setMonth(nextMonth)}
        onClose={() => setIsPickerOpen(false)}
      />

      <AuditReconcileSheet
        isOpen={isAuditSheetOpen}
        token={token}
        onUnauthorized={onUnauthorized}
        onClose={() => setIsAuditSheetOpen(false)}
        onDataChanged={notifyDataChanged}
        onJumpToHistory={onGoToHistory}
      />

      <WalletManagerSheet
        isOpen={isWalletManagerOpen}
        onClose={() => setIsWalletManagerOpen(false)}
        token={token}
        onUnauthorized={onUnauthorized}
        onWalletsChanged={notifyDataChanged}
      />

      {!onOpenExport && (
        <ExportCsvSheet
          isOpen={isLocalExportOpen}
          onClose={() => setIsLocalExportOpen(false)}
          token={token}
          onUnauthorized={onUnauthorized}
        />
      )}
    </div>
  );
}

interface BudgetFormSheetProps {
  mode: "create" | "edit";
  existing?: DashboardBudgetItem;
  existingBudgets: DashboardBudgetItem[];
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: () => void;
}

function BudgetFormSheet({
  mode,
  existing,
  existingBudgets,
  token,
  onUnauthorized,
  onClose,
  onSaved,
}: BudgetFormSheetProps) {
  const existingSet = useMemo(
    () => new Set(existingBudgets.map((b) => b.category)),
    [existingBudgets],
  );

  const defaultCategory = useMemo(() => {
    if (existing) return existing.category;
    return (
      EXPENSE_CATEGORIES.find((c) => !existingSet.has(c)) ??
      EXPENSE_CATEGORIES[0]
    );
  }, [existing, existingSet]);

  const [category, setCategory] = useState<string>(defaultCategory);
  const [limitStr, setLimitStr] = useState<string>(
    existing ? String(existing.monthlyLimit) : "",
  );
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const parsedLimit = Number(limitStr.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
      setFormError("Nominal batas pengeluaran harus lebih dari 0.");
      return;
    }

    setIsSubmitting(true);
    setFormError(null);
    try {
      await upsertBudget(token, category, parsedLimit, onUnauthorized);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menyimpan batas pengeluaran."),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!existing || isSubmitting) return;
    setIsSubmitting(true);
    setFormError(null);
    try {
      await deleteBudget(token, existing.id, onUnauthorized);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menghapus batas pengeluaran."),
      );
      setIsSubmitting(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSubmitting, onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={mode === "edit" ? "Ubah batas pengeluaran" : "Atur batas pengeluaran"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade w-full max-w-[440px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 sm:hidden dark:bg-white/20" />
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
            {mode === "edit" ? "Ubah Batas Pengeluaran" : "Atur Batas Pengeluaran"}
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {formError && (
          <div className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div>
            <label
              htmlFor="budget-category-select"
              className="mb-1.5 block text-xs font-semibold text-[#52525B] dark:text-[#A1A1AA]"
            >
              Kategori
            </label>
            <select
              id="budget-category-select"
              disabled={mode === "edit" || isSubmitting}
              value={category}
              onChange={(e) => {
                const nextCat = e.target.value;
                setCategory(nextCat);
                const found = existingBudgets.find((b) => b.category === nextCat);
                if (found) setLimitStr(String(found.monthlyLimit));
              }}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm text-[#0F0F12] focus:border-[#0F0F12] focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
            >
              {EXPENSE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                  {mode === "create" && existingSet.has(cat)
                    ? " (Sudah diatur)"
                    : ""}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="budget-limit-input"
              className="mb-1.5 block text-xs font-semibold text-[#52525B] dark:text-[#A1A1AA]"
            >
              Batas per Bulan (Rp)
            </label>
            <input
              id="budget-limit-input"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              placeholder="Contoh: 1500000"
              disabled={isSubmitting}
              value={limitStr}
              onChange={(e) => setLimitStr(e.target.value)}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm font-bold tabular-nums text-[#0F0F12] focus:border-[#0F0F12] focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
            />
          </div>

          <div className="flex items-center gap-2.5 pt-1">
            {mode === "edit" && existing && (
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void handleDelete()}
                className="flex min-h-[48px] touch-manipulation items-center justify-center gap-1.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-800 transition-colors hover:bg-rose-100 disabled:opacity-60 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span>Hapus</span>
              </button>
            )}
            <button
              type="submit"
              disabled={isSubmitting}
              className="flex min-h-[48px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] py-3 text-sm font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-50 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
            >
              {isSubmitting && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              <span>Simpan</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
