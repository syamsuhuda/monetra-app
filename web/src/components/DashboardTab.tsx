import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDownRight,
  ArrowUpRight,
  Calendar,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Flame,
  HandCoins,
  Loader2,
  PiggyBank,
  Plus,
  Scale,
  Settings2,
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
import { PeriodPickerSheet } from "./PeriodPickerSheet";
import { QuickAddSheet } from "./QuickAddSheet";
import { WalletManagerSheet } from "./WalletManager";
import { computeWalletFreshness } from "../utils/freshness";

export interface DashboardTabProps {
  token: string;
  onUnauthorized: () => void;
  onGoToChatWithPrompt: (prompt: string) => void;
  onGoToDebts?: (debtId?: string) => void;
  onGoToHistory?: () => void;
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
  const [isPickerOpen, setIsPickerOpen] = useState<boolean>(false);
  const [isAuditSheetOpen, setIsAuditSheetOpen] = useState<boolean>(false);
  const [isWalletManagerOpen, setIsWalletManagerOpen] = useState<boolean>(false);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState<boolean>(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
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

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 2800);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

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

  const isInitialLoading = isLoadingDashboard && !data && !analytics;

  return (
    <div className="animate-view-enter relative flex min-h-0 flex-1 flex-col bg-monetra-lightBg dark:bg-monetra-darkBg">
      {/* Header + Neo-Bank Period Pill + Quick Wallet Access */}
      <header className="shrink-0 border-b border-monetra-lightBorder/80 bg-monetra-lightBg px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkBg">
        <div className="flex items-center justify-between gap-2">
          <h1 className="truncate text-lg font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Dashboard
          </h1>

          <div className="flex shrink-0 items-center gap-1.5">
            {/* Bounded WIB Month Selector Pill */}
            <div className="flex items-center gap-0.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
              <button
                type="button"
                aria-label="Bulan sebelumnya"
                onClick={() => setMonth((m) => shiftMonth(m, -1))}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-monetra-lightMuted hover:text-slate-900 active:scale-95 dark:text-slate-300 dark:hover:bg-monetra-darkMuted dark:hover:text-white"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setIsPickerOpen(true)}
                aria-label="Pilih bulan dan tahun"
                className="inline-flex min-h-[32px] min-w-[104px] touch-manipulation items-center justify-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold tabular-nums text-slate-900 transition-colors hover:bg-monetra-lightMuted dark:text-slate-50 dark:hover:bg-monetra-darkMuted"
              >
                <Calendar
                  className="h-3.5 w-3.5 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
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
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-monetra-lightMuted hover:text-slate-900 active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 dark:text-slate-300 dark:hover:bg-monetra-darkMuted dark:hover:text-white"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setIsWalletManagerOpen(true)}
              aria-label="Kelola dompet"
              className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 transition-colors hover:bg-monetra-lightMuted hover:text-slate-900 active:scale-95 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:bg-monetra-darkMuted"
            >
              <Settings2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* Scrollable Bento Grid Body */}
      <div className="flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pb-36 pt-3.5">
        {errorMsg && (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/45 dark:text-rose-200">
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
          <div className="space-y-4">
            <div className="h-56 animate-pulse rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
            <div className="flex gap-2.5 overflow-hidden">
              <div className="h-24 w-40 shrink-0 animate-pulse rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
              <div className="h-24 w-40 shrink-0 animate-pulse rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="h-28 animate-pulse rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
              <div className="h-28 animate-pulse rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
            </div>
            <div className="h-56 animate-pulse rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard" />
          </div>
        ) : (
          (data || analytics) && (
            <>
              {/* Hero Bento Card: Obsidian Balance + Net Worth + Monthly Flow */}
              <section className="min-w-0 rounded-3xl border border-slate-800/80 bg-monetra-obsidian p-5 text-slate-50 dark:border-monetra-obsidianBorder dark:bg-monetra-obsidianDark">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-300">
                    Total Uang di Dompet
                  </span>
                  <button
                    type="button"
                    aria-label={
                      isBalanceHidden ? "Tampilkan saldo" : "Sembunyikan saldo"
                    }
                    onClick={toggleBalanceHidden}
                    className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-full bg-white/10 text-slate-200 transition-colors hover:bg-white/15 active:scale-95"
                  >
                    {isBalanceHidden ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>

                <div
                  className={`mt-1 text-[30px] font-extrabold leading-tight tracking-[-0.03em] tabular-nums ${
                    !isBalanceHidden && displayTotalBalance < 0
                      ? "text-rose-300"
                      : "text-white"
                  }`}
                >
                  {mask(formatRupiah(displayTotalBalance))}
                </div>

                {/* Total Uang Bersih Compact Well */}
                {data?.netWorth && (
                  <div className="mt-3.5 rounded-2xl border border-white/10 bg-white/[0.06] px-3.5 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-300">
                        Total Uang Bersih
                      </span>
                      <span
                        className={`font-extrabold tabular-nums ${
                          !isBalanceHidden && data.netWorth.netWorth < 0
                            ? "text-rose-300"
                            : "text-white"
                        }`}
                      >
                        {mask(formatRupiah(data.netWorth.netWorth))}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] tabular-nums text-slate-300/90">
                      {data.netWorth.totalReceivable > 0 ||
                      data.netWorth.totalPayable > 0 ? (
                        <>
                          +Dipinjam teman{" "}
                          {mask(formatRupiah(data.netWorth.totalReceivable))} ·
                          −Utangku{" "}
                          {mask(formatRupiah(data.netWorth.totalPayable))}
                        </>
                      ) : (
                        "Uang di dompet + dipinjam teman − utangmu"
                      )}
                    </div>
                  </div>
                )}

                {/* Monthly Income vs Expense with MoM Comparison Badges */}
                <div className="mt-3 grid grid-cols-2 gap-2.5">
                  <div className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.06] px-3.5 py-3">
                    <div className="text-[11px] font-semibold text-slate-300">
                      Uang Masuk
                    </div>
                    <div className="mt-1 truncate text-sm font-extrabold tabular-nums text-emerald-300">
                      {isBalanceHidden
                        ? "•••••••"
                        : `+${formatRupiah(displayIncome)}`}
                    </div>
                    {kpis && kpis.incomeMomDeltaPercent !== null && (
                      <div
                        data-testid="income-mom-badge"
                        className={`mt-1.5 inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-bold tabular-nums ${
                          kpis.incomeMomDeltaPercent >= 0
                            ? "bg-emerald-500/20 text-emerald-200"
                            : "bg-rose-500/20 text-rose-200"
                        }`}
                      >
                        {kpis.incomeMomDeltaPercent >= 0 ? (
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <ArrowDownRight className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>
                          {kpis.incomeMomDeltaPercent >= 0 ? "↑" : "↓"}{" "}
                          {formatPercentId(Math.abs(kpis.incomeMomDeltaPercent))}{" "}
                          vs bln lalu
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.06] px-3.5 py-3">
                    <div className="text-[11px] font-semibold text-slate-300">
                      Uang Keluar
                    </div>
                    <div className="mt-1 truncate text-sm font-extrabold tabular-nums text-rose-300">
                      {isBalanceHidden
                        ? "•••••••"
                        : `-${formatRupiah(displayExpense)}`}
                    </div>
                    {kpis && kpis.expenseMomDeltaPercent !== null && (
                      <div
                        data-testid="expense-mom-badge"
                        className={`mt-1.5 inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-bold tabular-nums ${
                          kpis.expenseMomDeltaPercent <= 0
                            ? "bg-emerald-500/20 text-emerald-200"
                            : "bg-amber-500/20 text-amber-200"
                        }`}
                      >
                        {kpis.expenseMomDeltaPercent <= 0 ? (
                          <ArrowDownRight className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>
                          {kpis.expenseMomDeltaPercent <= 0 ? "↓" : "↑"}{" "}
                          {formatPercentId(
                            Math.abs(kpis.expenseMomDeltaPercent),
                          )}{" "}
                          vs bln lalu
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* Horizontal Wallet Strip: Directly beneath Total Uang di Dompet */}
              {data && data.wallets.length > 0 && (
                <section
                  data-testid="wallet-strip-section"
                  aria-label="Isi Dompetmu"
                  className="min-w-0"
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
                    <h2 className="text-xs font-bold text-slate-700 dark:text-slate-200">
                      Isi Dompetmu
                    </h2>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="open-wallet-manager-btn"
                        onClick={() => setIsWalletManagerOpen(true)}
                        className="inline-flex min-h-[32px] touch-manipulation items-center gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-3 py-1 text-[11px] font-bold text-slate-700 transition-colors hover:bg-monetra-lightMuted active:scale-95 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:bg-monetra-darkMuted"
                      >
                        <Settings2 className="h-3 w-3" aria-hidden="true" />
                        <span>Kelola</span>
                      </button>
                      <button
                        type="button"
                        data-testid="open-audit-reconcile-btn"
                        onClick={() => setIsAuditSheetOpen(true)}
                        className="inline-flex min-h-[32px] touch-manipulation items-center gap-1 rounded-full bg-monetra-cobaltSoft px-3 py-1 text-[11px] font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 active:scale-95 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
                      >
                        <Scale className="h-3 w-3" aria-hidden="true" />
                        <span>Cocokkan Saldo</span>
                      </button>
                    </div>
                  </div>
                  <div className="no-scrollbar flex snap-x snap-mandatory gap-2.5 overflow-x-auto pb-1">
                    {data.wallets.map((w) => {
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
                            : "bg-slate-400";
                      return (
                        <button
                          key={w.id}
                          type="button"
                          onClick={() => setIsAuditSheetOpen(true)}
                          className="min-w-[158px] max-w-[178px] shrink-0 snap-start touch-manipulation rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-3 text-left transition-colors hover:border-monetra-cobalt/45 active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:hover:border-blue-500/50"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                              <Wallet
                                className="h-3.5 w-3.5 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
                                aria-hidden="true"
                              />
                              <span className="truncate">{w.name}</span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {w.isEmergencyFund && (
                                <span className="inline-flex items-center rounded-full bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
                                  Darurat
                                </span>
                              )}
                              {isDefault && !w.isEmergencyFund && (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-monetra-cobaltSoft px-1.5 py-0.5 text-[10px] font-bold text-monetra-cobaltStrong dark:bg-blue-950/70 dark:text-blue-300">
                                  <Star className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                                  Utama
                                </span>
                              )}
                            </div>
                          </div>
                          <div
                            data-testid={`wallet-card-balance-${w.id}`}
                            className={`mt-2 truncate text-sm font-extrabold tabular-nums ${
                              !isBalanceHidden && w.balance < 0
                                ? "text-rose-700 dark:text-rose-400"
                                : "text-slate-900 dark:text-slate-50"
                            }`}
                          >
                            {mask(formatRupiah(w.balance))}
                          </div>
                          <div className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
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

              {/* Financial Pulse Bento Grid (2 cols mobile + full-width debt tile) */}
              <section
                aria-label="Ringkasan Kesehatan Keuangan"
                className="grid min-w-0 grid-cols-2 gap-3"
              >
                {/* Arus Kas Bersih & Savings Rate */}
                <div className="flex min-w-0 flex-col justify-between rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                    <PiggyBank
                      className="h-3.5 w-3.5 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
                      aria-hidden="true"
                    />
                    <span className="truncate">Arus Kas Bersih</span>
                  </div>
                  <div
                    data-testid="net-cashflow-value"
                    className={`mt-2 truncate text-base font-extrabold tracking-tight tabular-nums ${
                      !isBalanceHidden && displayNetCashflow < 0
                        ? "text-rose-700 dark:text-rose-400"
                        : "text-emerald-700 dark:text-emerald-300"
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
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Belum ada pemasukan
                      </span>
                    )}
                  </div>
                </div>

                {/* Burn Rate Harian & Proyeksi */}
                <div className="flex min-w-0 flex-col justify-between rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                    <Flame
                      className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                    <span className="truncate">Laju Belanja</span>
                  </div>
                  <div
                    data-testid="burn-rate-value"
                    className="mt-2 truncate text-base font-extrabold tracking-tight tabular-nums text-slate-900 dark:text-slate-50"
                  >
                    {mask(`${formatRupiah(displayBurnRate)}/hari`)}
                  </div>
                  <div className="mt-2 truncate text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-400">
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

                {/* Compact Active Debt & Receivable Card (navigates to Debts tab) */}
                {kpis && (
                  <button
                    type="button"
                    data-testid="debt-summary-card"
                    onClick={() => onGoToDebts?.()}
                    className="col-span-2 flex w-full min-w-0 touch-manipulation items-center justify-between gap-3 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard px-4 py-3.5 text-left transition-colors hover:border-monetra-cobalt/40 active:scale-[0.99] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:hover:border-blue-500/45"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
                        <HandCoins
                          className="h-4 w-4 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
                          aria-hidden="true"
                        />
                        <span>Utang &amp; Piutang Aktif</span>
                        {kpis.activeDebtSummary.activeCount > 0 && (
                          <span className="rounded-full bg-monetra-cobaltSoft px-2 py-0.5 text-[10px] font-bold tabular-nums text-monetra-cobaltStrong dark:bg-blue-950/70 dark:text-blue-300">
                            {kpis.activeDebtSummary.activeCount}
                          </span>
                        )}
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
                        <div>
                          <span className="text-slate-600 dark:text-slate-400">
                            Utangku:{" "}
                          </span>
                          <span className="font-bold text-rose-700 dark:text-rose-400">
                            {mask(
                              formatRupiah(kpis.activeDebtSummary.totalOwedByMe),
                            )}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-600 dark:text-slate-400">
                            Piutang:{" "}
                          </span>
                          <span className="font-bold text-emerald-700 dark:text-emerald-400">
                            {mask(
                              formatRupiah(kpis.activeDebtSummary.totalOwedToMe),
                            )}
                          </span>
                        </div>
                      </div>

                      {kpis.activeDebtSummary.nearestDueDate && (
                        <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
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
                        </div>
                      )}
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500"
                      aria-hidden="true"
                    />
                  </button>
                )}
              </section>

              {/* Daily Safe-to-Spend Allowance Card */}
              {analytics?.safeToSpend && (
                <SafeToSpendCard
                  safeToSpend={analytics.safeToSpend}
                  isBalanceHidden={isBalanceHidden}
                />
              )}

              {/* Emergency Fund & Financial Runway Card */}
              {analytics?.emergencyFund && (
                <EmergencyFundCard
                  token={token}
                  emergencyFund={analytics.emergencyFund}
                  isBalanceHidden={isBalanceHidden}
                  onUnauthorized={onUnauthorized}
                  onOpenWalletManager={() => setIsWalletManagerOpen(true)}
                  onTargetUpdated={() => notifyDataChanged()}
                />
              )}

              {/* Interactive Cashflow Grouped Bar Chart (6m | 7d) */}
              <CashflowBarChart
                data={analytics?.cashflowTrend ?? []}
                trendMode={trendMode}
                onTrendModeChange={setTrendMode}
                isLoading={isLoadingAnalytics}
                isBalanceHidden={isBalanceHidden}
              />

              {/* Interactive Expense / Wallet Donut Chart */}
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
              />

              {/* Top Budget Alerts & Monthly Spending Limits */}
              <section className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-50">
                    Pantauan Budget
                  </h2>
                  <button
                    type="button"
                    onClick={() => setBudgetModal({ mode: "create" })}
                    className="inline-flex min-h-[34px] touch-manipulation items-center gap-1 rounded-full bg-monetra-cobaltSoft px-3 py-1.5 text-xs font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 active:scale-95 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Atur Batas</span>
                  </button>
                </div>

                {sortedBudgets.length === 0 ? (
                  <div className="mt-3.5 rounded-2xl border border-dashed border-monetra-lightBorder bg-monetra-lightMuted px-4 py-5 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                    <p className="text-xs font-medium text-slate-600 dark:text-slate-400">
                      Belum ada batas pengeluaran bulanan. Atur budget agar belanja lebih terkontrol.
                    </p>
                  </div>
                ) : (
                  <div className="mt-3.5 space-y-2.5">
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
                          : "bg-monetra-cobalt dark:bg-monetra-cobaltDark";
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
                          className="w-full touch-manipulation rounded-2xl border border-monetra-lightBorder/80 bg-monetra-lightMuted p-3.5 text-left transition-colors hover:border-monetra-cobalt/35 active:scale-[0.99] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:hover:border-blue-500/40"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-bold text-slate-900 dark:text-slate-100">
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
                              <span className="text-xs font-bold tabular-nums text-slate-700 dark:text-slate-200">
                                {displayPercent}%
                              </span>
                            </div>
                          </div>

                          <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-200/90 dark:bg-slate-800">
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                              style={{ width: barWidth }}
                            />
                          </div>

                          <div className="mt-2 flex items-center justify-between text-[11px] tabular-nums text-slate-600 dark:text-slate-400">
                            <span>
                              {mask(formatRupiah(b.spent))} /{" "}
                              {mask(formatRupiah(b.monthlyLimit))}
                            </span>
                            <span
                              className={
                                b.remaining < 0
                                  ? "font-bold text-rose-700 dark:text-rose-400"
                                  : "font-semibold text-slate-700 dark:text-slate-200"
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

                    {sortedBudgets.length > 3 && (
                      <button
                        type="button"
                        onClick={() => setShowAllBudgets((v) => !v)}
                        className="min-h-[40px] w-full rounded-2xl py-2 text-center text-xs font-bold text-monetra-cobaltStrong transition-colors hover:bg-monetra-cobaltSoft dark:text-monetra-cobaltDarkText dark:hover:bg-blue-950/40"
                      >
                        {showAllBudgets
                          ? "Tampilkan 3 teratas"
                          : `Lihat semua (${sortedBudgets.length} kategori)`}
                      </button>
                    )}
                  </div>
                )}
              </section>
            </>
          )
        )}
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

      <QuickAddSheet
        isOpen={isQuickAddOpen}
        onClose={() => setIsQuickAddOpen(false)}
        token={token}
        onUnauthorized={onUnauthorized}
        initialWallets={data?.wallets}
        onSaved={(msg) => {
          setIsQuickAddOpen(false);
          setToastMsg(msg);
          notifyDataChanged();
        }}
      />

      {toastMsg && (
        <div
          role="status"
          className="pointer-events-none absolute bottom-[148px] left-1/2 z-30 -translate-x-1/2 rounded-full bg-monetra-obsidian px-4 py-2 text-xs font-bold text-white shadow-lg dark:bg-monetra-cobaltDark"
        >
          {toastMsg}
        </div>
      )}

      {/* Quick Add FAB (positioned cleanly above Floating Pill Dock) */}
      <button
        type="button"
        data-testid="quick-add-fab"
        onClick={() => setIsQuickAddOpen(true)}
        aria-label="Catat transaksi cepat"
        className="absolute bottom-[92px] right-4 z-20 inline-flex min-h-[46px] touch-manipulation items-center gap-1.5 rounded-full bg-monetra-cobalt px-4 py-2.5 text-xs font-bold text-white shadow-[0_8px_22px_rgba(37,99,235,0.34)] transition-all hover:bg-monetra-cobaltStrong active:scale-95 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        <span>Catat</span>
      </button>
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
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={mode === "edit" ? "Ubah batas pengeluaran" : "Atur batas pengeluaran"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb w-full max-w-[480px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900 dark:text-slate-50">
            {mode === "edit" ? "Ubah Batas Pengeluaran" : "Atur Batas Pengeluaran"}
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-monetra-darkMuted"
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
              className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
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
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm text-slate-900 focus:border-monetra-cobalt disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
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
              className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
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
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm font-bold tabular-nums text-slate-900 focus:border-monetra-cobalt disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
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
              className="flex min-h-[48px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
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
