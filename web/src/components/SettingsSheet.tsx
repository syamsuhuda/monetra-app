import { useEffect, useRef, useState } from "react";
import {
  browserSupportsWebAuthn,
  startAuthentication,
} from "@simplewebauthn/browser";
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  CreditCard,
  FileSpreadsheet,
  Fingerprint,
  KeyRound,
  Loader2,
  LogOut,
  Mail,
  Pencil,
  Plus,
  RotateCcw,
  Settings,
  ShieldCheck,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import {
  ApiError,
  fetchManagedWallets,
  fetchPaymentAccounts,
  getWebAuthnLoginOptions,
  logoutAllDevices,
  savePaymentAccounts,
  toFriendlyErrorMessage,
  type SecurityStatusResponse,
  type WebAuthnStatus,
} from "../lib/api";
import { useFinancialData } from "../context/FinancialDataContext";
import type { PaymentAccount } from "../types/chat";
import {
  BackupRestoreSheet,
  getLastBackupTimestamp,
} from "./BackupRestoreSheet";
import { TabHeader } from "./TabHeader";
import { WalletManager } from "./WalletManager";

export type SettingsSubView = "main" | "wallets" | "payment_accounts";

interface SettingsSheetProps {
  mode?: "sheet" | "page";
  isOpen: boolean;
  onClose: () => void;
  initialSubView?: SettingsSubView;
  onSubViewConsumed?: () => void;
  token: string;
  onUnauthorized: () => void;
  securityStatus: SecurityStatusResponse | null;
  biometricStatus: WebAuthnStatus | null;
  notifPermission: NotificationPermission | "unsupported";
  notifInfoBanner?: string | null;
  onDismissNotifBanner?: () => void;
  urgentDebtCount: number;
  isResettingChat: boolean;
  onOpenBiometric: () => void;
  onOpenChangePin: () => void;
  onOpenChangeEmail: () => void;
  onOpenExportCsv: () => void;
  onRequestNotifications: () => Promise<void>;
  onConfirmResetChat: () => Promise<void>;
  onLogout: () => void;
}

