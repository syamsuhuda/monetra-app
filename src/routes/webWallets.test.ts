import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from '../services/authService';
import { TransactionService } from '../services/transactionService';
import type { UserRecord } from '../types/domain';
import type { Env } from '../types/env';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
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
  full_name: 'Syamsu Huda',
  default_wallet_id: '11111111-1111-4111-8111-111111111111',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

interface MockWalletRow {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  type: 'cash' | 'bank' | 'ewallet' | 'investment';
  initial_balance: number;
  current_balance: number;
  is_archived: boolean;
  is_emergency_fund?: boolean;
  archived_at: string | null;
  last_reconciled_at: string | null;
  ledger_baseline_synced?: boolean;
}

function makeStatefulWalletSupabase(initialWallets: MockWalletRow[], defaultWalletId: string | null) {
  const wallets = initialWallets.map((w) => ({ ...w }));
  let currentDefaultId = defaultWalletId;
  let insertedPayloads: Array<Record<string, unknown>> = [];

  const from = vi.fn((table: string) => {
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }

    if (table === 'users') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { default_wallet_id: currentDefaultId },
              error: null,
            }),
          }),
        }),
        update: (patch: { default_wallet_id?: string | null }) => ({
          eq: async () => {
            if (patch.default_wallet_id !== undefined) {
              currentDefaultId = patch.default_wallet_id;
            }
            return { error: null };
          },
        }),
      };
    }

    if (table === 'wallets') {
      return {
        select: () => {
          const filters: Record<string, unknown> = {};
          const builder: Record<string, unknown> = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return builder;
            },
            order() {
              return builder;
            },
            maybeSingle: async () => {
              const matched = wallets.find((w) =>
                Object.entries(filters).every(([k, v]) => w[k as keyof MockWalletRow] === v)
              );
              return { data: matched ?? null, error: null };
            },
            then(resolve: (res: { data: MockWalletRow[]; error: null }) => void) {
              const matched = wallets.filter((w) =>
                Object.entries(filters).every(([k, v]) => w[k as keyof MockWalletRow] === v)
              );
              resolve({ data: matched, error: null });
            },
          };
          return builder;
        },
        insert: (payload: Record<string, unknown>) => {
          insertedPayloads.push(payload);
          const created: MockWalletRow = {
            id: `99999999-9999-4999-8999-${String(wallets.length + 1).padStart(12, '0')}`,
            user_id: String(payload.user_id),
            name: String(payload.name),
            slug: String(payload.slug),
            type: (payload.type as MockWalletRow['type']) ?? 'bank',
            initial_balance: Number(payload.initial_balance ?? 0),
            current_balance: Number(payload.current_balance ?? 0),
            is_archived: Boolean(payload.is_archived ?? false),
            archived_at: null,
            last_reconciled_at: null,
            ledger_baseline_synced: Boolean(payload.ledger_baseline_synced ?? true),
          };
          wallets.push(created);
          return {
            select: () => ({
              single: async () => ({ data: created, error: null }),
            }),
          };
        },
        update: (patch: Record<string, unknown>) => {
          const filters: Record<string, unknown> = {};
          const builder: Record<string, unknown> = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return builder;
            },
            select: () => ({
              single: async () => {
                const target = wallets.find((w) =>
                  Object.entries(filters).every(([k, v]) => w[k as keyof MockWalletRow] === v)
                );
                if (!target) return { data: null, error: { code: 'PGRST116' } };
                Object.assign(target, patch);
                return { data: target, error: null };
              },
            }),
          };
          return builder;
        },
      };
    }

    throw new Error(`Unexpected table ${table}`);
  });

  const rpc = vi.fn(async (fnName: string, args: Record<string, unknown>) => {
    if (fnName === 'archive_wallet_atomic') {
      const targetId = String(args.p_wallet_id);
      const target = wallets.find(
        (w) => w.id === targetId && w.user_id === String(args.p_user_id)
      );
      if (!target) {
        return { data: null, error: { code: 'P0001', message: 'WALLET_NOT_FOUND' } };
      }
      if (target.current_balance !== 0) {
        return {
          data: null,
          error: { code: 'P0001', message: 'WALLET_BALANCE_NOT_ZERO' },
        };
      }
      const activeList = wallets.filter((w) => !w.is_archived);
      if (activeList.length <= 1) {
        return {
          data: null,
          error: { code: 'P0001', message: 'LAST_ACTIVE_WALLET' },
        };
      }
      target.is_archived = true;
      target.archived_at = new Date().toISOString();
      if (currentDefaultId === targetId) {
        const nextDef = wallets.find((w) => !w.is_archived && w.id !== targetId);
        currentDefaultId = nextDef?.id ?? null;
      }
      return {
        data: {
          archivedWalletId: targetId,
          newDefaultWalletId: currentDefaultId,
          alreadyArchived: false,
        },
        error: null,
      };
    }
    throw new Error(`Unexpected RPC ${fnName}`);
  });

  return {
    supabase: { from, rpc } as never,
    rpc,
    getState: () => ({ wallets, currentDefaultId, insertedPayloads }),
  };
}

