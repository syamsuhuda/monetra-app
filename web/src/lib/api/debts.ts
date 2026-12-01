import type {
  DebtDirection,
  DebtItem,
  DebtListResponse,
  DebtRemindersResponse,
} from "../../types/chat";
import { authedRequest } from "./client";

export async function fetchDebts(
  token: string,
  params: {
    direction?: "all" | DebtDirection;
    status?: "active" | "paid" | "all";
  },
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<DebtListResponse> {
  const qs = new URLSearchParams();
  if (params.direction) qs.set("direction", params.direction);
  if (params.status) qs.set("status", params.status);
  return authedRequest<DebtListResponse>(
    `/api/v1/web/debts?${qs.toString()}`,
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function createDebt(
  token: string,
  payload: {
    direction: DebtDirection;
    counterpartyName: string;
    totalAmount: number;
    dueDate?: string | null;
    note?: string | null;
    affectsWallet?: boolean;
    walletId?: string | null;
  },
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<{ debt: DebtItem }> {
  return authedRequest(
    "/api/v1/web/debts",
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

export async function updateDebt(
  token: string,
  debtId: string,
  payload: {
    counterpartyName?: string;
    totalAmount?: number;
    dueDate?: string | null;
    note?: string | null;
  },
  onUnauthorized: () => void,
): Promise<{ debt: DebtItem }> {
  return authedRequest(
    `/api/v1/web/debts/${encodeURIComponent(debtId)}`,
    token,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function deleteDebt(
  token: string,
  debtId: string,
  onUnauthorized: () => void,
): Promise<{ deletedId: string }> {
  return authedRequest(
    `/api/v1/web/debts/${encodeURIComponent(debtId)}`,
    token,
    { method: "DELETE" },
    onUnauthorized,
  );
}

export async function recordDebtPayment(
  token: string,
  debtId: string,
  payload: {
    walletId: string;
    amount: number;
    note?: string | null;
  },
  idempotencyKey: string,
  onUnauthorized: () => void,
): Promise<{
  payment: Record<string, unknown>;
  debt: Record<string, unknown>;
  updatedWalletBalance: number;
}> {
  return authedRequest(
    `/api/v1/web/debts/${encodeURIComponent(debtId)}/payments`,
    token,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function fetchDebtReminders(
  token: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<DebtRemindersResponse> {
  return authedRequest<DebtRemindersResponse>(
    "/api/v1/web/reminders/debts",
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
}

export async function ackDebtReminders(
  token: string,
  onUnauthorized: () => void,
): Promise<{ todayWib: string; acknowledgedCount: number }> {
  return authedRequest(
    "/api/v1/web/reminders/debts/ack",
    token,
    { method: "POST" },
    onUnauthorized,
  );
}
