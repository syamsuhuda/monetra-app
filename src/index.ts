import { createApp } from './app';
import { createSupabaseAdmin } from './lib/supabase';
import { pruneExpiredIdempotencyKeys } from './services/idempotencyService';
import {
  pruneExpiredAuthArtifacts,
  runSupabaseKeepAlive,
} from './services/keepAliveService';
import {
  RECURRING_BILL_REMINDER_CRON_EXPRESSION,
  runRecurringBillReminders,
} from './services/recurringBillReminderService';
import {
  WA_WATCHDOG_CRON_EXPRESSION,
  runEcosystemWatchdog,
} from './services/waWatchdogService';
import type { Env } from './types/env';

const app = createApp();

export const NO_CACHE_CONTROL = 'no-cache, no-store, must-revalidate';
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const NO_CACHE_ASSET_PATHS = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/registerSW.js',
  '/manifest.webmanifest',
  '/version.json',
]);

export function resolveAssetCacheControl(
  pathname: string,
  contentType?: string | null
): string | null {
  if (pathname.startsWith('/assets/')) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  if (
    NO_CACHE_ASSET_PATHS.has(pathname) ||
    (typeof contentType === 'string' && contentType.toLowerCase().includes('text/html'))
  ) {
    return NO_CACHE_CONTROL;
  }
  return null;
}

export function applyAssetCacheHeaders(pathname: string, response: Response): Response {
  const cacheControl = resolveAssetCacheControl(
    pathname,
    response.headers.get('Content-Type')
  );
  if (!cacheControl) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/') && env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      return applyAssetCacheHeaders(url.pathname, assetResponse);
    }
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    if (controller?.cron === WA_WATCHDOG_CRON_EXPRESSION) {
      ctx.waitUntil(runEcosystemWatchdog(env));
      return;
    }

    if (controller?.cron === RECURRING_BILL_REMINDER_CRON_EXPRESSION) {
      ctx.waitUntil(runRecurringBillReminders(env));
      return;
    }

    ctx.waitUntil(
      (async () => {
        await runSupabaseKeepAlive(env);
        if (
          controller?.cron &&
          env.SUPABASE_URL &&
          env.SUPABASE_SERVICE_ROLE_KEY
        ) {
          const supabase = createSupabaseAdmin(env);
          await pruneExpiredIdempotencyKeys(supabase);
          await pruneExpiredAuthArtifacts(supabase);
        }
      })()
    );
  },
};