export function SettingsSheet({
  mode = "sheet",
  isOpen,
  onClose,
  initialSubView = "main",
  onSubViewConsumed,
  token,
  onUnauthorized,
  securityStatus,
  biometricStatus,
  notifPermission,
  notifInfoBanner,
  onDismissNotifBanner,
  urgentDebtCount,
  isResettingChat,
  onOpenBiometric,
  onOpenChangePin,
  onOpenChangeEmail,
  onOpenExportCsv,
  onRequestNotifications,
  onConfirmResetChat,
  onLogout,
}: SettingsSheetProps) {
  const { dataVersion, settingsVersion, notifyDataChanged } = useFinancialData();
  const settingsSyncVersion = settingsVersion ?? dataVersion;
  const hasLoadedAccountsRef = useRef(false);
  const [activeSubView, setActiveSubView] =
    useState<SettingsSubView>(initialSubView);
  const [activeWalletCount, setActiveWalletCount] = useState<number | null>(
    null,
  );
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [confirmingLogoutAll, setConfirmingLogoutAll] = useState(false);
  const [logoutAllPin, setLogoutAllPin] = useState("");
  const [isLoggingOutAll, setIsLoggingOutAll] = useState(false);
  const [logoutAllError, setLogoutAllError] = useState<string | null>(null);
  const [isBackupSheetOpen, setIsBackupSheetOpen] = useState(false);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(() =>
    getLastBackupTimestamp(),
  );
  const [paymentAccounts, setPaymentAccounts] = useState<PaymentAccount[]>([]);
  const [isLoadingAccounts, setIsLoadingAccounts] = useState(false);
  const [accountsLoadFailed, setAccountsLoadFailed] = useState(false);
  const [isSavingAccounts, setIsSavingAccounts] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountsReloadTick, setAccountsReloadTick] = useState(0);
  const [editingAccount, setEditingAccount] = useState<{
    id?: string;
    label: string;
    accountNumber: string;
    accountName: string;
    isDefault: boolean;
  } | null>(null);

  useEffect(() => {
    if (initialSubView && initialSubView !== "main") {
      setActiveSubView(initialSubView);
      onSubViewConsumed?.();
    }
  }, [initialSubView, onSubViewConsumed]);

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    fetchManagedWallets(token, onUnauthorized, false, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setActiveWalletCount(res.wallets.filter((w) => !w.isArchived).length);
      })
      .catch(() => {
        // Ignore transient count preload errors
      });
    return () => {
      controller.abort();
    };
  }, [isOpen, token, onUnauthorized, settingsSyncVersion]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    if (!hasLoadedAccountsRef.current) {
      setIsLoadingAccounts(true);
    }
    setAccountsLoadFailed(false);
    setAccountError(null);
    fetchPaymentAccounts(token, onUnauthorized)
      .then((list) => {
        if (active) {
          hasLoadedAccountsRef.current = true;
          setPaymentAccounts(list);
          setAccountsLoadFailed(false);
        }
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) return;
        if (!hasLoadedAccountsRef.current) {
          setAccountsLoadFailed(true);
        }
        setAccountError(
          toFriendlyErrorMessage(err, "Gagal memuat daftar rekening pembayaran."),
        );
      })
      .finally(() => {
        if (active) setIsLoadingAccounts(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen, token, onUnauthorized, accountsReloadTick, settingsSyncVersion]);

  const handleSaveAccountForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAccount || isSavingAccounts || accountsLoadFailed) return;
    const label = editingAccount.label.trim();
    const accountNumber = editingAccount.accountNumber.trim();
    const accountName = editingAccount.accountName.trim();
    if (!label || accountNumber.length < 3 || !accountName) {
      setAccountError(
        "Nama bank/e-wallet, nomor (min 3 digit), dan atas nama wajib diisi.",
      );
      return;
    }

    const baseList = editingAccount.isDefault
      ? paymentAccounts.map((a) => ({ ...a, isDefault: false }))
      : [...paymentAccounts];

    const nextItem: PaymentAccount = {
      id: editingAccount.id || crypto.randomUUID(),
      label,
      accountNumber,
      accountName,
      isDefault: editingAccount.isDefault,
    };

    const existingIdx = baseList.findIndex((a) => a.id === nextItem.id);
    if (existingIdx >= 0) {
      baseList[existingIdx] = nextItem;
    } else {
      if (baseList.length >= 5) {
        setAccountError("Maksimal 5 rekening pembayaran.");
        return;
      }
      baseList.push(nextItem);
    }

    setIsSavingAccounts(true);
    setAccountError(null);
    try {
      const saved = await savePaymentAccounts(token, baseList, onUnauthorized);
      setPaymentAccounts(saved);
      setEditingAccount(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setAccountError(toFriendlyErrorMessage(err, "Gagal menyimpan rekening."));
    } finally {
      setIsSavingAccounts(false);
    }
  };

  const handleDeleteAccount = async (id: string) => {
    if (isSavingAccounts) return;
    const nextList = paymentAccounts.filter((a) => a.id !== id);
    setIsSavingAccounts(true);
    setAccountError(null);
    try {
      const saved = await savePaymentAccounts(token, nextList, onUnauthorized);
      setPaymentAccounts(saved);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setAccountError(toFriendlyErrorMessage(err, "Gagal menghapus rekening."));
    } finally {
      setIsSavingAccounts(false);
    }
  };

  useEffect(() => {
    if (!isOpen) {
      setConfirmingReset(false);
      setConfirmingLogout(false);
      setConfirmingLogoutAll(false);
      setLogoutAllPin("");
      setLogoutAllError(null);
      setActiveSubView("main");
      setEditingAccount(null);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !isResettingChat &&
        !isBackupSheetOpen &&
        !isLoggingOutAll
      ) {
        if (confirmingLogoutAll) {
          setConfirmingLogoutAll(false);
          setLogoutAllPin("");
          setLogoutAllError(null);
          return;
        }
        if (confirmingLogout) {
          setConfirmingLogout(false);
          return;
        }
        if (activeSubView !== "main") {
          setActiveSubView("main");
          setEditingAccount(null);
          return;
        }
        if (mode === "sheet") {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isOpen,
    isResettingChat,
    isBackupSheetOpen,
    isLoggingOutAll,
    confirmingLogoutAll,
    confirmingLogout,
    activeSubView,
    mode,
    onClose,
  ]);

  if (!isOpen) return null;

  const isBiometricActive = Boolean(
    biometricStatus?.enabled ?? securityStatus?.webauthnEnabled,
  );
  const canUsePasskeyStepUp =
    isBiometricActive &&
    typeof window !== "undefined" &&
    browserSupportsWebAuthn();

  const formatLogoutAllError = (err: unknown): string => {
    if (err instanceof ApiError) {
      if (err.code === "PIN_HARD_LOCKED" || err.isHardLocked) {
        return "Login PIN dibekukan karena terlalu banyak percobaan salah. Gunakan sidik jari atau pulihkan lewat Reset PIN di layar masuk.";
      }
      if (err.status === 423 || err.code === "PIN_LOCKED") {
        return err.message;
      }
      return err.message;
    }
    return toFriendlyErrorMessage(
      err,
      "Gagal keluar dari semua perangkat. Coba lagi sebentar ya.",
    );
  };

  const handleLogoutAllWithPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoggingOutAll) return;
    const cleanPin = logoutAllPin.trim();
    if (!/^\d{6}$/.test(cleanPin)) {
      setLogoutAllError("Masukkan PIN Monetra 6 digit angka.");
      return;
    }
    setIsLoggingOutAll(true);
    setLogoutAllError(null);
    try {
      const res = await logoutAllDevices(
        token,
        { pin: cleanPin },
        onUnauthorized,
      );
      if (res.ok) {
        setConfirmingLogoutAll(false);
        setLogoutAllPin("");
        triggerCloseIfSheet();
        onLogout();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !err.code) {
        return;
      }
      setLogoutAllPin("");
      setLogoutAllError(formatLogoutAllError(err));
    } finally {
      setIsLoggingOutAll(false);
    }
  };

  const handleLogoutAllWithPasskey = async () => {
    if (isLoggingOutAll) return;
    setIsLoggingOutAll(true);
    setLogoutAllError(null);
    try {
      const optionsJSON = await getWebAuthnLoginOptions();
      const assertion = await startAuthentication({ optionsJSON });
      const res = await logoutAllDevices(
        token,
        { webauthnResponse: assertion },
        onUnauthorized,
      );
      if (res.ok) {
        setConfirmingLogoutAll(false);
        setLogoutAllPin("");
        triggerCloseIfSheet();
        onLogout();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !err.code) {
        return;
      }
      if (
        err instanceof Error &&
        (err.name === "NotAllowedError" || err.name === "AbortError")
      ) {
        setLogoutAllError("Verifikasi sidik jari dibatalkan.");
        return;
      }
      setLogoutAllError(formatLogoutAllError(err));
    } finally {
      setIsLoggingOutAll(false);
    }
  };
  const maskedEmail = securityStatus?.maskedEmail ?? null;

  const notifBadge =
    notifPermission === "granted"
      ? {
          text: urgentDebtCount > 0 ? `Aktif (${urgentDebtCount})` : "Aktif",
          cls: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300",
        }
      : notifPermission === "denied"
        ? {
            text: "Diblokir",
            cls: "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300",
          }
        : notifPermission === "unsupported"
          ? {
              text: "Tidak didukung",
              cls: "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
            }
          : {
              text: "Aktifkan",
              cls: "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300",
            };

  const walletSummaryText =
    activeWalletCount === null
      ? "Atur dompet & dana darurat"
      : `${activeWalletCount} dompet aktif`;

  const accountSummaryText = isLoadingAccounts
    ? "Memuat rekening..."
    : accountsLoadFailed
      ? "Gagal memuat rekening"
      : paymentAccounts.length > 0
        ? `${paymentAccounts.length} rekening tersimpan`
        : "Belum diatur";

  const triggerCloseIfSheet = () => {
    if (mode === "sheet") onClose();
  };

  const mainContent = (
    <>
      {activeSubView === "main" ? (
        <div className="space-y-4">
          {notifInfoBanner && (
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/60 dark:text-emerald-200">
              <span>{notifInfoBanner}</span>
              {onDismissNotifBanner && (
                <button
                  type="button"
                  onClick={onDismissNotifBanner}
                  aria-label="Tutup info notifikasi"
                  className="cursor-pointer rounded-lg p-1 hover:bg-emerald-200/50 dark:hover:bg-emerald-900/50"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {/* Group 1: Keamanan & Notifikasi */}
          <section>
            <h3 className="mb-2 px-1 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Keamanan &amp; Notifikasi
            </h3>
            <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
              {/* Sidik Jari */}
              <button
                type="button"
                onClick={() => {
                  triggerCloseIfSheet();
                  onOpenBiometric();
                }}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400">
                    <Fingerprint className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Sidik Jari
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Masuk cepat tanpa ketik PIN
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      isBiometricActive
                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                    }`}
                  >
                    {isBiometricActive ? "Aktif" : "Belum aktif"}
                  </span>
                  <ChevronRight
                    className="h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                </div>
              </button>

              {/* Ganti PIN */}
              <button
                type="button"
                onClick={() => {
                  triggerCloseIfSheet();
                  onOpenChangePin();
                }}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:border-slate-800 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Ganti PIN
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Ubah PIN 6 angka lewat kode email
                    </div>
                  </div>
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-slate-400"
                  aria-hidden="true"
                />
              </button>

              {/* Email Pemulihan */}
              <button
                type="button"
                onClick={() => {
                  triggerCloseIfSheet();
                  onOpenChangeEmail();
                }}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:border-slate-800 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    <Mail className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Email Pemulihan
                    </div>
                    <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                      {maskedEmail ?? "Belum diatur"}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="rounded-lg bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
                    Ubah
                  </span>
                  <ChevronRight
                    className="h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                </div>
              </button>

              {/* Notifikasi & Pengingat */}
              <button
                type="button"
                onClick={() => void onRequestNotifications()}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:border-slate-800 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
                    <Bell className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Notifikasi &amp; Pengingat
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Pengingat pinjaman jatuh tempo di HP
                    </div>
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${notifBadge.cls}`}
                >
                  {notifBadge.text}
                </span>
              </button>
            </div>
          </section>

          {/* Group 2: Dompet & Rekening (Drill-Down) */}
          <section>
            <h3 className="mb-2 px-1 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Dompet &amp; Rekening
            </h3>
            <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                onClick={() => setActiveSubView("wallets")}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400">
                    <Wallet className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Kelola Dompet
                    </div>
                    <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                      {walletSummaryText}
                    </div>
                  </div>
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-slate-400"
                  aria-hidden="true"
                />
              </button>

              <button
                type="button"
                onClick={() => setActiveSubView("payment_accounts")}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:border-slate-800 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    <CreditCard className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Info Pembayaran WA
                    </div>
                    <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                      {accountSummaryText}
                    </div>
                  </div>
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-slate-400"
                  aria-hidden="true"
                />
              </button>
            </div>
          </section>

          {/* Group 3: Data & Obrolan */}
          <section>
            <h3 className="mb-2 px-1 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Data &amp; Obrolan
            </h3>
            <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
              {/* Unduh Laporan */}
              <button
                type="button"
                onClick={() => {
                  triggerCloseIfSheet();
                  onOpenExportCsv();
                }}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400">
                    <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Unduh Laporan (Excel &amp; CSV)
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Ekspor laporan Excel atau CSV transaksi
                    </div>
                  </div>
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-slate-400"
                  aria-hidden="true"
                />
              </button>

              {/* Backup & Restore Data */}
              <button
                type="button"
                onClick={() => setIsBackupSheetOpen(true)}
                className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 dark:border-slate-800 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-teal-50 text-teal-600 dark:bg-teal-950/70 dark:text-teal-400">
                    <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Backup &amp; Restore Data
                    </div>
                    <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                      {lastBackupAt
                        ? `Backup terakhir: ${new Date(lastBackupAt).toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", year: "numeric" })}`
                        : "Cadangkan & pulihkan data terenkripsi"}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
                    Terenkripsi
                  </span>
                  <ChevronRight
                    className="h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                </div>
              </button>

              {/* Mulai Obrolan Baru */}
              <div className="border-t border-slate-100 dark:border-slate-800">
                {!confirmingReset ? (
                  <button
                    type="button"
                    disabled={isResettingChat}
                    onClick={() => setConfirmingReset(true)}
                    className="flex min-h-[54px] w-full cursor-pointer touch-manipulation items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-slate-800/70 dark:active:bg-slate-800"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Mulai Obrolan Baru
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Bersihkan obrolan tanpa ubah saldo
                        </div>
                      </div>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                  </button>
                ) : (
                  <div className="bg-amber-50/70 p-3.5 dark:bg-amber-950/30">
                    <p className="text-xs font-semibold leading-relaxed text-amber-900 dark:text-amber-200">
                      Hapus tampilan dan riwayat obrolan? Saldo dan catatan
                      uangmu tetap aman.
                    </p>
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isResettingChat}
                        onClick={() => setConfirmingReset(false)}
                        className="min-h-[40px] flex-1 cursor-pointer touch-manipulation rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        disabled={isResettingChat}
                        onClick={async () => {
                          await onConfirmResetChat();
                          setConfirmingReset(false);
                          triggerCloseIfSheet();
                        }}
                        className="flex min-h-[40px] flex-1 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-amber-600 text-xs font-bold text-white active:scale-[0.98] disabled:opacity-60"
                      >
                        {isResettingChat && (
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        )}
                        <span>Ya, Reset Obrolan</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Keluar Aplikasi */}
          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              disabled={isResettingChat || isLoggingOutAll}
              onClick={() => setConfirmingLogout(true)}
              className="flex min-h-[48px] w-full cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-2xl border border-rose-200/90 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-700 transition-colors hover:bg-rose-100 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950/80"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>Keluar dari Monetra</span>
            </button>
            <button
              type="button"
              disabled={isResettingChat || isLoggingOutAll}
              onClick={() => {
                setLogoutAllPin("");
                setLogoutAllError(null);
                setConfirmingLogoutAll(true);
              }}
              className="flex min-h-[44px] w-full cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-2xl border border-slate-300/90 bg-white px-4 py-2.5 text-xs font-bold text-rose-700 transition-colors hover:border-rose-300 hover:bg-rose-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-rose-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/40"
            >
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              <span>Keluar dari Semua Perangkat</span>
            </button>
          </div>
        </div>
      ) : activeSubView === "wallets" ? (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-3.5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <WalletManager
            token={token}
            onUnauthorized={onUnauthorized}
            onWalletsChanged={notifyDataChanged}
          />
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between px-0.5">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Dicantumkan saat kirim tagihan patungan ke WhatsApp.
            </p>
            {!isLoadingAccounts &&
              !accountsLoadFailed &&
              paymentAccounts.length < 5 &&
              !editingAccount && (
                <button
                  type="button"
                  onClick={() => {
                    setAccountError(null);
                    setEditingAccount({
                      label: "",
                      accountNumber: "",
                      accountName: "",
                      isDefault: paymentAccounts.length === 0,
                    });
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Tambah</span>
                </button>
              )}
          </div>

          <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white p-3.5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            {accountError && (
              <div className="mb-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
                {accountError}
              </div>
            )}

            {editingAccount ? (
              <form
                onSubmit={(e) => void handleSaveAccountForm(e)}
                className="space-y-2.5"
              >
                <input
                  type="text"
                  maxLength={40}
                  value={editingAccount.label}
                  onChange={(e) =>
                    setEditingAccount({
                      ...editingAccount,
                      label: e.target.value,
                    })
                  }
                  placeholder="Bank / E-Wallet (misal: BCA, GoPay)"
                  className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2.5 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <input
                  type="text"
                  maxLength={40}
                  value={editingAccount.accountNumber}
                  onChange={(e) =>
                    setEditingAccount({
                      ...editingAccount,
                      accountNumber: e.target.value,
                    })
                  }
                  placeholder="No. Rekening / No. HP"
                  className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2.5 text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <input
                  type="text"
                  maxLength={80}
                  value={editingAccount.accountName}
                  onChange={(e) =>
                    setEditingAccount({
                      ...editingAccount,
                      accountName: e.target.value,
                    })
                  }
                  placeholder="Atas Nama (a.n.)"
                  className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2.5 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={editingAccount.isDefault}
                    onChange={(e) =>
                      setEditingAccount({
                        ...editingAccount,
                        isDefault: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-emerald-600"
                  />
                  <span>Jadikan rekening utama</span>
                </label>
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isSavingAccounts}
                    onClick={() => setEditingAccount(null)}
                    className="min-h-[40px] flex-1 cursor-pointer rounded-xl border border-slate-300 bg-slate-100 text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingAccounts}
                    className="flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-600 text-xs font-bold text-white disabled:opacity-60"
                  >
                    {isSavingAccounts && (
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    )}
                    <span>Simpan</span>
                  </button>
                </div>
              </form>
            ) : isLoadingAccounts ? (
              <div className="text-xs text-slate-400">Memuat rekening...</div>
            ) : accountsLoadFailed ? (
              <div className="flex items-center justify-between gap-2 text-xs text-rose-600 dark:text-rose-400">
                <span>Gagal memuat daftar rekening tersimpan.</span>
                <button
                  type="button"
                  onClick={() => setAccountsReloadTick((t) => t + 1)}
                  className="shrink-0 cursor-pointer font-bold underline"
                >
                  Coba Lagi
                </button>
              </div>
            ) : paymentAccounts.length === 0 ? (
              <div className="flex items-center gap-2.5 text-xs text-slate-500 dark:text-slate-400">
                <CreditCard
                  className="h-4 w-4 shrink-0 opacity-70"
                  aria-hidden="true"
                />
                <span>
                  Belum ada rekening. Tambahkan agar otomatis muncul saat
                  bagikan tagihan WA.
                </span>
              </div>
            ) : (
              <div className="space-y-2">
                {paymentAccounts.map((acc) => (
                  <div
                    key={acc.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 dark:border-slate-800 dark:bg-slate-800/60"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                          {acc.label}
                        </span>
                        {acc.isDefault && (
                          <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
                            Utama
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
                        {acc.accountNumber} · a.n. {acc.accountName}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={`Ubah rekening ${acc.label}`}
                        onClick={() => {
                          setAccountError(null);
                          setEditingAccount({ ...acc });
                        }}
                        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-700"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Hapus rekening ${acc.label}`}
                        disabled={isSavingAccounts}
                        onClick={() => void handleDeleteAccount(acc.id)}
                        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-rose-500 hover:bg-rose-100 disabled:opacity-50 dark:hover:bg-rose-950/60"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  const subViewTitle =
    activeSubView === "wallets"
      ? "Kelola Dompet"
      : activeSubView === "payment_accounts"
        ? "Info Pembayaran WA"
        : "Setelan";

  const overlays = (
    <>
      {/* Logout Confirmation Dialog */}
      {confirmingLogout && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-[1px] sm:items-center sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setConfirmingLogout(false);
            }
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="logout-confirm-title"
            aria-describedby="logout-confirm-desc"
            className="safe-pb animate-slide-up-fade w-full max-w-[400px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />

            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-rose-100 text-rose-600 dark:bg-rose-950/70 dark:text-rose-400">
                <LogOut className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="logout-confirm-title"
                  className="text-base font-bold text-slate-900 dark:text-slate-50"
                >
                  Keluar dari Monetra?
                </h3>
                <p
                  id="logout-confirm-desc"
                  className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300"
                >
                  Kamu perlu memasukkan PIN atau sidik jari lagi saat membuka
                  aplikasi nanti. Semua saldo dan catatanmu tetap aman.
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmingLogout(false)}
                className="flex min-h-[44px] flex-1 cursor-pointer touch-manipulation items-center justify-center rounded-xl border border-slate-300 bg-slate-100 px-4 text-sm font-bold text-slate-700 transition-colors hover:bg-slate-200/80 active:scale-[0.98] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmingLogout(false);
                  triggerCloseIfSheet();
                  onLogout();
                }}
                className="flex min-h-[44px] flex-1 cursor-pointer touch-manipulation items-center justify-center rounded-xl bg-rose-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-rose-700 active:scale-[0.98]"
              >
                Ya, Keluar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Logout All Devices Confirmation Dialog */}
      {confirmingLogoutAll && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-[1px] sm:items-center sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isLoggingOutAll) {
              setConfirmingLogoutAll(false);
              setLogoutAllPin("");
              setLogoutAllError(null);
            }
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="logout-all-title"
            aria-describedby="logout-all-desc"
            onSubmit={(e) => void handleLogoutAllWithPin(e)}
            className="safe-pb animate-slide-up-fade w-full max-w-[400px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />

            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-rose-100 text-rose-600 dark:bg-rose-950/70 dark:text-rose-400">
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="logout-all-title"
                  className="text-base font-bold text-slate-900 dark:text-slate-50"
                >
                  Keluar dari Semua Perangkat?
                </h3>
                <p
                  id="logout-all-desc"
                  className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300"
                >
                  Semua HP dan laptop yang sedang masuk akan langsung terputus.
                  Masukkan PIN atau pakai sidik jari untuk konfirmasi.
                </p>
              </div>
            </div>

            <div className="mt-4">
              <label
                htmlFor="logout-all-pin"
                className="block text-xs font-bold text-slate-700 dark:text-slate-200"
              >
                PIN Monetra (6 Digit)
              </label>
              <input
                id="logout-all-pin"
                type="password"
                inputMode="numeric"
                autoComplete="current-password"
                maxLength={6}
                disabled={isLoggingOutAll}
                value={logoutAllPin}
                onChange={(e) =>
                  setLogoutAllPin(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                placeholder="••••••"
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-center text-base font-bold tracking-[0.4em] text-slate-900 outline-none focus:border-rose-500 focus-visible:ring-2 focus-visible:ring-rose-500/30 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            {logoutAllError && (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/60 dark:text-rose-300"
              >
                {logoutAllError}
              </div>
            )}

            <div className="mt-4 flex items-center gap-2.5">
              <button
                type="button"
                disabled={isLoggingOutAll}
                onClick={() => {
                  setConfirmingLogoutAll(false);
                  setLogoutAllPin("");
                  setLogoutAllError(null);
                }}
                className="flex min-h-[44px] flex-1 cursor-pointer touch-manipulation items-center justify-center rounded-xl border border-slate-300 bg-slate-100 px-4 text-sm font-bold text-slate-700 transition-colors hover:bg-slate-200/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={isLoggingOutAll || !/^\d{6}$/.test(logoutAllPin.trim())}
                className="flex min-h-[44px] flex-1 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-rose-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isLoggingOutAll && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>{isLoggingOutAll ? "Memproses..." : "Keluar Semua"}</span>
              </button>
            </div>

            {canUsePasskeyStepUp && (
              <button
                type="button"
                disabled={isLoggingOutAll}
                onClick={() => void handleLogoutAllWithPasskey()}
                className="mt-2.5 flex min-h-[44px] w-full cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 text-xs font-bold text-emerald-800 transition-colors hover:bg-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-emerald-900/70 dark:bg-emerald-950/50 dark:text-emerald-200 dark:hover:bg-emerald-950/80"
              >
                <Fingerprint className="h-4 w-4" aria-hidden="true" />
                <span>Gunakan Sidik Jari / Passkey</span>
              </button>
            )}
          </form>
        </div>
      )}

      {/* Encrypted Backup & Atomic Restore Sheet */}
      <BackupRestoreSheet
        isOpen={isBackupSheetOpen}
        onClose={() => setIsBackupSheetOpen(false)}
        token={token}
        onUnauthorized={onUnauthorized}
        onBackupCompleted={(ts) => setLastBackupAt(ts)}
      />
    </>
  );

  if (mode === "page") {
    return (
      <div className="animate-view-enter flex min-h-0 flex-1 flex-col bg-[#F7F9FC] dark:bg-[#0B1120]">
        <TabHeader
          title={subViewTitle}
          icon={Settings}
          backButton={
            activeSubView === "main"
              ? undefined
              : {
                  label: "Kembali ke Setelan",
                  onClick: () => {
                    setActiveSubView("main");
                    setEditingAccount(null);
                  },
                }
          }
        />

        <div className="flex-1 overflow-y-auto px-4 pb-24 pt-3">
          {mainContent}
        </div>
        {overlays}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-slate-950/50 p-0 backdrop-blur-[1px] sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isResettingChat) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-sheet-title"
        className="safe-pb animate-slide-up-fade max-h-[88dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-[#F7F9FC] p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-[#0B1120]"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />

        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {activeSubView !== "main" && (
              <button
                type="button"
                aria-label="Kembali ke Setelan"
                onClick={() => {
                  setActiveSubView("main");
                  setEditingAccount(null);
                }}
                className="flex h-9 w-9 cursor-pointer touch-manipulation items-center justify-center rounded-xl border border-slate-200/80 bg-white text-slate-700 transition-colors hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800 dark:text-slate-200"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <h2
              id="settings-sheet-title"
              className="text-base font-bold text-slate-900 dark:text-slate-50"
            >
              {subViewTitle}
            </h2>
          </div>
          <button
            type="button"
            disabled={isResettingChat}
            onClick={onClose}
            aria-label="Tutup pengaturan"
            className="flex h-10 w-10 cursor-pointer touch-manipulation items-center justify-center rounded-xl border border-slate-200/80 bg-white text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {mainContent}
      </div>
      {overlays}
    </div>
  );
}
