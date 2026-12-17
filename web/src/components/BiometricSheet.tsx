import { useCallback, useEffect, useState } from "react";
import {
  browserSupportsWebAuthn,
  startRegistration,
} from "@simplewebauthn/browser";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Loader2,
  Mail,
  ShieldOff,
  X,
} from "lucide-react";
import { useRealTimeCountdown } from "../hooks/useRealTimeCountdown";
import {
  ApiError,
  confirmChangePinOtp,
  deleteWebAuthnCredentials,
  getWebAuthnRegisterOptions,
  getWebAuthnStatus,
  requestChangePinOtp,
  toFriendlyErrorMessage,
  verifyChangePinOtp,
  verifyWebAuthnRegister,
  type WebAuthnStatus,
} from "../lib/api";
import { OTP_RETRY_STORAGE_KEYS } from "../lib/countdownUtils";
import type { AuthSession } from "../types/chat";

interface BiometricSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
  status: WebAuthnStatus | null;
  onStatusChange: (next: WebAuthnStatus) => void;
  onSessionUpdate?: (next: AuthSession) => void;
  mode?: "all" | "biometric" | "change_pin";
}

function detectDeviceLabel(): string {
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Macintosh/i.test(ua)) return "Mac";
  return "Perangkat Ini";
}

function isUserCancelledError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "NotAllowedError" ||
    err.name === "AbortError" ||
    /cancel|aborted/i.test(err.message)
  );
}

