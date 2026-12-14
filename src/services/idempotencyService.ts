import type { SupabaseClient } from '@supabase/supabase-js';

const encoder = new TextEncoder();
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_:-]{8,128}$/;
const DEFAULT_STALE_SECONDS = 60;
const DEFAULT_TTL_HOURS = 24;

export interface IdempotentExecutionResponse {
  status: number;
  body: unknown;
  replayed?: boolean;
  retryAfterSeconds?: number;
}

export async function computeSha256Hex(
  input: string | ArrayBuffer | Uint8Array
): Promise<string> {
  const bytes =
    typeof input === 'string'
      ? encoder.encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);

  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  const hashBytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function validateIdempotencyKeyHeader(
  raw: string | null | undefined
): { valid: true; key: string | null } | { valid: false; error: string } {
  if (raw === null || raw === undefined) {
    return { valid: true, key: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, key: null };
  }
  if (!IDEMPOTENCY_KEY_REGEX.test(trimmed)) {
    return {
      valid: false,
      error:
        'Header Idempotency-Key tidak valid (panjang 8-128 karakter alfanumerik, -, _, :).',
    };
  }
  return { valid: true, key: trimmed };
}

type ClaimOutcome =
  | { outcome: 'claimed'; claimedAt: string | null }
  | { outcome: 'replayed'; responseStatus: number; responseBody: unknown }
  | { outcome: 'conflict' }
  | { outcome: 'in_progress' };

async function claimKeyAtomically(params: {
  supabase: SupabaseClient;
  userId: string;
  key: string;
  endpoint: string;
  requestHash: string;
  staleSeconds: number;
  ttlHours: number;
}): Promise<ClaimOutcome> {
  const { supabase, userId, key, endpoint, requestHash, staleSeconds, ttlHours } =
    params;

  if (typeof supabase.rpc === 'function') {
    const { data, error } = await supabase.rpc('claim_idempotency_key', {
      p_user_id: userId,
      p_key: key,
      p_endpoint: endpoint,
      p_request_hash: requestHash,
      p_stale_seconds: staleSeconds,
      p_ttl_hours: ttlHours,
    });

    if (error) {
      throw new Error(`claim_idempotency_key failed: ${error.message ?? error.code ?? 'ERR'}`);
    }

    const row = Array.isArray(data) ? data[0] : data;
    const rec = row as {
      outcome?: string;
      response_status?: number | null;
      response_body?: unknown;
      claimed_at?: string | null;
    } | null;

    if (rec?.outcome === 'replayed') {
      return {
        outcome: 'replayed',
        responseStatus: rec.response_status ?? 200,
        responseBody: rec.response_body ?? {},
      };
    }
    if (rec?.outcome === 'conflict') return { outcome: 'conflict' };
    if (rec?.outcome === 'in_progress') return { outcome: 'in_progress' };
    return {
      outcome: 'claimed',
      claimedAt: typeof rec?.claimed_at === 'string' ? rec.claimed_at : null,
    };
  }

  // Fallback when unit-test Supabase mock does not stub `.rpc`
  return { outcome: 'claimed', claimedAt: null };
}

async function markIdempotencyStatus(params: {
  supabase: SupabaseClient;
  userId: string;
  key: string;
  status: 'completed' | 'failed';
  responseStatus?: number;
  responseBody?: unknown;
  claimedAt?: string | null;
}): Promise<void> {
  const { supabase, userId, key, status, responseStatus, responseBody, claimedAt } = params;
  if (typeof supabase.from !== 'function') return;

  try {
    const patch =
      status === 'completed'
        ? {
            status: 'completed',
            response_status: responseStatus ?? 200,
            response_body: responseBody ?? null,
            updated_at: new Date().toISOString(),
          }
        : {
            status: 'failed',
            response_status: null,
            response_body: null,
            updated_at: new Date().toISOString(),
          };

    for (let attempt = 0; attempt < 2; attempt++) {
      let query = supabase
        .from('idempotency_keys')
        .update(patch)
        .eq('user_id', userId)
        .eq('idempotency_key', key) as unknown as {
        eq?: (col: string, val: unknown) => unknown;
      } & PromiseLike<{ error?: { code?: string; message?: string } | null }>;

      // CONC-H4: Fencing token CAS prevents a slow stale worker from clobbering a newer takeover
      if (typeof query?.eq === 'function') {
        const fenced = query.eq('status', 'processing') as typeof query;
        if (claimedAt && typeof fenced?.eq === 'function') {
          query = fenced.eq('updated_at', claimedAt) as typeof query;
        } else {
          query = fenced;
        }
      }

      const res = await query;
      if (!res?.error) {
        return;
      }
      if (attempt === 1) {
        console.error('[idempotency] Failed updating key status after retry:', {
          status,
          code: res.error.code,
          message: res.error.message,
        });
      }
    }
  } catch (err) {
    console.error(
      '[idempotency] Failed updating key status:',
      err instanceof Error ? err.message : 'ERR'
    );
  }
}

