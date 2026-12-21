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
  full_name: 'Bos',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

interface MutableRpcState {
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
  txMaxUpdatedAt: string | null;
  txMaxDeletedAt: string | null;
  rpcError?: { code?: string; message?: string } | null;
  rpcEmpty?: boolean;
}

function buildRpcPayload(db: MutableRpcState) {
  return {
    wallets: db.wallets,
    txActiveCount: db.transactions.filter((t) => t.deleted_at == null).length,
    txTotalCount: db.transactions.length,
    txMaxUpdatedAt: db.txMaxUpdatedAt,
    txMaxDeletedAt: db.txMaxDeletedAt,
    txRecent: db.transactions.slice(0, 50),
    debts: db.debts,
    debtPaymentsCount: db.debt_payments.length,
    debtPaymentsLatest: db.debt_payments.slice(0, 1),
    receivables: db.receivables,
    budgets: db.category_budgets,
    recurringBills: db.recurring_bills,
    recurringPaymentsCount: db.recurring_bill_payments.length,
    recurringPaymentsLatest: db.recurring_bill_payments.slice(0, 1),
    reconciliationsCount: db.wallet_reconciliations.length,
    reconciliationsLatest: db.wallet_reconciliations.slice(0, 1),
    chatCount: db.chat_messages.length,
    chatRecent: db.chat_messages.slice(0, 30),
    pendingReceipts: db.pending_receipts,
    pendingAdjustments: db.pending_balance_adjustments,
    userPrefs: db.users,
    categories: db.categories,
  };
}

function makeMockSupabase(db: MutableRpcState) {
  const rpc = vi.fn(async (fnName: string) => {
    if (fnName === 'get_user_sync_state') {
      if (db.rpcError) {
        return { data: null, error: db.rpcError };
      }
      if (db.rpcEmpty) {
        return { data: null, error: null };
      }
      return { data: buildRpcPayload(db), error: null };
    }
    return { data: null, error: null };
  });

  const from = vi.fn((table: string) => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => {
          if (table === 'app_security_settings') {
            return { data: null, error: null };
          }
          return { data: null, error: null };
        },
      }),
    }),
  }));

  return { rpc, from };
}

function createInitialDb(): MutableRpcState {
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
        updated_at: '2026-12-22T01:00:00Z',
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
      default_wallet_id: 'w-bca',
      payment_accounts: [{ id: 'pa-1', label: 'BCA', accountNumber: '1234567890' }],
      emergency_fund_target_months: 6,
    },
    txMaxUpdatedAt: '2026-12-22T01:00:00Z',
    txMaxDeletedAt: null,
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

  it('calls get_user_sync_state RPC exactly once per poll, hides private data, and tracks INSERT/UPDATE/DELETE/reset', async () => {
    const db = createInitialDb();
    const mockDb = makeMockSupabase(db);
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(
      () => mockDb as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const app = createApp();

    const getState = async () => {
      mockDb.rpc.mockClear();
      const res = await app.request(
        '/api/v1/web/sync-state',
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        WEB_ENV
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      expect(mockDb.rpc).toHaveBeenCalledTimes(1);
      expect(mockDb.rpc).toHaveBeenCalledWith('get_user_sync_state', {
        p_user_id: MOCK_USER.id,
      });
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

    // Transaction UPDATE (even beyond recent window via txMaxUpdatedAt) -> changes financeVersion only
    db.txMaxUpdatedAt = '2026-12-22T01:04:00Z';
    const s3 = await getState();
    expect(s3.financeVersion).not.toBe(s2.financeVersion);
    expect(s3.chatVersion).toBe(s2.chatVersion);
    expect(s3.settingsVersion).toBe(s2.settingsVersion);

    // Transaction soft DELETE -> changes financeVersion again
    db.transactions[0].deleted_at = '2026-12-22T01:05:00Z';
    db.txMaxDeletedAt = '2026-12-22T01:05:00Z';
    const s4 = await getState();
    expect(s4.financeVersion).not.toBe(s3.financeVersion);

    // Settings UPDATE (payment accounts) -> changes settingsVersion only
    db.users.payment_accounts = [{ id: 'pa-2', label: 'GoPay', accountNumber: '081234' }];
    const s5 = await getState();
    expect(s5.settingsVersion).not.toBe(s4.settingsVersion);
    expect(s5.chatVersion).toBe(s4.chatVersion);
  });

  it('fails closed with 503 without leaking internal DB errors when RPC fails or returns empty payload', async () => {
    const db = createInitialDb();
    db.rpcError = { code: 'XX000', message: 'secret internal detail' };
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(
      () => makeMockSupabase(db) as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const app = createApp();

    const errRes = await app.request(
      '/api/v1/web/sync-state',
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
      WEB_ENV
    );
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get('Cache-Control')).toContain('no-store');
    expect(await errRes.text()).not.toContain('secret internal detail');

    db.rpcError = null;
    db.rpcEmpty = true;
    const emptyRes = await app.request(
      '/api/v1/web/sync-state',
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
      WEB_ENV
    );
    expect(emptyRes.status).toBe(503);
    expect(emptyRes.headers.get('Cache-Control')).toContain('no-store');
  });
});
