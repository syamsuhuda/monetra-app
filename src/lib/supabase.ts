import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Env } from '../types/env';

/**
 * Normalizes SUPABASE_URL defensively by trimming whitespace, stripping
 * accidental `/rest/v1` suffixes, and removing trailing slashes.
 */
export function normalizeSupabaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  return trimmed.replace(/\/rest\/v1$/i, '').replace(/\/+$/, '');
}

/**
 * Returns true if the key uses Supabase's new Secret API Key format (`sb_secret_...`).
 */
export function isSupabaseSecretKey(apiKey: string): boolean {
  return (apiKey || '').trim().startsWith('sb_secret_');
}

/**
 * Builds Supabase REST/Storage HTTP headers compatible with both:
 * - New Secret API Keys (`sb_secret_...`): sends ONLY `apikey` (never `Authorization: Bearer`)
 * - Legacy JWT `service_role` keys (`eyJ...`): sends both `apikey` and `Authorization: Bearer`
 */
export function buildSupabaseHeaders(apiKey: string): Record<string, string> {
  const key = (apiKey || '').trim();
  if (!key) return {};

  if (isSupabaseSecretKey(key)) {
    return {
      apikey: key,
    };
  }

  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

/**
 * Creates a stateless Supabase admin client using either the new `sb_secret_...`
 * key or legacy `service_role` JWT key, with Cloudflare Workers' native fetch.
 * Does not override `global.headers` so `@supabase/supabase-js` manages key headers cleanly.
 */
export function createSupabaseAdmin(
  env: Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>
): SupabaseClient {
  const url = normalizeSupabaseUrl(env.SUPABASE_URL);
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url) {
    throw new Error('SUPABASE_URL is missing or invalid.');
  }
  if (!key) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is missing.');
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: (input, init) => {
        if (init?.signal) {
          return fetch(input, init);
        }
        return fetch(input, {
          ...init,
          signal: AbortSignal.timeout(20_000),
        });
      },
    },
  });
}