export async function pruneExpiredIdempotencyKeys(
  supabase: SupabaseClient | null | undefined
): Promise<number> {
  if (!supabase) return 0;
  try {
    if (typeof supabase.rpc === 'function') {
      const { data, error } = await supabase.rpc('prune_expired_idempotency_keys');
      if (!error && typeof data === 'number') {
        return data;
      }
    }
    if (typeof supabase.from === 'function') {
      await supabase
        .from('idempotency_keys')
        .delete()
        .lte('expires_at', new Date().toISOString());
    }
  } catch (err) {
    console.warn(
      '[idempotency] Non-blocking prune error:',
      err instanceof Error ? err.message : 'ERR'
    );
  }
  return 0;
}

/**
 * Wraps a mutating endpoint handler with persistent atomic idempotency in Supabase.
 * - Backward-compatible: when `key` is null/omitted, executes `execute()` directly.
 * - Replays 2xx completed responses with `replayed: true`.
 * - Releases key (`status = 'failed'`) on 4xx/5xx or thrown exceptions so "Coba Lagi" works seamlessly.
 */
export async function executeIdempotent(params: {
  supabase: SupabaseClient;
  userId: string;
  key: string | null;
  endpoint: string;
  requestHash: string;
  execute: () => Promise<{ status: number; body: unknown }>;
  scheduleBackground?: (task: Promise<unknown>) => Promise<void>;
  staleSeconds?: number;
  ttlHours?: number;
}): Promise<IdempotentExecutionResponse> {
  const {
    supabase,
    userId,
    key,
    endpoint,
    requestHash,
    execute,
    scheduleBackground,
    staleSeconds = DEFAULT_STALE_SECONDS,
    ttlHours = DEFAULT_TTL_HOURS,
  } = params;

  if (!key) {
    const res = await execute();
    return { status: res.status, body: res.body, replayed: false };
  }

  const claim = await claimKeyAtomically({
    supabase,
    userId,
    key,
    endpoint,
    requestHash,
    staleSeconds,
    ttlHours,
  });

  if (claim.outcome === 'replayed') {
    return {
      status: claim.responseStatus,
      body: claim.responseBody,
      replayed: true,
    };
  }

  if (claim.outcome === 'conflict') {
    return {
      status: 409,
      body: {
        error: 'Kunci permintaan sudah dipakai untuk aksi berbeda.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      },
      replayed: false,
    };
  }

  if (claim.outcome === 'in_progress') {
    return {
      status: 409,
      body: {
        error: 'Permintaan sebelumnya masih diproses, mohon tunggu sebentar.',
        code: 'REQUEST_IN_PROGRESS',
      },
      replayed: false,
      retryAfterSeconds: 2,
    };
  }

  try {
    const result = await execute();
    if (result.status >= 200 && result.status < 300) {
      await markIdempotencyStatus({
        supabase,
        userId,
        key,
        status: 'completed',
        responseStatus: result.status,
        responseBody: result.body,
        claimedAt: claim.claimedAt,
      });
      // Lightweight probabilistic background TTL cleanup (~5% of completed requests)
      if (scheduleBackground && Math.random() < 0.05) {
        await scheduleBackground(pruneExpiredIdempotencyKeys(supabase));
      }
    } else {
      // Transient (429/5xx) or non-state-changing 4xx: release lock so retry succeeds cleanly
      await markIdempotencyStatus({
        supabase,
        userId,
        key,
        status: 'failed',
        claimedAt: claim.claimedAt,
      });
    }

    return {
      status: result.status,
      body: result.body,
      replayed: false,
    };
  } catch (err) {
    await markIdempotencyStatus({
      supabase,
      userId,
      key,
      status: 'failed',
      claimedAt: claim.claimedAt,
    });
    throw err;
  }
}
