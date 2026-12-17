import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as workerModule from './index';
import worker from './index';
import {
  IMMUTABLE_CACHE_CONTROL,
  NO_CACHE_CONTROL,
  NOT_FOUND_CACHE_CONTROL,
  applyAssetCacheHeaders,
} from './lib/assetCacheHeaders';
import type { Env } from './types/env';

function createMockEnv(assetsFetch: (req: Request) => Promise<Response>): Env {
  return {
    ASSETS: {
      fetch: assetsFetch,
    },
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-key',
  } as unknown as Env;
}

describe('Worker asset cache headers & edge _headers parity', () => {
  const noCachePaths = [
    '/',
    '/index.html',
    '/sw.js',
    '/registerSW.js',
    '/manifest.webmanifest',
    '/version.json',
  ];

  for (const pathname of noCachePaths) {
    it(`sets strict no-cache Cache-Control on ${pathname}`, async () => {
      const assetsFetch = vi.fn(async () => {
        return new Response('ok', {
          status: 200,
          headers: { 'Content-Type': 'text/plain', 'X-Test': 'kept' },
        });
      });

      const env = createMockEnv(assetsFetch);
      const res = await worker.fetch(
        new Request(`https://monetra.msh.my.id${pathname}`),
        env,
        {} as ExecutionContext
      );

      expect(assetsFetch).toHaveBeenCalledTimes(1);
      expect(res.headers.get('Cache-Control')).toBe(NO_CACHE_CONTROL);
      expect(res.headers.get('X-Test')).toBe('kept');
    });
  }

  it('sets strict no-cache on SPA HTML fallback routes', () => {
    const htmlRes = new Response('<!doctype html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    const wrapped = applyAssetCacheHeaders('/dashboard', htmlRes);
    expect(wrapped.headers.get('Cache-Control')).toBe(NO_CACHE_CONTROL);
  });

  it('sets immutable long-term Cache-Control on hashed /assets/* files', async () => {
    const assetsFetch = vi.fn(async () => {
      return new Response('console.log(1)', {
        status: 200,
        headers: { 'Content-Type': 'application/javascript' },
      });
    });

    const env = createMockEnv(assetsFetch);
    const res = await worker.fetch(
      new Request('https://monetra.msh.my.id/assets/index-ABC123.js'),
      env,
      {} as ExecutionContext
    );

    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  it('returns 404 no-store (not text/html) when /assets/nonexistent.js is missing', async () => {
    const assetsFetch = vi.fn(async () => new Response('Not Found', { status: 404 }));
    const env = createMockEnv(assetsFetch);

    const res = await worker.fetch(
      new Request('https://monetra.msh.my.id/assets/nonexistent.js'),
      env,
      {} as ExecutionContext
    );

    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toContain('text/plain');
    expect(res.headers.get('Content-Type')).not.toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe(NOT_FOUND_CACHE_CONTROL);
  });

  it('rejects text/html responses on /assets/* with 404 no-store', async () => {
    const assetsFetch = vi.fn(async () => {
      return new Response('<!doctype html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    });
    const env = createMockEnv(assetsFetch);

    for (const pathname of ['/assets/index-oldhash.js', '/assets/index-oldhash.css']) {
      const res = await worker.fetch(
        new Request(`https://monetra.msh.my.id${pathname}`),
        env,
        {} as ExecutionContext
      );

      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).not.toContain('text/html');
      expect(res.headers.get('Cache-Control')).toBe(NOT_FOUND_CACHE_CONTROL);
    }
  });

  it('returns 404 without SPA fallback for missing static file extensions outside /assets/', async () => {
    const assetsFetch = vi.fn(async () => new Response('Not Found', { status: 404 }));
    const env = createMockEnv(assetsFetch);

    const res = await worker.fetch(
      new Request('https://monetra.msh.my.id/missing-icon.png'),
      env,
      {} as ExecutionContext
    );

    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).not.toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe(NOT_FOUND_CACHE_CONTROL);
  });

  it('serves /index.html with no-cache for SPA routes when asset is 404', async () => {
    const assetsFetch = vi.fn(async (req: Request) => {
      const pathname = new URL(req.url).pathname;
      if (pathname === '/index.html') {
        return new Response('<!doctype html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });
    const env = createMockEnv(assetsFetch);

    const res = await worker.fetch(
      new Request('https://monetra.msh.my.id/dashboard'),
      env,
      {} as ExecutionContext
    );

    expect(assetsFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe(NO_CACHE_CONTROL);
  });

  it('does not route /api/* requests to ASSETS binding', async () => {
    const assetsFetch = vi.fn(async () => new Response('asset', { status: 200 }));
    const env = createMockEnv(assetsFetch);
    const res = await worker.fetch(
      new Request('https://monetra.msh.my.id/api/v1/health'),
      env,
      {} as ExecutionContext
    );

    expect(assetsFetch).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it('web/public/_headers defines matching Cache-Control rules and keeps security headers', () => {
    const headersFile = fs.readFileSync(
      path.resolve(process.cwd(), 'web/public/_headers'),
      'utf8'
    );
    expect(headersFile).toContain('Content-Security-Policy:');
    expect(headersFile).toContain('Strict-Transport-Security:');
    for (const pathname of noCachePaths) {
      expect(headersFile).toContain(`${pathname}\n  Cache-Control: ${NO_CACHE_CONTROL}`);
    }
    expect(headersFile).toContain(`/assets/*\n  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`);
  });

  it('exports only default handler from Worker entrypoint src/index.ts for workerd compatibility', () => {
    expect(Object.keys(workerModule)).toEqual(['default']);
  });
});
