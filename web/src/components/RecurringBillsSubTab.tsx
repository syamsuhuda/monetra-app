import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bell,
  CalendarClock,
  CheckCircle2,
  Loader2,
  PauseCircle,
  Pencil,
  PlayCircle,
  Plus,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { useFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  createRecurringBill,
  deleteRecurringBill,
  fetchCategories,
  fetchRecurringBills,
  payRecurringBill,
  toFriendlyErrorMessage,
  updateRecurringBill,
  type UpdateRecurringBillPayload,
} from "../lib/api";
import { formatRupiah } from "../lib/currency";
import type {
  RecurringBillItem,
  RecurringBillsSummary,
  WebTransactionCategory,
  WebTransactionWallet,
} from "../types/chat";
import { generateIdempotencyKey } from "../utils/idempotency";

interface RecurringBillsSubTabProps {
  token: string;
  wallets: WebTransactionWallet[];
  onUnauthorized: () => void;
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const CYCLE_PRESETS = [
  { label: "Bulanan", months: 1 },
  { label: "2 Bln", months: 2 },
  { label: "3 Bln", months: 3 },
  { label: "6 Bln", months: 6 },
  { label: "Tahunan", months: 12 },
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

function getTodayWibYmd(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}-${String(wib.getUTCDate()).padStart(2, "0")}`;
}

function formatYmdId(ymd: string): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  const idx = Number.parseInt(m[2], 10) - 1;
  return `${Number.parseInt(m[3], 10)} ${MONTH_SHORT_ID[idx] ?? m[2]} ${m[1]}`;
}

function extractDayFromYmd(ymd: string): number {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 1;
  const d = Number.parseInt(m[3], 10);
  return d >= 1 && d <= 31 ? d : 1;
}

function parseAmountInput(raw: string): number {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return 0;
  return Number.parseInt(digits, 10) || 0;
}

function formatDigitsGrouped(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return Number.parseInt(digits, 10).toLocaleString("id-ID");
}

function defaultRemindersForInterval(months: number): number[] {
  return months >= 2 ? [7, 1, 0] : [1, 0];
}

function formatReminderBadges(days: number[]): string {
  return days
    .map((d) => (d === 0 ? "Hari-H" : `H-${d}`))
    .join(", ");
}

function parseCustomReminderInput(raw: string): number[] | null {
  const parts = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const unique = new Set<number>();
  for (const p of parts) {
    const clean = p.replace(/^h-/i, "");
    const n = Number.parseInt(clean, 10);
    if (!Number.isInteger(n) || n < 0 || n > 60) return null;
    unique.add(n);
  }
  return Array.from(unique).sort((a, b) => b - a);
}

export function RecurringBillsSubTab({
  token,
  wallets,
  onUnauthorized,
}: RecurringBillsSubTabProps) {
  const { dataVersion, financeVersion, notifyDataChanged, isBalanceHidden } =
    useFinancialData();
  const financeSyncVersion = financeVersion ?? dataVersion;
  const [bills, setBills] = useState<RecurringBillItem[]>([]);
  const [summary, setSummary] = useState<RecurringBillsSummary | null>(null);
  const [categories, setCategories] = useState<WebTransactionCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Create / Edit sheet state
  const [formOpen, setFormOpen] = useState(false);
  const [editingBill, setEditingBill] = useState<RecurringBillItem | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [intervalMonths, setIntervalMonths] = useState<number>(1);
  const [customIntervalStr, setCustomIntervalStr] = useState("1");
  const [nextDueDate, setNextDueDate] = useState(getTodayWibYmd());
  const [dueDay, setDueDay] = useState<number>(extractDayFromYmd(getTodayWibYmd()));
  const [dueDayTouched, setDueDayTouched] = useState(false);
  const [reminderPreset, setReminderPreset] = useState<"short" | "long" | "custom">("short");
  const [customReminderStr, setCustomReminderStr] = useState("7, 1, 0");
  const [selectedWalletId, setSelectedWalletId] = useState<string>("");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("");
  const [notesInput, setNotesInput] = useState("");
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Pay confirmation modal state
  const [payingBill, setPayingBill] = useState<RecurringBillItem | null>(null);
  const [payWalletId, setPayWalletId] = useState("");
  const [payAmountInput, setPayAmountInput] = useState("");
  const [payDateInput, setPayDateInput] = useState(getTodayWibYmd());
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const payIdempotencyKeyRef = useRef<string>("");
  const paySubmittingRef = useRef<boolean>(false);
  const formSubmittingRef = useRef<boolean>(false);
  const hasLoadedOnceRef = useRef<boolean>(false);
  const loadSeqRef = useRef<number>(0);

  const shouldRefreshStale = (err: unknown): boolean =>
    err instanceof ApiError &&
    [400, 404, 409, 422].includes(err.status) &&
    err.code !== "REQUEST_IN_PROGRESS" &&
    err.code !== "DUPLICATE_TRANSACTION_DETECTED";

  // Action busy state for toggle/delete
  const [busyBillId, setBusyBillId] = useState<string | null>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      const seq = ++loadSeqRef.current;
      if (!hasLoadedOnceRef.current) {
        setLoading(true);
      }
      setErrorMsg(null);
      try {
        const [billsRes, catsRes] = await Promise.all([
          fetchRecurringBills(token, onUnauthorized, { signal }),
          fetchCategories(token, onUnauthorized).catch(() => null),
        ]);
        if (signal?.aborted || seq !== loadSeqRef.current) return;
        hasLoadedOnceRef.current = true;
        setBills(billsRes.bills);
        setSummary(billsRes.summary);
        if (catsRes) {
          setCategories(catsRes.filter((c) => c.type === "expense"));
        }
      } catch (err) {
        if (signal?.aborted || seq !== loadSeqRef.current) return;
        setErrorMsg(toFriendlyErrorMessage(err));
      } finally {
        if (!signal?.aborted && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [token, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData, financeSyncVersion]);

  const activeBills = useMemo(() => bills.filter((b) => b.isActive), [bills]);
  const pausedBills = useMemo(() => bills.filter((b) => !b.isActive), [bills]);

  const openCreateForm = () => {
    const today = getTodayWibYmd();
    setEditingBill(null);
    setNameInput("");
    setAmountInput("");
    setIntervalMonths(1);
    setCustomIntervalStr("1");
    setNextDueDate(today);
    setDueDay(extractDayFromYmd(today));
    setDueDayTouched(false);
    setReminderPreset("short");
    setCustomReminderStr("1, 0");
    setSelectedWalletId(wallets[0]?.id ?? "");
    setSelectedCategoryId("");
    setNotesInput("");
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (bill: RecurringBillItem) => {
    setEditingBill(bill);
    setNameInput(bill.name);
    setAmountInput(bill.amount.toLocaleString("id-ID"));
    setIntervalMonths(bill.intervalMonths);
    setCustomIntervalStr(String(bill.intervalMonths));
    setNextDueDate(bill.nextDueDate);
    setDueDay(bill.dueDay);
    setDueDayTouched(true);
    const remKey = bill.reminderDaysBefore.join(",");
    if (remKey === "1,0") {
      setReminderPreset("short");
    } else if (remKey === "7,1,0") {
      setReminderPreset("long");
    } else {
      setReminderPreset("custom");
    }
    setCustomReminderStr(bill.reminderDaysBefore.join(", "));
    setSelectedWalletId(bill.defaultWalletId ?? "");
    setSelectedCategoryId(bill.categoryId ?? "");
    setNotesInput(bill.notes ?? "");
    setFormError(null);
    setFormOpen(true);
  };

  const handleSelectCycleMonths = (months: number) => {
    const safeMonths = Math.max(1, Math.min(120, Math.round(months) || 1));
    setIntervalMonths(safeMonths);
    setCustomIntervalStr(String(safeMonths));
    if (!editingBill) {
      const def = defaultRemindersForInterval(safeMonths);
      setReminderPreset(safeMonths >= 2 ? "long" : "short");
      setCustomReminderStr(def.join(", "));
    }
  };

  const handleNextDueDateChange = (nextDate: string) => {
    setNextDueDate(nextDate);
    if (!dueDayTouched || !editingBill) {
      setDueDay(extractDayFromYmd(nextDate));
    }
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (formSubmittingRef.current || formSubmitting) return;
    setFormError(null);

    const cleanName = nameInput.trim();
    const numericAmount = parseAmountInput(amountInput);
    const parsedInterval = Number.parseInt(customIntervalStr, 10);

    if (!cleanName) {
      setFormError("Nama tagihan wajib diisi.");
      return;
    }
    if (numericAmount <= 0) {
      setFormError("Nominal estimasi harus lebih dari Rp0.");
      return;
    }
    if (!Number.isInteger(parsedInterval) || parsedInterval < 1 || parsedInterval > 120) {
      setFormError("Siklus bulan harus antara 1 sampai 120.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDueDate)) {
      setFormError("Tanggal jatuh tempo tidak valid.");
      return;
    }
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
      setFormError("Tanggal jangkar (due day) harus antara 1 sampai 31.");
      return;
    }

    let reminderDaysBefore: number[];
    if (reminderPreset === "short") {
      reminderDaysBefore = [1, 0];
    } else if (reminderPreset === "long") {
      reminderDaysBefore = [7, 1, 0];
    } else {
      const parsedRem = parseCustomReminderInput(customReminderStr);
      if (!parsedRem) {
        setFormError("Format pengingat custom tidak valid. Contoh: 7, 1, 0");
        return;
      }
      reminderDaysBefore = parsedRem;
    }

    formSubmittingRef.current = true;
    setFormSubmitting(true);
    try {
      const nextWalletId = selectedWalletId || null;
      const nextCategoryId = selectedCategoryId || null;
      const nextNotes = notesInput.trim() || null;

      if (editingBill) {
        // Send ONLY dirty fields + optimistic lock token so editing metadata never rewinds nextDueDate
        const dirtyPatch: UpdateRecurringBillPayload = {};
        if (cleanName !== editingBill.name) dirtyPatch.name = cleanName;
        if (numericAmount !== editingBill.amount) dirtyPatch.amount = numericAmount;
        if (parsedInterval !== editingBill.intervalMonths) {
          dirtyPatch.intervalMonths = parsedInterval;
        }
        if (dueDay !== editingBill.dueDay) dirtyPatch.dueDay = dueDay;
        if (nextDueDate !== editingBill.nextDueDate) {
          dirtyPatch.nextDueDate = nextDueDate;
        }
        if (
          reminderDaysBefore.join(",") !== editingBill.reminderDaysBefore.join(",")
        ) {
          dirtyPatch.reminderDaysBefore = reminderDaysBefore;
        }
        if (nextWalletId !== (editingBill.defaultWalletId ?? null)) {
          dirtyPatch.defaultWalletId = nextWalletId;
        }
        if (nextCategoryId !== (editingBill.categoryId ?? null)) {
          dirtyPatch.categoryId = nextCategoryId;
        }
        if (nextNotes !== (editingBill.notes ?? null)) {
          dirtyPatch.notes = nextNotes;
        }

        if (Object.keys(dirtyPatch).length === 0) {
          setFormOpen(false);
          return;
        }

        if (editingBill.updatedAt) {
          dirtyPatch.expectedUpdatedAt = editingBill.updatedAt;
        }

        await updateRecurringBill(token, editingBill.id, dirtyPatch, onUnauthorized);
        setStatusBanner(`Tagihan "${cleanName}" diperbarui.`);
      } else {
        await createRecurringBill(
          token,
          {
            name: cleanName,
            amount: numericAmount,
            intervalMonths: parsedInterval,
            dueDay,
            nextDueDate,
            reminderDaysBefore,
            defaultWalletId: nextWalletId,
            categoryId: nextCategoryId,
            notes: nextNotes,
          },
          onUnauthorized,
        );
        setStatusBanner(`Tagihan rutin "${cleanName}" ditambahkan.`);
      }
      setFormOpen(false);
      notifyDataChanged();
    } catch (err) {
      if (shouldRefreshStale(err)) {
        notifyDataChanged();
      }
      setFormError(toFriendlyErrorMessage(err));
    } finally {
      formSubmittingRef.current = false;
      setFormSubmitting(false);
    }
  };

  const openPayModal = (bill: RecurringBillItem) => {
    setPayingBill(bill);
    const defaultW =
      bill.defaultWalletId && wallets.some((w) => w.id === bill.defaultWalletId)
        ? bill.defaultWalletId
        : wallets[0]?.id ?? "";
    setPayWalletId(defaultW);
    setPayAmountInput(bill.amount.toLocaleString("id-ID"));
    setPayDateInput(getTodayWibYmd());
    setPayError(null);
    paySubmittingRef.current = false;
    payIdempotencyKeyRef.current = generateIdempotencyKey();
  };

  const handleConfirmPay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingBill || paySubmittingRef.current || paySubmitting) return;
    setPayError(null);

    if (!payWalletId) {
      setPayError("Pilih dompet pembayaran terlebih dahulu.");
      return;
    }
    const actualAmount = parseAmountInput(payAmountInput);
    if (actualAmount <= 0) {
      setPayError("Nominal bayar aktual harus lebih dari Rp0.");
      return;
    }

    paySubmittingRef.current = true;
    setPaySubmitting(true);
    try {
      const res = await payRecurringBill(
        token,
        payingBill.id,
        {
          walletId: payWalletId,
          actualAmount,
          paidDate: payDateInput,
          expectedCycleDueDate: payingBill.nextDueDate,
        },
        onUnauthorized,
        payIdempotencyKeyRef.current,
      );
      setStatusBanner(
        `${res.payment.billName} dibayar ${formatRupiah(res.payment.amountPaid)} (${res.payment.walletName}). Jatuh tempo berikutnya: ${formatYmdId(res.payment.nextDueDate)}.`,
      );
      setPayingBill(null);
      notifyDataChanged();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        payIdempotencyKeyRef.current = generateIdempotencyKey();
      }
      if (shouldRefreshStale(err)) {
        notifyDataChanged();
      }
      if (err instanceof ApiError && err.code === "INSUFFICIENT_BALANCE") {
        setPayError(err.message);
      } else {
        setPayError(toFriendlyErrorMessage(err));
      }
    } finally {
      paySubmittingRef.current = false;
      setPaySubmitting(false);
    }
  };

  const handleToggleActive = async (bill: RecurringBillItem) => {
    setBusyBillId(bill.id);
    setStatusBanner(null);
    try {
      await updateRecurringBill(
        token,
        bill.id,
        {
          isActive: !bill.isActive,
          ...(bill.updatedAt ? { expectedUpdatedAt: bill.updatedAt } : {}),
        },
        onUnauthorized,
      );
      setStatusBanner(
        bill.isActive
          ? `Tagihan "${bill.name}" dijeda.`
          : `Tagihan "${bill.name}" diaktifkan kembali.`,
      );
      notifyDataChanged();
    } catch (err) {
      if (shouldRefreshStale(err)) {
        notifyDataChanged();
      }
      setErrorMsg(toFriendlyErrorMessage(err));
    } finally {
      setBusyBillId(null);
    }
  };

  const handleDeleteBill = async (bill: RecurringBillItem) => {
    setBusyBillId(bill.id);
    setStatusBanner(null);
    try {
      await deleteRecurringBill(token, bill.id, onUnauthorized);
      setStatusBanner(`Jadwal tagihan "${bill.name}" dihapus (riwayat transaksi tetap aman).`);
      notifyDataChanged();
    } catch (err) {
      if (shouldRefreshStale(err)) {
        notifyDataChanged();
      }
      setErrorMsg(toFriendlyErrorMessage(err));
    } finally {
      setBusyBillId(null);
    }
  };

  const renderDueBadge = (bill: RecurringBillItem) => {
    if (!bill.isActive) {
      return (
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-500 dark:bg-slate-800 dark:text-slate-400">
          Dijeda
        </span>
      );
    }
    if (bill.daysUntilDue < 0) {
      return (
        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700 dark:bg-rose-950/80 dark:text-rose-300">
          {bill.dueStatusLabel}
        </span>
      );
    }
    if (bill.daysUntilDue === 0) {
      return (
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
          Hari ini
        </span>
      );
    }
    if (bill.daysUntilDue <= 3) {
      return (
        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
          {bill.dueStatusLabel}
        </span>
      );
    }
    return (
      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
        {bill.dueStatusLabel}
      </span>
    );
  };

  const renderBillCard = (bill: RecurringBillItem) => {
    const isBusy = busyBillId === bill.id;
    return (
      <div
        key={bill.id}
        className={`rounded-3xl border p-4 shadow-sm transition-opacity ${
          bill.isActive
            ? "border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
            : "border-slate-200/70 bg-slate-50/70 opacity-75 dark:border-slate-800 dark:bg-slate-900/50"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-sm font-bold text-slate-900 dark:text-slate-50">
                {bill.name}
              </h3>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {bill.cycleLabel}
              </span>
              {renderDueBadge(bill)}
            </div>
            <p className="mt-1 text-base font-extrabold tabular-nums text-slate-900 dark:text-slate-50">
              {isBalanceHidden ? "Rp••••••" : formatRupiah(bill.amount)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => openEditForm(bill)}
              aria-label={`Edit ${bill.name}`}
              className="rounded-xl p-2 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleToggleActive(bill)}
              aria-label={bill.isActive ? `Jeda ${bill.name}` : `Aktifkan ${bill.name}`}
              className="rounded-xl p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800"
            >
              {bill.isActive ? (
                <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <PlayCircle className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDeleteBill(bill)}
              aria-label={`Hapus ${bill.name}`}
              className="rounded-xl p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 dark:hover:bg-rose-950/40"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
          <span className="inline-flex items-center gap-1">
            <CalendarClock className="h-3 w-3" aria-hidden="true" />
            Jatuh tempo: <strong className="text-slate-700 dark:text-slate-200">{formatYmdId(bill.nextDueDate)}</strong>
          </span>
          {bill.defaultWalletName && (
            <span className="inline-flex items-center gap-1">
              <Wallet className="h-3 w-3" aria-hidden="true" />
              {bill.defaultWalletName}
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <Bell className="h-3 w-3" aria-hidden="true" />
            {formatReminderBadges(bill.reminderDaysBefore)}
          </span>
        </div>

        {bill.notes && (
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
            {bill.notes}
          </p>
        )}

        {bill.isActive && (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => openPayModal(bill)}
              className="flex w-full items-center justify-center gap-1.5 rounded-2xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-sm active:scale-[0.98] hover:bg-emerald-700"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              Tandai Dibayar
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 pb-24 pt-4">
      {/* Monthly Commitment Summary Card */}
      <div className="mb-4 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Komitmen Tagihan Bulan Ini
            </p>
            <p className="mt-1 text-xl font-extrabold tabular-nums text-slate-900 dark:text-slate-50">
              {isBalanceHidden
                ? "Rp••••••"
                : formatRupiah(summary?.dueThisMonthTotal ?? 0)}
            </p>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              {summary?.dueThisMonthCount ?? 0} tagihan jatuh tempo bulan ini •{" "}
              {summary?.activeCount ?? 0} aktif
            </p>
          </div>
          <button
            type="button"
            onClick={openCreateForm}
            className="inline-flex shrink-0 items-center gap-1 rounded-2xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-sm active:scale-95 hover:bg-emerald-700"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Tambah
          </button>
        </div>
      </div>

      {statusBanner && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/60 dark:text-emerald-200">
          <span>{statusBanner}</span>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label="Tutup pesan"
            className="rounded p-0.5 hover:bg-emerald-200/40"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="mb-3 flex items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200">
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loading && !hasLoadedOnceRef.current ? (
        <div className="flex items-center justify-center py-12 text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : bills.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 px-6 py-10 text-center dark:border-slate-700">
          <CalendarClock className="mx-auto h-8 w-8 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-bold text-slate-700 dark:text-slate-200">
            Belum ada tagihan rutin
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Catat langganan bulanan, sewa VPS per 3 bulan, atau domain tahunan untuk pengingat otomatis WA pukul 08:00 WIB.
          </p>
          <button
            type="button"
            onClick={openCreateForm}
            className="mt-4 inline-flex items-center gap-1.5 rounded-2xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Tambah Tagihan Pertama
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {activeBills.map(renderBillCard)}
          {pausedBills.length > 0 && (
            <div className="pt-2">
              <p className="mb-2 px-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Dijeda ({pausedBills.length})
              </p>
              <div className="space-y-2.5">{pausedBills.map(renderBillCard)}</div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Recurring Bill Sheet */}
      {formOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingBill ? "Edit Tagihan Rutin" : "Tambah Tagihan Rutin"}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-2 sm:items-center"
        >
          <div className="max-h-[90vh] w-full max-w-[460px] overflow-y-auto rounded-3xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-50">
                {editingBill ? "Edit Tagihan Rutin" : "Tambah Tagihan Rutin"}
              </h2>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                aria-label="Tutup form"
                className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {formError && (
              <div className="mb-3 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
                {formError}
              </div>
            )}

            <form onSubmit={(e) => void handleSubmitForm(e)} className="space-y-3.5">
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Nama Tagihan
                </label>
                <input
                  type="text"
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Contoh: Spotify, Sewa VPS, Domain"
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Nominal Estimasi (Rp)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  value={amountInput}
                  onChange={(e) => setAmountInput(formatDigitsGrouped(e.target.value))}
                  placeholder="55.000"
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-bold tabular-nums text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Siklus Tagihan (Bulan)
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {CYCLE_PRESETS.map((preset) => (
                    <button
                      key={preset.months}
                      type="button"
                      onClick={() => handleSelectCycleMonths(preset.months)}
                      className={`rounded-xl px-2.5 py-1.5 text-xs font-bold transition-colors ${
                        intervalMonths === preset.months
                          ? "bg-emerald-600 text-white"
                          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span className="text-xs text-slate-500">Custom (bulan):</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={customIntervalStr}
                    onChange={(e) => {
                      setCustomIntervalStr(e.target.value);
                      const n = Number.parseInt(e.target.value, 10);
                      if (Number.isInteger(n) && n >= 1) setIntervalMonths(n);
                    }}
                    aria-label="Interval bulan custom"
                    className="w-24 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Jatuh Tempo Berikutnya
                  </label>
                  <input
                    type="date"
                    required
                    value={nextDueDate}
                    onChange={(e) => handleNextDueDateChange(e.target.value)}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Tanggal Jangkar (1-31)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={31}
                    required
                    value={dueDay}
                    onChange={(e) => {
                      setDueDayTouched(true);
                      setDueDay(Number.parseInt(e.target.value, 10) || 1);
                    }}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Jadwal Pengingat WA (08:00 WIB)
                </label>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setReminderPreset("short")}
                    className={`rounded-xl px-2.5 py-1.5 text-xs font-bold ${
                      reminderPreset === "short"
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    H-1 & Hari-H
                  </button>
                  <button
                    type="button"
                    onClick={() => setReminderPreset("long")}
                    className={`rounded-xl px-2.5 py-1.5 text-xs font-bold ${
                      reminderPreset === "long"
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    H-7, H-1 & Hari-H
                  </button>
                  <button
                    type="button"
                    onClick={() => setReminderPreset("custom")}
                    className={`rounded-xl px-2.5 py-1.5 text-xs font-bold ${
                      reminderPreset === "custom"
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    Custom
                  </button>
                </div>
                {reminderPreset === "custom" && (
                  <input
                    type="text"
                    value={customReminderStr}
                    onChange={(e) => setCustomReminderStr(e.target.value)}
                    placeholder="Contoh: 14, 7, 1, 0"
                    className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Dompet Utama
                  </label>
                  <select
                    value={selectedWalletId}
                    onChange={(e) => setSelectedWalletId(e.target.value)}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  >
                    <option value="">Pilih nanti saat bayar</option>
                    {wallets.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Kategori
                  </label>
                  <select
                    value={selectedCategoryId}
                    onChange={(e) => setSelectedCategoryId(e.target.value)}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  >
                    <option value="">Otomatis (Tagihan)</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Catatan (Opsional)
                </label>
                <input
                  type="text"
                  maxLength={500}
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder="Contoh: Paket family / akun utama"
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                />
              </div>

              <button
                type="submit"
                disabled={formSubmitting}
                className="flex w-full items-center justify-center gap-2 rounded-2xl bg-emerald-600 py-3 text-sm font-bold text-white shadow-sm disabled:opacity-60"
              >
                {formSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                {editingBill ? "Simpan Perubahan" : "Simpan Tagihan"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Pay Confirmation Modal */}
      {payingBill && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Konfirmasi bayar ${payingBill.name}`}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-2 sm:items-center"
        >
          <div className="w-full max-w-[440px] rounded-3xl bg-white p-5 shadow-2xl dark:bg-slate-900">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-50">
                Konfirmasi Bayar — {payingBill.name}
              </h2>
              <button
                type="button"
                onClick={() => setPayingBill(null)}
                aria-label="Tutup konfirmasi bayar"
                className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
              Siklus jatuh tempo{" "}
              <strong className="text-slate-700 dark:text-slate-200">
                {formatYmdId(payingBill.nextDueDate)}
              </strong>{" "}
              ({payingBill.cycleLabel}). Saldo dompet akan berkurang sesuai nominal bayar aktual.
            </p>

            {payError && (
              <div
                role="alert"
                className="mb-3 whitespace-pre-line rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200"
              >
                {payError}
              </div>
            )}

            <form onSubmit={(e) => void handleConfirmPay(e)} className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Dompet Pembayaran
                </label>
                <select
                  required
                  value={payWalletId}
                  onChange={(e) => {
                    payIdempotencyKeyRef.current = generateIdempotencyKey();
                    setPayWalletId(e.target.value);
                  }}
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                >
                  <option value="">Pilih dompet...</option>
                  {wallets.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Nominal Aktual (Rp)
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    required
                    value={payAmountInput}
                    onChange={(e) => {
                      payIdempotencyKeyRef.current = generateIdempotencyKey();
                      setPayAmountInput(formatDigitsGrouped(e.target.value));
                    }}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm font-bold tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Tanggal Bayar (WIB)
                  </label>
                  <input
                    type="date"
                    required
                    value={payDateInput}
                    onChange={(e) => {
                      payIdempotencyKeyRef.current = generateIdempotencyKey();
                      setPayDateInput(e.target.value);
                    }}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-semibold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-50"
                  />
                </div>
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPayingBill(null)}
                  className="flex-1 rounded-2xl border border-slate-200 py-2.5 text-xs font-bold text-slate-600 dark:border-slate-700 dark:text-slate-300"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={paySubmitting}
                  className="flex flex-[2] items-center justify-center gap-1.5 rounded-2xl bg-emerald-600 py-2.5 text-xs font-bold text-white shadow-sm disabled:opacity-60"
                >
                  {paySubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Konfirmasi Dibayar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
