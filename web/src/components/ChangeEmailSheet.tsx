import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Mail,
  MailCheck,
  X,
} from "lucide-react";
import { useRealTimeCountdown } from "../hooks/useRealTimeCountdown";
import {
  ApiError,
  confirmChangeEmailNewOtp,
  requestChangeEmailNewOtp,
  requestChangeEmailOldOtp,
  toFriendlyErrorMessage,
  verifyChangeEmailOldOtp,
} from "../lib/api";
import { OTP_RETRY_STORAGE_KEYS } from "../lib/countdownUtils";

interface ChangeEmailSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  currentMaskedEmail: string | null;
  onUnauthorized: () => void;
  onEmailUpdated: (nextMaskedEmail: string) => void;
}

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function ChangeEmailSheet({
  isOpen,
  onClose,
  token,
  currentMaskedEmail,
  onUnauthorized,
  onEmailUpdated,
}: ChangeEmailSheetProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [oldOtpSent, setOldOtpSent] = useState(false);
  const [oldMaskedEmail, setOldMaskedEmail] = useState<string>(
    currentMaskedEmail ?? "",
  );
  const [oldOtp, setOldOtp] = useState("");
  const [verificationToken, setVerificationToken] = useState("");

  const [newEmail, setNewEmail] = useState("");
  const [newOtpSent, setNewOtpSent] = useState(false);
  const [newMaskedEmail, setNewMaskedEmail] = useState("");
  const [newOtp, setNewOtp] = useState("");

  const [savedMaskedEmail, setSavedMaskedEmail] = useState("");
  const [busyAction, setBusyAction] = useState<
    "req_old" | "verify_old" | "req_new" | "confirm_new" | null
  >(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [oldRateLimited, setOldRateLimited] = useState(false);
  const [newRateLimited, setNewRateLimited] = useState(false);

  const handleOldCountdownExpire = useCallback(() => {
    setOldRateLimited(false);
  }, []);
  const handleNewCountdownExpire = useCallback(() => {
    setNewRateLimited(false);
  }, []);

  const oldCountdown = useRealTimeCountdown(
    OTP_RETRY_STORAGE_KEYS.change_email_old,
    handleOldCountdownExpire,
  );
  const newCountdown = useRealTimeCountdown(
    OTP_RETRY_STORAGE_KEYS.change_email_new,
    handleNewCountdownExpire,
  );

  useEffect(() => {
    if (isOpen) {
      setOldMaskedEmail(currentMaskedEmail ?? "");
    } else {
      setStep(1);
      setOldOtpSent(false);
      setOldOtp("");
      setVerificationToken("");
      setNewEmail("");
      setNewOtpSent(false);
      setNewMaskedEmail("");
      setNewOtp("");
      setSavedMaskedEmail("");
      setErrorText(null);
      setOldRateLimited(false);
      setNewRateLimited(false);
    }
  }, [isOpen, currentMaskedEmail]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busyAction) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busyAction, isOpen, onClose]);

  if (!isOpen) return null;

  const trimmedNewEmail = newEmail.trim().toLowerCase();
  const isNewEmailValid = EMAIL_FORMAT_REGEX.test(trimmedNewEmail);

  const handleRequestOldOtp = async () => {
    if (busyAction || oldCountdown.isActive) return;
    setBusyAction("req_old");
    setErrorText(null);
    setOldRateLimited(false);
    try {
      const res = await requestChangeEmailOldOtp(token, onUnauthorized);
      setOldMaskedEmail(res.maskedEmail);
      setOldOtpSent(true);
      oldCountdown.startFromServer({
        retryAt: res.retryAt,
        cooldownSeconds: res.cooldownSeconds || 60,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (err instanceof ApiError && err.status === 429) {
        oldCountdown.startFromServer({
          retryAt: err.retryAt,
          retryAfterSeconds: err.retryAfterSeconds ?? 60,
        });
        setOldRateLimited(true);
      } else {
        setErrorText(
          toFriendlyErrorMessage(
            err,
            "Gagal mengirim kode ke email lama. Coba lagi ya.",
          ),
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyOldOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyAction || oldOtp.length !== 6) return;
    setBusyAction("verify_old");
    setErrorText(null);
    try {
      const res = await verifyChangeEmailOldOtp(token, oldOtp, onUnauthorized);
      setVerificationToken(res.verificationToken);
      setStep(2);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setErrorText(
        toFriendlyErrorMessage(err, "Kode verifikasi belum cocok."),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRequestNewOtp = async () => {
    if (busyAction || newCountdown.isActive || !isNewEmailValid) return;
    setBusyAction("req_new");
    setErrorText(null);
    setNewRateLimited(false);
    try {
      const res = await requestChangeEmailNewOtp(
        token,
        verificationToken,
        trimmedNewEmail,
        onUnauthorized,
      );
      setNewMaskedEmail(res.maskedEmail);
      setNewOtpSent(true);
      setNewOtp("");
      newCountdown.startFromServer({
        retryAt: res.retryAt,
        cooldownSeconds: res.cooldownSeconds || 60,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (err instanceof ApiError && err.status === 429) {
        newCountdown.startFromServer({
          retryAt: err.retryAt,
          retryAfterSeconds: err.retryAfterSeconds ?? 60,
        });
        setNewRateLimited(true);
      } else {
        setErrorText(
          toFriendlyErrorMessage(
            err,
            "Gagal mengirim kode ke email baru. Cek alamat emailnya ya.",
          ),
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmNewEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyAction || newOtp.length !== 6 || !isNewEmailValid) return;
    setBusyAction("confirm_new");
    setErrorText(null);
    try {
      const res = await confirmChangeEmailNewOtp(
        token,
        verificationToken,
        trimmedNewEmail,
        newOtp,
        onUnauthorized,
      );
      setSavedMaskedEmail(res.maskedEmail);
      onEmailUpdated(res.maskedEmail);
      setStep(3);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setErrorText(
        toFriendlyErrorMessage(err, "Gagal menyimpan email pemulihan baru."),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const stepsMeta = [
    { num: 1, label: "1. Email Lama" },
    { num: 2, label: "2. Email Baru" },
    { num: 3, label: "Selesai" },
  ] as const;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 p-0 sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyAction) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-email-title"
        className="safe-pb animate-slide-up-fade max-h-[90dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />

        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${
                step === 3
                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                  : "bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-monetra-cobaltDarkText"
              }`}
            >
              {step === 3 ? (
                <MailCheck className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Mail className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <h2
                id="change-email-title"
                className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-50"
              >
                Ganti Email Pemulihan
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Verifikasi email lama dulu, lalu konfirmasi email baru
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={onClose}
            aria-label="Tutup ganti email"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 active:scale-[0.96] disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Stepper */}
        <div className="mt-4 grid grid-cols-3 gap-1.5">
          {stepsMeta.map((item) => {
            const reached = step >= item.num;
            const current = step === item.num;
            return (
              <div key={item.num} className="flex flex-col gap-1">
                <div
                  className={`h-1.5 rounded-full transition-colors ${
                    reached
                      ? "bg-monetra-cobalt dark:bg-monetra-cobaltDarkText"
                      : "bg-slate-200 dark:bg-slate-800"
                  }`}
                />
                <span
                  className={`text-center text-[10px] font-bold ${
                    current
                      ? "text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
                      : reached
                        ? "text-slate-700 dark:text-slate-300"
                        : "text-slate-400 dark:text-slate-500"
                  }`}
                >
                  {item.label}
                </span>
              </div>
            );
          })}
        </div>

        {/* Error Banner */}
        {errorText && (
          <div
            role="alert"
            className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300"
          >
            {errorText}
          </div>
        )}

        {/* STEP 1: Verify Old Email */}
        {step === 1 && (
          <div className="mt-4 space-y-3">
            <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Email pemulihan saat ini
              </div>
              <div className="mt-0.5 text-sm font-bold text-slate-900 dark:text-slate-100">
                {oldMaskedEmail || "Belum diatur di server"}
              </div>
            </div>

            {oldRateLimited && oldCountdown.isActive && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-semibold tabular-nums text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                Terlalu sering minta kode. Coba lagi dalam{" "}
                {oldCountdown.humanLabel}
              </div>
            )}

            {!oldOtpSent ? (
              <button
                type="button"
                disabled={Boolean(busyAction) || oldCountdown.isActive}
                onClick={() => void handleRequestOldOtp()}
                className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 py-2.5 text-xs font-bold tabular-nums text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
              >
                {busyAction === "req_old" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mail className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {oldCountdown.isActive
                    ? `Tunggu ${oldCountdown.humanLabel}`
                    : "Kirim Kode ke Email Lama"}
                </span>
              </button>
            ) : (
              <form onSubmit={handleVerifyOldOtp} className="space-y-3">
                <div className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-[11px] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                  <span className="text-slate-600 dark:text-slate-300">
                    Kode dikirim ke <strong>{oldMaskedEmail}</strong>
                  </span>
                  <button
                    type="button"
                    disabled={oldCountdown.isActive || Boolean(busyAction)}
                    onClick={() => void handleRequestOldOtp()}
                    className="font-bold tabular-nums text-monetra-cobaltStrong disabled:text-slate-400 dark:text-monetra-cobaltDarkText"
                  >
                    {oldCountdown.isActive
                      ? `Tunggu ${oldCountdown.humanLabel}`
                      : "Kirim Ulang"}
                  </button>
                </div>

                <div>
                  <label
                    htmlFor="change-email-old-otp"
                    className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Kode 6 Angka dari Email Lama
                  </label>
                  <input
                    id="change-email-old-otp"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="one-time-code"
                    maxLength={6}
                    disabled={Boolean(busyAction)}
                    value={oldOtp}
                    onChange={(e) => {
                      const digits = e.target.value
                        .replace(/\D/g, "")
                        .slice(0, 6);
                      setOldOtp(digits);
                    }}
                    placeholder="Masukkan 6 angka kode"
                    className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-center text-sm font-bold tracking-[0.25em] tabular-nums text-slate-900 placeholder:font-normal placeholder:tracking-normal focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
                  />
                </div>

                <button
                  type="submit"
                  disabled={Boolean(busyAction) || oldOtp.length !== 6}
                  className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-2.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
                >
                  {busyAction === "verify_old" && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span>Verifikasi Email Lama</span>
                </button>
              </form>
            )}
          </div>
        )}

        {/* STEP 2: Enter & Verify New Email */}
        {step === 2 && (
          <div className="mt-4 space-y-3">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-[11px] font-bold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Email lama terverifikasi</span>
            </div>

            {newRateLimited && newCountdown.isActive && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-semibold tabular-nums text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                Terlalu sering minta kode. Coba lagi dalam{" "}
                {newCountdown.humanLabel}
              </div>
            )}

            <div>
              <label
                htmlFor="change-email-new-address"
                className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Alamat Email Baru
              </label>
              <input
                id="change-email-new-address"
                type="email"
                autoComplete="email"
                disabled={Boolean(busyAction)}
                value={newEmail}
                onChange={(e) => {
                  setNewEmail(e.target.value);
                  if (newOtpSent) {
                    setNewOtpSent(false);
                    setNewOtp("");
                  }
                }}
                placeholder="nama@email.com"
                className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
              />
              {newEmail.trim().length > 0 && !isNewEmailValid && (
                <p className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                  Format email belum valid (contoh: nama@gmail.com).
                </p>
              )}
            </div>

            {!newOtpSent ? (
              <button
                type="button"
                disabled={
                  Boolean(busyAction) ||
                  !isNewEmailValid ||
                  newCountdown.isActive
                }
                onClick={() => void handleRequestNewOtp()}
                className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 py-2.5 text-xs font-bold tabular-nums text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
              >
                {busyAction === "req_new" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mail className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {newCountdown.isActive
                    ? `Tunggu ${newCountdown.humanLabel}`
                    : "Kirim Kode ke Email Baru"}
                </span>
              </button>
            ) : (
              <form onSubmit={handleConfirmNewEmail} className="space-y-3">
                <div className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-[11px] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                  <span className="truncate text-slate-600 dark:text-slate-300">
                    Kode ke <strong>{newMaskedEmail || trimmedNewEmail}</strong>
                  </span>
                  <button
                    type="button"
                    disabled={newCountdown.isActive || Boolean(busyAction)}
                    onClick={() => void handleRequestNewOtp()}
                    className="shrink-0 font-bold tabular-nums text-monetra-cobaltStrong disabled:text-slate-400 dark:text-monetra-cobaltDarkText"
                  >
                    {newCountdown.isActive
                      ? `Tunggu ${newCountdown.humanLabel}`
                      : "Kirim Ulang"}
                  </button>
                </div>

                <div>
                  <label
                    htmlFor="change-email-new-otp"
                    className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300"
                  >
                    Kode 6 Angka dari Email Baru
                  </label>
                  <input
                    id="change-email-new-otp"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="one-time-code"
                    maxLength={6}
                    disabled={Boolean(busyAction)}
                    value={newOtp}
                    onChange={(e) => {
                      const digits = e.target.value
                        .replace(/\D/g, "")
                        .slice(0, 6);
                      setNewOtp(digits);
                    }}
                    placeholder="Masukkan 6 angka kode"
                    className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-center text-sm font-bold tracking-[0.25em] tabular-nums text-slate-900 placeholder:font-normal placeholder:tracking-normal focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
                  />
                </div>

                <button
                  type="submit"
                  disabled={Boolean(busyAction) || newOtp.length !== 6}
                  className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-2.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
                >
                  {busyAction === "confirm_new" && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span>Simpan Email Baru</span>
                </button>
              </form>
            )}
          </div>
        )}

        {/* STEP 3: Done */}
        {step === 3 && (
          <div className="mt-5 space-y-4 text-center">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400">
              <CheckCircle2 className="h-7 w-7" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-50">
                Email Pemulihan Diperbarui!
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Mulai sekarang, kode verifikasi keamanan akan dikirim ke{" "}
                <strong className="text-slate-800 dark:text-slate-100">
                  {savedMaskedEmail}
                </strong>
                .
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex min-h-[44px] w-full touch-manipulation items-center justify-center rounded-2xl bg-monetra-cobalt py-2.5 text-sm font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
            >
              Selesai
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