export function BiometricSheet({
  isOpen,
  onClose,
  token,
  onUnauthorized,
  status,
  onStatusChange,
  onSessionUpdate,
  mode = "all",
}: BiometricSheetProps) {
  const [busyAction, setBusyAction] = useState<
    "register" | "delete" | "pin_req" | "pin_verify" | "pin_confirm" | null
  >(null);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const [pinStep, setPinStep] = useState<1 | 2 | 3>(1);
  const [maskedEmail, setMaskedEmail] = useState<string>("");
  const [otp, setOtp] = useState<string>("");
  const [verificationToken, setVerificationToken] = useState<string>("");
  const [newPin, setNewPin] = useState<string>("");
  const [confirmPin, setConfirmPin] = useState<string>("");
  const [showPins, setShowPins] = useState<boolean>(false);
  const [isRateLimited, setIsRateLimited] = useState<boolean>(false);

  const handleOtpCountdownExpire = useCallback(() => {
    setIsRateLimited(false);
  }, []);

  const otpCountdown = useRealTimeCountdown(
    OTP_RETRY_STORAGE_KEYS.change_pin,
    handleOtpCountdownExpire,
  );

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

  const supported = browserSupportsWebAuthn();
  const isEnabled = Boolean(status?.enabled);
  const showBiometric = mode === "all" || mode === "biometric";
  const showChangePin = mode === "all" || mode === "change_pin";

  const handleRegister = async () => {
    if (busyAction) return;
    setBusyAction("register");
    setFeedback(null);
    try {
      const options = await getWebAuthnRegisterOptions(token, onUnauthorized);
      const attestation = await startRegistration({ optionsJSON: options });
      await verifyWebAuthnRegister(
        token,
        attestation,
        detectDeviceLabel(),
        onUnauthorized,
      );
      const nextStatus = await getWebAuthnStatus();
      onStatusChange(nextStatus);
      setFeedback({
        kind: "success",
        text: "Sidik jari aktif pada perangkat ini.",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (isUserCancelledError(err)) return;
      if (err instanceof Error && err.name === "InvalidStateError") {
        setFeedback({
          kind: "error",
          text: "Perangkat ini sudah terdaftar.",
        });
        return;
      }
      setFeedback({
        kind: "error",
        text: toFriendlyErrorMessage(
          err,
          "Gagal mengaktifkan sidik jari di HP ini.",
        ),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisable = async () => {
    if (busyAction) return;
    setBusyAction("delete");
    setFeedback(null);
    try {
      await deleteWebAuthnCredentials(token, onUnauthorized);
      onStatusChange({ enabled: false, count: 0 });
      setFeedback({
        kind: "success",
        text: "Login sidik jari dinonaktifkan.",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        kind: "error",
        text: toFriendlyErrorMessage(
          err,
          "Gagal menonaktifkan login sidik jari.",
        ),
      });
    } finally {
      setBusyAction(null);
    }
  };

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
        aria-labelledby="biometric-sheet-title"
        className="safe-pb animate-slide-up-fade max-h-[90dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />

        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${
                showBiometric && !showChangePin
                  ? isEnabled
                    ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                    : "bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-monetra-cobaltDarkText"
                  : "bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-monetra-cobaltDarkText"
              }`}
            >
              {mode === "change_pin" ? (
                <KeyRound className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Fingerprint className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <h2
                id="biometric-sheet-title"
                className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-50"
              >
                {mode === "biometric"
                  ? "Login Sidik Jari"
                  : mode === "change_pin"
                    ? "Ganti PIN"
                    : "Keamanan & Sidik Jari"}
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {mode === "change_pin"
                  ? "Ubah PIN 6 angka lewat kode email"
                  : "Masuk lebih cepat tanpa mengetik PIN"}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyAction)}
            aria-label="Tutup pengaturan keamanan"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 active:scale-[0.96] disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {showBiometric && (
          <div className="mt-4 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-500 dark:text-slate-400">
                Status Sidik Jari
              </span>
              {isEnabled ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Aktif ({status?.count ?? 1} perangkat)
                </span>
              ) : (
                <span className="rounded-full bg-slate-200/80 px-2.5 py-0.5 font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                  Belum aktif
                </span>
              )}
            </div>
          </div>
        )}

        {feedback && (
          <div
            role="status"
            className={`mt-3 rounded-2xl border px-3.5 py-2.5 text-xs font-medium ${
              feedback.kind === "success"
                ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
                : "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300"
            }`}
          >
            {feedback.text}
          </div>
        )}

        {showBiometric && (!supported ? (
          <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Browser atau perangkat ini belum mendukung login sidik jari. Gunakan
            PIN 6 angka untuk masuk.
          </p>
        ) : !isEnabled ? (
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => void handleRegister()}
            className="mt-4 flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
          >
            {busyAction === "register" ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Fingerprint className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Aktifkan Sidik Jari</span>
          </button>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => void handleRegister()}
              className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 py-2.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
            >
              {busyAction === "register" ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Fingerprint className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Tambah Perangkat Ini</span>
            </button>

            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => void handleDisable()}
              className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-bold text-rose-700 transition-colors hover:bg-rose-100 active:scale-[0.98] disabled:opacity-50 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
            >
              {busyAction === "delete" ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldOff className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Nonaktifkan Sidik Jari</span>
            </button>
          </div>
        ))}

        {/* Section 2: Ganti PIN (Verifikasi Email) */}
        {showChangePin && (
        <div
          className={
            showBiometric
              ? "mt-5 border-t border-monetra-lightBorder pt-4 dark:border-monetra-darkBorder"
              : "mt-4"
          }
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound
                className="h-4 w-4 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
                aria-hidden="true"
              />
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-50">
                Ganti PIN (Verifikasi Email)
              </h3>
            </div>
            <span className="text-[11px] font-semibold tabular-nums text-slate-500 dark:text-slate-400">
              Langkah {pinStep}/3
            </span>
          </div>

          <div className="mt-2.5 grid grid-cols-3 gap-1.5">
            {[1, 2, 3].map((s) => (
              <div
                key={s}
                className={`h-1.5 rounded-full transition-colors ${
                  s <= pinStep
                    ? "bg-monetra-cobalt dark:bg-monetra-cobaltDarkText"
                    : "bg-slate-200 dark:bg-slate-800"
                }`}
              />
            ))}
          </div>

          {isRateLimited && otpCountdown.isActive && (
            <div className="mt-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-semibold tabular-nums text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              Terlalu sering minta kode. Coba lagi dalam{" "}
              {otpCountdown.humanLabel}
            </div>
          )}

          {pinStep === 1 && (
            <button
              type="button"
              disabled={Boolean(busyAction) || otpCountdown.isActive}
              onClick={async () => {
                setBusyAction("pin_req");
                setFeedback(null);
                setIsRateLimited(false);
                try {
                  const res = await requestChangePinOtp(token, onUnauthorized);
                  setMaskedEmail(res.maskedEmail);
                  otpCountdown.startFromServer({
                    retryAt: res.retryAt,
                    cooldownSeconds: res.cooldownSeconds || 60,
                  });
                  setOtp("");
                  setVerificationToken("");
                  setPinStep(2);
                } catch (err) {
                  if (err instanceof ApiError && err.status === 401) return;
                  if (err instanceof ApiError && err.status === 429) {
                    otpCountdown.startFromServer({
                      retryAt: err.retryAt,
                      retryAfterSeconds: err.retryAfterSeconds ?? 60,
                    });
                    setIsRateLimited(true);
                  } else {
                    setFeedback({
                      kind: "error",
                      text: toFriendlyErrorMessage(
                        err,
                        "Gagal mengirim kode verifikasi.",
                      ),
                    });
                  }
                } finally {
                  setBusyAction(null);
                }
              }}
              className="mt-3 flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 py-2.5 text-xs font-bold tabular-nums text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
            >
              {busyAction === "pin_req" ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Mail className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {otpCountdown.isActive
                  ? `Tunggu ${otpCountdown.humanLabel}`
                  : "Kirim Kode ke Email"}
              </span>
            </button>
          )}

          {pinStep === 2 && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (busyAction || otp.length !== 6) return;
                setBusyAction("pin_verify");
                setFeedback(null);
                try {
                  const res = await verifyChangePinOtp(
                    token,
                    otp,
                    onUnauthorized,
                  );
                  setVerificationToken(res.verificationToken);
                  setNewPin("");
                  setConfirmPin("");
                  setPinStep(3);
                } catch (err) {
                  if (err instanceof ApiError && err.status === 401) return;
                  setFeedback({
                    kind: "error",
                    text: toFriendlyErrorMessage(
                      err,
                      "Kode verifikasi belum cocok.",
                    ),
                  });
                } finally {
                  setBusyAction(null);
                }
              }}
              className="mt-3 space-y-2.5"
            >
              <div className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-[11px] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                <span className="text-slate-600 dark:text-slate-300">
                  Kode ke <strong>{maskedEmail}</strong>
                </span>
                <button
                  type="button"
                  disabled={otpCountdown.isActive || Boolean(busyAction)}
                  onClick={async () => {
                    setBusyAction("pin_req");
                    setFeedback(null);
                    setIsRateLimited(false);
                    try {
                      const res = await requestChangePinOtp(
                        token,
                        onUnauthorized,
                      );
                      setMaskedEmail(res.maskedEmail);
                      otpCountdown.startFromServer({
                        retryAt: res.retryAt,
                        cooldownSeconds: res.cooldownSeconds || 60,
                      });
                    } catch (err) {
                      if (err instanceof ApiError && err.status === 401) return;
                      if (err instanceof ApiError && err.status === 429) {
                        otpCountdown.startFromServer({
                          retryAt: err.retryAt,
                          retryAfterSeconds: err.retryAfterSeconds ?? 60,
                        });
                        setIsRateLimited(true);
                      } else {
                        setFeedback({
                          kind: "error",
                          text: toFriendlyErrorMessage(
                            err,
                            "Gagal mengirim ulang kode verifikasi.",
                          ),
                        });
                      }
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="font-bold tabular-nums text-monetra-cobaltStrong disabled:text-slate-400 dark:text-monetra-cobaltDarkText"
                >
                  {otpCountdown.isActive
                    ? `Tunggu ${otpCountdown.humanLabel}`
                    : "Kirim Ulang"}
                </button>
              </div>

              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="one-time-code"
                maxLength={6}
                disabled={Boolean(busyAction)}
                value={otp}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setOtp(digits);
                }}
                placeholder="Masukkan 6 angka kode verifikasi"
                className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-center text-sm font-bold tracking-[0.25em] tabular-nums text-slate-900 placeholder:font-normal placeholder:tracking-normal focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
              />

              <button
                type="submit"
                disabled={Boolean(busyAction) || otp.length !== 6}
                className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-2.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
              >
                {busyAction === "pin_verify" && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>Verifikasi Kode</span>
              </button>
            </form>
          )}

          {pinStep === 3 && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (busyAction) return;
                if (!/^\d{6}$/.test(newPin) || !/^\d{6}$/.test(confirmPin)) {
                  setFeedback({
                    kind: "error",
                    text: "PIN baru harus tepat 6 digit angka.",
                  });
                  return;
                }
                if (newPin !== confirmPin) {
                  setFeedback({
                    kind: "error",
                    text: "PIN tidak cocok.",
                  });
                  return;
                }

                setBusyAction("pin_confirm");
                setFeedback(null);
                try {
                  const res = await confirmChangePinOtp(
                    token,
                    verificationToken,
                    newPin,
                    onUnauthorized,
                  );
                  onSessionUpdate?.({
                    token: res.token,
                    expiresAt: res.expiresAt,
                  });
                  setOtp("");
                  setVerificationToken("");
                  setNewPin("");
                  setConfirmPin("");
                  setPinStep(1);
                  setFeedback({
                    kind: "success",
                    text: "PIN berhasil diperbarui. Sesi perangkat lain otomatis keluar.",
                  });
                } catch (err) {
                  if (err instanceof ApiError && err.status === 401) return;
                  setFeedback({
                    kind: "error",
                    text: toFriendlyErrorMessage(err, "Gagal mengganti PIN."),
                  });
                } finally {
                  setBusyAction(null);
                }
              }}
              className="mt-3 space-y-2.5"
            >
              <div className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                <span>✓ Email terverifikasi</span>
              </div>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  onClick={() => setShowPins((s) => !s)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  {showPins ? (
                    <>
                      <EyeOff className="h-3 w-3" aria-hidden="true" />
                      <span>Sembunyikan PIN</span>
                    </>
                  ) : (
                    <>
                      <Eye className="h-3 w-3" aria-hidden="true" />
                      <span>Tampilkan PIN</span>
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <input
                  type={showPins ? "text" : "password"}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="new-password"
                  maxLength={6}
                  disabled={Boolean(busyAction)}
                  value={newPin}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                    setNewPin(digits);
                  }}
                  placeholder="PIN baru"
                  className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-xs font-bold tracking-widest tabular-nums text-slate-900 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
                />
                <input
                  type={showPins ? "text" : "password"}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="new-password"
                  maxLength={6}
                  disabled={Boolean(busyAction)}
                  value={confirmPin}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                    setConfirmPin(digits);
                  }}
                  placeholder="Konfirmasi PIN"
                  className="min-h-[44px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-2 text-xs font-bold tracking-widest tabular-nums text-slate-900 focus:border-monetra-cobalt focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
                />
              </div>

              {newPin.length === 6 &&
                confirmPin.length === 6 &&
                newPin !== confirmPin && (
                  <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    PIN tidak cocok
                  </p>
                )}

              <button
                type="submit"
                disabled={
                  Boolean(busyAction) ||
                  newPin.length !== 6 ||
                  confirmPin.length !== 6 ||
                  newPin !== confirmPin
                }
                className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-2.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
              >
                {busyAction === "pin_confirm" && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>Simpan PIN Baru</span>
              </button>
            </form>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
