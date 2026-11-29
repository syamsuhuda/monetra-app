import type { SupabaseClient } from '@supabase/supabase-js';
import { buildSupabaseHeaders, normalizeSupabaseUrl } from '../lib/supabase';
import type { Env } from '../types/env';

export interface KeepAliveResult {
  alive: boolean;
  server_time: string;
}

export interface SupabaseKeepAliveResult {
  ok: boolean;
  durationMs: number;
  status?: number;
  error?: string;
}

/**
 * Legacy RPC keep-alive helper retained for compatibility.
 */
export async function runKeepAlive(
  supabase: SupabaseClient
): Promise<KeepAliveResult> {
  const { data, error } = await supabase.rpc('keep_alive_ping');

  if (error) {
    throw new Error(`Supabase keep-alive failed: ${error.message}`);
  }

  return data as KeepAliveResult;
}

/**
 * Executes a lightweight real PostgreSQL query via Supabase PostgREST
 * (`GET /rest/v1/wallets?select=id&limit=1`) so Supabase resets its 7-day
 * free-tier inactivity timer. Never throws on transient errors.
 */
export async function runSupabaseKeepAlive(
  env: Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>
): Promise<SupabaseKeepAliveResult> {
  const startMs = Date.now();
  const baseUrl = normalizeSupabaseUrl(env.SUPABASE_URL);
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!baseUrl || !serviceKey) {
    const durationMs = Date.now() - startMs;
    const errorMsg = 'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY';
    console.error(`[cron:keep-alive] Failed: ${errorMsg}`);
    return { ok: false, durationMs, error: errorMsg };
  }

  const endpoint = `${baseUrl}/rest/v1/wallets?select=id&limit=1`;

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        ...buildSupabaseHeaders(serviceKey),
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });

    const durationMs = Date.now() - startMs;

    if (!response.ok) {
      const errorMsg = `HTTP ${response.status}`;
      console.error(
        `[cron:keep-alive] Failed: ${errorMsg} (duration=${durationMs}ms)`
      );
      return {
        ok: false,
        durationMs,
        status: response.status,
        error: errorMsg,
      };
    }

    console.log(
      `[cron:keep-alive] Supabase active (status=${response.status}, duration=${durationMs}ms)`
    );
    return {
      ok: true,
      durationMs,
      status: response.status,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errorMsg = err instanceof Error ? err.message : 'Unknown network error';
    console.error(
      `[cron:keep-alive] Failed: ${errorMsg} (duration=${durationMs}ms)`
    );
    return {
      ok: false,
      durationMs,
      error: errorMsg,
    };
  }
}
