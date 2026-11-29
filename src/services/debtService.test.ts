import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { formatRupiah as formatWebRupiah } from '../../web/src/lib/currency';
import {
  HIDE_BALANCE_STORAGE_KEY,
  persistHideBalance,
  readInitialHideBalance,
} from '../../web/src/lib/privacyStorage';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from './authService';
import { getWebDashboard } from './budgetService';
import { getDebtReminders } from './debtService';
import { TransactionService } from './transactionService';
import type { UserRecord } from '../types/domain';
import type { Env } from '../types/env';

const makeSecurityFrom = () =>
  vi.fn((table: string) => {
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    return {};
  });

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({ from: makeSecurityFrom() })),
}));

const AUTH_SECRET = 'test-web-auth-secret-12345';
const AUTH_USER_ID = 'user-uuid-1';
const VALID_DEBT_ID = '11111111-1111-4111-8111-111111111111';
const VALID_WALLET_ID = '22222222-2222-4222-8222-222222222222';

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: AUTH_USER_ID,
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_VISION_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: AUTH_USER_ID,
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: VALID_WALLET_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

describe('WIB Debt Reminder Classification (getDebtReminders)', () => {
  it('classifies overdue, dueSoon (H-0..H+3), upcoming, and needsDailyChatReminder using Asia/Jakarta date', async () => {
    // 2026-11-30T17:30:00Z === 2026-12-01 00:30 WIB -> todayWib = 2026-12-01
    const nowUtc = new Date('2026-11-30T17:30:00.000Z');

    const mockSupabase = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              in: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'd-overdue',
                      counterparty_name: 'Wisnu',
                      total_amount: 150000,
                      paid_amount: 50000,
                      due_date: '2026-11-29', // 2 days overdue
                      last_reminded_date: '2026-11-30',
                      note: null,
                      status: 'partial',
                    },
                    {
                      id: 'd-today',
                      counterparty_name: 'Andi',
                      total_amount: 100000,
                      paid_amount: 0,
                      due_date: '2026-12-01', // H-0
                      last_reminded_date: '2026-12-01',
                      note: null,
                      status: 'unpaid',
                    },
                    {
                      id: 'd-h3',
                      counterparty_name: 'Budi',
                      total_amount: 200000,
                      paid_amount: 0,
                      due_date: '2026-12-04', // H+3
                      last_reminded_date: '2026-12-01',
                      note: null,
                      status: 'unpaid',
                    },
                    {
                      id: 'd-h4',
                      counterparty_name: 'Citra',
                      total_amount: 300000,
                      paid_amount: 0,
                      due_date: '2026-12-05', // H+4 -> upcoming
                      last_reminded_date: null,
                      note: null,
                      status: 'unpaid',
                    },
                    {
                      id: 'd-nodate',
                      counterparty_name: 'Dedi',
                      total_amount: 50000,
                      paid_amount: 0,
                      due_date: null,
                      last_reminded_date: null,
                      note: null,
                      status: 'unpaid',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        }),
      })),
    };

    const res = await getDebtReminders(
      mockSupabase as never,
      AUTH_USER_ID,
      nowUtc
    );

    expect(res.todayWib).toBe('2026-12-01');
    expect(res.overdue).toHaveLength(1);
    expect(res.overdue[0].daysOverdue).toBe(2);
    expect(res.dueSoon).toHaveLength(2);
    expect(res.dueSoon[0].daysUntilDue).toBe(0);
    expect(res.dueSoon[1].daysUntilDue).toBe(3);
    expect(res.upcoming).toHaveLength(2);
    expect(res.urgentCount).toBe(3);
    expect(res.totalPayableRemaining).toBe(750000);
    // d-overdue has last_reminded_date = 2026-11-30 !== 2026-12-01
    expect(res.needsDailyChatReminder).toBe(true);
  });
});

