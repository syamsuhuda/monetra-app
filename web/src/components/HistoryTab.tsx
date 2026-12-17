import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  ReceiptText,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
} from "../constants/categories";
import { useFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  deleteTransaction,
  fetchTransactions,
  toFriendlyErrorMessage,
  updateTransaction,
} from "../lib/api";
import { formatRupiah } from "../lib/currency";
import type {
  WebTransactionCategory,
  WebTransactionItem,
  WebTransactionsResponse,
  WebTransactionWallet,
} from "../types/chat";
import { DebtsSubTab } from "./DebtsSubTab";
import { PeriodPickerSheet } from "./PeriodPickerSheet";
import { QuickAddSheet } from "./QuickAddSheet";
import { RecurringBillsSubTab } from "./RecurringBillsSubTab";

interface HistoryTabProps {
  token: string;
  onUnauthorized: () => void;
  onGoToChatWithPrompt: (prompt: string) => void;
  initialSubTab?: "transactions" | "bills" | "debts";
  initialPayDebtId?: string | null;
  urgentDebtCount?: number;
  urgentBillCount?: number;
  onConsumedPayIntent?: () => void;
  onRemindersChanged?: () => void;
}

type TypeFilter = "all" | "expense" | "income" | "transfer" | "adjustment";

function resolveAdjustmentSign(tx: WebTransactionItem): "positive" | "negative" {
  if (typeof tx.signedDelta === "number" && Number.isFinite(tx.signedDelta)) {
    return tx.signedDelta >= 0 ? "positive" : "negative";
  }
  return tx.description.includes("(+") ? "positive" : "negative";
}

const PAGE_SIZE = 50;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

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

const WEEKDAY_SHORT_ID = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];

