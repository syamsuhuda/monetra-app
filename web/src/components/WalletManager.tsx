import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  Loader2,
  Pencil,
  Plus,
  ShieldCheck,
  Star,
  Wallet,
  X,
} from "lucide-react";
import { useOptionalFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  createWallet,
  fetchManagedWallets,
  setDefaultWallet,
  toFriendlyErrorMessage,
  updateWallet,
} from "../lib/api";
import { formatRupiah } from "../lib/currency";
import type { ManagedWalletItem, ManagedWalletType } from "../types/chat";

function formatThousandsId(digits: string): string {
  const clean = digits.replace(/[^\d]/g, "");
  if (!clean) return "";
  return Number.parseInt(clean, 10).toLocaleString("id-ID");
}

interface WalletManagerProps {
  token: string;
  onUnauthorized: () => void;
  onWalletsChanged?: () => void;
}

export function WalletManager({
  token,
  onUnauthorized,
  onWalletsChanged,
}: WalletManagerProps) {
  const fin = useOptionalFinancialData();
  const dataVersion = fin?.dataVersion ?? 0;
  const [wallets, setWallets] = useState<ManagedWalletItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isMutating, setIsMutating] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [showArchived, setShowArchived] = useState<boolean>(false);

  const [newName, setNewName] = useState<string>("");
  const [newBalanceDigits, setNewBalanceDigits] = useState<string>("");
  const [newType, setNewType] = useState<ManagedWalletType>("bank");
  const [newIsEmergencyFund, setNewIsEmergencyFund] = useState<boolean>(false);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState<string>("");
  const createPayloadRef = useRef<{
    name: string;
    initialBalance: number;
    type: ManagedWalletType;
    isEmergencyFund?: boolean;
  } | null>(null);
  const requestSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const isMutatingRef = useRef(false);

  const refreshStaleIfNeeded = (err: unknown) => {
    if (
      err instanceof ApiError &&
      [400, 404, 409, 422].includes(err.status) &&
      err.code !== "REQUEST_IN_PROGRESS" &&
      err.code !== "DUPLICATE_TRANSACTION_DETECTED"
    ) {
      void loadWallets();
      fin?.notifyDataChanged();
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadWallets = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchManagedWallets(token, onUnauthorized, true);
      if (!isMountedRef.current || seq !== requestSeqRef.current) return;
      setWallets(res.wallets);
    } catch (err) {
      if (!isMountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      if (err instanceof ApiError && err.status === 401) return;
      setErrorMsg(toFriendlyErrorMessage(err, "Gagal memuat daftar dompet."));
    } finally {
      if (isMountedRef.current && seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void loadWallets();
  }, [loadWallets, dataVersion]);

  const activeWallets = wallets.filter((w) => !w.isArchived);
  const archivedWallets = wallets.filter((w) => w.isArchived);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isMutatingRef.current || isMutating) return;
    const cleanName = newName.trim();
    if (!cleanName) {
      setErrorMsg("Nama dompet wajib diisi.");
      return;
    }
    const parsedBalance = newBalanceDigits
      ? Number.parseInt(newBalanceDigits, 10)
      : 0;
    if (!Number.isSafeInteger(parsedBalance) || parsedBalance < 0) {
      setErrorMsg("Saldo awal harus angka >= 0.");
      return;
    }

    const prev = createPayloadRef.current;
    const payload =
      prev &&
      prev.name === cleanName &&
      prev.initialBalance === parsedBalance &&
      prev.type === newType &&
      Boolean(prev.isEmergencyFund) === newIsEmergencyFund
        ? prev
        : {
            name: cleanName,
            initialBalance: parsedBalance,
            type: newType,
            ...(newIsEmergencyFund ? { isEmergencyFund: true } : {}),
          };
    createPayloadRef.current = payload;

    isMutatingRef.current = true;
    setIsMutating(true);
    setErrorMsg(null);
    try {
      await createWallet(token, payload, onUnauthorized);
      createPayloadRef.current = null;
      setNewName("");
      setNewBalanceDigits("");
      setNewIsEmergencyFund(false);
      setShowAddForm(false);
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        createPayloadRef.current = null;
      }
      refreshStaleIfNeeded(err);
      setErrorMsg(toFriendlyErrorMessage(err, "Gagal menambah dompet."));
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  };

  const handleRenameSubmit = async (walletId: string) => {
    if (isMutatingRef.current || isMutating) return;
    const clean = renameValue.trim();
    if (!clean) {
      setErrorMsg("Nama dompet tidak boleh kosong.");
      return;
    }
    isMutatingRef.current = true;
    setIsMutating(true);
    setErrorMsg(null);
    try {
      await updateWallet(token, walletId, { name: clean }, onUnauthorized);
      setRenamingId(null);
      setRenameValue("");
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshStaleIfNeeded(err);
      setErrorMsg(toFriendlyErrorMessage(err, "Gagal mengubah nama dompet."));
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  };

  const handleSetDefault = async (walletId: string) => {
    if (isMutatingRef.current || isMutating) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setErrorMsg(null);
    try {
      await setDefaultWallet(token, walletId, onUnauthorized);
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshStaleIfNeeded(err);
      setErrorMsg(toFriendlyErrorMessage(err, "Gagal mengatur dompet utama."));
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  };

  const handleToggleEmergencyFund = async (wallet: ManagedWalletItem) => {
    if (isMutatingRef.current || isMutating || wallet.isArchived) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setErrorMsg(null);
    try {
      await updateWallet(
        token,
        wallet.id,
        { isEmergencyFund: !wallet.isEmergencyFund },
        onUnauthorized,
      );
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshStaleIfNeeded(err);
      setErrorMsg(
        toFriendlyErrorMessage(err, "Gagal mengubah status Dana Darurat dompet."),
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  };

  const handleToggleArchive = async (
    wallet: ManagedWalletItem,
    isArchived: boolean,
  ) => {
    if (isMutatingRef.current || isMutating) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setErrorMsg(null);
    try {
      await updateWallet(token, wallet.id, { isArchived }, onUnauthorized);
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshStaleIfNeeded(err);
      setErrorMsg(
        toFriendlyErrorMessage(
          err,
          isArchived
            ? "Gagal mengarsipkan dompet."
            : "Gagal mengaktifkan kembali dompet.",
        ),
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  };

  return (
    <div className="space-y-3">
      {errorMsg && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* Add Wallet Button / Inline Form */}
      {!showAddForm ? (
        <button
          type="button"
          onClick={() => {
            setErrorMsg(null);
            setShowAddForm(true);
          }}
          className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[#0F0F12]/25 bg-monetra-lightMuted py-2.5 text-xs font-bold text-[#0F0F12] transition-colors hover:border-[#0F0F12]/50 hover:bg-black/5 active:scale-[0.99] dark:border-[#FAFAFA]/25 dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:hover:border-[#FAFAFA]/50 dark:hover:bg-white/10"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Tambah Dompet</span>
        </button>
      ) : (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
              Dompet Baru
            </span>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              aria-label="Batal tambah dompet"
              className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-700"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          <input
            type="text"
            maxLength={50}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Nama dompet (misal: Bank Jago, Blu)"
            className="min-h-[42px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              inputMode="numeric"
              value={formatThousandsId(newBalanceDigits)}
              onChange={(e) =>
                setNewBalanceDigits(e.target.value.replace(/[^\d]/g, ""))
              }
              placeholder="Saldo awal (Rp0)"
              className="min-h-[42px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs font-semibold tabular-nums text-slate-900 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
            />
            <select
              value={newType}
              onChange={(e) =>
                setNewType(e.target.value as ManagedWalletType)
              }
              aria-label="Tipe dompet"
              className="min-h-[42px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
            >
              <option value="bank">Bank</option>
              <option value="ewallet">E-Wallet</option>
              <option value="cash">Tunai</option>
              <option value="investment">Investasi</option>
            </select>
          </div>
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
            <input
              type="checkbox"
              checked={newIsEmergencyFund}
              onChange={(e) => setNewIsEmergencyFund(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-black/25 accent-[#0F0F12] dark:border-white/25 dark:accent-[#FAFAFA]"
            />
            <span className="min-w-0">
              <span className="block text-xs font-bold text-slate-800 dark:text-slate-100">
                Tandai sebagai Dana Darurat
              </span>
              <span className="block text-[10px] leading-relaxed text-slate-500 dark:text-slate-400">
                Saldo tetap masuk Total Kekayaan, namun dipisahkan dari hitungan
                aman belanja harian.
              </span>
            </span>
          </label>
          <button
            type="submit"
            disabled={isMutating}
            className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-[#0F0F12] text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
          >
            {isMutating && (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>Simpan Dompet</span>
          </button>
        </form>
      )}

      {/* Active Wallets List */}
      {isLoading ? (
        <div className="py-2 text-xs text-slate-400">Memuat daftar dompet...</div>
      ) : activeWallets.length === 0 ? (
        <div className="text-xs text-slate-500 dark:text-slate-400">
          Belum ada dompet aktif.
        </div>
      ) : (
        <div className="space-y-2">
          {activeWallets.map((w) => {
            const canArchive =
              w.currentBalance === 0 && activeWallets.length > 1;
            const archiveHint =
              activeWallets.length <= 1
                ? "Dompet aktif terakhir tidak bisa diarsipkan"
                : w.currentBalance !== 0
                  ? "Kosongkan saldo ke Rp0 dulu untuk mengarsipkan"
                  : `Arsipkan ${w.name}`;

            return (
              <div
                key={w.id}
                className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
              >
                {renamingId === w.id ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      maxLength={50}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      aria-label={`Nama baru untuk ${w.name}`}
                      className="min-h-[38px] min-w-0 flex-1 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-1.5 text-xs text-slate-900 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
                    />
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void handleRenameSubmit(w.id)}
                      className="min-h-[38px] rounded-xl bg-[#0F0F12] px-3 py-1.5 text-[11px] font-bold text-white transition-colors hover:bg-[#27272A] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                    >
                      Simpan
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingId(null);
                        setRenameValue("");
                      }}
                      className="min-h-[38px] rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-1.5 text-[11px] font-bold text-slate-600 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-300"
                    >
                      Batal
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Wallet
                          className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400"
                          aria-hidden="true"
                        />
                        <span className="truncate text-xs font-bold text-slate-900 dark:text-slate-100">
                          {w.name}
                        </span>
                        {w.isDefault && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-[#0F0F12] px-2 py-0.5 text-[9px] font-bold text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
                            <Star className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                            Utama
                          </span>
                        )}
                        {w.isEmergencyFund && (
                          <span className="inline-flex items-center gap-0.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-2 py-0.5 text-[9px] font-bold text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA]">
                            <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                            Dana Darurat
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs font-extrabold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                        {formatRupiah(w.currentBalance)}
                      </div>
                      {w.currentBalance !== 0 && activeWallets.length > 1 && (
                        <div className="mt-0.5 text-[10px] text-[#63636E] dark:text-[#8A8A94]">
                          Arsip tersedia jika saldo Rp0
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {!w.isDefault && (
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => void handleSetDefault(w.id)}
                          aria-label={`Jadikan ${w.name} utama`}
                          title="Jadikan Utama"
                          className="min-h-[36px] touch-manipulation rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-1 text-[10px] font-bold text-[#0F0F12] transition-colors hover:bg-black/5 disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-white/10"
                        >
                          Utama
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isMutating}
                        aria-label={
                          w.isEmergencyFund
                            ? `Lepas Dana Darurat ${w.name}`
                            : `Tandai ${w.name} sebagai Dana Darurat`
                        }
                        title={
                          w.isEmergencyFund
                            ? "Lepas tanda Dana Darurat"
                            : "Tandai sebagai Dana Darurat"
                        }
                        onClick={() => void handleToggleEmergencyFund(w)}
                        className={`flex h-9 w-9 touch-manipulation items-center justify-center rounded-xl transition-colors disabled:opacity-50 ${
                          w.isEmergencyFund
                            ? "bg-[#0F0F12] text-white hover:bg-[#27272A] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                            : "text-[#63636E] hover:bg-black/5 hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-white/10 dark:hover:text-[#FAFAFA]"
                        }`}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={isMutating}
                        aria-label={`Ubah nama ${w.name}`}
                        onClick={() => {
                          setErrorMsg(null);
                          setRenamingId(w.id);
                          setRenameValue(w.name);
                        }}
                        className="flex h-9 w-9 touch-manipulation items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-700"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={isMutating || !canArchive}
                        title={archiveHint}
                        aria-label={`Arsipkan ${w.name}`}
                        onClick={() => void handleToggleArchive(w, true)}
                        className="flex h-9 w-9 touch-manipulation items-center justify-center rounded-xl text-amber-600 transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-35 dark:text-amber-400 dark:hover:bg-amber-950/60"
                      >
                        <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Collapsible Archived Wallets */}
      {archivedWallets.length > 0 && (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="flex min-h-[36px] w-full items-center justify-between rounded-xl px-1.5 py-1 text-[11px] font-bold text-slate-500 transition-colors hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
          >
            <span>Dompet Diarsipkan ({archivedWallets.length})</span>
            {showArchived ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>

          {showArchived && (
            <div className="mt-1.5 space-y-1.5">
              {archivedWallets.map((w) => (
                <div
                  key={w.id}
                  className="flex items-center justify-between gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted/70 px-3.5 py-2.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-slate-600 dark:text-slate-300">
                      {w.name}
                    </div>
                    <div className="text-[10px] tabular-nums text-slate-400">
                      {formatRupiah(w.currentBalance)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isMutating}
                    onClick={() => void handleToggleArchive(w, false)}
                    className="inline-flex min-h-[36px] touch-manipulation items-center gap-1 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-1.5 text-[11px] font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                  >
                    <ArchiveRestore className="h-3 w-3" aria-hidden="true" />
                    <span>Aktifkan Kembali</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface WalletManagerSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
  onWalletsChanged?: () => void;
}

export function WalletManagerSheet({
  isOpen,
  onClose,
  token,
  onUnauthorized,
  onWalletsChanged,
}: WalletManagerSheetProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 lg:items-stretch lg:justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Kelola Dompet"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard shadow-2xl lg:h-[100dvh] lg:max-h-none lg:max-w-md lg:rounded-none lg:border-l lg:border-t-0 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="shrink-0 border-b border-monetra-lightBorder px-5 pb-3.5 pt-3 lg:pt-5 dark:border-monetra-darkBorder">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 lg:hidden dark:bg-white/20" />
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
                Kelola Dompet
              </h2>
              <p className="text-xs text-[#63636E] dark:text-[#8A8A94]">
                Tambah, ubah nama, pilih dompet utama, atau arsipkan
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup kelola dompet"
              className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#52525B] transition-colors hover:bg-black/10 active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <WalletManager
            token={token}
            onUnauthorized={onUnauthorized}
            onWalletsChanged={onWalletsChanged}
          />
        </div>
      </div>
    </div>
  );
}
