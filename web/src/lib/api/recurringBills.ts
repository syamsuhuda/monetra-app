import type {
  PayRecurringBillResponse,
  RecurringBillItem,
  RecurringBillsListResponse,
} from "../../types/chat";
import { authedRequest } from "./client";

export interface CreateRecurringBillPayload {
  name: string;
  amount: number;
  categoryId?: string | null;
  defaultWalletId?: string | null;
  intervalMonths: number;
  dueDay?: number;
  nextDueDate: string;
  reminderDaysBefore?: number[];
  isActive?: boolean;
  notes?: string | null;
}

export interface UpdateRecurringBillPayload {
  name?: string;
  amount?: number;
  categoryId?: string | null;
  defaultWalletId?: string | null;
  intervalMonths?: number;
  dueDay?: number;
  nextDueDate?: string;
  reminderDaysBefore?: number[];
  isActive?: boolean;
  notes?: string | null;
  expectedUpdatedAt?: string;
}

export interface PayRecurringBillPayload {
  walletId: string;
  actualAmount?: number | null;
  paidDate?: string | null;
  expectedCycleDueDate?: string | null;
}

export async function fetchRecurringBills(
  token: string,
  onUnauthorized: () => void,
  options?: { activeOnly?: boolean; signal?: AbortSignal },
): Promise<RecurringBillsListResponse> {
  const qs = options?.activeOnly ? "?activeOnly=true" : "";
  return authedRequest<RecurringBillsListResponse>(
    `/api/v1/web/recurring-bills${qs}`,
    token,
    {
      method: "GET",
      signal: options?.signal,
    },
    onUnauthorized,
  );
}

export async function createRecurringBill(
  token: string,
  payload: CreateRecurringBillPayload,
  onUnauthorized: () => void,
): Promise<{ ok: true; bill: RecurringBillItem }> {
  return authedRequest<{ ok: true; bill: RecurringBillItem }>(
    "/api/v1/web/recurring-bills",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function updateRecurringBill(
  token: string,
  billId: string,
  payload: UpdateRecurringBillPayload,
  onUnauthorized: () => void,
): Promise<{ ok: true; bill: RecurringBillItem }> {
  return authedRequest<{ ok: true; bill: RecurringBillItem }>(
    `/api/v1/web/recurring-bills/${encodeURIComponent(billId)}`,
    token,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
  );
}

export async function deleteRecurringBill(
  token: string,
  billId: string,
  onUnauthorized: () => void,
): Promise<{ ok: true; deleted: true; id: string }> {
  return authedRequest<{ ok: true; deleted: true; id: string }>(
    `/api/v1/web/recurring-bills/${encodeURIComponent(billId)}`,
    token,
    {
      method: "DELETE",
    },
    onUnauthorized,
  );
}

export async function payRecurringBill(
  token: string,
  billId: string,
  payload: PayRecurringBillPayload,
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<PayRecurringBillResponse> {
  return authedRequest<PayRecurringBillResponse>(
    `/api/v1/web/recurring-bills/${encodeURIComponent(billId)}/pay`,
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
    { idempotencyKey },
  );
}
