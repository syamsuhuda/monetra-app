import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as supabaseModule from '../../lib/supabase';
import { signAuthToken } from '../../services/authService';
import { TransactionService } from '../../services/transactionService';
import type { UserRecord } from '../../types/domain';
import type { Env } from '../../types/env';

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: 'test-web-sync-secret-1234567890',
  APP_USER_ID: 'user-sync-1',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-helium',
  AI_VISION_MODEL: 'gemini-helium',
  AI_FALLBACK_MODEL: 'gemini-3.8-flash',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: 'user-sync-1',
  phone_number: 'monetra-owner',
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

interface MutableMockDb {
  wallets: Array<Record<string, unknown>>;
  transactions: Array<Record<string, unknown>>;
  debts: Array<Record<string, unknown>>;
  debt_payments: Array<Record<string, unknown>>;
  receivables: Array<Record<string, unknown>>;
  category_budgets: Array<Record<string, unknown>>;
  recurring_bills: Array<Record<string, unknown>>;
  recurring_bill_payments: Array<Record<string, unknown>>;
  wallet_reconciliations: Array<Record<string, unknown>>;
  chat_messages: Array<Record<string, unknown>>;
  pending_receipts: Array<Record<string, unknown>>;
  pending_balance_adjustments: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
  users: Record<string, unknown>;
  failTable?: string;
}

