import { createApp } from './app';
import { applyAssetCacheHeaders } from './lib/assetCacheHeaders';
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
