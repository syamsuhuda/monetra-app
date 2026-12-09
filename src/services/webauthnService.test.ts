import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as securityAlertModule from './securityAlertService';
import * as supabaseModule from '../lib/supabase';
import type { Env } from '../types/env';
import { signAuthToken, toBase64Url } from './authService';
import { resolveWebAuthnRpAndOrigin } from './webauthnService';

const { verifyAuthenticationResponseMock } = vi.hoisted(() => ({
  verifyAuthenticationResponseMock: vi.fn(),
}));

vi.mock('@simplewebauthn/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return {
    ...actual,
    verifyAuthenticationResponse: verifyAuthenticationResponseMock,
  };
});

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '246810',
  APP_AUTH_SECRET: 'super-secret-auth-key-for-hmac',
  APP_USER_ID: '',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

function encodeClientData(challenge: string, type = 'webauthn.get'): string {
  return toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin: 'https://monetra.workers.dev' })
    )
  );
}

describe('webauthnService & /api/v1/auth/webauthn/*', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves rpID and expectedOrigin dynamically from Origin header or request.url', () => {
    const proxyReq = new Request('http://127.0.0.1:8787/api/v1/auth/webauthn/login/options', {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(resolveWebAuthnRpAndOrigin(proxyReq)).toEqual({
      rpID: 'localhost',
      expectedOrigin: 'http://localhost:5173',
    });

    const prodReq = new Request('https://monetra-app.example.workers.dev/api/v1/auth/webauthn/status');
    expect(resolveWebAuthnRpAndOrigin(prodReq)).toEqual({
      rpID: 'monetra-app.example.workers.dev',
      expectedOrigin: 'https://monetra-app.example.workers.dev',
    });

    const customDomainReq = new Request('https://monetra.msh.my.id/api/v1/auth/webauthn/login/options', {
      headers: { Origin: 'https://monetra.msh.my.id' },
    });
    expect(resolveWebAuthnRpAndOrigin(customDomainReq)).toEqual({
      rpID: 'monetra.msh.my.id',
      expectedOrigin: 'https://monetra.msh.my.id',
    });
  });

  it('rejects protected WebAuthn register/delete endpoints without Bearer token (401)', async () => {
    const endpoints: Array<{ method: string; path: string; body?: string }> = [
      { method: 'POST', path: '/api/v1/auth/webauthn/register/options' },
      { method: 'POST', path: '/api/v1/auth/webauthn/register/verify', body: '{}' },
      { method: 'DELETE', path: '/api/v1/auth/webauthn/credentials' },
    ];

    for (const ep of endpoints) {
      const req = new Request(`https://monetra.workers.dev${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.body,
      });
      const res = await app.fetch(req, TEST_ENV);
      expect(res.status).toBe(401);
    }
  });

  it('GET /api/v1/auth/webauthn/status returns enabled state and count', async () => {
    const eq = vi.fn().mockResolvedValue({ count: 2, error: null });
    const select = vi.fn().mockReturnValue({ eq });
    const from = vi.fn().mockReturnValue({ select });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({ from } as never);

    const req = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/status');
    const res = await app.fetch(req, TEST_ENV);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, count: 2 });
    expect(from).toHaveBeenCalledWith('webauthn_credentials');
    expect(eq).toHaveBeenCalledWith('user_id', 'monetra-owner');
  });

  it('DELETE /api/v1/auth/webauthn/credentials removes credentials for authenticated user', async () => {
    const { token } = await signAuthToken(TEST_ENV.APP_AUTH_SECRET!, 'monetra-owner');
    const eq = vi.fn().mockResolvedValue({ error: null });
    const del = vi.fn().mockReturnValue({ eq });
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
      return { delete: del };
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({ from } as never);

    const req = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/credentials', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await app.fetch(req, TEST_ENV);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(eq).toHaveBeenCalledWith('user_id', 'monetra-owner');
  });

  it('POST /api/v1/auth/webauthn/login/verify rejects missing or expired challenge (401)', async () => {
    // 1. Missing challenge
    const deleteEq = vi.fn().mockResolvedValue({ error: null });
    const missingMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const chainMissing = {
      eq: vi.fn().mockReturnThis(),
      maybeSingle: missingMaybeSingle,
      delete: vi.fn().mockReturnValue({ eq: deleteEq }),
    };
    const fromMissing = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue(chainMissing),
      delete: vi.fn().mockReturnValue({ eq: deleteEq }),
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({ from: fromMissing } as never);

    const badReq = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeClientData('missing-challenge'),
          authenticatorData: 'AAAA',
          signature: 'BBBB',
        },
      }),
    });
    const missingRes = await app.fetch(badReq, TEST_ENV);
    expect(missingRes.status).toBe(401);

    // 2. Expired challenge
    const expiredMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        challenge: 'expired-challenge',
        user_id: 'monetra-owner',
        type: 'authentication',
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      },
      error: null,
    });
    const chainExpired = {
      eq: vi.fn().mockReturnThis(),
      maybeSingle: expiredMaybeSingle,
    };
    const fromExpired = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue(chainExpired),
      delete: vi.fn().mockReturnValue({ eq: deleteEq }),
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({ from: fromExpired } as never);

    const expiredReq = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeClientData('expired-challenge'),
          authenticatorData: 'AAAA',
          signature: 'BBBB',
        },
      }),
    });
    const expiredRes = await app.fetch(expiredReq, TEST_ENV);
    expect(expiredRes.status).toBe(401);
    expect(deleteEq).toHaveBeenCalledWith('challenge', 'expired-challenge');
  });

  it('POST /api/v1/auth/webauthn/login/verify issues HMAC token and updates counter on valid assertion', async () => {
    const deleteEq = vi.fn().mockResolvedValue({ error: null });
    const updateEq = vi.fn().mockResolvedValue({ error: null });
    const updateMock = vi.fn().mockReturnValue({ eq: updateEq });

    const challengeChain = {
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          challenge: 'valid-challenge-123',
          user_id: 'monetra-owner',
          type: 'authentication',
          expires_at: new Date(Date.now() + 120_000).toISOString(),
        },
        error: null,
      }),
    };

    const credChain = {
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          id: 'cred-abc',
          user_id: 'monetra-owner',
          public_key: toBase64Url(new Uint8Array([1, 2, 3, 4])),
          counter: 3,
          transports: ['internal'],
          device_name: 'Pixel',
          created_at: new Date().toISOString(),
        },
        error: null,
      }),
    };

    const from = vi.fn((table: string) => {
      if (table === 'webauthn_challenges') {
        return {
          select: vi.fn().mockReturnValue(challengeChain),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        };
      }
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  user_id: 'monetra-owner',
                  pin_hash: 'salt:hash',
                  pin_updated_at: '2026-01-01T00:00:00Z',
                  failed_pin_attempts: 0,
                  pin_locked_until: null,
                  pin_lockout_level: 0,
                  lockout_alert_sent_level: 0,
                  token_version: 1,
                },
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnValue(credChain),
        update: updateMock,
      };
    });

    const rpcSpy = vi.fn().mockResolvedValue({
      data: [{ was_hard_locked: false, previous_lockout_level: 0 }],
      error: null,
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({
      from,
      rpc: rpcSpy,
    } as never);
    verifyAuthenticationResponseMock.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        credentialID: 'cred-abc',
        newCounter: 4,
        userVerified: true,
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
        origin: 'https://monetra.workers.dev',
        rpID: 'monetra.workers.dev',
      },
    });

    const req = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'cred-abc',
        rawId: 'cred-abc',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeClientData('valid-challenge-123'),
          authenticatorData: 'AAAA',
          signature: 'BBBB',
        },
      }),
    });

    const res = await app.fetch(req, TEST_ENV);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { token: string; expiresAt: string };
    expect(data.token.split('.')).toHaveLength(2);
    expect(typeof data.expiresAt).toBe('string');
    expect(updateMock).toHaveBeenCalledWith({ counter: 4 });
    expect(updateEq).toHaveBeenCalledWith('id', 'cred-abc');
    expect(rpcSpy).toHaveBeenCalledWith('reset_pin_lockout_atomic', {
      p_user_id: 'monetra-owner',
    });
  });

  it('POST /api/v1/auth/webauthn/login/verify succeeds even during Hard Lockout, resets lockout atomically, and dispatches recovery alert', async () => {
    const app = createApp();
    const recoverySpy = vi
      .spyOn(securityAlertModule, 'dispatchHardLockoutRecoveredAlert')
      .mockResolvedValue({ telegramSent: true, emailSent: true });

    const futureIso = new Date(Date.now() + 300_000).toISOString();
    const deleteEq = vi.fn().mockResolvedValue({ error: null });
    const updateEq = vi.fn().mockResolvedValue({ error: null });
    const updateMock = vi.fn().mockReturnValue({ eq: updateEq });

    const challengeChain = {
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                challenge: 'hard-lock-challenge',
                user_id: 'monetra-owner',
                type: 'authentication',
                expires_at: futureIso,
              },
              error: null,
            }),
          }),
        }),
      }),
    };

    const credChain = {
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'cred-hard-lock',
              user_id: 'monetra-owner',
              public_key: 'AQIDBA',
              counter: 5,
              transports: ['internal'],
              device_name: 'Pixel',
              created_at: new Date().toISOString(),
            },
            error: null,
          }),
        }),
      }),
    };

    const from = vi.fn((table: string) => {
      if (table === 'webauthn_challenges') {
        return {
          select: vi.fn().mockReturnValue(challengeChain),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        };
      }
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  user_id: 'monetra-owner',
                  pin_hash: 'salt:hash',
                  pin_updated_at: '2026-01-01T00:00:00Z',
                  failed_pin_attempts: 0,
                  pin_locked_until: null,
                  pin_lockout_level: 0,
                  lockout_alert_sent_level: 0,
                  token_version: 1,
                },
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnValue(credChain),
        update: updateMock,
      };
    });

    const rpcSpy = vi.fn().mockResolvedValue({
      data: [{ was_hard_locked: true, previous_lockout_level: 4 }],
      error: null,
    });
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({
      from,
      rpc: rpcSpy,
    } as never);
    verifyAuthenticationResponseMock.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        credentialID: 'cred-hard-lock',
        newCounter: 6,
        userVerified: true,
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
        origin: 'https://monetra.workers.dev',
        rpID: 'monetra.workers.dev',
      },
    });

    const req = new Request('https://monetra.workers.dev/api/v1/auth/webauthn/login/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'cf-connecting-ip': '203.0.113.90',
        'cf-ipcountry': 'ID',
      },
      body: JSON.stringify({
        id: 'cred-hard-lock',
        rawId: 'cred-hard-lock',
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: encodeClientData('hard-lock-challenge'),
          authenticatorData: 'AAAA',
          signature: 'BBBB',
        },
      }),
    });

    const res = await app.fetch(req, TEST_ENV);
    expect(res.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith('reset_pin_lockout_atomic', {
      p_user_id: 'monetra-owner',
    });
    expect(recoverySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        recoveryMethod: 'Passkey / Sidik Jari',
        userId: 'monetra-owner',
      })
    );
  });
});
