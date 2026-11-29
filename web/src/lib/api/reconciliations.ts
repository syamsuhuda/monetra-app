import type {
  ExecuteReconciliationPayload,
  ExecuteReconciliationResult,
  LedgerHealthResponse,
  ReconciliationHistoryItem,
  ReconciliationOverviewResponse,
  RepairBalanceCacheResult,
} from "../../types/chat";
import { authedRequest } from "./client";

export async function fetchReconciliationOverview(
  token: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<ReconciliationOverviewResponse> {
  return authedRequest<ReconciliationOverviewResponse>(
    "/api/v1/web/reconciliations/overview",
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function submitReconciliation(
  token: string,
  payload: ExecuteReconciliationPayload,
  onUnauthorized: () => void,
): Promise<ExecuteReconciliationResult> {
  return authedRequest<ExecuteReconciliationResult>(
    "/api/v1/web/reconciliations",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
    payload.idempotencyKey
      ? { idempotencyKey: payload.idempotencyKey }
      : undefined,
  );
}

export async function fetchReconciliationHistory(
  token: string,
  params: { accountId?: string; limit?: number } = {},
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<ReconciliationHistoryItem[]> {
  const qs = new URLSearchParams();
  if (params.accountId) qs.set("accountId", params.accountId);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";

  const res = await authedRequest<{ items: ReconciliationHistoryItem[] }>(
    `/api/v1/web/reconciliations/history${suffix}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
  return Array.isArray(res.items) ? res.items : [];
}

export async function fetchLedgerHealth(
  token: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<LedgerHealthResponse> {
  return authedRequest<LedgerHealthResponse>(
    "/api/v1/web/audit/ledger-health",
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function repairLedgerBalanceCache(
  token: string,
  accountId: string,
  onUnauthorized: () => void,
): Promise<RepairBalanceCacheResult> {
  return authedRequest<RepairBalanceCacheResult>(
    "/api/v1/web/audit/ledger-health/repair",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId }),
    },
    onUnauthorized,
  );
}
