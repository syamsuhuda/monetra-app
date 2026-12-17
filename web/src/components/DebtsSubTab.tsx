import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Loader2,
  Pencil,
  Plus,
  ReceiptText,
  Trash2,
  X,
} from "lucide-react";
import { SplitBillShareSheet } from "./sheets/SplitBillShareSheet";
import { useFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  createDebt,
  deleteDebt,
  fetchDebts,
  recordDebtPayment,
  toFriendlyErrorMessage,
  updateDebt,
} from "../lib/api";
import { formatRupiah } from "../lib/currency";
import { generateIdempotencyKey } from "../utils/idempotency";
import type {
  DebtDirection,
  DebtItem,
  DebtListResponse,
  WebTransactionWallet,
} from "../types/chat";

interface DebtsSubTabProps {
  token: string;
  wallets: WebTransactionWallet[];
  onUnauthorized: () => void;
  initialPayDebtId?: string | null;
  onConsumedInitialPayDebtId?: () => void;
  onRemindersChanged?: () => void;
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function getTodayWibDate(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}-${String(wib.getUTCDate()).padStart(2, "0")}`;
}

function diffDaysYmd(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map((n) => Number.parseInt(n, 10));
  const [y2, m2, d2] = b.split("-").map((n) => Number.parseInt(n, 10));
  return Math.round(
    (Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) /
      (24 * 60 * 60 * 1000),
  );
}

export function DebtsSubTab({
  token,
  wallets,
  onUnauthorized,
  initialPayDebtId,
  onConsumedInitialPayDebtId,
  onRemindersChanged,
}: DebtsSubTabProps) {
  const { dataVersion, notifyDataChanged, isBalanceHidden } = useFinancialData();
  const maskAmount = (value: string) => (isBalanceHidden ? "Rp ••••••" : value);
  const todayWib = getTodayWibDate();

  const [directionFilter, setDirectionFilter] = useState<"all" | DebtDirection>(
    "all",
  );
  const [showPaid, setShowPaid] = useState<boolean>(false);
  const [data, setData] = useState<DebtListResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [formModal, setFormModal] = useState<{
    mode: "create" | "edit";
    debt?: DebtItem;
  } | null>(null);
  const [payingDebt, setPayingDebt] = useState<DebtItem | null>(null);
  const [remindingDebt, setRemindingDebt] = useState<DebtItem | null>(null);
  const requestSeqRef = useRef(0);

  const loadDebts = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchDebts(
        token,
        {
          direction: directionFilter,
          status: showPaid ? "all" : "active",
        },
        onUnauthorized,
      );
      if (seq !== requestSeqRef.current) return;
      setData(res);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401) return;
      setErrorMsg(
        toFriendlyErrorMessage(err, "Ada gangguan sebentar, coba lagi ya."),
      );
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [token, directionFilter, showPaid, onUnauthorized]);

  useEffect(() => {
    void loadDebts();
  }, [loadDebts, dataVersion]);

  useEffect(() => {
    if (!initialPayDebtId || !data) return;
    const found = data.debts.find((d) => d.id === initialPayDebtId);
    if (found) {
      setPayingDebt(found);
      onConsumedInitialPayDebtId?.();
    }
  }, [initialPayDebtId, data, onConsumedInitialPayDebtId]);

  const handleMutationDone = () => {
    notifyDataChanged();
    onRemindersChanged?.();
  };

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-28 pt-4">
      {/* 2 Summary Bento Cards */}
      {!(errorMsg && !data) && (
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-3xl border border-rose-200/80 bg-rose-50/80 p-4 dark:border-rose-900/50 dark:bg-rose-950/35">
            <div className="text-[11px] font-bold text-rose-800 dark:text-rose-400">
              Harus Kubayar ({data?.summary.activePayableCount ?? 0})
            </div>
            <div
              data-testid="debts-summary-payable"
              className="mt-1 text-base font-extrabold tabular-nums text-rose-800 dark:text-rose-200"
            >
              {maskAmount(formatRupiah(data?.summary.totalPayableRemaining ?? 0))}
            </div>
          </div>
          <div className="rounded-3xl border border-emerald-200/80 bg-emerald-50/80 p-4 dark:border-emerald-900/50 dark:bg-emerald-950/35">
            <div className="text-[11px] font-bold text-emerald-800 dark:text-emerald-400">
              Uangku di Teman ({data?.summary.activeReceivableCount ?? 0})
            </div>
            <div
              data-testid="debts-summary-receivable"
              className="mt-1 text-base font-extrabold tabular-nums text-emerald-800 dark:text-emerald-200"
            >
              {maskAmount(formatRupiah(data?.summary.totalReceivableRemaining ?? 0))}
            </div>
          </div>
        </div>
      )}

      {/* Filters & + Catat */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {(
            [
              { id: "all", label: "Semua" },
              { id: "payable", label: "Utangku" },
              { id: "receivable", label: "Dipinjam Teman" },
            ] as const
          ).map((pill) => {
            const active = directionFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setDirectionFilter(pill.id)}
                className={`min-h-[36px] touch-manipulation rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong"
                    : "border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-300 dark:hover:bg-monetra-darkMuted"
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setFormModal({ mode: "create" })}
          className="inline-flex min-h-[40px] touch-manipulation items-center gap-1.5 rounded-2xl bg-monetra-cobalt px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-95 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>Catat</span>
        </button>
      </div>

      <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
        <input
          type="checkbox"
          checked={showPaid}
          onChange={(e) => setShowPaid(e.target.checked)}
          className="h-4 w-4 rounded border-slate-300 text-monetra-cobalt focus:ring-monetra-cobalt dark:border-slate-600"
        />
        <span>Lihat yang lunas</span>
      </label>

      {errorMsg && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadDebts()}
            className="shrink-0 font-bold underline"
          >
            Coba Lagi
          </button>
        </div>
      )}

      {isLoading && !data ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-32 animate-pulse rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
            />
          ))}
        </div>
      ) : (data?.debts.length ?? 0) === 0 && !errorMsg ? (
        <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-6 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
            <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
          </div>
          <h2 className="mt-3 text-sm font-extrabold text-slate-900 dark:text-slate-100">
            Belum ada catatan pinjaman
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Semua catatan pinjamanmu sudah beres.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {data?.debts.map((debt) => {
            const isPayable = debt.direction === "payable";
            const pct =
              debt.totalAmount > 0
                ? Math.min(
                    100,
                    Math.round((debt.paidAmount / debt.totalAmount) * 100),
                  )
                : 0;

            let dueBadge: { text: string; tone: "rose" | "amber" | "slate" } | null =
              null;
            if (debt.dueDate && debt.status !== "paid") {
              const diff = diffDaysYmd(debt.dueDate, todayWib);
              if (diff < 0) {
                dueBadge = {
                  text: `Telat ${Math.abs(diff)} hari`,
                  tone: "rose",
                };
              } else if (diff === 0) {
                dueBadge = { text: "Jatuh tempo hari ini", tone: "amber" };
              } else if (diff === 1) {
                dueBadge = { text: "Jatuh tempo besok", tone: "amber" };
              } else if (diff <= 3) {
                dueBadge = { text: `${diff} hari lagi`, tone: "amber" };
              } else {
                dueBadge = { text: debt.dueDate, tone: "slate" };
              }
            }

            return (
              <div
                key={debt.id}
                className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                          isPayable
                            ? "bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
                            : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                        }`}
                      >
                        {isPayable ? "Utangku" : "Dipinjam Teman"}
                      </span>

                      {debt.status === "paid" ? (
                        <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-bold text-slate-600 dark:bg-monetra-darkMuted dark:text-slate-300">
                          Lunas
                        </span>
                      ) : (
                        dueBadge && (
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                              dueBadge.tone === "rose"
                                ? "bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
                                : dueBadge.tone === "amber"
                                  ? "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300"
                                  : "bg-monetra-lightMuted text-slate-600 dark:bg-monetra-darkMuted dark:text-slate-300"
                            }`}
                          >
                            <CalendarClock
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                            {dueBadge.text}
                          </span>
                        )
                      )}
                    </div>

                    <h3 className="mt-1.5 truncate text-sm font-extrabold text-slate-900 dark:text-slate-50">
                      {debt.counterpartyName}
                    </h3>
                    {debt.note && (
                      <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                        {debt.note}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    aria-label="Ubah catatan pinjaman"
                    onClick={() => setFormModal({ mode: "edit", debt })}
                    className="flex h-9 w-9 shrink-0 touch-manipulation items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-monetra-lightMuted hover:text-monetra-cobaltStrong dark:text-slate-400 dark:hover:bg-monetra-darkMuted dark:hover:text-monetra-cobaltDarkText"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                {/* Progress Bar */}
                <div className="mt-3">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-monetra-lightMuted dark:bg-monetra-darkMuted">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        isPayable ? "bg-rose-500" : "bg-emerald-500"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-400">
                    <span>
                      Sudah dibayar {maskAmount(formatRupiah(debt.paidAmount))} /{" "}
                      {maskAmount(formatRupiah(debt.totalAmount))}
                    </span>
                    <span className="font-bold text-slate-700 dark:text-slate-200">
                      {pct}%
                    </span>
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between gap-2 border-t border-monetra-lightBorder pt-3 dark:border-monetra-darkBorder">
                  <div>
                    <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                      Sisa
                    </div>
                    <div
                      data-testid={`debt-remaining-${debt.id}`}
                      className="text-sm font-extrabold tabular-nums text-slate-900 dark:text-slate-50"
                    >
                      {maskAmount(formatRupiah(debt.remainingAmount))}
                    </div>
                  </div>

                  {debt.status !== "paid" && (
                    <div className="flex items-center gap-2">
                      {!isPayable && (
                        <button
                          type="button"
                          onClick={() => setRemindingDebt(debt)}
                          className="inline-flex min-h-[40px] touch-manipulation items-center gap-1 rounded-2xl border border-monetra-cobalt/35 bg-monetra-cobaltSoft px-3 py-2 text-xs font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 active:scale-95 dark:border-monetra-cobaltDark/40 dark:bg-blue-950/60 dark:text-blue-200 dark:hover:bg-blue-900/60"
                        >
                          <ReceiptText className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Tagih WA</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setPayingDebt(debt)}
                        className={`min-h-[40px] touch-manipulation rounded-2xl px-3.5 py-2 text-xs font-bold text-white transition-colors active:scale-95 ${
                          isPayable
                            ? "bg-rose-600 hover:bg-rose-700"
                            : "bg-monetra-cobalt hover:bg-monetra-cobaltStrong dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
                        }`}
                      >
                        {isPayable ? "Bayar / Cicil" : "Terima Bayaran"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit Debt Sheet */}
      {formModal && (
        <DebtFormSheet
          mode={formModal.mode}
          debt={formModal.debt}
          wallets={wallets}
          token={token}
          onUnauthorized={onUnauthorized}
          onClose={() => setFormModal(null)}
          onSaved={() => {
            setFormModal(null);
            handleMutationDone();
          }}
          onRefreshStale={notifyDataChanged}
        />
      )}

      {/* Payment Sheet */}
      {payingDebt && (
        <DebtPaymentSheet
          debt={payingDebt}
          wallets={wallets}
          token={token}
          onUnauthorized={onUnauthorized}
          onClose={() => setPayingDebt(null)}
          onPaid={() => {
            setPayingDebt(null);
            handleMutationDone();
          }}
          onRefreshStale={notifyDataChanged}
        />
      )}

      {/* WhatsApp Single Debt Reminder Sheet */}
      <SplitBillShareSheet
        isOpen={Boolean(remindingDebt)}
        target={
          remindingDebt
            ? { kind: "debt_reminder", debt: remindingDebt }
            : null
        }
        token={token}
        onUnauthorized={onUnauthorized}
        onClose={() => setRemindingDebt(null)}
      />
    </div>
  );
}

function DebtFormSheet({
  mode,
  debt,
  wallets,
  token,
  onUnauthorized,
  onClose,
  onSaved,
  onRefreshStale,
}: {
  mode: "create" | "edit";
  debt?: DebtItem;
  wallets: WebTransactionWallet[];
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: () => void;
  onRefreshStale?: () => void;
}) {
  const [direction, setDirection] = useState<DebtDirection>(
    debt?.direction ?? "payable",
  );
  const [affectsWallet, setAffectsWallet] = useState<boolean>(
    mode === "create" ? false : Boolean(debt?.affectsWallet),
  );
  const [sourceWalletId, setSourceWalletId] = useState<string>(
    debt?.sourceWalletId ?? "",
  );
  const [counterpartyName, setCounterpartyName] = useState(
    debt?.counterpartyName ?? "",
  );
  const [amountStr, setAmountStr] = useState(
    debt ? String(debt.totalAmount) : "",
  );
  const [dueDate, setDueDate] = useState(debt?.dueDate ?? "");
  const [note, setNote] = useState(debt?.note ?? "");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const isSubmittingRef = useRef<boolean>(false);
  const createIdempotencyKeyRef = useRef<string>(generateIdempotencyKey());
  const errorBannerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isSubmitting, onClose]);

  const rotateCreateKey = () => {
    if (mode === "create") {
      createIdempotencyKeyRef.current = generateIdempotencyKey();
    }
  };

  const handleDirectionChange = (nextDir: DebtDirection) => {
    rotateCreateKey();
    setDirection(nextDir);
    if (mode === "create") {
      setAffectsWallet(nextDir === "receivable");
      setSourceWalletId("");
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current || isSubmitting) return;

    const cleanName = counterpartyName.trim();
    if (!cleanName) {
      setFormError("Nama teman wajib diisi.");
      return;
    }
    const parsedAmount = Number(amountStr.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
      setFormError("Nominal harus lebih dari 0.");
      return;
    }
    if (mode === "create" && affectsWallet && !sourceWalletId) {
      setFormError("Pilih dompet dulu ya.");
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setFormError(null);
    try {
      if (mode === "create") {
        await createDebt(
          token,
          {
            direction,
            counterpartyName: cleanName,
            totalAmount: parsedAmount,
            dueDate: dueDate || null,
            note: note.trim() || null,
            affectsWallet,
            walletId: affectsWallet ? sourceWalletId : null,
          },
          onUnauthorized,
          createIdempotencyKeyRef.current,
        );
        createIdempotencyKeyRef.current = generateIdempotencyKey();
      } else if (debt) {
        await updateDebt(
          token,
          debt.id,
          {
            counterpartyName: cleanName,
            totalAmount: parsedAmount,
            dueDate: dueDate || null,
            note: note.trim() || null,
          },
          onUnauthorized,
        );
      }
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        rotateCreateKey();
      }
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        onRefreshStale?.();
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menyimpan catatan pinjaman."),
      );
      errorBannerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!debt || isSubmittingRef.current || isSubmitting) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setFormError(null);
    try {
      await deleteDebt(token, debt.id, onUnauthorized);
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
        toFriendlyErrorMessage(err, "Gagal menghapus catatan pinjaman."),
      );
      errorBannerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade max-h-[88dvh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            {mode === "create" ? "Catat Pinjaman" : "Ubah Catatan Pinjaman"}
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

        {formError && (
          <div
            ref={errorBannerRef}
            className="mt-3 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
          >
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          {mode === "create" && (
            <div className="grid grid-cols-2 gap-1 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              {(
                [
                  { id: "payable", label: "Saya Pinjam (Utangku)" },
                  { id: "receivable", label: "Teman Pinjam (Uangku di Teman)" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => handleDirectionChange(opt.id)}
                  className={`min-h-[40px] rounded-xl px-2.5 py-2 text-[11px] font-bold leading-snug transition-colors ${
                    direction === opt.id
                      ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong"
                      : "text-slate-600 dark:text-slate-300"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              Nama Teman / Pihak
            </label>
            <input
              type="text"
              maxLength={120}
              disabled={isSubmitting}
              value={counterpartyName}
              onChange={(e) => {
                rotateCreateKey();
                setCounterpartyName(e.target.value);
              }}
              placeholder="Contoh: Wisnu"
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Nominal (Rp)
              </label>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                disabled={isSubmitting}
                value={amountStr}
                onChange={(e) => {
                  rotateCreateKey();
                  setAmountStr(e.target.value);
                }}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm font-bold tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                Jatuh Tempo
              </label>
              <input
                type="date"
                disabled={isSubmitting}
                value={dueDate}
                onChange={(e) => {
                  rotateCreateKey();
                  setDueDate(e.target.value);
                }}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              Catatan (Opsional)
            </label>
            <input
              type="text"
              maxLength={300}
              disabled={isSubmitting}
              value={note}
              onChange={(e) => {
                rotateCreateKey();
                setNote(e.target.value);
              }}
              placeholder="Contoh: Talangan makan malam"
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          {mode === "create" && (
            <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  {direction === "receivable"
                    ? "Kurangi saldo dompet sekarang"
                    : "Masukkan uang pinjaman ke dompet"}
                </span>
                <input
                  type="checkbox"
                  checked={affectsWallet}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    rotateCreateKey();
                    setAffectsWallet(e.target.checked);
                    if (!e.target.checked) setSourceWalletId("");
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-monetra-cobalt focus:ring-monetra-cobalt"
                />
              </label>

              <p className="mt-1 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                {direction === "receivable"
                  ? "Biar saldo di aplikasi sama dengan uang aslimu. Ini tidak dihitung sebagai uang keluar."
                  : "Aktifkan jika kamu terima uang tunai/transfer. Matikan jika cuma ditalangi."}
              </p>

              {affectsWallet && (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {wallets.map((w) => {
                    const isSelected = sourceWalletId === w.id;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => {
                          rotateCreateKey();
                          setSourceWalletId(w.id);
                          setFormError(null);
                        }}
                        className={`min-h-[48px] touch-manipulation rounded-2xl border px-3 py-2 text-left transition-colors ${
                          isSelected
                            ? "border-monetra-cobalt bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:border-monetra-cobaltDark dark:bg-blue-950/60 dark:text-blue-100"
                            : "border-monetra-lightBorder bg-monetra-lightCard text-slate-800 hover:border-slate-300 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200"
                        }`}
                      >
                        <div className="truncate text-xs font-bold">{w.name}</div>
                        <div
                          className={`mt-0.5 text-[11px] font-semibold tabular-nums ${
                            w.balance < 0
                              ? "text-rose-600 dark:text-rose-400"
                              : isSelected
                                ? "text-monetra-cobaltStrong dark:text-blue-200"
                                : "text-slate-500 dark:text-slate-400"
                          }`}
                        >
                          {formatRupiah(w.balance)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {mode === "edit" && debt && debt.paidAmount > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-[11px] font-medium text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              Pinjaman yang sudah pernah dicicil tidak bisa dihapus supaya saldo
              dompetmu tetap akurat.
            </div>
          )}

          {mode === "edit" && debt && confirmingDelete ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-3.5 dark:border-rose-900/60 dark:bg-rose-950/40">
              <p className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                {debt.affectsWallet
                  ? "Yakin hapus? Saldo dompet otomatis dikembalikan ke semula."
                  : "Yakin hapus catatan pinjaman ini?"}
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setConfirmingDelete(false)}
                  className="min-h-[40px] flex-1 rounded-xl border border-monetra-lightBorder bg-white py-2 text-xs font-bold text-slate-700 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleDelete()}
                  className="flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-600 py-2 text-xs font-bold text-white hover:bg-rose-700"
                >
                  {isSubmitting && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  )}
                  <span>Ya, Hapus</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 pt-1">
              {mode === "edit" && debt && (
                <button
                  type="button"
                  disabled={isSubmitting || debt.paidAmount > 0}
                  onClick={() => setConfirmingDelete(true)}
                  className="flex min-h-[48px] touch-manipulation items-center justify-center gap-1.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-700 transition-colors hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-45 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  <span>Hapus</span>
                </button>
              )}
              <button
                type="submit"
                disabled={
                  isSubmitting ||
                  (mode === "create" && affectsWallet && !sourceWalletId)
                }
                className="flex min-h-[48px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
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

function DebtPaymentSheet({
  debt,
  wallets,
  token,
  onUnauthorized,
  onClose,
  onPaid,
  onRefreshStale,
}: {
  debt: DebtItem;
  wallets: WebTransactionWallet[];
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onPaid: () => void;
  onRefreshStale?: () => void;
}) {
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    generateIdempotencyKey(),
  );
  const paymentErrorBannerRef = useRef<HTMLDivElement | null>(null);
  const isSubmittingRef = useRef<boolean>(false);

  const rotatePaymentKey = () => {
    setIdempotencyKey(generateIdempotencyKey());
  };

  useEffect(() => {
    setIdempotencyKey(generateIdempotencyKey());
  }, [debt.id]);

  const noteMatchedWalletId = useMemo(() => {
    const noteLower = (debt.note ?? "").toLowerCase();
    if (!noteLower) return "";
    const matched = wallets.find((w) =>
      noteLower.includes(w.name.toLowerCase()),
    );
    return matched?.id ?? "";
  }, [debt.note, wallets]);

  const [amountStr, setAmountStr] = useState<string>(
    String(debt.remainingAmount),
  );
  const [walletId, setWalletId] = useState<string>(noteMatchedWalletId);
  const [note, setNote] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setWalletId(noteMatchedWalletId);
  }, [debt.id, noteMatchedWalletId]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isSubmitting, onClose]);

  const selectedWallet = useMemo(
    () => wallets.find((w) => w.id === walletId) ?? null,
    [wallets, walletId],
  );
  const parsedPreviewAmount = Number(amountStr.replace(/[^\d]/g, ""));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current || isSubmitting) return;

    const parsedAmount = Number(amountStr.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
      setFormError("Nominal pembayaran harus lebih dari 0.");
      return;
    }
    if (parsedAmount > debt.remainingAmount) {
      setFormError("Nominal melebihi sisa tagihan.");
      return;
    }
    if (!walletId) {
      setFormError("Pilih dompet terlebih dahulu.");
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setFormError(null);
    try {
      await recordDebtPayment(
        token,
        debt.id,
        {
          walletId,
          amount: parsedAmount,
          note: note.trim() || null,
        },
        idempotencyKey,
        onUnauthorized,
      );
      onPaid();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        rotatePaymentKey();
      }
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        onRefreshStale?.();
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal mencatat pembayaran."),
      );
      paymentErrorBannerRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade max-h-[88dvh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
              {debt.direction === "payable"
                ? `Bayar Utang ke ${debt.counterpartyName}`
                : `Terima Bayaran dari ${debt.counterpartyName}`}
            </h2>
            <p className="mt-0.5 text-xs font-medium tabular-nums text-slate-500 dark:text-slate-400">
              Sisa: {formatRupiah(debt.remainingAmount)}
            </p>
          </div>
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

        {formError && (
          <div
            ref={paymentErrorBannerRef}
            className="mt-3 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
          >
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                Nominal Pembayaran (Rp)
              </label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    rotatePaymentKey();
                    setAmountStr(
                      String(Math.max(1, Math.round(debt.remainingAmount / 2))),
                    );
                  }}
                  className="min-h-[30px] rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-1 text-[11px] font-bold text-slate-700 transition-colors hover:bg-slate-200/70 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200"
                >
                  50%
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    rotatePaymentKey();
                    setAmountStr(String(debt.remainingAmount));
                  }}
                  className="min-h-[30px] rounded-full bg-monetra-cobaltSoft px-2.5 py-1 text-[11px] font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-200 dark:hover:bg-blue-900/60"
                >
                  Lunas (100%)
                </button>
              </div>
            </div>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={debt.remainingAmount}
              step={1}
              disabled={isSubmitting}
              value={amountStr}
              onChange={(e) => {
                rotatePaymentKey();
                setAmountStr(e.target.value);
              }}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm font-bold tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              {debt.direction === "payable"
                ? "Bayar dari Dompet"
                : "Masuk ke Dompet"}
            </label>
            <div className="grid grid-cols-2 gap-2">
              {wallets.map((w) => {
                const isSelected = walletId === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      rotatePaymentKey();
                      setWalletId(w.id);
                      setFormError(null);
                    }}
                    className={`min-h-[50px] touch-manipulation rounded-2xl border px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? "border-monetra-cobalt bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:border-monetra-cobaltDark dark:bg-blue-950/60 dark:text-blue-100"
                        : "border-monetra-lightBorder bg-monetra-lightMuted text-slate-800 hover:bg-slate-200/50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:bg-slate-800"
                    }`}
                  >
                    <div className="truncate text-xs font-bold">{w.name}</div>
                    <div
                      className={`mt-0.5 text-[11px] font-semibold tabular-nums ${
                        w.balance < 0
                          ? "text-rose-600 dark:text-rose-400"
                          : isSelected
                            ? "text-monetra-cobaltStrong dark:text-blue-200"
                            : "text-slate-500 dark:text-slate-400"
                      }`}
                    >
                      {formatRupiah(w.balance)}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
              Catatan (Opsional)
            </label>
            <input
              type="text"
              maxLength={300}
              disabled={isSubmitting}
              value={note}
              onChange={(e) => {
                rotatePaymentKey();
                setNote(e.target.value);
              }}
              placeholder="Contoh: Cicilan pertama"
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          <button
            type="submit"
            disabled={isSubmitting || !selectedWallet}
            className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
          >
            {isSubmitting && (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            )}
            <span>
              {selectedWallet && Number.isSafeInteger(parsedPreviewAmount) && parsedPreviewAmount > 0
                ? `${debt.direction === "payable" ? "Bayar" : "Terima"} ${formatRupiah(parsedPreviewAmount)} ${debt.direction === "payable" ? "dari" : "ke"} ${selectedWallet.name}`
                : "Pilih Dompet Terlebih Dahulu"}
            </span>
          </button>
        </form>

        {/* Payment History */}
        {debt.payments.length > 0 && (
          <div className="mt-5 border-t border-monetra-lightBorder pt-4 dark:border-monetra-darkBorder">
            <h3 className="text-xs font-bold text-slate-600 dark:text-slate-400">
              Riwayat Cicilan
            </h3>
            <div className="mt-2 space-y-2">
              {debt.payments.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-xs dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
                >
                  <div>
                    <div className="font-semibold text-slate-800 dark:text-slate-200">
                      {p.walletName}
                      {p.note ? ` · ${p.note}` : ""}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {new Date(p.paidAt).toLocaleDateString("id-ID", {
                        timeZone: "Asia/Jakarta",
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                      })}
                    </div>
                  </div>
                  <span className="font-extrabold tabular-nums text-emerald-700 dark:text-emerald-400">
                    {formatRupiah(p.amount)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
