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
  hashPin,
  PBKDF2_ITERATIONS,
  PinPepperConfigError,
  requirePinPepper,
  requireWebAuth,
  signAuthToken,
  verifyAccessPin,
  verifyAuthToken,
  verifyPinHash,
  verifyPinHashWithStatus,
} from './authService';
import { verifyStepUpPin } from './backupService';
import type { Env } from '../types/env';

const TEST_PIN_PEPPER = 'test-auth-pin-pepper-0123456789abcdef';
const ALT_PIN_PEPPER = 'alt-auth-pin-pepper-fedcba9876543210';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '246810',
  APP_AUTH_SECRET: 'super-secret-auth-key-for-hmac',
  PIN_PEPPER: TEST_PIN_PEPPER,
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

  describe('PIN_PEPPER versioned hashing, fail-closed checks, and lazy upgrade', () => {
    async function createLegacyHash(pin: string): Promise<string> {
      const salt = new Uint8Array(16);
      crypto.getRandomValues(salt);
      const keyMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(pin),
        'PBKDF2',
        false,
        ['deriveBits']
      );
      const derivedBits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
        keyMaterial,
        256
      );
      const toHex = (bytes: Uint8Array) =>
        Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(new Uint8Array(derivedBits))}`;
    }

    it('hashes PIN with hmac_pbkdf2_sha256$100000$, random salts, and rejects different pepper', async () => {
      const h1 = await hashPin('246810', TEST_PIN_PEPPER);
      const h2 = await hashPin('246810', TEST_PIN_PEPPER);

      expect(h1).toMatch(/^hmac_pbkdf2_sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
      expect(h2).toMatch(/^hmac_pbkdf2_sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
      expect(h1).not.toBe(h2);

      expect(await verifyPinHash('246810', h1, TEST_PIN_PEPPER)).toBe(true);
      expect(await verifyPinHash('000000', h1, TEST_PIN_PEPPER)).toBe(false);
      expect(await verifyPinHash('246810', h1, ALT_PIN_PEPPER)).toBe(false);
      expect(await verifyPinHashWithStatus('246810', h1, TEST_PIN_PEPPER)).toEqual({
        valid: true,
        needsRehash: false,
      });
    });

    it('fails closed when PIN_PEPPER is missing, empty, or shorter than 32 characters', async () => {
      const peppered = await hashPin('246810', TEST_PIN_PEPPER);
      const legacy = await createLegacyHash('246810');

      for (const badPepper of [undefined, '', '   ', 'short-pepper-only-22ch']) {
        expect(() => requirePinPepper({ PIN_PEPPER: badPepper })).toThrow(PinPepperConfigError);
        await expect(hashPin('246810', badPepper ?? '')).rejects.toThrow(PinPepperConfigError);
        await expect(verifyPinHash('246810', peppered, badPepper)).rejects.toThrow(
          PinPepperConfigError
        );
        await expect(verifyPinHash('246810', legacy, badPepper)).rejects.toThrow(
          PinPepperConfigError
        );
      }
    });

    it('returns HTTP 503 without incrementing lockout when login PIN_PEPPER is missing or short', async () => {
      const app = createApp();
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const peppered = await hashPin('246810', TEST_PIN_PEPPER);
      const legacy = await createLegacyHash('246810');

      for (const storedHash of [peppered, legacy]) {
        const rpcSpy = vi.fn();
        vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValueOnce({
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { pin_hash: storedHash, token_version: 1 },
                  error: null,
                }),
              }),
            }),
          })),
          rpc: rpcSpy,
        } as never);

        const res = await app.request(
          '/api/v1/auth/login',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '246810' }),
          },
          { ...TEST_ENV, PIN_PEPPER: 'too-short' }
        );

        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: string };
        expect(body.error).not.toContain('PIN_PEPPER');
        expect(rpcSpy).not.toHaveBeenCalledWith('record_pin_failure_atomic', expect.anything());
      }
      errSpy.mockRestore();
    });

    it('lazily upgrades legacy pbkdf2_sha256 hash on login and uses CAS eq(pin_hash)', async () => {
      const app = createApp();
      const legacy = await createLegacyHash('246810');
      let updatedPinHash = '';
      const casEqCalls: Array<[string, string]> = [];

      vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValueOnce({
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { pin_hash: legacy, token_version: 3 },
                error: null,
              }),
            }),
          }),
          update: (patch: { pin_hash?: string; updated_at?: string }) => {
            updatedPinHash = patch.pin_hash ?? '';
            return {
              eq: (col: string, val: string) => {
                casEqCalls.push([col, val]);
                return {
                  eq: async (col2: string, val2: string) => {
                    casEqCalls.push([col2, val2]);
                    return { error: null };
                  },
                };
              },
            };
          },
        })),
        rpc: vi.fn(async () => ({
          data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
          error: null,
        })),
      } as never);

      const res = await app.request(
        '/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '246810' }),
        },
        TEST_ENV
      );

      expect(res.status).toBe(200);
      expect(updatedPinHash).toMatch(/^hmac_pbkdf2_sha256\$100000\$/);
      expect(await verifyPinHash('246810', updatedPinHash, TEST_PIN_PEPPER)).toBe(true);
      expect(casEqCalls).toEqual([
        ['user_id', TEST_ENV.APP_USER_ID!],
        ['pin_hash', legacy],
      ]);
    });

    it('still allows verified login and logs safe error when lazy upgrade DB update fails', async () => {
      const app = createApp();
      const legacy = await createLegacyHash('246810');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValueOnce({
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { pin_hash: legacy, token_version: 1 },
                error: null,
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: { code: '08006', message: 'transient outage' } }),
            }),
          }),
        })),
        rpc: vi.fn(async () => ({
          data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
          error: null,
        })),
      } as never);

      const res = await app.request(
        '/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '246810' }),
        },
        TEST_ENV
      );

      expect(res.status).toBe(200);
      expect(errSpy).toHaveBeenCalledWith(
        '[auth-security] Lazy PIN hash upgrade failed:',
        { code: '08006' }
      );
      const logged = JSON.stringify(errSpy.mock.calls);
      expect(logged).not.toContain('246810');
      expect(logged).not.toContain(TEST_PIN_PEPPER);
      errSpy.mockRestore();
    });

    it('verifyStepUpPin fails closed (503, no lockout) without PIN_PEPPER and lazily upgrades legacy hash', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const legacy = await createLegacyHash('246810');
      const rpcSpy = vi.fn(async () => ({
        data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
        error: null,
      }));
      let upgradedHash = '';
      const mockDb = {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { pin_hash: legacy, token_version: 1 },
                error: null,
              }),
            }),
          }),
          update: (patch: { pin_hash?: string }) => ({
            eq: () => ({
              eq: async () => {
                upgradedHash = patch.pin_hash ?? '';
                return { error: null };
              },
            }),
          }),
        })),
        rpc: rpcSpy,
      };

      const failRes = await verifyStepUpPin(
        mockDb as never,
        { ...TEST_ENV, PIN_PEPPER: undefined },
        '246810'
      );
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.status).toBe(503);
        expect(failRes.body.error).not.toContain('PIN_PEPPER');
      }
      expect(rpcSpy).not.toHaveBeenCalledWith('record_pin_failure_atomic', expect.anything());

      const okRes = await verifyStepUpPin(mockDb as never, TEST_ENV, '246810');
      expect(okRes).toEqual({ ok: true });
      expect(upgradedHash).toMatch(/^hmac_pbkdf2_sha256\$100000\$/);
      errSpy.mockRestore();
    });
  });
});
