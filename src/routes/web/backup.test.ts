import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as supabaseModule from '../../lib/supabase';
import * as securityAlertModule from '../../services/securityAlertService';
import { signAuthToken } from '../../services/authService';
import { TransactionService } from '../../services/transactionService';
import type { UserRecord } from '../../types/domain';
import type { Env } from '../../types/env';

vi.mock('../../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-backup-auth-secret-12345';
const AUTH_USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_ID = '22222222-2222-4222-8222-222222222222';
const CAT_ID = '33333333-3333-4333-8333-333333333333';
const TX_ID = '44444444-4444-4444-8444-444444444444';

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
  default_wallet_id: WALLET_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const SAMPLE_SNAPSHOT = {
  schemaVersion: 1,
  exportedAt: '2026-11-24T07:00:00.000Z',
  userPreferences: { defaultWalletId: WALLET_ID },
  systemCategoryRefs: [{ id: CAT_ID, name: 'Makanan', slug: 'makanan', type: 'expense' }],
  counts: {
    wallets: 1,
    categories: 0,
    paymentAccounts: 0,
    savingsGoals: 0,
    budgets: 0,
    receivables: 0,
    debts: 0,
    transactions: 1,
    debtPayments: 0,
    walletReconciliations: 0,
  },
  data: {
    wallets: [
      {
        id: WALLET_ID,
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 1_000_000,
        current_balance: 950_000,
        is_archived: false,
      },
    ],
    categories: [],
    paymentAccounts: [],
    savingsGoals: [],
    budgets: [],
    receivables: [],
    debts: [],
    transactions: [
      {
        id: TX_ID,
        wallet_id: WALLET_ID,
        category_id: CAT_ID,
        type: 'expense',
        amount: 50_000,
        description: 'Kopi',
        source: 'web',
      },
    ],
    debtPayments: [],
    walletReconciliations: [],
  },
};

interface MockOptions {
  pinLockedUntil?: string | null;
  isHardLocked?: boolean;
  failedAttemptResult?: {
    is_locked: boolean;
    is_hard_locked?: boolean;
    lockout_level?: number;
    failed_attempts: number;
    locked_until: string | null;
    retry_after_seconds?: number;
    attempts_until_next_lockout?: number;
    attempts_until_hard_lock?: number;
    should_send_alert?: boolean;
    alert_level?: number;
    hard_locked_at?: string | null;
  };
  exportRpcResult?: { data: unknown; error: { message: string } | null };
  restoreRpcResult?: { data: unknown; error: { message: string } | null };
}

function makeMockSupabase(options: MockOptions = {}) {
  const rpc = vi.fn(async (fnName: string) => {
    if (fnName === 'record_pin_failure_atomic' || fnName === 'record_failed_pin_attempt') {
      return {
        data: options.failedAttemptResult ?? {
          is_locked: false,
          is_hard_locked: false,
          lockout_level: 0,
          failed_attempts: 1,
          locked_until: null,
          retry_after_seconds: 0,
          attempts_until_next_lockout: 4,
          attempts_until_hard_lock: 19,
          should_send_alert: false,
          alert_level: 0,
          hard_locked_at: null,
        },
        error: null,
      };
    }
    if (fnName === 'reset_pin_lockout_atomic' || fnName === 'reset_pin_lockout') {
      return {
        data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
        error: null,
      };
    }
    if (fnName === 'export_user_backup_snapshot') {
      return options.exportRpcResult ?? { data: SAMPLE_SNAPSHOT, error: null };
    }
    if (fnName === 'restore_user_backup_atomic') {
      return (
        options.restoreRpcResult ?? {
          data: {
            restoredAt: '2026-11-24T08:00:00.000Z',
            restoredCounts: SAMPLE_SNAPSHOT.counts,
          },
          error: null,
        }
      );
    }
    return { data: null, error: null };
  });

  const from = vi.fn((table: string) => {
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: {
                user_id: AUTH_USER_ID,
                pin_hash: null,
                recovery_email: null,
                token_version: 1,
                failed_pin_attempts: options.isHardLocked ? 20 : 0,
                pin_locked_until: options.pinLockedUntil ?? null,
                pin_lockout_count: options.isHardLocked ? 4 : 0,
                lockout_level: options.isHardLocked ? 4 : 0,
                is_hard_locked: Boolean(options.isHardLocked),
                hard_locked_at: options.isHardLocked ? '2026-11-24T07:30:00.000Z' : null,
              },
              error: null,
            }),
          }),
        }),
      };
    }

    if (table === 'users') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { payment_accounts: [{ id: 'acc-1' }] },
              error: null,
            }),
          }),
        }),
      };
    }

    return {
      select: () => ({
        eq: async () => ({
          count: table === 'wallets' ? 2 : table === 'transactions' ? 15 : 0,
          error: null,
        }),
      }),
    };
  });

  return { rpc, from };
}

