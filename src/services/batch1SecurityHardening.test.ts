import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { executeAgentTool } from './ai/toolExecutors';
import { buildAgentSystemInstruction } from './ai/promptBuilder';
import { hashPin, signAuthToken } from './authService';
import { BotOrchestrator } from './botOrchestrator';
import * as chatHistoryModule from './chatHistoryService';
import { OTP_MAX_PER_DAY, requestChangeEmailNewOtp, requestPinOtp } from './pinOtpService';
import { parseTelegramCallbackData } from './telegramService';
import type { TransactionService } from './transactionService';
import * as webauthnModule from './webauthnService';

const AUTH_SECRET = 'test-batch1-auth-secret-0123456789';
const TEST_PIN_PEPPER = 'test-batch1-pin-pepper-0123456789abcdef';
const USER_ID = '11111111-1111-4111-8111-111111111111';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  PIN_PEPPER: TEST_PIN_PEPPER,
  APP_USER_ID: USER_ID,
  RESEND_API_KEY: 're_test_key',
  RECOVERY_EMAIL: 'owner@example.com',
  EMAIL_FROM: 'Monetra <onboarding@resend.dev>',
  BOT_NAME: 'Monetra',
  USER_NICKNAME: 'Bos',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const TEST_USER: UserRecord = {
  id: USER_ID,
  phone_number: '6281234567890',
  telegram_chat_id: 123456789,
  full_name: 'Bos',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const TEST_WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: USER_ID,
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 500_000,
    current_balance: 500_000,
    is_archived: false,
  },
  {
    id: 'w-gopay',
    user_id: USER_ID,
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 200_000,
    current_balance: 200_000,
    is_archived: false,
  },
];

describe('Batch 1 (#2) — POST /api/v1/auth/logout-all', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeSecurityDb(opts?: {
    pinHash?: string | null;
    tokenVersion?: number;
    incrementFails?: boolean;
  }) {
    let tokenVersion = opts?.tokenVersion ?? 1;
    let failedAttempts = 0;

    const rpc = vi.fn(async (fnName: string) => {
      if (fnName === 'increment_token_version_atomic') {
        if (opts?.incrementFails) {
          return { data: null, error: { code: 'XX000', message: 'db down' } };
        }
        tokenVersion += 1;
        return { data: [{ token_version: tokenVersion }], error: null };
      }
      if (fnName === 'record_pin_failure_atomic') {
        failedAttempts += 1;
        return {
          data: [
            {
              is_locked: failedAttempts >= 5,
              is_hard_locked: false,
              lockout_level: failedAttempts >= 5 ? 1 : 0,
              failed_attempts: failedAttempts,
              locked_until:
                failedAttempts >= 5
                  ? new Date(Date.now() + 300_000).toISOString()
                  : null,
              retry_after_seconds: failedAttempts >= 5 ? 300 : 0,
              attempts_until_next_lockout: Math.max(0, 5 - failedAttempts),
              attempts_until_hard_lock: Math.max(0, 20 - failedAttempts),
              should_send_alert: false,
              alert_level: 0,
              hard_locked_at: null,
            },
          ],
          error: null,
        };
      }
      if (fnName === 'reset_pin_lockout_atomic') {
        failedAttempts = 0;
        return {
          data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const from = vi.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              user_id: USER_ID,
              pin_hash: opts?.pinHash ?? null,
              token_version: tokenVersion,
              failed_pin_attempts: failedAttempts,
              pin_locked_until: null,
              pin_lockout_count: 0,
              lockout_level: 0,
              is_hard_locked: false,
              hard_locked_at: null,
            },
            error: null,
          }),
        }),
      }),
    }));

    return {
      rpc,
      from,
      getTokenVersion: () => tokenVersion,
      getFailedAttempts: () => failedAttempts,
    };
  }

  it('rejects unauthenticated logout-all with 401', async () => {
    const app = createApp();
    const res = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123456' }),
      },
      BASE_ENV
    );
    expect(res.status).toBe(401);
  });

  it('rejects wrong PIN with 401 INVALID_PIN, records lockout failure, and does not revoke tokens', async () => {
    const pinHash = await hashPin('654321', TEST_PIN_PEPPER);
    const mockDb = makeSecurityDb({ pinHash, tokenVersion: 1 });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(mockDb as never);

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), undefined, 1);
    const app = createApp();

    const res = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: '000000' }),
      },
      BASE_ENV
    );

    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const json = (await res.json()) as { code: string; remainingAttempts: number };
    expect(json.code).toBe('INVALID_PIN');
    expect(json.remainingAttempts).toBe(4);
    expect(mockDb.getFailedAttempts()).toBe(1);
    expect(mockDb.getTokenVersion()).toBe(1);
    expect(mockDb.rpc).not.toHaveBeenCalledWith(
      'increment_token_version_atomic',
      expect.anything()
    );
  });

  it('bumps token_version on valid PIN so the previous Bearer token is immediately rejected 401', async () => {
    const pinHash = await hashPin('654321', TEST_PIN_PEPPER);
    const mockDb = makeSecurityDb({ pinHash, tokenVersion: 1 });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(mockDb as never);

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), undefined, 1);
    const app = createApp();

    const logoutRes = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: '654321' }),
      },
      BASE_ENV
    );

    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('Cache-Control')).toContain('no-store');
    expect(await logoutRes.json()).toEqual({
      ok: true,
      revokedAll: true,
      tokenVersion: 2,
    });

    // Old token (v: 1) must now be rejected 401 by requireWebAuth
    const afterRes = await app.request(
      '/api/v1/auth/security/status',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      BASE_ENV
    );
    expect(afterRes.status).toBe(401);
  });

  it('supports Passkey step-up and returns 401 STEP_UP_FAILED when assertion fails', async () => {
    const mockDb = makeSecurityDb({ tokenVersion: 3 });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(mockDb as never);

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), undefined, 3);
    const app = createApp();

    vi.spyOn(webauthnModule, 'verifyAuthenticationForStepUp').mockRejectedValueOnce(
      new webauthnModule.WebAuthnError('Verifikasi sidik jari ditolak.', 401)
    );
    const failRes = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          webauthnResponse: {
            id: 'cred-1',
            response: { clientDataJSON: 'eyJjaGFsbGVuZ2UiOiJhYmMifQ' },
          },
        }),
      },
      BASE_ENV
    );
    expect(failRes.status).toBe(401);
    expect((await failRes.json()) as { code: string }).toMatchObject({
      code: 'STEP_UP_FAILED',
    });
    expect(mockDb.getTokenVersion()).toBe(3);

    vi.spyOn(webauthnModule, 'verifyAuthenticationForStepUp').mockResolvedValueOnce({
      verified: true,
      userId: USER_ID,
      wasHardLocked: false,
    });
    const okRes = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          webauthnResponse: {
            id: 'cred-1',
            response: { clientDataJSON: 'eyJjaGFsbGVuZ2UiOiJhYmMifQ' },
          },
        }),
      },
      BASE_ENV
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      revokedAll: true,
      tokenVersion: 4,
    });
  });

  it('fails closed with 503 if increment_token_version_atomic RPC fails', async () => {
    const mockDb = makeSecurityDb({ tokenVersion: 1, incrementFails: true });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(mockDb as never);

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), undefined, 1);
    const app = createApp();

    const res = await app.request(
      '/api/v1/auth/logout-all',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: '123456' }),
      },
      BASE_ENV
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as { code: string }).toMatchObject({
      code: 'REVOKE_SERVICE_UNAVAILABLE',
    });
  });
});