function makeMockSupabase(db: MutableMockDb) {
  const buildQuery = (table: string, opts?: { count?: string; head?: boolean }) => {
    let rows: Array<Record<string, unknown>> =
      table === 'users'
        ? [db.users]
        : [...((db[table as keyof MutableMockDb] as Array<Record<string, unknown>>) ?? [])];

    const builder: Record<string, unknown> = {
      eq: (col: string, val: unknown) => {
        if (table !== 'users') {
          rows = rows.filter((r) => (r[col] ?? db.users.id) === val || col === 'user_id');
        }
        if (table === 'pending_balance_adjustments' && col === 'status') {
          rows = rows.filter((r) => r.status === val);
        }
        return builder;
      },
      is: (col: string, val: unknown) => {
        rows = rows.filter((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        rows = rows.filter((r) => vals.includes(r[col]));
        return builder;
      },
      order: () => builder,
      limit: (n: number) => {
        rows = rows.slice(0, n);
        return builder;
      },
      maybeSingle: async () => {
        if (table === 'app_security_settings') {
          return { data: null, error: null };
        }
        if (db.failTable === table) {
          return { data: null, error: { code: 'XX000', message: 'secret internal detail' } };
        }
        return { data: rows[0] ?? null, error: null };
      },
      then: (resolve: (val: unknown) => unknown) => {
        if (db.failTable === table) {
          return Promise.resolve(
            resolve({ data: null, count: null, error: { code: 'XX000', message: 'secret internal detail' } })
          );
        }
        return Promise.resolve(
          resolve({
            data: opts?.head ? null : rows,
            count: opts?.count ? rows.length : undefined,
            error: null,
          })
        );
      },
    };
    return builder;
  };

  return {
    from: vi.fn((table: string) => ({
      select: (_cols: string, opts?: { count?: string; head?: boolean }) =>
        buildQuery(table, opts),
    })),
  };
}

function createInitialDb(): MutableMockDb {
  return {
    wallets: [
      {
        id: 'w-bca',
        name: 'BCA Rahasia',
        type: 'bank',
        current_balance: 9876543,
        is_archived: false,
        is_emergency_fund: false,
        last_reconciled_at: null,
      },
    ],
    transactions: [
      {
        id: 'tx-1',
        amount: 45000,
        type: 'expense',
        wallet_id: 'w-bca',
        category_id: 'c-1',
        description: 'Kopi Kenangan Rahasia',
        transaction_date: '2026-12-22T01:00:00Z',
        deleted_at: null,
        created_at: '2026-12-22T01:00:00Z',
      },
    ],
    debts: [],
    debt_payments: [],
    receivables: [],
    category_budgets: [],
    recurring_bills: [],
    recurring_bill_payments: [],
    wallet_reconciliations: [],
    chat_messages: [
      {
        id: 'msg-1',
        role: 'user',
        content: 'Pesan sensitif privat Bos',
        created_at: '2026-12-22T01:00:00Z',
        image_path: null,
        image_pruned: false,
        tx_meta: null,
      },
    ],
    pending_receipts: [],
    pending_balance_adjustments: [],
    categories: [],
    users: {
      id: 'user-sync-1',
      default_wallet_id: 'w-bca',
      payment_accounts: [{ id: 'pa-1', label: 'BCA', accountNumber: '1234567890' }],
      emergency_fund_target_months: 6,
    },
  };
}

describe('GET /api/v1/web/sync-state', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = createApp();
    const res = await app.request('/api/v1/web/sync-state', { method: 'GET' }, WEB_ENV);
    expect(res.status).toBe(401);
  });

  it('returns opaque domain versions with Cache-Control: no-store and tracks INSERT/UPDATE/DELETE/reset accurately', async () => {
    const db = createInitialDb();
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(
      () => makeMockSupabase(db) as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const app = createApp();

    const getState = async () => {
      const res = await app.request(
        '/api/v1/web/sync-state',
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        WEB_ENV
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      const rawText = await res.text();
      // Privacy check: zero balances, wallet names, descriptions, or chat text leaked
      expect(rawText).not.toContain('9876543');
      expect(rawText).not.toContain('BCA Rahasia');
      expect(rawText).not.toContain('Kopi Kenangan');
      expect(rawText).not.toContain('Pesan sensitif');
      expect(rawText).not.toContain('1234567890');
      return JSON.parse(rawText) as {
        financeVersion: string;
        chatVersion: string;
        settingsVersion: string;
      };
    };

    const s0 = await getState();
    expect(s0.financeVersion).toMatch(/^v1_[0-9a-f]{24}$/);
    expect(s0.chatVersion).toMatch(/^v1_[0-9a-f]{24}$/);
    expect(s0.settingsVersion).toMatch(/^v1_[0-9a-f]{24}$/);

    // Identical state -> deterministic identical hashes
    const s0Repeat = await getState();
    expect(s0Repeat).toEqual(s0);

    // Chat-only INSERT -> changes ONLY chatVersion
    db.chat_messages.push({
      id: 'msg-2',
      role: 'model',
      content: 'Balasan baru',
      created_at: '2026-12-22T01:01:00Z',
      image_path: null,
      image_pruned: false,
      tx_meta: null,
    });
    const s1 = await getState();
    expect(s1.chatVersion).not.toBe(s0.chatVersion);
    expect(s1.financeVersion).toBe(s0.financeVersion);
    expect(s1.settingsVersion).toBe(s0.settingsVersion);

    // Chat reset (DELETE all) -> changes chatVersion again
    db.chat_messages = [];
    const s2 = await getState();
    expect(s2.chatVersion).not.toBe(s1.chatVersion);
    expect(s2.financeVersion).toBe(s0.financeVersion);

    // Transaction UPDATE (edit description/amount) -> changes financeVersion only
    db.transactions[0].description = 'Kopi Tuku';
    const s3 = await getState();
    expect(s3.financeVersion).not.toBe(s2.financeVersion);
    expect(s3.chatVersion).toBe(s2.chatVersion);
    expect(s3.settingsVersion).toBe(s2.settingsVersion);

    // Transaction soft DELETE -> changes financeVersion again
    db.transactions[0].deleted_at = '2026-12-22T01:05:00Z';
    const s4 = await getState();
    expect(s4.financeVersion).not.toBe(s3.financeVersion);

    // Settings UPDATE (payment accounts) -> changes settingsVersion only
    db.users.payment_accounts = [{ id: 'pa-2', label: 'GoPay', accountNumber: '081234' }];
    const s5 = await getState();
    expect(s5.settingsVersion).not.toBe(s4.settingsVersion);
    expect(s5.chatVersion).toBe(s4.chatVersion);
  });

  it('returns 503 safely without leaking internal DB errors when a query fails', async () => {
    const db = createInitialDb();
    db.failTable = 'wallets';
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(
      () => makeMockSupabase(db) as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const app = createApp();

    const res = await app.request(
      '/api/v1/web/sync-state',
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
      WEB_ENV
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const body = await res.text();
    expect(body).not.toContain('secret internal detail');
  });
});
