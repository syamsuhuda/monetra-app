import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import { buildSupabaseHeaders, normalizeSupabaseUrl } from '../lib/supabase';
import type { Env } from '../types/env';
import { runSupabaseKeepAlive } from './keepAliveService';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'super-secret-service-role-key-do-not-log',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

describe('Supabase Keep-Alive Cron Service', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('executes lightweight query wallets?select=id&limit=1 with auth headers and returns { ok: true }', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'w-1' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runSupabaseKeepAlive(TEST_ENV);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.supabase.co/rest/v1/wallets?select=id&limit=1');
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({
      apikey: TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${TEST_ENV.SUPABASE_SERVICE_ROLE_KEY}`,
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(typeof res.durationMs).toBe('number');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^\[cron:keep-alive\] Supabase active \(status=200, duration=\d+ms\)$/)
    );
  });

  it('handles HTTP errors and network failures safely without throwing or leaking secrets', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. HTTP 503 error
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Service Unavailable', { status: 503 }))
    );
    const httpErrRes = await runSupabaseKeepAlive(TEST_ENV);
    expect(httpErrRes.ok).toBe(false);
    expect(httpErrRes.status).toBe(503);
    expect(httpErrRes.error).toBe('HTTP 503');

    // 2. Network rejection
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('DNS lookup failed'))
    );
    const netErrRes = await runSupabaseKeepAlive(TEST_ENV);
    expect(netErrRes.ok).toBe(false);
    expect(netErrRes.error).toBe('DNS lookup failed');

    // Ensure service role key was never logged
    for (const call of errSpy.mock.calls) {
      expect(call.join(' ')).not.toContain(TEST_ENV.SUPABASE_SERVICE_ROLE_KEY);
    }
  });

  it('Worker scheduled handler delegates keep-alive promise to ctx.waitUntil', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'w-1' }]), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const waitUntilPromises: Array<Promise<unknown>> = [];
    const mockCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    await worker.scheduled({} as ScheduledController, TEST_ENV, mockCtx);

    expect(mockCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilPromises);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Supabase Secret Key (sb_secret_...) & Legacy JWT Compatibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('buildSupabaseHeaders("sb_secret_xxx") sends ONLY apikey without Authorization: Bearer', () => {
    const headers = buildSupabaseHeaders('sb_secret_abc123');
    expect(headers).toEqual({ apikey: 'sb_secret_abc123' });
    expect(headers.Authorization).toBeUndefined();
  });

  it('buildSupabaseHeaders("eyJxxx") sends both apikey and Authorization: Bearer', () => {
    const headers = buildSupabaseHeaders('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test');
    expect(headers).toEqual({
      apikey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
    });
  });

  it('normalizeSupabaseUrl strips trailing slashes and accidental /rest/v1 suffixes', () => {
    expect(normalizeSupabaseUrl('https://xyz.supabase.co///')).toBe('https://xyz.supabase.co');
    expect(normalizeSupabaseUrl('https://xyz.supabase.co/rest/v1/')).toBe('https://xyz.supabase.co');
    expect(normalizeSupabaseUrl('  https://xyz.supabase.co/rest/v1  ')).toBe('https://xyz.supabase.co');
  });

  it('runSupabaseKeepAlive works with sb_secret_... without sending Authorization: Bearer', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'w-1' }]), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runSupabaseKeepAlive({
      SUPABASE_URL: 'https://example.supabase.co/rest/v1/',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_new_key_123',
    });

    expect(res.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.supabase.co/rest/v1/wallets?select=id&limit=1');
    const hdrs = init.headers as Record<string, string>;
    expect(hdrs.apikey).toBe('sb_secret_new_key_123');
    expect(hdrs.Authorization).toBeUndefined();
  });
});
