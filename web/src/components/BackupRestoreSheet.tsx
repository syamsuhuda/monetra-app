import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileKey2,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Share2,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { useFinancialData } from "../context/FinancialDataContext";
import {
  ApiError,
  exportBackupSnapshot,
  restoreBackupSnapshot,
  toFriendlyErrorMessage,
  validateBackupSnapshot,
  type BackupRestoreResponse,
  type BackupValidateResponse,
} from "../lib/api";
import {
  BackupCryptoError,
  decryptBackupFile,
  encryptBackupSnapshot,
  evaluatePassphraseStrength,
  formatBackupFileName,
  generateRecoveryKey,
  MAX_BACKUP_FILE_BYTES,
  MIN_PASSPHRASE_LENGTH,
  parseEncryptedBackupEnvelope,
  type BackupCounts,
  type BackupSnapshot,
  type EncryptedBackupFile,
} from "../lib/backupCrypto";

export const LAST_BACKUP_STORAGE_KEY = "monetra_last_backup_at";

export function getLastBackupTimestamp(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LAST_BACKUP_STORAGE_KEY);
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function saveLastBackupTimestamp(iso: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(LAST_BACKUP_STORAGE_KEY, iso);
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

function formatWibDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return (
      new Intl.DateTimeFormat("id-ID", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Jakarta",
      }).format(date) + " WIB"
    );
  } catch {
    return iso;
  }
}

const BACKUP_REVOKE_DELAY_MS = 60_000;

function triggerFileDownload(
  content: string,
  fileName: string,
  onScheduledRevoke?: (entry: { url: string; timerId: number }) => void,
): void {
  const blob = new Blob([content], { type: "application/octet-stream" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  const timerId = window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, BACKUP_REVOKE_DELAY_MS);
  onScheduledRevoke?.({ url: objectUrl, timerId });
}

function getLegacyBackupCompatibilityNotes(
  snapshot: BackupSnapshot | null,
): string[] {
  if (!snapshot) return [];
  const notes: string[] = [];
  const hasRecurringField =
    Array.isArray(snapshot.data?.recurringBills) &&
    Array.isArray(snapshot.data?.recurringBillPayments);
  if (!hasRecurringField) {
    notes.push(
      "File backup ini dibuat sebelum fitur Tagihan Rutin (pre-040): semua jadwal tagihan rutin saat ini akan terhapus setelah pemulihan.",
    );
  }
  const hasEmergencyPref =
    typeof snapshot.userPreferences?.emergencyFundTargetMonths === "number";
  const hasEmergencyWalletFlag =
    Array.isArray(snapshot.data?.wallets) &&
    snapshot.data.wallets.some(
      (w) => typeof w.is_emergency_fund === "boolean",
    );
  if (!hasEmergencyPref && !hasEmergencyWalletFlag) {
    notes.push(
      "File backup ini belum menyimpan pengaturan Dana Darurat (pre-041): tanda dompet Dana Darurat dan target bulan ketahanan akan kembali ke bawaan.",
    );
  }
  return notes;
}

function formatStepUpErrorMessage(err: unknown): string {
  if (err instanceof BackupCryptoError) {
    return err.message;
  }
  if (err instanceof ApiError) {
    if (err.code === "PIN_HARD_LOCKED" || err.isHardLocked) {
      return "Verifikasi PIN dibekukan otomatis demi keamanan karena terlalu banyak percobaan salah. Buka kembali akses lewat Passkey atau Reset PIN via Email OTP di layar Login / Pengaturan Keamanan.";
    }
    if (err.status === 423 || err.code === "PIN_LOCKED") {
      const levelNote =
        typeof err.lockoutLevel === "number" && err.lockoutLevel > 0
          ? ` (Level ${err.lockoutLevel})`
          : "";
      const hardNote =
        typeof err.attemptsRemainingBeforeHardLock === "number"
          ? ` Sisa ${err.attemptsRemainingBeforeHardLock} percobaan sebelum pembekuan permanen.`
          : "";
      return `${err.message}${levelNote}${hardNote}`;
    }
    return err.message;
  }
  return toFriendlyErrorMessage(err);
}

interface BackupRestoreSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
  onBackupCompleted?: (timestampIso: string) => void;
}

type ActiveTab = "backup" | "restore";
type BackupKeyMode = "passphrase" | "recovery";
type RestoreStep = 1 | 2 | 3 | 4;

const COMPARISON_ROWS: Array<{ key: keyof BackupCounts; label: string }> = [
  { key: "wallets", label: "Dompet" },
  { key: "transactions", label: "Transaksi" },
  { key: "debts", label: "Utang & Piutang" },
  { key: "debtPayments", label: "Cicilan Utang" },
  { key: "budgets", label: "Anggaran" },
  { key: "recurringBills", label: "Tagihan Rutin" },
  { key: "recurringBillPayments", label: "Riwayat Bayar Tagihan" },
  { key: "categories", label: "Kategori Kustom" },
  { key: "receivables", label: "Piutang Talangan" },
  { key: "paymentAccounts", label: "Rekening Tagihan" },
  { key: "savingsGoals", label: "Target Tabungan" },
  { key: "walletReconciliations", label: "Riwayat Cek Saldo" },
];

