import { useCallback, useEffect, useRef, useState } from "react";
import {
  browserSupportsWebAuthn,
  startAuthentication,
} from "@simplewebauthn/browser";
import {
  Check,
  Delete,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  ShieldAlert,
  X,
} from "lucide-react";
import { useRealTimeCountdown } from "../hooks/useRealTimeCountdown";
import {
  ApiError,
  confirmResetPinOtp,
  getAuthStatus,
  getWebAuthnLoginOptions,
  loginWithPin,
  requestResetPinOtp,
  toFriendlyErrorMessage,
  verifyResetPinOtp,
  verifyWebAuthnLogin,
} from "../lib/api";
import {
  OTP_RETRY_STORAGE_KEYS,
  PIN_LOCKOUT_STORAGE_KEY,
} from "../lib/countdownUtils";
import type { AuthSession } from "../types/chat";
import { MonetraLogo } from "./MonetraLogo";

interface PinLoginScreenProps {
  onSuccess: (session: AuthSession) => void;
}

const PIN_LENGTH = 6;

function isWebAuthnCancelError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "NotAllowedError" ||
    err.name === "AbortError" ||
    /cancel|aborted/i.test(err.message)
  );
}

export function PinLoginScreen({ onSuccess }: PinLoginScreenProps) {
  const [pin, setPin] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isBiometricLoading, setIsBiometricLoading] = useState(false);
  const [webauthnReady, setWebauthnReady] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isShaking, setIsShaking] = useState(false);
  const [isResetOpen, setIsResetOpen] = useState(false);
  const [isHardLocked, setIsHardLocked] = useState(false);
  const [lockoutLevel, setLockoutLevel] = useState<number>(0);
  const [attemptsBeforeHardLock, setAttemptsBeforeHardLock] = useState<number | null>(null);

  const handleLockoutExpire = useCallback(() => {
    setErrorMessage(null);
  }, []);

  const lockoutCountdown = useRealTimeCountdown(
    PIN_LOCKOUT_STORAGE_KEY,
    handleLockoutExpire,
  );
  const {
    startFromServer: startLockoutFromServer,
    clear: clearLockout,
  } = lockoutCountdown;
  const isPinLocked = isHardLocked || lockoutCountdown.isActive;

  const pinRef = useRef(pin);
  pinRef.current = pin;
  const loadingRef = useRef(isLoading || isBiometricLoading);
  loadingRef.current = isLoading || isBiometricLoading;
  const shakingRef = useRef(isShaking);
  shakingRef.current = isShaking;
  const lockedRef = useRef(isPinLocked);
  lockedRef.current = isPinLocked;

  const triggerShake = useCallback((message: string | null) => {
    setErrorMessage(message);
    setIsShaking(true);
    shakingRef.current = true;
    window.setTimeout(() => {
      setIsShaking(false);
      shakingRef.current = false;
      pinRef.current = "";
      setPin("");
    }, 420);
  }, []);

  const clearAllLockoutStates = useCallback(() => {
    clearLockout();
    setIsHardLocked(false);
    setLockoutLevel(0);
    setAttemptsBeforeHardLock(null);
  }, [clearLockout]);

  const handleSubmit = useCallback(
    async (pinValue: string) => {
      const normalized = pinValue.replace(/\D/g, "").slice(0, PIN_LENGTH);
      if (normalized.length !== PIN_LENGTH || loadingRef.current || lockedRef.current) {
        return;
      }

      loadingRef.current = true;
      setIsLoading(true);
      setErrorMessage(null);
      try {
        const session = await loginWithPin(normalized);
        clearAllLockoutStates();
        onSuccess(session);
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.code === "PIN_HARD_LOCKED" || err.isHardLocked)
        ) {
          clearLockout();
          setIsHardLocked(true);
          setLockoutLevel(err.lockoutLevel ?? 4);
          setAttemptsBeforeHardLock(0);
          triggerShake(null);
        } else if (
          err instanceof ApiError &&
          (err.status === 423 || err.status === 429 || err.code === "PIN_LOCKED")
        ) {
          setIsHardLocked(false);
          setLockoutLevel(err.lockoutLevel ?? 1);
          setAttemptsBeforeHardLock(
            typeof err.attemptsRemainingBeforeHardLock === "number"
              ? err.attemptsRemainingBeforeHardLock
              : null,
          );
          startLockoutFromServer({
            retryAt: err.lockedUntil ?? err.retryAt,
            retryAfterSeconds: err.retryAfterSeconds ?? 5 * 60,
          });
          triggerShake(null);
        } else if (
          err instanceof ApiError &&
          err.status === 401 &&
          err.code === "INVALID_PIN" &&
          typeof err.remainingAttempts === "number"
        ) {
          if (typeof err.attemptsRemainingBeforeHardLock === "number") {
            setAttemptsBeforeHardLock(err.attemptsRemainingBeforeHardLock);
          }
          const hardHint =
            typeof err.attemptsRemainingBeforeHardLock === "number" &&
            err.attemptsRemainingBeforeHardLock <= 5
              ? ` (${err.attemptsRemainingBeforeHardLock} percobaan tersisa sebelum akun PIN dibekukan permanen)`
              : "";
          triggerShake(
            `PIN salah. Sisa ${err.remainingAttempts} percobaan sebelum terkunci sementara.${hardHint}`,
          );
        } else {
          const msg = toFriendlyErrorMessage(
            err,
            "Koneksi internet sedang tidak stabil.",
          );
          triggerShake(msg);
        }
      } finally {
        loadingRef.current = false;
        setIsLoading(false);
      }
    },
    [clearAllLockoutStates, clearLockout, onSuccess, startLockoutFromServer, triggerShake],
  );

  const handleBiometricLogin = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setIsBiometricLoading(true);
    setErrorMessage(null);
    try {
      const options = await getWebAuthnLoginOptions();
      const assertion = await startAuthentication({ optionsJSON: options });
      const session = await verifyWebAuthnLogin(assertion);
      clearAllLockoutStates();
      onSuccess(session);
    } catch (err) {
      if (!isWebAuthnCancelError(err)) {
        const msg = toFriendlyErrorMessage(
          err,
          "Login sidik jari gagal. Coba pakai Reset PIN via Email ya.",
        );
        setErrorMessage(msg);
      }
    } finally {
      loadingRef.current = false;
      setIsBiometricLoading(false);
    }
  }, [clearAllLockoutStates, onSuccess]);

  const applyDigits = useCallback((incomingDigits: string) => {
    if (loadingRef.current || shakingRef.current || lockedRef.current) return;
    const current = pinRef.current;
    if (current.length >= PIN_LENGTH) return;

    const cleanDigits = incomingDigits.replace(/\D/g, "");
    if (!cleanDigits) return;

    const nextPin = `${current}${cleanDigits}`.slice(0, PIN_LENGTH);
    if (nextPin === current) return;

    pinRef.current = nextPin;
    setPin(nextPin);
    setErrorMessage(null);
  }, []);

  const handleBackspace = useCallback(() => {
    if (loadingRef.current || shakingRef.current || lockedRef.current) return;
    if (pinRef.current.length === 0) return;

    const nextPin = pinRef.current.slice(0, -1);
    pinRef.current = nextPin;
    setPin(nextPin);
    setErrorMessage(null);
  }, []);

  useEffect(() => {
    let active = true;

    getAuthStatus()
      .then((status) => {
        if (!active) return;
        if (status.webauthnEnabled && browserSupportsWebAuthn()) {
          setWebauthnReady(true);
        }
        if (status.isHardLocked) {
          clearLockout();
          setIsHardLocked(true);
          setLockoutLevel(status.lockoutLevel || 4);
          setAttemptsBeforeHardLock(0);
        } else if (status.pinLocked) {
          setIsHardLocked(false);
          setLockoutLevel(status.lockoutLevel || 1);
          setAttemptsBeforeHardLock(
            typeof status.attemptsRemainingBeforeHardLock === "number"
              ? status.attemptsRemainingBeforeHardLock
              : null,
          );
          startLockoutFromServer({
            retryAt: status.lockedUntil ?? undefined,
            retryAfterSeconds: status.retryAfterSeconds,
          });
        } else {
          clearAllLockoutStates();
        }
      })
      .catch(() => {
        // Ignore status check errors on lock screen
      });

    return () => {
      active = false;
    };
  }, [clearAllLockoutStates, clearLockout, startLockoutFromServer]);

  useEffect(() => {
    const isInputFocused = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target.isContentEditable
      );
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isResetOpen || isInputFocused(event.target) || lockedRef.current) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        if (
          loadingRef.current ||
          shakingRef.current ||
          pinRef.current.length >= PIN_LENGTH
        ) {
          return;
        }
        applyDigits(event.key);
      } else if (event.key === "Backspace") {
        event.preventDefault();
        handleBackspace();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (pinRef.current.length === PIN_LENGTH && !loadingRef.current) {
          void handleSubmit(pinRef.current);
        }
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      if (isResetOpen || isInputFocused(event.target) || lockedRef.current) return;
      if (
        loadingRef.current ||
        shakingRef.current ||
        pinRef.current.length >= PIN_LENGTH
      ) {
        event.preventDefault();
        return;
      }
      const pasted = event.clipboardData?.getData("text") ?? "";
      const digitsOnly = pasted.replace(/\D/g, "").slice(0, PIN_LENGTH);
      if (!digitsOnly) return;
      event.preventDefault();
      applyDigits(digitsOnly);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
    };
  }, [applyDigits, handleBackspace, handleSubmit, isResetOpen]);

  const busy = isLoading || isBiometricLoading;
  const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const digitInputDisabled =
    busy || isShaking || isPinLocked || pin.length >= PIN_LENGTH;
  const canConfirm =
    pin.length === PIN_LENGTH && !busy && !isShaking && !isPinLocked;

  return (
    <div className="fixed inset-0 flex items-center justify-center overflow-y-auto bg-monetra-lightBg px-5 py-8 dark:bg-monetra-darkBg">
      <div className="animate-view-enter flex w-full max-w-[380px] flex-col items-center">
        <div className="mb-4 rounded-[26px] border border-monetra-lightBorder bg-monetra-lightCard p-1.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <MonetraLogo size={64} />
        </div>

        <h1 className="text-2xl font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
          Halo, Bos
        </h1>
        <p className="mt-1 text-center text-sm font-medium text-slate-600 dark:text-slate-400">
          Masukkan PIN{" "}
          <span className="font-bold text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
            Monetra
          </span>
        </p>

        {/* Hard Lockout (Level 4) Dedicated Recovery Panel */}
        {isHardLocked ? (
          <div className="mt-6 w-full space-y-3.5">
            <div
              role="alert"
              aria-live="assertive"
              className="rounded-3xl border border-rose-200 bg-monetra-lightCard p-5 text-center dark:border-rose-900/70 dark:bg-monetra-darkCard"
            >
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300">
                <ShieldAlert className="h-6 w-6" aria-hidden="true" />
              </div>
              <h2 className="mt-3 text-base font-bold text-slate-900 dark:text-slate-50">
                Login PIN Dibekukan Otomatis
              </h2>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                Demi keamanan akun, login dengan PIN dibekukan permanen karena
                terlalu banyak percobaan salah. Buka kembali akses lewat{" "}
                <strong className="text-slate-900 dark:text-slate-100">
                  Passkey
                </strong>{" "}
                atau{" "}
                <strong className="text-slate-900 dark:text-slate-100">
                  Reset PIN lewat Email OTP
                </strong>
                .
              </p>
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-center text-xs font-semibold text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
              >
                {errorMessage}
              </div>
            )}

            <div className="space-y-2.5">
              {webauthnReady && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBiometricLogin()}
                  className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt px-4 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-50 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
                >
                  {isBiometricLoading ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Fingerprint className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>Masuk dengan Passkey</span>
                </button>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setSuccessMessage(null);
                  setIsResetOpen(true);
                }}
                className={`flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl px-4 text-sm font-bold transition-colors active:scale-[0.98] disabled:opacity-50 ${
                  webauthnReady
                    ? "border border-monetra-lightBorder bg-monetra-lightCard text-slate-800 hover:bg-slate-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-100 dark:hover:bg-monetra-darkMuted"
                    : "bg-monetra-cobalt text-white hover:bg-monetra-cobaltStrong dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
                }`}
              >
                <Mail className="h-4 w-4" aria-hidden="true" />
                <span>Reset PIN lewat Email OTP</span>
              </button>
            </div>

            {successMessage && (
              <div
                role="status"
                className="rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-center text-xs font-semibold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
              >
                {successMessage}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* PIN Dots (strictly 6 bubbles inside clean Bento capsule) */}
            <div
              className={`mt-6 flex items-center justify-center gap-3.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-6 py-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard ${
                isShaking ? "animate-shake border-rose-300 dark:border-rose-800" : ""
              }`}
              aria-label={`PIN terisi ${pin.length} dari ${PIN_LENGTH} digit`}
            >
              {Array.from({ length: PIN_LENGTH }).map((_, index) => {
                const filled = index < pin.length;
                return (
                  <span
                    key={index}
                    className={`h-3.5 w-3.5 rounded-full transition-all duration-150 ${
                      filled
                        ? "scale-110 bg-monetra-cobalt dark:bg-monetra-cobaltDarkText"
                        : "border-2 border-slate-300 bg-transparent dark:border-slate-600"
                    }`}
                  />
                );
              })}
            </div>

            {/* Status / Lockout / Error */}
            <div className="mt-3.5 flex min-h-[28px] w-full items-center justify-center">
              {isLoading ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Memverifikasi PIN...
                </span>
              ) : isBiometricLoading ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Memverifikasi sidik jari...
                </span>
              ) : isPinLocked ? (
                <div
                  role="alert"
                  aria-live="polite"
                  className="flex w-full flex-col items-center justify-center gap-1 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-center text-xs font-semibold tabular-nums text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                >
                  <div className="flex items-center justify-center gap-2">
                    <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Login PIN terkunci sementara
                      {lockoutLevel > 0 ? ` (Level ${lockoutLevel})` : ""}. Coba lagi dalam{" "}
                      <strong className="font-bold">{lockoutCountdown.clockLabel}</strong>
                    </span>
                  </div>
                  {attemptsBeforeHardLock !== null && (
                    <span className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                      Sisa {attemptsBeforeHardLock} percobaan sebelum pembekuan permanen.
                    </span>
                  )}
                </div>
              ) : errorMessage ? (
                <span
                  role="alert"
                  className="text-center text-xs font-semibold text-rose-700 dark:text-rose-400"
                >
                  {errorMessage}
                </span>
              ) : null}
            </div>

            {/* Neo-Bank Bento Numpad */}
            <div
              aria-disabled={isPinLocked}
              className={`mt-4 grid w-full max-w-[300px] grid-cols-3 gap-2.5 transition-opacity ${
                isPinLocked ? "opacity-45" : ""
              }`}
            >
              {digits.map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={digitInputDisabled}
                  onClick={() => applyDigits(digit)}
                  className="flex h-[60px] w-full touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard text-xl font-bold tabular-nums text-slate-900 transition-all duration-100 hover:border-slate-300 hover:bg-monetra-lightMuted active:scale-[0.96] active:border-monetra-cobalt/40 active:bg-monetra-cobaltSoft disabled:cursor-not-allowed disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-50 dark:hover:border-slate-700 dark:hover:bg-monetra-darkMuted dark:active:bg-blue-950/50"
                >
                  {digit}
                </button>
              ))}

              <button
                type="button"
                disabled={busy || isShaking || isPinLocked || pin.length === 0}
                onClick={handleBackspace}
                aria-label="Hapus digit terakhir"
                className="flex h-[60px] w-full touch-manipulation items-center justify-center rounded-2xl border border-transparent text-slate-600 transition-all duration-100 hover:bg-slate-200/70 hover:text-slate-900 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-30 dark:text-slate-300 dark:hover:bg-monetra-darkMuted dark:hover:text-white"
              >
                <Delete className="h-5 w-5" aria-hidden="true" />
              </button>

              <button
                type="button"
                disabled={digitInputDisabled}
                onClick={() => applyDigits("0")}
                className="flex h-[60px] w-full touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard text-xl font-bold tabular-nums text-slate-900 transition-all duration-100 hover:border-slate-300 hover:bg-monetra-lightMuted active:scale-[0.96] active:border-monetra-cobalt/40 active:bg-monetra-cobaltSoft disabled:cursor-not-allowed disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-50 dark:hover:border-slate-700 dark:hover:bg-monetra-darkMuted dark:active:bg-blue-950/50"
              >
                0
              </button>

              <button
                type="button"
                disabled={!canConfirm}
                onClick={() => void handleSubmit(pin)}
                aria-label="Masuk"
                className={`flex h-[60px] w-full touch-manipulation items-center justify-center rounded-2xl transition-all duration-100 ${
                  canConfirm
                    ? "bg-monetra-cobalt text-white hover:bg-monetra-cobaltStrong active:scale-[0.95] dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
                    : "cursor-not-allowed border border-monetra-lightBorder bg-slate-200/70 text-slate-400 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-600"
                }`}
              >
                {isLoading ? (
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="h-5 w-5" strokeWidth={2.6} aria-hidden="true" />
                )}
              </button>
            </div>

            {/* Biometric Pill Button (always available as unlock path when enabled) */}
            {webauthnReady && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBiometricLogin()}
                className="animate-slide-up-fade mt-5 inline-flex min-h-[44px] touch-manipulation items-center gap-2 rounded-full border border-monetra-cobalt/25 bg-monetra-cobaltSoft px-5 py-2.5 text-xs font-bold text-monetra-cobaltStrong transition-all duration-150 hover:bg-blue-100 active:scale-[0.97] disabled:opacity-50 dark:border-blue-500/30 dark:bg-blue-950/50 dark:text-blue-300 dark:hover:bg-blue-950/80"
              >
                {isBiometricLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Fingerprint className="h-4 w-4" aria-hidden="true" />
                )}
                <span>Masuk dengan Sidik Jari</span>
              </button>
            )}

            {successMessage && (
              <div
                role="status"
                className="mt-4 w-full rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-center text-xs font-semibold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
              >
                {successMessage}
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSuccessMessage(null);
                setIsResetOpen(true);
              }}
              className="mt-3 inline-flex min-h-[44px] touch-manipulation items-center justify-center rounded-xl px-4 text-xs font-semibold text-slate-600 underline-offset-4 transition-colors hover:text-monetra-cobaltStrong hover:underline disabled:opacity-50 dark:text-slate-400 dark:hover:text-monetra-cobaltDarkText"
            >
              {isPinLocked ? "Lupa PIN? Reset via Email" : "Lupa PIN?"}
            </button>
          </>
        )}
      </div>

      {isResetOpen && (
        <ResetPinSheet
          onClose={() => setIsResetOpen(false)}
          onResetSuccess={() => {
            setIsResetOpen(false);
            clearAllLockoutStates();
            setPin("");
            pinRef.current = "";
            setErrorMessage(null);
            setSuccessMessage(
              "PIN baru berhasil disimpan dan kunci akun dibuka. Silakan masuk dengan PIN baru.",
            );
          }}
        />
      )}
    </div>
  );
}