describe('Batch 1 (#5) — OTP daily cap & atomic requestChangeEmailNewOtp', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes p_max_per_day=10 and maps daily_limit to HTTP 429 with Retry-After', async () => {
    const rpc = vi.fn(async () => ({
      data: {
        ok: false,
        status: 'daily_limit',
        retry_after_seconds: 14_400,
        retry_at: '2026-12-22T10:00:00.000Z',
      },
      error: null,
    }));
    const supabase = {
      rpc,
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { recovery_email: 'owner@example.com' },
              error: null,
            }),
          }),
        }),
      })),
    };
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(supabase as never);

    const app = createApp();
    const res = await app.request(
      '/api/v1/auth/pin/reset/request',
      { method: 'POST' },
      BASE_ENV
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('14400');
    expect(rpc).toHaveBeenCalledWith(
      'request_pin_otp_atomic',
      expect.objectContaining({
        p_purpose: 'reset_pin',
        p_max_per_day: OTP_MAX_PER_DAY,
        p_scope_by_purpose: false,
      })
    );
  });

  it('requestChangeEmailNewOtp uses request_pin_otp_atomic scoped by purpose with daily cap', async () => {
    const rpc = vi.fn(async () => ({
      data: {
        ok: false,
        status: 'daily_limit',
        retry_after_seconds: 7_200,
        retry_at: '2026-12-22T08:00:00.000Z',
      },
      error: null,
    }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'email-1' }), { status: 200 })
    );

    const { signVerificationToken } = await import('./pinOtpService');
    const oldToken = await signVerificationToken(
      { otpId: 'old-otp-1', userId: USER_ID, purpose: 'change_email_old' },
      AUTH_SECRET
    );

    const supabase = {
      rpc,
      from: vi.fn((table: string) => ({
        select: () => ({
          eq: () => {
            if (table === 'app_security_settings') {
              return {
                maybeSingle: async () => ({
                  data: { recovery_email: 'old@example.com' },
                  error: null,
                }),
              };
            }
            return {
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'old-otp-1',
                      verified_at: '2026-12-22T01:00:00.000Z',
                      consumed_at: null,
                    },
                    error: null,
                  }),
                }),
              }),
            };
          },
        }),
      })),
    };

    await expect(
      requestChangeEmailNewOtp({
        supabase: supabase as never,
        env: BASE_ENV,
        userId: USER_ID,
        verificationToken: oldToken,
        newEmail: 'new@example.com',
      })
    ).rejects.toMatchObject({ status: 429, code: 'OTP_RATE_LIMITED', retryAfterSeconds: 7200 });

    expect(rpc).toHaveBeenCalledWith(
      'request_pin_otp_atomic',
      expect.objectContaining({
        p_purpose: 'change_email_new',
        p_target_email: 'new@example.com',
        p_scope_by_purpose: true,
        p_max_per_day: 10,
      })
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Direct call sanity check on requestPinOtp legacy PGRST202 fallback enforces daily cap
    const oldRows = Array.from({ length: OTP_MAX_PER_DAY }, (_, i) => ({
      id: `o-${i}`,
      purpose: 'reset_pin',
      created_at: new Date(Date.now() - (i + 2) * 3_600_000).toISOString(),
    }));
    const fallbackDb = {
      rpc: vi.fn(async () => ({ data: null, error: { code: 'PGRST202' } })),
      from: vi.fn((table: string) => ({
        select: () => ({
          eq: () => {
            if (table === 'app_security_settings') {
              return {
                maybeSingle: async () => ({
                  data: { recovery_email: 'owner@example.com' },
                  error: null,
                }),
              };
            }
            return {
              gte: () => ({
                order: async () => ({ data: oldRows, error: null }),
              }),
            };
          },
        }),
      })),
    };
    await expect(
      requestPinOtp({
        supabase: fallbackDb as never,
        env: BASE_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
      })
    ).rejects.toMatchObject({ status: 429, code: 'OTP_RATE_LIMITED' });
  });
});

