import type { BackupCounts, BackupSnapshot } from "../backupCrypto";
import type {
  CreateTransactionPayload,
  DashboardAnalyticsResponse,
  DashboardTrendMode,
  ManagedWalletItem,
  ManagedWalletType,
  PaymentAccount,
  UpdateTransactionPayload,
  WebDashboardResponse,
  WebTransactionCategory,
  WebTransactionsResponse,
  WebTransactionWallet,
} from "../../types/chat";
import { generateIdempotencyKey } from "../../utils/idempotency";
import {
  ApiError,
  authedRequest,
  clearSession,
  parseJsonSafe,
  safeFetch,
} from "./client";

const OBJECT_IDEMPOTENCY_KEYS = new WeakMap<object, string>();

function getOrCreateObjectIdempotencyKey(obj: object): string {
  const existing = OBJECT_IDEMPOTENCY_KEYS.get(obj);
  if (existing) return existing;
  const fresh = generateIdempotencyKey();
  OBJECT_IDEMPOTENCY_KEYS.set(obj, fresh);
  return fresh;
}

export async function fetchTransactions(
  token: string,
  params: {
    month: string;
    date?: string;
    scope?: "month" | "all";
    q?: string;
    walletId?: string;
    category?: string;
    type?: "all" | "income" | "expense" | "transfer" | "adjustment";
    limit?: number;
    offset?: number;
  },
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<WebTransactionsResponse> {
  const qs = new URLSearchParams();
  qs.set("month", params.month);
  if (params.date) qs.set("date", params.date);
  if (params.scope) qs.set("scope", params.scope);
  if (params.q?.trim()) qs.set("q", params.q.trim());
  if (params.walletId) qs.set("walletId", params.walletId);
  if (params.category) qs.set("category", params.category);
  if (params.type && params.type !== "all") qs.set("type", params.type);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.offset !== undefined) qs.set("offset", String(params.offset));

  return authedRequest<WebTransactionsResponse>(
    `/api/v1/web/transactions?${qs.toString()}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function fetchCategories(
  token: string,
  onUnauthorized: () => void,
): Promise<WebTransactionCategory[]> {
  const data = await authedRequest<{ categories: WebTransactionCategory[] }>(
    "/api/v1/web/categories",
    token,
    { method: "GET" },
    onUnauthorized,
  );
  return Array.isArray(data.categories) ? data.categories : [];
}

export async function createManualTransaction(
  token: string,
  payload: CreateTransactionPayload,
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<{ transaction: Record<string, unknown> }> {
  return authedRequest<{ transaction: Record<string, unknown> }>(
    "/api/v1/web/transactions",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
    idempotencyKey ? { idempotencyKey } : undefined,
  );
}

export async function fetchManagedWallets(
  token: string,
  onUnauthorized: () => void,
  includeArchived: boolean = true,
  signal?: AbortSignal,
): Promise<{ wallets: ManagedWalletItem[]; defaultWalletId: string | null }> {
  const qs = new URLSearchParams({
    includeArchived: includeArchived ? "true" : "false",
  });
  return authedRequest<{
    wallets: ManagedWalletItem[];
    defaultWalletId: string | null;
  }>(
    `/api/v1/web/wallets?${qs.toString()}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function createWallet(
  token: string,
  payload: {
    name: string;
    initialBalance?: number;
    type?: ManagedWalletType;
    isEmergencyFund?: boolean;
  },
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<{ wallet: ManagedWalletItem }> {
  const resolvedKey =
    idempotencyKey ?? getOrCreateObjectIdempotencyKey(payload);
  return authedRequest<{ wallet: ManagedWalletItem }>(
    "/api/v1/web/wallets",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
    { idempotencyKey: resolvedKey },
  );
}

export async function updateWallet(
  token: string,
  walletId: string,
  payload: { name?: string; isArchived?: boolean; isEmergencyFund?: boolean },
  onUnauthorized: () => void,
): Promise<{ wallet: ManagedWalletItem }> {
  return authedRequest<{ wallet: ManagedWalletItem }>(
    `/api/v1/web/wallets/${encodeURIComponent(walletId)}`,
    token,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function setDefaultWallet(
  token: string,
  walletId: string,
  onUnauthorized: () => void,
): Promise<{ defaultWalletId: string }> {
  return authedRequest<{ defaultWalletId: string }>(
    `/api/v1/web/wallets/${encodeURIComponent(walletId)}/set-default`,
    token,
    { method: "POST" },
    onUnauthorized,
  );
}

export async function updateTransaction(
  token: string,
  txId: string,
  payload: UpdateTransactionPayload,
  onUnauthorized: () => void,
): Promise<{
  transaction: Record<string, unknown>;
  updatedWallets: WebTransactionWallet[];
}> {
  return authedRequest(
    `/api/v1/web/transactions/${encodeURIComponent(txId)}`,
    token,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function deleteTransaction(
  token: string,
  txId: string,
  onUnauthorized: () => void,
): Promise<{
  deletedId: string | null;
  updatedWallets: WebTransactionWallet[];
}> {
  return authedRequest(
    `/api/v1/web/transactions/${encodeURIComponent(txId)}`,
    token,
    { method: "DELETE" },
    onUnauthorized,
  );
}

export async function fetchDashboard(
  token: string,
  month: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<WebDashboardResponse> {
  const qs = new URLSearchParams({ month });
  return authedRequest<WebDashboardResponse>(
    `/api/v1/web/dashboard?${qs.toString()}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function fetchDashboardAnalytics(
  token: string,
  params: {
    month: string;
    trendMode: DashboardTrendMode;
  },
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<DashboardAnalyticsResponse> {
  const qs = new URLSearchParams({
    month: params.month,
    trendMode: params.trendMode,
  });
  return authedRequest<DashboardAnalyticsResponse>(
    `/api/v1/web/dashboard/analytics?${qs.toString()}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function updateEmergencyFundTarget(
  token: string,
  targetMonths: number,
  onUnauthorized: () => void,
): Promise<{ ok: boolean; targetMonths: number }> {
  return authedRequest<{ ok: boolean; targetMonths: number }>(
    "/api/v1/web/dashboard/emergency-fund-target",
    token,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetMonths }),
    },
    onUnauthorized,
  );
}

export async function upsertBudget(
  token: string,
  category: string,
  monthlyLimit: number,
  onUnauthorized: () => void,
): Promise<{
  budget: { id: string; category: string; monthlyLimit: number };
}> {
  return authedRequest(
    "/api/v1/web/budgets",
    token,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category, monthlyLimit }),
    },
    onUnauthorized,
  );
}

export async function deleteBudget(
  token: string,
  budgetId: string,
  onUnauthorized: () => void,
): Promise<{ deletedId: string }> {
  return authedRequest(
    `/api/v1/web/budgets/${encodeURIComponent(budgetId)}`,
    token,
    { method: "DELETE" },
    onUnauthorized,
  );
}

export async function downloadCsvReport(
  token: string,
  params: {
    scope: "monthly" | "yearly" | "custom" | "all";
    period?: string;
    from?: string;
    to?: string;
    delimiter: "comma" | "semicolon";
  },
  onUnauthorized: () => void,
): Promise<{ count: number; fileName: string }> {
  const qs = new URLSearchParams({
    scope: params.scope,
    delimiter: params.delimiter,
  });
  if (params.period) qs.set("period", params.period);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);

  const response = await safeFetch(`/api/v1/web/export/csv?${qs.toString()}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (response.status === 401) {
    clearSession();
    onUnauthorized();
    throw new ApiError("Sesi berakhir. Masukkan PIN lagi ya, Bos.", 401);
  }

  if (!response.ok) {
    const errJson = await parseJsonSafe<{ error?: string }>(response);
    const msg =
      response.status >= 500
        ? "Ada gangguan sebentar saat menyiapkan laporan CSV."
        : errJson?.error || "Gagal mengunduh laporan CSV.";
    throw new ApiError(msg, response.status);
  }

  const blob = await response.blob();
  const countHeader = response.headers.get("X-Export-Count");
  const count = countHeader ? Number.parseInt(countHeader, 10) || 0 : 0;
  const labelPeriod =
    params.scope === "custom" && params.from && params.to
      ? `${params.from}_sd_${params.to}`
      : params.scope === "all"
        ? "Semua_Riwayat"
        : params.period || "Laporan";
  const fileName = `Monetra_Laporan_${labelPeriod}.csv`;

  triggerBlobDownload(blob, fileName);

  return { count, fileName };
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = fileName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    // Delay revoke slightly so mobile browsers (iOS Safari / Android Chrome) finish reading the blob
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }
}

export type FinancialReportPeriodParams =
  | { mode: "month"; month: string }
  | { mode: "custom"; from: string; to: string }
  | { mode: "all" };

export async function fetchFinancialReportSnapshot(
  token: string,
  params: FinancialReportPeriodParams,
  onUnauthorized: () => void,
): Promise<import("../excelReportBuilder").FinancialReportSnapshot> {
  const qs = new URLSearchParams();
  if (params.mode === "month") {
    qs.set("month", params.month);
  } else if (params.mode === "custom") {
    qs.set("from", params.from);
    qs.set("to", params.to);
  } else {
    qs.set("scope", "all");
  }

  return authedRequest<
    import("../excelReportBuilder").FinancialReportSnapshot
  >(
    `/api/v1/web/export/report?${qs.toString()}`,
    token,
    { method: "GET" },
    onUnauthorized,
  );
}

export async function fetchPaymentAccounts(
  token: string,
  onUnauthorized: () => void,
): Promise<PaymentAccount[]> {
  const data = await authedRequest<{ accounts: PaymentAccount[] }>(
    "/api/v1/web/payment-accounts",
    token,
    { method: "GET" },
    onUnauthorized,
  );
  return Array.isArray(data.accounts) ? data.accounts : [];
}

export async function savePaymentAccounts(
  token: string,
  accounts: PaymentAccount[],
  onUnauthorized: () => void,
): Promise<PaymentAccount[]> {
  const data = await authedRequest<{ accounts: PaymentAccount[] }>(
    "/api/v1/web/payment-accounts",
    token,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accounts }),
    },
    onUnauthorized,
  );
  return Array.isArray(data.accounts) ? data.accounts : [];
}

export interface BackupValidateResponse {
  valid: true;
  schemaVersion: 1;
  exportedAt: string;
  backupCounts: BackupCounts;
  currentCounts: BackupCounts;
  warnings: string[];
}

export interface BackupRestoreResponse {
  restored: true;
  restoredAt: string;
  restoredCounts: BackupCounts;
}

async function stepUpBackupRequest<T>(
  url: string,
  token: string,
  body: unknown,
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<T> {
  const response = await safeFetch(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    },
    { timeoutMs: 45_000 },
  );

  const data = await parseJsonSafe<
    T & {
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
    }
  >(response);

  if (response.status === 401) {
    if (data?.code === "INVALID_PIN") {
      throw new ApiError(
        data.message || data.error || "PIN salah. Coba periksa kembali PIN kamu.",
        401,
        {
          code: "INVALID_PIN",
          remainingAttempts: data.remainingAttempts ?? data.attemptsUntilNextLockout,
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
      response.status >= 500
        ? "Ada gangguan sebentar, coba lagi ya."
        : humanMessage || "Permintaan backup tidak dapat diproses.";

    throw new ApiError(message, response.status, {
      code: resolvedCode,
      isHardLocked:
        Boolean(data?.isHardLocked) || resolvedCode === "PIN_HARD_LOCKED",
      lockoutLevel:
        typeof data?.lockoutLevel === "number" ? data.lockoutLevel : undefined,
      retryAfterSeconds,
      lockedUntil: data?.lockedUntil,
      remainingAttempts: data?.remainingAttempts ?? data?.attemptsUntilNextLockout,
      attemptsUntilNextLockout:
        data?.attemptsUntilNextLockout ?? data?.remainingAttempts,
      attemptsRemainingBeforeHardLock: data?.attemptsRemainingBeforeHardLock,
      maxAttempts: data?.maxAttempts,
      recoveryMethods: Array.isArray(data?.recoveryMethods)
        ? data.recoveryMethods
        : undefined,
    });
  }

  if (!data) {
    throw new ApiError("Respons server tidak valid.", response.status);
  }

  return data;
}

export async function exportBackupSnapshot(
  token: string,
  pin: string,
  onUnauthorized: () => void,
): Promise<{ snapshot: BackupSnapshot }> {
  return stepUpBackupRequest<{ snapshot: BackupSnapshot }>(
    "/api/v1/web/backup/export",
    token,
    { pin },
    onUnauthorized,
  );
}

export async function validateBackupSnapshot(
  token: string,
  snapshot: BackupSnapshot,
  onUnauthorized: () => void,
): Promise<BackupValidateResponse> {
  return stepUpBackupRequest<BackupValidateResponse>(
    "/api/v1/web/backup/validate",
    token,
    { snapshot },
    onUnauthorized,
  );
}

export async function restoreBackupSnapshot(
  token: string,
  payload: {
    pin: string;
    confirmationText: string;
    snapshot: BackupSnapshot;
  },
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<BackupRestoreResponse> {
  const resolvedKey =
    idempotencyKey ?? getOrCreateObjectIdempotencyKey(payload.snapshot);
  return stepUpBackupRequest<BackupRestoreResponse>(
    "/api/v1/web/backup/restore",
    token,
    payload,
    onUnauthorized,
    resolvedKey,
  );
}
