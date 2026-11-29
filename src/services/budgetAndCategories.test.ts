import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import {
  EXPENSE_CATEGORIES as BACKEND_EXPENSE_CATEGORIES,
  INCOME_CATEGORIES as BACKEND_INCOME_CATEGORIES,
  normalizeExpenseCategory,
} from '../constants/categories';
import {
  EXPENSE_CATEGORIES as FRONTEND_EXPENSE_CATEGORIES,
  INCOME_CATEGORIES as FRONTEND_INCOME_CATEGORIES,
} from '../../web/src/constants/categories';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from './authService';
import { BotOrchestrator } from './botOrchestrator';
import {
  checkExpenseBudgetWarnings,
  computeBudgetStatus,
} from './budgetWarningService';
import { TransactionService } from './transactionService';
import type { CategoryRecord, UserRecord, WalletRecord } from '../types/domain';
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
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const MOCK_WALLET: WalletRecord = {
  id: 'w-bca',
  user_id: AUTH_USER_ID,
  name: 'BCA',
  slug: 'bca',
  type: 'bank',
  initial_balance: 2000000,
  current_balance: 2000000,
  is_archived: false,
};

const MOCK_FOOD_CAT: CategoryRecord = {
  id: 'cat-food',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense',
  icon: '🍔',
  color: '#F97316',
};

describe('Canonical Categories & Synchronization', () => {
  it('keeps backend and frontend EXPENSE_CATEGORIES & INCOME_CATEGORIES 100% identical', () => {
    expect([...BACKEND_EXPENSE_CATEGORIES]).toEqual([
      ...FRONTEND_EXPENSE_CATEGORIES,
    ]);
    expect([...BACKEND_INCOME_CATEGORIES]).toEqual([
      ...FRONTEND_INCOME_CATEGORIES,
    ]);
  });

  it('normalizes legacy synonyms deterministically and falls back to Lainnya', () => {
    expect(normalizeExpenseCategory('makanan')).toBe('Makanan & Minuman');
    expect(normalizeExpenseCategory('kuliner')).toBe('Makanan & Minuman');
    expect(normalizeExpenseCategory('kopi')).toBe('Makanan & Minuman');
    expect(normalizeExpenseCategory('transport')).toBe('Transportasi');
    expect(normalizeExpenseCategory('ojol')).toBe('Transportasi');
    expect(normalizeExpenseCategory('bensin')).toBe('Transportasi');
    expect(normalizeExpenseCategory('tagihan listrik')).toBe('Tagihan & Utilitas');
    expect(normalizeExpenseCategory('tidak-dikenal-xyz')).toBe('Lainnya');
    expect(normalizeExpenseCategory(undefined)).toBe('Lainnya');
  });
});

describe('Budget Status Boundary Calculations', () => {
  it('evaluates safe (<80), warning (80..99.9), and exceeded (>=100) accurately', () => {
    const limit = 1_000_000;

    const at79_9 = computeBudgetStatus(799_000, limit);
    expect(at79_9.percentage).toBe(79.9);
    expect(at79_9.status).toBe('safe');

    const at80_0 = computeBudgetStatus(800_000, limit);
    expect(at80_0.percentage).toBe(80.0);
    expect(at80_0.status).toBe('warning');

    const at99_9 = computeBudgetStatus(999_000, limit);
    expect(at99_9.percentage).toBe(99.9);
    expect(at99_9.status).toBe('warning');

    const at100_0 = computeBudgetStatus(1_000_000, limit);
    expect(at100_0.percentage).toBe(100.0);
    expect(at100_0.status).toBe('exceeded');
  });
});

describe('Budget Warnings in Expense Recording & Fail-Open Behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends warning & exceeded messages automatically on fast-path expense recording', async () => {
    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'category_budgets') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [
                    { category: 'Makanan & Minuman', monthly_limit: 500_000 },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'transactions') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    gte: () => ({
                      lt: async () => ({
                        data: [
                          {
                            amount: 450_000,
                            categories: { name: 'Makanan & Minuman' },
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const fakeTxService = {
      resolveWallet: vi.fn().mockResolvedValue({ wallet: MOCK_WALLET }),
      resolveCategory: vi.fn().mockResolvedValue(MOCK_FOOD_CAT),
      recordTransaction: vi.fn().mockResolvedValue({
        duplicate: false,
        transaction_id: 'tx-1',
        wallet_name: 'BCA',
        wallet_balance: 1_950_000,
        total_balance: 1_950_000,
      }),
      getSupabaseClient: () => mockSupabase,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(fakeTxService);
    const result = await orchestrator.processMessage({
      user: MOCK_USER,
      text: 'Kopi 50rb bca',
      source: 'web',
      externalMessageId: 'web_msg_1',
    });

    expect(result.kind).toBe('reply');
    if (result.kind === 'reply') {
      expect(result.text).toContain('⚠️ Batas Makanan & Minuman sudah terpakai 90%');
      expect(result.text).toContain('Rp450.000 / Rp500.000');
    }
  });

  it('fails open (returns []) if budget query errors so transaction recording never fails', async () => {
    const errorSupabase = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            in: async () => ({
              data: null,
              error: { message: 'connection timeout' },
            }),
          }),
        }),
      })),
    };

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = await checkExpenseBudgetWarnings(
      errorSupabase as never,
      AUTH_USER_ID,
      ['Makanan & Minuman']
    );
    expect(warnings).toEqual([]);
    expect(consoleSpy).toHaveBeenCalled();
  });
});

describe('PUT /api/v1/web/budgets Validation', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects non-canonical categories and non-integer/negative limits with 400, and accepts valid payload', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    const invalidPayloads = [
      { category: 'Kategori Ngasal', monthlyLimit: 500000 },
      { category: 'Makanan & Minuman', monthlyLimit: 0 },
      { category: 'Makanan & Minuman', monthlyLimit: -100000 },
      { category: 'Makanan & Minuman', monthlyLimit: 12500.5 },
      { category: 'Makanan & Minuman', monthlyLimit: '500000' },
    ];

    for (const payload of invalidPayloads) {
      const res = await app.request(
        '/api/v1/web/budgets',
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        WEB_ENV
      );
      expect(res.status).toBe(400);
    }

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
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
        return {
          upsert: () => ({
            select: () => ({
              single: async () => ({
                data: {
                  id: 'b-1',
                  category: 'Makanan & Minuman',
                  monthly_limit: 1500000,
                },
                error: null,
              }),
            }),
          }),
        };
      }),
    } as never);

    const okRes = await app.request(
      '/api/v1/web/budgets',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          category: 'Makanan & Minuman',
          monthlyLimit: 1500000,
        }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      budget: { id: string; category: string; monthlyLimit: number };
    };
    expect(body.budget).toEqual({
      id: 'b-1',
      category: 'Makanan & Minuman',
      monthlyLimit: 1500000,
    });
  });
});
