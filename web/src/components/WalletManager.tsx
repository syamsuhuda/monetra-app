import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  Loader2,
  MoreHorizontal,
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
  const walletSyncKey = `${fin?.financeVersion ?? dataVersion}:${fin?.settingsVersion ?? dataVersion}`;
  const [wallets, setWallets] = useState<ManagedWalletItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isMutating, setIsMutating] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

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
  const loadAbortRef = useRef<AbortController | null>(null);
  const hasLoadedOnceRef = useRef(false);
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
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadWallets = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++requestSeqRef.current;
    if (!hasLoadedOnceRef.current) {
      setIsLoading(true);
    }
    setErrorMsg(null);
    try {
      const res = await fetchManagedWallets(
        token,
        onUnauthorized,
        true,
        controller.signal,
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== requestSeqRef.current
      ) {
        return;
      }
      hasLoadedOnceRef.current = true;
      setWallets(res.wallets);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== requestSeqRef.current
      ) {
        return;
      }
      if (err instanceof Error && err.name === "AbortError") return;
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
  }, [loadWallets, walletSyncKey]);

  const activeWallets = useMemo(() => {
    return wallets
      .filter((w) => !w.isArchived)
      .sort((a, b) => {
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

  const archivedWallets = useMemo(
    () => wallets.filter((w) => w.isArchived),
    [wallets],
  );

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
      setOpenMenuId(null);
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
      setOpenMenuId(null);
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
      setOpenMenuId(null);
      await loadWallets();
      onWalletsChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshStaleIfNeeded(err);
      setErrorMsg(
        toFriendlyErrorMessage(
          err,
          "Gagal mengubah status Dana Darurat dompet.",
        ),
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
      setOpenMenuId(null);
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
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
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
          className="flex min-h-[42px] w-full cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-dashed border-emerald-300 bg-emerald-50/70 py-2.5 text-xs font-bold text-emerald-700 transition-colors hover:bg-emerald-100/70 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Tambah Dompet</span>
        </button>
      ) : (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
              Dompet Baru
            </span>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              aria-label="Batal tambah dompet"
              className="cursor-pointer rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-700"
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
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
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
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
            <select
              value={newType}
              onChange={(e) =>
                setNewType(e.target.value as ManagedWalletType)
              }
              aria-label="Tipe dompet"
              className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="bank">Bank</option>
              <option value="ewallet">E-Wallet</option>
              <option value="cash">Tunai</option>
              <option value="investment">Investasi</option>
            </select>
          </div>
          <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-slate-200 bg-white px-2.5 py-2 dark:border-slate-700 dark:bg-slate-900">
            <input
              type="checkbox"
              checked={newIsEmergencyFund}
              onChange={(e) => setNewIsEmergencyFund(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
            />
            <span className="min-w-0">
              <span className="block text-xs font-bold text-slate-800 dark:text-slate-100">
                Tandai sebagai Dana Darurat
              </span>
              <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                Saldo tetap masuk Total Kekayaan, dipisahkan dari batas belanja
                harian.
              </span>
            </span>
          </label>
          <button
            type="submit"
            disabled={isMutating}
            className="flex min-h-[40px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-600 text-xs font-bold text-white disabled:opacity-60"
          >
            {isMutating && (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>Simpan Dompet</span>
          </button>
        </form>
      )}

      {/* Active Wallets List */}
      {isLoading && !hasLoadedOnceRef.current ? (
        <div className="py-2 text-xs text-slate-400">
          Memuat daftar dompet...
        </div>
      ) : activeWallets.length === 0 ? (
        <div className="text-xs text-slate-500 dark:text-slate-400">
          Belum ada dompet aktif.
        </div>
      ) : (
        <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200/80 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
          {activeWallets.map((w) => {
            const canArchive =
              w.currentBalance === 0 && activeWallets.length > 1;
            const archiveHint =
              activeWallets.length <= 1
                ? "Dompet aktif terakhir tidak bisa diarsipkan"
                : w.currentBalance !== 0
                  ? "Kosongkan saldo ke Rp0 dulu untuk mengarsipkan"
                  : null;
            const isExpanded = openMenuId === w.id;

            return (
              <div key={w.id} className="px-3 py-2.5">
                {renamingId === w.id ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      maxLength={50}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      aria-label={`Nama baru untuk ${w.name}`}
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void handleRenameSubmit(w.id)}
                      className="min-h-[36px] cursor-pointer rounded-lg bg-emerald-600 px-3 text-xs font-bold text-white disabled:opacity-50"
                    >
                      Simpan
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingId(null);
                        setRenameValue("");
                      }}
                      className="min-h-[36px] cursor-pointer rounded-lg border border-slate-300 px-2.5 text-xs font-bold text-slate-600 dark:border-slate-700 dark:text-slate-300"
                    >
                      Batal
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2.5">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenMenuId((prev) => (prev === w.id ? null : w.id))
                        }
                        className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-lg py-0.5"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <div
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                              w.isDefault
                                ? "bg-emerald-50 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400"
                                : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                            }`}
                          >
                            <Wallet className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                                {w.name}
                              </span>
                              {w.isDefault && (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
                                  <Star
                                    className="h-2.5 w-2.5 fill-current"
                                    aria-hidden="true"
                                  />
                                  Utama
                                </span>
                              )}
                              {w.isEmergencyFund && (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-700 dark:bg-sky-950/70 dark:text-sky-300">
                                  <ShieldCheck
                                    className="h-2.5 w-2.5"
                                    aria-hidden="true"
                                  />
                                  Dana Darurat
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <span
                          className={`shrink-0 text-right text-xs font-bold tabular-nums ${
                            w.currentBalance > 0
                              ? "text-slate-900 dark:text-slate-100"
                              : "text-slate-400 dark:text-slate-500"
                          }`}
                        >
                          {formatRupiah(w.currentBalance)}
                        </span>
                      </button>

                      <button
                        type="button"
                        aria-label={`Aksi untuk ${w.name}`}
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setOpenMenuId((prev) => (prev === w.id ? null : w.id))
                        }
                        className={`flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                          isExpanded
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                            : "text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                        }`}
                      >
                        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>

                    {isExpanded && (
                      <div className="mt-2.5 rounded-xl bg-slate-50/90 p-2 dark:bg-slate-800/60">
                        <div className="grid grid-cols-2 gap-1.5">
                          {!w.isDefault && (
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => void handleSetDefault(w.id)}
                              aria-label={`Jadikan ${w.name} utama`}
                              className="flex min-h-[38px] cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-300"
                            >
                              <Star className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Jadikan Utama</span>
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
                            onClick={() => void handleToggleEmergencyFund(w)}
                            className={`flex min-h-[38px] cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
                              w.isEmergencyFund
                                ? "border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-800/80 dark:bg-sky-950/60 dark:text-sky-300"
                                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                            }`}
                          >
                            <ShieldCheck
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>
                              {w.isEmergencyFund
                                ? "Lepas Dana Darurat"
                                : "Dana Darurat"}
                            </span>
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
                            className="flex min-h-[38px] cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Ubah Nama</span>
                          </button>

                          <button
                            type="button"
                            disabled={isMutating || !canArchive}
                            title={archiveHint ?? `Arsipkan ${w.name}`}
                            aria-label={`Arsipkan ${w.name}`}
                            onClick={() => void handleToggleArchive(w, true)}
                            className="flex min-h-[38px] cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-xs font-semibold text-amber-700 transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-45 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300"
                          >
                            <Archive
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>Arsipkan</span>
                          </button>
                        </div>

                        {archiveHint && (
                          <p className="mt-1.5 px-1 text-[11px] text-slate-500 dark:text-slate-400">
                            {archiveHint}
                          </p>
                        )}
                      </div>
                    )}
                  </>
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
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-1 py-1 text-[11px] font-bold text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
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
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/70 bg-slate-100/70 px-3 py-2 dark:border-slate-800 dark:bg-slate-900/60"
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
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-bold text-emerald-700 shadow-sm hover:bg-emerald-50 disabled:opacity-50 dark:bg-slate-800 dark:text-emerald-300"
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
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-[1px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Kelola Dompet"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade max-h-[85dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="flex items-center justify-between pb-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-50">
              Kelola Dompet
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tambah, ubah nama, pilih dompet utama, atau arsipkan
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup kelola dompet"
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <WalletManager
          token={token}
          onUnauthorized={onUnauthorized}
          onWalletsChanged={onWalletsChanged}
        />
      </div>
    </div>
  );
}
