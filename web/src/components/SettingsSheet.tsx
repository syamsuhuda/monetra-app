import { useEffect, useState } from "react";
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
  ShieldCheck,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import {
  ApiError,
  fetchManagedWallets,
  fetchPaymentAccounts,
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
import { WalletManager } from "./WalletManager";

interface SettingsSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
  securityStatus: SecurityStatusResponse | null;
  biometricStatus: WebAuthnStatus | null;
  notifPermission: NotificationPermission | "unsupported";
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
  isOpen,
  onClose,
  token,
  onUnauthorized,
  securityStatus,
  biometricStatus,
  notifPermission,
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
  const { dataVersion, notifyDataChanged } = useFinancialData();
  const [activeView, setActiveView] = useState<
    "main" | "wallets" | "payment_accounts"
  >("main");
  const [activeWalletCount, setActiveWalletCount] = useState<number | null>(
    null,
  );
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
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
    if (!isOpen) return;
    let active = true;
    setIsLoadingAccounts(true);
    setAccountsLoadFailed(false);
    setAccountError(null);
    fetchPaymentAccounts(token, onUnauthorized)
      .then((list) => {
        if (active) {
          setPaymentAccounts(list);
          setAccountsLoadFailed(false);
        }
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) return;
        setAccountsLoadFailed(true);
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
  }, [isOpen, token, onUnauthorized, accountsReloadTick, dataVersion]);

  const handleSaveAccountForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAccount || isSavingAccounts || accountsLoadFailed) return;
    const label = editingAccount.label.trim();
    const accountNumber = editingAccount.accountNumber.trim();
    const accountName = editingAccount.accountName.trim();
    if (!label || accountNumber.length < 3 || !accountName) {
      setAccountError("Nama bank/e-wallet, nomor (min 3 digit), dan atas nama wajib diisi.");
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
    if (!isOpen) return;
    let active = true;
    fetchManagedWallets(token, onUnauthorized, false)
      .then((res) => {
        if (active) {
          setActiveWalletCount(
            res.wallets.filter((w) => !w.isArchived).length,
          );
        }
      })
      .catch(() => {
        // Non-blocking count badge fallback
      });
    return () => {
      active = false;
    };
  }, [isOpen, token, onUnauthorized, dataVersion]);

  useEffect(() => {
    if (!isOpen) {
      setActiveView("main");
      setEditingAccount(null);
      setConfirmingReset(false);
      setConfirmingLogout(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isResettingChat && !isBackupSheetOpen) {
        if (confirmingLogout) {
          setConfirmingLogout(false);
          return;
        }
        if (editingAccount) {
          setEditingAccount(null);
          return;
        }
        if (activeView !== "main") {
          setActiveView("main");
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isOpen,
    isResettingChat,
    isBackupSheetOpen,
    confirmingLogout,
    editingAccount,
    activeView,
    onClose,
  ]);

  if (!isOpen) return null;

  const isBiometricActive = Boolean(
    biometricStatus?.enabled ?? securityStatus?.webauthnEnabled,
  );
  const maskedEmail = securityStatus?.maskedEmail ?? null;

  const notifBadge =
    notifPermission === "granted"
      ? {
          text:
            urgentDebtCount > 0 ? `Aktif (${urgentDebtCount})` : "Aktif",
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 lg:items-stretch lg:justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isResettingChat) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-sheet-title"
        className="safe-pb animate-slide-up-fade flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightBg shadow-2xl lg:h-[100dvh] lg:max-h-none lg:max-w-md lg:rounded-none lg:border-l lg:border-t-0 dark:border-monetra-darkBorder dark:bg-monetra-darkBg"
      >
        {/* Sticky Header & Drag Handle */}
        <div className="shrink-0 border-b border-monetra-lightBorder bg-monetra-lightCard px-5 pb-3.5 pt-3 lg:pt-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 lg:hidden dark:bg-white/20" />
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              {activeView !== "main" && (
                <button
                  type="button"
                  data-testid="settings-back-btn"
                  aria-label="Kembali ke pengaturan"
                  onClick={() => {
                    setEditingAccount(null);
                    setActiveView("main");
                  }}
                  className="flex h-10 w-10 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#0F0F12] transition-colors hover:bg-black/10 active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:hover:bg-white/10"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
              <div className="min-w-0">
                <h2
                  id="settings-sheet-title"
                  className="truncate text-base font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]"
                >
                  {activeView === "wallets"
                    ? "Kelola Dompet"
                    : activeView === "payment_accounts"
                      ? "Info Pembayaran WA"
                      : "Pengaturan"}
                </h2>
                {activeView === "main" && (
                  <p className="truncate text-xs text-[#63636E] dark:text-[#8A8A94]">
                    Keamanan, dompet, dan data aplikasi
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={isResettingChat}
              onClick={onClose}
              aria-label="Tutup pengaturan"
              className="flex h-10 w-10 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#52525B] transition-colors hover:bg-black/10 active:scale-[0.96] disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable Drawer Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {activeView === "main" ? (
            <div className="space-y-4">
              {/* Group 1: Akun & Keamanan */}
              <div>
                <h3 className="mb-1.5 px-1 text-[11px] font-bold uppercase tracking-wider text-[#63636E] dark:text-[#8A8A94]">
                  Akun &amp; Keamanan
                </h3>
                <div className="overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenBiometric();
                    }}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <Fingerprint className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Sidik Jari
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                          isBiometricActive
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                            : "bg-monetra-lightMuted text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]"
                        }`}
                      >
                        {isBiometricActive ? "Aktif" : "Belum aktif"}
                      </span>
                      <ChevronRight
                        className="h-4 w-4 text-[#63636E] dark:text-[#8A8A94]"
                        aria-hidden="true"
                      />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenChangePin();
                    }}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 border-t border-monetra-lightBorder px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <KeyRound className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Ganti PIN
                      </span>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                      aria-hidden="true"
                    />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenChangeEmail();
                    }}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 border-t border-monetra-lightBorder px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <Mail className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                          Email Pemulihan
                        </div>
                        <div className="truncate text-[11px] text-[#63636E] dark:text-[#8A8A94]">
                          {maskedEmail ?? "Belum diatur"}
                        </div>
                      </div>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </div>

              {/* Group 2: Dompet & Rekening (Drill-Down Entries Only) */}
              <div>
                <h3 className="mb-1.5 px-1 text-[11px] font-bold uppercase tracking-wider text-[#63636E] dark:text-[#8A8A94]">
                  Dompet &amp; Rekening
                </h3>
                <div className="overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <button
                    type="button"
                    data-testid="settings-drill-wallets"
                    onClick={() => setActiveView("wallets")}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <Wallet className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Kelola Dompet
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {activeWalletCount !== null && (
                        <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-bold tabular-nums text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]">
                          {activeWalletCount} aktif
                        </span>
                      )}
                      <ChevronRight
                        className="h-4 w-4 text-[#63636E] dark:text-[#8A8A94]"
                        aria-hidden="true"
                      />
                    </div>
                  </button>

                  <button
                    type="button"
                    data-testid="settings-drill-payment-accounts"
                    onClick={() => setActiveView("payment_accounts")}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 border-t border-monetra-lightBorder px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <CreditCard className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Info Pembayaran WA
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-bold tabular-nums text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]">
                        {isLoadingAccounts
                          ? "..."
                          : accountsLoadFailed
                            ? "Gagal muat"
                            : `${paymentAccounts.length} tersimpan`}
                      </span>
                      <ChevronRight
                        className="h-4 w-4 text-[#63636E] dark:text-[#8A8A94]"
                        aria-hidden="true"
                      />
                    </div>
                  </button>
                </div>
              </div>

              {/* Group 3: Data & Aplikasi */}
              <div>
                <h3 className="mb-1.5 px-1 text-[11px] font-bold uppercase tracking-wider text-[#63636E] dark:text-[#8A8A94]">
                  Data &amp; Aplikasi
                </h3>
                <div className="overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenExportCsv();
                    }}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Unduh Laporan (Excel &amp; CSV)
                      </span>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                      aria-hidden="true"
                    />
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsBackupSheetOpen(true)}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 border-t border-monetra-lightBorder px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                          Backup &amp; Restore Data
                        </div>
                        {lastBackupAt && (
                          <div className="truncate text-[11px] text-[#63636E] dark:text-[#8A8A94]">
                            Terakhir:{" "}
                            {new Date(lastBackupAt).toLocaleDateString("id-ID", {
                              timeZone: "Asia/Jakarta",
                              day: "2-digit",
                              month: "short",
                              year: "numeric",
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                      aria-hidden="true"
                    />
                  </button>

                  <button
                    type="button"
                    onClick={() => void onRequestNotifications()}
                    className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 border-t border-monetra-lightBorder px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                        <Bell className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        Pengingat Pinjaman
                      </span>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${notifBadge.cls}`}
                    >
                      {notifBadge.text}
                    </span>
                  </button>

                  <div className="border-t border-monetra-lightBorder dark:border-monetra-darkBorder">
                    {!confirmingReset ? (
                      <button
                        type="button"
                        disabled={isResettingChat}
                        onClick={() => setConfirmingReset(true)}
                        className="flex min-h-[50px] w-full touch-manipulation items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-monetra-lightMuted active:bg-monetra-lightMuted disabled:opacity-50 dark:hover:bg-monetra-darkMuted dark:active:bg-monetra-darkMuted"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                            <RotateCcw className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <span className="truncate text-sm font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                            Mulai Obrolan Baru
                          </span>
                        </div>
                        <ChevronRight
                          className="h-4 w-4 shrink-0 text-[#63636E] dark:text-[#8A8A94]"
                          aria-hidden="true"
                        />
                      </button>
                    ) : (
                      <div className="bg-amber-50/75 p-4 dark:bg-amber-950/30">
                        <p className="text-xs font-semibold leading-relaxed text-amber-900 dark:text-amber-200">
                          Hapus tampilan &amp; ingatan obrolan? Saldo dan catatan
                          uangmu tetap aman.
                        </p>
                        <div className="mt-3 flex items-center gap-2">
                          <button
                            type="button"
                            disabled={isResettingChat}
                            onClick={() => setConfirmingReset(false)}
                            className="min-h-[40px] flex-1 touch-manipulation rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard text-xs font-bold text-[#52525B] transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
                          >
                            Batal
                          </button>
                          <button
                            type="button"
                            disabled={isResettingChat}
                            onClick={async () => {
                              await onConfirmResetChat();
                              setConfirmingReset(false);
                              onClose();
                            }}
                            className="flex min-h-[40px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-amber-600 text-xs font-bold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] disabled:opacity-60"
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
              </div>

              {/* Logout Button */}
              <div className="pt-1">
                <button
                  type="button"
                  disabled={isResettingChat}
                  onClick={() => setConfirmingLogout(true)}
                  className="flex min-h-[46px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-rose-200/90 bg-rose-50 px-4 py-2.5 text-sm font-bold text-rose-700 transition-colors hover:bg-rose-100 active:scale-[0.98] disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950/80"
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  <span>Keluar dari Monetra</span>
                </button>
              </div>
            </div>
          ) : activeView === "wallets" ? (
            /* Drill-Down Sub-View 1: Kelola Dompet */
            <div data-testid="settings-wallets-subview">
              <WalletManager
                token={token}
                onUnauthorized={onUnauthorized}
                onWalletsChanged={notifyDataChanged}
              />
            </div>
          ) : (
            /* Drill-Down Sub-View 2: Info Pembayaran WA */
            <div data-testid="settings-payment-accounts-subview" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-[#63636E] dark:text-[#8A8A94]">
                  Tercantum otomatis saat bagikan tagihan ke WhatsApp.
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
                      className="inline-flex min-h-[34px] shrink-0 touch-manipulation items-center gap-1 rounded-full bg-[#0F0F12] px-3 py-1 text-xs font-bold text-white transition-colors hover:bg-[#27272A] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Tambah</span>
                    </button>
                  )}
              </div>

              <div className="overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                {accountError && (
                  <div className="mb-3 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
                    {accountError}
                  </div>
                )}

                {editingAccount ? (
                  <form
                    onSubmit={(e) => void handleSaveAccountForm(e)}
                    className="space-y-3"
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
                      className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-xs text-[#0F0F12] outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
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
                      className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-xs tabular-nums text-[#0F0F12] outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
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
                      className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-xs text-[#0F0F12] outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
                    />
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[#52525B] dark:text-[#A1A1AA]">
                      <input
                        type="checkbox"
                        checked={editingAccount.isDefault}
                        onChange={(e) =>
                          setEditingAccount({
                            ...editingAccount,
                            isDefault: e.target.checked,
                          })
                        }
                        className="h-4 w-4 accent-[#0F0F12] dark:accent-[#FAFAFA]"
                      />
                      <span>Jadikan rekening utama (Default)</span>
                    </label>
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        disabled={isSavingAccounts}
                        onClick={() => setEditingAccount(null)}
                        className="min-h-[44px] flex-1 touch-manipulation rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-xs font-bold text-[#52525B] transition-colors hover:bg-black/10 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
                      >
                        Batal
                      </button>
                      <button
                        type="submit"
                        disabled={isSavingAccounts}
                        className="flex min-h-[44px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-[#0F0F12] text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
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
                  <div className="py-2 text-xs text-[#63636E] dark:text-[#8A8A94]">
                    Memuat rekening...
                  </div>
                ) : accountsLoadFailed ? (
                  <div className="flex items-center justify-between gap-2 text-xs text-rose-600 dark:text-rose-400">
                    <span>Gagal memuat daftar rekening tersimpan.</span>
                    <button
                      type="button"
                      onClick={() => setAccountsReloadTick((t) => t + 1)}
                      className="shrink-0 font-bold underline"
                    >
                      Coba Lagi
                    </button>
                  </div>
                ) : paymentAccounts.length === 0 ? (
                  <div className="flex items-center gap-2.5 py-2 text-xs text-[#63636E] dark:text-[#8A8A94]">
                    <CreditCard
                      className="h-4 w-4 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                    <span>
                      Belum ada rekening. Tambahkan agar otomatis tercantum saat
                      bagikan tagihan WA.
                    </span>
                  </div>
                ) : (
                  <div className="divide-y divide-monetra-lightBorder dark:divide-monetra-darkBorder">
                    {paymentAccounts.map((acc) => (
                      <div
                        key={acc.id}
                        className="flex items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                              {acc.label}
                            </span>
                            {acc.isDefault && (
                              <span className="rounded-full bg-monetra-lightMuted px-2 py-0.5 text-[10px] font-bold text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                                Default
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-xs tabular-nums text-[#63636E] dark:text-[#8A8A94]">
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
                            className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-[#52525B] transition-colors hover:bg-monetra-lightMuted dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                          >
                            <Pencil className="h-4 w-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Hapus rekening ${acc.label}`}
                            disabled={isSavingAccounts}
                            onClick={() => void handleDeleteAccount(acc.id)}
                            className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-rose-500 transition-colors hover:bg-rose-50 dark:hover:bg-rose-950/60"
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Logout Confirmation Dialog / Bottom Sheet */}
      {confirmingLogout && (
        <div
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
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
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 sm:hidden dark:bg-white/20" />

            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-rose-100 text-rose-600 dark:bg-rose-950/70 dark:text-rose-400">
                <LogOut className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="logout-confirm-title"
                  className="text-base font-extrabold text-[#0F0F12] dark:text-[#FAFAFA]"
                >
                  Keluar dari Monetra?
                </h3>
                <p
                  id="logout-confirm-desc"
                  className="mt-1 text-xs leading-relaxed text-[#52525B] dark:text-[#A1A1AA]"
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
                className="flex min-h-[44px] flex-1 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 text-sm font-bold text-[#52525B] transition-colors hover:bg-black/10 active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmingLogout(false);
                  onClose();
                  onLogout();
                }}
                className="flex min-h-[44px] flex-1 touch-manipulation items-center justify-center rounded-2xl bg-rose-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-rose-700 active:scale-[0.98]"
              >
                Ya, Keluar
              </button>
            </div>
          </div>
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
    </div>
  );
}
