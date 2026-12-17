import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Loader2, X } from "lucide-react";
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
const AMOUNT_PRESETS = [
  { label: "15rb", value: "15000" },
  { label: "25rb", value: "25000" },
  { label: "50rb", value: "50000" },
  { label: "100rb", value: "100000" },
] as const;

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

  const effectiveCategories =
    initialCategories.length > 0 ? initialCategories : loadedCategories;

  const categoryOptions = useMemo(() => {
    if (txType === "transfer") return [];
    const canonical =
      txType === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    const opts: Array<{ id: string; label: string }> = [];
    for (const name of canonical) {
      const matched = effectiveCategories.find(
        (c) => c.type === txType && c.name.toLowerCase() === name.toLowerCase(),
      );
      if (matched) {
        opts.push({
          id: matched.id,
          label: matched.icon ? `${matched.icon} ${name}` : name,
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

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Catat Transaksi Cepat"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div
        data-testid="quick-add-sheet-card"
        className="safe-pb animate-slide-up-fade max-h-[90dvh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Catat Cepat
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup catat cepat"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* 3 Type Pill Tabs */}
        <div className="mt-3 grid grid-cols-3 gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
          {(
            [
              { id: "expense", label: "Pengeluaran" },
              { id: "income", label: "Pemasukan" },
              { id: "transfer", label: "Transfer" },
            ] as const
          ).map((tab) => {
            const active = txType === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  setTxType(tab.id);
                  setCategoryId("");
                  setAdminFeeDigits("");
                  setFormError(null);
                  resetFormIdempotency();
                }}
                className={`min-h-[38px] touch-manipulation rounded-full py-2 text-xs font-bold transition-colors duration-150 ${
                  active
                    ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong"
                    : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {formError && (
          <div className="mt-3 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {formError}
          </div>
        )}

        {duplicateWarning && (
          <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-3.5 dark:border-amber-900/60 dark:bg-amber-950/40">
            <div className="flex items-start gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{duplicateWarning}</span>
            </div>
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setDuplicateWarning(null)}
                className="min-h-[38px] flex-1 rounded-xl border border-amber-300 bg-white py-1.5 text-xs font-bold text-amber-900 dark:border-amber-800 dark:bg-monetra-darkCard dark:text-amber-200"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void submitTransaction(true)}
                className="flex min-h-[38px] flex-1 items-center justify-center gap-1 rounded-xl bg-amber-600 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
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
          className="mt-4 space-y-3.5"
        >
          {/* Large Bento Rupiah Amount Box */}
          <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <label
              htmlFor="quick-add-amount"
              className="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-400"
            >
              Nominal (Rp)
            </label>
            <div className="relative">
              <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-lg font-extrabold text-slate-400 dark:text-slate-500">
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
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard py-3 pl-12 pr-4 text-2xl font-extrabold tracking-tight tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-50 dark:focus:border-monetra-cobaltDark"
              />
            </div>
            <div className="mt-2.5 grid grid-cols-4 gap-1.5">
              {AMOUNT_PRESETS.map((preset) => {
                const isSelected = amountDigits === preset.value;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setAmountDigits(preset.value);
                      resetFormIdempotency();
                    }}
                    className={`min-h-[34px] touch-manipulation rounded-xl text-xs font-bold tabular-nums transition-colors ${
                      isSelected
                        ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong"
                        : "border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 hover:border-monetra-cobalt/40 hover:text-monetra-cobaltStrong dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:text-monetra-cobaltDarkText"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Description */}
          <div>
            <label
              htmlFor="quick-add-desc"
              className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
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
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-500 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          {/* Wallets & Category */}
          {txType === "transfer" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="quick-add-from-wallet"
                    className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Dari Dompet
                  </label>
                  <select
                    id="quick-add-from-wallet"
                    disabled={isSubmitting}
                    value={walletId}
                    onChange={(e) => {
                      const nextFrom = e.target.value;
                      setWalletId(nextFrom);
                      if (nextFrom === toWalletId) {
                        const alt = wallets.find((w) => w.id !== nextFrom);
                        setToWalletId(alt?.id ?? "");
                      }
                      resetFormIdempotency();
                    }}
                    className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
                  >
                    {wallets.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="quick-add-to-wallet"
                    className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Ke Dompet
                  </label>
                  <select
                    id="quick-add-to-wallet"
                    disabled={isSubmitting}
                    value={toWalletId}
                    onChange={(e) => {
                      setToWalletId(e.target.value);
                      resetFormIdempotency();
                    }}
                    className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
                  >
                    {wallets
                      .filter((w) => w.id !== walletId)
                      .map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="quick-add-admin-fee"
                  className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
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
                    className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted py-2.5 pl-10 pr-3.5 text-sm font-semibold tabular-nums text-slate-900 placeholder:font-normal placeholder:text-slate-500 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Wallet Selector (Chip strip + accessible native select) */}
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="quick-add-wallet"
                    className="text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Dompet
                  </label>
                  <select
                    id="quick-add-wallet"
                    disabled={isSubmitting}
                    value={walletId}
                    onChange={(e) => {
                      setWalletId(e.target.value);
                      resetFormIdempotency();
                    }}
                    className="max-w-[180px] rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-1 text-xs font-semibold text-slate-800 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100"
                  >
                    {wallets.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                        {w.isDefault ? " (Utama)" : ""}
                      </option>
                    ))}
                  </select>
                </div>
                {wallets.length > 0 && (
                  <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
                    {wallets.map((w) => {
                      const active = walletId === w.id;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => {
                            setWalletId(w.id);
                            resetFormIdempotency();
                          }}
                          className={`min-h-[36px] shrink-0 touch-manipulation rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                            active
                              ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong"
                              : "border border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 hover:border-monetra-cobalt/40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200"
                          }`}
                        >
                          {w.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Category Selector (Chip strip + accessible native select) */}
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="quick-add-category"
                    className="text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Kategori
                  </label>
                  <select
                    id="quick-add-category"
                    disabled={isSubmitting}
                    value={categoryId}
                    onChange={(e) => {
                      setCategoryId(e.target.value);
                      resetFormIdempotency();
                    }}
                    className="max-w-[180px] rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-1 text-xs font-semibold text-slate-800 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100"
                  >
                    <option value="">Otomatis</option>
                    {categoryOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setCategoryId("");
                      resetFormIdempotency();
                    }}
                    className={`min-h-[36px] shrink-0 touch-manipulation rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                      categoryId === ""
                        ? "bg-monetra-obsidian text-white dark:bg-slate-100 dark:text-slate-900"
                        : "border border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200"
                    }`}
                  >
                    Otomatis
                  </button>
                  {categoryOptions.map((opt) => {
                    const active = categoryId === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => {
                          setCategoryId(opt.id);
                          resetFormIdempotency();
                        }}
                        className={`min-h-[36px] shrink-0 touch-manipulation rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                          active
                            ? "bg-monetra-obsidian text-white dark:bg-slate-100 dark:text-slate-900"
                            : "border border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Compact Date Toggle / Picker */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            {!showDateInput ? (
              <button
                type="button"
                onClick={() => setShowDateInput(true)}
                className="min-h-[32px] text-xs font-semibold text-monetra-cobaltStrong hover:underline dark:text-monetra-cobaltDarkText"
              >
                Tanggal: {dateStr === getTodayWibYmd() ? "Hari ini (WIB)" : dateStr} · Ubah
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
                  className="flex-1 rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-1.5 text-xs tabular-nums text-slate-900 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100"
                />
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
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
}
