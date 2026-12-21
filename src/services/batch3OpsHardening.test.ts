import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types/env';
import { HEARTBEAT_TIMEOUT_MS, pingExternalHeartbeat } from './heartbeatService';
import { runRecurringBillReminders } from './recurringBillReminderService';
import { runEcosystemWatchdog, scrubSensitiveValues } from './waWatchdogService';
// @ts-expect-error Untyped ESM backup script tested directly under Vitest
import { resolveSafeLocalPath, syncStorageBucket } from '../../scripts/backup/sync-storage.mjs';

const SECRET_HEARTBEAT_WATCHDOG = 'https://hc-ping.com/secret-watchdog-uuid-12345';
const SECRET_HEARTBEAT_BILLS = 'https://hc-ping.com/secret-bills-uuid-67890';
const SECRET_PIN_PEPPER = 'super-secret-pin-pepper-0123456789abcdef';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-secret',
  WA_GATEWAY_HEALTH_URL: 'https://wa.example.com/health',
  WA_GATEWAY_API_KEY: 'wa-api-key-secret-value',
  TANDA_HEALTH_URL: 'https://tanda.example.com/api/health',
  TANDA_HEALTH_TOKEN: 'tanda-token-secret-value',
  PIN_PEPPER: SECRET_PIN_PEPPER,
  WATCHDOG_HEARTBEAT_URL: SECRET_HEARTBEAT_WATCHDOG,
  RECURRING_BILL_HEARTBEAT_URL: SECRET_HEARTBEAT_BILLS,
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

