import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as supabaseModule from '../../lib/supabase';
import { signAuthToken } from '../../services/authService';
import { buildFinancialReportSnapshot } from '../../services/exportReportService';
import { TransactionService } from '../../services/transactionService';
import type { UserRecord } from '../../types/domain';
import type { Env } from '../../types/env';

vi.mock('../../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-export-auth-secret-12345';
const AUTH_USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_BCA_ID = '22222222-2222-4222-8222-222222222222';
const WALLET_ARCHIVED_ID = '22222222-2222-4222-8222-222222222223';
const CAT_FOOD_ID = '33333333-3333-4333-8333-333333333333';
const CAT_SALARY_ID = '33333333-3333-4333-8333-333333333334';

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
  full_name: 'Syamsu Huda',
  default_wallet_id: WALLET_BCA_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

interface MockDbState {
  wallets: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
  transactions: Array<Record<string, unknown>>;
  debts: Array<Record<string, unknown>>;
  debt_payments: Array<Record<string, unknown>>;
  category_budgets: Array<Record<string, unknown>>;
  wallet_reconciliations: Array<Record<string, unknown>>;
  ledgerIntegrity?: Array<Record<string, unknown>>;
}

function createMockSupabase(state: MockDbState) {
  const createQueryBuilder = (table: string) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];

    const execute = (rangeFrom?: number, rangeTo?: number) => {
      let rows = [...((state[table as keyof MockDbState] as Array<Record<string, unknown>>) ?? [])];
      for (const f of filters) {
        rows = rows.filter(f);
      }
      if (rangeFrom !== undefined && rangeTo !== undefined) {
        rows = rows.slice(rangeFrom, rangeTo + 1);
      }
      return Promise.resolve({ data: rows, error: null });
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val);
        return builder;
      },
      or: () => builder,
      gte: (col: string, val: string) => {
        filters.push((r) => String(r[col] ?? '') >= val);
        return builder;
      },
      lt: (col: string, val: string) => {
        filters.push((r) => String(r[col] ?? '') < val);
        return builder;
      },
      order: () => builder,
      maybeSingle: () =>
        execute().then((res) => ({ data: res.data[0] ?? null, error: null })),
      range: (from: number, to: number) => execute(from, to),
      then: (
        onFulfilled: (val: { data: Array<Record<string, unknown>>; error: null }) => unknown
      ) => execute().then(onFulfilled),
    };

    return builder;
  };

  return {
    from: (table: string) => createQueryBuilder(table),
    rpc: vi.fn(async (fnName: string) => {
      if (fnName === 'check_ledger_integrity_for_user') {
        return { data: state.ledgerIntegrity ?? [], error: null };
      }
      return { data: null, error: null };
    }),
  };
}