async function makeBearerHeader(): Promise<Record<string, string>> {
  const { token } = await signAuthToken(AUTH_SECRET, AUTH_USER_ID);
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

describe('Web Backup & Restore API Routes (/api/v1/web/backup/*)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /backup/export rejects wrong PIN with 401 INVALID_PIN and returns remainingAttempts', async () => {
    const mockDb = makeMockSupabase();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDb as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const app = createApp();
    const res = await app.request(
      '/api/v1/web/backup/export',
      {
        method: 'POST',
        headers: await makeBearerHeader(),
        body: JSON.stringify({ pin: '000000' }),
      },
      WEB_ENV
    );

    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const json = (await res.json()) as { code: string; remainingAttempts: number };
    expect(json.code).toBe('INVALID_PIN');
    expect(json.remainingAttempts).toBe(4);
    expect(mockDb.rpc).not.toHaveBeenCalledWith('export_user_backup_snapshot', expect.anything());
  });

  it('POST /backup/export returns 423 PIN_LOCKED when PIN is locked out', async () => {
    const futureLock = new Date(Date.now() + 300_000).toISOString();
    const mockDb = makeMockSupabase({ pinLockedUntil: futureLock });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDb as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const app = createApp();
    const res = await app.request(
      '/api/v1/web/backup/export',
      {
        method: 'POST',
        headers: await makeBearerHeader(),
        body: JSON.stringify({ pin: '123456' }),
      },
      WEB_ENV
    );

    expect(res.status).toBe(423);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('PIN_LOCKED');
  });

  it('POST /backup/export returns 423 PIN_HARD_LOCKED when PIN is hard-locked and dispatches Backup & Restore alert on lockout escalation', async () => {
    const hardMockDb = makeMockSupabase({ isHardLocked: true });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(hardMockDb as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const app = createApp();
    const hardRes = await app.request(
      '/api/v1/web/backup/export',
      {
        method: 'POST',
        headers: await makeBearerHeader(),
        body: JSON.stringify({ pin: '123456' }),
      },
      WEB_ENV
    );

    expect(hardRes.status).toBe(423);
    const hardJson = (await hardRes.json()) as {
      error: string;
      code: string;
      isHardLocked: boolean;
      recoveryMethods: string[];
    };
    expect(hardJson.error).toBe('PIN_HARD_LOCKED');
    expect(hardJson.code).toBe('PIN_HARD_LOCKED');
    expect(hardJson.isHardLocked).toBe(true);
    expect(hardJson.recoveryMethods).toEqual(['passkey', 'otp_email']);

    // Verify Step-Up PIN escalation triggers intrusion alert with source 'Backup & Restore'
    const alertSpy = vi
      .spyOn(securityAlertModule, 'dispatchPinIntrusionAlert')
      .mockResolvedValue({ telegramSent: true, emailSent: true });
    const escalateMockDb = makeMockSupabase({
      failedAttemptResult: {
        is_locked: true,
        is_hard_locked: false,
        lockout_level: 1,
        failed_attempts: 5,
        locked_until: new Date(Date.now() + 300_000).toISOString(),
        retry_after_seconds: 300,
        attempts_until_next_lockout: 0,
        attempts_until_hard_lock: 15,
        should_send_alert: true,
        alert_level: 1,
        hard_locked_at: null,
      },
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(escalateMockDb as never);

    const escRes = await app.request(
      '/api/v1/web/backup/export',
      {
        method: 'POST',
        headers: {
          ...(await makeBearerHeader()),
          'cf-connecting-ip': '203.0.113.88',
          'cf-ipcountry': 'ID',
        },
        body: JSON.stringify({ pin: '000000' }),
      },
      WEB_ENV
    );

    expect(escRes.status).toBe(423);
    expect(alertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        alertLevel: 1,
        failedAttempts: 5,
        source: 'Backup & Restore',
      })
    );
  });

  it('POST /backup/export returns snapshot with no-store headers on valid Step-Up PIN', async () => {
    const mockDb = makeMockSupabase();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDb as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const app = createApp();
    const res = await app.request(
      '/api/v1/web/backup/export',
      {
        method: 'POST',
        headers: await makeBearerHeader(),
        body: JSON.stringify({ pin: '123456' }),
      },
      WEB_ENV
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
    expect(res.headers.get('Pragma')).toBe('no-cache');
    const json = (await res.json()) as { snapshot: typeof SAMPLE_SNAPSHOT };
    expect(json.snapshot.schemaVersion).toBe(1);
    expect(json.snapshot.data.wallets).toHaveLength(1);
  });

  it('POST /backup/validate returns currentCounts vs backupCounts diff preview and rejects >5MB payload with 413', async () => {
    const mockDb = makeMockSupabase();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDb as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const app = createApp();
    const headers = await makeBearerHeader();

    const okRes = await app.request(
      '/api/v1/web/backup/validate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ snapshot: SAMPLE_SNAPSHOT }),
      },
      WEB_ENV
    );

    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      valid: boolean;
      currentCounts: { wallets: number; transactions: number; paymentAccounts: number };
      backupCounts: { wallets: number; transactions: number };
    };
    expect(okJson.valid).toBe(true);
    expect(okJson.currentCounts.wallets).toBe(2);
    expect(okJson.currentCounts.transactions).toBe(15);
    expect(okJson.currentCounts.paymentAccounts).toBe(1);
    expect(okJson.backupCounts.wallets).toBe(1);
    expect(okJson.backupCounts.transactions).toBe(1);

    // Oversized Content-Length -> HTTP 413
    const hugeRes = await app.request(
      '/api/v1/web/backup/validate',
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(6 * 1024 * 1024),
        },
        body: JSON.stringify({ snapshot: SAMPLE_SNAPSHOT }),
      },
      WEB_ENV
    );
    expect(hugeRes.status).toBe(413);
  });

  it('POST /backup/restore enforces PULIHKAN confirmation, maps drift to 422, and succeeds atomically when healthy', async () => {
    const app = createApp();
    const headers = await makeBearerHeader();

    // 1. Wrong confirmationText -> 400
    const mockDb1 = makeMockSupabase();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDb1 as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const badConfirm = await app.request(
      '/api/v1/web/backup/restore',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pin: '123456',
          confirmationText: 'SETUJU',
          snapshot: SAMPLE_SNAPSHOT,
        }),
      },
      WEB_ENV
    );
    expect(badConfirm.status).toBe(400);

    // 2. Drift detected by DB RPC -> 422 without leaking SQL details
    const mockDbDrift = makeMockSupabase({
      restoreRpcResult: {
        data: null,
        error: {
          message: 'RESTORE_LEDGER_DRIFT_DETECTED: wallet=BCA stored=999 computed=950 drift=49',
        },
      },
    });
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDbDrift as never);

    const driftRes = await app.request(
      '/api/v1/web/backup/restore',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pin: '123456',
          confirmationText: 'pulihkan',
          snapshot: SAMPLE_SNAPSHOT,
        }),
      },
      WEB_ENV
    );
    expect(driftRes.status).toBe(422);
    const driftJson = (await driftRes.json()) as { code: string; error: string };
    expect(driftJson.code).toBe('RESTORE_LEDGER_DRIFT_DETECTED');
    expect(driftJson.error).not.toContain('stored=999');

    // 3. Valid restore -> 200
    const mockDbOk = makeMockSupabase();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockDbOk as never);

    const okRes = await app.request(
      '/api/v1/web/backup/restore',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pin: '123456',
          confirmationText: '  PULIHKAN ',
          snapshot: SAMPLE_SNAPSHOT,
        }),
      },
      WEB_ENV
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Cache-Control')).toContain('no-store');
    const okJson = (await okRes.json()) as {
      restored: boolean;
      restoredCounts: { wallets: number; transactions: number };
    };
    expect(okJson.restored).toBe(true);
    expect(okJson.restoredCounts.wallets).toBe(1);
    expect(okJson.restoredCounts.transactions).toBe(1);
  });
});
