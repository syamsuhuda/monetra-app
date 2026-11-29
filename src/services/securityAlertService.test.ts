import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types/env';
import * as emailService from './emailService';
import {
  buildHardLockoutRecoveredEmailContent,
  buildHardLockoutRecoveredTelegramHtml,
  buildPinIntrusionEmailContent,
  buildPinIntrusionTelegramHtml,
  dispatchHardLockoutRecoveredAlert,
  dispatchPinIntrusionAlert,
  extractRequestSecurityMeta,
  formatSecurityTimestampWib,
  resolveOwnerTelegramChatId,
  sanitizeHeaderField,
} from './securityAlertService';
import * as telegramService from './telegramService';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_AUTH_SECRET: 'super-secret-auth-key',
  APP_USER_ID: '11111111-1111-4111-8111-111111111111',
  TELEGRAM_BOT_TOKEN: '123456:TEST_BOT_TOKEN',
  ALLOWED_TELEGRAM_IDS: '987654321',
  RESEND_API_KEY: 're_test_key',
  RECOVERY_EMAIL: 'owner@example.com',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

describe('securityAlertService (Migration 035 Real-Time Intrusion Alerts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts & sanitizes IP, country, and truncates long User-Agent with control characters stripped', () => {
    const longUa = `Mozilla/5.0 <script>alert(1)</script> ${'A'.repeat(240)}`;
    const req = new Request('https://monetra.app/api/v1/auth/login', {
      headers: {
        'cf-connecting-ip': '203.0.113.55',
        'cf-ipcountry': 'id',
        'user-agent': longUa,
      },
    });

    const meta = extractRequestSecurityMeta(req);
    expect(meta.ip).toBe('203.0.113.55');
    expect(meta.country).toBe('ID');
    expect(meta.userAgent).toBeTruthy();
    expect(meta.userAgent!.length).toBeLessThanOrEqual(160);

    const sanitizedControl = sanitizeHeaderField(`Evil\r\nHeader\x00 ${'B'.repeat(200)}`, 160);
    expect(sanitizedControl).toBeTruthy();
    expect(sanitizedControl!.length).toBeLessThanOrEqual(160);
    expect(sanitizedControl).not.toContain('\r');
    expect(sanitizedControl).not.toContain('\n');
    expect(sanitizedControl).not.toContain('\x00');
  });

  it('formats WIB timestamp deterministically and escapes malicious HTML in Telegram & Email alerts', () => {
    const wib = formatSecurityTimestampWib('2026-11-24T10:35:00.000Z');
    expect(wib).toBe('24 Nov 2026, 17:35 WIB');

    const hostileMeta = {
      ip: '198.51.100.7<img src=x>',
      country: 'SG',
      userAgent: '<b>EvilBot</b> <script>steal()</script>',
    };

    const tgHtml = buildPinIntrusionTelegramHtml({
      alertLevel: 4,
      failedAttempts: 20,
      isHardLocked: true,
      retryAfterSeconds: 0,
      source: 'Login PWA',
      meta: hostileMeta,
      occurredAtIso: '2026-11-24T10:35:00.000Z',
    });

    expect(tgHtml).toContain('KRITIS: Login PIN Monetra Dibekukan');
    expect(tgHtml).toContain('24 Nov 2026, 17:35 WIB');
    expect(tgHtml).toContain('&lt;script&gt;steal()&lt;/script&gt;');
    expect(tgHtml).not.toContain('<script>');
    expect(tgHtml).not.toContain('<img');

    const email = buildPinIntrusionEmailContent({
      alertLevel: 4,
      failedAttempts: 20,
      isHardLocked: true,
      retryAfterSeconds: 0,
      source: 'Backup & Restore',
      meta: hostileMeta,
      occurredAtIso: '2026-11-24T10:35:00.000Z',
    });

    expect(email.subject).toContain('[KRITIS]');
    expect(email.html).toContain('Backup &amp; Restore');
    expect(email.html).toContain('&lt;script&gt;steal()&lt;/script&gt;');
    expect(email.html).not.toContain('<script>steal()');
  });

  it('builds recovery notification HTML for both Telegram and Email', () => {
    const tg = buildHardLockoutRecoveredTelegramHtml({
      recoveryMethod: 'Passkey / Sidik Jari',
      meta: { ip: '203.0.113.10', country: 'ID', userAgent: 'Chrome Mobile' },
      occurredAtIso: '2026-11-24T11:00:00.000Z',
    });
    expect(tg).toContain('Akses PIN Monetra Berhasil Dipulihkan');
    expect(tg).toContain('Passkey / Sidik Jari');
    expect(tg).toContain('24 Nov 2026, 18:00 WIB');

    const email = buildHardLockoutRecoveredEmailContent({
      recoveryMethod: 'Reset PIN via Email OTP',
      meta: { ip: '203.0.113.10', country: 'ID', userAgent: 'Safari iOS' },
      occurredAtIso: '2026-11-24T11:00:00.000Z',
    });
    expect(email.subject).toContain('Dipulihkan');
    expect(email.html).toContain('Reset PIN via Email OTP');
    expect(email.html).toContain('24 Nov 2026, 18:00 WIB');
  });

  it('dispatches to BOTH Telegram and Email and never leaks secrets or throws when one channel fails', async () => {
    const sendTgSpy = vi
      .spyOn(telegramService, 'sendTelegramMessage')
      .mockResolvedValueOnce(101);
    const sendEmailSpy = vi
      .spyOn(emailService, 'sendSecurityAlertEmail')
      .mockResolvedValueOnce(undefined);

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { telegram_chat_id: 555777888 },
                  error: null,
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { recovery_email: 'syamsu@example.com' },
                error: null,
              }),
            }),
          }),
        };
      }),
    };

    const res = await dispatchPinIntrusionAlert({
      supabase: mockSupabase as never,
      env: BASE_ENV,
      userId: BASE_ENV.APP_USER_ID!,
      alertLevel: 2,
      failedAttempts: 10,
      isHardLocked: false,
      retryAfterSeconds: 900,
      source: 'Login PWA',
      meta: { ip: '203.0.113.20', country: 'ID', userAgent: 'Mozilla/5.0' },
      occurredAtIso: '2026-11-24T10:00:00.000Z',
    });

    expect(res).toEqual({ telegramSent: true, emailSent: true });
    expect(sendTgSpy).toHaveBeenCalledWith(
      BASE_ENV,
      '555777888',
      expect.stringContaining('10x berturut-turut')
    );
    expect(sendEmailSpy).toHaveBeenCalledWith(
      BASE_ENV,
      expect.objectContaining({
        toEmail: 'syamsu@example.com',
        subject: expect.stringContaining('Level 2'),
      })
    );

    // Resilience check: Telegram rejects, Email still succeeds, dispatch never throws
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendTgSpy.mockRejectedValueOnce(new Error('Telegram 502'));
    sendEmailSpy.mockResolvedValueOnce(undefined);

    const partial = await dispatchHardLockoutRecoveredAlert({
      supabase: mockSupabase as never,
      env: BASE_ENV,
      userId: BASE_ENV.APP_USER_ID!,
      recoveryMethod: 'Passkey / Sidik Jari',
      meta: { ip: '203.0.113.20', country: 'ID', userAgent: 'Mozilla/5.0' },
    });

    expect(partial).toEqual({ telegramSent: false, emailSent: true });
  });

  it('falls back to ALLOWED_TELEGRAM_IDS when DB users table has no telegram_chat_id', async () => {
    const chatId = await resolveOwnerTelegramChatId(null, BASE_ENV, 'monetra-owner');
    expect(chatId).toBe('987654321');
  });
});