describe('Web Wallets Management API (/api/v1/web/wallets)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates wallet with initial_balance = current_balance (drift=0) and rejects duplicate active names (409)', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const W_BCA = '11111111-1111-4111-8111-111111111111';
    const mock = makeStatefulWalletSupabase(
      [
        {
          id: W_BCA,
          user_id: AUTH_USER_ID,
          name: 'BCA',
          slug: 'bca',
          type: 'bank',
          initial_balance: 1_000_000,
          current_balance: 1_000_000,
          is_archived: false,
          archived_at: null,
          last_reconciled_at: null,
        },
      ],
      W_BCA
    );
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mock.supabase);

    const createRes = await app.request(
      '/api/v1/web/wallets',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Bank Jago',
          initialBalance: 250_000,
          type: 'bank',
        }),
      },
      WEB_ENV
    );
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      wallet: { name: string; initialBalance: number; currentBalance: number };
    };
    expect(createdBody.wallet.name).toBe('Bank Jago');
    expect(createdBody.wallet.initialBalance).toBe(250_000);
    expect(createdBody.wallet.currentBalance).toBe(250_000);
    expect(mock.getState().insertedPayloads[0]).toMatchObject({
      initial_balance: 250_000,
      current_balance: 250_000,
      ledger_baseline_synced: true,
    });

    // Reject duplicate case-insensitive active wallet name
    const dupRes = await app.request(
      '/api/v1/web/wallets',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'bca',
          initialBalance: 0,
        }),
      },
      WEB_ENV
    );
    expect(dupRes.status).toBe(409);
  });

  it('guards archiving: rejects non-zero balance (400), rejects last active wallet (400), and sets default wallet', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const W_BCA = '11111111-1111-4111-8111-111111111111';
    const W_OVO = '22222222-2222-4222-8222-222222222222';
    const W_OLD = '33333333-3333-4333-8333-333333333333';

    const mock = makeStatefulWalletSupabase(
      [
        {
          id: W_BCA,
          user_id: AUTH_USER_ID,
          name: 'BCA',
          slug: 'bca',
          type: 'bank',
          initial_balance: 500_000,
          current_balance: 500_000,
          is_archived: false,
          archived_at: null,
          last_reconciled_at: null,
        },
        {
          id: W_OVO,
          user_id: AUTH_USER_ID,
          name: 'OVO',
          slug: 'ovo',
          type: 'ewallet',
          initial_balance: 0,
          current_balance: 0,
          is_archived: false,
          archived_at: null,
          last_reconciled_at: null,
        },
        {
          id: W_OLD,
          user_id: AUTH_USER_ID,
          name: 'LinkAja',
          slug: 'linkaja',
          type: 'ewallet',
          initial_balance: 0,
          current_balance: 0,
          is_archived: true,
          archived_at: '2026-10-01T00:00:00.000Z',
          last_reconciled_at: null,
        },
      ],
      W_BCA
    );
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mock.supabase);

    // 1. Reject archive when balance != 0
    const nonZeroRes = await app.request(
      `/api/v1/web/wallets/${W_BCA}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isArchived: true }),
      },
      WEB_ENV
    );
    expect(nonZeroRes.status).toBe(400);

    // 2. Archive zero-balance OVO succeeds via atomic archive_wallet_atomic RPC
    const archiveOvoRes = await app.request(
      `/api/v1/web/wallets/${W_OVO}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isArchived: true }),
      },
      WEB_ENV
    );
    expect(archiveOvoRes.status).toBe(200);
    expect(mock.rpc).toHaveBeenCalledWith('archive_wallet_atomic', {
      p_user_id: AUTH_USER_ID,
      p_wallet_id: W_OVO,
    });

    // 3. Reject archiving the last active wallet (even if balance becomes 0)
    mock.getState().wallets[0].current_balance = 0;
    const lastWalletRes = await app.request(
      `/api/v1/web/wallets/${W_BCA}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isArchived: true }),
      },
      WEB_ENV
    );
    expect(lastWalletRes.status).toBe(400);

    // 4. Reject set-default on archived wallet, accept on active wallet
    const archivedDefaultRes = await app.request(
      `/api/v1/web/wallets/${W_OLD}/set-default`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(archivedDefaultRes.status).toBe(400);

    // Reactivate OVO then set as default
    await app.request(
      `/api/v1/web/wallets/${W_OVO}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isArchived: false }),
      },
      WEB_ENV
    );
    const setDefRes = await app.request(
      `/api/v1/web/wallets/${W_OVO}/set-default`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(setDefRes.status).toBe(200);
    expect(mock.getState().currentDefaultId).toBe(W_OVO);
  });

  it('supports isEmergencyFund on POST/PATCH /wallets, rejects archived emergency flag, and updates PATCH /dashboard/emergency-fund-target', async () => {
    const W_BCA = '11111111-1111-4111-8111-111111111111';
    const W_ARCH = '22222222-2222-4222-8222-222222222222';
    let targetMonthsState = 6;

    const mock = makeStatefulWalletSupabase(
      [
        {
          id: W_BCA,
          user_id: AUTH_USER_ID,
          name: 'BCA',
          slug: 'bca',
          type: 'bank',
          initial_balance: 5_000_000,
          current_balance: 5_000_000,
          is_archived: false,
          is_emergency_fund: false,
          archived_at: null,
          last_reconciled_at: null,
        },
        {
          id: W_ARCH,
          user_id: AUTH_USER_ID,
          name: 'Lama',
          slug: 'lama',
          type: 'bank',
          initial_balance: 0,
          current_balance: 0,
          is_archived: true,
          is_emergency_fund: false,
          archived_at: '2026-01-01T00:00:00.000Z',
          last_reconciled_at: null,
        },
      ],
      W_BCA
    );

    // Extend mock users.update().eq().select().single() for emergency-fund-target endpoint
    const origSupabase = mock.supabase as unknown as {
      from: (table: string) => unknown;
      rpc: unknown;
    };
    const extendedSupabase = {
      ...origSupabase,
      from: vi.fn((table: string) => {
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    default_wallet_id: mock.getState().currentDefaultId,
                    emergency_fund_target_months: targetMonthsState,
                  },
                  error: null,
                }),
              }),
            }),
            update: (patch: {
              default_wallet_id?: string | null;
              emergency_fund_target_months?: number;
            }) => ({
              eq: () => ({
                select: () => ({
                  single: async () => {
                    if (patch.emergency_fund_target_months !== undefined) {
                      targetMonthsState = patch.emergency_fund_target_months;
                    }
                    return {
                      data: { emergency_fund_target_months: targetMonthsState },
                      error: null,
                    };
                  },
                }),
                then: (resolve: (v: { error: null }) => void) =>
                  resolve({ error: null }),
              }),
            }),
          };
        }
        return origSupabase.from(table);
      }),
    };

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      extendedSupabase as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );

    const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
    const app = createApp();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Toggle BCA to isEmergencyFund: true
    const patchEfRes = await app.request(
      `/api/v1/web/wallets/${W_BCA}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ isEmergencyFund: true }),
      },
      WEB_ENV
    );
    expect(patchEfRes.status).toBe(200);
    const patchEfBody = (await patchEfRes.json()) as {
      wallet: { isEmergencyFund: boolean };
    };
    expect(patchEfBody.wallet.isEmergencyFund).toBe(true);

    // 2. Reject setting isEmergencyFund: true on archived wallet
    const archEfRes = await app.request(
      `/api/v1/web/wallets/${W_ARCH}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ isEmergencyFund: true }),
      },
      WEB_ENV
    );
    expect(archEfRes.status).toBe(400);

    // 3. PATCH /dashboard/emergency-fund-target validates 1..60 and persists
    const badTarget0 = await app.request(
      '/api/v1/web/dashboard/emergency-fund-target',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ targetMonths: 0 }),
      },
      WEB_ENV
    );
    expect(badTarget0.status).toBe(400);

    const badTarget61 = await app.request(
      '/api/v1/web/dashboard/emergency-fund-target',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ targetMonths: 61 }),
      },
      WEB_ENV
    );
    expect(badTarget61.status).toBe(400);

    const okTarget = await app.request(
      '/api/v1/web/dashboard/emergency-fund-target',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ targetMonths: 12 }),
      },
      WEB_ENV
    );
    expect(okTarget.status).toBe(200);
    expect(await okTarget.json()).toEqual({ ok: true, targetMonths: 12 });
    expect(targetMonthsState).toBe(12);
  });
});
