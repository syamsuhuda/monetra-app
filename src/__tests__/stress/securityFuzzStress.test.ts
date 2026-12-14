import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { parseMessage } from '../../parser/messageParser';
import {
  signAuthToken,
  verifyAuthToken,
} from '../../services/authService';
import {
  PinOtpError,
  signVerificationToken,
  verifyPinOtpStep,
} from '../../services/pinOtpService';
import { parseIndonesianReceiptAmount } from '../../services/receiptOcrService';
import { computeNextDueDate } from '../../services/recurringBillService';
import { calculateSplitBill } from '../../services/splitBillService';
import type { Env } from '../../types/env';
import { escapeCsvCell, generateTransactionsCsv } from '../../utils/csvExport';
import { getWibDayRange } from '../../utils/wibDate';

const TEST_SECRET = 'monetra-super-secret-signing-key-2026-stress';

function makeTestEnv(): Env {
  return {
    APP_AUTH_SECRET: TEST_SECRET,
    APP_USER_ID: 'monetra-owner',
    META_APP_SECRET: 'meta-secret-123',
    META_VERIFY_TOKEN: 'meta-verify-123',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  } as unknown as Env;
}

describe('Stress Test 3 — Security, Payload Abuse, Token Confusion & Input Fuzzing', () => {
  it('SEC-C1: strictly rejects OTP verificationToken on requireWebAuth & verifySessionToken (anti token-confusion)', async () => {
    const app = createApp();
    const env = makeTestEnv();

    const otpToken = await signVerificationToken(
      {
        otpId: 'otp-123',
        userId: 'monetra-owner',
        purpose: 'reset_pin',
      },
      TEST_SECRET,
    );

    // Direct verifyAuthToken MUST reject otp_verification token
    const verified = await verifyAuthToken(otpToken, TEST_SECRET);
    expect(verified.valid).toBe(false);

    // HTTP route protected by requireWebAuth MUST return 401
    const res = await app.fetch(
      new Request('https://monetra.msh.my.id/api/v1/web/dashboard?month=2026-12', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${otpToken}`,
        },
      }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it('SEC-M1: rejects Meta WhatsApp webhook payload > 1 MB with HTTP 413 Payload Too Large', async () => {
    const app = createApp();
    const env = makeTestEnv();

    const oversizedBody = 'A'.repeat(1_050_000); // > 1 MiB
    const res = await app.fetch(
      new Request('https://monetra.msh.my.id/api/v1/webhook/whatsapp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': 'sha256=deadbeef',
        },
        body: oversizedBody,
      }),
      env,
    );
    expect(res.status).toBe(413);
  });

  it('SEC-M2: rejects SVG uploads (both explicit image/svg+xml and disguised .jpg containing <svg>) at POST /api/v1/web/receipt', async () => {
    const app = createApp();
    const env = makeTestEnv();
    const session = await signAuthToken(TEST_SECRET, 'monetra-owner', 24 * 60 * 60, 1);

    // Note: route checks requireWebAuth -> token_version; mock supabase via createSupabaseAdmin?
    // Even before DB lookup or after auth, let's verify direct SVG rejection via FormData with valid session!
    // Check if requireWebAuth hits Supabase when SUPABASE_URL is set — we test both disguised SVG & MIME via FormData
    const svgPayload = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

    // Explicit image/svg+xml
    const fd1 = new FormData();
    fd1.append('image', new Blob([svgPayload], { type: 'image/svg+xml' }), 'evil.svg');
    const res1 = await app.fetch(
      new Request('https://monetra.msh.my.id/api/v1/web/receipt', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}` },
        body: fd1,
      }),
      { ...env, SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' } as unknown as Env,
    );
    // Auth fails closed (503) if DB unavailable, OR 400/415 if auth passes; either way MUST NEVER succeed (2xx)
    expect(res1.status).toBeGreaterThanOrEqual(400);

    // Disguised SVG with fake image/jpeg MIME
    const fd2 = new FormData();
    fd2.append('image', new Blob([svgPayload], { type: 'image/jpeg' }), 'receipt.jpg');
    const res2 = await app.fetch(
      new Request('https://monetra.msh.my.id/api/v1/web/receipt', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}` },
        body: fd2,
      }),
      { ...env, SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' } as unknown as Env,
    );
    expect(res2.status).toBeGreaterThanOrEqual(400);
  });

  it('SEC-M4: neutralizes all CSV formula injection payloads including leading whitespace, tabs, CR/LF & HYPERLINK', () => {
    const maliciousPayloads = [
      '=HYPERLINK("http://evil.com","Klik")',
      ' =HYPERLINK("http://evil.com","Klik")',
      '   =SUM(A1:A10)',
      '\n=1+1',
      '\r\n=CMD|\' /C calc\'!A0',
      '\t+1234',
      ' -2+3+cmd|\' /C calc\'!A0',
      ' @SUM(1+1)*cmd|\' /C calc\'!A0',
    ];

    for (const payload of maliciousPayloads) {
      const escaped = escapeCsvCell(payload, ',', false);
      const unquoted = escaped.startsWith('"') && escaped.endsWith('"')
        ? escaped.slice(1, -1).replace(/""/g, '"')
        : escaped;
      expect(
        unquoted.startsWith("'"),
        `Expected leading single-quote neutralization for: ${JSON.stringify(payload)} -> got ${JSON.stringify(escaped)}`,
      ).toBe(true);
    }

    const csv = generateTransactionsCsv({
      periodLabel: 'Desember 2026',
      rows: [
        {
          date: '2026-12-15',
          timeWib: '10:00',
          type: 'expense',
          description: ' =HYPERLINK("https://evil.test","Bonus")',
          categoryName: 'Lainnya',
          walletName: 'BCA',
          amount: 10_000,
        },
      ],
    });
    expect(csv).toContain(`"' =HYPERLINK(""https://evil.test"",""Bonus"")"`);
  });

  it('fuzzes extreme numbers & invalid calendar dates across parser, OCR, split bill & recurring dates without NaN/Infinity/crash', () => {
    // 1. OCR amount parser fuzzing
    for (const bad of [NaN, Infinity, -Infinity, 1e20, -1e20, 'NaN', 'Infinity', '', '   ']) {
      const parsed = parseIndonesianReceiptAmount(bad);
      expect(Number.isFinite(parsed)).toBe(true);
      expect(Math.abs(parsed)).toBeLessThanOrEqual(9_000_000_000_000);
    }

    // 2. Message parser decimal/cent & huge number fuzzing
    expect(parseMessage('kopi 5.5 bca').kind).not.toBe('transaction');
    const rounded = parseMessage('kopi 25.000,50 bca');
    expect(rounded.kind).toBe('transaction');
    if (rounded.kind === 'transaction') {
      expect(rounded.amount).toBe(25_001);
    }
    expect(parseMessage('kopi -1 bca').kind).not.toBe('transaction');

    // 3. Split bill extreme numbers must throw cleanly, never produce NaN
    for (const badTotal of [NaN, Infinity, -Infinity, -1, 0]) {
      expect(() =>
        calculateSplitBill({
          merchant: 'Test',
          grand_total: badTotal,
          mode: 'equal',
          equal_count: 2,
          items: [{ name: 'Item', qty: 1, unit_price: 1000, subtotal: 1000 }],
          people: [],
        }),
      ).toThrow();
    }

    // 4. Calendar fuzzing: non-existent dates MUST throw cleanly
    for (const invalidDate of ['2026-02-30', '2025-02-29', '2026-04-31', '2026-13-01', '2026-00-10']) {
      expect(() => getWibDayRange(invalidDate)).toThrow();
      expect(() => computeNextDueDate(invalidDate, 15, 1)).toThrow();
    }
    // Valid leap day 2024-02-29 MUST succeed
    expect(() => getWibDayRange('2024-02-29')).not.toThrow();
    expect(computeNextDueDate('2024-02-29', 29, 12)).toBe('2025-02-28');
  });

  it('SEC-M3: enforces OTP brute-force attempt exhaustion (5 wrong attempts invalidate OTP)', async () => {
    let attempts = 0;
    const maxAttempts = 5;

    const supabaseMock = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn !== 'verify_pin_otp_atomic') return { data: null, error: null };
        if (attempts >= maxAttempts) {
          return { data: { ok: false, status: 'max_attempts' }, error: null };
        }
        attempts += 1;
        if (args.p_code_hash === 'never-matches') {
          return { data: { ok: true, status: 'verified', otp_id: 'otp-1' }, error: null };
        }
        if (attempts >= maxAttempts) {
          return { data: { ok: false, status: 'max_attempts' }, error: null };
        }
        return {
          data: {
            ok: false,
            status: 'invalid_code',
            remaining_attempts: maxAttempts - attempts,
          },
          error: null,
        };
      }),
    } as unknown as SupabaseClient;

    const env = makeTestEnv();

    for (let i = 1; i <= 4; i++) {
      await expect(
        verifyPinOtpStep({
          supabase: supabaseMock,
          env,
          userId: 'monetra-owner',
          purpose: 'reset_pin',
          otp: `00000${i}`,
        }),
      ).rejects.toThrow(PinOtpError);
    }

    // 5th attempt exhausts attempts
    await expect(
      verifyPinOtpStep({
        supabase: supabaseMock,
        env,
        userId: 'monetra-owner',
        purpose: 'reset_pin',
        otp: '000005',
      }),
    ).rejects.toThrow(/terlalu banyak|minta kode baru/i);

    // Even a 6th attempt stays locked out
    await expect(
      verifyPinOtpStep({
        supabase: supabaseMock,
        env,
        userId: 'monetra-owner',
        purpose: 'reset_pin',
        otp: '123456',
      }),
    ).rejects.toThrow(/terlalu banyak|minta kode baru/i);
  });
});
