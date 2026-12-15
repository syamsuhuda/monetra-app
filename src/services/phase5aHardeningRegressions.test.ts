import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { detectAllowedReceiptImageMime } from '../routes/web/chat';
import type { Env } from '../types/env';
import { escapeCsvCell } from '../utils/csvExport';
import { getWibMonthRange } from '../utils/wibDate';
import { signAuthToken, verifyAuthToken } from './authService';
import { BackupSnapshotSchema } from './backupService';
import { BotOrchestrator } from './botOrchestrator';
import { getDashboardAnalytics } from './dashboardAnalyticsService';
import { settleDebtByCounterparty } from './debtService';
import { sendPinOtpEmail } from './emailService';
import { executeIdempotent } from './idempotencyService';
import { pruneExpiredAuthArtifacts } from './keepAliveService';
import { computePaymentAccountsHash } from './paymentAccountService';
import {
  confirmChangeEmailNewOtp,
  PinOtpError,
  requestPinOtp,
  signVerificationToken,
  verifyPinOtpStep,
  verifyVerificationToken,
} from './pinOtpService';
import { executeAccountReconciliation } from './reconciliationService';
import {
  runRecurringBillReminders,
  sendWaGatewayTextMessage,
} from './recurringBillReminderService';
import { payRecurringBill, updateRecurringBill } from './recurringBillService';
import { downloadFileAsBuffer, sendTelegramMessage } from './telegramService';
import { TransactionService } from './transactionService';
import { WalletService } from './transactions/walletService';
import { createAuthenticationOptions } from './webauthnService';
import { WhatsAppService } from './whatsappService';

const AUTH_SECRET = 'phase5a-test-auth-secret-key-987654';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_ID = '22222222-2222-4222-8222-222222222222';
const BILL_ID = '33333333-3333-4333-8333-333333333333';
const DEBT_1_ID = '44444444-4444-4444-8444-444444444441';
const DEBT_2_ID = '44444444-4444-4444-8444-444444444442';
const TX_ID = '55555555-5555-4555-8555-555555555555';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '246810',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  RESEND_API_KEY: 're_test_key',
  RECOVERY_EMAIL: 'owner@example.com',
  META_APP_SECRET: 'meta-secret-123',
  META_GRAPH_API_VERSION: 'v21.0',
  META_PHONE_NUMBER_ID: '12345',
  META_WHATSAPP_TOKEN: 'wa-token-secret',
  TELEGRAM_BOT_TOKEN: '999999:SUPER_SECRET_BOT_TOKEN_XYZ',
  TELEGRAM_WEBHOOK_SECRET: 'tg-webhook-secret',
  ALLOWED_TELEGRAM_IDS: '123456',
  WA_GATEWAY_HEALTH_URL: 'https://wa.msh.my.id/health',
  WA_GATEWAY_API_KEY: 'wa-gw-api-key-secret',
  RECURRING_BILL_WA_PHONE: '6281234567890',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
};

