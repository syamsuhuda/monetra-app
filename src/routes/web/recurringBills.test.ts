import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { InsufficientBalanceError } from '../../lib/insufficientBalance';
import * as supabaseModule from '../../lib/supabase';
import { signAuthToken } from '../../services/authService';
import * as recurringBillService from '../../services/recurringBillService';
import { TransactionService } from '../../services/transactionService';
import type { UserRecord } from '../../types/domain';
import type { Env } from '../../types/env';

vi.mock('../../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-recurring-bill-secret-12345';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_ID = '22222222-2222-4222-8222-222222222222';
const BILL_ID = '55555555-5555-4555-8555-555555555555';
const PAYMENT_ID = '66666666-6666-4666-8666-666666666666';
const TX_ID = '77777777-7777-4777-8777-777777777777';

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Owner',
  USER_NICKNAME: 'Owner',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-4-hydrogen',
  AI_VISION_MODEL: 'gemini-4-hydrogen',
  AI_FALLBACK_MODEL: 'gemini-3.8-flash',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: USER_ID,
  phone_number: '6285236020003',
  full_name: 'Owner',
  default_wallet_id: WALLET_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const SAMPLE_BILL: recurringBillService.RecurringBillItem = {
  id: BILL_ID,
  userId: USER_ID,
  name: 'Spotify',
  amount: 55000,
  categoryId: null,
  categoryName: 'Langganan',
  defaultWalletId: WALLET_ID,
  defaultWalletName: 'BCA',
  intervalMonths: 1,
  dueDay: 15,
  nextDueDate: '2026-05-15',
  reminderDaysBefore: [1, 0],
  isActive: true,
  notes: null,
  daysUntilDue: 2,
  cycleLabel: 'Bulanan',
  dueStatusLabel: '2 hari lagi',
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
};

async function createAuthedHeaders(): Promise<Record<string, string>> {
  const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

describe('Web Recurring Bills REST API (/api/v1/web/recurring-bills)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupAuthStubs() {
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: (table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    user_id: USER_ID,
                    pin_hash: null,
                    recovery_email: null,
                    token_version: 1,
                    failed_pin_attempts: 0,
                    pin_locked_until: null,
                    pin_lockout_count: 0,
                    lockout_level: 0,
                    is_hard_locked: false,
                    hard_locked_at: null,
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      },
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
  }

  it('GET /recurring-bills returns bills and summary', async () => {
    setupAuthStubs();
    vi.spyOn(recurringBillService, 'listRecurringBills').mockResolvedValue({
      bills: [SAMPLE_BILL],
      summary: {
        activeCount: 1,
        pausedCount: 0,
        dueThisMonthCount: 1,
        dueThisMonthTotal: 55000,
        overdueCount: 0,
        dueTodayCount: 0,
        urgentCount: 0,
        todayWib: '2026-05-13',
        currentMonthWib: '2026-05',
      },
    });

    const app = createApp();
    const res = await app.request(
      '/api/v1/web/recurring-bills',
      { method: 'GET', headers: await createAuthedHeaders() },
      WEB_ENV
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as recurringBillService.RecurringBillsListResult;
    expect(body.bills).toHaveLength(1);
    expect(body.bills[0].name).toBe('Spotify');
    expect(body.summary.dueThisMonthTotal).toBe(55000);
  });

  it('POST /recurring-bills creates a bill and rejects invalid body with 400', async () => {
    setupAuthStubs();
    const createSpy = vi
      .spyOn(recurringBillService, 'createRecurringBill')
      .mockResolvedValue(SAMPLE_BILL);

    const app = createApp();
    const headers = await createAuthedHeaders();

    const okRes = await app.request(
      '/api/v1/web/recurring-bills',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Spotify',
          amount: 55000,
          defaultWalletId: WALLET_ID,
          intervalMonths: 1,
          dueDay: 15,
          nextDueDate: '2026-05-15',
          reminderDaysBefore: [1, 0],
        }),
      },
      WEB_ENV
    );

    expect(okRes.status).toBe(201);
    expect(createSpy).toHaveBeenCalledTimes(1);

    const badRes = await app.request(
      '/api/v1/web/recurring-bills',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Spotify',
          amount: -5000,
          nextDueDate: '2026-05-15',
        }),
      },
      WEB_ENV
    );
    expect(badRes.status).toBe(400);
  });

  it('PATCH & DELETE /recurring-bills/:id validate UUID and delegate to service', async () => {
    setupAuthStubs();
    vi.spyOn(recurringBillService, 'updateRecurringBill').mockResolvedValue({
      ...SAMPLE_BILL,
      isActive: false,
    });
    vi.spyOn(recurringBillService, 'deleteRecurringBill').mockResolvedValue({
      deleted: true,
      id: BILL_ID,
    });

    const app = createApp();
    const headers = await createAuthedHeaders();

    const badUuid = await app.request(
      '/api/v1/web/recurring-bills/not-a-uuid',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ isActive: false }),
      },
      WEB_ENV
    );
    expect(badUuid.status).toBe(400);

    const patchRes = await app.request(
      `/api/v1/web/recurring-bills/${BILL_ID}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ isActive: false }),
      },
      WEB_ENV
    );
    expect(patchRes.status).toBe(200);

    const delRes = await app.request(
      `/api/v1/web/recurring-bills/${BILL_ID}`,
      { method: 'DELETE', headers },
      WEB_ENV
    );
    expect(delRes.status).toBe(200);
  });

  it('POST /recurring-bills/:id/pay returns 200 on success, 422 on INSUFFICIENT_BALANCE, and 409 on duplicate cycle', async () => {
    setupAuthStubs();
    const paySpy = vi.spyOn(recurringBillService, 'payRecurringBill');
    const app = createApp();
    const headers = await createAuthedHeaders();

    // 1. Success
    paySpy.mockResolvedValueOnce({
      paymentId: PAYMENT_ID,
      transactionId: TX_ID,
      billId: BILL_ID,
      billName: 'Spotify',
      cycleDueDate: '2026-05-15',
      nextDueDate: '2026-06-15',
      paidDate: '2026-05-15',
      amountPaid: 59000,
      walletId: WALLET_ID,
      walletName: 'BCA',
      walletBalance: 941000,
      totalBalance: 1441000,
      transactionDate: '2026-05-15T05:00:00.000Z',
    });

    const okRes = await app.request(
      `/api/v1/web/recurring-bills/${BILL_ID}/pay`,
      {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'idem-123' },
        body: JSON.stringify({
          walletId: WALLET_ID,
          actualAmount: 59000,
          paidDate: '2026-05-15',
        }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(paySpy).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      expect.objectContaining({
        billId: BILL_ID,
        walletId: WALLET_ID,
        actualAmount: 59000,
        paidDate: '2026-05-15',
        source: 'web',
        externalMessageId: 'web_bill_idem-123',
      })
    );

    // 2. Insufficient balance -> 422
    paySpy.mockRejectedValueOnce(
      new InsufficientBalanceError({
        walletName: 'BCA',
        currentBalance: 20000,
        requiredAmount: 59000,
        shortfall: 39000,
      })
    );
    const lowBalRes = await app.request(
      `/api/v1/web/recurring-bills/${BILL_ID}/pay`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ walletId: WALLET_ID, actualAmount: 59000 }),
      },
      WEB_ENV
    );
    expect(lowBalRes.status).toBe(422);
    const lowBalBody = (await lowBalRes.json()) as {
      code: string;
      details: { shortfall: number; walletName: string };
    };
    expect(lowBalBody.code).toBe('INSUFFICIENT_BALANCE');
    expect(lowBalBody.details.shortfall).toBe(39000);
    expect(lowBalBody.details.walletName).toBe('BCA');

    // 3. Duplicate cycle -> 409
    paySpy.mockRejectedValueOnce(
      new recurringBillService.RecurringBillServiceError(
        'BILL_CYCLE_ALREADY_PAID',
        'Tagihan untuk siklus ini sudah tercatat dibayar sebelumnya.',
        409
      )
    );
    const dupRes = await app.request(
      `/api/v1/web/recurring-bills/${BILL_ID}/pay`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ walletId: WALLET_ID }),
      },
      WEB_ENV
    );
    expect(dupRes.status).toBe(409);
  });
});
