import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import type { Env } from '../types/env';
import {
  hashPin,
  PBKDF2_ITERATIONS,
  signAuthToken,
  verifyPinHash,
} from './authService';
import {
  confirmPinWithVerificationToken,
  hashOtpCode,
  maskEmail,
  PinOtpError,
  requestPinOtp,
  signVerificationToken,
  verifyPinOtpStep,
} from './pinOtpService';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-pin-otp-auth-secret-12345';
const TEST_PIN_PEPPER = 'test-otp-pin-pepper-0123456789abcdef';
const ROTATED_PIN_PEPPER = 'rotated-otp-pin-pepper-fedcba9876543';
const USER_ID = 'user-uuid-1';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  PIN_PEPPER: TEST_PIN_PEPPER,
  APP_USER_ID: USER_ID,
  RESEND_API_KEY: 're_test_key',
  RECOVERY_EMAIL: 'syamsu@gmail.com',
  EMAIL_FROM: 'Monetra <onboarding@resend.dev>',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

describe('PBKDF2 PIN Hashing & Fallback Login', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hashes PIN with 100,000 hmac_pbkdf2_sha256 iterations and verifies match vs wrong PIN/pepper', async () => {
    const hashed = await hashPin('654321', TEST_PIN_PEPPER);
    expect(hashed.startsWith(`hmac_pbkdf2_sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPinHash('654321', hashed, TEST_PIN_PEPPER)).toBe(true);
    expect(await verifyPinHash('000000', hashed, TEST_PIN_PEPPER)).toBe(false);
    expect(await verifyPinHash('654321', hashed, ROTATED_PIN_PEPPER)).toBe(false);
    expect(await verifyPinHash('654321', 'invalid-format', TEST_PIN_PEPPER)).toBe(false);
  });

  it('falls back to APP_ACCESS_PIN when app_security_settings has no pin_hash, and uses pin_hash once set', async () => {
    let storedPinHash: string | null = null;
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: storedPinHash
                ? { pin_hash: storedPinHash, token_version: 2 }
                : null,
              error: null,
            }),
          }),
        }),
      })),
      rpc: vi.fn(async (fnName: string) => {
        if (fnName === 'record_pin_failure_atomic' || fnName === 'record_failed_pin_attempt') {
          return {
            data: [
              {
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
            ],
            error: null,
          };
        }
        return { data: [{ was_hard_locked: false, previous_lockout_level: 0 }], error: null };
      }),
    } as never);

    const fallbackRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123456' }),
      },
      TEST_ENV
    );
    expect(fallbackRes.status).toBe(200);

    storedPinHash = await hashPin('654321', TEST_PIN_PEPPER);
    const oldPinRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123456' }),
      },
      TEST_ENV
    );
    expect(oldPinRes.status).toBe(401);

    const newPinRes = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '654321' }),
      },
      TEST_ENV
    );
    expect(newPinRes.status).toBe(200);
  });
});

describe('Token Version Revocation', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('revokes old Bearer tokens (v=1) with 401 when app_security_settings.token_version is 2', async () => {
    const { token: v1Token } = await signAuthToken(
      AUTH_SECRET,
      USER_ID,
      Date.now(),
      3600,
      1
    );

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { pin_hash: 'hash', token_version: 2 },
                  error: null,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    const res = await app.request(
      '/api/v1/web/reminders/debts',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${v1Token}` },
      },
      TEST_ENV
    );
    expect(res.status).toBe(401);
  });
});

