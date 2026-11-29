import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { executeAgentTool } from './ai/toolExecutors';
import { signAuthToken } from './authService';
import { computeDashboardAnalytics } from './dashboardAnalyticsService';
import * as reconciliationModule from './reconciliationService';
import { FinancialQueryService, TransactionService } from './transactionService';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'wave3-hardening-test-secret-12345';
const USER_ID = 'user-uuid-wave3';
const VALID_WALLET_ID = '11111111-1111-4111-8111-111111111111';
const VALID_WALLET_ID_2 = '22222222-2222-4222-8222-222222222222';
const VALID_TX_ID = '33333333-3333-4333-8333-333333333333';
const FOREIGN_CAT_ID = '44444444-4444-4444-8444-444444444444';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: USER_ID,
  phone_number: '628111222333',
  full_name: 'Wave3 User',
  default_wallet_id: VALID_WALLET_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

function makeSecurityMock(extraTables?: (table: string) => unknown) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (extraTables) return extraTables(table);
      return {};
    }),
  };
}

describe('Gelombang 3 Hardening: Security Headers, Validation, Sanitasi 500, AI Guardrails & Burn Rate', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets security response headers (nosniff, no-referrer, DENY) on API responses', async () => {
    const res = await app.request('/api/v1/health', { method: 'GET' }, TEST_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('rejects overflow amounts (> 1e12 / 1e20), overly long q (> 100), and long chat text (> 2000) with 400', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      makeSecurityMock() as never
    );

    const overflowTx = await app.request(
      '/api/v1/web/transactions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          description: 'Overflow test',
          amount: 1e20,
          type: 'expense',
          walletId: VALID_WALLET_ID,
        }),
      },
      TEST_ENV
    );
    expect(overflowTx.status).toBe(400);

    const overflowWallet = await app.request(
      '/api/v1/web/wallets',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Sultan',
          initialBalance: 1_000_000_000_001,
        }),
      },
      TEST_ENV
    );
    expect(overflowWallet.status).toBe(400);

    const longSearch = await app.request(
      `/api/v1/web/transactions?month=2026-11&q=${'a'.repeat(101)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(longSearch.status).toBe(400);

    const longChat = await app.request(
      '/api/v1/web/chat',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: 'x'.repeat(2001) }),
      },
      TEST_ENV
    );
    expect(longChat.status).toBe(400);
  });

  it('rejects foreign/non-existent categoryId with 400 on POST /api/v1/web/transactions', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      makeSecurityMock((table) => {
        if (table === 'categories') {
          return {
            select: () => ({
              eq: () => ({
                or: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            }),
          };
        }
        return {};
      }) as never
    );

    const res = await app.request(
      '/api/v1/web/transactions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          description: 'Kopi',
          amount: 25000,
          type: 'expense',
          walletId: VALID_WALLET_ID,
          categoryId: FOREIGN_CAT_ID,
          allowDuplicate: true,
        }),
      },
      TEST_ENV
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('Kategori');
  });

  it('returns 400 when attempting to directly delete talangan/pelunasan via DELETE /api/v1/web/transactions/:id', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'deleteTransactionAtomic').mockRejectedValue(
      new Error('TALANGAN_DELETE_UNSUPPORTED')
    );
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      makeSecurityMock() as never
    );

    const res = await app.request(
      `/api/v1/web/transactions/${VALID_TX_ID}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
      TEST_ENV
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('Hutang & Piutang');
  });

  it('sanitizes internal HTTP 500 errors on reconciliations routes (no raw DB error leak)', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(reconciliationModule, 'getReconciliationOverview').mockRejectedValue(
      new Error('FATAL: relation "public.secret_internal_table" does not exist')
    );
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      makeSecurityMock() as never
    );

    const res = await app.request(
      '/api/v1/web/reconciliations/overview',
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string };
    expect(body.error).not.toContain('secret_internal_table');
    expect(body.error).toContain('Gagal memuat ringkasan rekonsiliasi saldo');
  });

  it('uses SQL RPC get_web_transactions_summary for scope=all and preserves archived wallet names in listWebTransactions', async () => {
    const rpcSpy = vi.fn().mockResolvedValue({
      data: { count: 2450, total_income: 12_000_000, total_expense: 8_500_000 },
      error: null,
    });

    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn((table: string) => {
        if (table === 'categories') {
          return {
            select: () => ({
              or: () => ({
                order: async () => ({
                  data: [
                    { id: 'c-food', name: 'Makanan & Minuman', slug: 'makan', type: 'expense', icon: '🍜' },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'transactions') {
          const chain: Record<string, unknown> = {
            eq: () => chain,
            is: () => chain,
            gte: () => chain,
            lt: () => chain,
            ilike: () => chain,
            order: () => chain,
            range: async () => ({
              data: [
                {
                  id: 'tx-1',
                  wallet_id: VALID_WALLET_ID_2,
                  category_id: 'c-food',
                  type: 'expense',
                  amount: 35000,
                  signed_delta: null,
                  description: 'Bakso lama',
                  source: 'web',
                  transaction_date: '2026-09-10T05:00:00.000Z',
                  created_at: '2026-09-10T05:00:00.000Z',
                },
              ],
              error: null,
            }),
            then: (resolve: (val: { data: unknown[]; error: null }) => void) => {
              resolve({ data: [], error: null });
            },
          };
          return { select: () => chain };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const queryService = new FinancialQueryService(mockSupabase as never);
    const wallets: WalletRecord[] = [
      {
        id: VALID_WALLET_ID,
        user_id: USER_ID,
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 0,
        current_balance: 500_000,
        is_archived: false,
      },
      {
        id: VALID_WALLET_ID_2,
        user_id: USER_ID,
        name: 'OVO',
        slug: 'ovo',
        type: 'ewallet',
        initial_balance: 0,
        current_balance: 0,
        is_archived: true,
      },
    ];

    const res = await queryService.listWebTransactions(
      USER_ID,
      { month: '2026-11', scope: 'all', q: 'bakso' },
      async () => wallets
    );

    expect(rpcSpy).toHaveBeenCalledWith('get_web_transactions_summary', {
      p_user_id: USER_ID,
      p_start_ts: null,
      p_end_ts: null,
      p_type: null,
      p_wallet_id: null,
      p_category_id: null,
      p_search_escaped: 'bakso',
    });
    expect(res.summary.count).toBe(2450);
    expect(res.summary.totalIncome).toBe(12_000_000);
    expect(res.summary.totalExpense).toBe(8_500_000);
    expect(res.transactions[0].walletName).toBe('OVO (Diarsipkan)');
    // Filter wallet pills still expose ONLY active wallets
    expect(res.wallets.map((w) => w.name)).toEqual(['BCA']);
  });

  it('catches 10x LLM amount hallucinations in record_debt and set_category_budget via validateAmountAgainstRawText', async () => {
    const wallets: WalletRecord[] = [
      {
        id: VALID_WALLET_ID,
        user_id: USER_ID,
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 0,
        current_balance: 1_000_000,
        is_archived: false,
      },
    ];
    const mockTxService = {
      getSupabaseClient: () => {
        throw new Error('DB should not be touched when guardrail blocks');
      },
    } as unknown as TransactionService;

    const debtRes = await executeAgentTool({
      fnName: 'record_debt',
      fnArgs: {
        direction: 'payable',
        counterparty_name: 'Budi',
        total_amount: 500_000,
        affects_wallet: false,
      },
      rawUserText: 'catat hutang ke Budi 50rb',
      user: MOCK_USER,
      userNickname: 'Bos',
      wallets,
      activeDraft: null,
      externalMessageId: 'msg-1',
      timeZone: 'Asia/Jakarta',
      txService: mockTxService,
    });
    expect(debtRes.responsePayload).toMatchObject({
      ok: false,
      code: 'AMOUNT_MISMATCH',
    });

    const budgetRes = await executeAgentTool({
      fnName: 'set_category_budget',
      fnArgs: {
        category: 'Makanan & Minuman',
        monthly_limit: 5_000_000,
      },
      rawUserText: 'atur budget makan 500rb',
      user: MOCK_USER,
      userNickname: 'Bos',
      wallets,
      activeDraft: null,
      externalMessageId: 'msg-2',
      timeZone: 'Asia/Jakarta',
      txService: mockTxService,
    });
    expect(budgetRes.responsePayload).toMatchObject({
      ok: false,
      code: 'AMOUNT_MISMATCH',
    });
  });

  it('excludes future-dated current-month expenses from dailyBurnRate and flags isEarlyMonthProjection when elapsedDays <= 5', () => {
    const now = new Date('2026-11-03T05:00:00.000Z'); // 2026-11-03 12:00 WIB (day 3)
    const analytics = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '6m',
      wallets: [{ id: 'w-1', name: 'BCA', current_balance: 3_000_000 }],
      transactions: [
        {
          type: 'expense',
          amount: 300_000,
          transaction_date: '2026-11-02T05:00:00.000Z', // Past/today (day 2)
        },
        {
          type: 'expense',
          amount: 1_500_000,
          transaction_date: '2026-11-25T05:00:00.000Z', // Future-dated in same month (day 25)
        },
      ],
      budgets: [],
      debts: [],
      now,
    });

    // Burn rate MUST use only 300_000 / 3 = 100_000 (not 1_800_000 / 3 = 600_000!)
    expect(analytics.kpis.dailyBurnRate).toBe(100_000);
    expect(analytics.kpis.projectedMonthlyExpense).toBe(3_000_000);
    expect(analytics.kpis.isEarlyMonthProjection).toBe(true);
  });
});
