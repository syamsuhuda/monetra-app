import { useEffect, useMemo, useState } from "react";
import { Loader2, X } from "lucide-react";
import { useOptionalFinancialData } from "../../context/FinancialDataContext";
import {
  ApiError,
  fetchTransactions,
  toFriendlyErrorMessage,
  updateTransaction,
} from "../../lib/api";
import { formatRupiah } from "../../lib/currency";
import type {
  ChatTransactionMeta,
  WebTransactionCategory,
  WebTransactionWallet,
} from "../../types/chat";

interface QuickEditTransactionSheetProps {
  isOpen: boolean;
  txMeta: ChatTransactionMeta | null;
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: (updated: ChatTransactionMeta) => void;
}

function toWibYmd(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
    return now.toISOString().slice(0, 10);
  }
  return new Date(ms + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function preserveWibTimeIso(originalIso: string, dateYmd: string): string {
  const ms = Date.parse(originalIso);
  if (!Number.isNaN(ms)) {
    const wib = new Date(ms + 7 * 60 * 60 * 1000);
    const timeHms = wib.toISOString().slice(11, 19);
    return `${dateYmd}T${timeHms}+07:00`;
  }
  return `${dateYmd}T12:00:00+07:00`;
}

export function QuickEditTransactionSheet({
  isOpen,
  txMeta,
  token,
  onUnauthorized,
  onClose,
  onSaved,
}: QuickEditTransactionSheetProps) {
  const fin = useOptionalFinancialData();
  const [description, setDescription] = useState("");
  const [amountStr, setAmountStr] = useState("");
  const [txType, setTxType] = useState<"expense" | "income" | "transfer">(
    "expense",
  );
  const [walletId, setWalletId] = useState("");
  const [categoryId, setCategoryId] = useState<string>("");
  const [dateYmd, setDateYmd] = useState("");

  const [wallets, setWallets] = useState<WebTransactionWallet[]>([]);
  const [categories, setCategories] = useState<WebTransactionCategory[]>([]);
  const [isLoadingMeta, setIsLoadingMeta] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !txMeta) return;
    setDescription(txMeta.description);
    setAmountStr(String(txMeta.amount));
    setTxType(txMeta.type);
    setWalletId(txMeta.walletId);
    setCategoryId(txMeta.categoryId ?? "");
    setDateYmd(toWibYmd(txMeta.transactionDate));
    setFormError(null);

    let active = true;
    setIsLoadingMeta(true);
    const month = toWibYmd(txMeta.transactionDate).slice(0, 7);
    fetchTransactions(token, { month, limit: 1 }, onUnauthorized)
      .then((res) => {
        if (!active) return;
        setWallets(res.wallets);
        setCategories(res.categories);
      })
      .catch(() => {
        // Keep editable fallback even if metadata fetch fails
      })
      .finally(() => {
        if (active) setIsLoadingMeta(false);
      });

    return () => {
      active = false;
    };
  }, [isOpen, txMeta, token, onUnauthorized]);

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

  const filteredCategories = useMemo(
    () => categories.filter((c) => c.type === txType),
    [categories, txType],
  );

  if (!isOpen || !txMeta) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const cleanDesc = description.trim();
    if (!cleanDesc) {
      setFormError("Deskripsi transaksi tidak boleh kosong.");
      return;
    }
    const parsedAmount = Number(amountStr.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
      setFormError("Nominal harus lebih dari 0.");
      return;
    }
    if (!walletId) {
      setFormError("Pilih dompet terlebih dahulu.");
      return;
    }
    if (!dateYmd) {
      setFormError("Tanggal transaksi wajib diisi.");
      return;
    }

    const isTransfer = txType === "transfer";
    const transactionDate = preserveWibTimeIso(txMeta.transactionDate, dateYmd);
    setIsSubmitting(true);
    setFormError(null);
    try {
      await updateTransaction(
        token,
        txMeta.transactionId,
        {
          description: cleanDesc,
          amount: isTransfer ? txMeta.amount : parsedAmount,
          type: isTransfer ? txMeta.type : txType,
          categoryId: categoryId || null,
          walletId: isTransfer ? txMeta.walletId : walletId,
          transactionDate,
        },
        onUnauthorized,
      );

      const matchedWallet = wallets.find((w) => w.id === walletId);
      const matchedCat = categories.find((c) => c.id === categoryId);
      onSaved({
        ...txMeta,
        description: cleanDesc,
        amount: isTransfer ? txMeta.amount : parsedAmount,
        type: txType,
        walletId: isTransfer ? txMeta.walletId : walletId,
        walletName: isTransfer
          ? txMeta.walletName
          : (matchedWallet?.name ?? txMeta.walletName),
        categoryId: isTransfer ? txMeta.categoryId : categoryId || null,
        categoryName: isTransfer
          ? txMeta.categoryName
          : (matchedCat?.name ?? txMeta.categoryName),
        transactionDate,
        usedDefaultWallet: false,
        warnings: undefined,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        [400, 404, 409, 422].includes(err.status) &&
        err.code !== "REQUEST_IN_PROGRESS" &&
        err.code !== "DUPLICATE_TRANSACTION_DETECTED"
      ) {
        fin?.notifyDataChanged();
      }
      setFormError(
        toFriendlyErrorMessage(err, "Gagal memperbarui transaksi."),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit Transaksi"
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade max-h-[88dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Edit Cepat Transaksi
          </h2>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup edit transaksi"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {formError && (
          <div className="mt-3 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
          <div>
            <label
              htmlFor="quick-edit-desc"
              className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
            >
              Keterangan
            </label>
            <input
              id="quick-edit-desc"
              type="text"
              maxLength={255}
              disabled={isSubmitting}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="quick-edit-amount"
                className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Nominal (Rp)
              </label>
              <input
                id="quick-edit-amount"
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                disabled={isSubmitting || txType === "transfer"}
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm font-bold tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              />
            </div>

            <div>
              <label
                htmlFor="quick-edit-date"
                className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Tanggal (WIB)
              </label>
              <input
                id="quick-edit-date"
                type="date"
                disabled={isSubmitting}
                value={dateYmd}
                onChange={(e) => setDateYmd(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2.5 text-sm tabular-nums text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="quick-edit-wallet"
              className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
            >
              Dompet
            </label>
            {isLoadingMeta && wallets.length === 0 ? (
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Memuat dompet...
              </div>
            ) : (
              <select
                id="quick-edit-wallet"
                disabled={isSubmitting || txType === "transfer"}
                value={walletId}
                onChange={(e) => setWalletId(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              >
                {wallets.length === 0 && (
                  <option value={txMeta.walletId}>{txMeta.walletName}</option>
                )}
                {wallets.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({formatRupiah(w.balance)})
                  </option>
                ))}
              </select>
            )}
            {txType === "transfer" && (
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                Nominal dan dompet mutasi transfer tidak dapat diubah lewat Edit Cepat.
              </p>
            )}
          </div>

          {txType !== "transfer" && (
            <div>
              <label
                htmlFor="quick-edit-category"
                className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Kategori
              </label>
              <select
                id="quick-edit-category"
                disabled={isSubmitting}
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-sm text-slate-900 transition-colors focus:border-monetra-cobalt focus:bg-white focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDark dark:focus:bg-monetra-darkCard"
              >
                {filteredCategories.length === 0 && txMeta.categoryId && (
                  <option value={txMeta.categoryId}>
                    {txMeta.categoryName}
                  </option>
                )}
                {filteredCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.icon ? `${c.icon} ` : ""}
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
          >
            {isSubmitting && (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            )}
            <span>Simpan Perubahan</span>
          </button>
        </form>
      </div>
    </div>
  );
}