function ResetPinSheet({
  onClose,
  onResetSuccess,
}: {
  onClose: () => void;
  onResetSuccess: () => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [maskedEmail, setMaskedEmail] = useState<string>("");
  const [otp, setOtp] = useState<string>("");
  const [verificationToken, setVerificationToken] = useState<string>("");
  const [newPin, setNewPin] = useState<string>("");
  const [confirmPin, setConfirmPin] = useState<string>("");
  const [showPins, setShowPins] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [isRateLimited, setIsRateLimited] = useState<boolean>(false);

  const handleCountdownExpire = useCallback(() => {
    setIsRateLimited(false);
    setSheetError(null);
  }, []);

  const countdown = useRealTimeCountdown(
    OTP_RETRY_STORAGE_KEYS.reset_pin,
    handleCountdownExpire,
  );

  const handleRequestOtp = async () => {
    if (isSubmitting || countdown.isActive) return;
    setIsSubmitting(true);
    setSheetError(null);
    setIsRateLimited(false);
    try {
      const res = await requestResetPinOtp();
      setMaskedEmail(res.maskedEmail);
      countdown.startFromServer({
        retryAt: res.retryAt,
        cooldownSeconds: res.cooldownSeconds || 60,
      });
      setOtp("");
      setVerificationToken("");
      setStep(2);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        countdown.startFromServer({
          retryAt: err.retryAt,
          retryAfterSeconds: err.retryAfterSeconds ?? 60,
        });
        setIsRateLimited(true);
        setSheetError(null);
      } else {
        setSheetError(
          toFriendlyErrorMessage(err, "Gagal mengirim kode verifikasi."),
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || otp.length !== 6) return;
    setIsSubmitting(true);
    setSheetError(null);
    try {
      const res = await verifyResetPinOtp(otp);
      setVerificationToken(res.verificationToken);
      setNewPin("");
      setConfirmPin("");
      setStep(3);
    } catch (err) {
      setSheetError(
        toFriendlyErrorMessage(err, "Kode verifikasi belum cocok."),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    if (!/^\d{6}$/.test(newPin) || !/^\d{6}$/.test(confirmPin)) {
      setSheetError("PIN baru harus tepat 6 angka.");
      return;
    }
    if (newPin !== confirmPin) {
      setSheetError("PIN tidak cocok.");
      return;
    }

    setIsSubmitting(true);
    setSheetError(null);
    try {
      await confirmResetPinOtp(verificationToken, newPin);
      onResetSuccess();
    } catch (err) {
      setSheetError(
        toFriendlyErrorMessage(err, "Gagal menyimpan PIN baru."),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const pinsMismatch =
    newPin.length === 6 && confirmPin.length === 6 && newPin !== confirmPin;
  const canSaveNewPin =
    newPin.length === 6 && confirmPin.length === 6 && newPin === confirmPin;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSubmitting, onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Reset PIN"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="safe-pb w-full max-w-[440px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-blue-300">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-50">
                Reset PIN
              </h2>
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Langkah {step} dari 3
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-monetra-darkMuted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* 3-Step Indicator */}
        <div className="mt-3.5 grid grid-cols-3 gap-1.5">
          {[1, 2, 3].map((s) => (
            <div
              key={s}
              className={`h-1.5 rounded-full transition-colors ${
                s <= step
                  ? "bg-monetra-cobalt dark:bg-monetra-cobaltDark"
                  : "bg-slate-200 dark:bg-monetra-darkMuted"
              }`}
            />
          ))}
        </div>

        {isRateLimited && countdown.isActive && (
          <div className="mt-3.5 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold tabular-nums text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            Terlalu sering minta kode. Coba lagi dalam {countdown.humanLabel}
          </div>
        )}

        {sheetError && (
          <div className="mt-3.5 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            {sheetError}
          </div>
        )}

        {step === 1 && (
          <div className="mt-4 space-y-4">
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              Kode verifikasi 6 angka akan dikirim ke email utama yang terdaftar
              di Monetra.
            </p>
            <button
              type="button"
              disabled={isSubmitting || countdown.isActive}
              onClick={() => void handleRequestOtp()}
              className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold tabular-nums text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
            >
              {isSubmitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Mail className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {countdown.isActive
                  ? `Tunggu ${countdown.humanLabel}`
                  : "Kirim Kode ke Email"}
              </span>
            </button>
          </div>
        )}

        {step === 2 && (
          <form onSubmit={handleVerifyOtp} className="mt-4 space-y-3.5">
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-xs dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              <span className="truncate text-slate-600 dark:text-slate-300">
                Dikirim ke{" "}
                <strong className="text-slate-900 dark:text-slate-100">
                  {maskedEmail}
                </strong>
              </span>
              <button
                type="button"
                disabled={countdown.isActive || isSubmitting}
                onClick={() => void handleRequestOtp()}
                className="shrink-0 font-bold tabular-nums text-monetra-cobaltStrong disabled:text-slate-400 dark:text-monetra-cobaltDarkText"
              >
                {countdown.isActive
                  ? `Tunggu ${countdown.humanLabel}`
                  : "Kirim Ulang"}
              </button>
            </div>

            <div>
              <label
                htmlFor="reset-otp-input"
                className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Masukkan 6 angka kode verifikasi dari emailmu
              </label>
              <input
                id="reset-otp-input"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="one-time-code"
                maxLength={6}
                disabled={isSubmitting}
                value={otp}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setOtp(digits);
                }}
                placeholder="000000"
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-center text-base font-bold tracking-[0.35em] tabular-nums text-slate-900 focus:border-monetra-cobalt dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
              />
            </div>

            <button
              type="submit"
              disabled={isSubmitting || otp.length !== 6}
              className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
            >
              {isSubmitting && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              <span>Verifikasi Kode</span>
            </button>
          </form>
        )}

        {step === 3 && (
          <form onSubmit={handleConfirmReset} className="mt-4 space-y-3.5">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Email terverifikasi</span>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="reset-new-pin"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                >
                  PIN Baru (6 digit)
                </label>
                <button
                  type="button"
                  onClick={() => setShowPins((s) => !s)}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                >
                  {showPins ? (
                    <>
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Sembunyikan</span>
                    </>
                  ) : (
                    <>
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Tampilkan</span>
                    </>
                  )}
                </button>
              </div>
              <input
                id="reset-new-pin"
                type={showPins ? "text" : "password"}
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="new-password"
                maxLength={6}
                disabled={isSubmitting}
                value={newPin}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setNewPin(digits);
                }}
                placeholder="••••••"
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm font-bold tracking-widest tabular-nums text-slate-900 focus:border-monetra-cobalt dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
              />
            </div>

            <div>
              <label
                htmlFor="reset-confirm-pin"
                className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Konfirmasi PIN Baru (6 digit)
              </label>
              <input
                id="reset-confirm-pin"
                type={showPins ? "text" : "password"}
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="new-password"
                maxLength={6}
                disabled={isSubmitting}
                value={confirmPin}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setConfirmPin(digits);
                }}
                placeholder="••••••"
                className="w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-sm font-bold tracking-widest tabular-nums text-slate-900 focus:border-monetra-cobalt dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-100 dark:focus:border-monetra-cobaltDarkText"
              />
              {pinsMismatch && (
                <p className="mt-1.5 text-xs font-semibold text-rose-700 dark:text-rose-400">
                  PIN tidak cocok
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={isSubmitting || !canSaveNewPin}
              className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-monetra-cobalt py-3 text-sm font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
            >
              {isSubmitting && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              <span>Simpan PIN Baru</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