export function BackupRestoreSheet({
  isOpen,
  onClose,
  token,
  onUnauthorized,
  onBackupCompleted,
}: BackupRestoreSheetProps) {
  const { notifyDataChanged } = useFinancialData();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingRevokesRef = useRef<Array<{ url: string; timerId: number }>>([]);

  useEffect(() => {
    const revokes = pendingRevokesRef.current;
    return () => {
      for (const entry of revokes) {
        window.clearTimeout(entry.timerId);
        URL.revokeObjectURL(entry.url);
      }
      revokes.length = 0;
    };
  }, []);

  const [activeTab, setActiveTab] = useState<ActiveTab>("backup");

  // --- Tab 1: Create Backup state ---
  const [keyMode, setKeyMode] = useState<BackupKeyMode>("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string>(() => generateRecoveryKey());
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const [savedRecoveryKeyAck, setSavedRecoveryKeyAck] = useState(false);
  const [backupPin, setBackupPin] = useState("");
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupSuccess, setBackupSuccess] = useState<{
    fileName: string;
    content: string;
    createdAt: string;
    walletCount: number;
    transactionCount: number;
    debtCount: number;
  } | null>(null);
  const [safetyBackupNotice, setSafetyBackupNotice] = useState(false);

  // --- Tab 2: Restore Wizard state ---
  const [restoreStep, setRestoreStep] = useState<RestoreStep>(1);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [parsedEnvelope, setParsedEnvelope] = useState<EncryptedBackupFile | null>(null);
  const [restoreSecret, setRestoreSecret] = useState("");
  const [showRestoreSecret, setShowRestoreSecret] = useState(false);
  const [decryptedSnapshot, setDecryptedSnapshot] = useState<BackupSnapshot | null>(null);
  const [validationResult, setValidationResult] = useState<BackupValidateResponse | null>(null);
  const [confirmationText, setConfirmationText] = useState("");
  const [restorePin, setRestorePin] = useState("");
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null);
  const [isRestoringBusy, setIsRestoringBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [pinHardLocked, setPinHardLocked] = useState(false);
  const [pinLockoutUntilMs, setPinLockoutUntilMs] = useState<number | null>(null);
  const [lockoutRemainingSec, setLockoutRemainingSec] = useState(0);

  useEffect(() => {
    if (!pinLockoutUntilMs) {
      setLockoutRemainingSec(0);
      return;
    }
    const update = () => {
      const rem = Math.max(0, Math.ceil((pinLockoutUntilMs - Date.now()) / 1000));
      setLockoutRemainingSec(rem);
      if (rem <= 0) {
        setPinLockoutUntilMs(null);
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [pinLockoutUntilMs]);

  const applyPinErrorState = (err: unknown) => {
    setBackupPin("");
    setRestorePin("");
    if (err instanceof ApiError) {
      if (err.code === "PIN_HARD_LOCKED" || err.isHardLocked) {
        setPinHardLocked(true);
        return;
      }
      if (err.status === 423 || err.code === "PIN_LOCKED") {
        const untilMs = err.lockedUntil ? Date.parse(err.lockedUntil) : NaN;
        const sec =
          typeof err.retryAfterSeconds === "number" && err.retryAfterSeconds > 0
            ? err.retryAfterSeconds
            : 30;
        setPinLockoutUntilMs(
          Number.isFinite(untilMs) && untilMs > Date.now()
            ? untilMs
            : Date.now() + sec * 1000,
        );
      }
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setBackupError(null);
    setRestoreError(null);
  }, [isOpen]);

  const resetAndClose = () => {
    if (isCreatingBackup || isRestoringBusy) return;
    setPassphrase("");
    setConfirmPassphrase("");
    setBackupPin("");
    setBackupError(null);
    setBackupSuccess(null);
    setSafetyBackupNotice(false);
    setRestoreSecret("");
    setConfirmationText("");
    setRestorePin("");
    setRestoreError(null);
    setRestoreResult(null);
    setRestoreStep(1);
    setSelectedFileName(null);
    setParsedEnvelope(null);
    setDecryptedSnapshot(null);
    setValidationResult(null);
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isCreatingBackup && !isRestoringBusy) {
        resetAndClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!isOpen) return null;

  const isBusy = isCreatingBackup || isRestoringBusy;
  const isPinLocked = pinHardLocked || lockoutRemainingSec > 0;
  const strength = evaluatePassphraseStrength(passphrase);
  const isPassphraseReady =
    keyMode === "passphrase"
      ? passphrase.length >= MIN_PASSPHRASE_LENGTH &&
        passphrase.trim().length > 0 &&
        passphrase === confirmPassphrase
      : recoveryKey.length === 64 && savedRecoveryKeyAck;
  const isBackupPinValid = /^\d{6}$/.test(backupPin.trim());
  const canSubmitBackup =
    isPassphraseReady && isBackupPinValid && !isBusy && !isPinLocked;

  const handleCopyRecoveryKey = async () => {
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopiedRecoveryKey(true);
      setTimeout(() => setCopiedRecoveryKey(false), 2000);
    } catch {
      setBackupError("Gagal menyalin otomatis. Salin kunci secara manual ya.");
    }
  };

  const handleCreateBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitBackup) return;

    const secret = keyMode === "passphrase" ? passphrase : recoveryKey;
    setIsCreatingBackup(true);
    setBackupError(null);
    setBackupSuccess(null);

    try {
      const { snapshot } = await exportBackupSnapshot(
        token,
        backupPin.trim(),
        onUnauthorized,
      );
      const encrypted = await encryptBackupSnapshot(snapshot, secret);
      const fileName = formatBackupFileName(new Date());
      const serialized = JSON.stringify(encrypted, null, 2);
      triggerFileDownload(serialized, fileName, (entry) => {
        pendingRevokesRef.current.push(entry);
      });

      saveLastBackupTimestamp(encrypted.createdAt);
      onBackupCompleted?.(encrypted.createdAt);

      setBackupSuccess({
        fileName,
        content: serialized,
        createdAt: encrypted.createdAt,
        walletCount: encrypted.summaryHint.walletCount,
        transactionCount: encrypted.summaryHint.transactionCount,
        debtCount: encrypted.summaryHint.debtCount,
      });
      setBackupPin("");
      if (keyMode === "passphrase") {
        setPassphrase("");
        setConfirmPassphrase("");
      }
    } catch (err) {
      applyPinErrorState(err);
      setBackupError(formatStepUpErrorMessage(err));
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleSelectBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setRestoreError(null);
    setParsedEnvelope(null);
    setDecryptedSnapshot(null);
    setValidationResult(null);

    if (!file) {
      setSelectedFileName(null);
      return;
    }

    if (file.size > MAX_BACKUP_FILE_BYTES) {
      e.target.value = "";
      setSelectedFileName(null);
      setRestoreError("Ukuran file backup terlalu besar (maksimal 5 MB).");
      return;
    }

    try {
      const rawText = await file.text();
      const envelope = parseEncryptedBackupEnvelope(rawText);
      setSelectedFileName(file.name);
      setParsedEnvelope(envelope);
    } catch (err) {
      e.target.value = "";
      setSelectedFileName(null);
      if (err instanceof BackupCryptoError) {
        setRestoreError(err.message);
      } else {
        setRestoreError("File backup tidak dapat dibaca atau formatnya tidak valid.");
      }
    }
  };

  const handleDecryptAndValidate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsedEnvelope || restoreSecret.length < MIN_PASSPHRASE_LENGTH || isBusy) return;

    setIsRestoringBusy(true);
    setRestoreError(null);

    try {
      const snapshot = await decryptBackupFile(parsedEnvelope, restoreSecret);
      const validation = await validateBackupSnapshot(token, snapshot, onUnauthorized);
      setDecryptedSnapshot(snapshot);
      setValidationResult(validation);
      setRestoreStep(2);
    } catch (err) {
      if (err instanceof BackupCryptoError) {
        setRestoreError(err.message);
      } else if (err instanceof ApiError) {
        setRestoreError(err.message);
      } else {
        setRestoreError(toFriendlyErrorMessage(err));
      }
    } finally {
      setIsRestoringBusy(false);
    }
  };

  const handleExecuteRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decryptedSnapshot || isBusy) return;

    if (confirmationText.trim().toUpperCase() !== "PULIHKAN") {
      setRestoreError("Ketik kata PULIHKAN dengan tepat untuk melanjutkan.");
      return;
    }
    if (!/^\d{6}$/.test(restorePin.trim())) {
      setRestoreError("Masukkan PIN Monetra 6 digit angka.");
      return;
    }

    setIsRestoringBusy(true);
    setRestoreError(null);

    try {
      const res = await restoreBackupSnapshot(
        token,
        {
          pin: restorePin.trim(),
          confirmationText: confirmationText.trim(),
          snapshot: decryptedSnapshot,
        },
        onUnauthorized,
      );
      setRestoreResult(res);
      setRestoreStep(4);
      setRestorePin("");
      setConfirmationText("");
      setRestoreSecret("");
      notifyDataChanged();
    } catch (err) {
      applyPinErrorState(err);
      setRestoreError(formatStepUpErrorMessage(err));
    } finally {
      setIsRestoringBusy(false);
    }
  };

  const strengthColor =
    strength.score >= 4
      ? "bg-emerald-500"
      : strength.score === 3
        ? "bg-teal-500"
        : strength.score === 2
          ? "bg-amber-500"
          : "bg-rose-500";

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-black/55 p-0 backdrop-blur-[2px] lg:items-stretch lg:justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) resetAndClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-sheet-title"
        className="safe-pb animate-slide-up-fade flex max-h-[92dvh] w-full max-w-[500px] flex-col overflow-hidden rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightBg shadow-2xl lg:h-[100dvh] lg:max-h-[100dvh] lg:max-w-lg lg:rounded-none lg:border-l lg:border-t-0 dark:border-monetra-darkBorder dark:bg-monetra-darkBg"
      >
        {/* Sticky Header & Drag Handle */}
        <div className="shrink-0 border-b border-monetra-lightBorder bg-monetra-lightCard px-5 pb-3.5 pt-3 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-zinc-300 lg:hidden dark:bg-zinc-700" />
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  id="backup-sheet-title"
                  className="text-base font-bold tracking-tight text-zinc-950 dark:text-zinc-50"
                >
                  Backup & Restore Terenkripsi
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Terenkripsi di perangkatmu (AES-256)
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isBusy}
              onClick={resetAndClose}
              aria-label="Tutup backup dan restore"
              className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 transition-colors hover:bg-zinc-200/70 active:scale-[0.96] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* Tab Switcher */}
          <div
            role="tablist"
            aria-label="Mode backup dan pemulihan"
            className="grid grid-cols-2 gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "backup"}
              disabled={isBusy}
              onClick={() => {
                setActiveTab("backup");
                setBackupError(null);
              }}
              className={`flex min-h-[40px] touch-manipulation items-center justify-center gap-1.5 rounded-full text-xs font-bold transition-colors ${
                activeTab === "backup"
                  ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
              }`}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Buat Backup</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "restore"}
              disabled={isBusy}
              onClick={() => {
                setActiveTab("restore");
                setRestoreError(null);
              }}
              className={`flex min-h-[40px] touch-manipulation items-center justify-center gap-1.5 rounded-full text-xs font-bold transition-colors ${
                activeTab === "restore"
                  ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
              }`}
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pulihkan Data</span>
            </button>
          </div>

          {/* ===================== TAB 1: BUAT BACKUP ===================== */}
          {activeTab === "backup" && (
            <form onSubmit={(e) => void handleCreateBackup(e)} className="mt-4 space-y-3.5">
              {safetyBackupNotice && (
                <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-2.5 text-xs text-zinc-800 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200">
                  Simpan cadangan data saat ini dulu, lalu kembali ke tab{" "}
                  <strong>Pulihkan Data</strong> untuk melanjutkan.
                </div>
              )}

              {/* Key Mode Selector */}
              <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Metode Penguncian File Backup
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setKeyMode("passphrase");
                      setBackupError(null);
                    }}
                    className={`flex min-h-[42px] touch-manipulation items-center justify-center gap-1.5 rounded-2xl border px-2.5 text-xs font-bold transition-colors ${
                      keyMode === "passphrase"
                        ? "border-[#0F0F12] bg-[#0F0F12] text-white dark:border-[#FAFAFA] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 hover:text-zinc-950 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:text-zinc-100"
                    }`}
                  >
                    <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Kata Sandi</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setKeyMode("recovery");
                      setBackupError(null);
                    }}
                    className={`flex min-h-[42px] touch-manipulation items-center justify-center gap-1.5 rounded-2xl border px-2.5 text-xs font-bold transition-colors ${
                      keyMode === "recovery"
                        ? "border-[#0F0F12] bg-[#0F0F12] text-white dark:border-[#FAFAFA] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 hover:text-zinc-950 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:text-zinc-100"
                    }`}
                  >
                    <FileKey2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Kunci 64-Kar</span>
                  </button>
                </div>

                {keyMode === "passphrase" ? (
                  <div className="mt-3 space-y-2.5">
                    <div>
                      <label
                        htmlFor="backup-passphrase"
                        className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300"
                      >
                        Kata Sandi Backup (min. 8 karakter)
                      </label>
                      <div className="relative mt-1">
                        <input
                          id="backup-passphrase"
                          type={showPassphrase ? "text" : "password"}
                          autoComplete="new-password"
                          value={passphrase}
                          onChange={(e) => setPassphrase(e.target.value)}
                          placeholder="Contoh: KopiPagi-2026!"
                          className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 pr-10 text-sm text-zinc-950 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50 dark:focus:border-[#FAFAFA]"
                        />
                        <button
                          type="button"
                          aria-label={showPassphrase ? "Sembunyikan sandi" : "Tampilkan sandi"}
                          onClick={() => setShowPassphrase((v) => !v)}
                          className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800"
                        >
                          {showPassphrase ? (
                            <EyeOff className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                      {/* Strength bar */}
                      {passphrase.length > 0 && (
                        <div className="mt-1.5">
                          <div className="grid grid-cols-4 gap-1">
                            {[1, 2, 3, 4].map((lvl) => (
                              <div
                                key={lvl}
                                className={`h-1.5 rounded-full transition-colors ${
                                  strength.score >= lvl
                                    ? strengthColor
                                    : "bg-zinc-200 dark:bg-zinc-800"
                                }`}
                              />
                            ))}
                          </div>
                          <p className="mt-1 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            Kekuatan sandi: <span className="font-bold text-zinc-800 dark:text-zinc-200">{strength.label}</span>
                          </p>
                        </div>
                      )}
                    </div>

                    <div>
                      <label
                        htmlFor="backup-passphrase-confirm"
                        className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300"
                      >
                        Ulangi Kata Sandi Backup
                      </label>
                      <input
                        id="backup-passphrase-confirm"
                        type={showPassphrase ? "text" : "password"}
                        autoComplete="new-password"
                        value={confirmPassphrase}
                        onChange={(e) => setConfirmPassphrase(e.target.value)}
                        placeholder="Ketik ulang kata sandi"
                        className="mt-1 min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 text-sm text-zinc-950 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50 dark:focus:border-[#FAFAFA]"
                      />
                      {confirmPassphrase.length > 0 && confirmPassphrase !== passphrase && (
                        <p className="mt-1 text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                          Konfirmasi kata sandi belum cocok.
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                          Kunci Pemulihan 256-Bit
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setRecoveryKey(generateRecoveryKey());
                            setSavedRecoveryKeyAck(false);
                            setCopiedRecoveryKey(false);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          <RefreshCw className="h-3 w-3" aria-hidden="true" />
                          <span>Acak Ulang</span>
                        </button>
                      </div>
                      <p
                        data-testid="recovery-key-display"
                        className="mt-2 select-all break-all rounded-xl border border-monetra-lightBorder bg-monetra-lightCard p-2.5 font-mono text-xs leading-relaxed text-zinc-950 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-100"
                      >
                        {recoveryKey}
                      </p>
                      <button
                        type="button"
                        onClick={() => void handleCopyRecoveryKey()}
                        className="mt-2 flex min-h-[40px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard text-xs font-bold text-zinc-900 transition-colors hover:bg-zinc-100 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-100 dark:hover:bg-zinc-800"
                      >
                        {copiedRecoveryKey ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                            <span>Kunci Disalin!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Salin Kunci Pemulihan</span>
                          </>
                        )}
                      </button>
                    </div>

                    <label className="flex cursor-pointer items-start gap-2.5 text-xs text-zinc-700 dark:text-zinc-300">
                      <input
                        type="checkbox"
                        checked={savedRecoveryKeyAck}
                        onChange={(e) => setSavedRecoveryKeyAck(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[#0F0F12] dark:accent-[#FAFAFA]"
                      />
                      <span>
                        Saya sudah menyimpan kunci pemulihan 64 karakter ini di tempat
                        aman (password manager / catatan offline).
                      </span>
                    </label>
                  </div>
                )}
              </div>

              {/* Step-Up PIN */}
              <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <label
                  htmlFor="backup-stepup-pin"
                  className="flex items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-zinc-100"
                >
                  <KeyRound className="h-3.5 w-3.5 text-zinc-700 dark:text-zinc-300" aria-hidden="true" />
                  <span>Verifikasi PIN Monetra (6 Digit)</span>
                </label>
                <input
                  id="backup-stepup-pin"
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  disabled={isPinLocked || isBusy}
                  value={backupPin}
                  onChange={(e) => setBackupPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="••••••"
                  className="mt-2 min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 text-center text-base font-bold tracking-[0.4em] tabular-nums text-zinc-950 outline-none focus:border-[#0F0F12] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50 dark:focus:border-[#FAFAFA]"
                />
              </div>

              {/* Amber Zero-Knowledge Warning */}
              <div className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50/90 p-3.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <span>
                  Server Monetra <strong>tidak pernah menyimpan</strong> kata sandi atau
                  kunci ini. Jika lupa, file backup tidak dapat dibuka oleh siapa pun.
                </span>
              </div>

              {(backupError || lockoutRemainingSec > 0) && (
                <div
                  role="alert"
                  className="whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300"
                >
                  {backupError || "Verifikasi PIN dibatasi sementara."}
                  {lockoutRemainingSec > 0 && !pinHardLocked
                    ? ` (Coba lagi dalam ${lockoutRemainingSec} detik)`
                    : ""}
                </div>
              )}

              {backupSuccess && (
                <div className="rounded-3xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-900 dark:border-emerald-900/70 dark:bg-emerald-950/50 dark:text-emerald-200">
                  <div className="flex items-center gap-2 font-bold">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    <span>Backup terenkripsi berhasil diunduh!</span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[11px] opacity-90">
                    {backupSuccess.fileName}
                  </p>
                  <p className="mt-1 text-[11px] tabular-nums">
                    Isi: {backupSuccess.walletCount} dompet • {backupSuccess.transactionCount}{" "}
                    transaksi • {backupSuccess.debtCount} utang/piutang.
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        triggerFileDownload(
                          backupSuccess.content,
                          backupSuccess.fileName,
                          (entry) => {
                            pendingRevokesRef.current.push(entry);
                          },
                        )
                      }
                      className="inline-flex min-h-[40px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-3 text-xs font-bold text-emerald-800 hover:bg-emerald-100/70 dark:border-emerald-800 dark:bg-zinc-900 dark:text-emerald-200"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Unduh Ulang</span>
                    </button>
                    {typeof navigator !== "undefined" &&
                      typeof navigator.share === "function" && (
                        <button
                          type="button"
                          onClick={() => {
                            const file = new File(
                              [backupSuccess.content],
                              backupSuccess.fileName,
                              { type: "application/octet-stream" },
                            );
                            const canShareFiles =
                              typeof navigator.canShare === "function"
                                ? navigator.canShare({ files: [file] })
                                : true;
                            if (!canShareFiles) {
                              triggerFileDownload(
                                backupSuccess.content,
                                backupSuccess.fileName,
                                (entry) => {
                                  pendingRevokesRef.current.push(entry);
                                },
                              );
                              return;
                            }
                            void navigator
                              .share({
                                title: backupSuccess.fileName,
                                files: [file],
                              })
                              .catch(() => {
                                // User cancelled share sheet
                              });
                          }}
                          className="inline-flex min-h-[40px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-3 text-xs font-bold text-emerald-800 hover:bg-emerald-100/70 dark:border-emerald-800 dark:bg-zinc-900 dark:text-emerald-200"
                        >
                          <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Bagikan File</span>
                        </button>
                      )}
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={!canSubmitBackup}
                className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[#FAFAFA] dark:text-[#09090B]"
              >
                {isCreatingBackup ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Mengenkripsi & Mengunduh...</span>
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" aria-hidden="true" />
                    <span>Buat & Unduh Backup Terenkripsi</span>
                  </>
                )}
              </button>
            </form>
          )}

          {/* ===================== TAB 2: PULIHKAN DATA ===================== */}
          {activeTab === "restore" && (
            <div className="mt-4 space-y-3.5">
              {/* Step Indicator */}
              {restoreStep < 4 && (
                <div className="flex items-center justify-between gap-2">
                  {[
                    { step: 1, label: "1. File & Kunci" },
                    { step: 2, label: "2. Pratinjau" },
                    { step: 3, label: "3. Konfirmasi" },
                  ].map((s) => (
                    <div
                      key={s.step}
                      className={`flex-1 rounded-full py-1.5 text-center text-[11px] font-bold ${
                        restoreStep === s.step
                          ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                          : restoreStep > s.step
                            ? "bg-monetra-lightMuted text-zinc-700 dark:bg-monetra-darkMuted dark:text-zinc-300"
                            : "bg-monetra-lightCard text-zinc-400 dark:bg-monetra-darkCard dark:text-zinc-500"
                      }`}
                    >
                      {s.label}
                    </div>
                  ))}
                </div>
              )}

              {/* STEP 1: Pick file + Decrypt + Validate */}
              {restoreStep === 1 && (
                <form onSubmit={(e) => void handleDecryptAndValidate(e)} className="space-y-3.5">
                  <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                    <label
                      htmlFor="restore-file-input"
                      className="block text-xs font-bold text-zinc-900 dark:text-zinc-100"
                    >
                      Pilih File Backup (.monetra-backup)
                    </label>
                    <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                      Maksimal 5 MB. Dekripsi dilakukan sepenuhnya di perangkatmu.
                    </p>
                    <input
                      ref={fileInputRef}
                      id="restore-file-input"
                      type="file"
                      accept=".monetra-backup,.json,application/json"
                      onChange={(e) => void handleSelectBackupFile(e)}
                      className="mt-2.5 block w-full text-xs text-zinc-600 file:mr-3 file:min-h-[40px] file:rounded-xl file:border-0 file:bg-[#0F0F12] file:px-3.5 file:text-xs file:font-bold file:text-white hover:file:opacity-90 dark:text-zinc-300 dark:file:bg-[#FAFAFA] dark:file:text-[#09090B]"
                    />

                    {parsedEnvelope && selectedFileName && (
                      <div className="mt-3 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 text-xs dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                        <div className="truncate font-bold text-zinc-950 dark:text-zinc-50">
                          {selectedFileName}
                        </div>
                        <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                          Dibuat: {formatWibDateTime(parsedEnvelope.createdAt)}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-2 text-[11px] font-semibold tabular-nums text-zinc-800 dark:text-zinc-200">
                          <span>{parsedEnvelope.summaryHint.walletCount} dompet</span>
                          <span>•</span>
                          <span>{parsedEnvelope.summaryHint.transactionCount} transaksi</span>
                          <span>•</span>
                          <span>{parsedEnvelope.summaryHint.debtCount} utang/piutang</span>
                        </div>
                      </div>
                    )}
                  </div>

                  {parsedEnvelope && (
                    <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                      <label
                        htmlFor="restore-secret-input"
                        className="block text-xs font-bold text-zinc-900 dark:text-zinc-100"
                      >
                        Kata Sandi / Kunci Pemulihan
                      </label>
                      <div className="relative mt-2">
                        <input
                          id="restore-secret-input"
                          type={showRestoreSecret ? "text" : "password"}
                          autoComplete="off"
                          value={restoreSecret}
                          onChange={(e) => setRestoreSecret(e.target.value)}
                          placeholder="Masukkan kata sandi atau kunci 64 karakter"
                          className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 pr-10 text-sm text-zinc-950 outline-none focus:border-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50 dark:focus:border-[#FAFAFA]"
                        />
                        <button
                          type="button"
                          aria-label={showRestoreSecret ? "Sembunyikan kunci" : "Tampilkan kunci"}
                          onClick={() => setShowRestoreSecret((v) => !v)}
                          className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800"
                        >
                          {showRestoreSecret ? (
                            <EyeOff className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  )}

                  {restoreError && (
                    <div
                      role="alert"
                      className="rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300"
                    >
                      {restoreError}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={
                      !parsedEnvelope ||
                      restoreSecret.length < MIN_PASSPHRASE_LENGTH ||
                      isBusy
                    }
                    className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  >
                    {isRestoringBusy ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        <span>Mendekripsi & Memeriksa...</span>
                      </>
                    ) : (
                      <span>Buka & Periksa File Backup</span>
                    )}
                  </button>
                </form>
              )}

              {/* STEP 2: Comparison Preview */}
              {restoreStep === 2 && validationResult && (
                <div className="space-y-3.5">
                  <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-zinc-950 dark:text-zinc-50">
                        Perbandingan Data
                      </span>
                      <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                        {formatWibDateTime(validationResult.exportedAt)}
                      </span>
                    </div>

                    <div className="mt-2.5 overflow-hidden rounded-2xl border border-monetra-lightBorder dark:border-monetra-darkBorder">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-monetra-lightMuted text-[11px] font-bold text-zinc-600 dark:bg-monetra-darkMuted dark:text-zinc-300">
                          <tr>
                            <th className="px-3 py-2">Jenis Data</th>
                            <th className="px-2 py-2 text-right">Saat Ini</th>
                            <th className="px-3 py-2 text-right">Backup</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-monetra-lightBorder dark:divide-monetra-darkBorder">
                          {COMPARISON_ROWS.map((row) => {
                            const curr = validationResult.currentCounts[row.key] ?? 0;
                            const next = validationResult.backupCounts[row.key] ?? 0;
                            const changed = curr !== next;
                            return (
                              <tr key={row.key}>
                                <td className="px-3 py-1.5 text-zinc-700 dark:text-zinc-300">
                                  {row.label}
                                </td>
                                <td className="px-2 py-1.5 text-right tabular-nums text-zinc-500 dark:text-zinc-400">
                                  {curr}
                                </td>
                                <td
                                  className={`px-3 py-1.5 text-right tabular-nums ${
                                    changed
                                      ? "font-bold text-zinc-950 dark:text-zinc-50"
                                      : "font-medium text-zinc-600 dark:text-zinc-400"
                                  }`}
                                >
                                  {next}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {(() => {
                    const legacyNotes = getLegacyBackupCompatibilityNotes(decryptedSnapshot);
                    const allWarnings = [...validationResult.warnings, ...legacyNotes];
                    if (allWarnings.length === 0) return null;
                    return (
                      <div
                        data-testid="restore-legacy-warnings"
                        className="space-y-1.5 rounded-2xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200"
                      >
                        {allWarnings.map((w, idx) => (
                          <p key={idx} className="leading-relaxed">
                            {w}
                          </p>
                        ))}
                      </div>
                    );
                  })()}

                  <div className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50/90 p-3.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                    <span>
                      Seluruh data keuangan saat ini akan diganti dengan isi file backup secara
                      atomik. <strong>PIN, Sidik Jari, dan Email Pemulihan tetap aman</strong>{" "}
                      dan tidak berubah.
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setSafetyBackupNotice(true);
                      setActiveTab("backup");
                    }}
                    className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3 text-xs font-bold text-zinc-700 transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:bg-monetra-darkMuted"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Simpan Backup Data Saat Ini Dulu</span>
                  </button>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRestoreStep(1);
                        setRestoreError(null);
                      }}
                      className="flex min-h-[46px] touch-manipulation items-center justify-center gap-1 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-4 text-xs font-bold text-zinc-700 transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:bg-monetra-darkMuted"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Kembali</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRestoreStep(3);
                        setRestoreError(null);
                      }}
                      className="flex min-h-[46px] flex-1 touch-manipulation items-center justify-center rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                    >
                      Lanjut ke Konfirmasi
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 3: Double Confirmation (PULIHKAN + PIN) */}
              {restoreStep === 3 && (
                <form onSubmit={(e) => void handleExecuteRestore(e)} className="space-y-3.5">
                  <div className="rounded-2xl border border-rose-200 bg-rose-50/80 p-3.5 text-xs leading-relaxed text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200">
                    <strong>Konfirmasi Akhir:</strong> Tindakan ini mengganti catatan keuangan
                    saat ini dengan data backup. Jika terjadi selisih saldo, sistem otomatis
                    membatalkan seluruh proses agar datamu tidak rusak.
                  </div>

                  <div className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                    <label
                      htmlFor="restore-confirm-word"
                      className="block text-xs font-bold text-zinc-900 dark:text-zinc-100"
                    >
                      Ketik <span className="font-mono text-rose-600 dark:text-rose-400">PULIHKAN</span> untuk konfirmasi
                    </label>
                    <input
                      id="restore-confirm-word"
                      type="text"
                      autoComplete="off"
                      value={confirmationText}
                      onChange={(e) => setConfirmationText(e.target.value)}
                      placeholder="PULIHKAN"
                      className="mt-2 min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 text-sm font-bold uppercase tracking-wider text-zinc-950 outline-none focus:border-rose-500 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50"
                    />

                    <label
                      htmlFor="restore-stepup-pin"
                      className="mt-3 block text-xs font-bold text-zinc-900 dark:text-zinc-100"
                    >
                      Masukkan PIN Monetra (6 Digit)
                    </label>
                    <input
                      id="restore-stepup-pin"
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      disabled={isPinLocked || isBusy}
                      value={restorePin}
                      onChange={(e) =>
                        setRestorePin(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      placeholder="••••••"
                      className="mt-2 min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 text-center text-base font-bold tracking-[0.4em] tabular-nums text-zinc-950 outline-none focus:border-rose-500 disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-50"
                    />
                  </div>

                  {(restoreError || lockoutRemainingSec > 0) && (
                    <div
                      role="alert"
                      className="whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300"
                    >
                      {restoreError || "Verifikasi PIN dibatasi sementara."}
                      {lockoutRemainingSec > 0 && !pinHardLocked
                        ? ` (Coba lagi dalam ${lockoutRemainingSec} detik)`
                        : ""}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setRestoreStep(2);
                        setRestoreError(null);
                      }}
                      className="flex min-h-[48px] touch-manipulation items-center justify-center gap-1 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-4 text-xs font-bold text-zinc-700 transition-colors hover:bg-monetra-lightMuted disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:bg-monetra-darkMuted"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Kembali</span>
                    </button>
                    <button
                      type="submit"
                      disabled={
                        isBusy ||
                        isPinLocked ||
                        confirmationText.trim().toUpperCase() !== "PULIHKAN" ||
                        !/^\d{6}$/.test(restorePin.trim())
                      }
                      className="flex min-h-[48px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-rose-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-rose-700 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isRestoringBusy ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          <span>Memulihkan Data...</span>
                        </>
                      ) : (
                        <span>Pulihkan Data Sekarang</span>
                      )}
                    </button>
                  </div>
                </form>
              )}

              {/* STEP 4: Restore Completed */}
              {restoreStep === 4 && restoreResult && (
                <div className="space-y-4">
                  <div className="rounded-3xl border border-emerald-200 bg-emerald-50 p-4 text-center dark:border-emerald-900/70 dark:bg-emerald-950/40">
                    <CheckCircle2
                      className="mx-auto h-10 w-10 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    <h3 className="mt-2 text-base font-bold text-emerald-950 dark:text-emerald-100">
                      Data Berhasil Dipulihkan!
                    </h3>
                    <p className="mt-1 text-xs text-emerald-800 dark:text-emerald-300">
                      Integritas seluruh saldo telah diverifikasi (selisih Rp0).
                    </p>
                    <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
                      <div className="rounded-2xl bg-white/95 p-2.5 dark:bg-zinc-900/80">
                        <div className="text-base font-bold tabular-nums text-zinc-950 dark:text-zinc-50">
                          {restoreResult.restoredCounts.wallets}
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Dompet
                        </div>
                      </div>
                      <div className="rounded-2xl bg-white/95 p-2.5 dark:bg-zinc-900/80">
                        <div className="text-base font-bold tabular-nums text-zinc-950 dark:text-zinc-50">
                          {restoreResult.restoredCounts.transactions}
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Transaksi
                        </div>
                      </div>
                      <div className="rounded-2xl bg-white/95 p-2.5 dark:bg-zinc-900/80">
                        <div className="text-base font-bold tabular-nums text-zinc-950 dark:text-zinc-50">
                          {restoreResult.restoredCounts.debts}
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Utang/Piutang
                        </div>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={resetAndClose}
                    className="flex min-h-[48px] w-full touch-manipulation items-center justify-center rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  >
                    Selesai & Lihat Dashboard
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
