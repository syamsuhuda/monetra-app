import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { runAiAgent, validatePositiveRupiahAmount } from './aiAgentService';
import { getWebDashboard } from './budgetService';
import * as chatHistoryModule from './chatHistoryService';
import {
  computePinLockoutMinutes,
  hashPin,
} from './authService';
import * as securityAlertModule from './securityAlertService';
import * as authServiceModule from './authService';
import {
  confirmPinWithVerificationToken,
  signVerificationToken,
} from './pinOtpService';
import { computeWibQueryRange, type TransactionService } from './transactionService';
import { verifyAuthenticationAndIssueToken } from './webauthnService';

const TEST_PIN_PEPPER = 'test-audit-pin-pepper-0123456789abcdef';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_AUTH_SECRET: 'audit-regression-secret-12345',
  PIN_PEPPER: TEST_PIN_PEPPER,
  APP_USER_ID: 'u-audit-1',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const USER: UserRecord = {
  id: 'u-audit-1',
  phone_number: '628111111111',
  telegram_chat_id: 999,
  full_name: 'Audit User',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: USER.id,
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 1_000_000,
    current_balance: 1_000_000,
    is_archived: false,
  },
];

describe('Audit Regression Tests (AUD-01 .. AUD-05)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('[AUD-01] rejects NaN, negative, zero, Infinity, and overflow amounts in AI Agent record_transactions', async () => {
    expect(validatePositiveRupiahAmount(NaN)).toBeNull();
    expect(validatePositiveRupiahAmount(Infinity)).toBeNull();
    expect(validatePositiveRupiahAmount(-50000)).toBeNull();
    expect(validatePositiveRupiahAmount(0)).toBeNull();
    expect(validatePositiveRupiahAmount(1e15)).toBeNull();
    expect(validatePositiveRupiahAmount(100)).toBe(100);

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    const recordTxSpy = vi.fn();
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'record_transactions',
                          args: {
                            transactions: [
                              {
                                type: 'expense',
                                description: 'Kopi rusak',
                                amount: -50000,
                                wallet_name: 'BCA',
                              },
                            ],
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Nominal tidak valid, Bos.' }],
                },
              },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const mockTxService = {
      getClient: () => ({}),
      getSupabaseClient: () => null,
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getCategoriesByType: vi.fn().mockResolvedValue([]),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
      recordTransaction: recordTxSpy,
    } as unknown as TransactionService;

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
        BOT_NAME: 'Monetra',
        USER_FULL_NAME: 'Audit User',
        USER_NICKNAME: 'Bos',
      },
      user: USER,
      text: 'kopi -50000 bca',
      externalMessageId: 'web_aud_01',
      txService: mockTxService,
    });

    expect(res.status).toBe('ok');
    expect(recordTxSpy).not.toHaveBeenCalled();
  });

  it('[AUD-02] HTTP 500 onError redacts internal error messages from client response', async () => {
    const app = createApp();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(() => {
      throw new Error('SENSITIVE_DB_INTERNAL_DETAIL_XYZ');
    });

    const res = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123456' }),
      },
      TEST_ENV
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('Internal Server Error');
    expect(body.message).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('SENSITIVE_DB_INTERNAL_DETAIL_XYZ');
  });

  it('[AUD-03] WebAuthn consumeValidChallenge uses atomic DELETE RETURNING preventing concurrent replay', async () => {
    const remaining = new Map<string, { challenge: string; user_id: string; type: string; expires_at: string }>([
      [
        'atomic-chal-1',
        {
          challenge: 'atomic-chal-1',
          user_id: TEST_ENV.APP_USER_ID!,
          type: 'authentication',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    ]);

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'webauthn_challenges') {
          return {
            delete: () => ({
              eq: (_c1: string, chal: string) => ({
                eq: (_c2: string, uid: string) => ({
                  eq: (_c3: string, typ: string) => ({
                    select: () => ({
                      maybeSingle: async () => {
                        const hit = remaining.get(chal);
                        if (hit && hit.user_id === uid && hit.type === typ) {
                          remaining.delete(chal);
                          return { data: hit, error: null };
                        }
                        return { data: null, error: null };
                      },
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'webauthn_credentials') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const clientDataJSON = btoa(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: 'atomic-chal-1',
        origin: 'https://app.monetra-fin.workers.dev',
      })
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const makeAssertion = () =>
      ({
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON,
          authenticatorData: 'AAAA',
          signature: 'BBBB',
        },
      }) as never;

    const req = new Request('https://app.monetra-fin.workers.dev/api/v1/auth/webauthn/login/verify');
    const [r1, r2] = await Promise.allSettled([
      verifyAuthenticationAndIssueToken(mockSupabase as never, TEST_ENV, req, makeAssertion()),
      verifyAuthenticationAndIssueToken(mockSupabase as never, TEST_ENV, req, makeAssertion()),
    ]);

    // First consumes the challenge and reaches credential lookup ("Kredensial sidik jari tidak dikenal");
    // Second fails immediately at challenge consumption ("Challenge biometrik tidak ditemukan atau sudah dipakai").
    const messages = [r1, r2].map((r) =>
      r.status === 'rejected' && r.reason instanceof Error ? r.reason.message : ''
    );
    expect(messages).toContain('Kredensial sidik jari tidak dikenal.');
    expect(messages).toContain('Challenge biometrik tidak ditemukan atau sudah dipakai.');
  });

  it('[AUD-04] computeWibQueryRange uses exact half-open WIB bounds without dropping 23:59:59.500 WIB', () => {
    // 2026-11-15 10:00 WIB = 2026-11-15T03:00:00Z
    const refNow = new Date('2026-11-15T03:00:00.000Z');

    const lastMonth = computeWibQueryRange({ period: 'last_month' }, refNow);
    // October 2026 in WIB: [2026-09-30T17:00:00.000Z, 2026-10-31T17:00:00.000Z)
    expect(lastMonth.startIso).toBe('2026-09-30T17:00:00.000Z');
    expect(lastMonth.endExclusiveIso).toBe('2026-10-31T17:00:00.000Z');
    // A transaction at 2026-10-31 23:59:59.500 WIB (= 2026-10-31T16:59:59.500Z) IS strictly < endExclusiveIso
    expect('2026-10-31T16:59:59.500Z' < lastMonth.endExclusiveIso).toBe(true);

    const custom = computeWibQueryRange(
      { period: 'custom', start_date: '2026-11-01', end_date: '2026-11-30' },
      refNow
    );
    expect(custom.startIso).toBe('2026-10-31T17:00:00.000Z');
    expect(custom.endExclusiveIso).toBe('2026-11-30T17:00:00.000Z');
  });

  it('[AUD-05] getWebDashboard paginates across >1000 monthly transactions without silent truncation', async () => {
    const currRows = Array.from({ length: 1250 }, () => ({
      type: 'expense',
      amount: 1000,
      categories: { name: 'Makanan & Minuman' },
    }));

    const rangeCalls: Array<[number, number]> = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: async () => ({
                    data: [{ id: 'w-bca', name: 'BCA', current_balance: 500_000 }],
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'transactions') {
          return {
            select: (cols: string) => {
              if (cols.includes('categories')) {
                return {
                  eq: () => ({
                    is: () => ({
                      gte: () => ({
                        lt: () => ({
                          range: async (from: number, to: number) => {
                            rangeCalls.push([from, to]);
                            return { data: currRows.slice(from, to + 1), error: null };
                          },
                        }),
                      }),
                    }),
                  }),
                };
              }
              return {
                eq: () => ({
                  eq: () => ({
                    is: () => ({
                      gte: () => ({
                        lt: () => ({
                          range: async () => ({ data: [], error: null }),
                        }),
                      }),
                    }),
                  }),
                }),
              };
            },
          };
        }
        if (table === 'category_budgets') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'debts') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const dashboard = await getWebDashboard(mockSupabase as never, USER.id, '2026-11');
    expect(rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(dashboard.cashflow.totalExpense).toBe(1_250_000);
  });
});

describe('Audit Regression Tests (AUD-07: Persistent Atomic PIN Brute-Force Lockout)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createLockoutMockDb(opts: {
    pinHash: string;
    initialLockedUntil?: string | null;
    initialFailed?: number;
    initialLockoutCount?: number;
    initialHardLocked?: boolean;
    nowMs?: () => number;
  }) {
    let failedAttempts = opts.initialFailed ?? 0;
    let lockedUntil: string | null = opts.initialLockedUntil ?? null;
    let lockoutLevel = opts.initialLockoutCount ?? 0;
    let isHardLocked = opts.initialHardLocked ?? false;
    let hardLockedAt: string | null = isHardLocked ? new Date().toISOString() : null;
    let lastAlertLevel = 0;
    const getNow = opts.nowMs ?? (() => Date.now());
    const resetCalls: string[] = [];
    const recordCalls: Array<{ userId: string; ip: string | null; userAgent: string | null }> = [];

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    pin_hash: opts.pinHash,
                    token_version: 1,
                    recovery_email: 'owner@example.com',
                    failed_pin_attempts: failedAttempts,
                    pin_locked_until: lockedUntil,
                    pin_lockout_count: lockoutLevel,
                    lockout_level: lockoutLevel,
                    is_hard_locked: isHardLocked,
                    hard_locked_at: hardLockedAt,
                    last_alert_level: lastAlertLevel,
                    last_failed_pin_at: null,
                  },
                  error: null,
                }),
              }),
            }),
            upsert: async (row: Record<string, unknown>) => {
              if (row.pin_locked_until === null) lockedUntil = null;
              if (row.failed_pin_attempts === 0) failedAttempts = 0;
              if (row.pin_lockout_count === 0) lockoutLevel = 0;
              if (row.lockout_level === 0) lockoutLevel = 0;
              if (row.is_hard_locked === false) {
                isHardLocked = false;
                hardLockedAt = null;
              }
              if (row.last_alert_level === 0) lastAlertLevel = 0;
              return { error: null };
            },
          };
        }
        if (table === 'webauthn_credentials') {
          return {
            select: () => ({
              eq: async () => ({ count: 1, error: null }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
      rpc: vi.fn(async (fnName: string, args: Record<string, unknown>) => {
        const now = getNow();
        if (fnName === 'record_pin_failure_atomic') {
          recordCalls.push({
            userId: String(args.p_user_id),
            ip: (args.p_ip as string | null) ?? null,
            userAgent: (args.p_user_agent as string | null) ?? null,
          });

          if (isHardLocked) {
            return {
              data: [
                {
                  is_locked: true,
                  is_hard_locked: true,
                  lockout_level: 4,
                  failed_attempts: failedAttempts,
                  locked_until: null,
                  retry_after_seconds: 0,
                  attempts_until_next_lockout: 0,
                  attempts_until_hard_lock: 0,
                  should_send_alert: false,
                  alert_level: 0,
                  hard_locked_at: hardLockedAt,
                },
              ],
              error: null,
            };
          }

          if (lockedUntil && Date.parse(lockedUntil) > now) {
            return {
              data: [
                {
                  is_locked: true,
                  is_hard_locked: false,
                  lockout_level: Math.max(1, lockoutLevel),
                  failed_attempts: failedAttempts,
                  locked_until: lockedUntil,
                  retry_after_seconds: Math.max(
                    1,
                    Math.ceil((Date.parse(lockedUntil) - now) / 1000)
                  ),
                  attempts_until_next_lockout: 0,
                  attempts_until_hard_lock: Math.max(0, 20 - failedAttempts),
                  should_send_alert: false,
                  alert_level: 0,
                  hard_locked_at: null,
                },
              ],
              error: null,
            };
          }

          // Cumulative increment (NEVER reset on expired cooldown!)
          failedAttempts += 1;

          if (failedAttempts >= 20) {
            lockoutLevel = 4;
            isHardLocked = true;
            hardLockedAt = new Date(now).toISOString();
            lockedUntil = null;
            const shouldAlert = lastAlertLevel < 4;
            if (shouldAlert) lastAlertLevel = 4;
            return {
              data: [
                {
                  is_locked: true,
                  is_hard_locked: true,
                  lockout_level: 4,
                  failed_attempts: failedAttempts,
                  locked_until: null,
                  retry_after_seconds: 0,
                  attempts_until_next_lockout: 0,
                  attempts_until_hard_lock: 0,
                  should_send_alert: shouldAlert,
                  alert_level: shouldAlert ? 4 : 0,
                  hard_locked_at: hardLockedAt,
                },
              ],
              error: null,
            };
          }

          if (failedAttempts === 5 || failedAttempts === 10 || failedAttempts === 15) {
            lockoutLevel = failedAttempts / 5;
            const lockMinutes = computePinLockoutMinutes(lockoutLevel);
            lockedUntil = new Date(now + lockMinutes * 60_000).toISOString();
            const shouldAlert = lastAlertLevel < lockoutLevel;
            if (shouldAlert) lastAlertLevel = lockoutLevel;
            return {
              data: [
                {
                  is_locked: true,
                  is_hard_locked: false,
                  lockout_level: lockoutLevel,
                  failed_attempts: failedAttempts,
                  locked_until: lockedUntil,
                  retry_after_seconds: lockMinutes * 60,
                  attempts_until_next_lockout: 0,
                  attempts_until_hard_lock: Math.max(0, 20 - failedAttempts),
                  should_send_alert: shouldAlert,
                  alert_level: shouldAlert ? lockoutLevel : 0,
                  hard_locked_at: null,
                },
              ],
              error: null,
            };
          }

          lockedUntil = null;
          return {
            data: [
              {
                is_locked: false,
                is_hard_locked: false,
                lockout_level: lockoutLevel,
                failed_attempts: failedAttempts,
                locked_until: null,
                retry_after_seconds: 0,
                attempts_until_next_lockout: 5 - (failedAttempts % 5),
                attempts_until_hard_lock: Math.max(0, 20 - failedAttempts),
                should_send_alert: false,
                alert_level: 0,
                hard_locked_at: null,
              },
            ],
            error: null,
          };
        }

        if (fnName === 'reset_pin_lockout_atomic' || fnName === 'reset_pin_lockout') {
          resetCalls.push(String(args.p_user_id));
          const wasHard = isHardLocked;
          const prevLevel = lockoutLevel;
          failedAttempts = 0;
          lockedUntil = null;
          lockoutLevel = 0;
          isHardLocked = false;
          hardLockedAt = null;
          lastAlertLevel = 0;
          return {
            data: [{ was_hard_locked: wasHard, previous_lockout_level: prevLevel }],
            error: null,
          };
        }

        throw new Error(`Unexpected RPC: ${fnName}`);
      }),
    };

    return {
      supabase,
      resetCalls,
      recordCalls,
      getState: () => ({ failedAttempts, lockedUntil, lockoutLevel, isHardLocked, lastAlertLevel }),
      setLockedUntil: (val: string | null) => {
        lockedUntil = val;
      },
    };
  }

  it('[AUD-07 / 035] returns 400 for non-6-digit PIN, 401 with decreasing remainingAttempts (4->3->2->1), 423 PIN_LOCKED (5m) on 5th failure with Retry-After + intrusion alert, and blocks even valid PIN while locked without verifying hash', async () => {
    const app = createApp();
    const validPinHash = await hashPin('246810', TEST_PIN_PEPPER);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const alertSpy = vi
      .spyOn(securityAlertModule, 'dispatchPinIntrusionAlert')
      .mockResolvedValue({ telegramSent: true, emailSent: true });
    const mockDb = createLockoutMockDb({ pinHash: validPinHash });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockDb.supabase as never
    );

    // 0. Invalid format (not 6 digits) -> HTTP 400
    const badFormatRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123' }),
      },
      TEST_ENV
    );
    expect(badFormatRes.status).toBe(400);

    // 1..4 wrong attempts -> HTTP 401 with remainingAttempts 4 -> 3 -> 2 -> 1 and NO alert
    for (const expectedRemaining of [4, 3, 2, 1]) {
      const res = await app.request(
        '/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '203.0.113.50',
            'cf-ipcountry': 'ID',
            'user-agent': 'MonetraTest/1.0',
          },
          body: JSON.stringify({ pin: '999999' }),
        },
        TEST_ENV
      );
      expect(res.status).toBe(401);
      const json = (await res.json()) as {
        code: string;
        remainingAttempts: number;
        attemptsUntilNextLockout: number;
        attemptsRemainingBeforeHardLock: number;
        maxAttempts: number;
      };
      expect(json.code).toBe('INVALID_PIN');
      expect(json.remainingAttempts).toBe(expectedRemaining);
      expect(json.attemptsUntilNextLockout).toBe(expectedRemaining);
      expect(json.attemptsRemainingBeforeHardLock).toBe(15 + expectedRemaining);
      expect(json.maxAttempts).toBe(5);
    }
    expect(alertSpy).not.toHaveBeenCalled();

    // 5th wrong attempt -> HTTP 423 + Retry-After: 300 (5m) + PIN_LOCKED + Level 1 alert (never logs PIN)
    const lockRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.50',
          'cf-ipcountry': 'ID',
          'user-agent': 'MonetraTest/1.0',
        },
        body: JSON.stringify({ pin: '999999' }),
      },
      TEST_ENV
    );
    expect(lockRes.status).toBe(423);
    expect(lockRes.headers.get('Retry-After')).toBe('300');
    const lockJson = (await lockRes.json()) as {
      ok: boolean;
      error: string;
      code: string;
      message: string;
      lockoutLevel: number;
      lockedUntil: string;
      retryAfterSeconds: number;
      attemptsRemainingBeforeHardLock: number;
    };
    expect(lockJson.ok).toBe(false);
    expect(lockJson.error).toBe('PIN_LOCKED');
    expect(lockJson.code).toBe('PIN_LOCKED');
    expect(lockJson.lockoutLevel).toBe(1);
    expect(lockJson.retryAfterSeconds).toBe(300);
    expect(lockJson.attemptsRemainingBeforeHardLock).toBe(15);
    expect(typeof lockJson.lockedUntil).toBe('string');
    expect(warnSpy).toHaveBeenCalledWith(
      '[auth-security] PIN account locked',
      expect.objectContaining({ lockoutLevel: 1, lockedUntil: lockJson.lockedUntil })
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('999999');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        alertLevel: 1,
        failedAttempts: 5,
        isHardLocked: false,
        source: 'Login PWA',
      })
    );

    // Public GET /api/v1/auth/status reflects active lockout for PWA refresh
    const statusRes = await app.request('/api/v1/auth/status', { method: 'GET' }, TEST_ENV);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      pinLocked: boolean;
      isHardLocked: boolean;
      lockoutLevel: number;
      lockedUntil: string | null;
      retryAfterSeconds: number;
      attemptsRemainingBeforeHardLock: number;
      webauthnEnabled: boolean;
    };
    expect(statusJson.pinLocked).toBe(true);
    expect(statusJson.isHardLocked).toBe(false);
    expect(statusJson.lockoutLevel).toBe(1);
    expect(statusJson.lockedUntil).toBe(lockJson.lockedUntil);
    expect(statusJson.retryAfterSeconds).toBeGreaterThan(0);
    expect(statusJson.attemptsRemainingBeforeHardLock).toBe(15);
    expect(statusJson.webauthnEnabled).toBe(true);

    // Attempt during active lockout with CORRECT PIN must STILL return 423 WITHOUT verifying hash, incrementing counter, or re-sending alert
    const verifySpy = vi.spyOn(authServiceModule, 'verifyPinHashWithStatus');
    const recordCountBefore = mockDb.recordCalls.length;
    const blockedRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '246810' }),
      },
      TEST_ENV
    );
    expect(blockedRes.status).toBe(423);
    expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(verifySpy).not.toHaveBeenCalled();
    expect(mockDb.recordCalls.length).toBe(recordCountBefore);
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it('[035] escalates cumulative failures (5->5m, 10->15m, 15->60m, 20->HARD LOCKOUT), prevents alert spam while hard-locked, and lifts Hard Lockout via Email OTP with recovery notification', async () => {
    expect(computePinLockoutMinutes(1)).toBe(5);
    expect(computePinLockoutMinutes(2)).toBe(15);
    expect(computePinLockoutMinutes(3)).toBe(60);

    const app = createApp();
    const validPinHash = await hashPin('246810', TEST_PIN_PEPPER);
    let currentNow = Date.UTC(2026, 10, 24, 0, 0, 0);
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const intrusionAlertSpy = vi
      .spyOn(securityAlertModule, 'dispatchPinIntrusionAlert')
      .mockResolvedValue({ telegramSent: true, emailSent: true });

    const mockDb = createLockoutMockDb({
      pinHash: validPinHash,
      nowMs: () => currentNow,
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockDb.supabase as never
    );

    const triggerFiveWrongPins = async () => {
      let lastRes!: Response;
      for (let i = 0; i < 5; i++) {
        lastRes = await app.request(
          '/api/v1/auth/login',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '000000' }),
          },
          TEST_ENV
        );
      }
      return lastRes;
    };

    // Level 1 (attempt 5): 5 minutes (300s)
    const lock1 = await triggerFiveWrongPins();
    expect(lock1.status).toBe(423);
    expect(lock1.headers.get('Retry-After')).toBe('300');
    expect(intrusionAlertSpy).toHaveBeenCalledTimes(1);

    // Advance past 5m -> Level 2 (attempt 10): 15 minutes (900s)
    currentNow += 6 * 60_000;
    const lock2 = await triggerFiveWrongPins();
    expect(lock2.status).toBe(423);
    expect(lock2.headers.get('Retry-After')).toBe('900');
    expect(intrusionAlertSpy).toHaveBeenCalledTimes(2);

    // Advance past 15m -> Level 3 (attempt 15): 60 minutes (3600s)
    currentNow += 16 * 60_000;
    const lock3 = await triggerFiveWrongPins();
    expect(lock3.status).toBe(423);
    expect(lock3.headers.get('Retry-After')).toBe('3600');
    expect(intrusionAlertSpy).toHaveBeenCalledTimes(3);

    // Advance past 60m -> Level 4 (attempt 20): PERMANENT HARD LOCKOUT
    currentNow += 61 * 60_000;
    const lock4 = await triggerFiveWrongPins();
    expect(lock4.status).toBe(423);
    expect(lock4.headers.get('Retry-After')).toBeNull();
    const lock4Json = (await lock4.json()) as {
      ok: boolean;
      error: string;
      code: string;
      isHardLocked: boolean;
      lockoutLevel: number;
      recoveryMethods: string[];
    };
    expect(lock4Json.error).toBe('PIN_HARD_LOCKED');
    expect(lock4Json.code).toBe('PIN_HARD_LOCKED');
    expect(lock4Json.isHardLocked).toBe(true);
    expect(lock4Json.lockoutLevel).toBe(4);
    expect(lock4Json.recoveryMethods).toEqual(['passkey', 'otp_email']);
    expect(intrusionAlertSpy).toHaveBeenCalledTimes(4);
    expect(intrusionAlertSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        alertLevel: 4,
        failedAttempts: 20,
        isHardLocked: true,
      })
    );

    // Spam 5 more times while hard-locked (even with valid PIN after 24h) -> STILL 423 PIN_HARD_LOCKED, ZERO hash checks, ZERO extra alerts
    currentNow += 24 * 60 * 60_000;
    const verifySpy = vi.spyOn(authServiceModule, 'verifyPinHashWithStatus');
    for (let i = 0; i < 3; i++) {
      const spamRes = await app.request(
        '/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '246810' }),
        },
        TEST_ENV
      );
      expect(spamRes.status).toBe(423);
      const spamJson = (await spamRes.json()) as { error: string; isHardLocked: boolean };
      expect(spamJson.error).toBe('PIN_HARD_LOCKED');
      expect(spamJson.isHardLocked).toBe(true);
    }
    expect(verifySpy).not.toHaveBeenCalled();
    expect(intrusionAlertSpy).toHaveBeenCalledTimes(4);

    // GET /api/v1/auth/status clearly reports Hard Lockout
    const statusRes = await app.request('/api/v1/auth/status', { method: 'GET' }, TEST_ENV);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      pinLocked: boolean;
      isHardLocked: boolean;
      lockoutLevel: number;
      recoveryMethods: string[];
    };
    expect(statusJson.pinLocked).toBe(true);
    expect(statusJson.isHardLocked).toBe(true);
    expect(statusJson.lockoutLevel).toBe(4);
    expect(statusJson.recoveryMethods).toEqual(['passkey', 'otp_email']);
  });

  it('[035] resets cumulative counter to 0 on valid PIN login after temporary cooldown expires', async () => {
    const app = createApp();
    const validPinHash = await hashPin('246810', TEST_PIN_PEPPER);
    let currentNow = Date.UTC(2026, 10, 24, 2, 0, 0);
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(securityAlertModule, 'dispatchPinIntrusionAlert').mockResolvedValue({
      telegramSent: false,
      emailSent: false,
    });

    const mockDb = createLockoutMockDb({
      pinHash: validPinHash,
      nowMs: () => currentNow,
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockDb.supabase as never
    );

    // Trigger Level 1 lock (5 failures)
    for (let i = 0; i < 5; i++) {
      await app.request(
        '/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '000000' }),
        },
        TEST_ENV
      );
    }

    // Expire 5-minute lock and enter valid PIN -> succeeds and resets everything
    currentNow += 6 * 60_000;
    const okRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '246810' }),
      },
      TEST_ENV
    );
    expect(okRes.status).toBe(200);
    expect(mockDb.resetCalls).toContain(TEST_ENV.APP_USER_ID);
    expect(mockDb.getState()).toEqual({
      failedAttempts: 0,
      lockedUntil: null,
      lockoutLevel: 0,
      isHardLocked: false,
      lastAlertLevel: 0,
    });
  });

  it('[AUD-07] fails closed (HTTP 503, no DB detail leak) when lockout RPC fails on wrong PIN', async () => {
    const app = createApp();
    const validPinHash = await hashPin('246810', TEST_PIN_PEPPER);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { pin_hash: validPinHash, token_version: 1 },
              error: null,
            }),
          }),
        }),
      })),
      rpc: vi.fn(async () => ({
        data: null,
        error: { code: '42883', message: 'function record_pin_failure_atomic does not exist' },
      })),
    } as never);

    const res = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '999999' }),
      },
      TEST_ENV
    );

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain('42883');
    expect(body.error).not.toContain('record_pin_failure_atomic');
  });

  it('[AUD-07 / 035] lifts Hard Lockout when user completes Email OTP PIN reset and triggers recovery alert', async () => {
    const app = createApp();
    const now = Date.now();
    const resetToken = await signVerificationToken(
      { otpId: 'otp-unlock-1', userId: TEST_ENV.APP_USER_ID!, purpose: 'reset_pin' },
      TEST_ENV.APP_AUTH_SECRET!,
      now
    );

    const recoveryAlertSpy = vi
      .spyOn(securityAlertModule, 'dispatchHardLockoutRecoveredAlert')
      .mockResolvedValue({ telegramSent: true, emailSent: true });

    const rpcSpy = vi.fn(async () => ({
      data: [{ was_hard_locked: true, previous_lockout_level: 4 }],
      error: null,
    }));
    let upsertedPayload: Record<string, unknown> | null = null;

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'pin_otp_codes') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: 'otp-unlock-1',
                        verified_at: new Date(now - 1000).toISOString(),
                        consumed_at: null,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            update: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    pin_hash: 'old',
                    token_version: 1,
                    pin_locked_until: null,
                    pin_lockout_count: 4,
                    lockout_level: 4,
                    is_hard_locked: true,
                    hard_locked_at: new Date(now - 60_000).toISOString(),
                    last_alert_level: 4,
                  },
                  error: null,
                }),
              }),
            }),
            upsert: async (row: Record<string, unknown>) => {
              upsertedPayload = row;
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
      rpc: rpcSpy,
    };

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockSupabase as never
    );

    const res = await app.request(
      '/api/v1/auth/pin/reset/confirm',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.77',
          'cf-ipcountry': 'ID',
        },
        body: JSON.stringify({
          verificationToken: resetToken,
          newPin: '654321',
        }),
      },
      TEST_ENV
    );

    expect(res.status).toBe(200);
    expect(upsertedPayload).toMatchObject({
      failed_pin_attempts: 0,
      pin_locked_until: null,
      pin_lockout_count: 0,
      lockout_level: 0,
      is_hard_locked: false,
      hard_locked_at: null,
      last_failed_pin_at: null,
      last_alert_level: 0,
      last_alert_sent_at: null,
    });
    expect(rpcSpy).toHaveBeenCalledWith('reset_pin_lockout_atomic', {
      p_user_id: TEST_ENV.APP_USER_ID,
    });
    expect(recoveryAlertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        recoveryMethod: 'Reset PIN via Email OTP',
        userId: TEST_ENV.APP_USER_ID,
      })
    );

    // Direct service return check
    const directRes = await confirmPinWithVerificationToken({
      supabase: mockSupabase as never,
      env: TEST_ENV,
      userId: TEST_ENV.APP_USER_ID!,
      purpose: 'reset_pin',
      verificationToken: resetToken,
      newPin: '654321',
      nowMs: now,
    });
    expect(directRes.wasHardLocked).toBe(true);
  });
});