describe('Phase 5A Hardening Regressions — Auth, AppSec, Concurrency & Ledger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // 1. SEC-C1: Cross-protocol HMAC token confusion defense
  // =========================================================================
  it('SEC-C1: rejects OTP verification token when presented as admin Bearer token', async () => {
    const now = Date.UTC(2026, 11, 15, 10, 0, 0);
    const otpToken = await signVerificationToken(
      { otpId: 'otp-1', userId: USER_ID, purpose: 'reset_pin' },
      AUTH_SECRET,
      now
    );

    // Valid as OTP verification token
    const otpCheck = await verifyVerificationToken(
      otpToken,
      AUTH_SECRET,
      'reset_pin',
      USER_ID,
      now + 1000
    );
    expect(otpCheck).toEqual({ valid: true, otpId: 'otp-1' });

    // MUST be rejected as Bearer auth token (even with tokenVersion 1)
    const authCheck = await verifyAuthToken(otpToken, AUTH_SECRET, now + 1000, 1);
    expect(authCheck).toEqual({ valid: false });

    // Valid Bearer auth token MUST NOT pass OTP verification either
    const { token: bearerToken } = await signAuthToken(AUTH_SECRET, USER_ID, now, 3600, 1);
    expect(await verifyAuthToken(bearerToken, AUTH_SECRET, now + 1000, 1)).toEqual({
      valid: true,
      subject: USER_ID,
      tokenVersion: 1,
    });
    expect(
      await verifyVerificationToken(bearerToken, AUTH_SECRET, 'reset_pin', USER_ID, now + 1000)
    ).toEqual({ valid: false });
  });

  // =========================================================================
  // 2. SEC-M3 & SEC-L3: Atomic OTP RPC & strict target_email check
  // =========================================================================
  it('SEC-M3: requestPinOtp and verifyPinOtpStep use atomic RPCs when available', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: { ok: false, status: 'cooldown', retry_after_seconds: 42 },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { ok: false, status: 'invalid_code', remaining_attempts: 3 },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { ok: true, status: 'verified', otp_id: 'otp-atomic-1' },
        error: null,
      });

    const supabase = {
      rpc,
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      })),
    } as unknown as SupabaseClient;

    await expect(
      requestPinOtp({ supabase, env: BASE_ENV, userId: USER_ID, purpose: 'reset_pin' })
    ).rejects.toMatchObject({ status: 429, code: 'OTP_RATE_LIMITED', retryAfterSeconds: 42 });

    await expect(
      verifyPinOtpStep({
        supabase,
        env: BASE_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        otp: '123456',
      })
    ).rejects.toMatchObject({ status: 400, remainingAttempts: 3 });

    const verified = await verifyPinOtpStep({
      supabase,
      env: BASE_ENV,
      userId: USER_ID,
      purpose: 'reset_pin',
      otp: '654321',
    });
    expect(verified.ok).toBe(true);
    expect(verified.verificationToken).toBeTruthy();
    expect(rpc).toHaveBeenCalledWith('request_pin_otp_atomic', expect.any(Object));
    expect(rpc).toHaveBeenCalledWith('verify_pin_otp_atomic', expect.any(Object));
  });

  it('SEC-L3: confirmChangeEmailNewOtp rejects OTP row with missing target_email', async () => {
    const now = Date.UTC(2026, 11, 15, 10, 0, 0);
    const oldToken = await signVerificationToken(
      { otpId: 'old-otp-1', userId: USER_ID, purpose: 'change_email_old' },
      AUTH_SECRET,
      now
    );

    const supabase = {
      from: vi.fn(() => ({
        select: (cols: string) => {
          if (cols.includes('target_email')) {
            return {
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    order: () => ({
                      limit: () => ({
                        maybeSingle: async () => ({
                          data: {
                            id: 'new-otp-1',
                            code_hash: 'deadbeef',
                            attempts: 0,
                            max_attempts: 5,
                            expires_at: new Date(now + 60_000).toISOString(),
                            target_email: null,
                          },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'old-otp-1',
                      verified_at: new Date(now - 5000).toISOString(),
                      consumed_at: null,
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        },
      })),
    } as unknown as SupabaseClient;

    await expect(
      confirmChangeEmailNewOtp({
        supabase,
        env: BASE_ENV,
        userId: USER_ID,
        verificationToken: oldToken,
        newEmail: 'new@example.com',
        otp: '123456',
        nowMs: now,
      })
    ).rejects.toBeInstanceOf(PinOtpError);
  });

  // =========================================================================
  // 3. SEC-H1, SEC-H3, SEC-L1: Security Headers, 1MB Meta cap, 64KB Auth cap
  // =========================================================================
  it('SEC-H1 & SEC-L1: sets HSTS/CSP/Cache-Control on /auth/* and rejects >64KB JSON with 413', async () => {
    const app = createApp();
    const oversizedBody = JSON.stringify({ pin: '1'.repeat(70_000) });
    const res = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: oversizedBody,
      },
      BASE_ENV
    );

    expect(res.status).toBe(413);
    expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(res.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'"
    );
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('SEC-H3: rejects Meta webhook payload > 1 MB with HTTP 413 before HMAC check', async () => {
    const app = createApp();
    const huge = 'a'.repeat(1_050_000);
    const res = await app.request(
      '/api/v1/webhook/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: huge,
      },
      BASE_ENV
    );
    expect(res.status).toBe(413);
  });

  // =========================================================================
  // 4. SEC-M1: Receipt magic bytes & upload size/caption checks
  // =========================================================================
  it('SEC-M1: detectAllowedReceiptImageMime allows JPEG/PNG/WebP and blocks SVG/spoofed payloads', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]).buffer;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).buffer;
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]).buffer;
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svg = svgBytes.buffer.slice(svgBytes.byteOffset, svgBytes.byteOffset + svgBytes.byteLength) as ArrayBuffer;

    expect(detectAllowedReceiptImageMime(jpeg)).toBe('image/jpeg');
    expect(detectAllowedReceiptImageMime(png)).toBe('image/png');
    expect(detectAllowedReceiptImageMime(webp)).toBe('image/webp');
    expect(detectAllowedReceiptImageMime(svg)).toBeNull();
  });

  // =========================================================================
  // 5. SEC-H2: WebAuthn challenge cap & keepAlive auth artifact pruning
  // =========================================================================
  it('SEC-H2: prunes expired webauthn_challenges and caps active challenges to 5', async () => {
    const deletedExcess: string[] = [];
    const deletedExpired = vi.fn().mockResolvedValue({ error: null });

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'webauthn_credentials') {
          return {
            select: () => ({
              eq: async () => ({
                data: [
                  {
                    id: 'cred-1',
                    user_id: USER_ID,
                    public_key: 'pk',
                    counter: 0,
                    transports: ['internal'],
                    device_name: 'Phone',
                    created_at: new Date().toISOString(),
                  },
                ],
                error: null,
              }),
            }),
          };
        }
        if (table === 'webauthn_challenges') {
          return {
            delete: () => ({
              eq: () => ({
                eq: () => ({
                  lte: deletedExpired,
                }),
              }),
              in: async (_col: string, vals: string[]) => {
                deletedExcess.push(...vals);
                return { error: null };
              },
            }),
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: async () => ({
                    data: [
                      { challenge: 'c1' },
                      { challenge: 'c2' },
                      { challenge: 'c3' },
                      { challenge: 'c4' },
                      { challenge: 'c5' },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
            insert: async () => ({ error: null }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    const req = new Request('https://monetra.msh.my.id/api/v1/auth/webauthn/login/options', {
      method: 'POST',
      headers: { Origin: 'https://monetra.msh.my.id' },
    });
    await createAuthenticationOptions(supabase, BASE_ENV, req);

    expect(deletedExpired).toHaveBeenCalledTimes(1);
    expect(deletedExcess).toEqual(['c5']);

    // Also test keepAliveService.pruneExpiredAuthArtifacts
    const prunedTables: string[] = [];
    const cronSupabase = {
      from: vi.fn((table: string) => ({
        delete: () => ({
          lte: async () => {
            prunedTables.push(table);
            return { error: null };
          },
        }),
      })),
    } as unknown as SupabaseClient;
    await pruneExpiredAuthArtifacts(cronSupabase);
    expect(prunedTables).toEqual(['webauthn_challenges', 'pin_otp_codes']);
  });

  // =========================================================================
  // 6. SEC-H4 & SEC-M4: BackupDebtPaymentSchema strict UUID & CSV formula guard
  // =========================================================================
  it('SEC-H4: BackupSnapshotSchema rejects debtPayments with null wallet_id', () => {
    const res = BackupSnapshotSchema.safeParse({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      userPreferences: { defaultWalletId: WALLET_ID },
      counts: {
        wallets: 1,
        categories: 0,
        paymentAccounts: 0,
        savingsGoals: 0,
        budgets: 0,
        receivables: 0,
        debts: 1,
        transactions: 0,
        debtPayments: 1,
        walletReconciliations: 0,
      },
      data: {
        wallets: [
          {
            id: WALLET_ID,
            name: 'BCA',
            slug: 'bca',
            type: 'bank',
            initial_balance: 100000,
            current_balance: 100000,
            is_archived: false,
          },
        ],
        categories: [],
        paymentAccounts: [],
        savingsGoals: [],
        budgets: [],
        receivables: [],
        debts: [
          {
            id: DEBT_1_ID,
            direction: 'payable',
            counterparty_name: 'Andi',
            total_amount: 50000,
            paid_amount: 10000,
            status: 'partial',
            affects_wallet: false,
          },
        ],
        transactions: [],
        debtPayments: [
          {
            id: TX_ID,
            debt_id: DEBT_1_ID,
            wallet_id: null,
            amount: 10000,
          },
        ],
        walletReconciliations: [],
      },
    });
    expect(res.success).toBe(false);
  });

  it('SEC-M4: escapeCsvCell blocks formula injection with leading whitespace/tab/CR', () => {
    expect(escapeCsvCell(' =SUM(A1:A10)', ',')).toBe("' =SUM(A1:A10)");
    expect(escapeCsvCell('   +cmd|test', ',')).toBe("'   +cmd|test");
    expect(escapeCsvCell('\t=1+1', ',')).toBe("'\t=1+1");
    expect(escapeCsvCell('\r-100', ',')).toBe("' -100");
    expect(escapeCsvCell('  @HYPERLINK("http://x")', ',')).toContain("'");
    expect(escapeCsvCell('Nasi Goreng', ',')).toBe('Nasi Goreng');
  });

  // =========================================================================
  // 7. SEC-M2, SEC-L1, SEC-L3: Outbound fetch timeout, 4MB limit, redirect:'manual' + 3xx reject
  // =========================================================================
  it('SEC-M2/L1/L3: outbound fetches set AbortSignal.timeout, 4MB download cap, and redirect:manual (rejecting 3xx)', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { 'content-length': '20' },
        });
      })
    );

    await sendPinOtpEmail(BASE_ENV, { toEmail: 'a@b.com', otp: '123456', purpose: 'reset_pin' });
    await new WhatsAppService(BASE_ENV).sendTextMessage('628123456789', 'halo');
    await sendTelegramMessage(BASE_ENV, 123456, 'halo');
    await sendWaGatewayTextMessage({
      sendUrl: 'https://wa.msh.my.id/send',
      apiKey: 'secret-key',
      to: '6281234567890',
      message: 'test',
      env: BASE_ENV,
    });

    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(c.init?.signal).toBeDefined();
    }
    expect(calls[3].init?.redirect).toBe('manual');

    // Verify 301/302/307/308 redirects are rejected explicitly and body.cancel() is invoked
    for (const redirectStatus of [301, 302, 307, 308]) {
      const cancelSpy = vi.fn(async () => undefined);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: redirectStatus,
          headers: new Headers({ location: 'https://evil.example/steal' }),
          body: { cancel: cancelSpy },
        }))
      );
      const redirRes = await sendWaGatewayTextMessage({
        sendUrl: 'https://wa.msh.my.id/send',
        apiKey: 'secret-key',
        to: '6281234567890',
        message: 'test',
        env: BASE_ENV,
      });
      expect(redirRes).toEqual({
        ok: false,
        status: redirectStatus,
        reason: `Unexpected redirect (HTTP ${redirectStatus})`,
      });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    }

    // SEC-L1: downloadFileAsBuffer rejects > 4MB Content-Length
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(10), {
        status: 200,
        headers: { 'content-length': String(5 * 1024 * 1024) },
      }))
    );
    await expect(downloadFileAsBuffer(BASE_ENV, 'photos/big.jpg')).rejects.toThrow(/4 MB/i);
  });

  // =========================================================================
  // 8. CONC-H4: Idempotency CAS fencing token (`claimed_at`)
  // =========================================================================
  it('CONC-H4: executeIdempotent fences status updates with status=processing & updated_at=claimed_at', async () => {
    const eqCalls: Array<[string, unknown]> = [];
    const claimedAt = '2026-12-15T03:00:00.123456Z';

    const makeChain = () => {
      const chain: {
        eq: (c: string, v: unknown) => typeof chain;
        then: (resolve: (v: { error: null }) => void) => void;
      } = {
        eq: (c: string, v: unknown) => {
          eqCalls.push([c, v]);
          return chain;
        },
        then: (resolve) => resolve({ error: null }),
      };
      return chain;
    };

    const supabase = {
      rpc: vi.fn().mockResolvedValue({
        data: [{ outcome: 'claimed', response_status: null, response_body: null, claimed_at: claimedAt }],
        error: null,
      }),
      from: vi.fn(() => ({
        update: () => makeChain(),
      })),
    } as unknown as SupabaseClient;

    const res = await executeIdempotent({
      supabase,
      userId: USER_ID,
      key: 'idem_fencing_test_01',
      endpoint: 'POST /test',
      requestHash: 'hash123',
      execute: async () => ({ status: 200, body: { ok: true } }),
    });

    expect(res.status).toBe(200);
    expect(eqCalls).toContainEqual(['status', 'processing']);
    expect(eqCalls).toContainEqual(['updated_at', claimedAt]);
  });

  // =========================================================================
  // 9. AUD-C1 / CONC-C1 / CONC-H2 / CONC-H6: Stale cycle, balance & updatedAt
  // =========================================================================
  it('AUD-C1/CONC-C1/CONC-H6: payRecurringBill passes expectedCycleDueDate & updateRecurringBill rejects stale updatedAt', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'BILL_CYCLE_ALREADY_PAID' },
    });
    const supabase = {
      rpc,
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: BILL_ID,
                  user_id: USER_ID,
                  name: 'Spotify',
                  amount: 55000,
                  interval_months: 1,
                  due_day: 15,
                  next_due_date: '2026-04-15',
                  reminder_days_before: [1, 0],
                  is_active: true,
                  updated_at: '2026-12-15T02:00:00.000Z',
                },
                error: null,
              }),
            }),
          }),
        }),
      })),
    } as unknown as SupabaseClient;

    await expect(
      payRecurringBill(supabase, USER_ID, {
        billId: BILL_ID,
        walletId: WALLET_ID,
        expectedCycleDueDate: '2026-04-15',
      })
    ).rejects.toMatchObject({ code: 'BILL_CYCLE_ALREADY_PAID', status: 409 });

    expect(rpc).toHaveBeenCalledWith(
      'pay_recurring_bill_atomic',
      expect.objectContaining({ p_expected_cycle_due_date: '2026-04-15' })
    );

    await expect(
      updateRecurringBill(supabase, USER_ID, BILL_ID, {
        amount: 60000,
        expectedUpdatedAt: '2026-12-15T01:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT_STALE_DATA', status: 409 });
  });

  it('CONC-H2: executeAccountReconciliation forwards expectedRecordedBalance & throws STALE_WALLET_BALANCE', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'STALE_WALLET_BALANCE|wallet=BCA|expected=500000|actual=450000' },
    });
    const supabase = { rpc } as unknown as SupabaseClient;

    await expect(
      executeAccountReconciliation(supabase, USER_ID, {
        accountId: WALLET_ID,
        actualBalance: 400000,
        resolutionType: 'adjustment',
        expectedRecordedBalance: 500000,
      })
    ).rejects.toThrow('STALE_WALLET_BALANCE');

    expect(rpc).toHaveBeenCalledWith(
      'reconcile_account_balance_atomic',
      expect.objectContaining({ p_expected_recorded_balance: 500000 })
    );
  });

  // =========================================================================
  // 10. CONC-H3: Atomic FIFO debt settlement & atomic local batch lines
  // =========================================================================
  it('CONC-H3: settleDebtByCounterparty uses settle_debts_fifo_atomic for multiple debts', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        paidAmount: 80000,
        walletId: WALLET_ID,
        walletName: 'BCA',
        updatedWalletBalance: 420000,
        remainingTotalAfter: 20000,
        isFullyPaid: false,
        allocations: [
          {
            debtId: DEBT_1_ID,
            counterpartyName: 'Andi',
            paidAmount: 50000,
            remainingAfter: 0,
            statusAfter: 'paid',
          },
          {
            debtId: DEBT_2_ID,
            counterpartyName: 'Andi',
            paidAmount: 30000,
            remainingAfter: 20000,
            statusAfter: 'partial',
          },
        ],
      },
      error: null,
    });

    const supabase = {
      rpc,
      from: vi.fn((table: string) => {
        if (table === 'debts') {
          const rows = [
            {
              id: DEBT_1_ID,
              user_id: USER_ID,
              direction: 'payable',
              counterparty_name: 'Andi',
              total_amount: 50000,
              paid_amount: 0,
              status: 'unpaid',
              affects_wallet: false,
              created_at: '2026-12-01T00:00:00Z',
              updated_at: '2026-12-01T00:00:00Z',
            },
            {
              id: DEBT_2_ID,
              user_id: USER_ID,
              direction: 'payable',
              counterparty_name: 'Andi',
              total_amount: 50000,
              paid_amount: 0,
              status: 'unpaid',
              affects_wallet: false,
              created_at: '2026-12-02T00:00:00Z',
              updated_at: '2026-12-02T00:00:00Z',
            },
          ];
          return {
            select: () => ({
              eq: () => ({
                order: () => ({
                  order: async () => ({ data: rows, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'debt_payments') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { id: WALLET_ID, name: 'BCA', current_balance: 500000, is_archived: false },
                    error: null,
                  }),
                }),
                then: (resolve: (v: unknown) => void) =>
                  resolve({ data: [{ id: WALLET_ID, name: 'BCA' }], error: null }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    const res = await settleDebtByCounterparty(supabase, USER_ID, {
      counterpartyQuery: 'Andi',
      direction: 'payable',
      amount: 80000,
      walletId: WALLET_ID,
      walletName: 'BCA',
      idempotencyKey: 'fifo_test_1',
    });

    expect(res.ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith(
      'settle_debts_fifo_atomic',
      expect.objectContaining({
        p_debt_ids: [DEBT_1_ID, DEBT_2_ID],
        p_total_amount: 80000,
        p_idempotency_key: 'fifo_test_1',
      })
    );
  });

  it('CONC-H3: BotOrchestrator routes pure multi-line local batch to atomic recordTransactionsBatch', async () => {
    const batchSpy = vi.fn().mockResolvedValue({
      recordedCount: 2,
      items: [
        { duplicate: false, transaction_id: 'tx-1', transaction_date: '2026-12-15T03:00:00Z' },
        { duplicate: false, transaction_id: 'tx-2', transaction_date: '2026-12-15T03:00:00Z' },
      ],
      totalBalance: 470000,
    });
    const singleSpy = vi.fn();

    const txService = {
      getUserWallets: vi.fn().mockResolvedValue([
        { id: WALLET_ID, name: 'BCA', slug: 'bca', current_balance: 500000, is_archived: false },
      ]),
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: { id: WALLET_ID, name: 'BCA', slug: 'bca', current_balance: 500000, is_archived: false },
        availableWallets: [
          { id: WALLET_ID, name: 'BCA', slug: 'bca', current_balance: 500000, is_archived: false },
        ],
      }),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'cat-1',
        name: 'Makanan & Minuman',
        slug: 'makanan',
        type: 'expense',
        icon: '🍽️',
      }),
      recordTransactionsBatch: batchSpy,
      recordTransaction: singleSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(txService);
    const result = await orchestrator.processMessage({
      user: {
        id: USER_ID,
        phone_number: '628123',
        full_name: 'Bos',
        currency: 'IDR',
        timezone: 'Asia/Jakarta',
        default_wallet_id: WALLET_ID,
      },
      text: 'kopi 20rb bca\nparkir 10rb bca',
      source: 'web',
      externalMessageId: 'web_batch_test_1',
    });

    expect(result.kind).toBe('reply');
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0][0]).toHaveLength(2);
    expect(singleSpy).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 11. CONC-H5: Recurring bill reminders live re-verify + claim-before-send
  // =========================================================================
  it('CONC-H5: skips sending when bill was paid concurrently and releases claim on delivery failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"paused"}', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const releasedIds: string[] = [];
    const billPaid = {
      id: 'bill-paid',
      user_id: USER_ID,
      name: 'Spotify',
      amount: 55000,
      default_wallet_id: WALLET_ID,
      interval_months: 1,
      due_day: 15,
      next_due_date: '2026-12-15',
      reminder_days_before: [1, 0],
      is_active: true,
    };
    const billUnpaid = {
      id: 'bill-unpaid',
      user_id: USER_ID,
      name: 'VPS',
      amount: 150000,
      default_wallet_id: WALLET_ID,
      interval_months: 3,
      due_day: 15,
      next_due_date: '2026-12-15',
      reminder_days_before: [7, 1, 0],
      is_active: true,
    };

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'recurring_bills') {
          return {
            select: () => ({
              eq: (col: string, val: unknown) => {
                if (col === 'id') {
                  const found = val === 'bill-paid' ? billPaid : billUnpaid;
                  return { maybeSingle: async () => ({ data: found, error: null }) };
                }
                return { order: async () => ({ data: [billPaid, billUnpaid], error: null }) };
              },
            }),
          };
        }
        if (table === 'recurring_bill_payments') {
          return {
            select: () => ({
              eq: (_c1: string, billId: unknown) => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: billId === 'bill-paid' ? { id: 'pay-already-done' } : null,
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'users') {
          return { select: () => ({ in: async () => ({ data: [{ id: USER_ID, phone_number: '6281234567890' }], error: null }) }) };
        }
        if (table === 'wallets') {
          return { select: () => ({ in: async () => ({ data: [{ id: WALLET_ID, name: 'BCA' }], error: null }) }) };
        }
        if (table === 'recurring_bill_reminder_logs') {
          return {
            upsert: () => ({
              select: () => ({
                maybeSingle: async () => ({ data: { id: 'claim-row-1' }, error: null }),
              }),
            }),
            delete: () => ({
              eq: async (_c: string, id: string) => {
                releasedIds.push(id);
                return { error: null };
              },
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    const res = await runRecurringBillReminders(BASE_ENV, {
      supabaseOverride: supabase,
      now: new Date('2026-12-15T01:00:00Z'),
    });

    // bill-paid skipped before WA send; bill-unpaid claimed -> 503 failed -> claim released
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(releasedIds).toEqual(['claim-row-1']);
    expect(res.sent).toBe(0);
    expect(res.failed).toBe(1);
  });

  // =========================================================================
  // 12. CONC-M4, AUD-H3, AUD-M6, AUD-L2, AUD-L4, CONC-H6 payment accounts hash
  // =========================================================================
  it('CONC-M4: WalletService.updateWallet chains is_archived=false on non-unarchive updates', async () => {
    const eqArgs: Array<[string, unknown]> = [];
    const walletRow = {
      id: WALLET_ID,
      user_id: USER_ID,
      name: 'BCA',
      slug: 'bca',
      type: 'bank',
      initial_balance: 100000,
      current_balance: 100000,
      is_archived: false,
      is_emergency_fund: false,
    };

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { default_wallet_id: WALLET_ID }, error: null }),
              }),
            }),
          };
        }
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: walletRow, error: null }),
                  order: async () => ({ data: [walletRow], error: null }),
                }),
              }),
            }),
            update: () => {
              const chain: {
                eq: (c: string, v: unknown) => typeof chain;
                select: () => { single: () => Promise<{ data: typeof walletRow; error: null }> };
              } = {
                eq: (c: string, v: unknown) => {
                  eqArgs.push([c, v]);
                  return chain;
                },
                select: () => ({
                  single: async () => ({
                    data: { ...walletRow, is_emergency_fund: true },
                    error: null,
                  }),
                }),
              };
              return chain;
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    const svc = new WalletService(supabase);
    await svc.updateWallet(USER_ID, WALLET_ID, { isEmergencyFund: true });
    expect(eqArgs).toContainEqual(['is_archived', false]);
  });

  it('AUD-H3: getDashboardAnalytics splits disjoint selectedMonth vs currentMonth runway queries', async () => {
    const txWindows: Array<{ gte?: string; lt?: string }> = [];
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'transactions') {
          const w: { gte?: string; lt?: string } = {};
          const chain = {
            select: () => chain,
            eq: () => chain,
            in: () => chain,
            is: () => chain,
            gte: (_c: string, v: string) => {
              w.gte = v;
              return chain;
            },
            lt: (_c: string, v: string) => {
              w.lt = v;
              txWindows.push(w);
              return chain;
            },
            order: () => chain,
            range: async () => ({ data: [], error: null }),
          };
          return chain;
        }
        if (table === 'wallets') {
          return { select: () => ({ eq: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) }) };
        }
        if (table === 'category_budgets') {
          return { select: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) };
        }
        if (table === 'debts') {
          return { select: () => ({ eq: () => ({ in: async () => ({ data: [], error: null }) }) }) };
        }
        if (table === 'recurring_bills') {
          return { select: () => ({ eq: () => ({ eq: () => ({ lte: async () => ({ data: [], error: null }) }) }) }) };
        }
        if (table === 'users') {
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { emergency_fund_target_months: 6 }, error: null }) }) }) };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    // Viewing 2024-01 while current month is 2026-12 -> disjoint windows -> 2 separate transaction queries
    await getDashboardAnalytics(supabase, USER_ID, {
      month: '2024-01',
      trendMode: '6m',
      now: new Date('2026-12-15T05:00:00Z'),
    });
    expect(txWindows).toHaveLength(2);
  });

  it('AUD-L4, AUD-M6, CONC-H6: validates wibDate year bounds, budget max, calendar dueDate, and paymentAccountsHash', async () => {
    expect(() => getWibMonthRange('1999-12')).toThrow(/2000-2100/);
    expect(() => getWibMonthRange('2101-01')).toThrow(/2000-2100/);
    expect(getWibMonthRange('2026-04').month).toBe('2026-04');

    const h1 = await computePaymentAccountsHash([
      { id: '1', label: 'BCA', accountNumber: '123456', accountName: 'Bos', isDefault: true },
    ]);
    const h2 = await computePaymentAccountsHash([
      { id: '1', label: 'BCA', accountNumber: '999999', accountName: 'Bos', isDefault: true },
    ]);
    expect(h1).not.toBe(h2);

    // Invalid calendar date on POST /debts -> HTTP 400 (not 500)
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { token_version: 1 }, error: null }),
          }),
        }),
      })),
    } as never);

    const app = createApp();
    const badDateRes = await app.request(
      '/api/v1/web/debts',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          direction: 'payable',
          counterpartyName: 'Budi',
          totalAmount: 50000,
          dueDate: '2026-02-30',
        }),
      },
      BASE_ENV
    );
    expect(badDateRes.status).toBe(400);

    // Budget limit > 1T -> HTTP 400
    const badBudgetRes = await app.request(
      '/api/v1/web/budgets',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          category: 'Makanan & Minuman',
          monthlyLimit: 2_000_000_000_000,
        }),
      },
      BASE_ENV
    );
    expect(badBudgetRes.status).toBe(400);
  });

  // =========================================================================
  // 13. SQL Migration 042 Static Contract Integrity Check
  // =========================================================================
  it('SQL 042 contains all mandatory Phase 5A database hardening contracts', () => {
    const sql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/042_comprehensive_audit_hardening.sql'),
      'utf8'
    );
    const verifySql = readFileSync(
      resolve(process.cwd(), 'supabase/tests/042_verify.sql'),
      'utf8'
    );

    expect(sql).toContain('p_expected_cycle_due_date DATE DEFAULT NULL');
    expect(sql).toContain('BILL_CYCLE_ALREADY_PAID');
    expect(sql).toContain('FOR NO KEY UPDATE');
    expect(sql).toContain("COALESCE(NULLIF(TRIM(v_item->>'icon'), ''), '📦')");
    expect(sql).toContain("COALESCE(NULLIF(left(TRIM(COALESCE(v_item->>'color', '')), 20), ''), '#64748b')");
    expect(sql).toContain("COALESCE(NULLIF(TRIM(v_item->>'merchant'), ''), 'Talangan')");
    expect(sql).toContain('IF v_wallet_id IS NULL OR NOT EXISTS');
    expect(sql).toContain('v_wallet_found BOOLEAN := false');
    expect(sql).toContain('p_expected_recorded_balance BIGINT DEFAULT NULL');
    expect(sql).toContain('STALE_WALLET_BALANCE');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.settle_debts_fifo_atomic');
    expect(sql).toContain('claimed_at TIMESTAMPTZ');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.request_pin_otp_atomic');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.verify_pin_otp_atomic');
    expect(sql).toContain("LEFT(v_ext_msg_id, 124) || '_fee'");
    expect(sql).toContain("'biaya-admin'");

    // Ensure pay_recurring_bill_atomic NEVER silently NULLs v_ext_msg_id
    const payBillFn = sql.slice(
      sql.indexOf('CREATE OR REPLACE FUNCTION public.pay_recurring_bill_atomic'),
      sql.indexOf('CREATE OR REPLACE FUNCTION public.restore_user_backup_atomic')
    );
    expect(payBillFn).not.toContain('v_ext_msg_id := NULL;');

    // Non-destructive verification script wraps in BEGIN ... ROLLBACK
    expect(verifySql).toContain('BEGIN;');
    expect(verifySql).toContain('ROLLBACK;');
  });
});
