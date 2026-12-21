import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import type { AuthSession } from "../../types/chat";
import {
  ApiError,
  authedRequest,
  clearSession,
  parseJsonSafe,
  safeFetch,
  saveSession,
} from "./client";

export interface WebAuthnStatus {
  enabled: boolean;
  count: number;
}

export interface AuthStatusResponse {
  webauthnEnabled: boolean;
  webauthnCount: number;
  pinLocked: boolean;
  isHardLocked?: boolean;
  lockoutLevel?: number;
  lockedUntil: string | null;
  retryAfterSeconds: number;
  attemptsRemainingBeforeHardLock?: number;
  recoveryMethods?: string[];
}

export interface PinOtpRequestResponse {
  ok: true;
  maskedEmail: string;
  expiresInSeconds: number;
  cooldownSeconds: number;
  retryAt?: string;
}

export interface PinOtpVerifyResponse {
  ok: true;
  verificationToken: string;
  expiresInSeconds: number;
}

export interface SecurityStatusResponse {
  maskedEmail: string | null;
  emailConfigured: boolean;
  hasCustomPin: boolean;
  webauthnEnabled: boolean;
  webauthnCount: number;
}

export async function getAuthStatus(): Promise<AuthStatusResponse> {
  const response = await safeFetch("/api/v1/auth/status", {
    method: "GET",
  });
  const data = await parseJsonSafe<AuthStatusResponse & { error?: string }>(
    response,
  );
  if (!response.ok || !data) {
    throw new ApiError(
      data?.error || "Gagal memeriksa status login.",
      response.status,
    );
  }
  return {
    webauthnEnabled: Boolean(data.webauthnEnabled),
    webauthnCount: Number(data.webauthnCount) || 0,
    pinLocked: Boolean(data.pinLocked),
    isHardLocked: Boolean(data.isHardLocked),
    lockoutLevel:
      typeof data.lockoutLevel === "number" ? data.lockoutLevel : 0,
    lockedUntil: typeof data.lockedUntil === "string" ? data.lockedUntil : null,
    retryAfterSeconds: Math.max(0, Number(data.retryAfterSeconds) || 0),
    attemptsRemainingBeforeHardLock:
      typeof data.attemptsRemainingBeforeHardLock === "number"
        ? data.attemptsRemainingBeforeHardLock
        : undefined,
    recoveryMethods: Array.isArray(data.recoveryMethods)
      ? data.recoveryMethods
      : undefined,
  };
}

export async function loginWithPin(pin: string): Promise<AuthSession> {
  const response = await safeFetch("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin }),
  });

  const data = await parseJsonSafe<
    AuthSession & {
      error?: string;
      message?: string;
      code?: string;
      isHardLocked?: boolean;
      lockoutLevel?: number;
      retryAfterSeconds?: number;
      retryAt?: string;
      lockedUntil?: string;
      remainingAttempts?: number;
      attemptsUntilNextLockout?: number;
      attemptsRemainingBeforeHardLock?: number;
      maxAttempts?: number;
      recoveryMethods?: string[];
    }
  >(response);
  if (!response.ok || !data?.token || !data?.expiresAt) {
    const headerRetryAfter = Number.parseInt(
      response.headers.get("Retry-After") ?? "",
      10,
    );
    const retryAfterSeconds =
      typeof data?.retryAfterSeconds === "number"
        ? data.retryAfterSeconds
        : Number.isFinite(headerRetryAfter) && headerRetryAfter > 0
          ? headerRetryAfter
          : undefined;
    const resolvedCode =
      data?.code ??
      (data?.error === "PIN_LOCKED" || data?.error === "PIN_HARD_LOCKED"
        ? data.error
        : undefined);
    const humanMessage =
      typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message.trim()
        : typeof data?.error === "string" && data.error.trim().length > 0
          ? data.error.trim()
          : "";
    const isStructured503 = response.status === 503 && humanMessage.length > 0;
    const msg = isStructured503
      ? humanMessage
      : response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : humanMessage || "PIN salah, Bos. Coba lagi ya.";
    throw new ApiError(msg, response.status, {
      code: resolvedCode,
      isHardLocked:
        Boolean(data?.isHardLocked) || resolvedCode === "PIN_HARD_LOCKED",
      lockoutLevel:
        typeof data?.lockoutLevel === "number" ? data.lockoutLevel : undefined,
      retryAfterSeconds,
      retryAt: data?.retryAt ?? data?.lockedUntil,
      lockedUntil: data?.lockedUntil,
      remainingAttempts:
        data?.remainingAttempts ?? data?.attemptsUntilNextLockout,
      attemptsUntilNextLockout:
        data?.attemptsUntilNextLockout ?? data?.remainingAttempts,
      attemptsRemainingBeforeHardLock: data?.attemptsRemainingBeforeHardLock,
      maxAttempts: data?.maxAttempts,
      recoveryMethods: Array.isArray(data?.recoveryMethods)
        ? data.recoveryMethods
        : undefined,
    });
  }

  const session: AuthSession = {
    token: data.token,
    expiresAt: data.expiresAt,
  };
  saveSession(session);
  return session;
}