describe('Debts API Payments, Idempotency & Delete Integrity', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects amount <= 0, forwards Idempotency-Key to RPC, and maps PAYMENT_EXCEEDS_REMAINING to 400', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    for (const badAmount of [0, -5000, 12.5]) {
      const badRes = await app.request(
        `/api/v1/web/debts/${VALID_DEBT_ID}/payments`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ walletId: VALID_WALLET_ID, amount: badAmount }),
        },
        WEB_ENV
      );
      expect(badRes.status).toBe(400);
    }

    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        payment: { id: 'pay-1', amount: 50000 },
        debt: { id: VALID_DEBT_ID, paid_amount: 50000, status: 'partial' },
        updatedWalletBalance: 950000,
      },
      error: null,
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      rpc: rpcMock,
    } as never);

    const idemKey = 'idem-uuid-123';
    const okRes = await app.request(
      `/api/v1/web/debts/${VALID_DEBT_ID}/payments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({
          walletId: VALID_WALLET_ID,
          amount: 50000,
          note: 'Cicilan 1',
        }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('record_debt_payment_atomic', {
      p_user_id: AUTH_USER_ID,
      p_debt_id: VALID_DEBT_ID,
      p_wallet_id: VALID_WALLET_ID,
      p_amount: 50000,
      p_note: 'Cicilan 1',
      p_idempotency_key: idemKey,
    });

    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'PAYMENT_EXCEEDS_REMAINING', code: 'P0001' },
    });

    const exceedRes = await app.request(
      `/api/v1/web/debts/${VALID_DEBT_ID}/payments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ walletId: VALID_WALLET_ID, amount: 999999 }),
      },
      WEB_ENV
    );
    expect(exceedRes.status).toBe(400);
  });

  it('DELETE /api/v1/web/debts/:id returns 409 Conflict when paid_amount > 0', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'DEBT_HAS_PAYMENTS', code: 'P0001' },
      }),
    } as never);

    const res = await app.request(
      `/api/v1/web/debts/${VALID_DEBT_ID}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(res.status).toBe(409);
  });
});

describe('Dashboard Isolation (Debt Payments Do Not Count as Expenses/Budgets)', () => {
  it('excludes debt_payments and only aggregates expense transactions in getWebDashboard', async () => {
    let txQueryCount = 0;
    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: async () => ({
                    data: [{ id: 'w1', name: 'BCA', current_balance: 900000 }],
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'transactions') {
          txQueryCount += 1;
          if (txQueryCount === 1) {
            return {
              select: () => ({
                eq: () => ({
                  is: () => ({
                    gte: () => ({
                      lt: async () => ({
                        data: [
                          {
                            type: 'expense',
                            amount: 25000,
                            categories: { name: 'Makanan & Minuman' },
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    gte: () => ({
                      lt: async () => ({ data: [], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'category_budgets') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'b1',
                      category: 'Makanan & Minuman',
                      monthly_limit: 500000,
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'debts') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [
                    {
                      direction: 'receivable',
                      total_amount: 200000,
                      paid_amount: 50000,
                    },
                    {
                      direction: 'payable',
                      total_amount: 100000,
                      paid_amount: 0,
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table queried by dashboard: ${table}`);
      }),
    };

    const dashboard = await getWebDashboard(
      mockSupabase as never,
      AUTH_USER_ID,
      '2026-11'
    );

    expect(dashboard.cashflow.totalExpense).toBe(25000);
    expect(dashboard.budgets[0].spent).toBe(25000);
    expect(dashboard.netWorth).toEqual({
      liquidBalance: 900000,
      totalReceivable: 150000,
      totalPayable: 100000,
      netWorth: 950000,
    });
    expect(mockSupabase.from).not.toHaveBeenCalledWith('debt_payments');
  });
});

describe('Bugfix Regression Tests: Currency Format, Strict Wallet Deduction, & Privacy Persistence', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats negative, zero, and positive Rupiah amounts with explicit leading minus', () => {
    expect(formatWebRupiah(-3_000_000)).toBe('-Rp3.000.000');
    expect(formatWebRupiah(0)).toBe('Rp0');
    expect(formatWebRupiah(5_000_000)).toBe('Rp5.000.000');
  });

  it('POST /api/v1/web/debts/:id/payments rejects empty/unknown walletId with 400 and deducts exact requested BCA wallet', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    // 1. Empty or non-UUID walletId rejected with 400
    for (const badWallet of ['', 'not-a-uuid', undefined]) {
      const badRes = await app.request(
        `/api/v1/web/debts/${VALID_DEBT_ID}/payments`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ walletId: badWallet, amount: 100_000 }),
        },
        WEB_ENV
      );
      expect(badRes.status).toBe(400);
    }

    // 2. Valid BCA walletId forwarded strictly to RPC without touching GoPay
    const bcaWalletId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        payment: { id: 'pay-bca', amount: 3_000_000 },
        debt: { id: VALID_DEBT_ID, paid_amount: 3_000_000, status: 'paid' },
        walletId: bcaWalletId,
        walletName: 'BCA',
        updatedWalletBalance: 2_000_000,
      },
      error: null,
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      rpc: rpcMock,
    } as never);

    const okRes = await app.request(
      `/api/v1/web/debts/${VALID_DEBT_ID}/payments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ walletId: bcaWalletId, amount: 3_000_000 }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      'record_debt_payment_atomic',
      expect.objectContaining({
        p_wallet_id: bcaWalletId,
        p_amount: 3_000_000,
      })
    );
  });

  it('persists monetra_hide_balance in localStorage across reads', () => {
    const store = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(readInitialHideBalance(storageMock)).toBe(false);
    persistHideBalance(true, storageMock);
    expect(storageMock.getItem(HIDE_BALANCE_STORAGE_KEY)).toBe('true');
    expect(readInitialHideBalance(storageMock)).toBe(true);
    persistHideBalance(false, storageMock);
    expect(readInitialHideBalance(storageMock)).toBe(false);
  });
});