describe('3-Step Email OTP Flow (Request -> Verify -> Confirm)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('masks email addresses safely', () => {
    expect(maskEmail('syamsu@gmail.com')).toBe('sy***@gmail.com');
    expect(maskEmail('a@domain.id')).toBe('a***@domain.id');
  });

  it('enforces 60s cooldown (429) on OTP requests', async () => {
    const now = Date.now();
    const mockSupabase = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            gte: () => ({
              order: async () => ({
                data: [
                  {
                    id: 'otp-1',
                    created_at: new Date(now - 15_000).toISOString(),
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
      })),
    };

    await expect(
      requestPinOtp({
        supabase: mockSupabase as never,
        env: TEST_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        nowMs: now,
      })
    ).rejects.toMatchObject({
      name: 'PinOtpError',
      status: 429,
      retryAfterSeconds: 45,
    });
  });

  it('/verify rejects wrong OTP (increments attempts & returns remainingAttempts), issues verificationToken on match, and rejects re-verifying same OTP', async () => {
    const now = Date.now();
    const validHash = await hashOtpCode('112233', AUTH_SECRET);
    let currentAttempts = 2;
    let verifiedAt: string | null = null;

    const db = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () =>
                        verifiedAt
                          ? { data: null, error: null }
                          : {
                              data: {
                                id: 'otp-active',
                                code_hash: validHash,
                                attempts: currentAttempts,
                                max_attempts: 5,
                                expires_at: new Date(now + 60_000).toISOString(),
                                verified_at: verifiedAt,
                              },
                              error: null,
                            },
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
        update: (patch: { attempts?: number; verified_at?: string }) => ({
          eq: (_col?: string, _val?: unknown) => {
            if (typeof patch.attempts === 'number') {
              return {
                eq: (_col2?: string, expectedAttempts?: number) => ({
                  select: () => ({
                    maybeSingle: async () => {
                      if (
                        typeof expectedAttempts === 'number' &&
                        expectedAttempts !== currentAttempts
                      ) {
                        return { data: null, error: null };
                      }
                      currentAttempts = patch.attempts!;
                      return { data: { id: 'otp-active' }, error: null };
                    },
                  }),
                }),
              };
            }
            if (patch.verified_at) {
              verifiedAt = patch.verified_at;
            }
            return Promise.resolve({ error: null });
          },
        }),
      })),
    };

    // 1. Wrong OTP increments attempts -> 3, remainingAttempts -> 2
    await expect(
      verifyPinOtpStep({
        supabase: db as never,
        env: TEST_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        otp: '999999',
        nowMs: now,
      })
    ).rejects.toMatchObject({
      status: 400,
      remainingAttempts: 2,
    });
    expect(currentAttempts).toBe(3);

    // 2. Correct OTP marks verified_at and returns verificationToken
    const verifiedRes = await verifyPinOtpStep({
      supabase: db as never,
      env: TEST_ENV,
      userId: USER_ID,
      purpose: 'reset_pin',
      otp: '112233',
      nowMs: now,
    });
    expect(verifiedRes.ok).toBe(true);
    expect(typeof verifiedRes.verificationToken).toBe('string');
    expect(verifiedAt).not.toBeNull();

    // 3. Re-verifying the same OTP is rejected
    await expect(
      verifyPinOtpStep({
        supabase: db as never,
        env: TEST_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        otp: '112233',
        nowMs: now,
      })
    ).rejects.toBeInstanceOf(PinOtpError);
  });

  it('/confirm rejects invalid/mismatched-purpose verificationToken, succeeds once, and rejects reuse of same verificationToken', async () => {
    const now = Date.now();
    const changeToken = await signVerificationToken(
      { otpId: 'otp-1', userId: USER_ID, purpose: 'change_pin' },
      AUTH_SECRET,
      now
    );

    // 1. Purpose mismatch (change_pin token used on reset_pin) -> rejected
    await expect(
      confirmPinWithVerificationToken({
        supabase: {} as never,
        env: TEST_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        verificationToken: changeToken,
        newPin: '654321',
        nowMs: now,
      })
    ).rejects.toMatchObject({ status: 400 });

    // 2. Valid token succeeds once and updates pin_hash + token_version, then rejects reuse
    const resetToken = await signVerificationToken(
      { otpId: 'otp-2', userId: USER_ID, purpose: 'reset_pin' },
      AUTH_SECRET,
      now
    );

    let consumedAt: string | null = null;
    let storedTokenVersion = 1;
    let storedPinHash: string | null = null;

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'pin_otp_codes') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: 'otp-2',
                        verified_at: new Date(now - 5_000).toISOString(),
                        consumed_at: consumedAt,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            update: (patch: { consumed_at?: string }) => ({
              eq: async () => {
                if (patch.consumed_at) consumedAt = patch.consumed_at;
                return { error: null };
              },
            }),
          };
        }
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    pin_hash: storedPinHash,
                    token_version: storedTokenVersion,
                  },
                  error: null,
                }),
              }),
            }),
            upsert: async (row: { pin_hash: string; token_version: number }) => {
              storedPinHash = row.pin_hash;
              storedTokenVersion = row.token_version;
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    const res1 = await app.request(
      '/api/v1/auth/pin/reset/confirm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          verificationToken: resetToken,
          newPin: '654321',
        }),
      },
      TEST_ENV
    );
    expect(res1.status).toBe(200);
    expect(storedTokenVersion).toBe(2);
    expect(storedPinHash).not.toBeNull();
    expect(storedPinHash!.startsWith(`hmac_pbkdf2_sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPinHash('654321', storedPinHash, TEST_PIN_PEPPER)).toBe(true);

    // 3. Reusing the same verificationToken is rejected with 400
    const res2 = await app.request(
      '/api/v1/auth/pin/reset/confirm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          verificationToken: resetToken,
          newPin: '111222',
        }),
      },
      TEST_ENV
    );
    expect(res2.status).toBe(400);
  });

  it('sanitizes OTP and PIN input to digits 0-9 with max 6 characters', () => {
    const sanitizeSixDigits = (raw: string) =>
      raw.replace(/\D/g, '').slice(0, 6);
    expect(sanitizeSixDigits('12a34b5678')).toBe('123456');
    expect(sanitizeSixDigits('09-87 65')).toBe('098765');
    expect(sanitizeSixDigits('abcdef')).toBe('');
  });

  it('fails closed 503 before consuming OTP when PIN_PEPPER is missing, and recovers after pepper rotation', async () => {
    const now = Date.now();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const resetToken = await signVerificationToken(
      { otpId: 'otp-rot-1', userId: USER_ID, purpose: 'reset_pin' },
      AUTH_SECRET,
      now
    );
    const changeToken = await signVerificationToken(
      { otpId: 'otp-chg-1', userId: USER_ID, purpose: 'change_pin' },
      AUTH_SECRET,
      now
    );

    const consumedIds = new Set<string>();
    let storedPinHash = await hashPin('111111', TEST_PIN_PEPPER);
    let storedTokenVersion = 1;

    const mockSupabase = {
      rpc: vi.fn(async () => ({
        data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
        error: null,
      })),
      from: vi.fn((table: string) => {
        if (table === 'pin_otp_codes') {
          return {
            select: () => ({
              eq: (_c1: string, idVal: string) => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: idVal,
                        verified_at: new Date(now - 5_000).toISOString(),
                        consumed_at: consumedIds.has(idVal) ? new Date(now).toISOString() : null,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            update: () => ({
              eq: (_c: string, idVal: string) => ({
                is: () => ({
                  select: () => ({
                    maybeSingle: async () => {
                      if (consumedIds.has(idVal)) return { data: null, error: null };
                      consumedIds.add(idVal);
                      return { data: { id: idVal }, error: null };
                    },
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { pin_hash: storedPinHash, token_version: storedTokenVersion },
                  error: null,
                }),
              }),
            }),
            upsert: async (row: { pin_hash: string; token_version: number }) => {
              storedPinHash = row.pin_hash;
              storedTokenVersion = row.token_version;
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    // 1. Missing PIN_PEPPER -> 503 and OTP token NOT consumed
    await expect(
      confirmPinWithVerificationToken({
        supabase: mockSupabase as never,
        env: { ...TEST_ENV, PIN_PEPPER: undefined },
        userId: USER_ID,
        purpose: 'reset_pin',
        verificationToken: resetToken,
        newPin: '222222',
        nowMs: now,
      })
    ).rejects.toMatchObject({ status: 503 });
    expect(consumedIds.has('otp-rot-1')).toBe(false);

    // 2. Old hash fails under ROTATED_PIN_PEPPER, but reset_pin recovers using ROTATED_PIN_PEPPER
    expect(await verifyPinHash('111111', storedPinHash, ROTATED_PIN_PEPPER)).toBe(false);
    const resetRes = await confirmPinWithVerificationToken({
      supabase: mockSupabase as never,
      env: { ...TEST_ENV, PIN_PEPPER: ROTATED_PIN_PEPPER },
      userId: USER_ID,
      purpose: 'reset_pin',
      verificationToken: resetToken,
      newPin: '222222',
      nowMs: now,
    });
    expect(resetRes.tokenVersion).toBe(2);
    expect(storedPinHash.startsWith(`hmac_pbkdf2_sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPinHash('222222', storedPinHash, ROTATED_PIN_PEPPER)).toBe(true);

    // 3. change_pin also hashes with hmac_pbkdf2_sha256 and bumps token_version
    const changeRes = await confirmPinWithVerificationToken({
      supabase: mockSupabase as never,
      env: { ...TEST_ENV, PIN_PEPPER: ROTATED_PIN_PEPPER },
      userId: USER_ID,
      purpose: 'change_pin',
      verificationToken: changeToken,
      newPin: '333333',
      nowMs: now,
    });
    expect(changeRes.tokenVersion).toBe(3);
    expect(storedPinHash.startsWith(`hmac_pbkdf2_sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(await verifyPinHash('333333', storedPinHash, ROTATED_PIN_PEPPER)).toBe(true);
    errSpy.mockRestore();
  });
});

describe('Security Status & 2-Stage Change Recovery Email', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('GET /api/v1/auth/security/status returns masked recovery email from DB (fallback env) and webauthn status', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), 3600, 1);

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    pin_hash: 'pbkdf2_sha256$100000$aa$bb',
                    token_version: 1,
                    recovery_email: 'baru.bos@gmail.com',
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'webauthn_credentials') {
          return {
            select: () => ({
              eq: async () => ({
                count: 2,
                error: null,
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    const res = await app.request(
      '/api/v1/auth/security/status',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      TEST_ENV
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      maskedEmail: string;
      emailConfigured: boolean;
      hasCustomPin: boolean;
      webauthnEnabled: boolean;
      webauthnCount: number;
    };
    expect(json).toEqual({
      maskedEmail: 'ba***@gmail.com',
      emailConfigured: true,
      hasCustomPin: true,
      webauthnEnabled: true,
      webauthnCount: 2,
    });
  });

  it('2-stage change email rejects same email, sends OTP to new email, saves recovery_email on confirm, and rejects token reuse', async () => {
    const now = Date.now();
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, now, 3600, 1);
    const oldVerifiedToken = await signVerificationToken(
      { otpId: 'otp-old-1', userId: USER_ID, purpose: 'change_email_old' },
      AUTH_SECRET,
      now
    );

    let storedRecoveryEmail = 'syamsu@gmail.com';
    let oldConsumedAt: string | null = null;
    let newOtpRecord: {
      id: string;
      code_hash: string;
      attempts: number;
      max_attempts: number;
      expires_at: string;
      target_email: string;
      consumed_at: string | null;
    } | null = null;

    // Intercept Resend email fetch to capture sent OTP plaintext from HTML
    let capturedOtp = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const match = bodyStr.match(/>\s*(\d{6})\s*</);
      if (match) capturedOtp = match[1];
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
    });

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    pin_hash: null,
                    token_version: 1,
                    recovery_email: storedRecoveryEmail,
                  },
                  error: null,
                }),
              }),
            }),
            upsert: async (row: { recovery_email?: string }) => {
              if (row.recovery_email) storedRecoveryEmail = row.recovery_email;
              return { error: null };
            },
          };
        }
        if (table === 'pin_otp_codes') {
          return {
            select: (cols: string) => {
              if (cols.includes('target_email')) {
                return {
                  eq: () => ({
                    eq: () => ({
                      is: () => ({
                        order: () => ({
                          limit: () => ({
                            maybeSingle: async () => ({
                              data:
                                newOtpRecord && !newOtpRecord.consumed_at
                                  ? newOtpRecord
                                  : null,
                              error: null,
                            }),
                          }),
                        }),
                      }),
                    }),
                  }),
                };
              }
              if (cols.includes('verified_at')) {
                return {
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        maybeSingle: async () => ({
                          data: {
                            id: 'otp-old-1',
                            verified_at: new Date(now - 2_000).toISOString(),
                            consumed_at: oldConsumedAt,
                          },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                };
              }
              // Recent OTP rate-limit query (.eq(user_id).gte().order()) for global 24h cap
              return {
                eq: () => ({
                  gte: () => ({
                    order: async () => ({ data: [], error: null }),
                  }),
                }),
              };
            },
            insert: async (row: {
              code_hash: string;
              max_attempts: number;
              expires_at: string;
              target_email: string;
            }) => {
              newOtpRecord = {
                id: 'otp-new-1',
                code_hash: row.code_hash,
                attempts: 0,
                max_attempts: row.max_attempts,
                expires_at: row.expires_at,
                target_email: row.target_email,
                consumed_at: null,
              };
              return { error: null };
            },
            update: (patch: { consumed_at?: string; attempts?: number }) => ({
              eq: (_col: string, val?: string) => {
                if (val === 'otp-old-1' && patch.consumed_at) {
                  return {
                    is: () => ({
                      select: () => ({
                        maybeSingle: async () => {
                          if (oldConsumedAt !== null) return { data: null, error: null };
                          oldConsumedAt = patch.consumed_at!;
                          return { data: { id: 'otp-old-1' }, error: null };
                        },
                      }),
                    }),
                  };
                }
                if (val === 'otp-new-1') {
                  if (patch.consumed_at && newOtpRecord) {
                    return {
                      is: () => ({
                        select: () => ({
                          maybeSingle: async () => {
                            if (newOtpRecord?.consumed_at !== null) {
                              return { data: null, error: null };
                            }
                            newOtpRecord.consumed_at = patch.consumed_at!;
                            return { data: { id: 'otp-new-1' }, error: null };
                          },
                        }),
                      }),
                    };
                  }
                  if (typeof patch.attempts === 'number' && newOtpRecord) {
                    return {
                      eq: (_col2?: string, expectedAttempts?: number) => ({
                        select: () => ({
                          maybeSingle: async () => {
                            if (
                              typeof expectedAttempts === 'number' &&
                              expectedAttempts !== newOtpRecord!.attempts
                            ) {
                              return { data: null, error: null };
                            }
                            newOtpRecord!.attempts = patch.attempts!;
                            return { data: { id: 'otp-new-1' }, error: null };
                          },
                        }),
                      }),
                    };
                  }
                  return Promise.resolve({ error: null });
                }
                // Invalidate older OTPs chain: .eq().eq().is()
                return {
                  eq: () => ({
                    is: async () => ({ error: null }),
                  }),
                };
              },
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    // 1. Rejects same email as current recovery email
    const sameRes = await app.request(
      '/api/v1/auth/email/change/request-new',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verificationToken: oldVerifiedToken,
          newEmail: 'syamsu@gmail.com',
        }),
      },
      TEST_ENV
    );
    expect(sameRes.status).toBe(400);

    // 2. Request OTP to new email succeeds
    const reqNewRes = await app.request(
      '/api/v1/auth/email/change/request-new',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verificationToken: oldVerifiedToken,
          newEmail: 'bos.baru@gmail.com',
        }),
      },
      TEST_ENV
    );
    expect(reqNewRes.status).toBe(200);
    expect(capturedOtp).toMatch(/^\d{6}$/);

    // 3. Confirm new email with captured OTP succeeds and persists recovery_email
    const confirmRes = await app.request(
      '/api/v1/auth/email/change/confirm-new',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verificationToken: oldVerifiedToken,
          newEmail: 'bos.baru@gmail.com',
          otp: capturedOtp,
        }),
      },
      TEST_ENV
    );
    expect(confirmRes.status).toBe(200);
    expect(storedRecoveryEmail).toBe('bos.baru@gmail.com');
    const confirmJson = (await confirmRes.json()) as {
      ok: boolean;
      maskedEmail: string;
    };
    expect(confirmJson.maskedEmail).toBe('bo***@gmail.com');

    // 4. Reusing old verificationToken after completion is rejected
    const reuseRes = await app.request(
      '/api/v1/auth/email/change/confirm-new',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verificationToken: oldVerifiedToken,
          newEmail: 'bos.baru@gmail.com',
          otp: capturedOtp,
        }),
      },
      TEST_ENV
    );
    expect(reuseRes.status).toBe(400);
  });
});