export async function getWebAuthnStatus(): Promise<WebAuthnStatus> {
  const response = await safeFetch("/api/v1/auth/webauthn/status", {
    method: "GET",
  });
  const data = await parseJsonSafe<WebAuthnStatus & { error?: string }>(
    response,
  );
  if (!response.ok || !data) {
    throw new ApiError(
      data?.error || "Gagal memeriksa status sidik jari.",
      response.status,
    );
  }
  return { enabled: Boolean(data.enabled), count: Number(data.count) || 0 };
}

export async function getWebAuthnLoginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const response = await safeFetch("/api/v1/auth/webauthn/login/options", {
    method: "POST",
  });
  const data = await parseJsonSafe<
    PublicKeyCredentialRequestOptionsJSON & { error?: string }
  >(response);
  if (!response.ok || !data?.challenge) {
    throw new ApiError(
      data?.error || "Gagal memulai login sidik jari.",
      response.status,
    );
  }
  return data;
}

export async function verifyWebAuthnLogin(
  assertionResponse: AuthenticationResponseJSON,
): Promise<AuthSession> {
  const response = await safeFetch("/api/v1/auth/webauthn/login/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response: assertionResponse }),
  });
  const data = await parseJsonSafe<AuthSession & { error?: string }>(response);
  if (!response.ok || !data?.token || !data?.expiresAt) {
    throw new ApiError(
      data?.error || "Login sidik jari gagal. Coba pakai PIN ya.",
      response.status,
    );
  }
  const session: AuthSession = {
    token: data.token,
    expiresAt: data.expiresAt,
  };
  saveSession(session);
  return session;
}

export async function getWebAuthnRegisterOptions(
  token: string,
  onUnauthorized: () => void,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return authedRequest<PublicKeyCredentialCreationOptionsJSON>(
    "/api/v1/auth/webauthn/register/options",
    token,
    { method: "POST" },
    onUnauthorized,
  );
}

export async function verifyWebAuthnRegister(
  token: string,
  registrationResponse: RegistrationResponseJSON,
  deviceName: string | undefined,
  onUnauthorized: () => void,
): Promise<{ verified: true; credentialId: string }> {
  return authedRequest<{ verified: true; credentialId: string }>(
    "/api/v1/auth/webauthn/register/verify",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        response: registrationResponse,
        deviceName,
      }),
    },
    onUnauthorized,
  );
}

export async function deleteWebAuthnCredentials(
  token: string,
  onUnauthorized: () => void,
): Promise<{ deleted: true }> {
  return authedRequest<{ deleted: true }>(
    "/api/v1/auth/webauthn/credentials",
    token,
    { method: "DELETE" },
    onUnauthorized,
  );
}