function makeHealthStateSupabase() {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    from: vi.fn((table: string) => {
      if (table === 'service_health_state') {
        return {
          select: () => ({
            eq: (_col: string, serviceName: string) => ({
              maybeSingle: async () => ({
                data: rows.get(serviceName) ?? null,
                error: null,
              }),
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            rows.set(String(row.service_name), { ...row });
            return { error: null };
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }),
  };
}

describe('Batch 3 — External Heartbeat, Secret Redaction & Incremental Storage Sync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('pingExternalHeartbeat is a no-op when URL is unset or blank', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const empty of [undefined, null, '', '   ']) {
      const res = await pingExternalHeartbeat(empty, 'test');
      expect(res).toEqual({ skipped: true, ok: true, reason: 'not_configured' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pingExternalHeartbeat rejects non-https and invalid URLs without throwing or leaking URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const badUrl of [
      'http://hc-ping.com/secret-plain-http',
      'file:///etc/passwd',
      'not-a-valid-url-secret-token',
    ]) {
      const res = await pingExternalHeartbeat(badUrl, 'test');
      expect(res).toEqual({ skipped: true, ok: false, reason: 'invalid_url' });
    }

    expect(fetchMock).not.toHaveBeenCalled();
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain('secret-plain-http');
    expect(logged).not.toContain('secret-token');
  });

  it('pingExternalHeartbeat sends GET with redirect:manual and timeout, and fails open without leaking URL', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      body: { cancel: cancelSpy },
    }) as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);

    const okRes = await pingExternalHeartbeat(SECRET_HEARTBEAT_WATCHDOG, 'watchdog');
    expect(okRes).toEqual({ skipped: false, ok: true, status: 200 });
    expect(fetchMock).toHaveBeenCalledWith(
      SECRET_HEARTBEAT_WATCHDOG,
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
      })
    );
    expect(timeoutSpy).toHaveBeenCalledWith(HEARTBEAT_TIMEOUT_MS);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // HTTP 500
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      body: { cancel: vi.fn(async () => undefined) },
    } as unknown as Response);
    const err500 = await pingExternalHeartbeat(SECRET_HEARTBEAT_WATCHDOG, 'watchdog');
    expect(err500).toEqual({
      skipped: false,
      ok: false,
      status: 500,
      reason: 'http_error',
    });

    // Timeout
    fetchMock.mockRejectedValueOnce(Object.assign(new Error(`timed out ${SECRET_HEARTBEAT_WATCHDOG}`), { name: 'TimeoutError' }));
    const timeoutRes = await pingExternalHeartbeat(SECRET_HEARTBEAT_WATCHDOG, 'watchdog');
    expect(timeoutRes).toEqual({
      skipped: false,
      ok: false,
      reason: 'timeout',
    });

    // Network error
    fetchMock.mockRejectedValueOnce(new Error(`fetch failed for ${SECRET_HEARTBEAT_WATCHDOG}`));
    const netRes = await pingExternalHeartbeat(SECRET_HEARTBEAT_WATCHDOG, 'watchdog');
    expect(netRes).toEqual({
      skipped: false,
      ok: false,
      reason: 'network_error',
    });

    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain(SECRET_HEARTBEAT_WATCHDOG);
    expect(logged).not.toContain('secret-watchdog-uuid-12345');
  });

  it('scrubSensitiveValues redacts PIN_PEPPER and both heartbeat URLs', () => {
    const raw = `debug pepper=${SECRET_PIN_PEPPER} wd=${SECRET_HEARTBEAT_WATCHDOG} rb=${SECRET_HEARTBEAT_BILLS}`;
    const scrubbed = scrubSensitiveValues(raw, BASE_ENV);
    expect(scrubbed).not.toContain(SECRET_PIN_PEPPER);
    expect(scrubbed).not.toContain(SECRET_HEARTBEAT_WATCHDOG);
    expect(scrubbed).not.toContain(SECRET_HEARTBEAT_BILLS);
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('runEcosystemWatchdog pings WATCHDOG_HEARTBEAT_URL after healthy run and stays fail-open on heartbeat error', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
          return new Response(
            JSON.stringify({ ok: true, status: 'connected', memoryMb: 80, uptimeSec: 3600 }),
            { status: 200 }
          );
        }
        if (url === 'https://wa.example.com/health/internal') {
          return new Response(
            JSON.stringify({ ok: true, spotify: { status: 'ok' } }),
            { status: 200 }
          );
        }
        if (url === BASE_ENV.TANDA_HEALTH_URL) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url === SECRET_HEARTBEAT_WATCHDOG) {
          return new Response('boom', { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const supabase = makeHealthStateSupabase();
    const res = await runEcosystemWatchdog(BASE_ENV, {
      supabaseOverride: supabase as never,
      now: new Date('2026-12-22T02:00:00Z'),
    });

    expect(res.waGateway.currentStatus).toBe('healthy');
    expect(res.spotifyVpsPlayer.currentStatus).toBe('healthy');
    expect(res.tandaDashboard.currentStatus).toBe('healthy');
    expect(calledUrls).toContain(SECRET_HEARTBEAT_WATCHDOG);
  });

  it('runRecurringBillReminders skips heartbeat on fatal DB error and pings on clean empty run', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        return new Response('ok', { status: 200 });
      })
    );

    // 1. Fatal DB read failure -> MUST NOT ping heartbeat
    const failingDb = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            order: async () => ({
              data: null,
              error: { code: '08006', message: 'db down' },
            }),
          }),
        }),
      })),
    };
    const failRes = await runRecurringBillReminders(BASE_ENV, {
      supabaseOverride: failingDb as never,
      now: new Date('2026-12-22T01:00:00Z'),
    });
    expect(failRes.reason).toBe('db_read_failed');
    expect(calledUrls).not.toContain(SECRET_HEARTBEAT_BILLS);

    // 2. Clean run with zero active bills -> pings heartbeat
    const emptyDb = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            order: async () => ({ data: [], error: null }),
          }),
        }),
      })),
    };
    const okRes = await runRecurringBillReminders(BASE_ENV, {
      supabaseOverride: emptyDb as never,
      now: new Date('2026-12-22T01:00:00Z'),
    });
    expect(okRes.skipped).toBe(false);
    expect(calledUrls).toEqual([SECRET_HEARTBEAT_BILLS]);
  });

  it('sync-storage.mjs recursively lists nested folders with pagination, skips unchanged files, downloads new/changed, and blocks traversal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'monetra-sync-test-'));
    const mirrorDir = path.join(tmpRoot, 'mirror');
    const manifestPath = path.join(tmpRoot, 'manifest.json');

    try {
      expect(() => resolveSafeLocalPath(mirrorDir, '../escape.jpg')).toThrow();
      expect(() => resolveSafeLocalPath(mirrorDir, '/abs.jpg')).toThrow();

      let fileBVersion = 'v1';
      let includeFileC = false;
      const downloadedKeys: string[] = [];

      const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/storage/v1/object/list/chat-images')) {
          const body = JSON.parse(String(init?.body)) as {
            prefix: string;
            limit: number;
            offset: number;
          };
          if (body.prefix === '') {
            if (body.offset === 0) {
              return new Response(
                JSON.stringify([
                  { name: 'user-1', id: null, metadata: null },
                  { name: '.emptyFolderPlaceholder', id: 'placeholder', metadata: { size: 0 } },
                  {
                    name: 'root.jpg',
                    id: 'obj-root',
                    updated_at: '2026-12-01T00:00:00Z',
                    metadata: { eTag: 'etag-root', size: 4 },
                  },
                ]),
                { status: 200 }
              );
            }
            return new Response(JSON.stringify([]), { status: 200 });
          }

          if (body.prefix === 'user-1') {
            if (body.offset === 0) {
              return new Response(
                JSON.stringify([
                  { name: '2026', id: null, metadata: null },
                  {
                    name: 'a.jpg',
                    id: 'obj-a',
                    updated_at: '2026-12-01T00:00:00Z',
                    metadata: { eTag: 'etag-a', size: 6 },
                  },
                ]),
                { status: 200 }
              );
            }
            if (body.offset === 2) {
              const page2 = [
                {
                  name: 'b.png',
                  id: 'obj-b',
                  updated_at: fileBVersion === 'v1' ? '2026-12-01T00:00:00Z' : '2026-12-02T00:00:00Z',
                  metadata: {
                    eTag: fileBVersion === 'v1' ? 'etag-b1' : 'etag-b2',
                    size: fileBVersion === 'v1' ? 5 : 6,
                  },
                },
              ];
              return new Response(JSON.stringify(page2), { status: 200 });
            }
            return new Response(JSON.stringify([]), { status: 200 });
          }

          if (body.prefix === 'user-1/2026') {
            const nested = includeFileC
              ? [
                  {
                    name: 'c.webp',
                    id: 'obj-c',
                    updated_at: '2026-12-03T00:00:00Z',
                    metadata: { eTag: 'etag-c', size: 5 },
                  },
                ]
              : [];
            return new Response(JSON.stringify(nested), { status: 200 });
          }

          return new Response(JSON.stringify([]), { status: 200 });
        }

        const match = url.match(/\/storage\/v1\/object\/authenticated\/chat-images\/(.+)$/);
        if (match) {
          const key = match[1].split('/').map(decodeURIComponent).join('/');
          downloadedKeys.push(key);
          const payloads: Record<string, string> = {
            'root.jpg': 'root',
            'user-1/a.jpg': 'file-a',
            'user-1/b.png': fileBVersion === 'v1' ? 'b-v1!' : 'b-v2!!',
            'user-1/2026/c.webp': 'filec',
          };
          return new Response(payloads[key] ?? '', { status: 200 });
        }

        throw new Error(`Unexpected storage URL: ${url}`);
      });

      // Run 1: initial sync downloads root.jpg, user-1/a.jpg, user-1/b.png (pageLimit=2 tests pagination)
      const first = await syncStorageBucket({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sr-key',
        bucket: 'chat-images',
        mirrorDir,
        manifestPath,
        pageLimit: 2,
        fetchImpl: mockFetch,
      });
      expect(first).toMatchObject({
        bucket: 'chat-images',
        totalRemote: 3,
        downloaded: 3,
        skipped: 0,
        failed: 0,
      });
      expect(downloadedKeys).toEqual(['root.jpg', 'user-1/a.jpg', 'user-1/b.png']);

      // Run 2: modify b.png and add nested c.webp -> skips root.jpg & a.jpg (saves egress!)
      downloadedKeys.length = 0;
      fileBVersion = 'v2';
      includeFileC = true;
      const second = await syncStorageBucket({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sr-key',
        bucket: 'chat-images',
        mirrorDir,
        manifestPath,
        pageLimit: 2,
        fetchImpl: mockFetch,
      });
      expect(second).toMatchObject({
        totalRemote: 4,
        downloaded: 2,
        skipped: 2,
        failed: 0,
      });
      expect(downloadedKeys).toEqual(['user-1/b.png', 'user-1/2026/c.webp']);
      expect(await fs.readFile(path.join(mirrorDir, 'user-1', 'b.png'), 'utf8')).toBe('b-v2!!');
      expect(await fs.readFile(path.join(mirrorDir, 'user-1', '2026', 'c.webp'), 'utf8')).toBe('filec');

      const savedManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
        objects: Record<string, { etag: string }>;
      };
      expect(savedManifest.objects['user-1/b.png'].etag).toBe('etag-b2');
      expect(savedManifest.objects['user-1/2026/c.webp'].etag).toBe('etag-c');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
