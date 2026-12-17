import { createApp } from './app';
import {
  applyAssetCacheHeaders,
  createNotFoundAssetResponse,
  isStaticAssetPath,
} from './lib/assetCacheHeaders';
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

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/') && env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      if (isStaticAssetPath(url.pathname)) {
        const contentType = assetResponse.headers.get('Content-Type') ?? '';
        if (
          assetResponse.status === 404 ||
          contentType.toLowerCase().includes('text/html')
        ) {
          return createNotFoundAssetResponse();
        }
        return applyAssetCacheHeaders(url.pathname, assetResponse);
      }

      if (
        assetResponse.status === 404 &&
        (request.method === 'GET' || request.method === 'HEAD')
      ) {
        const indexUrl = new URL('/index.html', request.url);
        const indexResponse = await env.ASSETS.fetch(
          new Request(indexUrl.toString(), {
            method: request.method,
            headers: request.headers,
          })
        );
        return applyAssetCacheHeaders('/index.html', indexResponse);
      }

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