describe('Batch 1 (#7 & #8) — WA/Telegram guards & prompt privacy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeResetStoreSupabase() {
    const store = new Map<string, Record<string, unknown>>();
    const from = vi.fn((table: string) => {
      if (table !== 'idempotency_keys') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          update: () => ({ eq: () => ({ eq: () => ({}) , in: () => ({}) }) }),
          delete: () => ({ eq: () => ({}) }),
        };
      }
      return {
        upsert: async (row: Record<string, unknown>) => {
          store.set(`${row.user_id}:${row.idempotency_key}`, row);
          return { error: null };
        },
        select: () => ({
          eq: (_c1: string, v1: string) => ({
            eq: (_c2: string, v2: string) => ({
              maybeSingle: async () => ({
                data: store.get(`${v1}:${v2}`) ?? null,
                error: null,
              }),
            }),
          }),
        }),
        delete: () => ({
          eq: (_c1: string, v1: string) => ({
            eq: (_c2: string, v2: string) => {
              const delChain = {
                eq: (_c3: string, v3: string) => ({
                  select: () => ({
                    maybeSingle: async () => {
                      const existing = store.get(`${v1}:${v2}`);
                      if (!existing || existing.request_hash !== v3) {
                        return { data: null, error: null };
                      }
                      store.delete(`${v1}:${v2}`);
                      return { data: { idempotency_key: v2 }, error: null };
                    },
                  }),
                  then: (resolve: (val: unknown) => unknown) => {
                    const existing = store.get(`${v1}:${v2}`);
                    if (existing && existing.request_hash === v3) {
                      store.delete(`${v1}:${v2}`);
                    }
                    return Promise.resolve(resolve({ error: null }));
                  },
                }),
              };
              return delChain;
            },
          }),
        }),
      };
    });
    return { from, store };
  }

  it('blocks reconcile_wallet(all_wallets: true) on whatsapp and telegram while allowing single wallet', async () => {
    const db = makeResetStoreSupabase();
    const txService = {
      getClient: () => db,
    } as unknown as TransactionService;

    for (const source of ['whatsapp', 'telegram'] as const) {
      const outcome = await executeAgentTool({
        fnName: 'reconcile_wallet',
        fnArgs: { all_wallets: true, target_balance: 0 },
        rawUserText: 'reset semua saldo dompet jadi 0',
        user: TEST_USER,
        wallets: TEST_WALLETS,
        activeDraft: null,
        externalMessageId: `ext_${source}`,
        timeZone: 'Asia/Jakarta',
        txService,
        source,
      });

      expect(outcome.mutated).toBe(false);
      expect(outcome.responsePayload).toMatchObject({
        ok: false,
        code: 'ALL_WALLETS_RECONCILE_CHANNEL_BLOCKED',
      });
      expect(outcome.shortCircuit?.plainText).toMatch(/Cocokkan Saldo/i);
    }

    // Deterministic /setsaldo semua 0 on whatsapp & telegram also blocked
    const orchestrator = new BotOrchestrator(txService);
    const waCmd = await orchestrator.processMessage({
      user: TEST_USER,
      text: '/setsaldo semua 0',
      source: 'whatsapp',
      externalMessageId: 'wa_setsaldo_all',
    });
    expect(waCmd.kind).toBe('reply');
    if (waCmd.kind === 'reply') {
      expect(waCmd.text).toMatch(/Cocokkan Saldo/i);
    }
  });

  it('requires 2-step confirmation for /reset on WA & Telegram, and keeps web immediate', async () => {
    const db = makeResetStoreSupabase();
    const resetSpy = vi
      .spyOn(chatHistoryModule, 'resetUserSession')
      .mockResolvedValue(undefined);
    const txService = {
      getClient: () => db,
    } as unknown as TransactionService;
    const orchestrator = new BotOrchestrator(txService);

    // 1. WhatsApp /reset -> prompts first, does NOT reset
    const waPrompt = await orchestrator.processMessage({
      user: TEST_USER,
      text: '/reset',
      source: 'whatsapp',
      externalMessageId: 'wa_reset_1',
    });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(waPrompt.kind).toBe('reply');
    if (waPrompt.kind === 'reply') {
      expect(waPrompt.text).toContain('YA RESET');
    }

    // 2. Confirm WA YA RESET -> resets once
    const waConfirm = await orchestrator.processMessage({
      user: TEST_USER,
      text: 'YA RESET',
      source: 'whatsapp',
      externalMessageId: 'wa_reset_2',
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(waConfirm.kind).toBe('reply');
    if (waConfirm.kind === 'reply') {
      expect(waConfirm.event.type).toBe('reset_history');
    }

    // 3. Replaying YA RESET does NOT reset again
    resetSpy.mockClear();
    await orchestrator.processMessage({
      user: TEST_USER,
      text: 'YA RESET',
      source: 'whatsapp',
      externalMessageId: 'wa_reset_3',
    });
    expect(resetSpy).not.toHaveBeenCalled();

    // 4. Telegram /reset -> inline buttons rst_ok:<hex> / rst_no:<hex>
    const tgPrompt = await orchestrator.processMessage({
      user: TEST_USER,
      text: '/reset',
      source: 'telegram',
      externalMessageId: 'tg_reset_1',
    });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(tgPrompt.kind).toBe('reply');
    if (tgPrompt.kind === 'reply') {
      const okData = tgPrompt.replyMarkup?.inline_keyboard[0][0].callback_data ?? '';
      const noData = tgPrompt.replyMarkup?.inline_keyboard[0][1].callback_data ?? '';
      expect(parseTelegramCallbackData(okData).action).toBe('reset_confirm');
      expect(parseTelegramCallbackData(noData).action).toBe('reset_cancel');
      expect(parseTelegramCallbackData('rst_ok:bad')).toEqual({ action: 'unknown' });
    }

    // 5. Web /reset stays immediate (SettingsSheet already shows confirm dialog)
    await orchestrator.processMessage({
      user: TEST_USER,
      text: '/reset',
      source: 'web',
      externalMessageId: 'web_reset_1',
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
  });

  it('omits USER_FULL_NAME from AI prompt while preserving recurring bills, receipts, and live wallets', () => {
    const prompt = buildAgentSystemInstruction({
      now: new Date('2026-12-22T01:00:00Z'),
      timeZone: 'Asia/Jakarta',
      wallets: TEST_WALLETS,
      expenseCategories: [],
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
      activeRecurringBills: [
        {
          id: 'bill-1',
          userId: USER_ID,
          name: 'Spotify',
          amount: 55000,
          categoryId: null,
          categoryName: 'Hiburan',
          defaultWalletId: 'w-bca',
          defaultWalletName: 'BCA',
          intervalMonths: 1,
          dueDay: 25,
          nextDueDate: '2026-12-25',
          reminderDaysBefore: [1, 0],
          isActive: true,
          notes: null,
          daysUntilDue: 3,
          dueStatusLabel: '3 hari lagi',
          cycleLabel: 'Bulanan',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
      botName: 'Monetra',
      userNickname: 'Bos',
    });

    expect(prompt).not.toContain('Syamsu Huda');
    expect(prompt).toContain('Bos');
    expect(prompt).toContain('[TAGIHAN RUTIN AKTIF');
    expect(prompt).toContain('Spotify');
    expect(prompt).toContain('BCA');
  });
});
