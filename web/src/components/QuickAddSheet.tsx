import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Calendar,
  Check,
  Loader2,
  Star,
  X,
} from "lucide-react";
import { useOptionalFinancialData } from "../context/FinancialDataContext";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
} from "../constants/categories";
import {
  ApiError,
  createManualTransaction,
  fetchCategories,
  fetchManagedWallets,
  toFriendlyErrorMessage,
} from "../lib/api";
import { formatRupiah } from "../lib/currency";
import type {
  ManagedWalletItem,
  WebTransactionCategory,
  WebTransactionWallet,
} from "../types/chat";
import { generateIdempotencyKey } from "../utils/idempotency";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function getTodayWibYmd(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}-${String(wib.getUTCDate()).padStart(2, "0")}`;
}

function getCurrentWibTimeHm(): string {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  return `${String(wib.getUTCHours()).padStart(2, "0")}:${String(wib.getUTCMinutes()).padStart(2, "0")}`;
}

function formatRupiahDigits(digits: string): string {
  const clean = digits.replace(/[^\d]/g, "");
  if (!clean) return "";
  return Number.parseInt(clean, 10).toLocaleString("id-ID");
}

export interface QuickAddSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
  onSaved: (toastMessage: string) => void;
  initialWallets?: WebTransactionWallet[];
  initialCategories?: WebTransactionCategory[];
}

const EMPTY_WALLETS: WebTransactionWallet[] = [];
const EMPTY_CATEGORIES: WebTransactionCategory[] = [];

export function QuickAddSheet({
  isOpen,
  onClose,
  token,
  onUnauthorized,
  onSaved,
  initialWallets = EMPTY_WALLETS,
  initialCategories = EMPTY_CATEGORIES,
}: QuickAddSheetProps) {
  const fin = useOptionalFinancialData();
  const isBalanceHidden = Boolean(fin?.isBalanceHidden);
  const [txType, setTxType] = useState<"expense" | "income" | "transfer">(
    "expense",
  );
  const [amountDigits, setAmountDigits] = useState<string>("");
  const [adminFeeDigits, setAdminFeeDigits] = useState<string>("");
  const [description, setDescription] = useState<string>("");
  const [walletId, setWalletId] = useState<string>("");
  const [toWalletId, setToWalletId] = useState<string>("");
  const [categoryId, setCategoryId] = useState<string>("");
  const [dateStr, setDateStr] = useState<string>(() => getTodayWibYmd());
  const [showDateInput, setShowDateInput] = useState<boolean>(false);

  const [wallets, setWallets] = useState<ManagedWalletItem[]>([]);
  const [loadedCategories, setLoadedCategories] = useState<
    WebTransactionCategory[]
  >(initialCategories);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    generateIdempotencyKey(),
  );
  const lockedTimeRef = useRef<{ key: string; timeHm: string } | null>(null);
  const isSubmittingRef = useRef<boolean>(false);
  const duplicateConfirmKeyRef = useRef<string | null>(null);
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  useEffect(() => {
    if (initialCategories.length > 0) {
      setLoadedCategories(initialCategories);
    }
  }, [initialCategories]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    setTxType("expense");
    setAmountDigits("");
    setAdminFeeDigits("");
    setDescription("");
    setCategoryId("");
    setDateStr(getTodayWibYmd());
    setShowDateInput(false);
    setDuplicateWarning(null);
    setFormError(null);
    duplicateConfirmKeyRef.current = null;
    isSubmittingRef.current = false;
    setIdempotencyKey(generateIdempotencyKey());

    let active = true;
    fetchManagedWallets(token, onUnauthorized, false)
      .then((res) => {
        if (!active) return;
        const activeList = res.wallets.filter((w) => !w.isArchived);
        setWallets(activeList);
        const def =
          activeList.find((w) => w.isDefault) ?? activeList[0] ?? null;
        if (def) {
          setWalletId(def.id);
          const second = activeList.find((w) => w.id !== def.id);
          setToWalletId(second?.id ?? "");
        }
      })
      .catch(() => {
        if (!active || initialWallets.length === 0) return;
        const mapped: ManagedWalletItem[] = initialWallets.map((w, idx) => ({
          id: w.id,
          name: w.name,
          slug: w.name.toLowerCase(),
          type: "bank",
          initialBalance: w.balance,
          currentBalance: w.balance,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: w.lastReconciledAt ?? null,
          isDefault: Boolean(w.isDefault) || idx === 0,
        }));
        setWallets(mapped);
        const def = mapped.find((w) => w.isDefault) ?? mapped[0];
        if (def) {
          setWalletId(def.id);
          const second = mapped.find((w) => w.id !== def.id);
          setToWalletId(second?.id ?? "");
        }
      });

    if (initialCategories.length === 0 && typeof fetchCategories === "function") {
      fetchCategories(token, onUnauthorized)
        .then((cats) => {
          if (active && Array.isArray(cats) && cats.length > 0) {
            setLoadedCategories(cats);
          }
        })
        .catch(() => {
          // Non-fatal: falls back to "Otomatis" category resolution on backend
        });
    }

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, token, onUnauthorized]);

  const sortedWallets = useMemo(() => {
    return [...wallets].sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      const aPos = a.currentBalance > 0;
      const bPos = b.currentBalance > 0;
      if (aPos !== bPos) return aPos ? -1 : 1;
      if (b.currentBalance !== a.currentBalance) {
        return b.currentBalance - a.currentBalance;
      }
      return a.name.localeCompare(b.name, "id");
    });
  }, [wallets]);

  const effectiveCategories =
    initialCategories.length > 0 ? initialCategories : loadedCategories;

  const categoryOptions = useMemo(() => {
    if (txType === "transfer") return [];
    const canonical =
      txType === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    const opts: Array<{ id: string; name: string; icon: string | null }> = [];
    for (const name of canonical) {
      const matched = effectiveCategories.find(
        (c) => c.type === txType && c.name.toLowerCase() === name.toLowerCase(),
      );
      if (matched) {
        opts.push({
          id: matched.id,
          name,
          icon: matched.icon ?? null,
        });
      }
    }
    return opts;
  }, [txType, effectiveCategories]);

  const resetFormIdempotency = () => {
    duplicateConfirmKeyRef.current = null;
    setIdempotencyKey(generateIdempotencyKey());
    setDuplicateWarning(null);
  };

  const handleSelectFromWallet = (nextFrom: string) => {
    setWalletId(nextFrom);
    if (nextFrom === toWalletId) {
      const alt = sortedWallets.find((w) => w.id !== nextFrom);
      setToWalletId(alt?.id ?? "");
    }
    resetFormIdempotency();
  };

  const submitTransaction = async (allowDuplicate: boolean) => {
    if (isSubmittingRef.current || isSubmitting) return;
    setFormError(null);

    const parsedAmount = amountDigits
      ? Number.parseInt(amountDigits, 10)
      : 0;
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
      setFormError("Nominal harus lebih dari Rp0.");
      return;
    }

    if (!walletId) {
      setFormError("Pilih dompet terlebih dahulu.");
      return;
    }

    if (txType === "transfer") {
      if (!toWalletId) {
        setFormError("Pilih dompet tujuan transfer.");
        return;
      }
      if (toWalletId === walletId) {
        setFormError("Dompet asal dan tujuan tidak boleh sama.");
        return;
      }
    } else if (!description.trim()) {
      setFormError("Keterangan wajib diisi.");
      return;
    }

    const parsedAdminFee =
      txType === "transfer" && adminFeeDigits
        ? Number.parseInt(adminFeeDigits, 10)
        : 0;
    if (
      txType === "transfer" &&
      (!Number.isSafeInteger(parsedAdminFee) || parsedAdminFee < 0)
    ) {
      setFormError("Biaya admin tidak valid.");
      return;
    }

    if (!dateStr) {
      setFormError("Tanggal transaksi wajib diisi.");
      return;
    }

    let effectiveKey = idempotencyKey;
    if (allowDuplicate) {
      if (!duplicateConfirmKeyRef.current) {
        duplicateConfirmKeyRef.current = generateIdempotencyKey();
      }
      effectiveKey = duplicateConfirmKeyRef.current;
      setIdempotencyKey(effectiveKey);
    }

    const todayYmd = getTodayWibYmd();
    if (lockedTimeRef.current?.key !== effectiveKey) {
      lockedTimeRef.current = {
        key: effectiveKey,
        timeHm: getCurrentWibTimeHm(),
      };
    }
    const timePart =
      dateStr === todayYmd ? `${lockedTimeRef.current.timeHm}:00` : "12:00:00";
    const transactionDateIso = `${dateStr}T${timePart}+07:00`;

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      await createManualTransaction(
        token,
        {
          type: txType,
          amount: parsedAmount,
          description: description.trim(),
          walletId,
          ...(txType === "transfer"
            ? {
                toWalletId,
                ...(parsedAdminFee > 0 ? { adminFee: parsedAdminFee } : {}),
              }
            : { categoryId: categoryId || null }),
          transactionDate: transactionDateIso,
          allowDuplicate,
        },
        onUnauthorized,
        effectiveKey,
      );

      duplicateConfirmKeyRef.current = null;
      const toastMsg =
        txType === "transfer"
          ? "Transfer saldo berhasil dicatat."
          : txType === "income"
            ? "Pemasukan berhasil dicatat."
            : "Pengeluaran berhasil dicatat.";
      onSaved(toastMsg);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        duplicateConfirmKeyRef.current = generateIdempotencyKey();
        setDuplicateWarning(
          "Transaksi serupa baru saja dicatat. Tetap simpan?",
        );
        return;
      }
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        setIdempotencyKey(generateIdempotencyKey());
      }
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        fin?.notifyDataChanged();
        void fetchManagedWallets(token, onUnauthorized, false)
          .then((res) => setWallets(res.wallets.filter((w) => !w.isArchived)))
          .catch(() => {});
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal menyimpan catatan. Coba lagi ya."),
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  const amountAccentClass =
    txType === "income"
      ? "focus-within:border-emerald-500/60 focus-within:ring-emerald-500/15"
      : txType === "transfer"
        ? "focus-within:border-teal-500/60 focus-within:ring-teal-500/15"
        : "focus-within:border-rose-400/70 focus-within:ring-rose-500/15";

  const sheetContent = (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-950/55 backdrop-blur-[2px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Catat Transaksi Cepat"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div
        data-testid="quick-add-sheet-card"
        className="animate-slide-up-fade max-h-[90dvh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-2xl sm:rounded-3xl sm:border sm:pt-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        {/* Drag Handle */}
        <div
          aria-hidden="true"
          className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300/90 sm:hidden dark:bg-slate-700"
        />

        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Catat Cepat
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup catat cepat"
            className="flex h-9 w-9 cursor-pointer touch-manipulation items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 active:scale-95 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* 3 Semantic Type Tabs */}
        <div className="mt-3 grid grid-cols-3 gap-1 rounded-2xl bg-[#F7F9FC] p-1 dark:bg-[#0B1120]">
          {(
            [
              {
                id: "expense",
                label: "Pengeluaran",
                activeCls:
                  "bg-rose-50 text-rose-700 ring-1 ring-rose-200/90 shadow-xs dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-800/60",
              },
              {
                id: "income",
                label: "Pemasukan",
                activeCls:
                  "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/90 shadow-xs dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/60",
              },
              {
                id: "transfer",
                label: "Transfer",
                activeCls:
                  "bg-teal-50 text-teal-700 ring-1 ring-teal-200/90 shadow-xs dark:bg-teal-950/60 dark:text-teal-300 dark:ring-teal-800/60",
              },
            ] as const
          ).map((tab) => {
            const active = txType === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                disabled={isSubmitting}
                onClick={() => {
                  setTxType(tab.id);
                  setCategoryId("");
                  setAdminFeeDigits("");
                  setFormError(null);
                  resetFormIdempotency();
                }}
                className={`min-h-[38px] cursor-pointer touch-manipulation rounded-xl py-2 text-xs font-bold transition-colors ${
                  active
                    ? tab.activeCls
                    : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {formError && (
          <div className="mt-3 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {formError}
          </div>
        )}

        {duplicateWarning && (
          <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/40">
            <div className="flex items-start gap-2 text-xs font-semibold text-amber-800 dark:text-amber-200">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <span>{duplicateWarning}</span>
            </div>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setDuplicateWarning(null)}
                className="min-h-[38px] flex-1 cursor-pointer rounded-xl border border-amber-300 bg-white py-1.5 text-xs font-bold text-amber-900 dark:border-amber-800 dark:bg-slate-800 dark:text-amber-200"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void submitTransaction(true)}
                className="flex min-h-[38px] flex-1 cursor-pointer items-center justify-center gap-1 rounded-xl bg-amber-600 py-1.5 text-xs font-bold text-white"
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tetap Simpan</span>
              </button>
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitTransaction(false);
          }}
          className="mt-4 space-y-4"
        >
          {/* Hero Rupiah Amount Input */}
          <div
            className={`rounded-2xl border border-slate-200/80 bg-[#F7F9FC] px-4 py-3.5 transition-all focus-within:ring-4 dark:border-slate-800 dark:bg-[#0B1120] ${amountAccentClass}`}
          >
            <label
              htmlFor="quick-add-amount"
              className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
            >
              Nominal (Rp)
            </label>
            <div className="mt-1 flex items-baseline gap-2">
              <span
                aria-hidden="true"
                className="select-none text-lg font-extrabold text-slate-400 dark:text-slate-500"
              >
                Rp
              </span>
              <input
                id="quick-add-amount"
                type="text"
                inputMode="numeric"
                disabled={isSubmitting}
                placeholder="0"
                value={formatRupiahDigits(amountDigits)}
                onChange={(e) => {
                  setAmountDigits(e.target.value.replace(/[^\d]/g, ""));
                  resetFormIdempotency();
                }}
                className="w-full bg-transparent text-3xl font-extrabold tracking-tight tabular-nums text-slate-900 placeholder:text-slate-300 focus:outline-none dark:text-slate-50 dark:placeholder:text-slate-600"
              />
            </div>
          </div>

          {/* Description */}
          <div>
            <label
              htmlFor="quick-add-desc"
              className="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-300"
            >
              Keterangan {txType === "transfer" ? "(Opsional)" : ""}
            </label>
            <input
              id="quick-add-desc"
              type="text"
              maxLength={255}
              disabled={isSubmitting}
              placeholder={
                txType === "transfer"
                  ? "Contoh: Top up GoPay (opsional)"
                  : txType === "income"
                    ? "Contoh: Gaji bulanan, Bonus"
                    : "Contoh: Kopi susu, Makan siang"
              }
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                resetFormIdempotency();
              }}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-[#F7F9FC] px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none dark:border-monetra-darkBorder dark:bg-[#0B1120] dark:text-slate-100"
            />
          </div>

          {/* 1-Tap Wallet & Category Chips */}
          {txType === "transfer" ? (
            <div className="space-y-3.5">
              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Dari Dompet
                </div>
                <div
                  role="group"
                  aria-label="Dari Dompet"
                  className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
                >
                  {sortedWallets.map((w) => {
                    const selected = walletId === w.id;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        disabled={isSubmitting}
                        aria-pressed={selected}
                        data-wallet-id={w.id}
                        onClick={() => handleSelectFromWallet(w.id)}
                        className={`flex min-h-[44px] shrink-0 cursor-pointer touch-manipulation flex-col items-start justify-center rounded-2xl border px-3 py-1.5 text-left transition-all active:scale-[0.97] disabled:opacity-50 ${
                          selected
                            ? "border-emerald-600 bg-emerald-50 text-emerald-900 ring-1 ring-emerald-500/30 dark:border-emerald-500 dark:bg-emerald-950/60 dark:text-emerald-100"
                            : "border-slate-200/90 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
                        }`}
                      >
                        <span className="flex items-center gap-1 text-xs font-bold">
                          <span>{w.name}</span>
                          {w.isDefault && (
                            <Star
                              className="h-3 w-3 fill-amber-400 text-amber-500"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                        <span className="text-[10px] font-medium tabular-nums text-slate-500 dark:text-slate-400">
                          {isBalanceHidden
                            ? "Rp ••••"
                            : formatRupiah(w.currentBalance)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Ke Dompet
                </div>
                <div
                  role="group"
                  aria-label="Ke Dompet"
                  className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
                >
                  {sortedWallets
                    .filter((w) => w.id !== walletId)
                    .map((w) => {
                      const selected = toWalletId === w.id;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          disabled={isSubmitting}
                          aria-pressed={selected}
                          data-wallet-id={w.id}
                          onClick={() => {
                            setToWalletId(w.id);
                            resetFormIdempotency();
                          }}
                          className={`flex min-h-[44px] shrink-0 cursor-pointer touch-manipulation flex-col items-start justify-center rounded-2xl border px-3 py-1.5 text-left transition-all active:scale-[0.97] disabled:opacity-50 ${
                            selected
                              ? "border-teal-600 bg-teal-50 text-teal-900 ring-1 ring-teal-500/30 dark:border-teal-500 dark:bg-teal-950/60 dark:text-teal-100"
                              : "border-slate-200/90 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
                          }`}
                        >
                          <span className="flex items-center gap-1 text-xs font-bold">
                            <span>{w.name}</span>
                            {w.isDefault && (
                              <Star
                                className="h-3 w-3 fill-amber-400 text-amber-500"
                                aria-hidden="true"
                              />
                            )}
                          </span>
                          <span className="text-[10px] font-medium tabular-nums text-slate-500 dark:text-slate-400">
                            {isBalanceHidden
                              ? "Rp ••••"
                              : formatRupiah(w.currentBalance)}
                          </span>
                        </button>
                      );
                    })}
                </div>
              </div>

              <div>
                <label
                  htmlFor="quick-add-admin-fee"
                  className="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  Biaya Admin (opsional)
                </label>
                <div className="relative">
                  <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">
                    Rp
                  </span>
                  <input
                    id="quick-add-admin-fee"
                    type="text"
                    inputMode="numeric"
                    disabled={isSubmitting}
                    placeholder="0 (mis. BI-FAST 2.500)"
                    value={formatRupiahDigits(adminFeeDigits)}
                    onChange={(e) => {
                      setAdminFeeDigits(e.target.value.replace(/[^\d]/g, ""));
                      resetFormIdempotency();
                    }}
                    className="w-full rounded-2xl border border-monetra-lightBorder bg-[#F7F9FC] py-2.5 pl-10 pr-3.5 text-sm font-semibold tabular-nums text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none dark:border-monetra-darkBorder dark:bg-[#0B1120] dark:text-slate-100"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Dompet Chips */}
              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Dompet
                </div>
                <div
                  role="group"
                  aria-label="Dompet"
                  className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
                >
                  {sortedWallets.map((w) => {
                    const selected = walletId === w.id;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        disabled={isSubmitting}
                        aria-pressed={selected}
                        data-wallet-id={w.id}
                        onClick={() => {
                          setWalletId(w.id);
                          resetFormIdempotency();
                        }}
                        className={`flex min-h-[44px] shrink-0 cursor-pointer touch-manipulation flex-col items-start justify-center rounded-2xl border px-3 py-1.5 text-left transition-all active:scale-[0.97] disabled:opacity-50 ${
                          selected
                            ? "border-emerald-600 bg-emerald-50 text-emerald-900 ring-1 ring-emerald-500/30 dark:border-emerald-500 dark:bg-emerald-950/60 dark:text-emerald-100"
                            : "border-slate-200/90 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
                        }`}
                      >
                        <span className="flex items-center gap-1 text-xs font-bold">
                          <span>{w.name}</span>
                          {w.isDefault && (
                            <Star
                              className="h-3 w-3 fill-amber-400 text-amber-500"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                        <span className="text-[10px] font-medium tabular-nums text-slate-500 dark:text-slate-400">
                          {isBalanceHidden
                            ? "Rp ••••"
                            : formatRupiah(w.currentBalance)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Kategori Chips */}
              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Kategori
                </div>
                <div
                  role="group"
                  aria-label="Kategori"
                  className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1"
                >
                  <button
                    type="button"
                    disabled={isSubmitting}
                    aria-pressed={categoryId === ""}
                    data-category-id=""
                    onClick={() => {
                      setCategoryId("");
                      resetFormIdempotency();
                    }}
                    className={`min-h-[38px] shrink-0 cursor-pointer touch-manipulation rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors active:scale-[0.97] disabled:opacity-50 ${
                      categoryId === ""
                        ? "border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500 dark:text-slate-950"
                        : "border-slate-200/90 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300"
                    }`}
                  >
                    Otomatis
                  </button>
                  {categoryOptions.map((opt) => {
                    const selected = categoryId === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isSubmitting}
                        aria-pressed={selected}
                        data-category-id={opt.id}
                        onClick={() => {
                          setCategoryId(opt.id);
                          resetFormIdempotency();
                        }}
                        className={`inline-flex min-h-[38px] shrink-0 cursor-pointer touch-manipulation items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors active:scale-[0.97] disabled:opacity-50 ${
                          selected
                            ? "border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500 dark:text-slate-950"
                            : "border-slate-200/90 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300"
                        }`}
                      >
                        {opt.icon && (
                          <span aria-hidden="true" className="text-xs leading-none">
                            {opt.icon}
                          </span>
                        )}
                        <span>{opt.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Compact Pill Date Toggle / Picker */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            {!showDateInput ? (
              <button
                type="button"
                onClick={() => setShowDateInput(true)}
                className="inline-flex min-h-[36px] cursor-pointer touch-manipulation items-center gap-2 rounded-full border border-slate-200/90 bg-[#F7F9FC] px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-emerald-300 dark:border-slate-800 dark:bg-[#0B1120] dark:text-slate-200"
              >
                <Calendar
                  className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
                <span className="tabular-nums">
                  {dateStr === getTodayWibYmd() ? "Hari ini (WIB)" : dateStr}
                </span>
                <span className="font-bold text-emerald-700 dark:text-emerald-400">
                  Ubah
                </span>
              </button>
            ) : (
              <div className="flex w-full items-center gap-2">
                <label
                  htmlFor="quick-add-date"
                  className="text-xs font-semibold text-slate-600 dark:text-slate-300"
                >
                  Tanggal (WIB)
                </label>
                <input
                  id="quick-add-date"
                  type="date"
                  max={getTodayWibYmd()}
                  value={dateStr}
                  onChange={(e) => {
                    setDateStr(e.target.value || getTodayWibYmd());
                    resetFormIdempotency();
                  }}
                  className="flex-1 rounded-xl border border-monetra-lightBorder bg-[#F7F9FC] px-3 py-1.5 text-xs tabular-nums text-slate-900 dark:border-monetra-darkBorder dark:bg-[#0B1120] dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => setShowDateInput(false)}
                  className="cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/50"
                >
                  Selesai
                </button>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="flex min-h-[48px] w-full cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-emerald py-3 text-sm font-bold text-white shadow-sm shadow-emerald-500/25 transition-transform active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-emeraldDark"
          >
            {isSubmitting && (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            )}
            <span>Simpan Catatan</span>
          </button>
        </form>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(sheetContent, document.body);
  }
  return sheetContent;
}