export async function requestResetPinOtp(): Promise<PinOtpRequestResponse> {
  const response = await safeFetch("/api/v1/auth/pin/reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  const data = await parseJsonSafe<
    PinOtpRequestResponse & {
      error?: string;
      code?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
    }
  >(response);
  if (!response.ok || !data) {
    const msg =
      response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : data?.error || "Gagal mengirim kode verifikasi.";
    throw new ApiError(msg, response.status, {
      code: data?.code,
      retryAfterSeconds: data?.retryAfterSeconds,
      retryAt: data?.retryAt,
    });
  }
  return data;
}

export async function verifyResetPinOtp(
  otp: string,
): Promise<PinOtpVerifyResponse> {
  const response = await safeFetch("/api/v1/auth/pin/reset/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ otp }),
  });
  const data = await parseJsonSafe<
    PinOtpVerifyResponse & {
      error?: string;
      code?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
      remainingAttempts?: number;
    }
  >(response);
  if (!response.ok || !data) {
    const msg =
      response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : data?.error || "Kode verifikasi belum cocok.";
    throw new ApiError(msg, response.status, {
      code: data?.code,
      retryAfterSeconds: data?.retryAfterSeconds,
      retryAt: data?.retryAt,
      remainingAttempts: data?.remainingAttempts,
    });
  }
  return data;
}

export async function confirmResetPinOtp(
  verificationToken: string,
  newPin: string,
): Promise<{ ok: true }> {
  const response = await safeFetch("/api/v1/auth/pin/reset/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verificationToken, newPin }),
  });
  const data = await parseJsonSafe<
    { ok: true } & {
      error?: string;
      code?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
      remainingAttempts?: number;
    }
  >(response);
  if (!response.ok || !data) {
    const msg =
      response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : data?.error || "Gagal menyimpan PIN baru.";
    throw new ApiError(msg, response.status, {
      code: data?.code,
      retryAfterSeconds: data?.retryAfterSeconds,
      retryAt: data?.retryAt,
      remainingAttempts: data?.remainingAttempts,
    });
  }
  return data;
}

export async function requestChangePinOtp(
  token: string,
  onUnauthorized: () => void,
): Promise<PinOtpRequestResponse> {
  return authedRequest<PinOtpRequestResponse>(
    "/api/v1/auth/pin/change/request",
    token,
    { method: "POST" },
    onUnauthorized,
  );
}

export async function verifyChangePinOtp(
  token: string,
  otp: string,
  onUnauthorized: () => void,
): Promise<PinOtpVerifyResponse> {
  return authedRequest<PinOtpVerifyResponse>(
    "/api/v1/auth/pin/change/verify",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ otp }),
    },
    onUnauthorized,
  );
}

export async function confirmChangePinOtp(
  token: string,
  verificationToken: string,
  newPin: string,
  onUnauthorized: () => void,
): Promise<{ ok: true; token: string; expiresAt: string }> {
  const res = await authedRequest<{
    ok: true;
    token: string;
    expiresAt: string;
  }>(
    "/api/v1/auth/pin/change/confirm",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verificationToken, newPin }),
    },
    onUnauthorized,
  );
  saveSession({ token: res.token, expiresAt: res.expiresAt });
  return res;
}

export async function fetchSecurityStatus(
  token: string,
  onUnauthorized: () => void,
): Promise<SecurityStatusResponse> {
  return authedRequest<SecurityStatusResponse>(
    "/api/v1/auth/security/status",
    token,
    { method: "GET" },
    onUnauthorized,
  );
}

export async function requestChangeEmailOldOtp(
  token: string,
  onUnauthorized: () => void,
): Promise<PinOtpRequestResponse> {
  return authedRequest<PinOtpRequestResponse>(
    "/api/v1/auth/email/change/request-old",
    token,
    { method: "POST" },
    onUnauthorized,
  );
}

export async function verifyChangeEmailOldOtp(
  token: string,
  otp: string,
  onUnauthorized: () => void,
): Promise<PinOtpVerifyResponse> {
  return authedRequest<PinOtpVerifyResponse>(
    "/api/v1/auth/email/change/verify-old",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ otp }),
    },
    onUnauthorized,
  );
}

export async function requestChangeEmailNewOtp(
  token: string,
  verificationToken: string,
  newEmail: string,
  onUnauthorized: () => void,
): Promise<PinOtpRequestResponse> {
  return authedRequest<PinOtpRequestResponse>(
    "/api/v1/auth/email/change/request-new",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verificationToken, newEmail }),
    },
    onUnauthorized,
  );
}