describe('GET /api/v1/web/export/report', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/v1/web/export/report?month=2026-10',
      { method: 'GET' },
      WEB_ENV
    );
    expect(res.status).toBe(401);
  });

  it('rejects invalid period query parameters with 400', async () => {
    const mockDb = createMockSupabase({
      wallets: [],
      categories: [],
      transactions: [],
      debts: [],
      debt_payments: [],
      category_budgets: [],
      wallet_reconciliations: [],
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockDb as unknown as ReturnType<typeof supabaseModule.createSupabaseAdmin>
    );

    const app = createApp();
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    const headers = { Authorization: `Bearer ${token}` };

    const invalidCases = [
      '/api/v1/web/export/report',
      '/api/v1/web/export/report?month=2026-13',
      '/api/v1/web/export/report?from=2026-10-15&to=2026-10-01',
      '/api/v1/web/export/report?from=2026-02-30&to=2026-03-01',
      '/api/v1/web/export/report?scope=all&month=2026-10',
      '/api/v1/web/export/report?from=2026-10-01',
    ];

    for (const url of invalidCases) {
      const res = await app.request(`http://localhost${url}`, { method: 'GET', headers }, WEB_ENV);
      expect(res.status, `Expected 400 for ${url}`).toBe(400);
    }
  });

  it('enforces Cashflow Purity, Net Worth, affects_wallet=false debts, soft-delete exclusion, and Cache-Control: no-store', async () => {
    const mockDb = createMockSupabase({
      wallets: [
        {
          id: WALLET_BCA_ID,
          user_id: AUTH_USER_ID,
          name: 'BCA',
          type: 'bank',
          initial_balance: 1_000_000,
          current_balance: 5_000_000,
          is_archived: false,
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: WALLET_ARCHIVED_ID,
          user_id: AUTH_USER_ID,
          name: 'Dompet Lama',
          type: 'cash',
          initial_balance: 0,
          current_balance: 9_999_999,
          is_archived: true,
          archived_at: '2026-09-01T00:00:00Z',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      categories: [
        { id: CAT_FOOD_ID, name: 'Makanan' },
        { id: CAT_SALARY_ID, name: 'Gaji' },
      ],
      transactions: [
        {
          id: 'tx-1',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          category_id: CAT_SALARY_ID,
          type: 'income',
          amount: 10_000_000,
          description: 'Gaji Oktober',
          source: 'web',
          transaction_date: '2026-10-05T03:00:00Z',
          deleted_at: null,
        },
        {
          id: 'tx-2',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          category_id: CAT_FOOD_ID,
          type: 'expense',
          amount: 1_500_000,
          description: 'Belanja bulanan',
          source: 'whatsapp',
          transaction_date: '2026-10-10T05:00:00Z',
          deleted_at: null,
        },
        {
          id: 'tx-3-transfer',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          target_wallet_id: WALLET_ARCHIVED_ID,
          category_id: null,
          type: 'transfer',
          amount: 2_000_000,
          description: 'Transfer internal',
          source: 'web',
          transaction_date: '2026-10-11T05:00:00Z',
          deleted_at: null,
        },
        {
          id: 'tx-4-talangan',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          category_id: null,
          type: 'talangan',
          amount: 500_000,
          description: 'Talangan teman',
          source: 'whatsapp',
          transaction_date: '2026-10-12T05:00:00Z',
          deleted_at: null,
        },
        {
          id: 'tx-5-adjustment',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          category_id: null,
          type: 'adjustment',
          amount: 250_000,
          signed_delta: -250_000,
          description: 'Penyesuaian rekonsiliasi (-Rp250.000)',
          source: 'web',
          transaction_date: '2026-10-13T05:00:00Z',
          deleted_at: null,
        },
        {
          id: 'tx-6-deleted',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          category_id: CAT_FOOD_ID,
          type: 'expense',
          amount: 9_000_000,
          description: 'Transaksi terhapus',
          source: 'web',
          transaction_date: '2026-10-14T05:00:00Z',
          deleted_at: '2026-10-14T06:00:00Z',
        },
      ],
      debts: [
        {
          id: 'debt-1',
          user_id: AUTH_USER_ID,
          direction: 'receivable',
          counterparty_name: 'Budi',
          total_amount: 1_000_000,
          paid_amount: 250_000,
          status: 'partial',
          affects_wallet: false,
          due_date: '2026-11-01',
          created_at: '2026-10-12T05:00:00Z',
          note: 'Split bill',
        },
        {
          id: 'debt-2',
          user_id: AUTH_USER_ID,
          direction: 'payable',
          counterparty_name: 'Toko Elektronik',
          total_amount: 2_000_000,
          paid_amount: 500_000,
          status: 'partial',
          affects_wallet: true,
          due_date: '2026-12-01',
          created_at: '2026-10-15T05:00:00Z',
          note: 'Cicilan',
        },
      ],
      debt_payments: [
        {
          id: 'dp-1',
          debt_id: 'debt-1',
          user_id: AUTH_USER_ID,
          wallet_id: WALLET_BCA_ID,
          amount: 250_000,
          note: 'Cicilan 1',
          paid_at: '2026-10-16T05:00:00Z',
        },
      ],
      category_budgets: [
        {
          id: 'b-1',
          user_id: AUTH_USER_ID,
          category: 'Makanan',
          monthly_limit: 1_000_000,
        },
      ],
      wallet_reconciliations: [
        {
          id: 'rec-1',
          user_id: AUTH_USER_ID,
          account_id: WALLET_BCA_ID,
          recorded_balance: 5_250_000,
          actual_balance: 5_000_000,
          delta: -250_000,
          resolution_type: 'adjustment',
          note: 'Selisih admin',
          reconciled_at: '2026-10-13T05:00:00Z',
        },
      ],
      ledgerIntegrity: [
        {
          wallet_id: WALLET_BCA_ID,
          drift: 0,
          is_healthy: true,
        },
      ],
    });

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockDb as unknown as ReturnType<typeof supabaseModule.createSupabaseAdmin>
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    const app = createApp();
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    const res = await app.request(
      'http://localhost/api/v1/web/export/report?month=2026-10',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');

    const body = (await res.json()) as Awaited<
      ReturnType<typeof buildFinancialReportSnapshot>
    >;

    expect(body.metadata.scope).toBe('month');
    expect(body.metadata.ledgerHealthy).toBe(true);
    expect(body.metadata.totalDrift).toBe(0);

    // Cashflow Purity: ONLY income (10jt) & expense (1.5jt), ignoring transfer, talangan, adjustment, deleted
    expect(body.summary.periodIncome).toBe(10_000_000);
    expect(body.summary.periodExpense).toBe(1_500_000);
    expect(body.summary.netCashflow).toBe(8_500_000);
    expect(body.summary.transactionCount).toBe(5);

    // Net Worth: active liquid (5jt) + receivable (750k, affects_wallet=false!) - payable (1.5jt) = 4.25jt
    expect(body.summary.totalLiquidBalance).toBe(5_000_000);
    expect(body.summary.totalReceivable).toBe(750_000);
    expect(body.summary.totalPayable).toBe(1_500_000);
    expect(body.summary.netWorth).toBe(4_250_000);

    // Soft-deleted transaction excluded, archived wallet mapped cleanly
    expect(body.transactions.some((t) => t.id === 'tx-6-deleted')).toBe(false);
    const transferRow = body.transactions.find((t) => t.id === 'tx-3-transfer');
    expect(transferRow?.targetWalletName).toBe('Dompet Lama (Diarsipkan)');

    // Debts with affects_wallet = false included
    expect(body.debts).toHaveLength(2);
    expect(body.debts.some((d) => d.affectsWallet === false)).toBe(true);

    // Budgets & Reconciliations
    expect(body.budgets[0].status).toBe('Melebihi');
    expect(body.reconciliations).toHaveLength(1);
  });

  it('paginates transactions past the 1,000-row PostgREST cap without truncation', async () => {
    const manyTransactions = Array.from({ length: 1250 }, (_, i) => ({
      id: `tx-${i + 1}`,
      user_id: AUTH_USER_ID,
      wallet_id: WALLET_BCA_ID,
      category_id: CAT_FOOD_ID,
      type: 'expense',
      amount: 1000,
      description: `Item ${i + 1}`,
      source: 'web',
      transaction_date: '2026-10-15T05:00:00Z',
      deleted_at: null,
    }));

    const mockDb = createMockSupabase({
      wallets: [
        {
          id: WALLET_BCA_ID,
          user_id: AUTH_USER_ID,
          name: 'BCA',
          type: 'bank',
          initial_balance: 0,
          current_balance: 0,
          is_archived: false,
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      categories: [{ id: CAT_FOOD_ID, name: 'Makanan' }],
      transactions: manyTransactions,
      debts: [],
      debt_payments: [],
      category_budgets: [],
      wallet_reconciliations: [],
    });

    const snapshot = await buildFinancialReportSnapshot(
      mockDb as unknown as Parameters<typeof buildFinancialReportSnapshot>[0],
      {
        userId: AUTH_USER_ID,
        defaultWalletId: WALLET_BCA_ID,
        period: { scope: 'all' },
      }
    );

    expect(snapshot.transactions).toHaveLength(1250);
    expect(snapshot.summary.transactionCount).toBe(1250);
    expect(snapshot.summary.periodExpense).toBe(1_250_000);
  });
});