function getCurrentWibMonth(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  const y = wib.getUTCFullYear();
  const m = String(wib.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function shiftMonth(month: string, delta: number): string {
  const [yStr, mStr] = month.split("-");
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10) - 1;
  const d = new Date(Date.UTC(y, m + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function getCurrentWibDate(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}-${String(wib.getUTCDate()).padStart(2, "0")}`;
}

function shiftDateYmd(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function formatDateChipLabel(dateStr: string): string {
  const [yStr, mStr, dStr] = dateStr.split("-");
  const mIdx = Number.parseInt(mStr, 10) - 1;
  return `${Number.parseInt(dStr, 10)} ${MONTH_SHORT_ID[mIdx] ?? mStr} ${yStr}`;
}

function formatMonthLabel(month: string): string {
  const [yStr, mStr] = month.split("-");
  const mIdx = Number.parseInt(mStr, 10) - 1;
  return `${MONTH_SHORT_ID[mIdx] ?? mStr} ${yStr}`;
}

function toWibParts(iso: string): {
  dateKey: string;
  timeStr: string;
  dayOfWeek: number;
} {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return { dateKey: "1970-01-01", timeStr: "00:00", dayOfWeek: 0 };
  }
  const wib = new Date(ms + WIB_OFFSET_MS);
  const y = wib.getUTCFullYear();
  const m = String(wib.getUTCMonth() + 1).padStart(2, "0");
  const d = String(wib.getUTCDate()).padStart(2, "0");
  const hh = String(wib.getUTCHours()).padStart(2, "0");
  const mm = String(wib.getUTCMinutes()).padStart(2, "0");
  return {
    dateKey: `${y}-${m}-${d}`,
    timeStr: `${hh}:${mm}`,
    dayOfWeek: wib.getUTCDay(),
  };
}

function getWibTodayAndYesterday(): { today: string; yesterday: string } {
  const nowWib = new Date(Date.now() + WIB_OFFSET_MS);
  const y1 = nowWib.getUTCFullYear();
  const m1 = String(nowWib.getUTCMonth() + 1).padStart(2, "0");
  const d1 = String(nowWib.getUTCDate()).padStart(2, "0");

  const yestWib = new Date(nowWib.getTime() - 24 * 60 * 60 * 1000);
  const y2 = yestWib.getUTCFullYear();
  const m2 = String(yestWib.getUTCMonth() + 1).padStart(2, "0");
  const d2 = String(yestWib.getUTCDate()).padStart(2, "0");

  return { today: `${y1}-${m1}-${d1}`, yesterday: `${y2}-${m2}-${d2}` };
}

function formatDateGroupHeader(dateKey: string, dayOfWeek: number): string {
  const { today, yesterday } = getWibTodayAndYesterday();
  if (dateKey === today) return "Hari Ini";
  if (dateKey === yesterday) return "Kemarin";

  const [yStr, mStr, dStr] = dateKey.split("-");
  const mIdx = Number.parseInt(mStr, 10) - 1;
  const dayNum = Number.parseInt(dStr, 10);
  const weekday = WEEKDAY_SHORT_ID[dayOfWeek] ?? "";
  return `${weekday}, ${dayNum} ${MONTH_SHORT_ID[mIdx] ?? mStr} ${yStr}`;
}

export function HistoryTab({
  token,
  onUnauthorized,
  onGoToChatWithPrompt,
  initialSubTab,
  initialPayDebtId,
  urgentDebtCount = 0,
  urgentBillCount,
  onConsumedPayIntent,
  onRemindersChanged,
}: HistoryTabProps) {
  const { dataVersion, notifyDataChanged, isBalanceHidden } = useFinancialData();
  const maskAmount = (value: string) => (isBalanceHidden ? "Rp ••••••" : value);
  const currentWibMonth = getCurrentWibMonth();
  const currentWibDate = getCurrentWibDate();

  const [subTab, setSubTab] = useState<"transactions" | "bills" | "debts">(
    initialSubTab ?? "transactions",
  );
  const [billCounts, setBillCounts] = useState<{
    urgentCount: number;
    dueThisMonthCount: number;
  }>({ urgentCount: 0, dueThisMonthCount: 0 });
  const effectiveUrgentBills = urgentBillCount ?? billCounts.urgentCount;
  const effectiveDueBills =
    effectiveUrgentBills > 0
      ? effectiveUrgentBills
      : billCounts.dueThisMonthCount;
  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  const [month, setMonth] = useState<string>(currentWibMonth);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [activeDaysInMonth, setActiveDaysInMonth] = useState<number[]>([]);
  const [isPickerOpen, setIsPickerOpen] = useState<boolean>(false);
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);
  const [searchInput, setSearchInput] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");
  const [searchScope, setSearchScope] = useState<"all" | "month">("all");
  const [selectedWalletId, setSelectedWalletId] = useState<string>("");
  const [selectedType, setSelectedType] = useState<TypeFilter>("all");
  const [isQuickAddOpen, setIsQuickAddOpen] = useState<boolean>(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [transactions, setTransactions] = useState<WebTransactionItem[]>([]);
  const [wallets, setWallets] = useState<WebTransactionWallet[]>([]);
  const [categories, setCategories] = useState<WebTransactionCategory[]>([]);
  const [summary, setSummary] = useState<WebTransactionsResponse["summary"]>({
    totalIncome: 0,
    totalExpense: 0,
    netCashflow: 0,
    count: 0,
  });
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [editingTx, setEditingTx] = useState<WebTransactionItem | null>(null);

  const requestSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Debounce search input (300ms); reset scope back to "all" when starting a fresh query
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      setSearchScope("all");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 2800);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const isGlobalSearchActive = Boolean(debouncedQuery && searchScope === "all");

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      const seq = ++requestSeqRef.current;
      if (append) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
      }
      setErrorMsg(null);

      try {
        const res = await fetchTransactions(
          token,
          {
            month,
            date: isGlobalSearchActive ? undefined : selectedDate || undefined,
            scope: debouncedQuery ? searchScope : "month",
            q: debouncedQuery || undefined,
            walletId: selectedWalletId || undefined,
            type: selectedType,
            limit: PAGE_SIZE,
            offset,
          },
          onUnauthorized,
        );

        if (!isMountedRef.current || seq !== requestSeqRef.current) return;

        setTransactions((prev) => {
          if (!append) return res.transactions;
          const seen = new Set(prev.map((item) => item.id));
          const uniqueNext = res.transactions.filter((item) => !seen.has(item.id));
          return [...prev, ...uniqueNext];
        });
        if (Array.isArray(res.activeDaysInMonth)) {
          setActiveDaysInMonth(res.activeDaysInMonth);
        }
        setWallets(res.wallets);
        setCategories(res.categories);
        setSummary(res.summary);
        setHasMore(res.pagination.hasMore);
      } catch (err) {
        if (!isMountedRef.current || seq !== requestSeqRef.current) return;
        if (err instanceof ApiError && err.status === 401) return;
        setErrorMsg(
          toFriendlyErrorMessage(err, "Ada gangguan sebentar, coba lagi ya."),
        );
      } finally {
        if (isMountedRef.current && seq === requestSeqRef.current) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [
      token,
      month,
      selectedDate,
      debouncedQuery,
      searchScope,
      isGlobalSearchActive,
      selectedWalletId,
      selectedType,
      onUnauthorized,
    ],
  );

  useEffect(() => {
    void loadPage(0, false);
  }, [loadPage, dataVersion]);

  const groupedTransactions = useMemo(() => {
    const groups: Array<{
      dateKey: string;
      header: string;
      items: Array<WebTransactionItem & { timeStr: string }>;
    }> = [];
    const byDate = new Map<
      string,
      {
        dateKey: string;
        header: string;
        items: Array<WebTransactionItem & { timeStr: string }>;
      }
    >();

    for (const tx of transactions) {
      const { dateKey, timeStr, dayOfWeek } = toWibParts(tx.transactionDate);
      let group = byDate.get(dateKey);
      if (!group) {
        group = {
          dateKey,
          header: formatDateGroupHeader(dateKey, dayOfWeek),
          items: [],
        };
        byDate.set(dateKey, group);
        groups.push(group);
      }
      group.items.push({ ...tx, timeStr });
    }

    return groups;
  }, [transactions]);

  const canGoNext = selectedDate
    ? selectedDate < currentWibDate
    : month < currentWibMonth;

  const handlePrevPeriod = () => {
    if (selectedDate) {
      const prev = shiftDateYmd(selectedDate, -1);
      setSelectedDate(prev);
      setMonth(prev.slice(0, 7));
    } else {
      setMonth((m) => shiftMonth(m, -1));
    }
  };

  const handleNextPeriod = () => {
    if (!canGoNext) return;
    if (selectedDate) {
      const next = shiftDateYmd(selectedDate, 1);
      setSelectedDate(next);
      setMonth(next.slice(0, 7));
    } else {
      setMonth((m) => shiftMonth(m, 1));
    }
  };

  const handleLoadActiveDays = useCallback(
    async (targetMonth: string): Promise<number[]> => {
      const res = await fetchTransactions(
        token,
        { month: targetMonth, limit: 1, offset: 0 },
        onUnauthorized,
      );
      return res.activeDaysInMonth ?? [];
    },
    [token, onUnauthorized],
  );

  const totalFlow = summary.totalIncome + summary.totalExpense;
  const incomeRatioPct =
    totalFlow > 0 ? Math.round((summary.totalIncome / totalFlow) * 100) : 0;

  return (
    <div className="animate-view-enter relative flex min-h-0 flex-1 flex-col bg-monetra-lightBg dark:bg-monetra-darkBg">
      {/* Compact Unified Header + Underline Sub-Tabs */}
      <div className="shrink-0 bg-monetra-lightBg px-4 pt-4 lg:px-4 lg:pt-6 dark:bg-monetra-darkBg">
        {/* Row 1: Title + Period Pill + Expandable Search Icon + Inline + Catat */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-extrabold tracking-tight text-[#0F0F12] sm:text-2xl dark:text-[#FAFAFA]">
            Riwayat
          </h1>

          <div className="flex items-center gap-1.5">
            {subTab === "transactions" && (
              <>
                <div className="flex items-center gap-0.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard p-0.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <button
                    type="button"
                    aria-label={selectedDate ? "Hari sebelumnya" : "Bulan sebelumnya"}
                    onClick={handlePrevPeriod}
                    className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted active:scale-95 dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                  >
                    <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsPickerOpen(true)}
                    aria-label="Pilih tanggal atau bulan"
                    className="inline-flex min-h-[32px] min-w-[84px] touch-manipulation items-center justify-center gap-1.5 rounded-full px-2 py-1 text-xs font-bold tabular-nums text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                  >
                    <Calendar
                      className="h-3.5 w-3.5 text-[#52525B] dark:text-[#A1A1AA]"
                      aria-hidden="true"
                    />
                    <span>
                      {selectedDate
                        ? formatDateChipLabel(selectedDate)
                        : formatMonthLabel(month)}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={selectedDate ? "Hari berikutnya" : "Bulan berikutnya"}
                    disabled={!canGoNext}
                    onClick={handleNextPeriod}
                    className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted active:scale-95 disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                  >
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                <button
                  type="button"
                  aria-label="Cari catatan"
                  aria-expanded={isSearchOpen || searchInput.trim().length > 0}
                  onClick={() => {
                    if (isSearchOpen && !searchInput.trim()) {
                      setIsSearchOpen(false);
                    } else {
                      setIsSearchOpen(true);
                      window.requestAnimationFrame(() => {
                        searchInputRef.current?.focus();
                      });
                    }
                  }}
                  className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-full border transition-colors active:scale-95 ${
                    isSearchOpen || searchInput.trim().length > 0
                      ? "border-[#0F0F12] bg-[#0F0F12] text-white dark:border-[#FAFAFA] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                  }`}
                >
                  <Search className="h-4 w-4" aria-hidden="true" />
                </button>

                <button
                  type="button"
                  data-testid="history-quick-add-btn"
                  onClick={() => setIsQuickAddOpen(true)}
                  aria-label="Catat transaksi cepat"
                  className="inline-flex h-10 touch-manipulation items-center gap-1 rounded-full bg-[#0F0F12] px-3.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 lg:border lg:border-monetra-lightBorder lg:bg-monetra-lightCard lg:text-[#0F0F12] lg:hover:bg-monetra-lightMuted dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7] dark:lg:border-monetra-darkBorder dark:lg:bg-monetra-darkCard dark:lg:text-[#FAFAFA] dark:lg:hover:bg-monetra-darkMuted"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={2.5} aria-hidden="true" />
                  <span>Catat</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Row 2: Minimalist Underline Sub-Tabs */}
        <div
          role="tablist"
          aria-label="Bagian riwayat"
          className="mt-3 flex items-center gap-6 border-b border-monetra-lightBorder dark:border-monetra-darkBorder"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "transactions"}
            onClick={() => setSubTab("transactions")}
            className={`relative min-h-[40px] touch-manipulation border-b-2 pb-2.5 pt-1 text-sm font-bold transition-colors ${
              subTab === "transactions"
                ? "border-[#0F0F12] text-[#0F0F12] dark:border-[#FAFAFA] dark:text-[#FAFAFA]"
                : "border-transparent text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
            }`}
          >
            Catatan
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "bills"}
            onClick={() => setSubTab("bills")}
            className={`relative inline-flex min-h-[40px] touch-manipulation items-center gap-1.5 border-b-2 pb-2.5 pt-1 text-sm font-bold transition-colors ${
              subTab === "bills"
                ? "border-[#0F0F12] text-[#0F0F12] dark:border-[#FAFAFA] dark:text-[#FAFAFA]"
                : "border-transparent text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
            }`}
          >
            <span>Tagihan</span>
            {effectiveDueBills > 0 && (
              <span
                aria-label={`${effectiveDueBills} tagihan jatuh tempo`}
                className={`inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-extrabold tabular-nums ${
                  effectiveUrgentBills > 0
                    ? "bg-rose-600 text-white"
                    : "bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]"
                }`}
              >
                {effectiveDueBills}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "debts"}
            onClick={() => setSubTab("debts")}
            className={`relative inline-flex min-h-[40px] touch-manipulation items-center gap-1.5 border-b-2 pb-2.5 pt-1 text-sm font-bold transition-colors ${
              subTab === "debts"
                ? "border-[#0F0F12] text-[#0F0F12] dark:border-[#FAFAFA] dark:text-[#FAFAFA]"
                : "border-transparent text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
            }`}
          >
            <span>Pinjaman</span>
            {urgentDebtCount > 0 && (
              <span
                aria-label={`${urgentDebtCount} pinjaman butuh perhatian`}
                className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-extrabold tabular-nums text-white"
              >
                {urgentDebtCount}
              </span>
            )}
          </button>
        </div>

        {/* Expandable Search & Active Date Filter (Transactions Only) */}
        {subTab === "transactions" && (
          <>
            {(isSearchOpen || searchInput.trim().length > 0) && (
              <div className="animate-slide-up-fade mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#63636E] dark:text-[#8A8A94]"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Cari catatan..."
                    className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard py-2 pl-10 pr-10 text-sm text-[#0F0F12] placeholder:text-[#63636E] transition-colors focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:placeholder:text-[#8A8A94] dark:focus:border-[#FAFAFA]"
                  />
                  <button
                    type="button"
                    aria-label="Hapus pencarian"
                    onClick={() => {
                      setSearchInput("");
                      setDebouncedQuery("");
                      setSearchScope("all");
                      setIsSearchOpen(false);
                    }}
                    className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-[#52525B] hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                {searchInput.trim().length > 0 && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSearchScope("all")}
                      className={`min-h-[34px] rounded-full px-3 py-1 text-[11px] font-bold transition-colors ${
                        searchScope === "all"
                          ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                          : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
                      }`}
                    >
                      Semua Bulan
                    </button>
                    <button
                      type="button"
                      onClick={() => setSearchScope("month")}
                      className={`min-h-[34px] rounded-full px-3 py-1 text-[11px] font-bold transition-colors ${
                        searchScope === "month"
                          ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                          : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
                      }`}
                    >
                      Bulan Ini
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Row 3: Slim Filter Chips */}
            <div className="no-scrollbar mt-3 flex items-center gap-1.5 overflow-x-auto pb-1">
              {selectedDate && (
                <button
                  type="button"
                  onClick={() => setSelectedDate(null)}
                  className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-full bg-[#0F0F12] px-3 py-1 text-[11px] font-bold text-white hover:bg-[#27272A] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                >
                  <span>{formatDateChipLabel(selectedDate)}</span>
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              )}

              {(
                [
                  { id: "all", label: "Semua" },
                  { id: "expense", label: "Keluar" },
                  { id: "income", label: "Masuk" },
                  { id: "transfer", label: "Pindah Saldo" },
                  { id: "adjustment", label: "Penyesuaian" },
                ] as const
              ).map((chip) => {
                const active = selectedType === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setSelectedType(chip.id)}
                    className={`min-h-[32px] shrink-0 touch-manipulation rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                      active
                        ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}

              {wallets.length > 0 && (
                <span
                  className="mx-0.5 h-4 w-px shrink-0 bg-monetra-lightBorder dark:bg-monetra-darkBorder"
                  aria-hidden="true"
                />
              )}

              {wallets.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedWalletId("")}
                  className={`min-h-[32px] shrink-0 touch-manipulation rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    selectedWalletId === ""
                      ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                  }`}
                >
                  Semua Dompet
                </button>
              )}

              {wallets.map((w) => {
                const active = selectedWalletId === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() =>
                      setSelectedWalletId((prev) => (prev === w.id ? "" : w.id))
                    }
                    className={`min-h-[32px] shrink-0 touch-manipulation rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                      active
                        ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                    }`}
                  >
                    {w.name}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      {subTab === "debts" ? (
        <DebtsSubTab
          token={token}
          wallets={wallets}
          onUnauthorized={onUnauthorized}
          initialPayDebtId={initialPayDebtId}
          onConsumedInitialPayDebtId={onConsumedPayIntent}
          onRemindersChanged={onRemindersChanged}
        />
      ) : subTab === "bills" ? (
        <RecurringBillsSubTab
          token={token}
          wallets={wallets}
          onUnauthorized={onUnauthorized}
          onSummaryCountsChange={setBillCounts}
        />
      ) : (
        <>
          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto px-4 pb-24 pt-3 lg:pb-10">
            {/* Slim 1-Row Summary Strip + Thin Ratio Bar */}
            {!(errorMsg && transactions.length === 0 && summary.count === 0) && (
              <div className="mb-4 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-xs">
                  <div className="flex items-center gap-2 text-[#52525B] dark:text-[#A1A1AA]">
                    <span className="font-semibold">
                      {isGlobalSearchActive
                        ? "Hasil semua bulan"
                        : selectedDate
                          ? formatDateChipLabel(selectedDate)
                          : formatMonthLabel(month)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                      {summary.count} catatan
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="font-medium text-[#63636E] dark:text-[#8A8A94]">
                        Masuk
                      </span>
                      <span
                        data-testid="history-summary-income"
                        className="font-extrabold text-[#047857] dark:text-[#34D399]"
                      >
                        {maskAmount(`+${formatRupiah(summary.totalIncome)}`)}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="font-medium text-[#63636E] dark:text-[#8A8A94]">
                        Keluar
                      </span>
                      <span
                        data-testid="history-summary-expense"
                        className="font-extrabold text-[#BE123C] dark:text-[#FB7185]"
                      >
                        {maskAmount(`-${formatRupiah(summary.totalExpense)}`)}
                      </span>
                    </span>
                  </div>
                </div>

                {totalFlow > 0 && (
                  <div
                    aria-hidden="true"
                    className="mt-2.5 flex h-1 w-full overflow-hidden rounded-full bg-monetra-lightMuted dark:bg-monetra-darkMuted"
                  >
                    <div
                      className="h-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${incomeRatioPct}%` }}
                    />
                    <div
                      className="h-full bg-rose-500 transition-all duration-300"
                      style={{ width: `${100 - incomeRatioPct}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Error State */}
            {errorMsg && (
              <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{errorMsg}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void loadPage(0, false)}
                  className="shrink-0 font-bold underline"
                >
                  Coba Lagi
                </button>
              </div>
            )}

            {/* Loading State */}
            {isLoading ? (
              <div className="space-y-2.5">
                {[1, 2, 3, 4].map((idx) => (
                  <div
                    key={idx}
                    className="h-14 animate-pulse rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
                  />
                ))}
              </div>
            ) : transactions.length === 0 && !errorMsg ? (
              <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-8 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-monetra-lightMuted text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]">
                  <ReceiptText className="h-6 w-6" aria-hidden="true" />
                </div>
                <h2 className="mt-3 text-sm font-extrabold text-[#0F0F12] dark:text-[#FAFAFA]">
                  Belum ada catatan
                </h2>
                <p className="mt-1 text-xs text-[#63636E] dark:text-[#8A8A94]">
                  {debouncedQuery || selectedWalletId || selectedType !== "all"
                    ? "Tidak ada catatan yang cocok dengan filter aktif."
                    : `Belum ada catatan di ${formatMonthLabel(month)}.`}
                </p>
                {!debouncedQuery && !selectedWalletId && selectedType === "all" && (
                  <button
                    type="button"
                    onClick={() => onGoToChatWithPrompt("Kopi 20rb")}
                    className="mt-4 inline-flex min-h-[42px] touch-manipulation items-center justify-center rounded-full bg-[#0F0F12] px-5 py-2.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                  >
                    Catat di Chat
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-5">
                {/* Desktop Multi-Column Bank Statement Table Header */}
                <div
                  aria-hidden="true"
                  className="hidden lg:grid lg:grid-cols-[minmax(0,2.2fr)_minmax(0,1fr)_minmax(0,0.85fr)_92px_minmax(120px,auto)_32px] lg:items-center lg:gap-4 lg:px-4 lg:text-[11px] lg:font-bold lg:uppercase lg:tracking-wider lg:text-[#63636E] dark:lg:text-[#8A8A94]"
                >
                  <span>Deskripsi</span>
                  <span>Kategori</span>
                  <span>Dompet</span>
                  <span>Waktu</span>
                  <span className="text-right">Nominal</span>
                  <span />
                </div>

                {groupedTransactions.map((group) => (
                  <section key={group.dateKey}>
                    <h2 className="mb-1.5 px-1 text-xs font-bold text-[#63636E] dark:text-[#8A8A94]">
                      {group.header}
                    </h2>
                    <div className="overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                      {group.items.map((tx, idx) => {
                        const isIncome = tx.type === "income";
                        const isExpense = tx.type === "expense";
                        const isTransfer = tx.type === "transfer";
                        const isAdjustment = tx.type === "adjustment";
                        const adjSign = isAdjustment
                          ? resolveAdjustmentSign(tx)
                          : null;

                        return (
                          <button
                            key={tx.id}
                            type="button"
                            onClick={() => setEditingTx(tx)}
                            className={`group flex min-h-[60px] w-full touch-manipulation items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted lg:grid lg:min-h-[54px] lg:grid-cols-[minmax(0,2.2fr)_minmax(0,1fr)_minmax(0,0.85fr)_92px_minmax(120px,auto)_32px] lg:items-center lg:gap-4 lg:px-4 dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted ${
                              idx > 0
                                ? "border-t border-monetra-lightBorder dark:border-monetra-darkBorder"
                                : ""
                            }`}
                          >
                            {/* Col 1: Icon + Description (and mobile metadata subtitle) */}
                            <div className="flex min-w-0 flex-1 items-center gap-3">
                              <div
                                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl text-sm lg:h-9 lg:w-9 ${
                                  isIncome
                                    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                    : isExpense
                                      ? "bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]"
                                      : isAdjustment
                                        ? adjSign === "positive"
                                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                          : "bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                                        : "bg-monetra-lightMuted text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]"
                                }`}
                              >
                                {tx.categoryIcon && !isAdjustment ? (
                                  <span aria-hidden="true">{tx.categoryIcon}</span>
                                ) : isIncome ? (
                                  <ArrowDownLeft
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                  />
                                ) : isExpense ? (
                                  <ArrowUpRight
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                  />
                                ) : isTransfer ? (
                                  <ArrowLeftRight
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <SlidersHorizontal
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                  />
                                )}
                              </div>

                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                                  {tx.description}
                                </div>
                                {/* Mobile-only inline metadata */}
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-[#63636E] lg:hidden dark:text-[#8A8A94]">
                                  <span className="font-semibold text-[#52525B] dark:text-[#A1A1AA]">
                                    {tx.walletName}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span className="truncate">
                                    {isAdjustment ? "Penyesuaian" : tx.categoryName}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span className="tabular-nums">
                                    {isGlobalSearchActive
                                      ? `${formatDateChipLabel(group.dateKey)} · ${tx.timeStr} WIB`
                                      : `${tx.timeStr} WIB`}
                                  </span>
                                </div>
                              </div>
                            </div>

                            {/* Col 2 (Desktop): Category */}
                            <div className="hidden min-w-0 lg:block">
                              {isAdjustment ? (
                                <span className="inline-flex rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                                  Penyesuaian
                                </span>
                              ) : (
                                <span className="block truncate text-xs font-medium text-[#52525B] dark:text-[#A1A1AA]">
                                  {tx.categoryName}
                                </span>
                              )}
                            </div>

                            {/* Col 3 (Desktop): Wallet */}
                            <div className="hidden min-w-0 lg:block">
                              <span className="inline-flex max-w-full truncate rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-semibold text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                                {tx.walletName}
                              </span>
                            </div>

                            {/* Col 4 (Desktop): Time WIB */}
                            <div className="hidden text-xs font-medium tabular-nums text-[#63636E] lg:block dark:text-[#8A8A94]">
                              {isGlobalSearchActive
                                ? `${formatDateChipLabel(group.dateKey)} ${tx.timeStr}`
                                : `${tx.timeStr} WIB`}
                            </div>

                            {/* Col 5: Amount */}
                            <div
                              data-testid={`history-tx-amount-${tx.id}`}
                              className={`shrink-0 text-right text-sm font-extrabold tabular-nums ${
                                isIncome || tx.type === "pelunasan"
                                  ? "text-[#047857] dark:text-[#34D399]"
                                  : isExpense || tx.type === "talangan"
                                    ? "text-[#BE123C] dark:text-[#FB7185]"
                                    : isAdjustment
                                      ? adjSign === "positive"
                                        ? "text-[#047857] dark:text-[#34D399]"
                                        : "text-amber-800 dark:text-amber-300"
                                      : "text-[#0F0F12] dark:text-[#FAFAFA]"
                              }`}
                            >
                              {maskAmount(
                                `${
                                  isIncome || tx.type === "pelunasan"
                                    ? "+"
                                    : isExpense || tx.type === "talangan"
                                      ? "-"
                                      : isAdjustment
                                        ? adjSign === "positive"
                                          ? "+"
                                          : "-"
                                        : ""
                                }${formatRupiah(tx.amount)}`,
                              )}
                            </div>

                            {/* Col 6 (Desktop): Subtle hover edit indicator */}
                            <div className="hidden justify-end lg:flex">
                              <span className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 dark:text-[#8A8A94]">
                                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ))}

                {hasMore && (
                  <button
                    type="button"
                    disabled={isLoadingMore}
                    onClick={() => void loadPage(transactions.length, true)}
                    className="flex min-h-[46px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard py-3 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.98] disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                  >
                    {isLoadingMore && (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    )}
                    <span>
                      {isLoadingMore ? "Memuat..." : "Muat Lebih Banyak"}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Edit & Delete Bottom Sheet */}
          {editingTx && (
            <TransactionEditSheet
              tx={editingTx}
              wallets={wallets}
              categories={categories}
              token={token}
              onUnauthorized={onUnauthorized}
              onClose={() => setEditingTx(null)}
              onSaved={() => {
                setEditingTx(null);
                notifyDataChanged();
              }}
              onRefreshStale={notifyDataChanged}
            />
          )}

          <PeriodPickerSheet
            isOpen={isPickerOpen}
            mode="calendar"
            selectedMonth={month}
            selectedDate={selectedDate}
            activeDaysInMonth={activeDaysInMonth}
            onLoadActiveDays={handleLoadActiveDays}
            onSelectMonth={(nextMonth) => {
              setSelectedDate(null);
              setMonth(nextMonth);
            }}
            onSelectDate={(nextDate) => {
              setSelectedDate(nextDate);
              setMonth(nextDate.slice(0, 7));
            }}
            onClose={() => setIsPickerOpen(false)}
          />

          <QuickAddSheet
            isOpen={isQuickAddOpen}
            onClose={() => setIsQuickAddOpen(false)}
            token={token}
            onUnauthorized={onUnauthorized}
            initialWallets={wallets}
            initialCategories={categories}
            onSaved={(msg) => {
              setIsQuickAddOpen(false);
              setToastMsg(msg);
              notifyDataChanged();
            }}
          />

          {toastMsg && (
            <div
              role="status"
              className="pointer-events-none absolute bottom-6 left-1/2 z-30 -translate-x-1/2 rounded-full bg-[#0F0F12] px-4 py-2 text-xs font-bold text-white shadow-lg dark:bg-[#FAFAFA] dark:text-[#09090B]"
            >
              {toastMsg}
            </div>
          )}
        </>
      )}
    </div>
  );
}

interface TransactionEditSheetProps {
  tx: WebTransactionItem;
  wallets: WebTransactionWallet[];
  categories: WebTransactionCategory[];
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: () => void;
  onRefreshStale?: () => void;
}

function TransactionEditSheet({
  tx,
  wallets,
  categories,
  token,
  onUnauthorized,
  onClose,
  onSaved,
  onRefreshStale,
}: TransactionEditSheetProps) {
  const isDebtLinkedType = tx.type === "talangan" || tx.type === "pelunasan";
  const isProtectedType =
    tx.type === "transfer" || tx.type === "adjustment" || isDebtLinkedType;
  const initialWib = toWibParts(tx.transactionDate);

  const [type, setType] = useState<WebTransactionItem["type"]>(tx.type);
  const [amountStr, setAmountStr] = useState<string>(String(tx.amount));
  const [description, setDescription] = useState<string>(tx.description);
  const [walletId, setWalletId] = useState<string>(tx.walletId);
  const [categoryId, setCategoryId] = useState<string>(tx.categoryId ?? "");
  const [dateStr, setDateStr] = useState<string>(initialWib.dateKey);
  const [timeStr, setTimeStr] = useState<string>(initialWib.timeStr);

  const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isSubmitting, onClose]);

  const canonicalCategoryOptions = useMemo(() => {
    const names =
      type === "income"
        ? INCOME_CATEGORIES
        : type === "expense"
          ? EXPENSE_CATEGORIES
          : [];
    const options: Array<{ id: string; label: string }> = [];
    for (const name of names) {
      const matched = categories.find(
        (c) =>
          c.type === type && c.name.toLowerCase() === name.toLowerCase(),
      );
      if (matched) {
        options.push({
          id: matched.id,
          label: matched.icon ? `${matched.icon} ${name}` : name,
        });
      }
    }
    if (
      categoryId &&
      !options.some((opt) => opt.id === categoryId)
    ) {
      const current = categories.find((c) => c.id === categoryId);
      if (current) {
        options.push({
          id: current.id,
          label: current.icon
            ? `${current.icon} ${current.name}`
            : current.name,
        });
      }
    }
    return options;
  }, [categories, type, categoryId]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const cleanDesc = description.trim();
    if (!cleanDesc) {
      setFormError("Keterangan tidak boleh kosong.");
      return;
    }

    const parsedAmount = Number(amountStr.replace(/[^\d]/g, ""));
    if (!Number.isInteger(parsedAmount) || parsedAmount <= 0) {
      setFormError("Nominal harus berupa angka lebih dari 0.");
      return;
    }

    if (!dateStr || !timeStr) {
      setFormError("Tanggal dan waktu wajib diisi.");
      return;
    }

    const isoDate = `${dateStr}T${timeStr}:00+07:00`;
    if (Number.isNaN(Date.parse(isoDate))) {
      setFormError("Format tanggal atau waktu tidak valid.");
      return;
    }

    setIsSubmitting(true);
    setFormError(null);
    try {
      await updateTransaction(
        token,
        tx.id,
        {
          description: cleanDesc,
          amount: isProtectedType ? tx.amount : parsedAmount,
          type: isProtectedType ? tx.type : type,
          categoryId: categoryId || null,
          walletId: isProtectedType ? tx.walletId : walletId,
          transactionDate: isoDate,
        },
        onUnauthorized,
      );
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        onRefreshStale?.();
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menyimpan perubahan."),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setFormError(null);
    try {
      await deleteTransaction(token, tx.id, onUnauthorized);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        onRefreshStale?.();
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menghapus catatan."),
      );
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Ubah catatan"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade max-h-[90dvh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Ubah Catatan
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {isProtectedType && (
          <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            {isDebtLinkedType
              ? `Catatan ${tx.type === "talangan" ? "talangan" : "pelunasan"} hanya bisa diubah keterangan, kategori, dan tanggalnya. Untuk ubah nominal atau membatalkan, kelola melalui tab Hutang & Piutang.`
              : `Catatan ${tx.type === "transfer" ? "pindah saldo" : "penyesuaian saldo"} hanya bisa diubah keterangan, kategori, dan tanggalnya. Untuk ubah nominal, hapus lalu catat ulang.`}
          </div>
        )}

        {formError && (
          <div className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {formError}
          </div>
        )}

        <form onSubmit={handleSave} className="mt-4 space-y-3.5">
          {/* Type */}
          {!isProtectedType && (
            <div className="grid grid-cols-2 gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              {(
                [
                  { id: "expense", label: "Uang Keluar" },
                  { id: "income", label: "Uang Masuk" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setType(opt.id)}
                  className={`min-h-[38px] rounded-full py-2 text-xs font-bold transition-colors ${
                    type === opt.id
                      ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "text-[#52525B] dark:text-[#A1A1AA]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {/* Amount */}
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              Nominal (Rp)
            </label>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              disabled={isProtectedType || isSubmitting}
              value={amountStr}
              onChange={(e) => setAmountStr(e.target.value)}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm font-bold tabular-nums text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
            />
          </div>

          {/* Description */}
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              Keterangan
            </label>
            <input
              type="text"
              maxLength={255}
              disabled={isSubmitting}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
            />
          </div>

          {/* Wallet & Category */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Dompet
              </label>
              <select
                disabled={isProtectedType || isSubmitting}
                value={walletId}
                onChange={(e) => setWalletId(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
              >
                {wallets.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Kategori
              </label>
              <select
                disabled={isSubmitting}
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
              >
                <option value="">Otomatis (Monetra pilih)</option>
                {canonicalCategoryOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Date & Time WIB */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Tanggal (WIB)
              </label>
              <input
                type="date"
                disabled={isSubmitting}
                value={dateStr}
                onChange={(e) => setDateStr(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm tabular-nums text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Jam (WIB)
              </label>
              <input
                type="time"
                disabled={isSubmitting}
                value={timeStr}
                onChange={(e) => setTimeStr(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm tabular-nums text-slate-900 transition-colors focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
              />
            </div>
          </div>

          {/* 2-Step Delete Confirmation or Action Row */}
          {isDebtLinkedType ? (
            <div className="space-y-2.5 pt-1">
              <p
                data-testid="debt-linked-delete-hint"
                className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-[11px] font-medium text-slate-600 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300"
              >
                Kelola/batalkan melalui tab Hutang &amp; Piutang agar saldo dan
                catatan piutang tetap sinkron.
              </p>
              <button
                type="submit"
                disabled={isSubmitting}
                className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] py-3 text-sm font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
              >
                {isSubmitting && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>Simpan</span>
              </button>
            </div>
          ) : confirmingDelete ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-3.5 dark:border-rose-900/60 dark:bg-rose-950/40">
              <p className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                Yakin hapus catatan ini? Saldo dompet otomatis dikembalikan ke
                semula.
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setConfirmingDelete(false)}
                  className="min-h-[40px] flex-1 rounded-xl border border-monetra-lightBorder bg-white py-2 text-xs font-bold text-slate-700 disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleDelete()}
                  className="flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-600 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
                >
                  {isSubmitting && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span>Ya, Hapus</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setConfirmingDelete(true)}
                className="flex min-h-[48px] touch-manipulation items-center justify-center gap-1.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-60 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span>Hapus Catatan</span>
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="flex min-h-[48px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] py-3 text-sm font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
              >
                {isSubmitting && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>Simpan</span>
              </button>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