export async function confirmChangeEmailNewOtp(
  token: string,
  verificationToken: string,
  newEmail: string,
  otp: string,
  onUnauthorized: () => void,
): Promise<{ ok: true; maskedEmail: string }> {
  return authedRequest<{ ok: true; maskedEmail: string }>(
    "/api/v1/auth/email/change/confirm-new",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verificationToken, newEmail, otp }),
    },
    onUnauthorized,
  );
}

export async function logoutAllDevices(
  token: string,
  payload:
    | { pin: string }
    | { webauthnResponse: AuthenticationResponseJSON },
  onUnauthorized: () => void,
): Promise<{ ok: true; revokedAll: true; tokenVersion: number }> {
  const response = await safeFetch("/api/v1/auth/logout-all", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await parseJsonSafe<{
    ok?: boolean;
    revokedAll?: boolean;
    tokenVersion?: number;
    error?: string;
    message?: string;
    code?: string;
    isHardLocked?: boolean;
    lockoutLevel?: number;
    retryAfterSeconds?: number;
    lockedUntil?: string;
    remainingAttempts?: number;
    attemptsUntilNextLockout?: number;
    attemptsRemainingBeforeHardLock?: number;
    maxAttempts?: number;
    recoveryMethods?: string[];
  }>(response);

  // Distinguish step-up verification failure (keep current session alive)
  // from expired/revoked Bearer token (clear session & trigger onUnauthorized).
  if (response.status === 401) {
    if (data?.code === "INVALID_PIN" || data?.code === "STEP_UP_FAILED") {
      throw new ApiError(
        data.message || data.error || "Verifikasi belum berhasil. Coba lagi ya.",
        401,
        {
          code: data.code,
          remainingAttempts:
            data.remainingAttempts ?? data.attemptsUntilNextLockout,
          attemptsUntilNextLockout:
            data.attemptsUntilNextLockout ?? data.remainingAttempts,
          attemptsRemainingBeforeHardLock: data.attemptsRemainingBeforeHardLock,
          maxAttempts: data.maxAttempts,
        },
      );
    }
    clearSession();
    onUnauthorized();
    throw new ApiError("Sesi berakhir. Masukkan PIN lagi ya, Bos.", 401);
  }

  if (!response.ok || data?.ok !== true) {
    const headerRetryAfter = Number.parseInt(
      response.headers.get("Retry-After") ?? "",
      10,
    );
    const retryAfterSeconds =
      typeof data?.retryAfterSeconds === "number"
        ? data.retryAfterSeconds
        : Number.isFinite(headerRetryAfter) && headerRetryAfter > 0
          ? headerRetryAfter
          : undefined;
    const resolvedCode =
      data?.code ??
      (data?.error === "PIN_LOCKED" || data?.error === "PIN_HARD_LOCKED"
        ? data.error
        : undefined);
    const humanMessage =
      typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message.trim()
        : typeof data?.error === "string" && data.error.trim().length > 0
          ? data.error.trim()
          : "";
    const message =
      response.status === 503 && humanMessage
        ? humanMessage
        : response.status >= 500
          ? "Ada gangguan sebentar, coba lagi ya."
          : humanMessage || "Gagal keluar dari semua perangkat.";

    throw new ApiError(message, response.status, {
      code: resolvedCode,
      isHardLocked:
        Boolean(data?.isHardLocked) || resolvedCode === "PIN_HARD_LOCKED",
      lockoutLevel:
        typeof data?.lockoutLevel === "number" ? data.lockoutLevel : undefined,
      retryAfterSeconds,
      lockedUntil: data?.lockedUntil,
      remainingAttempts:
        data?.remainingAttempts ?? data?.attemptsUntilNextLockout,
      attemptsUntilNextLockout:
        data?.attemptsUntilNextLockout ?? data?.remainingAttempts,
      attemptsRemainingBeforeHardLock: data?.attemptsRemainingBeforeHardLock,
      maxAttempts: data?.maxAttempts,
      recoveryMethods: Array.isArray(data?.recoveryMethods)
        ? data.recoveryMethods
        : undefined,
    });
  }

  return {
    ok: true,
    revokedAll: true,
    tokenVersion: Number(data.tokenVersion) || 1,
  };
}
