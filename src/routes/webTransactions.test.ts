import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from '../services/authService';
import { TransactionService } from '../services/transactionService';
import type { Env } from '../types/env';
import {
  getCurrentWibDate,
  getCurrentWibMonth,
  getWibDayRange,
  getWibMonthRange,
} from '../utils/wibDate';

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
    if (table === 'categories') {
      return {
        select: () => ({
          eq: () => ({
            or: () => ({
              maybeSingle: async () => ({ data: { id: VALID_CAT_ID }, error: null }),
            }),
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

const VALID_TX_ID = '11111111-1111-4111-8111-111111111111';
const VALID_WALLET_ID = '22222222-2222-4222-8222-222222222222';
const VALID_CAT_ID = '33333333-3333-4333-8333-333333333333';

describe('WIB Date Helpers (wibDate.ts)', () => {
  it('handles year rollover for getWibMonthRange("2026-12")', () => {
    const range = getWibMonthRange('2026-12');
    expect(range).toEqual({
      month: '2026-12',
      startIso: '2026-12-01T00:00:00+07:00',
      endExclusiveIso: '2027-01-01T00:00:00+07:00',
    });
  });

  it('places 2026-11-30T17:30:00.000Z (2026-12-01 00:30 WIB) in 2026-12', () => {
    const utcLateNov = new Date('2026-11-30T17:30:00.000Z');
    expect(getCurrentWibMonth(utcLateNov)).toBe('2026-12');
    expect(getCurrentWibDate(utcLateNov)).toBe('2026-12-01');
  });

  it('throws on invalid month format', () => {
    expect(() => getWibMonthRange('2026-13')).toThrow();
    expect(() => getWibMonthRange('2026-00')).toThrow();
    expect(() => getWibMonthRange('invalid')).toThrow();
  });

  it('computes getWibDayRange for valid dates, leap year, month/year rollover, and rejects invalid calendar dates like 2026-02-30', () => {
    expect(getWibDayRange('2026-12-31')).toEqual({
      date: '2026-12-31',
      startIso: '2026-12-30T17:00:00.000Z',
      endExclusiveIso: '2026-12-31T17:00:00.000Z',
    });

    expect(getWibDayRange('2024-02-29')).toEqual({
      date: '2024-02-29',
      startIso: '2024-02-28T17:00:00.000Z',
      endExclusiveIso: '2024-02-29T17:00:00.000Z',
    });

    expect(() => getWibDayRange('2026-02-30')).toThrow();
    expect(() => getWibDayRange('2026-02-29')).toThrow();
    expect(() => getWibDayRange('2026-13-01')).toThrow();
  });
});

describe('Web Transactions API (/api/v1/web/transactions)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockCanonicalUser() {
    return vi
      .spyOn(TransactionService.prototype, 'resolveCanonicalUser')
      .mockResolvedValue({
        id: AUTH_USER_ID,
        phone_number: '6285236020003',
        telegram_chat_id: 1743116200,
        full_name: 'Syamsu Huda',
        default_wallet_id: VALID_WALLET_ID,
        currency: 'IDR',
        timezone: 'Asia/Jakarta',
      });
  }

  it('GET /api/v1/web/transactions rejects invalid month with 400 and returns list on valid request', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    mockCanonicalUser();

    const badRes = await app.request(
      '/api/v1/web/transactions?month=2026-13',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(badRes.status).toBe(400);

    const listSpy = vi
      .spyOn(TransactionService.prototype, 'listWebTransactions')
      .mockResolvedValue({
        month: '2026-11',
        activeDaysInMonth: [20],
        transactions: [],
        wallets: [],
        categories: [],
        summary: {
          totalIncome: 0,
          totalExpense: 0,
          netCashflow: 0,
          count: 0,
        },
        pagination: {
          limit: 50,
          offset: 0,
          hasMore: false,
        },
      });

    const okRes = await app.request(
      '/api/v1/web/transactions?month=2026-11&q=kopi&type=expense',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(listSpy).toHaveBeenCalledWith('user-uuid-1', {
      month: '2026-11',
      date: undefined,
      scope: 'month',
      q: 'kopi',
      walletId: undefined,
      category: undefined,
      type: 'expense',
      limit: 50,
      offset: 0,
    });

    // Global cross-month search (scope=all)
    const globalRes = await app.request(
      '/api/v1/web/transactions?month=2026-11&scope=all&q=servis',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(globalRes.status).toBe(200);
    expect(listSpy).toHaveBeenCalledWith('user-uuid-1', {
      month: '2026-11',
      date: undefined,
      scope: 'all',
      q: 'servis',
      walletId: undefined,
      category: undefined,
      type: 'all',
      limit: 50,
      offset: 0,
    });

    // Specific date filter & invalid date rejection
    const badDateRes = await app.request(
      '/api/v1/web/transactions?date=2026-02-30',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(badDateRes.status).toBe(400);

    const dateRes = await app.request(
      '/api/v1/web/transactions?date=2026-02-14',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(dateRes.status).toBe(200);
    expect(listSpy).toHaveBeenCalledWith('user-uuid-1', {
      month: '2026-02',
      date: '2026-02-14',
      scope: 'month',
      q: undefined,
      walletId: undefined,
      category: undefined,
      type: 'all',
      limit: 50,
      offset: 0,
    });
  });

  it('PATCH /api/v1/web/transactions/:id rejects 0, negative, decimal, and non-numeric amounts with 400', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    mockCanonicalUser();

    const invalidAmounts: unknown[] = [0, -15000, 12500.5, '25000', null];

    for (const amount of invalidAmounts) {
      const res = await app.request(
        `/api/v1/web/transactions/${VALID_TX_ID}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            description: 'Kopi Susu',
            amount,
            type: 'expense',
            categoryId: VALID_CAT_ID,
            walletId: VALID_WALLET_ID,
            transactionDate: '2026-11-20T10:00:00+07:00',
          }),
        },
        WEB_ENV
      );
      expect(res.status).toBe(400);
    }
  });

  it('PATCH /api/v1/web/transactions/:id calls update_transaction_atomic RPC and maps TRANSFER_EDIT_UNSUPPORTED to 400', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    mockCanonicalUser();

    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        transaction: { id: VALID_TX_ID, amount: 30000 },
        updatedWallets: [{ id: VALID_WALLET_ID, name: 'BCA', balance: 970000 }],
      },
      error: null,
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      rpc: rpcMock,
    } as never);

    const okRes = await app.request(
      `/api/v1/web/transactions/${VALID_TX_ID}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          description: 'Kopi Susu Oat',
          amount: 30000,
          type: 'expense',
          categoryId: VALID_CAT_ID,
          walletId: VALID_WALLET_ID,
          transactionDate: '2026-11-20T10:00:00+07:00',
        }),
      },
      WEB_ENV
    );

    expect(okRes.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('update_transaction_atomic', {
      p_user_id: 'user-uuid-1',
      p_tx_id: VALID_TX_ID,
      p_description: 'Kopi Susu Oat',
      p_amount: 30000,
      p_type: 'expense',
      p_category_id: VALID_CAT_ID,
      p_wallet_id: VALID_WALLET_ID,
      p_tx_date: '2026-11-20T10:00:00+07:00',
    });

    // Now simulate TRANSFER_EDIT_UNSUPPORTED from RPC
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'TRANSFER_EDIT_UNSUPPORTED', code: 'P0001' },
    });

    const errRes = await app.request(
      `/api/v1/web/transactions/${VALID_TX_ID}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          description: 'Transfer BCA -> GoPay',
          amount: 50000,
          type: 'transfer',
          categoryId: null,
          walletId: VALID_WALLET_ID,
          transactionDate: '2026-11-20T10:00:00+07:00',
        }),
      },
      WEB_ENV
    );
    expect(errRes.status).toBe(400);
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody.error).toContain('transfer');
  });

  it('DELETE /api/v1/web/transactions/:id calls delete_transaction_atomic RPC and handles 200 & 404', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    mockCanonicalUser();

    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        deleted: true,
        deletedId: VALID_TX_ID,
        updatedWallets: [{ id: VALID_WALLET_ID, name: 'BCA', balance: 1000000 }],
      },
      error: null,
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      rpc: rpcMock,
    } as never);

    const okRes = await app.request(
      `/api/v1/web/transactions/${VALID_TX_ID}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('delete_transaction_atomic', {
      p_user_id: 'user-uuid-1',
      p_tx_id: VALID_TX_ID,
    });

    rpcMock.mockResolvedValueOnce({
      data: {
        deleted: false,
        deletedId: null,
        updatedWallets: [],
      },
      error: null,
    });

    const notFoundRes = await app.request(
      `/api/v1/web/transactions/${VALID_TX_ID}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(notFoundRes.status).toBe(404);
  });

  it('POST /api/v1/web/transactions (type=transfer) & /transfer rejects same source/destination (400) and calls transfer_between_wallets', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    mockCanonicalUser();
    const DEST_WALLET_ID = '44444444-4444-4444-8444-444444444444';

    // 1. Same source & destination rejected with 400
    const sameRes = await app.request(
      '/api/v1/web/transactions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'transfer',
          amount: 150_000,
          walletId: VALID_WALLET_ID,
          toWalletId: VALID_WALLET_ID,
        }),
      },
      WEB_ENV
    );
    expect(sameRes.status).toBe(400);

    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([
      {
        id: VALID_WALLET_ID,
        user_id: AUTH_USER_ID,
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 1_000_000,
        current_balance: 1_000_000,
        is_archived: false,
      },
      {
        id: DEST_WALLET_ID,
        user_id: AUTH_USER_ID,
        name: 'GoPay',
        slug: 'gopay',
        type: 'ewallet',
        initial_balance: 100_000,
        current_balance: 100_000,
        is_archived: false,
      },
    ]);

    const transferSpy = vi
      .spyOn(TransactionService.prototype, 'transferBetweenWallets')
      .mockResolvedValue({
        duplicate: false,
        transaction_id: 'trf-1',
        from_wallet_name: 'BCA',
        from_wallet_balance: 850_000,
        to_wallet_name: 'GoPay',
        to_wallet_balance: 250_000,
        amount: 150_000,
        admin_fee: 0,
        total_balance: 1_100_000,
      });

    const okRes = await app.request(
      '/api/v1/web/transactions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'transfer',
          amount: 150_000,
          walletId: VALID_WALLET_ID,
          toWalletId: DEST_WALLET_ID,
          description: 'Top up GoPay',
        }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(201);
    expect(transferSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: AUTH_USER_ID,
        fromWalletId: VALID_WALLET_ID,
        toWalletId: DEST_WALLET_ID,
        amount: 150_000,
        description: 'Top up GoPay',
        source: 'web',
      })
    );
  });
});
