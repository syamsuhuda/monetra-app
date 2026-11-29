import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({
    from: vi.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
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
      return {
        data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
        error: null,
      };
    }),
  })),
}));
import {
  requireWebAuth,
  signAuthToken,
  verifyAccessPin,
  verifyAuthToken,
} from './authService';
import type { Env } from '../types/env';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '246810',
  APP_AUTH_SECRET: 'super-secret-auth-key-for-hmac',
  APP_USER_ID: 'user-uuid-1',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

describe('authService - Single-User PIN & 30-Day HMAC-SHA256 Token', () => {
  it('verifies PIN in constant time', () => {
    expect(verifyAccessPin('246810', '246810')).toBe(true);
    expect(verifyAccessPin('000000', '246810')).toBe(false);
    expect(verifyAccessPin('24681', '246810')).toBe(false);
    expect(verifyAccessPin('', '246810')).toBe(false);
  });

  it('signs and verifies 30-day HMAC-SHA256 token and rejects expired/tampered tokens', async () => {
    const now = Date.UTC(2026, 10, 20, 6, 0, 0);
    const { token, expiresAt } = await signAuthToken(
      TEST_ENV.APP_AUTH_SECRET!,
      'user-uuid-1',
      now
    );

    expect(expiresAt).toBe(new Date(now + 30 * 86400 * 1000).toISOString());

    const validRes = await verifyAuthToken(token, TEST_ENV.APP_AUTH_SECRET, now + 1000);
    expect(validRes).toEqual({
      valid: true,
      subject: 'user-uuid-1',
      tokenVersion: 1,
    });

    // Tampered token
    const tampered = `${token.slice(0, -1)}X`;
    expect(await verifyAuthToken(tampered, TEST_ENV.APP_AUTH_SECRET, now + 1000)).toEqual({
      valid: false,
    });

    // Expired after 30 days + 1 second
    const after30Days = now + 30 * 86400 * 1000 + 1000;
    expect(await verifyAuthToken(token, TEST_ENV.APP_AUTH_SECRET, after30Days)).toEqual({
      valid: false,
    });
  });

  it('POST /api/v1/auth/login returns 401 on wrong PIN and 200 with token on valid PIN', async () => {
    const app = createApp();

    const failReq = new Request('http://localhost/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '999999' }),
    });
    const failRes = await app.fetch(failReq, TEST_ENV);
    expect(failRes.status).toBe(401);

    const okReq = new Request('http://localhost/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '246810' }),
    });
    const okRes = await app.fetch(okReq, TEST_ENV);
    expect(okRes.status).toBe(200);
    const data = (await okRes.json()) as { token: string; expiresAt: string };
    expect(typeof data.token).toBe('string');
    expect(data.token.split('.')).toHaveLength(2);
    expect(typeof data.expiresAt).toBe('string');
  });

  describe('requireWebAuth fail-closed security check', () => {
    beforeEach(() => {
      vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { token_version: 2 }, error: null }),
            }),
          }),
        })),
      } as never);
    });

    it('returns 503 fail-closed when Supabase security lookup returns a DB error', async () => {
      vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: null,
                error: { code: '08006', message: 'connection failure' },
              }),
            }),
          }),
        })),
      } as never);

      const mini = new Hono<{ Bindings: Env }>();
      mini.get('/protected', requireWebAuth, (c) => c.json({ ok: true }, 200));

      const { token } = await signAuthToken(
        TEST_ENV.APP_AUTH_SECRET!,
        'user-uuid-1',
        Date.now(),
        undefined,
        1
      );
      const res = await mini.fetch(
        new Request('http://localhost/protected', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        TEST_ENV
      );
      expect(res.status).toBe(503);
    });

    it('returns 401 on token_version mismatch and 200 when token_version matches', async () => {
      const mini = new Hono<{ Bindings: Env }>();
      mini.get('/protected', requireWebAuth, (c) => c.json({ ok: true }, 200));

      const stale = await signAuthToken(
        TEST_ENV.APP_AUTH_SECRET!,
        'user-uuid-1',
        Date.now(),
        undefined,
        1
      );
      const staleRes = await mini.fetch(
        new Request('http://localhost/protected', {
          headers: { Authorization: `Bearer ${stale.token}` },
        }),
        TEST_ENV
      );
      expect(staleRes.status).toBe(401);

      const fresh = await signAuthToken(
        TEST_ENV.APP_AUTH_SECRET!,
        'user-uuid-1',
        Date.now(),
        undefined,
        2
      );
      const freshRes = await mini.fetch(
        new Request('http://localhost/protected', {
          headers: { Authorization: `Bearer ${fresh.token}` },
        }),
        TEST_ENV
      );
      expect(freshRes.status).toBe(200);
    });
  });
});
