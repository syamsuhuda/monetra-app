import type {
  AuthSession,
  DuplicateReceiptInfo,
  ExistingDuplicateTransactionInfo,
} from "../../types/chat";

const AUTH_STORAGE_KEY = "monetra_auth_session";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;
  readonly retryAt?: string;
  readonly lockedUntil?: string;
  readonly isHardLocked?: boolean;
  readonly lockoutLevel?: number;
  readonly remainingAttempts?: number;
  readonly attemptsUntilNextLockout?: number;
  readonly attemptsRemainingBeforeHardLock?: number;
  readonly maxAttempts?: number;
  readonly recoveryMethods?: string[];
  readonly duplicateOf?: DuplicateReceiptInfo;
  readonly existingTransaction?: ExistingDuplicateTransactionInfo;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    meta?: {
      code?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
      lockedUntil?: string;
      isHardLocked?: boolean;
      lockoutLevel?: number;
      remainingAttempts?: number;
      attemptsUntilNextLockout?: number;
      attemptsRemainingBeforeHardLock?: number;
      maxAttempts?: number;
      recoveryMethods?: string[];
      duplicateOf?: DuplicateReceiptInfo;
      existingTransaction?: ExistingDuplicateTransactionInfo;
      details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = meta?.code;
    this.retryAfterSeconds = meta?.retryAfterSeconds;
    this.retryAt = meta?.retryAt;
    this.lockedUntil = meta?.lockedUntil;
    this.isHardLocked = meta?.isHardLocked;
    this.lockoutLevel = meta?.lockoutLevel;
    this.remainingAttempts = meta?.remainingAttempts;
    this.attemptsUntilNextLockout = meta?.attemptsUntilNextLockout;
    this.attemptsRemainingBeforeHardLock = meta?.attemptsRemainingBeforeHardLock;
    this.maxAttempts = meta?.maxAttempts;
    this.recoveryMethods = meta?.recoveryMethods;
    this.duplicateOf = meta?.duplicateOf;
    this.existingTransaction = meta?.existingTransaction;
    this.details = meta?.details;
  }
}

export function getStoredSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthSession>;
    if (!parsed.token || !parsed.expiresAt) return null;
    const expiresMs = Date.parse(parsed.expiresAt);
    if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

export function saveSession(session: AuthSession): void {
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  localStorage.removeItem(AUTH_STORAGE_KEY);
}

export async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function toFriendlyErrorMessage(
  err: unknown,
  fallback: string = "Ada gangguan sebentar, coba lagi ya.",
): string {
  if (err instanceof ApiError) {
    if (err.status === 503 && err.message.trim().length > 0) {
      return err.message.trim();
    }
    if (err.status >= 500) {
      return "Ada gangguan sebentar, coba lagi ya.";
    }
    const msg = err.message.trim();
    if (!msg || /internal server error|unexpected token|json/i.test(msg)) {
      return fallback;
    }
    return msg;
  }
  if (
    err instanceof TypeError ||
    (err instanceof Error &&
      /failed to fetch|networkerror|load failed|network request failed/i.test(
        err.message,
      ))
  ) {
    return "Koneksi internet sedang tidak stabil.";
  }
  if (err instanceof Error) {
    const msg = err.message.trim();
    if (!msg || /internal server error|failed to fetch|unexpected/i.test(msg)) {
      return fallback;
    }
    return msg;
  }
  return fallback;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const AI_FETCH_TIMEOUT_MS = 45_000;
export const FETCH_TIMEOUT_ERROR_MESSAGE =
  "Koneksi terlalu lama (timeout). Cek sinyal lalu coba lagi.";

export function resolveDefaultTimeoutMs(url: string): number {
  const pathOnly = url.split(/[?#]/)[0];
  if (/\/api\/v1\/web\/(?:chat|receipt)$/.test(pathOnly)) {
    return AI_FETCH_TIMEOUT_MS;
  }
  return DEFAULT_FETCH_TIMEOUT_MS;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

export async function safeFetch(
  url: string,
  init: RequestInit,
  options?: { timeoutMs?: number },
): Promise<Response> {
  const externalSignal = init.signal ?? undefined;
  if (externalSignal?.aborted) {
    throw createAbortError(externalSignal.reason);
  }

  const timeoutMs = options?.timeoutMs ?? resolveDefaultTimeoutMs(url);
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let timerId: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timerId = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError(FETCH_TIMEOUT_ERROR_MESSAGE, 0, {
        code: "REQUEST_TIMEOUT",
      });
    }
    if (
      externalSignal?.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      throw err instanceof Error ? err : createAbortError(externalSignal?.reason);
    }
    throw new ApiError("Koneksi internet sedang tidak stabil.", 0);
  } finally {
    if (timerId !== undefined) {
      globalThis.clearTimeout(timerId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function authedRequest<T>(
  url: string,
  token: string,
  init: RequestInit,
  onUnauthorized: () => void,
  options?: { idempotencyKey?: string; timeoutMs?: number },
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (options?.idempotencyKey && options.idempotencyKey.trim()) {
    headers.set("Idempotency-Key", options.idempotencyKey.trim());
  }

  const response = await safeFetch(
    url,
    {
      ...init,
      headers,
    },
    options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
  );

  if (response.status === 401) {
    clearSession();
    onUnauthorized();
    throw new ApiError("Sesi berakhir. Masukkan PIN lagi ya, Bos.", 401);
  }

  const data = await parseJsonSafe<
    T & {
      error?: string;
      code?: string;
      retryAfterSeconds?: number;
      retryAt?: string;
      duplicateOf?: DuplicateReceiptInfo;
      existingTransaction?: ExistingDuplicateTransactionInfo;
      details?: Record<string, unknown>;
    }
  >(response);
  if (!response.ok) {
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
    const isStructured503 =
      response.status === 503 &&
      typeof data?.error === "string" &&
      data.error.trim().length > 0;
    const serverMessage = isStructured503
      ? data.error!.trim()
      : response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : data?.error || "Ada gangguan sebentar, coba lagi ya.";
    throw new ApiError(serverMessage, response.status, {
      code: data?.code,
      retryAfterSeconds,
      retryAt: data?.retryAt,
      duplicateOf: data?.duplicateOf,
      existingTransaction: data?.existingTransaction,
      details: data?.details,
    });
  }

  if (!data) {
    throw new ApiError("Ada gangguan sebentar, coba lagi ya.", response.status);
  }

  return data;
}

export interface SyncStateResponse {
  financeVersion: string;
  chatVersion: string;
  settingsVersion: string;
}

export async function fetchSyncState(
  token: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<SyncStateResponse> {
  return authedRequest<SyncStateResponse>(
    "/api/v1/web/sync-state",
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}
